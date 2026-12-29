import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  createSystemBackup,
  MAX_DOCS_PER_EXPORTED_COLLECTION,
  restoreSystemBackup,
} from '../server/systemBackupService';
import { listAdminAuditLogs } from '../server/adminAuditService';
import { handleMobileMoneyWebhook } from '../server/paymentService';

process.env.NODE_ENV = 'test';

function createMockDb() {
  const docs = new Map<string, Record<string, any>>();
  const queryCalls: string[] = [];

  const makeSnap = (docPath: string, data?: Record<string, any>) => ({
    exists: Boolean(data),
    id: docPath.split('/').pop() || docPath,
    data: () => (data ? structuredClone(data) : undefined),
  });

  const makeDocRef = (docPath: string) => ({
    path: docPath,
    id: docPath.split('/').pop() || docPath,
    async get() {
      return makeSnap(docPath, docs.get(docPath));
    },
    async set(data: Record<string, any>, opts?: { merge?: boolean }) {
      if (opts?.merge && docs.has(docPath)) {
        docs.set(docPath, { ...structuredClone(docs.get(docPath)!), ...structuredClone(data) });
      } else {
        docs.set(docPath, structuredClone(data));
      }
    },
    async update(data: Record<string, any>) {
      const base = docs.get(docPath);
      if (!base) throw new Error(`Missing doc: ${docPath}`);
      docs.set(docPath, { ...structuredClone(base), ...structuredClone(data) });
    },
    async delete() {
      docs.delete(docPath);
    },
  });

  const buildQuery = (
    basePath: string,
    filters: Array<{ field: string; op: string; value: any }>,
    orderField?: string,
    orderDir: 'asc' | 'desc' = 'asc',
    max?: number
  ): any => ({
    where(field: string, op: string, value: any) {
      queryCalls.push(`where:${basePath}:${field}${op}${String(value)}`);
      return buildQuery(basePath, [...filters, { field, op, value }], orderField, orderDir, max);
    },
    orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
      queryCalls.push(`orderBy:${basePath}:${field}:${dir}`);
      return buildQuery(basePath, filters, field, dir, max);
    },
    limit(n: number) {
      queryCalls.push(`limit:${basePath}:${n}`);
      return buildQuery(basePath, filters, orderField, orderDir, n);
    },
    async get() {
      const prefix = `${basePath}/`;
      let matched = Array.from(docs.entries())
        .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
        .map(([p, data]) => makeSnap(p, data))
        .filter((s) => {
          const d = s.data() || {};
          return filters.every((f) => (f.op === '==' ? d[f.field] === f.value : true));
        });
      if (orderField) {
        matched.sort((a, b) => {
          const av = Number((a.data() || {})[orderField] ?? 0);
          const bv = Number((b.data() || {})[orderField] ?? 0);
          return orderDir === 'desc' ? bv - av : av - bv;
        });
      }
      if (typeof max === 'number') {
        matched = matched.slice(0, max);
      }
      return { empty: matched.length === 0, docs: matched, forEach: (cb: any) => matched.forEach(cb) };
    },
  });

  return {
    docs,
    queryCalls,
    collection(name: string) {
      return {
        doc: (id: string) => makeDocRef(`${name}/${id}`),
        where: (field: string, op: string, value: any) => {
          queryCalls.push(`where:${name}:${field}${op}${String(value)}`);
          return buildQuery(name, [{ field, op, value }]);
        },
        orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') => {
          queryCalls.push(`orderBy:${name}:${field}:${dir}`);
          return buildQuery(name, [], field, dir);
        },
        limit: (n: number) => {
          queryCalls.push(`limit:${name}:${n}`);
          return buildQuery(name, [], undefined, 'asc', n);
        },
        async get() {
          queryCalls.push(`fullget:${name}`);
          return buildQuery(name, []).get();
        },
      };
    },
    batch() {
      const ops: Array<() => void> = [];
      return {
        set(ref: any, data: Record<string, any>, opts?: { merge?: boolean }) {
          ops.push(() => {
            if (opts?.merge && docs.has(ref.path)) {
              docs.set(ref.path, { ...structuredClone(docs.get(ref.path)!), ...structuredClone(data) });
            } else {
              docs.set(ref.path, structuredClone(data));
            }
          });
        },
        update(ref: any, data: Record<string, any>) {
          ops.push(() => {
            const base = docs.get(ref.path);
            if (!base) throw new Error(`Missing doc in batch: ${ref.path}`);
            docs.set(ref.path, { ...structuredClone(base), ...structuredClone(data) });
          });
        },
        delete(ref: any) {
          ops.push(() => docs.delete(ref.path));
        },
        async commit() {
          for (const op of ops) op();
        },
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const staging = new Map<string, Record<string, any> | null>();
      const tx = {
        async get(refOrQuery: any) {
          if (refOrQuery && typeof refOrQuery.path === 'string') {
            if (staging.has(refOrQuery.path)) {
              const v = staging.get(refOrQuery.path);
              return makeSnap(refOrQuery.path, v === null ? undefined : v);
            }
            return makeSnap(refOrQuery.path, docs.get(refOrQuery.path));
          }
          return refOrQuery.get();
        },
        set(ref: any, data: Record<string, any>, opts?: { merge?: boolean }) {
          const base = staging.has(ref.path) ? staging.get(ref.path) : docs.get(ref.path);
          if (opts?.merge && base) {
            staging.set(ref.path, { ...structuredClone(base), ...structuredClone(data) });
          } else {
            staging.set(ref.path, structuredClone(data));
          }
        },
        update(ref: any, data: Record<string, any>) {
          const base = staging.has(ref.path) ? staging.get(ref.path) : docs.get(ref.path);
          if (!base) throw new Error(`Missing doc in tx: ${ref.path}`);
          staging.set(ref.path, { ...structuredClone(base), ...structuredClone(data) });
        },
        delete(ref: any) {
          staging.set(ref.path, null);
        },
      };
      const result = await fn(tx);
      for (const [k, v] of staging.entries()) {
        if (v === null) docs.delete(k);
        else docs.set(k, v);
      }
      return result;
    },
  };
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

