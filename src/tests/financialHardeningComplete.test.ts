import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  calculateCommissionBreakdown,
  enforceLockedCommissionPolicy,
  isCourierBlockedByCommissionDebt,
} from '../utils/pricingCalculator';
import { resolveOrderPaymentBreakdown } from '../utils/paymentModes';
import { createP0SecurityService } from '../server/p0Security';
import {
  checkSettledFundsForPayout,
  executeVerifiedManualRefund,
  FINANCIAL_COLLECTIONS,
  recordManualSettlementBatch,
  stageOrderEscrowAndSettlementPending,
  stageRefundRequestOnCancel,
} from '../server/financialLedgerService';
import { handleMobileMoneyWebhook } from '../server/paymentService';
import { classifyLegacyWalletTransactions } from '../../scripts/reconcile-legacy-wallets';
import {
  SAFE_BACKUP_COLLECTIONS,
  SAFE_RESTORE_COLLECTIONS,
  SENSITIVE_DELIVERY_RESTORE_FIELDS,
  SENSITIVE_USER_RESTORE_FIELDS,
} from '../server/systemBackupService';
import { createSasPayCheckoutSessionOnServer } from '../server/mobileMoneyProvider';
import { extractProviderTransactionPayload } from '../server/mobileMoneyAdapters';

const SASPAY_ENV = {
  SASPAY_ENVIRONMENT: 'sandbox',
  SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
  SASPAY_SANDBOX_API_KEY: 'sk_test_hardening_key_123456',
  SASPAY_SANDBOX_WEBHOOK_SECRET: 'whsec_hardening_secret_1234567890',
  SASPAY_ENABLED_NETWORKS: 'mtn_bj,moov_bj,celtiis_bj,card',
  PAYOUT_PROVIDER_MODE: 'mtn_momo', // Intentionally NOT saspay to verify PAYIN/PAYOUT decoupling
};

function signSasPayWebhook(rawBody: string, secret: string, tsSec: number): string {
  return crypto.createHmac('sha256', secret).update(`${tsSec}.${rawBody}`).digest('hex');
}

