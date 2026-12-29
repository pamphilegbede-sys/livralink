import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { resolveVendorWalletDisplayState } from '../components/vendeur/VendeurWalletPanel';
import {
  DEFAULT_LEGACY_PAYOUT_CUTOFF_MS,
  FINANCIAL_COLLECTIONS,
  OFFICIAL_FIREBASE_STORAGE_BUCKET,
  recordManualSettlementBatch,
} from '../server/financialLedgerService';
import {
  createP0SecurityService,
  getPayoutIdempotencyDocId,
  isTrustedFirebaseStorageUrl,
} from '../server/p0Security';
import { handleMobileMoneyWebhook } from '../server/paymentService';
import {
  ACTIVE_SETTLEMENT_BACKUP_COLLECTION,
  createSystemBackup,
  DEPRECATED_LEGACY_BACKUP_COLLECTIONS,
  SAFE_BACKUP_COLLECTIONS,
  SAFE_RESTORE_COLLECTIONS,
} from '../server/systemBackupService';
import { executeDeliveryStatusSync } from '../utils/deliveryStatusSync';

process.env.NODE_ENV = 'test';

const WEBHOOK_SECRET = 'livralink-p2p3-audit-webhook-secret-2026!';

function signWavePayload(secret: string, rawBody: string, timestampSec = Math.floor(Date.now() / 1000)): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

function createInMemoryDb(seed: Record<string, Record<string, any>> = {}, options?: { failCollection?: string }) {
  const store = new Map<string, Record<string, any>>();
  for (const [k, v] of Object.entries(seed)) {
    store.set(k, structuredClone(v));
  }
  let txQueue: Promise<any> = Promise.resolve();

  const makeSnap = (docPath: string, data: Record<string, any> | undefined) => {
    const id = docPath.split('/').pop() || '';
    return {
      id,
      ref: makeDocRef(docPath),
      exists: Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const makeDocRef = (docPath: string): any => ({
    id: docPath.split('/').pop() || '',
    path: docPath,
    get: async () => makeSnap(docPath, store.get(docPath)),
    set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      if (opts?.merge && store.has(docPath)) {
        store.set(docPath, { ...store.get(docPath)!, ...structuredClone(data) });
      } else {
        store.set(docPath, structuredClone(data));
      }
    },
    update: async (patch: Record<string, any>) => {
      if (!store.has(docPath)) throw new Error(`NOT_FOUND: ${docPath}`);
      store.set(docPath, { ...store.get(docPath)!, ...structuredClone(patch) });
    },
    delete: async () => {
      store.delete(docPath);
    },
  });

  const runQuery = (colPath: string, filters: Array<[string, string, any]>, maxLimit?: number) => {
    if (options?.failCollection && colPath === options.failCollection) {
      throw new Error(`FIRESTORE_INDEX_OR_PERMISSION_ERROR:${colPath}`);
    }
    const prefix = `${colPath}/`;
    let docs: any[] = [];
    for (const [k, v] of store.entries()) {
      if (!k.startsWith(prefix)) continue;
      if (k.slice(prefix.length).includes('/')) continue;
      let match = true;
      for (const [field, op, val] of filters) {
        if (op === '==' && v[field] !== val) match = false;
        if (op === '!=' && v[field] === val) match = false;
        if (op === 'in' && (!Array.isArray(val) || !val.includes(v[field]))) match = false;
      }
      if (match) docs.push(makeSnap(k, v));
    }
    if (maxLimit && maxLimit > 0) docs = docs.slice(0, maxLimit);
    return {
      empty: docs.length === 0,
      size: docs.length,
      docs,
      forEach: (cb: (snap: any) => void) => docs.forEach(cb),
    };
  };

  const makeQuery = (colPath: string, filters: Array<[string, string, any]> = [], maxLimit?: number): any => ({
    where: (f: string, op: string, v: any) => makeQuery(colPath, [...filters, [f, op, v]], maxLimit),
    orderBy: () => makeQuery(colPath, filters, maxLimit),
    limit: (n: number) => makeQuery(colPath, filters, n),
    get: async () => runQuery(colPath, filters, maxLimit),
  });

  const db = {
    docs: store,
    collection: (colPath: string) => ({
      doc: (id: string) => makeDocRef(`${colPath}/${id}`),
      where: (f: string, op: string, v: any) => makeQuery(colPath, [[f, op, v]]),
      orderBy: () => makeQuery(colPath, []),
      limit: (n: number) => makeQuery(colPath, [], n),
      get: async () => runQuery(colPath, []),
    }),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
          ops.push(() => {
            if (opts?.merge && store.has(ref.path)) {
              store.set(ref.path, { ...store.get(ref.path)!, ...structuredClone(data) });
            } else {
              store.set(ref.path, structuredClone(data));
            }
          });
        },
        update: (ref: any, patch: Record<string, any>) => {
          ops.push(() => {
            if (!store.has(ref.path)) throw new Error(`NOT_FOUND: ${ref.path}`);
            store.set(ref.path, { ...store.get(ref.path)!, ...structuredClone(patch) });
          });
        },
        delete: (ref: any) => {
          ops.push(() => store.delete(ref.path));
        },
        commit: async () => {
          for (const op of ops) op();
        },
      };
    },
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const next = txQueue.then(async () => {
        const stagedWrites: Array<() => void> = [];
        const tx = {
          get: async (refOrQuery: any) => {
            if (typeof refOrQuery?.path === 'string') {
              return makeSnap(refOrQuery.path, store.get(refOrQuery.path));
            }
            return refOrQuery.get();
          },
          set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
            stagedWrites.push(() => {
              if (opts?.merge && store.has(ref.path)) {
                store.set(ref.path, { ...store.get(ref.path)!, ...structuredClone(data) });
              } else {
                store.set(ref.path, structuredClone(data));
              }
            });
          },
          update: (ref: any, patch: Record<string, any>) => {
            stagedWrites.push(() => {
              if (!store.has(ref.path)) throw new Error(`NOT_FOUND: ${ref.path}`);
              store.set(ref.path, { ...store.get(ref.path)!, ...structuredClone(patch) });
            });
          },
          delete: (ref: any) => {
            stagedWrites.push(() => store.delete(ref.path));
          },
        };
        const result = await fn(tx);
        for (const apply of stagedWrites) apply();
        return result;
      });
      txQueue = next.catch(() => {});
      return next;
    },
  };

  return db;
}