function signWavePayload(secret: string, rawBody: string, tsSec: number): string {
  const sig = crypto.createHmac('sha256', secret).update(`${tsSec}.${rawBody}`, 'utf8').digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

test('P0-3 & P0-4: firestore.rules blocks deactivated admins and enforces strictly guarded KYC/target courier claiming', () => {
  const rules = readRepoFile('firestore.rules');

  // P0-3: deactivated / suspended admin denied in isAdminFast()
  assert.match(rules, /function isAdminRecordActive\(\)/);
  assert.match(rules, /get\(adminPath\)\.data\.get\('isActive', true\) != false/);
  assert.match(rules, /accountStatus', 'actif'\) in \['suspendu', 'bloque'\]/);

  // P0-4: deliveries & priority_missions allow claiming ONLY by KYC-verified couriers,
  // ONLY from en_attente + unassigned + matching targetCourierId (when targeted),
  // ONLY self-assigning request.auth.uid, and NEVER mutating offer-queue or financial/POD fields.
  const deliveryFnStart = rules.indexOf('function canCourierUpdateDelivery');
  const deliveryFnEnd = rules.indexOf('function canVendorReadPrivateOtp');
  const deliveryFn = rules.slice(deliveryFnStart, deliveryFnEnd);
  assert.equal(deliveryFn.includes("oldStatus == 'en_attente'"), true);
  assert.equal(deliveryFn.includes('noCourierAssigned(oldData)'), true);
  assert.equal(deliveryFn.includes('oldData.targetCourierId == request.auth.uid'), true);
  assert.equal(deliveryFn.includes('getCourierId(newData) == request.auth.uid'), true);
  assert.equal(deliveryFn.includes("newData.status in ['assignee', 'acceptee']"), true);
  assert.equal(deliveryFn.includes("'candidateQueue'"), false);
  assert.equal(deliveryFn.includes("'offerAttempt'"), false);
  assert.equal(deliveryFn.includes("u.get('isKycVerified', false) == true"), true);

  const missionFnStart = rules.indexOf('function canCourierUpdateMission');
  const missionFnEnd = rules.indexOf('match /priority_missions/{missionId}');
  const missionFn = rules.slice(missionFnStart, missionFnEnd);
  assert.equal(missionFn.includes("oldStatus == 'en_attente'"), true);
  assert.equal(missionFn.includes('noCourierAssigned(oldData)'), true);
  assert.equal(missionFn.includes('oldData.targetCourierId == request.auth.uid'), true);
  assert.equal(missionFn.includes('getCourierId(newData) == request.auth.uid'), true);
  assert.equal(missionFn.includes("newData.status in ['assignee', 'acceptee']"), true);
  assert.equal(missionFn.includes("'offerAttempt'"), false);
  assert.equal(missionFn.includes("u.get('isKycVerified', false) == true"), true);

  // P0-4: AppContext runClientFallbackDispatch performs zero Firestore setDoc writes
  const appCtx = readRepoFile('src/context/AppContext.tsx');
  const fnStart = appCtx.indexOf('const runClientFallbackDispatch =');
  const fnEnd = appCtx.indexOf('const triggerStartDispatch =');
  const fallbackFn = appCtx.slice(fnStart, fnEnd);
  assert.equal(fallbackFn.includes('setDoc('), false);
  assert.equal(fallbackFn.includes('applyServerDispatchPatchToOrder'), false);
});

test('P0-5: dispatchService and server.ts use livreur_missions (no livreur-missions typo)', () => {
  const dispatchSrc = readRepoFile('src/server/dispatchService.ts');
  const serverSrc = readRepoFile('server.ts');
  assert.equal(dispatchSrc.includes('livreur-missions'), false);
  assert.equal(serverSrc.includes('livreur-missions'), false);
  assert.equal(dispatchSrc.includes("actionView: 'livreur_missions'"), true);
});

test('P0-5 & P0-8: atomic admin assign/reassign/cancel, RBAC, tour cleanup, and pre-auth large body rejection', async () => {
  const serverMod: any = await import('../../server');
  const db = createMockDb();
  serverMod.setFirestoreAdminForTests(db);
  serverMod.setTokenVerifierForTests(async (token: string) => {
    if (token === 'admin-ops') return { uid: 'adm_ops', email: 'ops@livralink.bj', email_verified: true };
    if (token === 'admin-ro') return { uid: 'adm_ro', email: 'ro@livralink.bj', email_verified: true };
    throw new Error('Invalid token');
  });

  db.docs.set('admins/adm_ops', {
    uid: 'adm_ops',
    email: 'ops@livralink.bj',
    roleId: 'super_admin',
    isActive: true,
    permissions: ['deliveries.reassign', 'deliveries.cancel', 'backups.manage'],
  });
  db.docs.set('admins/adm_ro', {
    uid: 'adm_ro',
    email: 'ro@livralink.bj',
    roleId: 'analyste_lecture',
    isActive: true,
    permissions: ['deliveries.read'],
  });

  db.docs.set('users/c1', {
    uid: 'c1',
    role: 'livreur',
    fullName: 'Livreur Un',
    isKycVerified: true,
    kycStatus: 'valide',
    status: 'en_ligne',
    isAvailable: true,
  });
  db.docs.set('users/c2', {
    uid: 'c2',
    role: 'livreur',
    fullName: 'Livreur Deux',
    isKycVerified: true,
    kycStatus: 'valide',
    status: 'en_ligne',
    isAvailable: true,
  });
  db.docs.set('deliveries/ORD-P05', {
    id: '#ORD-P05',
    merchantId: 'vendor_1',
    status: 'en_attente',
    deliveryFee: 1500,
    distanceKm: 5,
    pickupLocation: { commune: 'Cotonou' },
    dropoffLocation: { commune: 'Calavi' },
  });

  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // P0-8: unauthenticated large payload rejected with 401 before mediaUploadJsonParser runs
    const bigBody = JSON.stringify({ orderId: 'ORD-P05', kind: 'photo', dataUrl: 'x'.repeat(120_000) });
    const unauthUpload = await fetch(`${baseUrl}/api/pod/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bigBody,
    });
    assert.equal(unauthUpload.status, 401);

    const unauthBackup = await fetch(`${baseUrl}/api/system/backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { x: 'y'.repeat(120_000) } }),
    });
    assert.equal(unauthBackup.status, 401);

    // P0-5: admin without deliveries.reassign denied on /assign
    const roAssign = await fetch(`${baseUrl}/api/admin/deliveries/ORD-P05/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-ro' },
      body: JSON.stringify({ courierId: 'c1' }),
    });
    assert.equal(roAssign.status, 403);

    // P0-5: assign succeeds on en_attente and marks courier en_course/isAvailable=false
    const assignOk = await fetch(`${baseUrl}/api/admin/deliveries/ORD-P05/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-ops' },
      body: JSON.stringify({ courierId: 'c1' }),
    });
    assert.equal(assignOk.status, 200);
    assert.equal(db.docs.get('users/c1')!.status, 'en_course');
    assert.equal(db.docs.get('users/c1')!.isAvailable, false);
    const assignNotif = Array.from(db.docs.entries()).find(
      ([k, v]) => k.startsWith('notifications/') && v.recipientId === 'c1'
    );
    assert.ok(assignNotif);
    assert.equal(assignNotif[1].actionView, 'livreur_missions');

    // P0-5: second /assign on already-assigned delivery is blocked (409)
    const doubleAssign = await fetch(`${baseUrl}/api/admin/deliveries/ORD-P05/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-ops' },
      body: JSON.stringify({ courierId: 'c2' }),
    });
    assert.equal(doubleAssign.status, 409);

    // Attach order to a tour belonging to c1
    db.docs.get('deliveries/ORD-P05')!.tourId = 'tour_c1';
    db.docs.get('deliveries/ORD-P05')!.batchGroupId = 'tour_c1';
    db.docs.set('courier_tours/tour_c1', {
      id: 'tour_c1',
      courierId: 'c1',
      status: 'active',
      orderDocIds: ['ORD-P05'],
      orderIds: ['#ORD-P05'],
      stopSequence: [{ orderDocId: 'ORD-P05', type: 'pickup' }],
    });

    // P0-5: reassign moves order from c1 -> c2, releases c1, cancels empty tour, marks c2 busy
    const reassignOk = await fetch(`${baseUrl}/api/admin/deliveries/ORD-P05/reassign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-ops' },
      body: JSON.stringify({ courierId: 'c2', reason: 'Panne moto' }),
    });
    assert.equal(reassignOk.status, 200);
    assert.equal(db.docs.get('users/c1')!.status, 'en_ligne');
    assert.equal(db.docs.get('users/c1')!.isAvailable, true);
    assert.equal(db.docs.get('users/c2')!.status, 'en_course');
    assert.equal(db.docs.get('users/c2')!.isAvailable, false);
    assert.equal(db.docs.get('courier_tours/tour_c1')!.status, 'cancelled');
    assert.equal(db.docs.get('deliveries/ORD-P05')!.tourId, null);

    // P0-5: cancel releases c2 back to en_ligne and blocks subsequent reassign
    const cancelOk = await fetch(`${baseUrl}/api/admin/deliveries/ORD-P05/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-ops' },
      body: JSON.stringify({ reason: 'Demande client' }),
    });
    assert.equal(cancelOk.status, 200);
    assert.equal(db.docs.get('users/c2')!.status, 'en_ligne');
    assert.equal(db.docs.get('users/c2')!.isAvailable, true);

    const reassignCancelled = await fetch(`${baseUrl}/api/admin/deliveries/ORD-P05/reassign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-ops' },
      body: JSON.stringify({ courierId: 'c1', reason: 'Tentative sur annulée' }),
    });
    assert.equal(reassignCancelled.status, 409);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
  }
});