function createFakeDb(seed: Record<string, Record<string, any>> = {}) {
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

  const queryRows = (colPath: string, filters: Array<[string, string, any]>) => {
    const prefix = `${colPath}/`;
    const docs: any[] = [];
    for (const [k, v] of store.entries()) {
      if (!k.startsWith(prefix)) continue;
      if (k.slice(prefix.length).includes('/')) continue;
      let match = true;
      for (const [field, op, val] of filters) {
        if (op === '==' && v[field] !== val) match = false;
        if (op === 'in' && (!Array.isArray(val) || !val.includes(v[field]))) match = false;
      }
      if (match) docs.push(makeSnap(k, v));
    }
    return { empty: docs.length === 0, size: docs.length, docs };
  };

  const makeQuery = (colPath: string, filters: Array<[string, string, any]> = []): any => ({
    where: (field: string, op: string, val: any) => makeQuery(colPath, [...filters, [field, op, val]]),
    limit: () => makeQuery(colPath, filters),
    orderBy: () => makeQuery(colPath, filters),
    get: async () => queryRows(colPath, filters),
    __isQuery: true,
    __colPath: colPath,
    __filters: filters,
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
    where: (field: string, op: string, val: any) => makeQuery(colPath, [[field, op, val]]),
    limit: () => makeQuery(colPath),
    orderBy: () => makeQuery(colPath),
    get: async () => queryRows(colPath, []),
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
              return queryRows(target.__colPath, target.__filters);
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
          delete: (ref: any) => {
            staging.set(ref.path, null);
          },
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

test('Lot P0-B: Locked commission policy enforces 5% on delivery only, vendor comm = 0%, service fee = 0%', () => {
  const locked = enforceLockedCommissionPolicy({
    commissionEnabled: true,
    platformCommissionPercent: 5,
    vendorCommissionEnabled: true,
    vendorCommissionPercent: 10,
    serviceFeeEnabled: true,
    serviceFeePercent: 7,
  });
  assert.equal(locked.vendorCommissionEnabled, false);
  assert.equal(locked.vendorCommissionPercent, 0);
  assert.equal(locked.serviceFeeEnabled, false);
  assert.equal(locked.serviceFeePercent, 0);
  assert.equal(locked.platformCommissionPercent, 5);

  // Reference example: 20 000 F product + 2 500 F delivery
  const activeBreakdown = calculateCommissionBreakdown({
    deliveryFeeFCFA: 2500,
    commissionsConfig: {
      commissionEnabled: true,
      platformCommissionPercent: 5,
      vendorCommissionEnabled: true,
      vendorCommissionPercent: 10,
      serviceFeeEnabled: true,
      serviceFeePercent: 5,
    },
  });
  assert.equal(activeBreakdown.platformCommissionFCFA, 125);
  assert.equal(activeBreakdown.vendorCommissionFCFA, 0);
  assert.equal(activeBreakdown.serviceFeeFCFA, 0);
  assert.equal(activeBreakdown.courierCommissionFCFA, 125);
  assert.equal(activeBreakdown.deliveryFeeFCFA - activeBreakdown.courierCommissionFCFA, 2375);
  assert.equal(activeBreakdown.totalPlatformRevenueFCFA, 125);

  const disabledBreakdown = calculateCommissionBreakdown({
    deliveryFeeFCFA: 2500,
    commissionsConfig: {
      commissionEnabled: false,
      platformCommissionPercent: 5,
      vendorCommissionEnabled: true,
      vendorCommissionPercent: 10,
      serviceFeeEnabled: true,
      serviceFeePercent: 5,
    },
  });
  assert.equal(disabledBreakdown.platformCommissionFCFA, 0);
  assert.equal(disabledBreakdown.courierCommissionFCFA, 0);
  assert.equal(disabledBreakdown.deliveryFeeFCFA - disabledBreakdown.courierCommissionFCFA, 2500);
});

test('Lot P0-C: PAYOUT_PROVIDER_MODE=mtn_momo never blocks SasPay PAYIN webhooks & rejects non-integer XOF amounts', async () => {
  // Non-integer XOF rejected by adapter payload extractor
  const badParsed = extractProviderTransactionPayload('saspay', {
    event: 'transaction.success',
    data: { id: 'pay_frac', status: 'SUCCESS', amount: '2500.75', currency: 'XOF' },
  });
  assert.equal(badParsed.amountFCFA, undefined);
  const goodParsed = extractProviderTransactionPayload('saspay', {
    event: 'transaction.success',
    data: { id: 'pay_int', status: 'SUCCESS', amount: '2500.00', currency: 'XOF' },
  });
  assert.equal(goodParsed.amountFCFA, 2500);

  // SasPay transaction: null must NOT reuse sessionId as transactionId
  const sessionRes = await createSasPayCheckoutSessionOnServer({
    amountFCFA: 2500,
    description: 'Test null tx',
    returnUrl: 'https://livralink.oxy-dev.cc/return',
    metadata: { orderDocId: 'ORD_NULL_TX' },
    env: SASPAY_ENV,
    httpPost: async () => ({
      ok: true,
      status: 201,
      json: async () => ({
        data: {
          id: 'cs_null_tx_01',
          transaction: null,
          checkout_url: 'https://checkout.saspay.me/cs_null_tx_01',
          status: 'PENDING',
        },
      }),
    }),
  });
  assert.equal(sessionRes.ok, true);
  if (sessionRes.ok) {
    assert.equal(sessionRes.sessionId, 'cs_null_tx_01');
    assert.equal(sessionRes.providerTransactionId, undefined);
  }

  // PAYIN webhook succeeds despite PAYOUT_PROVIDER_MODE=mtn_momo
  const nowMs = Date.now();
  const db = createFakeDb({
    'users/vendor_dec': { uid: 'vendor_dec', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
    'deliveries/ORD_DEC': {
      id: '#ORD_DEC',
      merchantId: 'vendor_dec',
      itemValueCOD: 20000,
      deliveryFee: 2500,
      totalCustomerPayable: 22500,
      onlinePayableFCFA: 22500,
      cashToCollectByCourierFCFA: 0,
      customerPaymentMode: 'full_online',
      paymentStatus: 'pending',
      paymentCurrency: 'XOF',
    },
    'payment_sessions/cs_dec_01': {
      sessionId: 'cs_dec_01',
      orderDocId: 'ORD_DEC',
      amountFCFA: 22500,
      currency: 'XOF',
      status: 'pending',
      ownerUid: 'vendor_dec',
    },
  });
  const tsSec = Math.floor(nowMs / 1000);
  const rawBody = JSON.stringify({
    event: 'transaction.success',
    event_id: 'evt_dec_01',
    data: {
      id: 'pay_dec_01',
      status: 'SUCCESS',
      amount: '22500.00',
      currency: 'XOF',
      metadata: { orderDocId: 'ORD_DEC', operationType: 'order_payment', sessionId: 'cs_dec_01' },
    },
  });
  const wh = await handleMobileMoneyWebhook(db, {
    rawBody,
    headers: {
      'x-webhook-event': 'transaction.success',
      'x-webhook-signature': signSasPayWebhook(rawBody, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET, tsSec),
      'x-webhook-timestamp': String(tsSec),
    },
    env: SASPAY_ENV,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'pay_dec_01', status: 'SUCCESS', amount: '22500.00', currency: 'XOF' }),
    }),
  });
  assert.equal(wh.ok, true);
  assert.ok(db.store.get(`${FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER}/esc_ORD_DEC`));
  assert.ok(db.store.get(`${FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING}/stl_ord_ORD_DEC`));
});

