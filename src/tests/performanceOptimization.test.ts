import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

process.env.NODE_ENV = 'test';

import {
  LruTtlCache,
  computePercentile,
  normalizeObservabilityRoute,
  serverObservability,
} from '../server/performanceCache';
import {
  loadPlatformConfigBundle,
  savePlatformConfigSection,
  invalidatePlatformConfigCache,
  getPlatformConfigCacheStats,
  DbLike,
} from '../server/platformConfigService';
import { CacheManager } from '../utils/cacheManager';
import { computeVirtualWindow } from '../components/common/VirtualList';
import { rateWebVital } from '../utils/webVitalsRum';
import { resolvePreferredImageMimeType } from '../utils/fileCompressor';
import { resilientFetch } from '../services/apiClient';
import {
  calculateDynamicDeliveryQuote,
  calculateCourierRemuneration,
} from '../utils/pricingCalculator';
import { fetchAllCouriersFromFirestore } from '../server/dispatchService';

async function startTestServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const { app } = await import('../../server');
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('LruTtlCache enforces bounded capacity, LRU eviction, TTL expiration, and concurrent coalescing', async () => {
  const cache = new LruTtlCache<string>({ name: 'unit-lru', maxEntries: 10, defaultTtlMs: 5000 });

  for (let i = 0; i < 12; i++) {
    cache.set(`k:${i}`, `v:${i}`, 5000, 1000 + i);
  }
  assert.equal(cache.getStats().size, 10);
  assert.equal(cache.getStats().evictions, 2);
  // k:0 and k:1 evicted as LRU
  assert.equal(cache.get('k:0', 2000), undefined);
  assert.equal(cache.get('k:1', 2000), undefined);
  assert.equal(cache.get('k:2', 2000), 'v:2');

  // TTL expiration
  cache.set('short', 'expiring', 500, 10_000);
  assert.equal(cache.get('short', 10_400), 'expiring');
  assert.equal(cache.get('short', 10_600), undefined);

  // Prefix invalidation
  cache.set('orders:a', '1');
  cache.set('orders:b', '2');
  cache.set('users:a', '3');
  const removed = cache.invalidatePrefix('orders:');
  assert.equal(removed, 2);
  assert.equal(cache.get('orders:a'), undefined);
  assert.equal(cache.get('users:a'), '3');

  // Concurrent getOrLoad coalescing invokes loader strictly once
  let loaderCalls = 0;
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      cache.getOrLoad('coalesce-key', async () => {
        loaderCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return 'shared-result';
      })
    )
  );
  assert.equal(loaderCalls, 1);
  assert.equal(results.filter((r) => r.cacheStatus === 'miss').length, 1);
  assert.equal(results.filter((r) => r.cacheStatus === 'coalesced').length, 7);
  assert.ok(results.every((r) => r.value === 'shared-result'));
});