// =========================================================================
// NEW-08 : SÉCURITÉ DES PREUVES POD
// =========================================================================
test('NEW-08: isTrustedFirebaseStorageUrl enforces official bucket, pod/{orderId}/ prefix, and rejects traversal/foreign buckets/cross-order URLs', () => {
  const b = OFFICIAL_FIREBASE_STORAGE_BUCKET;

  // Valid official URLs
  assert.equal(isTrustedFirebaseStorageUrl('/api/pod/media?path=pod%2FLL-900%2Fsig.png', 'LL-900'), true);
  assert.equal(
    isTrustedFirebaseStorageUrl(`https://firebasestorage.googleapis.com/v0/b/${b}/o/pod%2FLL-900%2Fphoto_1.jpg?alt=media&token=abc`, '#LL-900'),
    true
  );
  assert.equal(
    isTrustedFirebaseStorageUrl(`https://storage.googleapis.com/${b}/pod/LL-900/sig.png`, 'LL-900'),
    true
  );

  // Rejected: wrong bucket, wrong orderId, wrong prefix, traversal, credentials, external URL
  assert.equal(
    isTrustedFirebaseStorageUrl('https://firebasestorage.googleapis.com/v0/b/evil-bucket.appspot.com/o/pod%2FLL-900%2Fsig.png', 'LL-900'),
    false
  );
  assert.equal(
    isTrustedFirebaseStorageUrl('https://storage.googleapis.com/another-project-bucket/pod/LL-900/sig.png', 'LL-900'),
    false
  );
  assert.equal(
    isTrustedFirebaseStorageUrl(`https://firebasestorage.googleapis.com/v0/b/${b}/o/pod%2FLL-OTHER%2Fsig.png`, 'LL-900'),
    false
  );
  assert.equal(
    isTrustedFirebaseStorageUrl(`https://firebasestorage.googleapis.com/v0/b/${b}/o/refund_proofs%2FLL-900%2Fsig.png`, 'LL-900'),
    false
  );
  assert.equal(
    isTrustedFirebaseStorageUrl(`https://firebasestorage.googleapis.com/v0/b/${b}/o/pod%2FLL-900%2Fnested%2Fsig.png`, 'LL-900'),
    false
  );
  assert.equal(
    isTrustedFirebaseStorageUrl(`https://firebasestorage.googleapis.com/v0/b/${b}/o/pod%2F..%2FLL-900%2Fsig.png`, 'LL-900'),
    false
  );
  assert.equal(
    isTrustedFirebaseStorageUrl(`https://user:pass@firebasestorage.googleapis.com/v0/b/${b}/o/pod%2FLL-900%2Fsig.png`, 'LL-900'),
    false
  );
  assert.equal(
    isTrustedFirebaseStorageUrl('https://evil.example.com/pod/LL-900/sig.png', 'LL-900'),
    false
  );
});