test('Lot P0-D: Option 1 cash event + debt blocking (0 FCFA tolerance) + active order completion allowed', async () => {
  const db = createFakeDb({
    'system_config/platform_settings': {
      commissions: {
        commissionEnabled: true,
        platformCommissionPercent: 5,
        vendorCommissionEnabled: true,
        vendorCommissionPercent: 10,
        serviceFeeEnabled: true,
        serviceFeePercent: 5,
        commissionCollectionMode: 'prepaid_wallet',
      },
    },
    'users/c_opt1': {
      uid: 'c_opt1',
      role: 'livreur',
      isKycVerified: true,
      status: 'en_course',
      courierWalletBalanceFCFA: 0,
      commissionWalletBalanceFCFA: 50,
      commissionDebtFCFA: 0,
      commissionBlocked: false,
      totalDeliveries: 0,
    },
    'deliveries/ORD_CASH_REF': {
      id: '#ORD_CASH_REF',
      merchantId: 'v_opt1',
      courierId: 'c_opt1',
      status: 'en_cours',
      customerPaymentMode: 'cash_on_delivery',
      itemValueCOD: 20000,
      deliveryFee: 2500,
      onlinePayableFCFA: 0,
      cashToCollectByCourierFCFA: 22500,
      remunerationSnapshot: { courierId: 'c_opt1', grossDeliveryFeeFCFA: 2500, netCourierEarningFCFA: 2500 },
    },
    'deliveries/ORD_CASH_REF/private/otp': { otpCode: '2250' },
  });

  const p0 = createP0SecurityService(db, { getSecretSalt: () => 'test-secret-salt-32-chars-minimum!' });
  const pod = await p0.completeDeliveryPod({
    cleanDocId: 'ORD_CASH_REF',
    callerUid: 'c_opt1',
    isAdmin: false,
    otpCode: '2250',
    signatureDataUrl: '/api/pod/media?path=pod%2FORD_CASH_REF%2Fsig.png',
    signedByName: 'Client Ref',
  });
  assert.equal(pod.ok, true);
  if (pod.ok) {
    assert.equal(pod.walletCreditApplied, false);
    assert.equal(pod.walletCreditAmountFCFA, 0);
    assert.equal(pod.cashEventRecorded, true);
    assert.equal(pod.commissionAmountFCFA, 125); // 5% of 2500 ONLY
    assert.equal(pod.commissionDebitedFromWalletFCFA, 50);
    assert.equal(pod.commissionDebtCreatedFCFA, 75);
  }
  const cAfter = db.store.get('users/c_opt1')!;
  assert.equal(cAfter.courierWalletBalanceFCFA, 0);
  assert.equal(cAfter.commissionDebtFCFA, 75);
  assert.equal(cAfter.commissionBlocked, true);
  assert.equal(isCourierBlockedByCommissionDebt(cAfter), true);
  const cashEvent = db.store.get('courier_cash_events/cash_ORD_CASH_REF')!;
  assert.equal(cashEvent.productAmountFCFA, 20000);
  assert.equal(cashEvent.deliveryFeeFCFA, 2500);
  assert.equal(cashEvent.totalCollectedFCFA, 22500);
});

