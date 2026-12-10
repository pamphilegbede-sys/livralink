import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildHttpSecurityHeaders,
  extractHttpsOrigin,
  generateCspNonce,
  injectCspNonceIntoHtml,
  injectRuntimePublicConfigIntoHtml,
} from '../server/securityHeaders';
import { resolveGoogleMapsApiKey } from '../config/maps';
import {
  MASTER_ADMIN_EMAIL,
  canAccessCourierSpace,
  canAccessVendorSpace,
  canShowAdminDashboardButton,
  isEmailVerifiedForAccess,
  isVerifiedMasterAdminEmail,
  requiresEmailVerificationGate,
} from '../utils/deliveryIsolation';
import {
  BENIN_DEFAULT_FALLBACK_COORDS,
  DEFAULT_GPS_MAX_AGE_MS,
  getLiveOrderCourierPosition,
  getLiveOrderCourierTrackingStatus,
} from '../utils/dispatchEngine';
import { listSanitizedCouriersForVendors } from '../server/dispatchService';
import {
  KYC_ACTIVE_DOCUMENT_SLOTS,
  KYC_OPTIONAL_LICENSE_SLOT_KEYS,
  KYC_REQUIRED_SLOT_KEYS,
  buildActiveKycDocumentsSubmissionMap,
  getMissingRequiredKycSlots,
} from '../utils/kycSlots';

function createMockUsersDb(users: Array<{ id: string; data: Record<string, any> }>) {
  return {
    collection: (name: string) => ({
      where: (field: string, _op: string, value: any) => ({
        get: async () => {
          if (name !== 'users') return { docs: [] };
          const docs = users
            .filter((u) => u.data[field] === value)
            .map((u) => ({ id: u.id, data: () => structuredClone(u.data) }));
          return { docs };
        },
      }),
      get: async () => {
        if (name !== 'users') return { docs: [] };
        return {
          docs: users.map((u) => ({ id: u.id, data: () => structuredClone(u.data) })),
        };
      },
    }),
  };
}