test('P0-6: payout webhook enforces currency XOF, mandatory amount, valid state transition, S2S lookup, and rejects retired FedaPay', async () => {
  const db = createMockDb();
  const secret = 'test-wave-secret-p06-secure';
  const nowSec = Math.floor(Date.now() / 1000);
  const idemId = 'idem_p06_locked';
  db.docs.set(`payout_idempotency/${idemId}`, {
    uid: 'courier_p06',
    reservedAmount: 5000,
    status: 'locked',
    providerMode: 'wave',
    providerReference: 'WAVE_REF_LOCKED',
  });

  // Retired FedaPay webhook MUST be rejected even with a matching HMAC signature
  const retiredRaw = JSON.stringify({
    event: 'payout.succeeded',
    id: 'evt_retired_feda',
    data: { reference: 'WAVE_REF_LOCKED', currency: 'XOF', amount: 5000, status: 'succeeded' },
  });
  const retiredSig = `t=${nowSec},s=${crypto.createHmac('sha256', secret).update(`${nowSec}.${retiredRaw}`, 'utf8').digest('hex')}`;
  const retiredRes = await handleMobileMoneyWebhook(db as any, {
    rawBody: Buffer.from(retiredRaw),
    headers: { 'x-fedapay-signature': retiredSig },
    env: { NODE_ENV: 'production', PAYOUT_PROVIDER_MODE: 'wave', MOBILE_MONEY_WEBHOOK_SECRET: secret },
    nowMs: nowSec * 1000,
  });
  assert.equal(retiredRes.ok, false);
  assert.equal(retiredRes.status, 401);
  assert.equal(retiredRes.code, 'INVALID_WEBHOOK_SIGNATURE');

  // Missing currency -> 422
  const noCurrencyRaw = JSON.stringify({
    event: 'payout.succeeded',
    id: 'evt_no_cur',
    data: { reference: 'WAVE_REF_LOCKED', amount: 5000, status: 'succeeded' },
  });
  const noCurRes = await handleMobileMoneyWebhook(db as any, {
    rawBody: Buffer.from(noCurrencyRaw),
    headers: { 'wave-signature': signWavePayload(secret, noCurrencyRaw, nowSec) },
    env: { NODE_ENV: 'production', PAYOUT_PROVIDER_MODE: 'wave', MOBILE_MONEY_WEBHOOK_SECRET: secret },
    nowMs: nowSec * 1000,
  });
  assert.equal(noCurRes.ok, false);
  assert.equal(noCurRes.status, 422);
  assert.equal(noCurRes.code, 'INVALID_CURRENCY');

  // Missing amount -> 422
  const noAmountRaw = JSON.stringify({
    event: 'payout.succeeded',
    id: 'evt_no_amt',
    data: { reference: 'WAVE_REF_LOCKED', currency: 'XOF', status: 'succeeded' },
  });
  const noAmtRes = await handleMobileMoneyWebhook(db as any, {
    rawBody: Buffer.from(noAmountRaw),
    headers: { 'wave-signature': signWavePayload(secret, noAmountRaw, nowSec) },
    env: { NODE_ENV: 'production', PAYOUT_PROVIDER_MODE: 'wave', MOBILE_MONEY_WEBHOOK_SECRET: secret },
    nowMs: nowSec * 1000,
  });
  assert.equal(noAmtRes.ok, false);
  assert.equal(noAmtRes.status, 422);
  assert.equal(noAmtRes.code, 'AMOUNT_MISMATCH');

  // Invalid state ('locked') cannot transition directly to 'committed' -> 409
  const lockedRaw = JSON.stringify({
    event: 'payout.succeeded',
    id: 'evt_locked',
    data: { reference: 'WAVE_REF_LOCKED', currency: 'XOF', amount: 5000, status: 'succeeded' },
  });
  const lockedRes = await handleMobileMoneyWebhook(db as any, {
    rawBody: Buffer.from(lockedRaw),
    headers: { 'wave-signature': signWavePayload(secret, lockedRaw, nowSec) },
    env: {
      NODE_ENV: 'production',
      PAYOUT_PROVIDER_MODE: 'wave',
      MOBILE_MONEY_WEBHOOK_SECRET: secret,
      MOBILE_MONEY_API_BASE_URL: 'https://api.wave.com',
      MOBILE_MONEY_API_KEY: 'wave-key',
    },
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'WAVE_REF_LOCKED', status: 'succeeded', amount: 5000, currency: 'XOF' }),
      text: async () => JSON.stringify({ id: 'WAVE_REF_LOCKED', status: 'succeeded' }),
    }) as any,
    nowMs: nowSec * 1000,
  });
  assert.equal(lockedRes.ok, false);
  assert.equal(lockedRes.status, 409);
  assert.equal(lockedRes.code, 'INVALID_PAYOUT_STATE');

  // Phase 1 P0: Kkiapay does NOT support payout S2S lookup — MUST block fail-closed without calling pay-in endpoint
  db.docs.set('payout_idempotency/idem_p06_kk', {
    uid: 'courier_p06',
    reservedAmount: 4000,
    status: 'processing',
    providerMode: 'kkiapay',
    providerReference: 'KK_REF_1',
  });
  let kkPayInEndpointCalled = false;
  const kkRaw = JSON.stringify({
    event: 'payout.succeeded',
    id: 'evt_kk_1',
    data: { reference: 'KK_REF_1', currency: 'XOF', amount: 4000, status: 'succeeded' },
  });
  const kkRes = await handleMobileMoneyWebhook(db as any, {
    rawBody: Buffer.from(kkRaw),
    headers: { 'x-kkiapay-secret': secret },
    env: {
      NODE_ENV: 'production',
      PAYOUT_PROVIDER_MODE: 'kkiapay',
      MOBILE_MONEY_WEBHOOK_SECRET: secret,
      MOBILE_MONEY_API_BASE_URL: 'https://api.kkiapay.test',
      MOBILE_MONEY_API_KEY: 'kk-key',
    },
    httpPost: async () => {
      kkPayInEndpointCalled = true;
      throw new Error('Must never fall back to Kkiapay pay-in endpoint for payouts');
    },
    nowMs: nowSec * 1000,
  });
  assert.equal(kkPayInEndpointCalled, false);
  assert.equal(kkRes.ok, false);
  assert.equal(kkRes.status, 422);
  assert.equal(kkRes.code, 'S2S_VERIFICATION_FAILED');
});

