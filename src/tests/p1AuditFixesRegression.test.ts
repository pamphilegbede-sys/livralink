import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { computeFinanceSummaryMetrics } from '../server/financeSummaryHelper';
import { FINANCIAL_COLLECTIONS } from '../server/financialLedgerService';
import { createP0SecurityService, getPayoutIdempotencyDocId } from '../server/p0Security';
import { handleMobileMoneyWebhook } from '../server/paymentService';
import { DEFAULT_PLATFORM_CONFIG_BUNDLE as DEFAULT_PLATFORM_CONFIG } from '../utils/pricingCalculator';

process.env.NODE_ENV = 'test';

const WEBHOOK_SECRET = 'livralink-p1-audit-webhook-secret-2026!';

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
// NEW-04 : RÉCONCILIATION DES RETRAITS SASPAY / WEBHOOKS & ADMIN
// =========================================================================
test('NEW-04: payout webhook updates isolated vendor & courier ledgers, handles duplicates/concurrency/failures, locks legacy fallback, and refuses invalid walletType', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const anomalies: Array<{ type: string; details: string }> = [];

  const vendorIdemKey = 'v_payout_ok_1';
  const vendorDocId = getPayoutIdempotencyDocId('vendor_n4', vendorIdemKey);
  const courierIdemKey = 'c_payout_ok_1';
  const courierDocId = getPayoutIdempotencyDocId('courier_n4', courierIdemKey);
  const courierFailKey = 'c_payout_fail_1';
  const courierFailDocId = getPayoutIdempotencyDocId('courier_n4', courierFailKey);
  const legacyKey = 'leg_payout_hist_1';
  const legacyDocId = getPayoutIdempotencyDocId('legacy_u_n4', legacyKey);
  const frozenLegacyKey = 'leg_payout_frozen_1';
  const frozenLegacyDocId = getPayoutIdempotencyDocId('legacy_frozen_n4', frozenLegacyKey);
  const badKey = 'bad_payout_nowt_1';
  const badDocId = getPayoutIdempotencyDocId('bad_u_n4', badKey);

  const db = createInMemoryDb({
    'users/vendor_n4': { uid: 'vendor_n4', role: 'vendeur', vendorWalletBalanceFCFA: 5000, walletBalanceFCFA: 9999 },
    'users/courier_n4': { uid: 'courier_n4', role: 'livreur', courierWalletBalanceFCFA: 2000, walletBalanceFCFA: 7777 },
    'users/legacy_u_n4': { uid: 'legacy_u_n4', role: 'livreur', walletBalanceFCFA: 1000, legacyWalletFrozen: false },
    'users/legacy_frozen_n4': { uid: 'legacy_frozen_n4', role: 'livreur', walletBalanceFCFA: 1000, legacyWalletFrozen: true },
    'users/bad_u_n4': { uid: 'bad_u_n4', role: 'vendeur', vendorWalletBalanceFCFA: 4000, walletBalanceFCFA: 3000 },

    // 1. Vendor isolated payout (processing)
    [`payout_idempotency/${vendorDocId}`]: {
      id: vendorDocId,
      uid: 'vendor_n4',
      walletType: 'vendor',
      idempotencyKey: vendorIdemKey,
      amount: 10000,
      reservedAmount: 10000,
      status: 'processing',
      providerMode: 'wave',
      providerReference: 'SP_V_001',
    },
    [`${FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS}/wtx_${vendorDocId}`]: {
      id: `wtx_${vendorDocId}`,
      uid: 'vendor_n4',
      walletType: 'vendor',
      idempotencyDocId: vendorDocId,
      type: 'payout_debit',
      direction: 'debit',
      amountFCFA: 10000,
      status: 'processing',
    },
    'payout_user_locks/vendor_n4': { uid: 'vendor_n4', activeDocKeyId: vendorDocId, status: 'processing' },

    // 2. Courier isolated payout (processing)
    [`payout_idempotency/${courierDocId}`]: {
      id: courierDocId,
      uid: 'courier_n4',
      walletType: 'courier',
      idempotencyKey: courierIdemKey,
      amount: 3500,
      reservedAmount: 3500,
      status: 'processing',
      providerMode: 'wave',
      providerReference: 'SP_C_001',
    },
    [`${FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS}/wtx_${courierDocId}`]: {
      id: `wtx_${courierDocId}`,
      uid: 'courier_n4',
      walletType: 'courier',
      idempotencyDocId: courierDocId,
      type: 'payout_debit',
      direction: 'debit',
      amountFCFA: 3500,
      status: 'processing',
    },
    'payout_user_locks/courier_n4': { uid: 'courier_n4', activeDocKeyId: courierDocId, status: 'processing' },

    // 3. Courier failed payout (processing)
    [`payout_idempotency/${courierFailDocId}`]: {
      id: courierFailDocId,
      uid: 'courier_n4',
      walletType: 'courier',
      idempotencyKey: courierFailKey,
      amount: 2500,
      reservedAmount: 2500,
      status: 'processing',
      providerMode: 'wave',
      providerReference: 'SP_C_FAIL_001',
    },
    [`${FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS}/wtx_${courierFailDocId}`]: {
      id: `wtx_${courierFailDocId}`,
      uid: 'courier_n4',
      walletType: 'courier',
      idempotencyDocId: courierFailDocId,
      type: 'payout_debit',
      direction: 'debit',
      amountFCFA: 2500,
      status: 'processing',
    },

    // 4. Historical legacy payout WITH verifiable legacy wtx doc and verifiable historical timestamp
    [`payout_idempotency/${legacyDocId}`]: {
      id: legacyDocId,
      uid: 'legacy_u_n4',
      idempotencyKey: legacyKey,
      amount: 1500,
      reservedAmount: 1500,
      status: 'processing',
      providerMode: 'wave',
      providerReference: 'LEG_HIST_001',
      createdAt: Date.UTC(2025, 0, 1),
    },
    [`wallet_transactions/wtx_${legacyDocId}`]: {
      id: `wtx_${legacyDocId}`,
      uid: 'legacy_u_n4',
      amountFCFA: 1500,
      status: 'processing',
      createdAt: Date.UTC(2025, 0, 1),
    },

    // 5. Frozen legacy historical payout failing
    [`payout_idempotency/${frozenLegacyDocId}`]: {
      id: frozenLegacyDocId,
      uid: 'legacy_frozen_n4',
      walletType: 'legacy',
      idempotencyKey: frozenLegacyKey,
      amount: 1500,
      reservedAmount: 1500,
      status: 'uncertain',
      providerMode: 'wave',
      providerReference: 'LEG_FRZ_001',
      createdAt: Date.UTC(2025, 0, 1),
    },
    [`wallet_transactions/wtx_${frozenLegacyDocId}`]: {
      id: `wtx_${frozenLegacyDocId}`,
      uid: 'legacy_frozen_n4',
      amountFCFA: 1500,
      status: 'uncertain',
      createdAt: Date.UTC(2025, 0, 1),
    },

    // 6. Corrupted / missing walletType WITHOUT any legacy wtx doc
    [`payout_idempotency/${badDocId}`]: {
      id: badDocId,
      uid: 'bad_u_n4',
      idempotencyKey: badKey,
      amount: 2000,
      reservedAmount: 2000,
      status: 'processing',
      providerMode: 'wave',
      providerReference: 'BAD_NOWT_001',
    },
  });

  const sendWaveWebhook = async (payloadObj: Record<string, any>) => {
    const raw = JSON.stringify(payloadObj);
    return handleMobileMoneyWebhook(db as any, {
      rawBody: Buffer.from(raw),
      headers: { 'wave-signature': signWavePayload(WEBHOOK_SECRET, raw, nowSec) },
      env: {
        NODE_ENV: 'production',
        PAYOUT_PROVIDER_MODE: 'wave',
        MOBILE_MONEY_WEBHOOK_SECRET: WEBHOOK_SECRET,
        MOBILE_MONEY_API_BASE_URL: 'https://api.wave.com',
        MOBILE_MONEY_API_KEY: 'wave-n4-test-key',
      },
      httpGet: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          id: payloadObj.data.reference,
          status: payloadObj.data.status,
          amount: payloadObj.data.amountFCFA,
          currency: payloadObj.data.currency,
        }),
        text: async () => JSON.stringify(payloadObj.data),
      }) as any,
      nowMs,
      onAnomaly: (type, details) => anomalies.push({ type, details }),
    });
  };

  // Vendor succeeded -> updates vendor_wallet_transactions, never legacy
  const vRes = await sendWaveWebhook({
    eventId: 'evt_v_ok_1',
    event: 'payout.succeeded',
    data: { uid: 'vendor_n4', payoutIdempotencyKey: vendorIdemKey, reference: 'SP_V_001', amountFCFA: 10000, currency: 'XOF', status: 'succeeded' },
  });
  assert.equal(vRes.ok, true);
  assert.equal(vRes.payoutStatus, 'committed');
  assert.equal(db.docs.get(`payout_idempotency/${vendorDocId}`)?.status, 'committed');
  assert.equal(db.docs.get(`payout_idempotency/${vendorDocId}`)?.reconciledLedgerCollection, FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS);
  assert.equal(db.docs.get(`${FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS}/wtx_${vendorDocId}`)?.status, 'committed');
  assert.equal(db.docs.get(`wallet_transactions/wtx_${vendorDocId}`), undefined);
  assert.equal(db.docs.get('payout_user_locks/vendor_n4'), undefined);

  // Duplicate webhook -> idempotent, no double write
  const vDup = await sendWaveWebhook({
    eventId: 'evt_v_ok_1',
    event: 'payout.succeeded',
    data: { uid: 'vendor_n4', payoutIdempotencyKey: vendorIdemKey, reference: 'SP_V_001', amountFCFA: 10000, currency: 'XOF', status: 'succeeded' },
  });
  assert.equal(vDup.ok, true);
  assert.equal(vDup.duplicate, true);
  assert.equal(db.docs.get('users/vendor_n4')?.vendorWalletBalanceFCFA, 5000);
  assert.equal(db.docs.get('users/vendor_n4')?.walletBalanceFCFA, 9999);

  // Concurrent webhooks on courier succeeded -> exactly one transitions, zero double write
  const cPayload1 = {
    eventId: 'evt_c_ok_a',
    event: 'payout.succeeded',
    data: { uid: 'courier_n4', payoutIdempotencyKey: courierIdemKey, reference: 'SP_C_001', amountFCFA: 3500, currency: 'XOF', status: 'succeeded' },
  };
  const cPayload2 = {
    eventId: 'evt_c_ok_b',
    event: 'payout.succeeded',
    data: { uid: 'courier_n4', payoutIdempotencyKey: courierIdemKey, reference: 'SP_C_001', amountFCFA: 3500, currency: 'XOF', status: 'succeeded' },
  };
  const [cRes1, cRes2] = await Promise.all([sendWaveWebhook(cPayload1), sendWaveWebhook(cPayload2)]);
  assert.equal(cRes1.ok, true);
  assert.equal(cRes2.ok, true);
  assert.equal([cRes1.duplicate, cRes2.duplicate].filter(Boolean).length, 1);
  assert.equal(db.docs.get(`${FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS}/wtx_${courierDocId}`)?.status, 'committed');
  assert.equal(db.docs.get('payout_user_locks/courier_n4'), undefined);

  // Failed courier payout -> restores ONLY courierWalletBalanceFCFA, writes append-only wrev_* with idempotencyDocId, leaves wtx_* intact
  const failRes = await sendWaveWebhook({
    eventId: 'evt_c_fail_1',
    event: 'payout.failed',
    data: { uid: 'courier_n4', payoutIdempotencyKey: courierFailKey, reference: 'SP_C_FAIL_001', amountFCFA: 2500, currency: 'XOF', status: 'failed' },
  });
  assert.equal(failRes.ok, true);
  assert.equal(failRes.payoutStatus, 'failed');
  assert.equal(db.docs.get('users/courier_n4')?.courierWalletBalanceFCFA, 4500);
  assert.equal(db.docs.get('users/courier_n4')?.walletBalanceFCFA, 7777); // untouched legacy
  assert.equal(db.docs.get(`${FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS}/wtx_${courierFailDocId}`)?.status, 'processing');
  const failRev = db.docs.get(`${FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS}/wrev_${courierFailDocId}`);
  assert.equal(failRev?.type, 'payout_reversal_credit');
  assert.equal(failRev?.amountFCFA, 2500);
  assert.equal(failRev?.idempotencyDocId, courierFailDocId);

  // Historical legacy payout WITH verifiable legacy wtx -> succeeds with explicit legacyFallbackUsed audit metadata
  const legRes = await sendWaveWebhook({
    eventId: 'evt_leg_ok_1',
    event: 'payout.succeeded',
    data: { uid: 'legacy_u_n4', payoutIdempotencyKey: legacyKey, reference: 'LEG_HIST_001', amountFCFA: 1500, currency: 'XOF', status: 'succeeded' },
  });
  assert.equal(legRes.ok, true);
  assert.equal(db.docs.get(`wallet_transactions/wtx_${legacyDocId}`)?.status, 'committed');
  assert.equal(db.docs.get(`wallet_transactions/wtx_${legacyDocId}`)?.legacyFallbackUsed, true);
  assert.equal(db.docs.get(`payout_idempotency/${legacyDocId}`)?.legacyFallbackReason, 'verified_legacy_wtx_exists');

  // Frozen legacy historical payout failing -> MUST NOT restore frozen walletBalanceFCFA
  const frzRes = await sendWaveWebhook({
    eventId: 'evt_leg_frz_1',
    event: 'payout.failed',
    data: { uid: 'legacy_frozen_n4', payoutIdempotencyKey: frozenLegacyKey, reference: 'LEG_FRZ_001', amountFCFA: 1500, currency: 'XOF', status: 'failed' },
  });
  assert.equal(frzRes.ok, false);
  assert.equal(frzRes.status, 409);
  assert.equal(frzRes.code, 'LEGACY_WALLET_FROZEN');
  assert.equal(db.docs.get('users/legacy_frozen_n4')?.walletBalanceFCFA, 1000);

  // Missing walletType WITHOUT verifiable legacy wtx -> refused 409 INVALID_PAYOUT_WALLET_TYPE + anomaly recorded
  const badRes = await sendWaveWebhook({
    eventId: 'evt_bad_nowt_1',
    event: 'payout.succeeded',
    data: { uid: 'bad_u_n4', payoutIdempotencyKey: badKey, reference: 'BAD_NOWT_001', amountFCFA: 2000, currency: 'XOF', status: 'succeeded' },
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.status, 409);
  assert.equal(badRes.code, 'INVALID_PAYOUT_WALLET_TYPE');
  assert.ok(anomalies.some((a) => a.type === 'PAYOUT_WEBHOOK_INVALID_WALLET_TYPE'));
  assert.equal(db.docs.get('users/bad_u_n4')?.vendorWalletBalanceFCFA, 4000);
  assert.equal(db.docs.get('users/bad_u_n4')?.walletBalanceFCFA, 3000);

  // Admin reconcileWalletPayout also rejects missing walletType without legacy wtx
  const p0 = createP0SecurityService(db as any, {
    now: () => nowMs,
    getSecretSalt: () => 'test-p1-audit-secret-salt-2026-min-32-chars!',
  });
  const badAdminRecon = await p0.reconcileWalletPayout({
    adminUid: 'admin_1',
    adminEmail: 'Pamphile.gbede@gmail.com',
    targetUid: 'bad_u_n4',
    idempotencyKey: badKey,
    resolution: 'confirm_succeeded',
    reason: 'Tentative sur dossier sans walletType',
  });
  assert.equal(badAdminRecon.ok, false);
  if (!badAdminRecon.ok) assert.equal(badAdminRecon.status, 409);

  // Admin summary accurately reflects succeeded vs failed payouts (zero pending!)
  const summary = computeFinanceSummaryMetrics({
    deliveries: [],
    transactions: [
      db.docs.get(`${FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS}/wtx_${vendorDocId}`)!,
      db.docs.get(`${FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS}/wtx_${courierDocId}`)!,
      db.docs.get(`${FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS}/wtx_${courierFailDocId}`)!,
      failRev!,
    ],
    refunds: [],
    bundle: DEFAULT_PLATFORM_CONFIG,
  });
  assert.equal(summary.payoutsSucceeded, 13500);
  assert.equal(summary.payoutsFailed, 2500);
  assert.equal(summary.payoutsPending, 0);
});