describe('Step 1 — HTTP Security Headers & CSP', () => {
  test('generateCspNonce produces unique non-empty tokens and extractHttpsOrigin validates HTTPS only', () => {
    const n1 = generateCspNonce();
    const n2 = generateCspNonce();
    assert.ok(n1.length >= 16);
    assert.notEqual(n1, n2);

    assert.equal(extractHttpsOrigin('https://livralink.bj/webhook'), 'https://livralink.bj');
    assert.equal(extractHttpsOrigin('http://livralink.bj/webhook'), null);
    assert.equal(extractHttpsOrigin('not-a-url'), null);
    assert.equal(extractHttpsOrigin(''), null);
  });

  test('Production HTML enforces DENY framing and strict CSP without unsafe-eval, https: wildcard, or data: scripts', () => {
    const nonce = 'testNonce123==';
    const headers = buildHttpSecurityHeaders({
      reqPath: '/',
      isProduction: true,
      cspNonce: nonce,
      allowPreviewEmbedding: false,
      extraConnectOrigins: ['https://custom.api.bj', 'https://custom.api.bj'],
    });

    assert.equal(headers['X-Frame-Options'], 'DENY');
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(headers['Referrer-Policy'], 'strict-origin-when-cross-origin');

    const csp = headers['Content-Security-Policy'];
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.ok(csp.includes(`script-src 'self' 'nonce-${nonce}'`));
    assert.ok(csp.includes("'wasm-unsafe-eval'"));
    assert.ok(csp.includes(`style-src 'self' 'nonce-${nonce}'`));
    assert.ok(csp.includes('https://custom.api.bj'));
    assert.ok(csp.includes('https://*.gstatic.com'));
    assert.ok(csp.includes('https://*.google.com'));
    assert.ok(csp.includes("child-src 'self' blob:"));
    assert.ok(!/(^|\s)'unsafe-eval'(\s|;|$)/.test(csp));
    assert.ok(!/default-src[^;]*data:/i.test(csp));
    assert.ok(!/script-src[^;]*data:/i.test(csp));
    assert.ok(!/script-src[^;]*\bhttps:\b/i.test(csp));
  });

  test('API routes always enforce DENY even when preview embedding is allowed', () => {
    const headers = buildHttpSecurityHeaders({
      reqPath: '/api/health',
      isProduction: false,
      cspNonce: 'abc',
      allowPreviewEmbedding: true,
    });

    assert.equal(headers['X-Frame-Options'], 'DENY');
    assert.ok(headers['Content-Security-Policy'].includes("frame-ancestors 'none'"));

    const htmlPreviewHeaders = buildHttpSecurityHeaders({
      reqPath: '/dashboard',
      isProduction: false,
      cspNonce: 'abc',
      allowPreviewEmbedding: true,
    });
    assert.equal(htmlPreviewHeaders['X-Frame-Options'], undefined);
    assert.ok(
      htmlPreviewHeaders['Content-Security-Policy'].includes(
        "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.googleusercontent.com"
      )
    );
  });

  test('injectCspNonceIntoHtml injects nonce on script/style tags while skipping JSON-LD and existing nonces', () => {
    const html = [
      '<html><head>',
      '<style>.a{color:red}</style>',
      '<style nonce="existing">.b{color:blue}</style>',
      '<script type="application/ld+json">{"@type":"WebSite"}</script>',
      '<script type="module" src="/src/main.tsx"></script>',
      '<script nonce="already">console.log(1)</script>',
      '</head></html>',
    ].join('');

    const out = injectCspNonceIntoHtml(html, 'n123"bad');
    assert.ok(out.includes('<style nonce="n123bad">.a{color:red}</style>'));
    assert.ok(out.includes('<style nonce="existing">.b{color:blue}</style>'));
    assert.ok(out.includes('<script type="application/ld+json">{"@type":"WebSite"}</script>'));
    assert.ok(out.includes('<script nonce="n123bad" type="module" src="/src/main.tsx"></script>'));
    assert.ok(out.includes('<script nonce="already">console.log(1)</script>'));
  });

  test('injectRuntimePublicConfigIntoHtml injects escaped runtime Google Maps config and index.html exposes a CSP style nonce anchor', () => {
    const rawHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
    assert.ok(rawHtml.includes('id="livralink-csp-style-anchor"'));

    const untouched = injectRuntimePublicConfigIntoHtml(rawHtml, {});
    assert.equal(untouched, rawHtml);

    const withRuntime = injectRuntimePublicConfigIntoHtml(rawHtml, {
      googleMapsApiKey: 'AIzaSyTest</script>Key',
      googleMapsMapId: 'MAP_ID_123',
    });
    assert.ok(withRuntime.includes('id="livralink-runtime-config"'));
    assert.ok(withRuntime.includes('\\u003c/script\\u003e'));
    assert.ok(!withRuntime.includes('AIzaSyTest</script>Key'));

    const finalHtml = injectCspNonceIntoHtml(withRuntime, 'nonceMaps42');
    assert.ok(finalHtml.includes('<script nonce="nonceMaps42" id="livralink-runtime-config">'));
    assert.ok(finalHtml.includes('<style nonce="nonceMaps42" id="livralink-csp-style-anchor"></style>'));
  });

  test('resolveGoogleMapsApiKey prioritizes build-time import.meta.env, then runtime window config, then process.env', () => {
    assert.equal(
      resolveGoogleMapsApiKey({
        importMetaEnv: { VITE_GOOGLE_MAPS_API_KEY: 'key-import-meta' },
        runtimeConfig: { googleMapsApiKey: 'key-runtime' },
        processEnv: { VITE_GOOGLE_MAPS_API_KEY: 'key-process' },
      }),
      'key-import-meta'
    );
    assert.equal(
      resolveGoogleMapsApiKey({
        importMetaEnv: {},
        runtimeConfig: { googleMapsApiKey: 'key-runtime' },
        processEnv: { VITE_GOOGLE_MAPS_API_KEY: 'key-process' },
      }),
      'key-runtime'
    );
    assert.equal(
      resolveGoogleMapsApiKey({
        importMetaEnv: {},
        runtimeConfig: {},
        processEnv: { GOOGLE_MAPS_BROWSER_API_KEY: 'key-browser-env' },
      }),
      'key-browser-env'
    );
    assert.equal(resolveGoogleMapsApiKey({ importMetaEnv: {}, runtimeConfig: {}, processEnv: {} }), '');
  });

  test('apphosting.yaml declares VITE_GOOGLE_MAPS_API_KEY (BUILD+RUNTIME) and vite.config.ts disables navigateFallback and duplicate injectRegister', () => {
    const apphosting = fs.readFileSync(path.resolve(process.cwd(), 'apphosting.yaml'), 'utf-8');
    assert.ok(apphosting.includes('variable: VITE_GOOGLE_MAPS_API_KEY'));
    assert.ok(apphosting.includes('secret: VITE_GOOGLE_MAPS_API_KEY'));
    assert.ok(apphosting.includes('variable: VITE_GOOGLE_MAPS_MAP_ID'));
    assert.ok(apphosting.includes('- BUILD'));
    assert.ok(apphosting.includes('- RUNTIME'));

    const viteCfg = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf-8');
    assert.ok(viteCfg.includes('injectRegister: false'));
    assert.ok(viteCfg.includes('navigateFallback: null'));

    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf-8');
    assert.ok(!/injectRuntimePublicConfigIntoHtml\([\s\S]{0,250}process\.env\.GOOGLE_MAPS_API_KEY/.test(serverSrc));
  });
});

describe('Step 2 — Email Verification Gate', () => {
  test('isEmailVerifiedForAccess and requiresEmailVerificationGate strictly enforce emailVerified === true', () => {
    assert.equal(isEmailVerifiedForAccess(true), true);
    assert.equal(isEmailVerifiedForAccess(false), false);
    assert.equal(isEmailVerifiedForAccess(null), false);
    assert.equal(isEmailVerifiedForAccess(undefined), false);

    assert.equal(requiresEmailVerificationGate({ isAuthenticated: false, emailVerified: false }), false);
    assert.equal(requiresEmailVerificationGate({ isAuthenticated: true, emailVerified: false }), true);
    assert.equal(requiresEmailVerificationGate({ isAuthenticated: true, emailVerified: null }), true);
    assert.equal(requiresEmailVerificationGate({ isAuthenticated: true, emailVerified: true }), false);
  });

  test('Vendor, Courier and Master Admin spaces remain locked until emailVerified === true', () => {
    assert.equal(
      canAccessVendorSpace({
        isAuthenticated: true,
        profileRole: 'vendeur',
        email: 'vendeur@livralink.bj',
        emailVerified: false,
      }),
      false
    );
    assert.equal(
      canAccessCourierSpace({
        isAuthenticated: true,
        profileRole: 'livreur',
        email: 'livreur@livralink.bj',
        emailVerified: false,
      }),
      false
    );
    assert.equal(isVerifiedMasterAdminEmail(MASTER_ADMIN_EMAIL, false), false);
    assert.equal(canShowAdminDashboardButton(MASTER_ADMIN_EMAIL, false), false);

    assert.equal(
      canAccessVendorSpace({
        isAuthenticated: true,
        profileRole: 'vendeur',
        email: 'vendeur@livralink.bj',
        emailVerified: true,
      }),
      true
    );
    assert.equal(
      canAccessCourierSpace({
        isAuthenticated: true,
        profileRole: 'livreur',
        email: 'livreur@livralink.bj',
        emailVerified: true,
      }),
      true
    );
    assert.equal(canShowAdminDashboardButton(MASTER_ADMIN_EMAIL, true), true);
  });
});

describe('Step 3 — Live Courier Geolocation & Sanitized Vendor Listing', () => {
  test('getLiveOrderCourierTrackingStatus and getLiveOrderCourierPosition distinguish live, stale, awaiting_signal, unassigned and terminal orders', () => {
    const nowMs = 1_750_000_000_000;
    const freshIso = new Date(nowMs - 60_000).toISOString();
    const staleIso = new Date(nowMs - DEFAULT_GPS_MAX_AGE_MS - 10_000).toISOString();

    assert.equal(getLiveOrderCourierTrackingStatus(null, nowMs), 'unassigned');
    assert.equal(getLiveOrderCourierTrackingStatus({ status: 'en_attente' }, nowMs), 'unassigned');
    assert.equal(getLiveOrderCourierTrackingStatus({ status: 'livree' }, nowMs), 'terminal');
    assert.equal(getLiveOrderCourierTrackingStatus({ status: 'echec' }, nowMs), 'terminal');

    assert.equal(
      getLiveOrderCourierTrackingStatus(
        { status: 'en_cours', courierLat: 0, courierLng: 0, courierLocationUpdatedAt: freshIso },
        nowMs
      ),
      'awaiting_signal'
    );
    assert.equal(
      getLiveOrderCourierTrackingStatus(
        { status: 'en_cours', courierLat: 6.37, courierLng: 2.39 },
        nowMs
      ),
      'awaiting_signal'
    );
    assert.equal(
      getLiveOrderCourierTrackingStatus(
        { status: 'en_cours', courierLat: 6.37, courierLng: 2.39, courierLocationUpdatedAt: staleIso },
        nowMs
      ),
      'stale'
    );
    assert.equal(
      getLiveOrderCourierPosition(
        { status: 'en_cours', courierLat: 6.37, courierLng: 2.39, courierLocationUpdatedAt: staleIso },
        nowMs
      ),
      null
    );

    const liveOrder = {
      status: 'en_cours' as const,
      courierLat: 6.3712,
      courierLng: 2.3945,
      courierLocationUpdatedAt: freshIso,
    };
    assert.equal(getLiveOrderCourierTrackingStatus(liveOrder, nowMs), 'live');
    assert.deepEqual(getLiveOrderCourierPosition(liveOrder, nowMs), { lat: 6.3712, lng: 2.3945 });
  });

  test('listSanitizedCouriersForVendors filters unverified/suspended couriers, strips PII, and exposes only fresh genuine GPS', async () => {
    const nowMs = 1_750_000_000_000;
    const freshIso = new Date(nowMs - 30_000).toISOString();
    const staleIso = new Date(nowMs - DEFAULT_GPS_MAX_AGE_MS - 60_000).toISOString();

    const mockDb = createMockUsersDb([
      {
        id: 'courier-live',
        data: {
          uid: 'courier-live',
          role: 'livreur',
          fullName: 'Koffi Mensah',
          phone: '+22997001122',
          email: 'koffi@livralink.bj',
          kycStatus: 'valide',
          isKycVerified: true,
          status: 'en_ligne',
          isAvailable: true,
          locationLat: 6.365,
          locationLng: 2.412,
          locationUpdatedAt: freshIso,
          locationSource: 'browser_gps',
          locationAccuracyMeters: 15,
        },
      },
      {
        id: 'courier-synthetic-fallback',
        data: {
          uid: 'courier-synthetic-fallback',
          role: 'livreur',
          fullName: 'Bio Sabi',
          phone: '+22997003344',
          email: 'bio@livralink.bj',
          kycStatus: 'valide',
          isKycVerified: true,
          status: 'en_ligne',
          isAvailable: true,
          locationLat: BENIN_DEFAULT_FALLBACK_COORDS.lat,
          locationLng: BENIN_DEFAULT_FALLBACK_COORDS.lng,
          locationUpdatedAt: freshIso,
          locationSource: 'benin_default',
        },
      },
      {
        id: 'courier-stale-gps',
        data: {
          uid: 'courier-stale-gps',
          role: 'livreur',
          fullName: 'Afi Dossou',
          phone: '+22997005566',
          kycStatus: 'valide',
          isKycVerified: true,
          status: 'en_ligne',
          isAvailable: true,
          locationLat: 6.38,
          locationLng: 2.42,
          locationUpdatedAt: staleIso,
          locationSource: 'browser_gps',
        },
      },
      {
        id: 'courier-unverified',
        data: {
          uid: 'courier-unverified',
          role: 'livreur',
          fullName: 'Pending KYC',
          kycStatus: 'en_attente',
          isKycVerified: false,
          status: 'en_ligne',
        },
      },
      {
        id: 'courier-suspended',
        data: {
          uid: 'courier-suspended',
          role: 'livreur',
          fullName: 'Suspended Rider',
          kycStatus: 'valide',
          isKycVerified: true,
          status: 'suspendu',
        },
      },
    ]);

    const result = await listSanitizedCouriersForVendors(mockDb, nowMs);
    assert.equal(result.length, 3);
    assert.ok(!result.some((c) => c.id === 'courier-unverified' || c.id === 'courier-suspended'));

    const live = result.find((c) => c.id === 'courier-live')!;
    assert.equal(live.phone, '');
    assert.equal((live as any).email, undefined);
    assert.equal(live.badge, 'Livreur Vérifié KYC');
    assert.equal(live.gpsFresh, true);
    assert.equal(live.gpsStatus, 'live');
    assert.equal(live.locationLat, 6.365);
    assert.equal(live.locationLng, 2.412);

    const synthetic = result.find((c) => c.id === 'courier-synthetic-fallback')!;
    assert.equal(synthetic.gpsFresh, false);
    assert.equal(synthetic.gpsStatus, 'unavailable');
    assert.equal(synthetic.locationLat, undefined);
    assert.equal(synthetic.locationLng, undefined);

    const stale = result.find((c) => c.id === 'courier-stale-gps')!;
    assert.equal(stale.gpsFresh, false);
    assert.equal(stale.gpsStatus, 'stale');
    assert.equal(stale.locationLat, undefined);
  });
});

describe('Step 4 — Simplified Courier KYC Document Slots', () => {
  test('Only idFront and idBack are required; driving license recto/verso are optional', () => {
    assert.deepEqual(KYC_REQUIRED_SLOT_KEYS, ['idFront', 'idBack']);
    assert.deepEqual(KYC_OPTIONAL_LICENSE_SLOT_KEYS, ['drivingLicenseFront', 'drivingLicenseBack']);
    assert.equal(KYC_ACTIVE_DOCUMENT_SLOTS.length, 4);
  });

  test('getMissingRequiredKycSlots and buildActiveKycDocumentsSubmissionMap validate partial and complete uploads', () => {
    const missingBoth = getMissingRequiredKycSlots({});
    assert.deepEqual(
      missingBoth.map((s) => s.slotKey),
      ['idFront', 'idBack']
    );

    const missingBackOnly = getMissingRequiredKycSlots({
      idFront: { hasFile: true },
    });
    assert.deepEqual(
      missingBackOnly.map((s) => s.slotKey),
      ['idBack']
    );

    const completeRequired = getMissingRequiredKycSlots({
      idFront: { storagePath: 'kyc/u1/id_front.jpg' },
      idBack: { storagePath: 'kyc/u1/id_back.jpg' },
    });
    assert.equal(completeRequired.length, 0);

    const submission = buildActiveKycDocumentsSubmissionMap({
      idFront: {
        uploaded: true,
        storagePath: 'kyc/u1/id_front.jpg',
        docType: 'id_front',
        fileName: 'id_front.jpg',
        mimeType: 'image/jpeg',
        size: 12000,
        uploadedAt: '2026-01-01T00:00:00.000Z',
        uploadedBy: 'u1',
      },
      idBack: {
        uploaded: true,
        storagePath: 'kyc/u1/id_back.jpg',
        docType: 'id_back',
        fileName: 'id_back.jpg',
        mimeType: 'image/jpeg',
        size: 13000,
        uploadedAt: '2026-01-01T00:00:00.000Z',
        uploadedBy: 'u1',
      },
      drivingLicenseFront: {
        uploaded: false,
        storagePath: '',
        docType: 'driving_license_front',
        fileName: 'license_front.jpg',
        mimeType: 'image/jpeg',
        uploadedAt: '2026-01-01T00:00:00.000Z',
        uploadedBy: 'u1',
      },
    });

    assert.ok(submission.idFront);
    assert.ok(submission.idBack);
    assert.equal(submission.drivingLicenseFront, undefined);
  });
});