test('P0-7: send-reset-code avoids OTP generation on unknown accounts, strips OTP from subject, and hides SMTP env names', () => {
  const serverSrc = readRepoFile('server.ts');
  const routeStart = serverSrc.indexOf("app.post('/api/auth/send-reset-code'");
  const routeEnd = serverSrc.indexOf("app.post('/api/auth/verify-reset-code'");
  const routeSrc = serverSrc.slice(routeStart, routeEnd);

  assert.equal(routeSrc.includes("subject: 'Votre code de réinitialisation LivraLink'"), true);
  assert.equal(routeSrc.includes('subject: `Votre code de réinitialisation LivraLink : ${rawCode}`'), false);
  assert.equal(routeSrc.includes('res.status(200).json({'), true);
  assert.equal(routeSrc.includes('GMAIL_SMTP_USER / GMAIL_SMTP_PASS'), false);
  assert.equal(routeSrc.includes('${smtpErrorMessage'), false);
});

test('P0-9: listAdminAuditLogs uses bounded orderBy + limit query', async () => {
  const db = createMockDb();
  db.docs.set('admin_audit_logs/a1', {
    id: 'a1',
    adminEmail: 'a@b.bj',
    category: 'system',
    action: 'TEST',
    createdAtMs: 1000,
  });
  const logs = await listAdminAuditLogs(db as any, { limit: 25 });
  assert.equal(logs.length, 1);
  assert.ok(db.queryCalls.includes('orderBy:admin_audit_logs:createdAtMs:desc'));
  assert.ok(db.queryCalls.includes('limit:admin_audit_logs:25'));
  assert.equal(db.queryCalls.includes('fullget:admin_audit_logs'), false);
});