// =========================================================================
// NEW-01 & NEW-05 : FICHE LIVREUR ADMIN + AJUSTEMENT PORTEFEUILLE LIVREUR
// =========================================================================
test('NEW-01: GET /api/admin/couriers/:uid/details reads real field names and propagates Firestore errors instead of masking them', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const db = createInMemoryDb({
    'users/c_detail_1': {
      uid: 'c_detail_1',
      role: 'livreur',
      fullName: 'Koffi Livreur',
      courierWalletBalanceFCFA: 4000,
      commissionWalletBalanceFCFA: 1200,
      commissionDebtFCFA: 350,
      walletBalanceFCFA: 900,
    },
    'courier_cash_events/ce_1': {
      id: 'ce_1',
      uid: 'c_detail_1',
      courierId: 'c_detail_1',
      orderDocId: 'ord_1',
      paymentMode: 'cash_on_delivery',
      isWithdrawableWalletCredit: false,
      totalCollectedFCFA: 11500,
      createdAt: 1000,
    },
    'courier_cash_events/ce_2': {
      id: 'ce_2',
      uid: 'c_detail_1',
      courierId: 'c_detail_1',
      orderDocId: 'ord_2',
      paymentMode: 'cash_on_delivery',
      isWithdrawableWalletCredit: false,
      totalCollectedFCFA: 6500,
      createdAt: 2000,
    },
    'courier_cash_events/ce_other': {
      id: 'ce_other',
      uid: 'other_c',
      courierId: 'other_c',
      orderDocId: 'ord_3',
      paymentMode: 'cash_on_delivery',
      totalCollectedFCFA: 99999,
      createdAt: 3000,
    },
    'commission_wallet_transactions/cwt_1': {
      id: 'cwt_1',
      uid: 'c_detail_1',
      type: 'commission_debit',
      amountFCFA: 150,
      createdAt: 2500,
    },
    'commission_debts/cdebt_1': {
      id: 'cdebt_1',
      courierId: 'c_detail_1',
      orderDocId: 'ord_2',
      commissionAmountFCFA: 500,
      paidAmountFCFA: 150,
      remainingAmountFCFA: 350,
      status: 'partially_paid',
      createdAt: 2600,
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

  const res = await fetch(`${baseUrl}/api/admin/couriers/c_detail_1/details`, {
    headers: { Authorization: 'Bearer admin-tok' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.cashEvents.length, 2);
  assert.equal(body.stats.cashCollectedOption1FCFA, 18000);
  assert.equal(body.commissionTransactions.length, 1);
  assert.equal(body.commissionTransactions[0].id, 'cwt_1');
  assert.equal(body.commissionDebts.length, 1);
  assert.equal(body.commissionDebts[0].remainingAmountFCFA, 350);

  // Firestore error on commission_debts must NOT be swallowed as an empty array
  const failingDb = createInMemoryDb(
    { 'users/c_detail_1': { uid: 'c_detail_1', role: 'livreur' } },
    { failCollection: 'commission_debts' }
  );
  serverMod.setFirestoreAdminForTests(failingDb as any);
  const errRes = await fetch(`${baseUrl}/api/admin/couriers/c_detail_1/details`, {
    headers: { Authorization: 'Bearer admin-tok' },
  });
  assert.equal(errRes.status, 500);
  const errBody = await errRes.json();
  assert.equal(errBody.success, false);
});

test('NEW-05: POST /api/admin/wallet/adjust enforces walletType, RBAC, idempotency, insufficient balance, and never touches legacy walletBalanceFCFA; UI sends walletType courier', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const db = createInMemoryDb({
    'users/c_adj_1': {
      uid: 'c_adj_1',
      role: 'livreur',
      fullName: 'Jean Livreur',
      courierWalletBalanceFCFA: 2000,
      walletBalanceFCFA: 8500, // legacy frozen
      legacyWalletFrozen: true,
    },
    'users/client_non_admin': { uid: 'client_non_admin', role: 'client' },
  });

  serverMod.setFirestoreAdminForTests(db as any);
  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'admin-tok') return { uid: 'admin_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    if (tok === 'client-tok') return { uid: 'client_non_admin', email: 'client@test.local', email_verified: true };
    throw new Error('Unauthorized');
  });

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // Unauthenticated -> 401
  const noAuth = await fetch(`${baseUrl}/api/admin/wallet/adjust`, { method: 'POST' });
  assert.equal(noAuth.status, 401);

  // Non-admin -> 403
  const nonAdmin = await fetch(`${baseUrl}/api/admin/wallet/adjust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer client-tok' },
    body: JSON.stringify({ targetUid: 'c_adj_1', walletType: 'courier', amount: 1000, type: 'credit', note: 'Test' }),
  });
  assert.equal(nonAdmin.status, 403);

  // Missing walletType -> 400 WALLET_TYPE_REQUIRED
  const missingWt = await fetch(`${baseUrl}/api/admin/wallet/adjust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({ targetUid: 'c_adj_1', amount: 1000, type: 'credit', note: 'Sans walletType' }),
  });
  assert.equal(missingWt.status, 400);
  assert.equal((await missingWt.json()).code, 'WALLET_TYPE_REQUIRED');

  // Positive credit with idempotencyKey
  const creditRes1 = await fetch(`${baseUrl}/api/admin/wallet/adjust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'c_adj_1',
      walletType: 'courier',
      amount: 1500,
      type: 'credit',
      note: 'Prime performance',
      idempotencyKey: 'idem_adj_credit_01',
    }),
  });
  assert.equal(creditRes1.status, 200);
  const creditBody1 = await creditRes1.json();
  assert.equal(creditBody1.success, true);
  assert.equal(creditBody1.duplicate, false);
  assert.equal(creditBody1.walletType, 'courier');
  assert.equal(creditBody1.balanceAfter, 3500);
  assert.equal(db.docs.get('users/c_adj_1')?.courierWalletBalanceFCFA, 3500);
  assert.equal(db.docs.get('users/c_adj_1')?.walletBalanceFCFA, 8500);

  // Repeated idempotencyKey -> duplicate: true, no double credit
  const creditRes2 = await fetch(`${baseUrl}/api/admin/wallet/adjust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'c_adj_1',
      walletType: 'courier',
      amount: 1500,
      type: 'credit',
      note: 'Prime performance',
      idempotencyKey: 'idem_adj_credit_01',
    }),
  });
  assert.equal(creditRes2.status, 200);
  const creditBody2 = await creditRes2.json();
  assert.equal(creditBody2.duplicate, true);
  assert.equal(creditBody2.balanceAfter, 3500);
  assert.equal(db.docs.get('users/c_adj_1')?.courierWalletBalanceFCFA, 3500);

  // Negative debit -> updates courierWalletBalanceFCFA only
  const debitRes = await fetch(`${baseUrl}/api/admin/wallet/adjust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'c_adj_1',
      walletType: 'courier',
      amount: 1000,
      type: 'debit',
      note: 'Régularisation',
      idempotencyKey: 'idem_adj_debit_01',
    }),
  });
  assert.equal(debitRes.status, 200);
  assert.equal((await debitRes.json()).balanceAfter, 2500);
  assert.equal(db.docs.get('users/c_adj_1')?.courierWalletBalanceFCFA, 2500);
  assert.equal(db.docs.get('users/c_adj_1')?.walletBalanceFCFA, 8500);

  // Insufficient balance -> 400
  const overdraftRes = await fetch(`${baseUrl}/api/admin/wallet/adjust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'c_adj_1',
      walletType: 'courier',
      amount: 9000,
      type: 'debit',
      note: 'Débit excessif',
      idempotencyKey: 'idem_adj_overdraft_01',
    }),
  });
  assert.equal(overdraftRes.status, 400);
  assert.equal(db.docs.get('users/c_adj_1')?.courierWalletBalanceFCFA, 2500);

  // UI contract check: AppContext sends walletType: 'courier' + idempotencyKey and only updates courierWalletBalanceFCFA
  const appCtxSrc = fs.readFileSync(path.resolve('src/context/AppContext.tsx'), 'utf8');
  const fnStart = appCtxSrc.indexOf('const adjustCourierWallet = async');
  const fnSlice = appCtxSrc.slice(fnStart, fnStart + 2200);
  assert.match(fnSlice, /walletType:\s*'courier'/);
  assert.match(fnSlice, /idempotencyKey:\s*effectiveIdempotencyKey/);
  assert.match(fnSlice, /courierWalletBalanceFCFA:\s*nextBalance/);
  assert.equal(/\{\s*\.\.\.c,\s*walletBalanceFCFA:/.test(fnSlice), false);

  const panelSrc = fs.readFileSync(path.resolve('src/components/admin/AdminCouriersPanel.tsx'), 'utf8');
  assert.match(panelSrc, /disabled=\{isAdjustingWallet\}/);
  assert.match(panelSrc, /handleAdjustWallet\('credit'\)/);
  assert.match(panelSrc, /handleAdjustWallet\('debit'\)/);
});

