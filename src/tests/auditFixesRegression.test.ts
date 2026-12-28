import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  checkSettledFundsForPayout,
  computeNetSettledFromLedger,
  executeVerifiedManualRefund,
  fetchAllCompartmentLedgerEntries,
  FINANCIAL_COLLECTIONS,
  isRefundLockActive,
  isTrustedRefundProofUrl,
  OFFICIAL_FIREBASE_STORAGE_BUCKET,
} from '../server/financialLedgerService';
import { createP0SecurityService } from '../server/p0Security';
import { getVendorWalletOverview } from '../server/paymentService';
import { classifyLegacyWalletTransactions } from '../../scripts/reconcile-legacy-wallets';
import { respondToDeliveryOffer } from '../server/dispatchService';
import { acceptBatchTour } from '../server/tourBatchService';
import { SAFE_BACKUP_COLLECTIONS, SAFE_RESTORE_COLLECTIONS } from '../server/systemBackupService';

process.env.NODE_ENV = 'test';

const TEST_HMAC_SECRET = 'livralink-audit-regression-hmac-secret-2026-min-32!';
const OFFICIAL_PROOF_URL = `https://firebasestorage.googleapis.com/v0/b/${OFFICIAL_FIREBASE_STORAGE_BUCKET}/o/refund_proofs%2Fref_reg_01%2Fproof.pdf?alt=media`;