test('Lot P0-F & Settlement: Payout blocked before settlement, allowed after manual batch; refunds require ref+proof, split & handle post-payout debt + concurrency', async () => {
  const db = createFakeDb({
    'users/v_stl': {
      uid: 'v_stl',
      role: 'vendeur',
      vendorWalletBalanceFCFA: 20000,
      regularizationDebtFCFA: 0,
      regularizationBlocked: false,
    },
    'users/c_stl': {
      uid: 'c_stl',
      role: 'livreur',
      courierWalletBalanceFCFA: 2375,
      regularizationDebtFCFA: 0,
      regularizationBlocked: false,
    },
    'deliveries/ORD_STL_1': {
      id: '#ORD_STL_1',
      merchantId: 'v_stl',
      courierId: 'c_stl',
      status: 'livree',
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 22500,
      itemValueCOD: 20000,
      deliveryFee: 2500,
      vendorCreditApplied: true,
      vendorCreditAmountFCFA: 20000,
      walletCreditApplied: true,
      walletCreditAmountFCFA: 2375,
      commissionAmountFCFA: 125,
    },
    'deliveries/ORD_CANCEL_PRE': {
      id: '#ORD_CANCEL_PRE',
      merchantId: 'v_stl',
      status: 'en_attente',
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 22500,
      itemValueCOD: 20000,
      deliveryFee: 2500,
    },
  });

  // Stage escrow + pending settlement
  await db.runTransaction(async (tx: any) => {
    stageOrderEscrowAndSettlementPending({
      tx,
      db,
      orderDocId: 'ORD_STL_1',
      orderDisplayId: '#ORD_STL_1',
      merchantId: 'v_stl',
      customerPaymentMode: 'full_online',
      paidAmountFCFA: 22500,
      productAmountFCFA: 20000,
      deliveryFeeFCFA: 2500,
      paymentId: 'pay_stl_01',
      provider: 'saspay',
      providerReference: 'pay_stl_01',
      nowMs: 1000,
      nowIso: new Date(1000).toISOString(),
    });
    stageOrderEscrowAndSettlementPending({
      tx,
      db,
      orderDocId: 'ORD_CANCEL_PRE',
      orderDisplayId: '#ORD_CANCEL_PRE',
      merchantId: 'v_stl',
      customerPaymentMode: 'full_online',
      paidAmountFCFA: 22500,
      productAmountFCFA: 20000,
      deliveryFeeFCFA: 2500,
      paymentId: 'pay_cancel_01',
      provider: 'saspay',
      providerReference: 'pay_cancel_01',
      nowMs: 1000,
      nowIso: new Date(1000).toISOString(),
    });
    // Record vendor ledger credit so checkSettledFundsForPayout tracks ORD_STL_1 settlement eligibility
    tx.set(db.collection(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS).doc('vwt_pod_ORD_STL_1'), {
      id: 'vwt_pod_ORD_STL_1',
      uid: 'v_stl',
      orderDocId: 'ORD_STL_1',
      type: 'vendor_order_earning',
      direction: 'credit',
      amountFCFA: 20000,
      status: 'committed',
      createdAt: 1000,
    });
  });

  // Payout blocked BEFORE settlement batch
  const beforeStl = await checkSettledFundsForPayout(db, {
    uid: 'v_stl',
    walletType: 'vendor',
    requestedAmountFCFA: 5000,
  });
  assert.equal(beforeStl.eligible, false);

  // Record manual settlement batch
  const batchRes = await recordManualSettlementBatch(db, {
    batchReference: 'SASPAY_SETTLE_2026_001',
    settledDateIso: '2026-12-27',
    grossAmountFCFA: 22500,
    netReceivedAmountFCFA: 22000,
    proofUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/refund_proofs%2Fsettle_001%2Fproof.pdf?alt=media',
    orderDocIds: ['ORD_STL_1'],
    adminUid: 'admin_1',
    adminEmail: 'admin@livralink.bj',
  });
  assert.equal(batchRes.ok, true);

  // Double settlement rejected
  const batchDup = await recordManualSettlementBatch(db, {
    batchReference: 'SASPAY_SETTLE_2026_001',
    settledDateIso: '2026-12-27',
    grossAmountFCFA: 22500,
    netReceivedAmountFCFA: 22000,
    proofUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/refund_proofs%2Fsettle_001%2Fproof.pdf?alt=media',
    orderDocIds: ['ORD_STL_1'],
    adminUid: 'admin_1',
    adminEmail: 'admin@livralink.bj',
  });
  assert.equal(batchDup.ok, false);

  // Payout allowed AFTER settlement batch
  const afterStl = await checkSettledFundsForPayout(db, {
    uid: 'v_stl',
    walletType: 'vendor',
    requestedAmountFCFA: 5000,
  });
  assert.equal(afterStl.eligible, true);

  // Cancel paid pre-POD order stages refund request automatically
  let stagedRefundId: string | null = null;
  await db.runTransaction(async (tx: any) => {
    const cancelOrderData = db.store.get('deliveries/ORD_CANCEL_PRE')!;
    stagedRefundId = stageRefundRequestOnCancel({
      tx,
      db,
      orderDocId: 'ORD_CANCEL_PRE',
      orderDisplayId: '#ORD_CANCEL_PRE',
      orderData: cancelOrderData,
      reason: 'Annulation admin avant enlèvement',
      adminUid: 'admin_1',
      adminEmail: 'admin@livralink.bj',
      nowMs: 2000,
      nowIso: new Date(2000).toISOString(),
    });
  });
  assert.ok(stagedRefundId);
  assert.equal(db.store.get(`${FINANCIAL_COLLECTIONS.REFUNDS}/${stagedRefundId}`)!.status, 'requested');

  // Reject refund without proofUrl
  const noProof = await executeVerifiedManualRefund(db, {
    orderDocId: 'ORD_STL_1',
    targetUid: 'v_stl',
    amountFCFA: 10000,
    reason: 'Test sans preuve',
    idempotencyKey: 'ref_no_proof',
    externalRefundRef: 'EXT_NP_01',
    proofUrl: '',
    vendorReversalFCFA: 8000,
    courierReversalFCFA: 1900,
    commissionReversalFCFA: 100,
    adminUid: 'admin_1',
    adminEmail: 'admin@livralink.bj',
  });
  assert.equal(noProof.ok, false);

  // Reject partial post-POD refund without matching split
  const badSplit = await executeVerifiedManualRefund(db, {
    orderDocId: 'ORD_STL_1',
    targetUid: 'v_stl',
    amountFCFA: 10000,
    reason: 'Mauvaise ventilation',
    idempotencyKey: 'ref_bad_split',
    externalRefundRef: 'EXT_BS_01',
    proofUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/refund_proofs%2Fbs_01%2Fbs.pdf?alt=media',
    vendorReversalFCFA: 5000,
    courierReversalFCFA: 1000,
    commissionReversalFCFA: 100,
    adminUid: 'admin_1',
    adminEmail: 'admin@livralink.bj',
  });
  assert.equal(badSplit.ok, false);

  // Simulate vendor already withdrew everything so refund post-POD creates blocking regularization debt
  db.store.get('users/v_stl')!.vendorWalletBalanceFCFA = 0;

  // Concurrent refunds (15000 + 15000 > 22500): only 1 succeeds
  const [cr1, cr2] = await Promise.all([
    executeVerifiedManualRefund(db, {
      orderDocId: 'ORD_STL_1',
      targetUid: 'v_stl',
      amountFCFA: 15000,
      reason: 'Remboursement partiel post-POD vérifié',
      idempotencyKey: 'ref_post_race_1',
      externalRefundRef: 'EXT_POST_001',
      proofUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/refund_proofs%2Fpost_01%2Fpost1.pdf?alt=media',
      vendorReversalFCFA: 13000,
      courierReversalFCFA: 1900,
      commissionReversalFCFA: 100,
      adminUid: 'admin_1',
      adminEmail: 'admin@livralink.bj',
    }),
    executeVerifiedManualRefund(db, {
      orderDocId: 'ORD_STL_1',
      targetUid: 'v_stl',
      amountFCFA: 15000,
      reason: 'Remboursement concurrent dupliqué',
      idempotencyKey: 'ref_post_race_2',
      externalRefundRef: 'EXT_POST_002',
      proofUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/refund_proofs%2Fpost_02%2Fpost2.pdf?alt=media',
      vendorReversalFCFA: 13000,
      courierReversalFCFA: 1900,
      commissionReversalFCFA: 100,
      adminUid: 'admin_1',
      adminEmail: 'admin@livralink.bj',
    }),
  ]);
  assert.equal([cr1, cr2].filter((r) => r.ok).length, 1);
  // Vendor never goes negative; regularization debt is created and blocking
  const vendorAfter = db.store.get('users/v_stl')!;
  assert.equal(vendorAfter.vendorWalletBalanceFCFA, 0);
  assert.equal(vendorAfter.regularizationDebtFCFA, 13000);
  assert.equal(vendorAfter.regularizationBlocked, true);
  // Courier had 2375 -> 2375 - 1900 = 475
  assert.equal(db.store.get('users/c_stl')!.courierWalletBalanceFCFA, 475);
});