// =========================================================================
// NEW-09 : DURCISSEMENT FALLBACK LEGACY & RÉGULARISATION CONTRÔLÉE
// =========================================================================
test('NEW-09: Legacy payout fallback requires verifiable existence and historical age; blocks recent/ambiguous payouts with traceable anomalies and controlled admin regularization', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const nowMs = DEFAULT_LEGACY_PAYOUT_CUTOFF_MS + 30 * 86_400_000;
  const nowSec = Math.floor(nowMs / 1000);
  const anomalies: Array<{ type: string; details: string }> = [];

  const recentKey = 'recent_nowt_1';
  const recentDocId = getPayoutIdempotencyDocId('c_recent', recentKey);
  const ambigKey = 'ambig_nots_1';
  const ambigDocId = getPayoutIdempotencyDocId('c_ambig', ambigKey);
  const histKey = 'hist_valid_1';
  const histDocId = getPayoutIdempotencyDocId('c_hist', histKey);
  const frozenKey = 'hist_frozen_1';
  const frozenDocId = getPayoutIdempotencyDocId('c_frozen', frozenKey);

  const db = createInMemoryDb({
    'users/c_recent': { uid: 'c_recent', role: 'livreur', courierWalletBalanceFCFA: 5000, walletBalanceFCFA: 9000 },
    'users/c_ambig': { uid: 'c_ambig', role: 'livreur', courierWalletBalanceFCFA: 4000, walletBalanceFCFA: 8000 },
    'users/c_hist': { uid: 'c_hist', role: 'livreur', courierWalletBalanceFCFA: 1000, walletBalanceFCFA: 3000, legacyWalletFrozen: false },
    'users/c_frozen': { uid: 'c_frozen', role: 'livreur', courierWalletBalanceFCFA: 1000, walletBalanceFCFA: 3000, legacyWalletBalanceFCFA: 3000, legacyWalletFrozen: true },

    // 1. Recent payout WITHOUT walletType even with legacy wtx doc -> MUST NEVER reactivate walletBalanceFCFA
    [`payout_idempotency/${recentDocId}`]: {
      id: recentDocId,
      uid: 'c_recent',
      idempotencyKey: recentKey,
      amount: 2000,
      reservedAmount: 2000,
      status: 'processing',
      providerMode: 'mtn_momo',
      providerReference: '11111111-1111-4111-8111-111111110101',
      createdAt: nowMs - 60_000,
    },
    [`wallet_transactions/wtx_${recentDocId}`]: {
      id: `wtx_${recentDocId}`,
      uid: 'c_recent',
      amountFCFA: 2000,
      status: 'processing',
      createdAt: nowMs - 60_000,
    },
    'payout_user_locks/c_recent': { uid: 'c_recent', activeDocKeyId: recentDocId, status: 'processing' },

    // 2. Ambiguous payout WITHOUT any timestamp -> refused automatically
    [`payout_idempotency/${ambigDocId}`]: {
      id: ambigDocId,
      uid: 'c_ambig',
      idempotencyKey: ambigKey,
      amount: 1500,
      reservedAmount: 1500,
      status: 'uncertain',
    },
    [`wallet_transactions/wtx_${ambigDocId}`]: {
      id: `wtx_${ambigDocId}`,
      uid: 'c_ambig',
      amountFCFA: 1500,
      status: 'uncertain',
    },

    // 3. Verifiable historical payout (< cutoff + existing wtx) -> still works cleanly
    [`payout_idempotency/${histDocId}`]: {
      id: histDocId,
      uid: 'c_hist',
      idempotencyKey: histKey,
      amount: 1200,
      reservedAmount: 1200,
      status: 'processing',
      providerMode: 'wave',
      providerReference: 'WAVE_HIST_P2P3_1',
      createdAt: DEFAULT_LEGACY_PAYOUT_CUTOFF_MS - 30 * 86_400_000,
    },
    [`wallet_transactions/wtx_${histDocId}`]: {
      id: `wtx_${histDocId}`,
      uid: 'c_hist',
      amountFCFA: 1200,
      status: 'processing',
      createdAt: DEFAULT_LEGACY_PAYOUT_CUTOFF_MS - 30 * 86_400_000,
    },

    // 4. Frozen historical payout requiring controlled admin regularization
    [`payout_idempotency/${frozenDocId}`]: {
      id: frozenDocId,
      uid: 'c_frozen',
      walletType: 'legacy',
      idempotencyKey: frozenKey,
      amount: 2500,
      reservedAmount: 2500,
      status: 'uncertain',
      providerMode: 'mtn_momo',
      providerReference: '11111111-1111-4111-8111-111111110102',
      createdAt: DEFAULT_LEGACY_PAYOUT_CUTOFF_MS - 45 * 86_400_000,
    },
    [`wallet_transactions/wtx_${frozenDocId}`]: {
      id: `wtx_${frozenDocId}`,
      uid: 'c_frozen',
      amountFCFA: 2500,
      status: 'uncertain',
      createdAt: DEFAULT_LEGACY_PAYOUT_CUTOFF_MS - 45 * 86_400_000,
    },
    'payout_user_locks/c_frozen': { uid: 'c_frozen', activeDocKeyId: frozenDocId, status: 'uncertain' },
  });

  const prevBaseUrl = process.env.MOBILE_MONEY_API_BASE_URL;
  const prevApiKey = process.env.MOBILE_MONEY_API_KEY;
  process.env.MOBILE_MONEY_API_BASE_URL = 'https://sandbox.momodeveloper.mtn.com';
  process.env.MOBILE_MONEY_API_KEY = 'test-momo-key';

  serverMod.setFirestoreAdminForTests(db as any);
  serverMod.setPaymentHttpGetterForTests(async (url: string) => {
    const isFrozen = url.includes('11111111-1111-4111-8111-111111110102');
    const ref = isFrozen ? '11111111-1111-4111-8111-111111110102' : '11111111-1111-4111-8111-111111110101';
    const amt = isFrozen ? 2500 : 2000;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: 'FAILED',
        amount: String(amt),
        currency: 'XOF',
        financialTransactionId: ref,
      }),
      text: async () => JSON.stringify({ status: 'FAILED', amount: String(amt), currency: 'XOF' }),
    } as any;
  });
  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'admin-tok') return { uid: 'admin_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    throw new Error('Unauthorized');
  });

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setPaymentHttpGetterForTests(null);
    serverMod.setTokenVerifierForTests(null);
    if (prevBaseUrl === undefined) delete process.env.MOBILE_MONEY_API_BASE_URL;
    else process.env.MOBILE_MONEY_API_BASE_URL = prevBaseUrl;
    if (prevApiKey === undefined) delete process.env.MOBILE_MONEY_API_KEY;
    else process.env.MOBILE_MONEY_API_KEY = prevApiKey;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const sendWh = async (payload: Record<string, any>) => {
    const raw = JSON.stringify(payload);
    return handleMobileMoneyWebhook(db as any, {
      rawBody: Buffer.from(raw),
      headers: { 'wave-signature': signWavePayload(WEBHOOK_SECRET, raw, nowSec) },
      env: {
        NODE_ENV: 'production',
        PAYOUT_PROVIDER_MODE: 'wave',
        MOBILE_MONEY_WEBHOOK_SECRET: WEBHOOK_SECRET,
        MOBILE_MONEY_API_BASE_URL: 'https://api.wave.com',
        MOBILE_MONEY_API_KEY: 'wave-p2p3-key',
      },
      httpGet: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          id: payload.data.providerReference,
          status: payload.data.status,
          amount: payload.data.amountFCFA,
          currency: payload.data.currency,
        }),
        text: async () => JSON.stringify(payload.data),
      }) as any,
      nowMs,
      onAnomaly: (type, details) => anomalies.push({ type, details }),
    });
  };

  // Ensure c_recent and c_ambig fixtures have providerMode and providerReference for strict S2S lookup
  db.docs.set(`payout_idempotency/${recentDocId}`, {
    ...db.docs.get(`payout_idempotency/${recentDocId}`),
    providerMode: 'wave',
    providerReference: 'WAVE_REC_P2P3_1',
  });
  db.docs.set(`payout_idempotency/${ambigDocId}`, {
    ...db.docs.get(`payout_idempotency/${ambigDocId}`),
    providerMode: 'wave',
    providerReference: 'WAVE_AMB_P2P3_1',
  });

  // A. Recent payout without walletType -> blocked automatically, anomaly logged, walletBalanceFCFA untouched
  const recWh = await sendWh({
    eventId: 'evt_rec_1',
    event: 'payout.failed',
    data: {
      uid: 'c_recent',
      payoutIdempotencyKey: recentKey,
      providerReference: 'WAVE_REC_P2P3_1',
      amountFCFA: 2000,
      currency: 'XOF',
      status: 'failed',
    },
  });
  assert.equal(recWh.ok, false);
  assert.equal(recWh.status, 409);
  assert.equal(recWh.code, 'RECENT_PAYOUT_MISSING_WALLET_TYPE');
  assert.equal(recWh.requiresAdminRegularization, true);
  assert.ok(recWh.regularizationProcedure);
  assert.equal(db.docs.get('users/c_recent')?.walletBalanceFCFA, 9000);
  assert.ok(anomalies.some((a) => a.type === 'PAYOUT_RECENT_LEGACY_BLOCKED'));
  assert.equal(db.docs.get(`financial_anomalies/anom_payout_${recentDocId}`)?.code, 'RECENT_PAYOUT_MISSING_WALLET_TYPE');

  // B. Ambiguous missing timestamp -> blocked automatically, anomaly logged
  const ambWh = await sendWh({
    eventId: 'evt_amb_1',
    event: 'payout.succeeded',
    data: {
      uid: 'c_ambig',
      payoutIdempotencyKey: ambigKey,
      providerReference: 'WAVE_AMB_P2P3_1',
      amountFCFA: 1500,
      currency: 'XOF',
      status: 'succeeded',
    },
  });
  assert.equal(ambWh.ok, false);
  assert.equal(ambWh.status, 409);
  assert.equal(ambWh.code, 'AMBIGUOUS_LEGACY_PAYOUT');
  assert.equal(ambWh.requiresAdminRegularization, true);
  assert.ok(db.docs.get(`financial_anomalies/anom_payout_${ambigDocId}`));

  // C. Verifiable pre-cutoff historical payout -> still allowed cleanly
  const histWh = await sendWh({
    eventId: 'evt_hist_1',
    event: 'payout.succeeded',
    data: {
      uid: 'c_hist',
      payoutIdempotencyKey: histKey,
      providerReference: 'WAVE_HIST_P2P3_1',
      amountFCFA: 1200,
      currency: 'XOF',
      status: 'succeeded',
    },
  });
  assert.equal(histWh.ok, true);
  assert.equal(histWh.payoutStatus, 'committed');

  // D. Controlled admin regularization via HTTP
  // D1: Attempting to regularize recent payout onto legacy_historical is strictly forbidden (409)
  const badRegRes = await fetch(`${baseUrl}/api/admin/wallet/reconcile-payout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'c_recent',
      idempotencyKey: recentKey,
      resolution: 'compensate_failed',
      reason: 'Tentative sur legacy',
      manualRegularization: {
        targetCompartment: 'legacy_historical',
        justification: 'Tentative de réactivation legacy récente interdite',
      },
    }),
  });
  assert.equal(badRegRes.status, 409);
  assert.equal((await badRegRes.json()).code, 'RECENT_PAYOUT_LEGACY_FORBIDDEN');
  assert.equal(db.docs.get('users/c_recent')?.walletBalanceFCFA, 9000);

  // D2: Regularizing recent payout cleanly onto isolated 'courier' compartment succeeds
  const okRecentReg = await fetch(`${baseUrl}/api/admin/wallet/reconcile-payout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'c_recent',
      idempotencyKey: recentKey,
      resolution: 'compensate_failed',
      reason: 'Echec PSP confirmé sur retrait livreur',
      manualRegularization: {
        targetCompartment: 'courier',
        justification: 'Justificatif PSP SasPay vérifié : compte livreur isolé',
      },
    }),
  });
  assert.equal(okRecentReg.status, 200);
  const okRecentJson = await okRecentReg.json();
  assert.equal(okRecentJson.regularizedFromAnomaly, true);
  assert.equal(okRecentJson.regularizationTargetCompartment, 'courier');
  assert.equal(okRecentJson.restoredBalance, 7000);
  assert.equal(db.docs.get('users/c_recent')?.courierWalletBalanceFCFA, 7000);
  assert.equal(db.docs.get('users/c_recent')?.walletBalanceFCFA, 9000);
  assert.equal(db.docs.get('payout_user_locks/c_recent'), undefined);

  // D3: Frozen legacy historical failure blocked without manualRegularization, then regularized via legacy_historical archive
  const frozenBlocked = await fetch(`${baseUrl}/api/admin/wallet/reconcile-payout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'c_frozen',
      idempotencyKey: frozenKey,
      resolution: 'compensate_failed',
      reason: 'Check frozen block',
    }),
  });
  assert.equal(frozenBlocked.status, 409);
  const frozenBlockedJson = await frozenBlocked.json();
  assert.equal(frozenBlockedJson.code, 'LEGACY_WALLET_FROZEN');
  assert.equal(frozenBlockedJson.requiresAdminRegularization, true);

  const frozenRegularized = await fetch(`${baseUrl}/api/admin/wallet/reconcile-payout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'c_frozen',
      idempotencyKey: frozenKey,
      resolution: 'compensate_failed',
      reason: 'Régularisation archive gelée',
      manualRegularization: {
        targetCompartment: 'legacy_historical',
        justification: 'Preuve bancaire échec historique vérifiée pour archivage gelé',
      },
    }),
  });
  assert.equal(frozenRegularized.status, 200);
  assert.equal(db.docs.get('users/c_frozen')?.legacyWalletBalanceFCFA, 5500);
  assert.equal(db.docs.get('users/c_frozen')?.legacyWalletFrozen, true);
  assert.equal(db.docs.get('users/c_frozen')?.walletBalanceFCFA, 3000); // untouched!
  assert.ok(db.docs.get(`legacy_wallet_archives/leg_reg_${frozenDocId}`));
  assert.equal(db.docs.get('payout_user_locks/c_frozen'), undefined);
});