function createRegDb(seed: Record<string, Record<string, any>> = {}) {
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

  const runQuery = (
    colPath: string,
    filters: Array<[string, string, any]>,
    sortField?: string,
    sortDir: 'asc' | 'desc' = 'asc',
    cursorVal?: any,
    maxLimit?: number
  ) => {
    const prefix = `${colPath}/`;
    let matched: Array<{ path: string; data: Record<string, any> }> = [];
    for (const [k, v] of store.entries()) {
      if (!k.startsWith(prefix)) continue;
      if (k.slice(prefix.length).includes('/')) continue;
      let ok = true;
      for (const [field, op, val] of filters) {
        if (op === '==' && v[field] !== val) ok = false;
        if (op === '!=' && v[field] === val) ok = false;
        if (op === 'in' && (!Array.isArray(val) || !val.includes(v[field]))) ok = false;
      }
      if (ok) matched.push({ path: k, data: v });
    }
    if (sortField) {
      matched.sort((a, b) => {
        const av = a.data[sortField] ?? 0;
        const bv = b.data[sortField] ?? 0;
        const cmp = av < bv ? -1 : av > bv ? 1 : a.path.localeCompare(b.path);
        return sortDir === 'desc' ? -cmp : cmp;
      });
    }
    if (cursorVal !== undefined) {
      const idx = matched.findIndex((m) =>
        typeof cursorVal === 'object' && cursorVal?.id
          ? m.path.endsWith(`/${cursorVal.id}`)
          : (m.data[sortField || 'createdAt'] ?? 0) === cursorVal
      );
      if (idx >= 0) matched = matched.slice(idx + 1);
    }
    if (maxLimit && maxLimit > 0) {
      matched = matched.slice(0, maxLimit);
    }
    const docs = matched.map((m) => makeSnap(m.path, m.data));
    return {
      empty: docs.length === 0,
      size: docs.length,
      docs,
      forEach: (cb: (s: any) => void) => docs.forEach(cb),
    };
  };

  const makeQuery = (
    colPath: string,
    filters: Array<[string, string, any]> = [],
    sortField?: string,
    sortDir: 'asc' | 'desc' = 'asc',
    cursorVal?: any,
    maxLimit?: number
  ): any => ({
    where: (f: string, op: string, v: any) =>
      makeQuery(colPath, [...filters, [f, op, v]], sortField, sortDir, cursorVal, maxLimit),
    orderBy: (f: string, d: 'asc' | 'desc' = 'asc') =>
      makeQuery(colPath, filters, f, d, cursorVal, maxLimit),
    startAfter: (c: any) => makeQuery(colPath, filters, sortField, sortDir, c, maxLimit),
    limit: (n: number) => makeQuery(colPath, filters, sortField, sortDir, cursorVal, n),
    get: async () => runQuery(colPath, filters, sortField, sortDir, cursorVal, maxLimit),
    __isQuery: true,
    __colPath: colPath,
    __filters: filters,
    __sortField: sortField,
    __sortDir: sortDir,
    __cursorVal: cursorVal,
    __maxLimit: maxLimit,
  });

  const makeDocRef = (docPath: string): any => ({
    path: docPath,
    id: docPath.split('/').pop() || '',
    collection: (sub: string) => makeCollection(`${docPath}/${sub}`),
    get: async () => makeSnap(docPath, store.get(docPath)),
    set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      const prev = store.get(docPath) || {};
      store.set(docPath, opts?.merge ? { ...structuredClone(prev), ...structuredClone(data) } : structuredClone(data));
    },
    update: async (patch: Record<string, any>) => {
      const prev = store.get(docPath);
      if (!prev) throw new Error(`Missing doc ${docPath}`);
      store.set(docPath, { ...structuredClone(prev), ...structuredClone(patch) });
    },
    delete: async () => {
      store.delete(docPath);
    },
  });

  const makeCollection = (colPath: string): any => ({
    path: colPath,
    doc: (id?: string) => makeDocRef(`${colPath}/${id || `auto_${Math.random().toString(36).slice(2, 10)}`}`),
    where: (f: string, op: string, v: any) => makeQuery(colPath, [[f, op, v]]),
    orderBy: (f: string, d: 'asc' | 'desc' = 'asc') => makeQuery(colPath, [], f, d),
    limit: (n: number) => makeQuery(colPath, [], undefined, 'asc', undefined, n),
    get: async () => runQuery(colPath, []),
  });

  const db: any = {
    store,
    collection: (name: string) => makeCollection(name),
    doc: (p: string) => makeDocRef(p),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (r: any, d: any, opts?: any) =>
          ops.push(() => {
            const prev = store.get(r.path) || {};
            store.set(r.path, opts?.merge ? { ...structuredClone(prev), ...structuredClone(d) } : structuredClone(d));
          }),
        update: (r: any, d: any) =>
          ops.push(() => {
            const prev = store.get(r.path);
            if (!prev) throw new Error(`Missing doc ${r.path}`);
            store.set(r.path, { ...structuredClone(prev), ...structuredClone(d) });
          }),
        delete: (r: any) => ops.push(() => store.delete(r.path)),
        commit: async () => {
          for (const op of ops) op();
        },
      };
    },
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const exec = async (): Promise<T> => {
        const staging = new Map<string, Record<string, any> | null>();
        const tx = {
          get: async (target: any) => {
            if (target?.__isQuery) {
              return runQuery(
                target.__colPath,
                target.__filters,
                target.__sortField,
                target.__sortDir,
                target.__cursorVal,
                target.__maxLimit
              );
            }
            const cur = staging.has(target.path) ? staging.get(target.path) ?? undefined : store.get(target.path);
            return makeSnap(target.path, cur);
          },
          set: (ref: any, data: any, opts?: { merge?: boolean }) => {
            const prev = staging.has(ref.path) ? staging.get(ref.path) ?? undefined : store.get(ref.path);
            staging.set(
              ref.path,
              opts?.merge && prev ? { ...structuredClone(prev), ...structuredClone(data) } : structuredClone(data)
            );
          },
          update: (ref: any, data: any) => {
            const prev = staging.has(ref.path) ? staging.get(ref.path) ?? undefined : store.get(ref.path);
            if (!prev) throw new Error(`Missing doc in tx: ${ref.path}`);
            staging.set(ref.path, { ...structuredClone(prev), ...structuredClone(data) });
          },
          delete: (ref: any) => staging.set(ref.path, null),
        };
        const res = await fn(tx);
        for (const [k, v] of staging.entries()) {
          if (v === null) store.delete(k);
          else store.set(k, v);
        }
        return res;
      };
      const next = txQueue.then(exec, exec);
      txQueue = next.catch(() => undefined);
      return next;
    },
  };
  return db;
}