test('Lot P0-E: Legacy wallet classifier separates 4 categories without auto-crediting withdrawable wallets', () => {
  const report = classifyLegacyWalletTransactions({
    uid: 'u_leg_1',
    role: 'livreur',
    email: 'legacy@livralink.bj',
    storedWalletBalanceFCFA: 30000,
    transactions: [
      { id: 't1', uid: 'u_leg_1', type: 'vendor_order_earning', amountFCFA: 10000, status: 'committed', customerPaymentMode: 'full_online', paymentStatus: 'paid' },
      { id: 't2', uid: 'u_leg_1', type: 'delivery_earning', amountFCFA: 2000, status: 'committed', customerPaymentMode: 'delivery_fee_online', paymentStatus: 'paid' },
      { id: 't3', uid: 'u_leg_1', type: 'delivery_earning', amountFCFA: 5000, status: 'committed', customerPaymentMode: 'cash_on_delivery' },
      { id: 't4', uid: 'u_leg_1', type: 'admin_credit', amountFCFA: 8000, status: 'committed' },
    ],
  });
  assert.equal(report.categories.confirmed_electronic_vendor.netFCFA, 10000);
  assert.equal(report.categories.confirmed_electronic_courier.netFCFA, 2000);
  assert.equal(report.categories.cash_option1_non_withdrawable.netFCFA, 5000);
  assert.equal(report.categories.ambiguous_or_unreconciled.netFCFA, 8000);
  assert.equal(report.discrepancyFCFA, 5000);
  assert.equal(report.reconciliationStatus, 'discrepancy_manual_review');
  assert.equal(report.plannedAction, 'freeze_only_no_transfer');
});