// =========================================================================
// NEW-02 : SYNTHÈSE DES ESPÈCES OPTION 1
// =========================================================================
test('NEW-02: cashCollectedOption1FCFA prioritizes totalCollectedFCFA, deduplicates events, and excludes online credits', () => {
  const kpis = computeFinanceSummaryMetrics({
    deliveries: [
      {
        docId: 'ord_online',
        data: { status: 'livree', paymentStatus: 'paid', paidAmountFCFA: 25000, deliveryFee: 2000, itemValueCOD: 23000 },
      },
    ],
    transactions: [],
    refunds: [],
    bundle: DEFAULT_PLATFORM_CONFIG,
    cashEvents: [
      { id: 'ce_1', orderDocId: 'ord_cash_1', paymentMode: 'cash_on_delivery', isWithdrawableWalletCredit: false, totalCollectedFCFA: 12000 },
      // Duplicate by id
      { id: 'ce_1', orderDocId: 'ord_cash_1', paymentMode: 'cash_on_delivery', isWithdrawableWalletCredit: false, totalCollectedFCFA: 12000 },
      // Different id, same orderDocId
      { id: 'ce_2', orderDocId: 'ord_cash_2', paymentMode: 'cash_on_delivery', isWithdrawableWalletCredit: false, totalCollectedFCFA: 8500 },
      // Legacy fallback field name only when totalCollectedFCFA absent
      { id: 'ce_legacy', orderDocId: 'ord_cash_leg', paymentMode: 'cash_on_delivery', totalCashCollectedFCFA: 3000 },
      // Online event must NEVER be counted in Option 1 physical cash
      { id: 'ce_online_wrong', orderDocId: 'ord_online', paymentMode: 'full_online', totalCollectedFCFA: 25000 },
      { id: 'ce_withdrawable_wrong', orderDocId: 'ord_onl_2', isWithdrawableWalletCredit: true, totalCollectedFCFA: 15000 },
    ],
  });

  assert.equal(kpis.onlinePaymentsCollectedFCFA, 25000);
  assert.equal(kpis.cashCollectedOption1FCFA, 23500); // 12000 + 8500 + 3000
});