// =========================================================================
// NEW-07 : FICHE ADMIN LIVREUR SANS POLLUTION LEGACY
// =========================================================================
test('NEW-07: GET /api/admin/couriers/:uid/details isolates legacy wallet_transactions from active stats and removes cross-fallback to walletBalanceFCFA', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const db = createInMemoryDb({
    'users/c_iso_07': {
      uid: 'c_iso_07',
      role: 'livreur',
      fullName: 'Courier Isolé',
      courierWalletBalanceFCFA: 0, // zero active isolated balance
      walletBalanceFCFA: 9500, // legacy balance MUST NOT leak into walletBalanceFCFA or courierWalletBalanceFCFA
      legacyWalletBalanceFCFA: 9500,
      legacyWalletFrozen: true,
      passwordHash: 'SECRET_SHOULD_STRIP',
    },
    [`${FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS}/cwt_active_1`]: {
      id: 'cwt_active_1',
      uid: 'c_iso_07',
      type: 'platform_commission',
      orderDocId: 'ORD_ACT_1',
      amountFCFA: 250,
      status: 'committed',
      createdAt: 2000,
    },
    'wallet_transactions/leg_old_pollute': {
      id: 'leg_old_pollute',
      uid: 'c_iso_07',
      type: 'platform_commission',
      orderDocId: 'ORD_LEG_1',
      amountFCFA: 5000,
      status: 'committed',
      createdAt: 1000,
    },
  });

  serverMod.setFirestoreAdminForTests(db as any);
  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'admin-tok') return { uid: 'admin_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    throw new Error('Unauthorized');
  });

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const res = await fetch(`${baseUrl}/api/admin/couriers/c_iso_07/details`, {
    headers: { Authorization: 'Bearer admin-tok' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.stats.courierWalletBalanceFCFA, 0);
  assert.equal(body.stats.walletBalanceFCFA, 0);
  assert.equal(body.stats.legacyWalletBalanceFCFA, 9500);
  assert.equal(body.stats.legacyWalletFrozen, true);
  // Active commission paid excludes the 5000 FCFA legacy ledger transaction!
  assert.equal(body.stats.totalCommissionPaid, 250);
  assert.equal(body.walletTransactions.length, 1);
  assert.equal(body.walletTransactions[0].id, 'cwt_active_1');
  assert.equal(body.legacyTransactions.length, 1);
  assert.equal(body.legacyTransactions[0].id, 'leg_old_pollute');
  assert.equal(body.courier.passwordHash, undefined);
});