test('PlatformConfig WeakMap L1 cache accelerates reads, coalesces concurrency, invalidates on write, and isolates DBs', async () => {
  let db1Reads = 0;
  let storedBaseFee = 750;
  const mockDb1: DbLike = {
    collection: () => ({
      doc: () => ({
        get: async () => {
          db1Reads += 1;
          await new Promise((r) => setTimeout(r, 10));
          return {
            exists: true,
            data: () => ({ pricing: { baseFeeFCFA: storedBaseFee } }),
          };
        },
        set: async (payload: Record<string, any>) => {
          if (payload?.pricing?.baseFeeFCFA) {
            storedBaseFee = payload.pricing.baseFeeFCFA;
          }
        },
      }),
    }),
  };

  let db2Reads = 0;
  const mockDb2: DbLike = {
    collection: () => ({
      doc: () => ({
        get: async () => {
          db2Reads += 1;
          return { exists: true, data: () => ({ pricing: { baseFeeFCFA: 1200 } }) };
        },
        set: async () => {},
      }),
    }),
  };

  invalidatePlatformConfigCache(mockDb1);
  invalidatePlatformConfigCache(mockDb2);

  // Concurrent reads on mockDb1 coalesce to 1 Firestore read
  const batch = await Promise.all([
    loadPlatformConfigBundle(mockDb1),
    loadPlatformConfigBundle(mockDb1),
    loadPlatformConfigBundle(mockDb1),
  ]);
  assert.equal(db1Reads, 1);
  assert.equal(batch[0].bundle.pricing.baseFeeFCFA, 750);

  // Subsequent warm read hits L1 cache
  const warm = await loadPlatformConfigBundle(mockDb1);
  assert.equal(db1Reads, 1);
  assert.equal(warm.bundle.pricing.baseFeeFCFA, 750);

  // Separate DB instance is completely isolated
  const db2Res = await loadPlatformConfigBundle(mockDb2);
  assert.equal(db2Reads, 1);
  assert.equal(db2Res.bundle.pricing.baseFeeFCFA, 1200);

  // Save updates write-through cache cleanly
  const saved = await savePlatformConfigSection(mockDb1, { pricing: { baseFeeFCFA: 950 } as any }, 'admin@livralink.bj');
  assert.equal(saved.pricing.baseFeeFCFA, 950);
  const afterSave = await loadPlatformConfigBundle(mockDb1);
  assert.equal(afterSave.bundle.pricing.baseFeeFCFA, 950);
  // 1 initial load + 1 bypassCache read inside savePlatformConfigSection = 2 reads total (no extra read after save)
  assert.equal(db1Reads, 2);

  // Thrown errors are never cached
  const failingDb: DbLike = {
    collection: () => ({
      doc: () => ({
        get: async () => {
          throw new Error('7 PERMISSION_DENIED');
        },
        set: async () => {},
      }),
    }),
  };
  await assert.rejects(() => loadPlatformConfigBundle(failingDb), /PERMISSION_DENIED/);
  await assert.rejects(() => loadPlatformConfigBundle(failingDb), /PERMISSION_DENIED/);

  const stats = getPlatformConfigCacheStats();
  assert.ok(stats.hits >= 3);
});

test('Observability normalization, percentile computation, CacheManager LRU, VirtualList windowing & Web Vitals rating', () => {
  assert.equal(normalizeObservabilityRoute('/api/deliveries/LL-90421/otp/verify?foo=bar'), '/api/deliveries/:orderId/otp/verify');
  assert.equal(normalizeObservabilityRoute('/api/users/1234567890123456789012/profile'), '/api/users/:id/profile');
  assert.equal(computePercentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95), 100);
  assert.equal(computePercentile([], 50), 0);

  // CacheManager bounded LRU
  const clientCache = new CacheManager(3);
  clientCache.set('a', 1, 60_000);
  clientCache.set('b', 2, 60_000);
  clientCache.set('c', 3, 60_000);
  // Touch 'a' so 'b' becomes LRU
  assert.equal(clientCache.get('a'), 1);
  clientCache.set('d', 4, 60_000);
  assert.equal(clientCache.size(), 3);
  assert.equal(clientCache.get('b'), null);
  assert.equal(clientCache.get('a'), 1);
  assert.equal(clientCache.get('d'), 4);

  // VirtualList pure math
  const win = computeVirtualWindow({
    itemCount: 200,
    itemHeightPx: 100,
    scrollTopPx: 2500,
    viewportHeightPx: 500,
    overscanCount: 2,
  });
  assert.equal(win.startIndex, 23);
  assert.equal(win.endIndex, 32);
  assert.equal(win.topSpacerPx, 2300);
  assert.equal(win.bottomSpacerPx, (200 - 32) * 100);
  assert.equal(win.totalHeightPx, 20_000);

  // Web Vitals rating thresholds
  assert.equal(rateWebVital('LCP', 1900), 'good');
  assert.equal(rateWebVital('LCP', 3200), 'needs-improvement');
  assert.equal(rateWebVital('LCP', 4500), 'poor');
  assert.equal(rateWebVital('CLS', 0.05), 'good');
  assert.equal(rateWebVital('INP', 150), 'good');
  assert.equal(rateWebVital('INP', 600), 'poor');

  // Non-DOM fallback for image MIME resolution
  const mimeFallback = resolvePreferredImageMimeType(false);
  assert.equal(mimeFallback.mimeType, 'image/jpeg');
  assert.equal(mimeFallback.extension, 'jpg');
});