test('ANOM-01 & ANOM-07: Atomic settled-funds enforcement at verify+commit, debt-between-verify-and-commit releases lock, legacy wallet strictly frozen', async () => {
  const db = createRegDb({
    'users/v_anom01': {
      uid: 'v_anom01',
      role: 'vendeur',
      vendorWalletBalanceFCFA: 10000,
      walletBalanceFCFA: 99999, // frozen legacy
      regularizationDebtFCFA: 0,
      regularizationBlocked: false,
    },
    'vendor_wallet_transactions/vwt_unsettled': {
      id: 'vwt_unsettled',
      uid: 'v_anom01',
      orderDocId: 'ORD_UNSTL',
      type: 'vendor_order_earning',
      direction: 'credit',
      amountFCFA: 10000,
      status: 'committed',
      createdAt: 1000,
    },
    'psp_settlement_tracking/stl_ord_ORD_UNSTL': {
      id: 'stl_ord_ORD_UNSTL',
      orderDocId: 'ORD_UNSTL',
      settlementStatus: 'unsettled',
      withdrawableEligible: false,
    },
  });

  let providerCalls = 0;
  const svc = createP0SecurityService(db, {
    getSecretSalt: () => TEST_HMAC_SECRET,
    payoutProvider: async () => {
      providerCalls++;
      return { outcome: 'succeeded', providerReference: 'PAY_SHOULD_NOT_RUN' };
    },
  });

  // Legacy walletType strictly rejected (ANOM-07)
  const legacyRes = await svc.verifyWalletPayoutIdempotency({
    callerUid: 'v_anom01',
    idempotencyKey: 'leg_key_1',
    amount: 2000,
    walletType: 'legacy' as any,
  });
  assert.equal(legacyRes.ok, false);
  if (!legacyRes.ok) assert.equal(legacyRes.status, 400);

  // Unsettled funds rejected at verify AND leaves NO lock
  const unstlVerify = await svc.verifyWalletPayoutIdempotency({
    callerUid: 'v_anom01',
    idempotencyKey: 'unstl_key_1',
    amount: 5000,
    walletType: 'vendor',
  });
  assert.equal(unstlVerify.ok, false);
  if (!unstlVerify.ok) {
    assert.equal(unstlVerify.status, 409);
    assert.equal(unstlVerify.code, 'UNSETTLED_FUNDS');
  }
  assert.equal(db.store.has('payout_user_locks/v_anom01'), false);

  // Settle ORD_UNSTL -> verify succeeds -> inject regularization debt before commit -> commit refuses & releases lock
  db.store.set('psp_settlement_tracking/stl_ord_ORD_UNSTL', {
    id: 'stl_ord_ORD_UNSTL',
    orderDocId: 'ORD_UNSTL',
    settlementStatus: 'settled',
    withdrawableEligible: true,
    netSettledAmountFCFA: 10000,
  });
  const okVerify = await svc.verifyWalletPayoutIdempotency({
    callerUid: 'v_anom01',
    idempotencyKey: 'debt_race_key',
    amount: 5000,
    walletType: 'vendor',
  });
  assert.equal(okVerify.ok, true);
  assert.equal(db.store.has('payout_user_locks/v_anom01'), true);

  // Debt appears between verify and commit
  db.store.get('users/v_anom01')!.regularizationDebtFCFA = 1500;
  db.store.get('users/v_anom01')!.regularizationBlocked = true;

  const commitBlocked = await svc.commitWalletPayout({
    callerUid: 'v_anom01',
    idempotencyKey: 'debt_race_key',
    amount: 5000,
  });
  assert.equal(commitBlocked.ok, false);
  if (!commitBlocked.ok) {
    assert.equal(commitBlocked.status, 409);
    assert.equal(commitBlocked.code, 'REGULARIZATION_DEBT_BLOCKED');
  }
  assert.equal(providerCalls, 0);
  assert.equal(db.store.has('payout_user_locks/v_anom01'), false);
  assert.equal(db.store.get('users/v_anom01')!.vendorWalletBalanceFCFA, 10000);
  assert.equal(db.store.get('users/v_anom01')!.walletBalanceFCFA, 99999); // legacy untouched
});