// =========================================================================
// NEW-10 : COHÉRENCE UI PORTEFEUILLE VENDEUR & SYNC POST-POD
// =========================================================================
test('NEW-10: resolveVendorWalletDisplayState fails closed when settledAvailableFCFA is missing and deliveryStatusSync writes courierWalletBalanceFCFA only', async () => {
  // Missing settledAvailableFCFA must fail closed to 0 FCFA (never fallback to vendorWalletBalanceFCFA or walletBalanceFCFA)
  const missingSettled = resolveVendorWalletDisplayState({
    vendorWalletBalanceFCFA: 45000,
    walletBalanceFCFA: 99000,
    unsettledBalanceFCFA: 45000,
    pendingEscrowFCFA: 12000,
    regularizationDebtFCFA: 0,
  });
  assert.equal(missingSettled.isSettledStatusAvailable, false);
  assert.equal(missingSettled.settledAvailableFCFA, 0);
  assert.equal(missingSettled.vendorBalanceFCFA, 45000);
  assert.equal(missingSettled.canWithdraw, false);
  assert.ok(missingSettled.settlementUnavailableMessage?.includes('0 FCFA retirable'));

  // Missing vendorWalletBalanceFCFA must NOT fallback to legacy walletBalanceFCFA
  const missingVendorBal = resolveVendorWalletDisplayState({
    walletBalanceFCFA: 88000,
    settledAvailableFCFA: 0,
  });
  assert.equal(missingVendorBal.vendorBalanceFCFA, 0);
  assert.equal(missingVendorBal.settledAvailableFCFA, 0);
  assert.equal(missingVendorBal.canWithdraw, false);

  // Explicit settled funds with zero debt -> withdrawable allowed
  const okVendor = resolveVendorWalletDisplayState({
    vendorWalletBalanceFCFA: 30000,
    settledAvailableFCFA: 15000,
    unsettledBalanceFCFA: 15000,
    pendingEscrowFCFA: 5000,
    regularizationDebtFCFA: 0,
  });
  assert.equal(okVendor.isSettledStatusAvailable, true);
  assert.equal(okVendor.settledAvailableFCFA, 15000);
  assert.equal(okVendor.canWithdraw, true);
  assert.equal(okVendor.settlementUnavailableMessage, null);

  // deliveryStatusSync updates courierWalletBalanceFCFA even if only walletBalanceAfterFCFA is provided, never touching legacy walletBalanceFCFA
  const baseOrder: any = {
    id: '#LL-N10',
    clientName: 'Client',
    clientPhone: '+22997000001',
    itemDescription: 'Colis',
    itemValueCOD: 5000,
    deliveryFee: 1000,
    status: 'en_cours',
    courierId: 'c_n10',
    courier: { id: 'c_n10', name: 'Ali' },
    pickupLocation: { name: 'Shop', commune: 'Cotonou', address: 'A' },
    dropoffLocation: { name: 'Dest', commune: 'Cotonou', address: 'B' },
    createdAt: '10:00',
    timeline: [{ stepNumber: 1, title: 'Créée', description: '', status: 'completed' }],
  };
  let deliveries = [structuredClone(baseOrder)];
  let selected: any = structuredClone(baseOrder);
  let couriers: any[] = [{ id: 'c_n10', courierWalletBalanceFCFA: 1000, walletBalanceFCFA: 7777, totalDeliveries: 0, completedDeliveries: 0, status: 'en_course' }];
  let profile: any = { uid: 'c_n10', courierWalletBalanceFCFA: 1000, walletBalanceFCFA: 7777 };

  const syncRes = await executeDeliveryStatusSync({
    orderId: '#LL-N10',
    cleanDocId: 'LL-N10',
    newStatus: 'livree',
    isSupervisory: true,
    previousOrder: baseOrder,
    previousSelectedDelivery: baseOrder,
    currentUserProfileUid: 'c_n10',
    completePodEndpoint: async () => ({
      ok: true,
      status: 200,
      data: {
        success: true,
        courierWalletBalanceAfterFCFA: 1900,
        walletBalanceAfterFCFA: 1900,
        walletCreditApplied: true,
        walletCreditAmountFCFA: 900,
        courierReleasedOnline: true,
      },
    }),
    persistNonPodStatus: async () => {},
    setDeliveries: (u) => { deliveries = u(deliveries); },
    setSelectedDelivery: (u) => { selected = u(selected); },
    setCouriers: (u) => { couriers = u(couriers); },
    setUserProfile: (u) => { profile = u(profile); },
    showToast: () => {},
  });

  assert.equal(syncRes.ok, true);
  assert.equal(couriers[0].courierWalletBalanceFCFA, 1900);
  assert.equal(couriers[0].walletBalanceFCFA, 7777);
  assert.equal(profile.courierWalletBalanceFCFA, 1900);
  assert.equal(profile.walletBalanceFCFA, 7777);
});