test('resilientFetch deduplicates concurrent GET requests and honors caller AbortSignal', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  globalThis.fetch = (async () => {
    fetchCalls += 1;
    await new Promise((r) => setTimeout(r, 25));
    return new Response(JSON.stringify({ ok: true, count: fetchCalls }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const [r1, r2, r3] = await Promise.all([
      resilientFetch<{ ok: boolean }>('/api/test-dedup-endpoint'),
      resilientFetch<{ ok: boolean }>('/api/test-dedup-endpoint'),
      resilientFetch<{ ok: boolean }>('/api/test-dedup-endpoint'),
    ]);
    assert.equal(fetchCalls, 1);
    assert.equal(r1.status, 200);
    assert.equal(r2.data?.ok, true);
    assert.equal(r3.data?.ok, true);

    const ac = new AbortController();
    ac.abort();
    const aborted = await resilientFetch('/api/test-aborted-endpoint', { signal: ac.signal });
    assert.equal(aborted.status, 499);
    assert.ok(aborted.error);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Server performance endpoints: Server-Timing, Brotli compression, Cache-Control, RUM ingestion, Admin metrics RBAC, and parallel sync-overview', async (t) => {
  const { baseUrl, close } = await startTestServer();
  const serverMod = await import('../../server');
  serverObservability.resetForTests();

  t.after(async () => {
    serverMod.setTokenVerifierForTests(null);
    serverMod.setFirestoreAdminForTests(null);
    await close();
  });

  await t.test('GET /api/public/config exposes Server-Timing, Cache-Control, and valid Brotli compression when payload >= 1KB', async () => {
    const res = await fetch(`${baseUrl}/api/public/config`, {
      headers: { 'Accept-Encoding': 'br, gzip' },
    });
    assert.equal(res.status, 200);
    const serverTiming = res.headers.get('server-timing') || '';
    assert.match(serverTiming, /app;dur=\d+\.\d+/);
    assert.match(serverTiming, /cfgcache;desc="hits:\d+\/misses:\d+"/);

    const cacheControl = res.headers.get('cache-control') || '';
    assert.match(cacheControl, /public, max-age=30, stale-while-revalidate=60/);

    const body = await res.json();
    assert.equal(body.success, true);
    assert.ok(body.config?.general?.appName);

    // Also verify raw HTTP Brotli decompression directly
    const rawBr = await new Promise<{ encoding: string | undefined; decoded: any }>((resolve, reject) => {
      const url = new URL(`${baseUrl}/api/public/config`);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'GET',
          headers: { 'Accept-Encoding': 'br' },
        },
        (httpRes) => {
          const chunks: Buffer[] = [];
          httpRes.on('data', (c) => chunks.push(Buffer.from(c)));
          httpRes.on('end', () => {
            try {
              const buf = Buffer.concat(chunks);
              const enc = httpRes.headers['content-encoding'];
              const text = enc === 'br' ? zlib.brotliDecompressSync(buf).toString('utf8') : buf.toString('utf8');
              resolve({ encoding: enc, decoded: JSON.parse(text) });
            } catch (e) {
              reject(e);
            }
          });
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rawBr.encoding, 'br');
    assert.equal(rawBr.decoded.success, true);
  });

  await t.test('POST /api/telemetry/rum validates payloads and GET /api/admin/performance/metrics enforces admin RBAC', async () => {
    // Reject invalid metric
    const badRum = await fetch(`${baseUrl}/api/telemetry/rum`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'BOGUS', value: 120 }),
    });
    assert.equal(badRum.status, 400);

    // Accept valid LCP metric
    const goodRum = await fetch(`${baseUrl}/api/telemetry/rum`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'LCP', value: 1420, rating: 'good', view: 'vendeur_dashboard', connectionType: '4g' }),
    });
    assert.equal(goodRum.status, 202);

    // Unauthenticated rejected 401
    const unauthMetrics = await fetch(`${baseUrl}/api/admin/performance/metrics`);
    assert.equal(unauthMetrics.status, 401);

    serverMod.setTokenVerifierForTests(async (tok) => {
      if (tok === 'admin-tok') {
        return { uid: 'admin_perf_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      }
      return { uid: 'courier_perf_1', email: 'livreur@livralink.bj', email_verified: true };
    });

    // Non-admin rejected 403
    const nonAdminMetrics = await fetch(`${baseUrl}/api/admin/performance/metrics`, {
      headers: { Authorization: 'Bearer courier-tok' },
    });
    assert.equal(nonAdminMetrics.status, 403);

    // Admin allowed 200 with latency percentiles, caches, and RUM metrics
    const adminMetrics = await fetch(`${baseUrl}/api/admin/performance/metrics`, {
      headers: { Authorization: 'Bearer admin-tok' },
    });
    assert.equal(adminMetrics.status, 200);
    const data = await adminMetrics.json();
    assert.equal(data.success, true);
    assert.ok(typeof data.requests?.latencyMs?.p50 === 'number');
    assert.ok(typeof data.requests?.latencyMs?.p95 === 'number');
    assert.ok(typeof data.requests?.latencyMs?.p99 === 'number');
    assert.equal(data.rumWebVitals?.metrics?.LCP?.p75, 1420);
    assert.ok(Array.isArray(data.caches));
    assert.ok(typeof data.runtime?.heapUsedMB === 'number');
  });

  await t.test('GET /api/admin/sync-overview executes Firestore collections in parallel', async () => {
    serverMod.setTokenVerifierForTests(async (tok) => {
      if (tok === 'admin-tok') {
        return { uid: 'admin_sync_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      }
      throw new Error('Unauthorized');
    });

    const activeReads = { current: 0, maxConcurrent: 0 };
    const makeEmptySnap = () => ({ forEach: () => {} });
    serverMod.setFirestoreAdminForTests({
      collection: () => ({
        get: async () => {
          activeReads.current += 1;
          if (activeReads.current > activeReads.maxConcurrent) {
            activeReads.maxConcurrent = activeReads.current;
          }
          await new Promise((r) => setTimeout(r, 25));
          activeReads.current -= 1;
          return makeEmptySnap();
        },
        doc: () => ({
          get: async () => ({ exists: false, data: () => undefined }),
          set: async () => {},
        }),
      }),
    });

    const res = await fetch(`${baseUrl}/api/admin/sync-overview`, {
      headers: { Authorization: 'Bearer admin-tok' },
    });
    assert.equal(res.status, 200);
    assert.ok(activeReads.maxConcurrent >= 3, `Expected parallel collection reads, maxConcurrent=${activeReads.maxConcurrent}`);
  });
});

test('Static critical-render-path, persistent Firestore cache, composite indexes, and Admin lazy-splitting invariants', () => {
  const rootDir = process.cwd();
  const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  assert.match(indexHtml, /rel="preload"[\s\S]*as="style"[\s\S]*fonts\.googleapis\.com/);
  assert.match(indexHtml, /Plus\+Jakarta\+Sans:wght@400;500;600;700;800/);

  const fbConfig = fs.readFileSync(path.join(rootDir, 'src/firebase/config.ts'), 'utf8');
  assert.match(fbConfig, /persistentLocalCache/);
  assert.match(fbConfig, /persistentMultipleTabManager/);

  const adminConsole = fs.readFileSync(path.join(rootDir, 'src/components/views/AdminConsole.tsx'), 'utf8');
  assert.match(adminConsole, /React\.lazy\(\(\) => import\('\.\/AdminOverviewDashboard'\)/);
  assert.match(adminConsole, /React\.lazy\(\(\) => import\('\.\.\/admin\/AdminAuditLogsPanel'\)/);
  assert.match(adminConsole, /<React\.Suspense/);

  const indexesJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'firestore.indexes.json'), 'utf8'));
  const collectionsIndexed = new Set((indexesJson.indexes || []).map((i: any) => i.collectionGroup));
  assert.ok(collectionsIndexed.has('deliveries'));
  assert.ok(collectionsIndexed.has('wallet_transactions'));
});

test('Firestore quota handling, undefined-free snapshots, and bounded courier reads', async (t) => {
  const { baseUrl, close } = await startTestServer();
  const serverMod = await import('../../server');

  t.after(async () => {
    serverMod.setTokenVerifierForTests(null);
    serverMod.setFirestoreAdminForTests(null);
    await close();
  });

  await t.test('isFirestoreQuotaExceededError detects code 8 / RESOURCE_EXHAUSTED and ignores IAM code 7', () => {
    assert.equal(
      serverMod.isFirestoreQuotaExceededError({ code: 8, message: '8 RESOURCE_EXHAUSTED: Quota exceeded.' }),
      true
    );
    assert.equal(serverMod.isFirestoreQuotaExceededError(new Error('RESOURCE_EXHAUSTED')), true);
    assert.equal(
      serverMod.isFirestoreQuotaExceededError({ code: 7, message: '7 PERMISSION_DENIED: Missing permissions.' }),
      false
    );
    assert.equal(serverMod.isFirestoreQuotaExceededError(null), false);
  });

  await t.test('calculateDynamicDeliveryQuote & calculateCourierRemuneration emit zero undefined values', () => {
    const quote = calculateDynamicDeliveryQuote({ distanceKm: 5 }, undefined);
    for (const [key, value] of Object.entries(quote)) {
      assert.notEqual(value, undefined, `pricingSnapshot.${key} must never be undefined`);
    }
    assert.equal('promoCode' in quote, false);
    assert.equal('configVersionUpdatedAt' in quote, false);

    const remunGeneral = calculateCourierRemuneration({ deliveryFeeFCFA: 500, distanceKm: 5 });
    for (const [key, value] of Object.entries(remunGeneral)) {
      assert.notEqual(value, undefined, `remunerationSnapshot(general).${key} must never be undefined`);
    }
    assert.equal('courierId' in remunGeneral, false);

    const remunCustom = calculateCourierRemuneration({
      deliveryFeeFCFA: 800,
      distanceKm: 6,
      individualConfig: { useGeneralTariff: false },
    });
    for (const [key, value] of Object.entries(remunCustom)) {
      assert.notEqual(value, undefined, `remunerationSnapshot(custom).${key} must never be undefined`);
    }
    assert.equal('malusReason' in remunCustom, false);
  });

  await t.test('fetchAllCouriersFromFirestore applies .limit(500) on courier query', async () => {
    let capturedLimit: number | null = null;
    const mockDb = {
      collection: () => ({
        where: () => ({
          limit: (n: number) => {
            capturedLimit = n;
            return { get: async () => ({ docs: [] }) };
          },
        }),
      }),
    };
    await fetchAllCouriersFromFirestore(mockDb);
    assert.equal(capturedLimit, 500);
  });

  await t.test('HTTP routes surface HTTP 503 FIRESTORE_QUOTA_EXCEEDED or graceful defaults on code 8', async () => {
    serverMod.setTokenVerifierForTests(async () => ({
      uid: 'vendor_quota_1',
      email: 'vendor.quota@livralink.bj',
      email_verified: true,
    }));

    const quotaErr: any = new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.');
    quotaErr.code = 8;
    const quotaDb = {
      collection: () => ({
        limit: () => ({
          get: async () => {
            throw quotaErr;
          },
        }),
        get: async () => {
          throw quotaErr;
        },
        doc: () => ({
          get: async () => {
            throw quotaErr;
          },
          set: async () => {
            throw quotaErr;
          },
        }),
      }),
    };
    serverMod.setFirestoreAdminForTests(quotaDb);

    const cfgRes = await fetch(`${baseUrl}/api/public/config`);
    assert.equal(cfgRes.status, 200);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.success, true);
    assert.equal(cfgBody.source, 'defaults_quota_fallback');
    assert.equal(cfgBody.quotaExceeded, true);

    const createRes = await fetch(`${baseUrl}/api/deliveries`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer vendor-quota-tok',
      },
      body: JSON.stringify({
        clientName: 'Client Quota',
        clientPhone: '+22997001122',
        pickupLocation: { lat: 6.37, lng: 2.39, commune: 'Cotonou', name: 'Boutique' },
        dropoffLocation: { lat: 6.38, lng: 2.41, commune: 'Cotonou', name: 'Client' },
      }),
    });
    assert.equal(createRes.status, 503);
    const createBody = await createRes.json();
    assert.equal(createBody.success, false);
    assert.equal(createBody.code, 'FIRESTORE_QUOTA_EXCEEDED');
  });

  await t.test('Multi-instance config consistency: missing docs are not negatively cached and GET /api/platform/config reflects out-of-band updates', async () => {
    let remoteDoc: Record<string, any> | null = null;
    const sharedMockDb = {
      collection: (name: string) => ({
        doc: (id: string) => ({
          get: async () => {
            if (name === 'system_config' && id === 'platform_settings' && remoteDoc) {
              return { exists: true, data: () => ({ ...remoteDoc }) };
            }
            return { exists: false, data: () => undefined };
          },
          set: async (data: Record<string, any>) => {
            if (name === 'system_config' && id === 'platform_settings') {
              remoteDoc = { ...(remoteDoc || {}), ...data };
            }
          },
        }),
      }),
    };

    invalidatePlatformConfigCache(sharedMockDb);

    // 1. Instance B reads before doc exists (e.g., during delivery assign) -> returns defaults without pinning negative cache
    const initial = await loadPlatformConfigBundle(sharedMockDb);
    assert.equal(initial.source, 'defaults');

    // 2. Instance A writes platform_settings out-of-band (bypassing Instance B's cache)
    remoteDoc = {
      pricingRules: { baseFeeFCFA: 1000, extraPerKmFCFA: 100, commissionRatePercent: 10 },
      pricing: { baseFeeFCFA: 1000, pricePerKmFCFA: 100 },
    };

    // 3. Next read on Instance B sees 'firestore' immediately without waiting 30s TTL
    const afterRemoteCreate = await loadPlatformConfigBundle(sharedMockDb);
    assert.equal(afterRemoteCreate.source, 'firestore');
    assert.equal(afterRemoteCreate.bundle.pricing.baseFeeFCFA, 1000);

    // 4. Instance A updates v1 -> v2 out-of-band; authenticated GET /api/platform/config sees v2 immediately
    remoteDoc = {
      pricingRules: { baseFeeFCFA: 1350, extraPerKmFCFA: 120, commissionRatePercent: 10 },
      pricing: { baseFeeFCFA: 1350, pricePerKmFCFA: 120 },
    };

    serverMod.setFirestoreAdminForTests(sharedMockDb as any);
    serverMod.setTokenVerifierForTests(async () => ({
      uid: 'vendor_cfg_sync',
      email: 'vendor-cfg@livralink.bj',
      email_verified: true,
    }));

    const cfgRes = await fetch(`${baseUrl}/api/platform/config`, {
      headers: { Authorization: 'Bearer vendor-cfg-tok' },
    });
    assert.equal(cfgRes.status, 200);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.source, 'firestore');
    assert.equal(cfgBody.pricingRules.baseFeeFCFA, 1350);
  });
});