test('ANOM-02: Same UID (merchantId === courierId) Option 3 post-POD refund accumulates regularization debt atomically', async () => {
  const db = createRegDb({
    'users/dual_uid': {
      uid: 'dual_uid',
      role: 'vendeur',
      vendorWalletBalanceFCFA: 5000,
      courierWalletBalanceFCFA: 500,
      regularizationDebtFCFA: 0,
      regularizationBlocked: false,
    },
    'payments/pay_dual_1': {
      id: 'pay_dual_1',
      orderDocId: 'ORD_DUAL_1',
      amountFCFA: 22500,
      currency: 'XOF',
      status: 'paid',
    },
    'deliveries/ORD_DUAL_1': {
      id: '#ORD_DUAL_1',
      merchantId: 'dual_uid',
      courierId: 'dual_uid',
      status: 'livree',
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      paymentId: 'pay_dual_1',
      paidAmountFCFA: 22500,
      itemValueCOD: 20000,
      deliveryFee: 2500,
      vendorCreditApplied: true,
      vendorCreditAmountFCFA: 20000,
      walletCreditApplied: true,
      walletCreditAmountFCFA: 2375,
      commissionAmountFCFA: 125,
    },
  });

  const res = await executeVerifiedManualRefund(db, {
    orderDocId: 'ORD_DUAL_1',
    targetUid: 'dual_uid',
    amountFCFA: 22500,
    reason: 'Remboursement intégral même UID vendeur/livreur',
    idempotencyKey: 'ref_dual_001',
    externalRefundRef: 'EXT_DUAL_001',
    proofUrl: OFFICIAL_PROOF_URL,
    vendorReversalFCFA: 20000,
    courierReversalFCFA: 2375,
    commissionReversalFCFA: 125,
    adminUid: 'admin_1',
    adminEmail: 'Pamphile.gbede@gmail.com',
  });
  assert.equal(res.ok, true);

  const dualAfter = db.store.get('users/dual_uid')!;
  assert.equal(dualAfter.vendorWalletBalanceFCFA, 0);
  assert.equal(dualAfter.courierWalletBalanceFCFA, 0);
  // Shortfall vendor = 20000 - 5000 = 15000; shortfall courier = 2375 - 500 = 1875; total additive = 16875!
  assert.equal(dualAfter.regularizationDebtFCFA, 16875);
  assert.equal(dualAfter.regularizationBlocked, true);
  assert.ok(db.store.get(`${FINANCIAL_COLLECTIONS.REGULARIZATION_DEBTS}/reg_v_ref_dual_001`));
  assert.ok(db.store.get(`${FINANCIAL_COLLECTIONS.REGULARIZATION_DEBTS}/reg_c_ref_dual_001`));

  // Replay idempotent does NOT double-add debt
  const replay = await executeVerifiedManualRefund(db, {
    orderDocId: 'ORD_DUAL_1',
    targetUid: 'dual_uid',
    amountFCFA: 22500,
    reason: 'Rejeu idempotent',
    idempotencyKey: 'ref_dual_001',
    externalRefundRef: 'EXT_DUAL_001',
    proofUrl: OFFICIAL_PROOF_URL,
    vendorReversalFCFA: 20000,
    courierReversalFCFA: 2375,
    commissionReversalFCFA: 125,
    adminUid: 'admin_1',
    adminEmail: 'Pamphile.gbede@gmail.com',
  });
  assert.equal(replay.ok, true);
  if (replay.ok) assert.equal(replay.duplicate, true);
  assert.equal(db.store.get('users/dual_uid')!.regularizationDebtFCFA, 16875);
});