// =========================================================================
// NEW-11 : ENRICHISSEMENT & SÉCURISATION FICHE ADMIN VENDEUR
// =========================================================================
test('NEW-11: GET /api/admin/merchants/:uid/details returns isolated financial compartments, settlements, refunds, debts, sanitizes secrets, enforces RBAC and propagates errors', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const db = createInMemoryDb({
    'users/vendor_n11': {
      uid: 'vendor_n11',
      role: 'vendeur',
      storeName: 'Boutique Bénin',
      vendorWalletBalanceFCFA: 15000,
      walletBalanceFCFA: 42000,
      regularizationDebtFCFA: 1200,
      regularizationBlocked: true,
      passwordHash: 'SHOULD_NOT_LEAK',
      mfaSecret: 'TOP_SECRET',
    },
    'deliveries/ORD_V1': {
      id: '#ORD_V1',
      merchantId: 'vendor_n11',
      status: 'livree',
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      itemValueCOD: 10000,
      deliveryFee: 1000,
      vendorCreditApplied: true,
      vendorCreditAmountFCFA: 10000,
    },
    'deliveries/ORD_V2': {
      id: '#ORD_V2',
      merchantId: 'vendor_n11',
      status: 'livree',
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      itemValueCOD: 5000,
      deliveryFee: 1000,
      vendorCreditApplied: true,
      vendorCreditAmountFCFA: 5000,
    },
    'deliveries/ORD_ESC_3': {
      id: '#ORD_ESC_3',
      merchantId: 'vendor_n11',
      status: 'en_cours',
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      itemValueCOD: 7000,
      deliveryFee: 1000,
      vendorCreditApplied: false,
    },
    [`${FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS}/vwt_1`]: {
      id: 'vwt_1',
      uid: 'vendor_n11',
      type: 'vendor_order_earning',
      direction: 'credit',
      orderDocId: 'ORD_V1',
      amountFCFA: 10000,
      status: 'committed',
      createdAt: 1000,
    },
    [`${FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS}/vwt_2`]: {
      id: 'vwt_2',
      uid: 'vendor_n11',
      type: 'vendor_order_earning',
      direction: 'credit',
      orderDocId: 'ORD_V2',
      amountFCFA: 5000,
      status: 'committed',
      createdAt: 2000,
    },
    [`${FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING}/stl_ord_ORD_V1`]: {
      id: 'stl_ord_ORD_V1',
      merchantId: 'vendor_n11',
      orderDocId: 'ORD_V1',
      settlementStatus: 'settled',
      withdrawableEligible: true,
      grossAmountFCFA: 11000,
    },
    [`${FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER}/esc_ORD_ESC_3`]: {
      id: 'esc_ORD_ESC_3',
      merchantId: 'vendor_n11',
      orderDocId: 'ORD_ESC_3',
      status: 'pending_pod',
      vendorProductAmountFCFA: 7000,
    },
    [`${FINANCIAL_COLLECTIONS.REFUNDS}/ref_v1`]: {
      id: 'ref_v1',
      orderDocId: 'ORD_V2',
      targetUid: 'client_1',
      amountFCFA: 2000,
      status: 'completed',
      completedAt: 3000,
    },
    [`${FINANCIAL_COLLECTIONS.REGULARIZATION_DEBTS}/reg_v1`]: {
      id: 'reg_v1',
      uid: 'vendor_n11',
      amountFCFA: 1200,
      remainingAmountFCFA: 1200,
      status: 'open',
    },
  });

  serverMod.setFirestoreAdminForTests(db as any);
  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'admin-tok') return { uid: 'admin_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    if (tok === 'vendor-tok') return { uid: 'vendor_n11', email: 'v@livralink.bj', email_verified: true };
    throw new Error('Unauthorized');
  });

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // Unauthorized vendor caller -> 403
  const unauthRes = await fetch(`${baseUrl}/api/admin/merchants/vendor_n11/details`, {
    headers: { Authorization: 'Bearer vendor-tok' },
  });
  assert.equal(unauthRes.status, 403);

  // Authorized admin caller -> full enriched response without secret leak
  const res = await fetch(`${baseUrl}/api/admin/merchants/vendor_n11/details`, {
    headers: { Authorization: 'Bearer admin-tok' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.vendor.storeName, 'Boutique Bénin');
  assert.equal(body.vendor.passwordHash, undefined);
  assert.equal(body.vendor.mfaSecret, undefined);
  assert.equal(body.stats.vendorWalletBalanceFCFA, 15000);
  assert.equal(body.stats.settledAvailableFCFA, 10000);
  assert.equal(body.stats.unsettledBalanceFCFA, 5000);
  assert.equal(body.stats.pendingEscrowFCFA, 7000);
  assert.equal(body.stats.regularizationDebtFCFA, 1200);
  assert.equal(body.stats.regularizationBlocked, true);
  assert.equal(body.stats.totalRefundsFCFA, 2000);
  assert.equal(body.stats.legacyWalletBalanceFCFA, 42000);
  assert.equal(body.walletTransactions.length, 2);
  assert.equal(body.settlements.length, 1);
  assert.equal(body.refunds.length, 1);
  assert.equal(body.regularizationDebts.length, 1);
  assert.equal(body.escrowEntries.length, 1);

  // Critical collection failure must NOT be swallowed silently
  const failDb = createInMemoryDb(
    { 'users/vendor_n11': { uid: 'vendor_n11', role: 'vendeur' } },
    { failCollection: FINANCIAL_COLLECTIONS.REFUNDS }
  );
  serverMod.setFirestoreAdminForTests(failDb as any);
  const failRes = await fetch(`${baseUrl}/api/admin/merchants/vendor_n11/details`, {
    headers: { Authorization: 'Bearer admin-tok' },
  });
  assert.equal(failRes.status, 500);
});