test('Node.js / Vite / Firebase runtime compatibility non-regression suite', async () => {
  const rootDir = process.cwd();
  const guardedFiles = [
    'src/firebase/config.ts',
    'src/hooks/useVersionUpdate.ts',
    'src/utils/serviceWorkerRegistration.ts',
  ];

  // 1. No unguarded direct import.meta.env.DEV or import.meta.env.VITE_FIREBASE_* accesses.
  for (const relPath of guardedFiles) {
    const content = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
    assert.equal(
      /import\.meta\.env\.DEV/.test(content),
      false,
      `${relPath} must not access unguarded import.meta.env.DEV (breaks Node.js/tsx)`
    );
    assert.equal(
      /import\.meta\.env\??\.VITE_FIREBASE_/.test(content),
      false,
      `${relPath} must read VITE_FIREBASE_* through centralized viteEnv helper`
    );
  }

  // 2. Centralized viteEnv helper: safe defaults when import.meta.env is absent, normal reading when provided.
  const viteEnvMod = await import('../config/viteEnv');
  assert.equal(viteEnvMod.isViteDev(), false);
  assert.equal(viteEnvMod.getViteEnvVar('VITE_FIREBASE_PROJECT_ID', 'fallback-id'), 'fallback-id');
  assert.equal(viteEnvMod.shouldUseFirebaseEmulators(), false);

  assert.equal(viteEnvMod.isViteDev({ DEV: true }), true);
  assert.equal(viteEnvMod.isViteDev({ DEV: false }), false);
  assert.equal(viteEnvMod.isViteDev({ DEV: 'true' }), false);
  assert.equal(
    viteEnvMod.getViteEnvVar('VITE_FIREBASE_PROJECT_ID', 'fallback-id', {
      VITE_FIREBASE_PROJECT_ID: 'custom-project',
    }),
    'custom-project'
  );

  // 3. Emulators require BOTH Vite DEV === true AND explicit VITE_FIREBASE_USE_EMULATORS === 'true'.
  assert.equal(viteEnvMod.shouldUseFirebaseEmulators({ DEV: false, VITE_FIREBASE_USE_EMULATORS: 'true' }), false);
  assert.equal(viteEnvMod.shouldUseFirebaseEmulators({ DEV: true, VITE_FIREBASE_USE_EMULATORS: 'false' }), false);
  assert.equal(viteEnvMod.shouldUseFirebaseEmulators({ DEV: true }), false);
  assert.equal(viteEnvMod.shouldUseFirebaseEmulators({ DEV: true, VITE_FIREBASE_USE_EMULATORS: 'true' }), true);

  // 4. Firestore startup diagnostic probe runs in browsers (dev/prod) and stays disabled in Node.js/test.
  assert.equal(viteEnvMod.shouldRunFirestoreStartupProbe(), false);
  assert.equal(viteEnvMod.shouldRunFirestoreStartupProbe({ hasWindow: false, nodeEnv: 'production' }), false);
  assert.equal(viteEnvMod.shouldRunFirestoreStartupProbe({ hasWindow: true, nodeEnv: 'test' }), false);
  assert.equal(viteEnvMod.shouldRunFirestoreStartupProbe({ hasWindow: true, nodeEnv: 'development' }), true);
  assert.equal(viteEnvMod.shouldRunFirestoreStartupProbe({ hasWindow: true, nodeEnv: 'production' }), true);

  // 5. Firebase config preserves production config, singleton, emulator ports, and demo project ID.
  const fbConfigContent = fs.readFileSync(path.join(rootDir, 'src/firebase/config.ts'), 'utf8');
  assert.match(fbConfigContent, /shouldUseFirebaseEmulators\(\)/);
  assert.match(fbConfigContent, /connectAuthEmulator\(auth,\s*'http:\/\/127\.0\.0\.1:9099'/);
  assert.match(fbConfigContent, /connectFirestoreEmulator\(db,\s*'127\.0\.0\.1',\s*8080\)/);
  assert.match(fbConfigContent, /connectStorageEmulator\(storage,\s*'127\.0\.0\.1',\s*9199\)/);
  assert.match(fbConfigContent, /if \(shouldRunFirestoreStartupProbe\(\)\)\s*\{\s*testFirestoreConnection\(\);/);
  assert.equal(viteEnvMod.EMULATOR_PROJECT_ID, 'demo-livralink-p0-test');

  const fbMod = await import('../firebase/config');
  assert.equal(fbMod.firebaseConfig.projectId, 'gen-lang-client-0654978401');
  assert.equal(fbMod.firebaseConfig.storageBucket, 'gen-lang-client-0654978401.firebasestorage.app');
  assert.equal(fbMod.isCustomFirebaseConfigured(), true);

  // 6. Direct Node.js imports of useVersionUpdate and serviceWorkerRegistration succeed cleanly.
  const hookMod = await import('../hooks/useVersionUpdate');
  assert.equal(typeof hookMod.useVersionUpdate, 'function');

  const swMod = await import('../utils/serviceWorkerRegistration');
  assert.equal((await swMod.registerServiceWorkerWithWorkbox()).isRegistered, false);
  assert.equal(await swMod.checkForSWUpdate(), false);
  assert.equal(swMod.isSWUpdateWaiting(), false);
  await swMod.applySWUpdate();

  // 7. Update notification listener registration and unsubscribe work safely without DOM.
  let notified = false;
  const unsubscribe = swMod.onSWUpdateAvailable((waiting) => {
    if (waiting) notified = true;
  });
  assert.equal(typeof unsubscribe, 'function');
  assert.equal(notified, false);
  unsubscribe();

  // 8. In Vite dev mode, Service Worker stays disabled and unregisters stale registrations.
  const prevWindow = (globalThis as any).window;
  const prevNavigator = (globalThis as any).navigator;
  let unregisteredCount = 0;
  try {
    (globalThis as any).window = {};
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          getRegistrations: async () => [
            {
              unregister: async () => {
                unregisteredCount += 1;
                return true;
              },
            },
          ],
        },
      },
    });
    const devStatus = await swMod.registerServiceWorkerWithWorkbox({ env: { DEV: true } });
    assert.equal(devStatus.isRegistered, false);
    assert.equal(devStatus.wbInstance, null);
    assert.equal(devStatus.registration, null);
    assert.equal(unregisteredCount, 1);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = prevWindow;
    }
    if (prevNavigator === undefined) {
      delete (globalThis as any).navigator;
    } else {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNavigator });
    }
  }
});