test('ANOM-03: isTrustedRefundProofUrl rejects foreign buckets and phantom relative routes, accepts only official bucket + refund_proofs/', () => {
  assert.equal(isTrustedRefundProofUrl(OFFICIAL_PROOF_URL), true);
  assert.equal(isTrustedRefundProofUrl('refund_proofs/ref_01/justif.pdf'), true);
  assert.equal(isTrustedRefundProofUrl('/api/refunds/proof?path=refund_proofs%2Fref_01%2Fproof.pdf'), false);
  assert.equal(isTrustedRefundProofUrl('https://storage.googleapis.com/livralink/refund_proofs/ref_01/proof.pdf'), false);
  assert.equal(isTrustedRefundProofUrl('https://firebasestorage.googleapis.com/v0/b/evil-bucket.appspot.com/o/refund_proofs%2Fref_01%2Fproof.pdf?alt=media'), false);
  assert.equal(isTrustedRefundProofUrl(`https://firebasestorage.googleapis.com/v0/b/${OFFICIAL_FIREBASE_STORAGE_BUCKET}/o/other_dir%2Ffile.pdf?alt=media`), false);
});

test('ANOM-04 & ANOM-13: refundLock / refunded status blocks POD completion; Option 2 POD closes escrow to released_to_courier_ledger', async () => {
  const db = createRegDb({
    'users/c_opt2': {
      uid: 'c_opt2',
      role: 'livreur',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_course',
      courierWalletBalanceFCFA: 0,
      totalDeliveries: 0,
    },
    'deliveries/ORD_LOCKED': {
      id: '#ORD_LOCKED',
      merchantId: 'v_1',
      courierId: 'c_opt2',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2000,
      deliveryFee: 2000,
      refundLock: true,
      refundStatus: 'requested',
    },
    'deliveries/ORD_LOCKED/private/otp': { otpCode: '1234' },
    'deliveries/ORD_OPT2_ESC': {
      id: '#ORD_OPT2_ESC',
      merchantId: 'v_1',
      courierId: 'c_opt2',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2500,
      itemValueCOD: 20000,
      deliveryFee: 2500,
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 2500,
        courierGrossEarningFCFA: 2500,
        platformCommissionFCFA: 0,
        netCourierEarningFCFA: 2500,
      },
    },
    'deliveries/ORD_OPT2_ESC/private/otp': { otpCode: '5678' },
    'order_escrow_ledger/esc_ORD_OPT2_ESC': {
      id: 'esc_ORD_OPT2_ESC',
      orderDocId: 'ORD_OPT2_ESC',
      customerPaymentMode: 'delivery_fee_online',
      status: 'pending_pod',
      vendorPendingAmountFCFA: 0,
      deliveryFeeAmountFCFA: 2500,
    },
  });

  assert.equal(isRefundLockActive({ refundLock: true }), true);
  assert.equal(isRefundLockActive({ paymentStatus: 'refunded' }), true);
  assert.equal(isRefundLockActive({ refundStatus: 'failed' }), false);

  const svc = createP0SecurityService(db, { getSecretSalt: () => TEST_HMAC_SECRET });

  // Locked order refuses POD completion
  const blockedPod = await svc.completeDeliveryPod({
    cleanDocId: 'ORD_LOCKED',
    callerUid: 'c_opt2',
    isAdmin: false,
    otpCode: '1234',
    signatureDataUrl: '/api/pod/media?path=pod%2FORD_LOCKED%2Fsig.png',
    signedByName: 'Client',
  });
  assert.equal(blockedPod.ok, false);
  if (!blockedPod.ok) {
    assert.equal(blockedPod.status, 409);
    assert.equal((blockedPod as { code?: string }).code, 'REFUND_IN_PROGRESS');
  }

  // Option 2 POD closes escrow to released_to_courier_ledger with zero vendor credit
  const okPod = await svc.completeDeliveryPod({
    cleanDocId: 'ORD_OPT2_ESC',
    callerUid: 'c_opt2',
    isAdmin: false,
    otpCode: '5678',
    signatureDataUrl: '/api/pod/media?path=pod%2FORD_OPT2_ESC%2Fsig.png',
    signedByName: 'Client Opt2',
  });
  assert.equal(okPod.ok, true);
  const escAfter = db.store.get('order_escrow_ledger/esc_ORD_OPT2_ESC')!;
  assert.equal(escAfter.status, 'released_to_courier_ledger');
  assert.equal(escAfter.escrowStatus, 'released_to_courier_ledger');
  assert.equal(escAfter.releasedToUid, 'c_opt2');
  assert.equal(escAfter.vendorCreditAmountFCFA, 0);
});