// =========================================================================
// NEW-12 : ALIGNEMENT CONFIGURATION BACKUP SUR PSP_SETTLEMENT_TRACKING
// =========================================================================
test('NEW-12: Backup configuration aligns active settlements onto psp_settlement_tracking and clearly documents payout_settlement_batches deprecation without losing historical data', async () => {
  assert.equal(ACTIVE_SETTLEMENT_BACKUP_COLLECTION, 'psp_settlement_tracking');
  assert.ok(SAFE_BACKUP_COLLECTIONS.includes(ACTIVE_SETTLEMENT_BACKUP_COLLECTION));
  assert.ok(DEPRECATED_LEGACY_BACKUP_COLLECTIONS.includes('payout_settlement_batches'));
  assert.equal(SAFE_RESTORE_COLLECTIONS.includes('psp_settlement_tracking' as any), false);
  assert.equal(SAFE_RESTORE_COLLECTIONS.includes('payout_settlement_batches' as any), false);

  const db = createInMemoryDb({
    [`${ACTIVE_SETTLEMENT_BACKUP_COLLECTION}/stl_1`]: { id: 'stl_1', grossAmountFCFA: 10000, settlementStatus: 'settled' },
    'payout_settlement_batches/legacy_b1': { id: 'legacy_b1', amountFCFA: 5000 },
  });

  const backup = await createSystemBackup(db as any, { nowMs: 1_790_000_000_000 });
  assert.equal(backup.activeSettlementCollection, 'psp_settlement_tracking');
  assert.deepEqual(backup.deprecatedCollectionsIncluded, ['payout_settlement_batches']);
  assert.equal(backup.collectionsSummary?.psp_settlement_tracking, 1);
  assert.equal(backup.collectionsSummary?.payout_settlement_batches, 1);
});