test('P0-10: restoreSystemBackup strips sensitive financial/privilege fields and flags truncated backups', async () => {
  const db = createMockDb();
  db.docs.set('users/u_p10', {
    uid: 'u_p10',
    fullName: 'Old Name',
    walletBalanceFCFA: 500,
    role: 'admin',
    isKycVerified: true,
    accountStatus: 'actif',
    isSuperAdmin: true,
    permissions: ['*'],
  });
  db.docs.set('deliveries/d_p10', {
    id: '#D-P10',
    status: 'en_cours',
    paymentStatus: 'unpaid',
    paidAmountFCFA: 0,
    walletCreditApplied: false,
    commissionApplied: false,
    clientNote: 'Old note',
  });

  const backup = await createSystemBackup(db as any, { includeCollections: ['users', 'deliveries'] });

  // Simulate live state moving forward before restore
  db.docs.set('users/u_p10', {
    uid: 'u_p10',
    fullName: 'Live Name',
    walletBalanceFCFA: 99_000,
    role: 'vendeur',
    isKycVerified: false,
    accountStatus: 'suspendu',
    isSuperAdmin: false,
    permissions: [],
  });
  db.docs.set('deliveries/d_p10', {
    id: '#D-P10',
    status: 'livree',
    paymentStatus: 'paid',
    paidAmountFCFA: 5000,
    walletCreditApplied: true,
    commissionApplied: true,
    clientNote: 'Live note',
  });

  const restored = await restoreSystemBackup(db as any, {
    backupId: backup.backupId,
    applyToFirestore: true,
  });
  assert.equal(restored.integrityVerified, true);
  assert.ok(restored.strippedSensitiveFieldsCount > 0);
  // Sensitive live user fields MUST remain intact
  assert.equal(db.docs.get('users/u_p10')!.walletBalanceFCFA, 99_000);
  assert.equal(db.docs.get('users/u_p10')!.role, 'vendeur');
  assert.equal(db.docs.get('users/u_p10')!.isKycVerified, false);
  assert.equal(db.docs.get('users/u_p10')!.accountStatus, 'suspendu');
  assert.equal(db.docs.get('users/u_p10')!.isSuperAdmin, false);
  // Non-sensitive profile restored
  assert.equal(db.docs.get('users/u_p10')!.fullName, 'Old Name');
  // Sensitive ledger-backed delivery fields MUST remain intact on existing delivery
  assert.equal(db.docs.get('deliveries/d_p10')!.paymentStatus, 'paid');
  assert.equal(db.docs.get('deliveries/d_p10')!.paidAmountFCFA, 5000);
  assert.equal(db.docs.get('deliveries/d_p10')!.walletCreditApplied, true);
  assert.equal(db.docs.get('deliveries/d_p10')!.commissionApplied, true);

  // Truncation detection when collection exceeds MAX_DOCS_PER_EXPORTED_COLLECTION
  const bigDb = createMockDb();
  for (let i = 0; i < MAX_DOCS_PER_EXPORTED_COLLECTION + 5; i++) {
    bigDb.docs.set(`announcements/ann_${i}`, { id: `ann_${i}`, title: `T${i}` });
  }
  const bigBackup = await createSystemBackup(bigDb as any, { includeCollections: ['announcements'] });
  assert.deepEqual(bigBackup.truncatedCollections, ['announcements']);
  assert.ok(bigBackup.warning && bigBackup.warning.includes('announcements'));
});