test('ANOM-05 & ANOM-08: >250 ledger entries paginated without truncation; unknown credit types never treated as settled; getVendorWalletOverview subtracts payouts', async () => {
  const seed: Record<string, Record<string, any>> = {
    'users/v_pag': {
      uid: 'v_pag',
      role: 'vendeur',
      vendorWalletBalanceFCFA: 27000,
    },
  };
  // 260 settled credits of 100 FCFA each = 26 000 FCFA
  for (let i = 0; i < 260; i++) {
    const ordId = `ORD_PAG_${i}`;
    seed[`vendor_wallet_transactions/vwt_${i}`] = {
      id: `vwt_${i}`,
      uid: 'v_pag',
      orderDocId: ordId,
      type: 'vendor_order_earning',
      direction: 'credit',
      amountFCFA: 100,
      status: 'committed',
      createdAt: 1000 + i,
    };
    seed[`psp_settlement_tracking/stl_ord_${ordId}`] = {
      id: `stl_ord_${ordId}`,
      orderDocId: ordId,
      settlementStatus: 'settled',
      withdrawableEligible: true,
    };
  }
  // 1 unknown credit type (1000 FCFA) -> must fail closed as unsettled/unreconciled
  seed['vendor_wallet_transactions/vwt_unknown'] = {
    id: 'vwt_unknown',
    uid: 'v_pag',
    type: 'mystery_credit_type',
    direction: 'credit',
    amountFCFA: 1000,
    status: 'committed',
    createdAt: 5000,
  };
  // 1 payout debit (6000 FCFA)
  seed['vendor_wallet_transactions/vwt_payout'] = {
    id: 'vwt_payout',
    uid: 'v_pag',
    type: 'wallet_payout',
    direction: 'debit',
    amountFCFA: 6000,
    status: 'committed',
    createdAt: 6000,
  };

  const db = createRegDb(seed);
  const allEntries = await fetchAllCompartmentLedgerEntries(db, FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS, 'v_pag');
  assert.equal(allEntries.length, 262);

  const check = await checkSettledFundsForPayout(db, {
    uid: 'v_pag',
    walletType: 'vendor',
    requestedAmountFCFA: 20000,
  });
  assert.equal(check.eligible, true);
  assert.equal(check.availableSettledFCFA, 20000); // 26000 - 6000
  assert.equal(check.unsettledTotalFCFA, 1000); // mystery credit stays unsettled

  const overview = await getVendorWalletOverview(db, { merchantUid: 'v_pag', limit: 20 });
  assert.equal(overview.settledAvailableFCFA, 20000);
  assert.equal(overview.unsettledBalanceFCFA, 1000);

  const pure = computeNetSettledFromLedger({
    entries: [{ type: 'unknown_credit', direction: 'credit', amountFCFA: 5000, status: 'committed' }],
    trackingByOrder: new Map(),
  });
  assert.equal(pure.availableSettledFCFA, 0);
  assert.equal(pure.unreconciledCreditsFCFA, 5000);
});