// =========================================================================
// NEW-13 : VALIDATION STRICTE RECORDMANUALSETTLEMENTBATCH
// =========================================================================
test('NEW-13: recordManualSettlementBatch enforces finite positive integer bounds, valid date, rejects net > gross without explicit justification, and preserves idempotency', async () => {
  const proofUrl = `https://firebasestorage.googleapis.com/v0/b/${OFFICIAL_FIREBASE_STORAGE_BUCKET}/o/refund_proofs%2Fstl_1%2Freleve.pdf`;
  const makeDb = () =>
    createInMemoryDb({
      'deliveries/ORD_STL_1': {
        id: '#ORD_STL_1',
        merchantId: 'v_stl_1',
        customerPaymentMode: 'full_online',
        paymentStatus: 'paid',
        paidAmountFCFA: 10000,
      },
    });

  // Invalid amounts: NaN, Infinity, negative, zero, decimal, excessive
  for (const [gross, net] of [
    [NaN, 5000],
    [10000, Infinity],
    [-10000, 5000],
    [10000, -100],
    [10000, 0],
    [10000, 9500.5],
    [10000, 600_000_000],
  ]) {
    const res = await recordManualSettlementBatch(makeDb() as any, {
      adminUid: 'admin_1',
      adminEmail: 'Pamphile.gbede@gmail.com',
      batchReference: 'SASPAY-BATCH-INVALID',
      settledDateIso: '2026-12-01T10:00:00.000Z',
      grossAmountFCFA: gross,
      netReceivedAmountFCFA: net,
      proofUrl,
      orderDocIds: ['ORD_STL_1'],
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.code, 'INVALID_AMOUNT');
  }

  // netReceivedAmountFCFA > grossAmountFCFA refused without explicit justification (422)
  const dbNetGtGross = makeDb();
  const netGtRes = await recordManualSettlementBatch(dbNetGtGross as any, {
    adminUid: 'admin_1',
    adminEmail: 'Pamphile.gbede@gmail.com',
    batchReference: 'SASPAY-BATCH-OVER',
    settledDateIso: '2026-12-01T10:00:00.000Z',
    grossAmountFCFA: 10000,
    netReceivedAmountFCFA: 12000,
    proofUrl,
    orderDocIds: ['ORD_STL_1'],
  });
  assert.equal(netGtRes.ok, false);
  assert.equal(netGtRes.status, 422);
  assert.equal(netGtRes.code, 'NET_EXCEEDS_GROSS');

  // allowNetExceedingGross=true with short reason -> 400
  const shortReasonRes = await recordManualSettlementBatch(dbNetGtGross as any, {
    adminUid: 'admin_1',
    adminEmail: 'Pamphile.gbede@gmail.com',
    batchReference: 'SASPAY-BATCH-OVER',
    settledDateIso: '2026-12-01T10:00:00.000Z',
    grossAmountFCFA: 10000,
    netReceivedAmountFCFA: 12000,
    proofUrl,
    orderDocIds: ['ORD_STL_1'],
    allowNetExceedingGross: true,
    netExceedingGrossReason: 'trop court',
  });
  assert.equal(shortReasonRes.ok, false);
  assert.equal(shortReasonRes.status, 400);
  assert.equal(shortReasonRes.code, 'NET_EXCEEDS_GROSS_REASON_REQUIRED');

  // Invalid date -> 400
  const badDateRes = await recordManualSettlementBatch(makeDb() as any, {
    adminUid: 'admin_1',
    adminEmail: 'Pamphile.gbede@gmail.com',
    batchReference: 'SASPAY-BATCH-DATE',
    settledDateIso: 'not-a-valid-date',
    grossAmountFCFA: 10000,
    netReceivedAmountFCFA: 9800,
    proofUrl,
    orderDocIds: ['ORD_STL_1'],
  });
  assert.equal(badDateRes.ok, false);
  assert.equal(badDateRes.status, 400);
  assert.equal(badDateRes.code, 'INVALID_SETTLED_DATE');

  // Valid justified net > gross override + idempotent duplicate rejection
  const dbOk = makeDb();
  const okOverride = await recordManualSettlementBatch(dbOk as any, {
    adminUid: 'admin_1',
    adminEmail: 'Pamphile.gbede@gmail.com',
    batchReference: 'SASPAY-BATCH-ADJ-2026',
    settledDateIso: '2026-12-01T10:00:00.000Z',
    grossAmountFCFA: 10000,
    netReceivedAmountFCFA: 10500,
    proofUrl,
    orderDocIds: ['ORD_STL_1'],
    allowNetExceedingGross: true,
    netExceedingGrossReason: 'Remboursement frais SasPay crédité sur ce bordereau',
  });
  assert.equal(okOverride.ok, true);
  assert.equal(okOverride.status, 201);
  const storedBatch = dbOk.docs.get(`${FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING}/${okOverride.batchId}`);
  assert.equal(storedBatch?.netExceedingGrossJustified, true);
  assert.equal(storedBatch?.observedFeeDeltaFCFA, -500);

  // Replay same batch reference -> 409 idempotency protection
  const dupRes = await recordManualSettlementBatch(dbOk as any, {
    adminUid: 'admin_1',
    adminEmail: 'Pamphile.gbede@gmail.com',
    batchReference: 'SASPAY-BATCH-ADJ-2026',
    settledDateIso: '2026-12-01T10:00:00.000Z',
    grossAmountFCFA: 10000,
    netReceivedAmountFCFA: 10500,
    proofUrl,
    orderDocIds: ['ORD_STL_1'],
    allowNetExceedingGross: true,
    netExceedingGrossReason: 'Remboursement frais SasPay crédité sur ce bordereau',
  });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.status, 409);
  assert.equal(dupRes.code, 'DUPLICATE_SETTLEMENT_BATCH');
});