test('Lot P3: Backup/restore deny-lists, Firestore rules, and Storage rules protect all new financial compartments', () => {
  for (const col of [
    FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS,
    FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS,
    FINANCIAL_COLLECTIONS.COURIER_CASH_EVENTS,
    FINANCIAL_COLLECTIONS.PLATFORM_LEDGER,
    FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER,
    FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING,
    FINANCIAL_COLLECTIONS.REFUNDS,
    FINANCIAL_COLLECTIONS.REGULARIZATION_DEBTS,
  ]) {
    assert.ok(SAFE_BACKUP_COLLECTIONS.includes(col as any), `${col} must be in SAFE_BACKUP_COLLECTIONS`);
    assert.equal(SAFE_RESTORE_COLLECTIONS.includes(col as any), false, `${col} must NOT be in SAFE_RESTORE_COLLECTIONS`);
  }

  for (const f of [
    'vendorWalletBalanceFCFA',
    'courierWalletBalanceFCFA',
    'legacyWalletBalanceFCFA',
    'legacyWalletFrozen',
    'regularizationDebtFCFA',
    'regularizationBlocked',
  ]) {
    assert.ok(SENSITIVE_USER_RESTORE_FIELDS.has(f), `${f} must be in SENSITIVE_USER_RESTORE_FIELDS`);
  }
  assert.ok(SENSITIVE_DELIVERY_RESTORE_FIELDS.has('escrowStatus'));
  assert.ok(SENSITIVE_DELIVERY_RESTORE_FIELDS.has('settlementStatus'));

  const rules = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
  for (const col of [
    'vendor_wallet_transactions',
    'courier_wallet_transactions',
    'courier_cash_events',
    'platform_ledger',
    'order_escrow_ledger',
    'psp_settlement_tracking',
    'refund_external_refs',
    'regularization_debts',
    'legacy_wallet_archives',
  ]) {
    assert.ok(rules.includes(`match /${col}/`), `firestore.rules must protect ${col}`);
  }
  const storageRules = fs.readFileSync(path.join(process.cwd(), 'storage.rules'), 'utf8');
  assert.ok(storageRules.includes('match /refund_proofs/'));

  const bd = resolveOrderPaymentBreakdown({
    itemValueCOD: 20000,
    deliveryFee: 2500,
    customerPaymentMode: 'full_online',
  });
  assert.equal(bd.onlinePayableFCFA, 22500);
  assert.equal(bd.cashToCollectByCourierFCFA, 0);
});