test('ANOM-06, ANOM-11, ANOM-15: HTTP routes enforce walletType, refund participant/bounds/strict integer split, and paymentId required in prod', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const db = createRegDb({
    'users/v_http': {
      uid: 'v_http',
      role: 'vendeur',
      vendorWalletBalanceFCFA: 0,
      walletBalanceFCFA: 5000, // frozen legacy
    },
    'users/stranger': { uid: 'stranger', role: 'client' },
    'deliveries/ORD_HTTP_NO_PAYID': {
      id: '#ORD_HTTP_NO_PAYID',
      merchantId: 'v_http',
      status: 'en_attente',
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 10000,
      // Intentionally missing paymentId
    },
  });

  serverMod.setFirestoreAdminForTests(db as any);
  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'admin-tok') return { uid: 'admin_h', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    throw new Error('Unauthorized');
  });

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  // ANOM-06: /api/admin/wallet/adjust requires walletType & never mutates legacy walletBalanceFCFA
  const adjMissingType = await fetch(`${baseUrl}/api/admin/wallet/adjust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({ targetUid: 'v_http', amount: 1000, type: 'credit', note: 'Test', idempotencyKey: 'adj_m_1' }),
  });
  assert.equal(adjMissingType.status, 400);
  assert.equal((await adjMissingType.json()).code, 'WALLET_TYPE_REQUIRED');

  const adjOk = await fetch(`${baseUrl}/api/admin/wallet/adjust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'v_http',
      walletType: 'vendor',
      amount: 1000,
      type: 'credit',
      note: 'Ajustement isolé vendeur',
      idempotencyKey: 'adj_v_1',
    }),
  });
  assert.equal(adjOk.status, 200);
  assert.equal(db.store.get('users/v_http')!.vendorWalletBalanceFCFA, 1000);
  assert.equal(db.store.get('users/v_http')!.walletBalanceFCFA, 5000); // frozen legacy untouched

  // ANOM-11: /api/admin/refunds/request rejects non-participant and over-refund
  const nonParticipant = await fetch(`${baseUrl}/api/admin/refunds/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      orderId: 'ORD_HTTP_NO_PAYID',
      targetUid: 'stranger',
      amountFCFA: 2000,
      reason: 'Tentative bénéficiaire étranger',
      idempotencyKey: 'req_np_1',
    }),
  });
  assert.equal(nonParticipant.status, 403);

  const overReq = await fetch(`${baseUrl}/api/admin/refunds/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      orderId: 'ORD_HTTP_NO_PAYID',
      targetUid: 'v_http',
      amountFCFA: 99000,
      reason: 'Sur-remboursement demande',
      idempotencyKey: 'req_over_1',
    }),
  });
  assert.equal(overReq.status, 400);

  // ANOM-11: empty string split "" must NOT coerce to 0 (incomplete split rejected 400; invalid text rejected 400)
  const emptySplit = await fetch(`${baseUrl}/api/admin/refunds/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      orderId: 'ORD_HTTP_NO_PAYID',
      targetUid: 'v_http',
      amountFCFA: 5000,
      reason: 'Split chaîne vide incomplet',
      idempotencyKey: 'req_empty_split',
      vendorReversalFCFA: '',
      courierReversalFCFA: 5000,
      commissionReversalFCFA: 0,
    }),
  });
  assert.equal(emptySplit.status, 400);
  assert.equal((await emptySplit.json()).code, 'INCOMPLETE_REVERSAL_SPLIT');

  const badSplitText = await fetch(`${baseUrl}/api/admin/refunds`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      orderId: 'ORD_HTTP_NO_PAYID',
      targetUid: 'v_http',
      amountFCFA: 5000,
      reason: 'Split non numérique',
      idempotencyKey: 'req_bad_split_text',
      externalRefundRef: 'EXT_BAD_SPLIT_1',
      proofUrl: OFFICIAL_PROOF_URL,
      vendorReversalFCFA: 'abc',
    }),
  });
  assert.equal(badSplitText.status, 400);
  assert.equal((await badSplitText.json()).code, 'INVALID_REVERSAL_SPLIT');

  // ANOM-15: Missing paymentId rejected in production unless explicit audited override
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const noPayIdProd = await executeVerifiedManualRefund(db, {
      orderDocId: 'ORD_HTTP_NO_PAYID',
      targetUid: 'v_http',
      amountFCFA: 5000,
      reason: 'Test prod sans paymentId',
      idempotencyKey: 'ref_prod_nopayid_1',
      externalRefundRef: 'EXT_PROD_NP_1',
      proofUrl: OFFICIAL_PROOF_URL,
      adminUid: 'admin_h',
      adminEmail: 'Pamphile.gbede@gmail.com',
      isProduction: true,
    });
    assert.equal(noPayIdProd.ok, false);
    if (!noPayIdProd.ok) assert.equal(noPayIdProd.code, 'PAYMENT_RECORD_REQUIRED');
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

test('ANOM-12: reconcile-legacy-wallets matches merchantId & orderDocId, flags SIM_LLP_* and deleted orders', () => {
  const report = classifyLegacyWalletTransactions({
    uid: 'u_leg_anom12',
    role: 'vendeur',
    email: 'leg12@livralink.bj',
    storedWalletBalanceFCFA: 15000,
    ordersById: new Map([
      [
        'DOC_ID_1',
        {
          id: '#ORD-1',
          docId: 'DOC_ID_1',
          merchantId: 'u_leg_anom12',
          customerPaymentMode: 'full_online',
          paymentStatus: 'paid',
        },
      ],
    ]),
    transactions: [
      { id: 't_ok', uid: 'u_leg_anom12', orderDocId: 'DOC_ID_1', type: 'vendor_order_earning', amountFCFA: 8000, status: 'committed' },
      { id: 't_sim', uid: 'u_leg_anom12', providerReference: 'SIM_LLP_FAKE', type: 'vendor_order_earning', amountFCFA: 3000, status: 'committed' },
      { id: 't_del', uid: 'u_leg_anom12', orderDocId: 'DELETED_ORD', type: 'vendor_order_earning', amountFCFA: 4000, status: 'committed' },
    ],
  });
  assert.equal(report.categories.confirmed_electronic_vendor.netFCFA, 8000);
  assert.equal(report.categories.ambiguous_or_unreconciled.netFCFA, 7000);
  assert.ok(report.warnings.some((w) => w.includes('SIM_LLP_')));
  assert.ok(report.warnings.some((w) => w.toLowerCase().includes('introuvable') || w.toLowerCase().includes('supprimée')));
});

test('ANOM-14: Regularization debt blocks dispatch offer & batch tour acceptance; backup exports archives/batches without restore', async () => {
  assert.ok(SAFE_BACKUP_COLLECTIONS.includes('legacy_wallet_archives' as any));
  assert.ok(SAFE_BACKUP_COLLECTIONS.includes('payout_settlement_batches' as any));
  assert.equal(SAFE_RESTORE_COLLECTIONS.includes('legacy_wallet_archives' as any), false);
  assert.equal(SAFE_RESTORE_COLLECTIONS.includes('payout_settlement_batches' as any), false);

  const nowMs = Date.now();
  const db = createRegDb({
    'users/c_reg_debt': {
      uid: 'c_reg_debt',
      role: 'livreur',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_ligne',
      isAvailable: true,
      regularizationDebtFCFA: 2500,
      regularizationBlocked: true,
      commissionDebtFCFA: 0,
      commissionBlocked: false,
    },
    'kyc_submissions/c_reg_debt': {
      uid: 'c_reg_debt',
      status: 'valide',
    },
    'deliveries/ORD_DISPATCH_BLK': {
      id: '#ORD_DISPATCH_BLK',
      merchantId: 'v_1',
      status: 'en_attente',
      dispatchState: 'offering',
      targetCourierId: 'c_reg_debt',
      offerExpiresAt: nowMs + 60_000,
      deliveryFee: 1500,
    },
  });

  await assert.rejects(
    () =>
      respondToDeliveryOffer(db, {
        orderDocId: 'ORD_DISPATCH_BLK',
        courierUid: 'c_reg_debt',
        action: 'accept',
        nowMs,
      }),
    (err: any) => err?.code === 'REGULARIZATION_DEBT_BLOCKED' || err?.statusCode === 403
  );

  await assert.rejects(
    () =>
      acceptBatchTour(db, {
        courierUid: 'c_reg_debt',
        orderDocIds: ['ORD_DISPATCH_BLK'],
        nowMs,
      }),
    (err: any) => err?.code === 'REGULARIZATION_DEBT_BLOCKED' || err?.statusCode === 403
  );
});