// =========================================================================
// NEW-03 : DETTES DE COMMISSION PARTIELLEMENT PAYÉES & RÉGULARISATION
// =========================================================================
test('NEW-03: openCommissionDebtsFCFA counts open and partially_paid remaining amounts only, excludes paid/cancelled/regularized', async () => {
  const kpis = computeFinanceSummaryMetrics({
    deliveries: [],
    transactions: [],
    refunds: [],
    bundle: DEFAULT_PLATFORM_CONFIG,
    commissionDebts: [
      { id: 'cd_open', status: 'open', commissionAmountFCFA: 500, remainingAmountFCFA: 500 },
      { id: 'cd_partial_paid', status: 'partially_paid', commissionAmountFCFA: 1000, paidAmountFCFA: 650, remainingAmountFCFA: 350 },
      { id: 'cd_paid', status: 'paid', commissionAmountFCFA: 800, remainingAmountFCFA: 0 },
      { id: 'cd_cancelled', status: 'cancelled', commissionAmountFCFA: 700, remainingAmountFCFA: 700 },
      { id: 'cd_regularized', status: 'regularized', commissionAmountFCFA: 600, remainingAmountFCFA: 0 },
    ],
    regularizationDebts: [
      { id: 'rd_open', status: 'open', amountFCFA: 2000, remainingAmountFCFA: 2000 },
      { id: 'rd_partial', status: 'partially_paid', amountFCFA: 3000, remainingAmountFCFA: 1200 },
      { id: 'rd_resolved', status: 'resolved', amountFCFA: 5000, remainingAmountFCFA: 0 },
    ],
  });

  assert.equal(kpis.openCommissionDebtsFCFA, 850); // 500 + 350
  assert.equal(kpis.openRegularizationDebtsFCFA, 3200); // 2000 + 1200

  // Verify courier remains blocked for new payouts when remaining debt > 0
  const db = createInMemoryDb({
    'users/c_debt_blk': {
      uid: 'c_debt_blk',
      role: 'livreur',
      courierWalletBalanceFCFA: 20000,
      commissionDebtFCFA: 350,
      commissionBlocked: true,
    },
  });
  const p0 = createP0SecurityService(db as any, {
    now: () => Date.now(),
    getSecretSalt: () => 'test-p1-audit-secret-salt-2026-min-32-chars!',
  });
  const blocked = await p0.verifyWalletPayoutIdempotency({
    callerUid: 'c_debt_blk',
    idempotencyKey: 'payout_debt_blk_01',
    amount: 5000,
    walletType: 'courier',
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, 'COMMISSION_DEBT_BLOCKED');
});

// =========================================================================
// NEW-06 : CONTRE-PASSATIONS DE COMMISSION (PLATFORM_LEDGER)
// =========================================================================
test('NEW-06: totalPlatformCommissions reflects net signed commissions after deduplicated commission_reversal debits', () => {
  const baseDeliveries = [
    { docId: 'ord_1', data: { status: 'livree', deliveryFee: 2000 } },
    { docId: 'ord_2', data: { status: 'livree', deliveryFee: 4000 } },
  ];

  // Normal commission (100 + 200 = 300)
  const normal = computeFinanceSummaryMetrics({
    deliveries: baseDeliveries,
    transactions: [],
    refunds: [],
    bundle: DEFAULT_PLATFORM_CONFIG,
    platformLedger: [
      { id: 'pl_1', type: 'platform_commission', direction: 'credit', orderDocId: 'ord_1', amountFCFA: 100, status: 'committed' },
      { id: 'pl_2', type: 'platform_commission', direction: 'credit', orderDocId: 'ord_2', amountFCFA: 200, status: 'committed' },
    ],
  });
  assert.equal(normal.totalPlatformCommissions, 300);

  // Partial reversal (300 - 80 = 220), duplicated reversal & unrelated debit ignored
  const partial = computeFinanceSummaryMetrics({
    deliveries: baseDeliveries,
    transactions: [],
    refunds: [],
    bundle: DEFAULT_PLATFORM_CONFIG,
    platformLedger: [
      { id: 'pl_1', type: 'platform_commission', direction: 'credit', orderDocId: 'ord_1', amountFCFA: 100, status: 'committed' },
      { id: 'pl_2', type: 'platform_commission', direction: 'credit', orderDocId: 'ord_2', amountFCFA: 200, status: 'committed' },
      { id: 'pl_rev_1', type: 'commission_reversal', direction: 'debit', orderDocId: 'ord_2', refundId: 'ref_p1', amountFCFA: 80, status: 'committed' },
      { id: 'pl_rev_1', type: 'commission_reversal', direction: 'debit', orderDocId: 'ord_2', refundId: 'ref_p1', amountFCFA: 80, status: 'committed' },
      { type: 'commission_reversal', direction: 'debit', orderDocId: 'ord_2', refundId: 'ref_p1', amountFCFA: 0, status: 'committed' },
      { id: 'pl_other_debit', type: 'psp_fee_debit', direction: 'debit', orderDocId: 'ord_2', amountFCFA: 500, status: 'committed' },
      { id: 'pl_rev_cancelled', type: 'commission_reversal', direction: 'debit', orderDocId: 'ord_1', refundId: 'ref_bad', amountFCFA: 100, status: 'cancelled' },
    ],
  });
  assert.equal(partial.totalPlatformCommissions, 220);

  // Full reversal (300 - 100 - 200 = 0)
  const full = computeFinanceSummaryMetrics({
    deliveries: baseDeliveries,
    transactions: [],
    refunds: [],
    bundle: DEFAULT_PLATFORM_CONFIG,
    platformLedger: [
      { id: 'pl_1', type: 'platform_commission', direction: 'credit', orderDocId: 'ord_1', amountFCFA: 100, status: 'committed' },
      { id: 'pl_2', type: 'platform_commission', direction: 'credit', orderDocId: 'ord_2', amountFCFA: 200, status: 'committed' },
      { id: 'pl_rev_a', type: 'commission_reversal', direction: 'debit', orderDocId: 'ord_1', refundId: 'ref_a', amountFCFA: 100, status: 'committed' },
      { id: 'pl_rev_b', type: 'commission_reversal', direction: 'debit', orderDocId: 'ord_2', refundId: 'ref_b', amountFCFA: 200, status: 'committed' },
    ],
  });
  assert.equal(full.totalPlatformCommissions, 0);

  // Excess reversal stays negative (NEVER artificially turned positive)
  const negative = computeFinanceSummaryMetrics({
    deliveries: [baseDeliveries[0]],
    transactions: [],
    refunds: [],
    bundle: DEFAULT_PLATFORM_CONFIG,
    platformLedger: [
      { id: 'pl_1', type: 'platform_commission', direction: 'credit', orderDocId: 'ord_1', amountFCFA: 100, status: 'committed' },
      { id: 'pl_rev_over', type: 'commission_reversal', direction: 'debit', orderDocId: 'ord_1', refundId: 'ref_over', amountFCFA: 150, status: 'committed' },
    ],
  });
  assert.equal(negative.totalPlatformCommissions, -50);
});