test('Stabilization: Firebase Admin/Auth test isolation, getActiveDb email routing, and fail-closed OTP HMAC', async (t) => {
  const serverMod = await import('../../server');
  const httpServer = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

  const prevSalt = process.env.OTP_SECRET_SALT;
  const prevPodSalt = process.env.POD_OTP_HMAC_SECRET;

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    serverMod.setP0SecurityForTests(null);
    serverMod.setP1EmailServiceForTests(null);
    if (prevSalt === undefined) delete process.env.OTP_SECRET_SALT;
    else process.env.OTP_SECRET_SALT = prevSalt;
    if (prevPodSalt === undefined) delete process.env.POD_OTP_HMAC_SECRET;
    else process.env.POD_OTP_HMAC_SECRET = prevPodSalt;
    await new Promise<void>((resolve, reject) => httpServer.close((err) => (err ? reject(err) : resolve())));
  });

  // 1. Without emulator env or mock DB, /api/public/config responds 200 immediately without GCP metadata
  serverMod.setFirestoreAdminForTests(null);
  const pubRes = await fetch(`${baseUrl}/api/public/config`);
  assert.equal(pubRes.status, 200);
  const pubBody = await pubRes.json();
  assert.equal(pubBody.success, true);
  assert.equal(pubBody.source, 'defaults');

  // 2. /api/security/audit reports firestoreAdminInitialized=false cleanly when unmocked
  serverMod.setTokenVerifierForTests(async (tok) => {
    if (tok === 'super-admin-tok') {
      return { uid: 'super_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    }
    throw new Error('Invalid token');
  });

  const auditNoDbRes = await fetch(`${baseUrl}/api/security/audit`, {
    headers: { Authorization: 'Bearer super-admin-tok' },
  });
  assert.equal(auditNoDbRes.status, 200);
  const auditNoDbBody = await auditNoDbRes.json();
  assert.equal(auditNoDbBody.readiness.firestoreAdminInitialized, false);

  // 3. Injecting mock DB immediately propagates to getActiveDb() AND getP1EmailService()
  const mockDb = createMockDb();
  mockDb.docs.set('users/vendor_email_1', {
    uid: 'vendor_email_1',
    role: 'vendeur',
    fullName: 'Boutique Test',
    email: 'boutique@livralink.bj',
  });
  serverMod.setFirestoreAdminForTests(mockDb as any);

  const emailCfgRes = await fetch(`${baseUrl}/api/admin/email/config`, {
    headers: { Authorization: 'Bearer super-admin-tok' },
  });
  assert.equal(emailCfgRes.status, 200);
  const emailCfgBody = await emailCfgRes.json();
  assert.equal(emailCfgBody.config.persistence, 'firestore');

  const broadcastRes = await fetch(`${baseUrl}/api/admin/broadcast`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super-admin-tok' },
    body: JSON.stringify({
      title: 'Maintenance planifiée',
      message: 'Service normal à Cotonou.',
      audience: 'vendeurs',
      channel: 'notification',
    }),
  });
  assert.equal(broadcastRes.status, 200);
  const broadcastBody = await broadcastRes.json();
  assert.equal(broadcastBody.notificationsSent, 1);

  // 4. Sensitive OTP route fails closed with HTTP 503 when HMAC secret is missing or < 32 chars
  delete process.env.OTP_SECRET_SALT;
  delete process.env.POD_OTP_HMAC_SECRET;
  const noSaltRes = await fetch(`${baseUrl}/api/auth/send-reset-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'client@livralink.bj' }),
  });
  assert.equal(noSaltRes.status, 503);

  process.env.OTP_SECRET_SALT = 'short-secret-under-32-chars';
  const shortSaltRes = await fetch(`${baseUrl}/api/auth/send-reset-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'client@livralink.bj' }),
  });
  assert.equal(shortSaltRes.status, 503);

  // 5. Production and Firebase Emulator initialization paths remain enabled
  const serverSrc = readRepoFile('server.ts');
  assert.ok(serverSrc.includes('!isTestRuntimeEnv || hasFirebaseEmulatorHost || hasExplicitServiceAccountJson'));
  const runnerSrc = readRepoFile('scripts/run-tests.mjs');
  assert.ok(runnerSrc.includes("NODE_ENV: 'test'"));
});

