import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  formatSasPayChannelsLabel,
  getCustomerPaymentModeLabel,
  isOnlineCustomerPaymentMode,
  normalizeCustomerPaymentMode,
  resolveOrderPaymentBreakdown,
} from '../utils/paymentModes';
import {
  createSasPayOrderCheckout,
  getVendorWalletOverview,
  handleMobileMoneyWebhook,
} from '../server/paymentService';
import { createP0SecurityService, type P0FirestoreLike } from '../server/p0Security';

const SASPAY_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  SASPAY_ENVIRONMENT: 'sandbox',
  SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
  SASPAY_SANDBOX_API_KEY: 'sk_test_saspay_three_options_123456',
  SASPAY_SANDBOX_WEBHOOK_SECRET: 'whsec_test_saspay_three_options_654321',
  SASPAY_ENABLED_NETWORKS: 'mtn_bj,moov_bj,celtiis_bj,card',
  APP_URL: 'https://livralink.oxy-dev.cc',
};

function signSasPayWebhook(rawBody: string, secret: string, tsSec: number): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${tsSec}.${rawBody}`, 'utf8')
    .digest('hex');
}

function createFakeFirestore(initial?: Record<string, Record<string, any>>): P0FirestoreLike & {
  store: Map<string, Record<string, any>>;
} {
  const store = new Map<string, Record<string, any>>();
  for (const [k, v] of Object.entries(initial || {})) {
    store.set(k, structuredClone(v));
  }

  const makeSnap = (docPath: string) => {
    const val = store.get(docPath);
    const id = docPath.split('/').pop() || '';
    return {
      id,
      exists: val !== undefined,
      data: () => (val ? structuredClone(val) : undefined),
    };
  };

  const makeDocRef = (docPath: string): any => ({
    id: docPath.split('/').pop() || '',
    path: docPath,
    collection: (subCol: string) => ({
      doc: (subId: string) => makeDocRef(`${docPath}/${subCol}/${subId}`),
    }),
    get: async () => makeSnap(docPath),
    set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      if (opts?.merge && store.has(docPath)) {
        store.set(docPath, { ...structuredClone(store.get(docPath)!), ...structuredClone(data) });
      } else {
        store.set(docPath, structuredClone(data));
      }
    },
    update: async (patch: Record<string, any>) => {
      const existing = store.get(docPath);
      if (!existing) throw new Error(`Document not found: ${docPath}`);
      store.set(docPath, { ...structuredClone(existing), ...structuredClone(patch) });
    },
    delete: async () => {
      store.delete(docPath);
    },
  });

  const makeQuery = (
    colPath: string,
    filters: Array<{ field: string; op: string; value: any }> = [],
    maxCount?: number
  ): any => ({
    where: (field: string, op: string, value: any) =>
      makeQuery(colPath, [...filters, { field, op, value }], maxCount),
    limit: (n: number) => makeQuery(colPath, filters, n),
    get: async () => {
      let entries = Array.from(store.entries()).filter(
        ([k]) => k.startsWith(`${colPath}/`) && k.slice(colPath.length + 1).indexOf('/') === -1
      );
      for (const f of filters) {
        if (f.op === '==') {
          entries = entries.filter(([, v]) => v?.[f.field] === f.value);
        }
      }
      if (typeof maxCount === 'number') {
        entries = entries.slice(0, maxCount);
      }
      const docs = entries.map(([k]) => makeSnap(k));
      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
      };
    },
  });

  const db: any = {
    store,
    doc: (docPath: string) => makeDocRef(docPath),
    collection: (colPath: string) => ({
      doc: (id: string) => makeDocRef(`${colPath}/${id}`),
      where: (field: string, op: string, value: any) => makeQuery(colPath, [{ field, op, value }]),
      limit: (n: number) => makeQuery(colPath, [], n),
      get: async () => makeQuery(colPath).get(),
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const staged = new Map<string, Record<string, any> | null>();
      const tx = {
        get: async (target: any) => {
          if (target && typeof target.get === 'function' && !target.path) {
            return target.get();
          }
          const docPath = target.path as string;
          if (staged.has(docPath)) {
            const val = staged.get(docPath);
            return {
              id: target.id,
              exists: val !== null,
              data: () => (val ? structuredClone(val) : undefined),
            };
          }
          return makeSnap(docPath);
        },
        set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
          const base = staged.has(ref.path) ? staged.get(ref.path) : store.get(ref.path);
          if (opts?.merge && base) {
            staged.set(ref.path, { ...structuredClone(base), ...structuredClone(data) });
          } else {
            staged.set(ref.path, structuredClone(data));
          }
        },
        update: (ref: any, patch: Record<string, any>) => {
          const base = staged.has(ref.path) ? staged.get(ref.path) : store.get(ref.path);
          if (!base) throw new Error(`Document not found in tx: ${ref.path}`);
          staged.set(ref.path, { ...structuredClone(base), ...structuredClone(patch) });
        },
        delete: (ref: any) => {
          staged.set(ref.path, null);
        },
      };
      const result = await fn(tx);
      for (const [docPath, val] of staged.entries()) {
        if (val === null) store.delete(docPath);
        else store.set(docPath, val);
      }
      return result;
    },
  };

  return db;
}

function makeCommissionPlatformConfig(overrides?: Record<string, any>) {
  return {
    commissions: {
      commissionEnabled: true,
      platformCommissionPercent: 10,
      commissionCollectionMode: 'prepaid_wallet',
      vendorCommissionEnabled: false,
      vendorCommissionPercent: 0,
      serviceFeeEnabled: false,
      serviceFeeFCFA: 0,
      ...overrides,
    },
    remuneration: {
      mode: 'percentage_share',
      courierSharePercent: 100,
      minEarningFCFA: 0,
    },
  };
}

function makeBaseP0Service(db: P0FirestoreLike) {
  return createP0SecurityService(db, {
    getSecretSalt: () => 'test-secret-salt-minimum-32-bytes-ok!',
  });
}

test('resolveOrderPaymentBreakdown handles Option 1, Option 2, Option 3, and legacy online alias', () => {
  const opt1 = resolveOrderPaymentBreakdown({
    customerPaymentMode: 'cash_on_delivery',
    itemValueCOD: 15000,
    deliveryFee: 2000,
  });
  assert.equal(opt1.normalizedMode, 'cash_on_delivery');
  assert.equal(opt1.onlinePayableFCFA, 0);
  assert.equal(opt1.cashToCollectByCourierFCFA, 17000);
  assert.equal(opt1.productPaidExternally, false);
  assert.equal(opt1.requiresOnlinePayment, false);
  assert.equal(opt1.vendorPayoutEligible, false);

  const opt2 = resolveOrderPaymentBreakdown({
    customerPaymentMode: 'delivery_fee_online',
    itemValueCOD: 15000,
    deliveryFee: 2000,
  });
  assert.equal(opt2.normalizedMode, 'delivery_fee_online');
  assert.equal(opt2.onlinePayableFCFA, 2000);
  assert.equal(opt2.totalCustomerPayableFCFA, 2000);
  assert.equal(opt2.cashToCollectByCourierFCFA, 0);
  assert.equal(opt2.productPaidExternally, true);
  assert.equal(opt2.requiresOnlinePayment, true);
  assert.equal(opt2.vendorPayoutEligible, false);

  const opt3 = resolveOrderPaymentBreakdown({
    customerPaymentMode: 'full_online',
    itemValueCOD: 15000,
    deliveryFee: 2000,
  });
  assert.equal(opt3.normalizedMode, 'full_online');
  assert.equal(opt3.onlinePayableFCFA, 17000);
  assert.equal(opt3.cashToCollectByCourierFCFA, 0);
  assert.equal(opt3.productPaidExternally, false);
  assert.equal(opt3.requiresOnlinePayment, true);
  assert.equal(opt3.vendorPayoutEligible, true);

  const legacyOnline = resolveOrderPaymentBreakdown({
    customerPaymentMode: 'online',
    itemValueCOD: 12000,
    deliveryFee: 1500,
  });
  assert.equal(legacyOnline.normalizedMode, 'full_online');
  assert.equal(legacyOnline.onlinePayableFCFA, 13500);
  assert.equal(legacyOnline.vendorPayoutEligible, true);

  assert.equal(normalizeCustomerPaymentMode('online'), 'full_online');
  assert.equal(isOnlineCustomerPaymentMode('delivery_fee_online'), true);
  assert.equal(isOnlineCustomerPaymentMode('cash_on_delivery'), false);
  assert.equal(getCustomerPaymentModeLabel('delivery_fee_online').shortLabel, 'Livraison en ligne');
  assert.equal(
    formatSasPayChannelsLabel(['mtn_bj', 'moov_bj', 'celtiis_bj', 'card']),
    'MTN MoMo · Moov Money · Celtiis Cash · Carte bancaire'
  );
});

test('Option 1 (cash_on_delivery): rejects SasPay checkout and keeps prepaid commission debit / debt on POD', async () => {
  const db = createFakeFirestore({
    'system_config/platform_settings': makeCommissionPlatformConfig(),
    'users/vendor_1': {
      uid: 'vendor_1',
      role: 'vendeur',
      walletBalanceFCFA: 0,
    },
    'users/courier_1': {
      uid: 'courier_1',
      role: 'livreur',
      isKycVerified: true,
      status: 'en_course',
      walletBalanceFCFA: 0,
      commissionWalletBalanceFCFA: 0,
      totalDeliveries: 0,
      completedDeliveries: 0,
    },
    'deliveries/ORD_OPT1': {
      id: '#ORD_OPT1',
      merchantId: 'vendor_1',
      courierId: 'courier_1',
      status: 'en_cours',
      itemValueCOD: 10000,
      deliveryFee: 2000,
      totalCustomerPayable: 12000,
      customerPaymentMode: 'cash_on_delivery',
      paymentStatus: 'unpaid',
      remunerationSnapshot: {
        courierId: 'courier_1',
        grossDeliveryFeeFCFA: 2000,
        courierGrossEarningFCFA: 2000,
        netCourierEarningFCFA: 2000,
      },
    },
    'deliveries/ORD_OPT1/private/otp': { otpCode: '4321' },
  });

  const checkoutRes = await createSasPayOrderCheckout(db, {
    callerUid: 'vendor_1',
    isAdmin: false,
    orderIdInput: 'ORD_OPT1',
    env: SASPAY_ENV,
  });
  assert.equal(checkoutRes.ok, false);
  if (!checkoutRes.ok) {
    assert.equal(checkoutRes.code, 'PAYMENT_MODE_NOT_ONLINE');
    assert.equal(checkoutRes.status, 409);
  }

  const p0 = makeBaseP0Service(db);
  const podRes = await p0.completeDeliveryPod({
    cleanDocId: 'ORD_OPT1',
    callerUid: 'courier_1',
    callerEmail: 'courier@livralink.bj',
    isAdmin: false,
    otpCode: '4321',
    signatureDataUrl: '/api/pod/media?path=pod%2FORD_OPT1%2Fsig.png',
    signedByName: 'Client Un',
  });
  assert.equal(podRes.ok, true);
  if (podRes.ok) {
    // Option 1 (cash_on_delivery): NEVER credits a withdrawable electronic wallet!
    assert.equal(podRes.walletCreditApplied, false);
    assert.equal(podRes.walletCreditAmountFCFA, 0);
    assert.equal(podRes.cashEventRecorded, true);
    assert.equal(Boolean(podRes.vendorCreditApplied), false);
  }

  const courierAfter = db.store.get('users/courier_1')!;
  assert.equal(Number(courierAfter.walletBalanceFCFA || 0), 0);
  assert.equal(Number(courierAfter.courierWalletBalanceFCFA || 0), 0);
  // Commission wallet had 0 F -> debt of 200 F created and courier blocked (0 FCFA tolerance)
  assert.equal(courierAfter.commissionDebtFCFA, 200);
  assert.equal(courierAfter.commissionBlocked, true);
  assert.ok(db.store.get('courier_cash_events/cash_ORD_OPT1'));
  const vendorAfter = db.store.get('users/vendor_1')!;
  assert.equal(Number(vendorAfter.walletBalanceFCFA || 0), 0);
  assert.equal(Number(vendorAfter.vendorWalletBalanceFCFA || 0), 0);
});

test('Option 2 (delivery_fee_online): SasPay charges deliveryFee only, rejects wrong amount webhook, POD deducts commission with ZERO courier debt & ZERO vendor credit', async () => {
  const nowMs = Date.now();
  const db = createFakeFirestore({
    'system_config/platform_settings': makeCommissionPlatformConfig(),
    'users/vendor_2': {
      uid: 'vendor_2',
      role: 'vendeur',
      walletBalanceFCFA: 500,
      vendorWalletBalanceFCFA: 500,
    },
    'users/courier_2': {
      uid: 'courier_2',
      role: 'livreur',
      isKycVerified: true,
      status: 'en_course',
      walletBalanceFCFA: 1000,
      courierWalletBalanceFCFA: 1000,
      commissionWalletBalanceFCFA: 0,
      commissionDebtFCFA: 0,
      totalDeliveries: 0,
      completedDeliveries: 0,
    },
    'deliveries/ORD_OPT2': {
      id: '#ORD_OPT2',
      merchantId: 'vendor_2',
      courierId: 'courier_2',
      status: 'en_cours',
      itemValueCOD: 25000,
      deliveryFee: 2000,
      totalCustomerPayable: 2000,
      onlinePayableFCFA: 2000,
      cashToCollectByCourierFCFA: 0,
      productPaidExternally: true,
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'unpaid',
      remunerationSnapshot: {
        courierId: 'courier_2',
        grossDeliveryFeeFCFA: 2000,
        courierGrossEarningFCFA: 2000,
        netCourierEarningFCFA: 2000,
      },
    },
    'deliveries/ORD_OPT2/private/otp': { otpCode: '5678' },
  });

  let capturedBody: Record<string, any> | null = null;
  const checkoutRes = await createSasPayOrderCheckout(db, {
    callerUid: 'vendor_2',
    isAdmin: false,
    orderIdInput: 'ORD_OPT2',
    env: SASPAY_ENV,
    nowMs,
    httpPost: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 201,
        json: async () => ({
          data: {
            id: 'cs_opt2_001',
            transaction: 'pay_opt2_001',
            checkout_url: 'https://checkout.saspay.me/session/cs_opt2_001',
            status: 'PENDING',
          },
        }),
      };
    },
  });

  assert.equal(checkoutRes.ok, true);
  if (checkoutRes.ok) {
    assert.equal(checkoutRes.amountFCFA, 2000);
  }
  assert.ok(capturedBody);
  assert.equal((capturedBody as any).amount, '2000.00');
  assert.equal((capturedBody as any).metadata.customerPaymentMode, 'delivery_fee_online');
  assert.equal((capturedBody as any).metadata.productAmountFCFA, 0);
  assert.equal((capturedBody as any).metadata.deliveryFeeFCFA, 2000);
  assert.equal((capturedBody as any).metadata.enabledChannels, 'mtn_bj,moov_bj,celtiis_bj,card');

  // POD blocked before online payment is confirmed
  const p0 = makeBaseP0Service(db);
  const blockedPod = await p0.completeDeliveryPod({
    cleanDocId: 'ORD_OPT2',
    callerUid: 'courier_2',
    callerEmail: 'courier2@livralink.bj',
    isAdmin: false,
    otpCode: '5678',
    signatureDataUrl: '/api/pod/media?path=pod%2FORD_OPT2%2Fsig.png',
    signedByName: 'Client Deux',
  });
  assert.equal(blockedPod.ok, false);
  if (!blockedPod.ok) {
    assert.equal(blockedPod.status, 409);
  }

  // Webhook with tampered amount (1500 instead of 2000) is rejected
  const tsSec = Math.floor(nowMs / 1000);
  const badPayload = JSON.stringify({
    event: 'transaction.success',
    event_id: 'evt_opt2_bad',
    data: {
      id: 'pay_opt2_001',
      status: 'SUCCESS',
      amount: '1500.00',
      currency: 'XOF',
      metadata: { orderDocId: 'ORD_OPT2', operationType: 'order_payment', sessionId: 'cs_opt2_001' },
    },
  });
  const badWebhook = await handleMobileMoneyWebhook(db, {
    rawBody: badPayload,
    headers: {
      'x-webhook-event': 'transaction.success',
      'x-webhook-signature': signSasPayWebhook(badPayload, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, tsSec),
      'x-webhook-timestamp': String(tsSec),
    },
    env: SASPAY_ENV,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id: 'cs_opt2_001',
        status: 'SUCCESS',
        amount: '1500.00',
        currency: 'XOF',
      }),
    }),
  });
  assert.equal(badWebhook.ok, false);

  // Webhook with exact delivery fee (2000 F) succeeds
  const goodPayload = JSON.stringify({
    event: 'transaction.success',
    event_id: 'evt_opt2_good',
    data: {
      id: 'pay_opt2_001',
      status: 'SUCCESS',
      amount: '2000.00',
      currency: 'XOF',
      metadata: { orderDocId: 'ORD_OPT2', operationType: 'order_payment', sessionId: 'cs_opt2_001' },
    },
  });
  const goodWebhook = await handleMobileMoneyWebhook(db, {
    rawBody: goodPayload,
    headers: {
      'x-webhook-event': 'transaction.success',
      'x-webhook-signature': signSasPayWebhook(goodPayload, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, tsSec),
      'x-webhook-timestamp': String(tsSec),
    },
    env: SASPAY_ENV,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id: 'cs_opt2_001',
        status: 'SUCCESS',
        amount: '2000.00',
        currency: 'XOF',
      }),
    }),
  });
  assert.equal(goodWebhook.ok, true);

  // POD now succeeds: commission 10% (200 F) deducted from 2000 F -> net 1800 F to courier, ZERO debt, ZERO vendor credit
  const podRes = await p0.completeDeliveryPod({
    cleanDocId: 'ORD_OPT2',
    callerUid: 'courier_2',
    callerEmail: 'courier2@livralink.bj',
    isAdmin: false,
    otpCode: '5678',
    signatureDataUrl: '/api/pod/media?path=pod%2FORD_OPT2%2Fsig.png',
    signedByName: 'Client Deux',
  });
  assert.equal(podRes.ok, true);
  if (podRes.ok) {
    assert.equal(podRes.walletCreditAmountFCFA, 1800);
    assert.equal(Boolean(podRes.vendorCreditApplied), false);
    assert.equal(Number(podRes.vendorCreditAmountFCFA || 0), 0);
  }

  const orderAfter = db.store.get('deliveries/ORD_OPT2')!;
  assert.equal(orderAfter.commissionSettlementStatus, 'deducted_from_online_payment');
  const courierAfter = db.store.get('users/courier_2')!;
  assert.equal(courierAfter.courierWalletBalanceFCFA, 2800);
  assert.equal(courierAfter.walletBalanceFCFA, 1000); // legacy balance untouched
  assert.equal(courierAfter.commissionDebtFCFA, 0);
  const vendorAfter = db.store.get('users/vendor_2')!;
  assert.equal(vendorAfter.vendorWalletBalanceFCFA, 500); // untouched
});

test('Option 3 (full_online): charges product+delivery, blocks unpaid POD, credits vendor wallet atomically & idempotently, zero courier debt', async () => {
  const nowMs = Date.now();
  const db = createFakeFirestore({
    'system_config/platform_settings': makeCommissionPlatformConfig({
      vendorCommissionEnabled: true,
      vendorCommissionPercent: 2, // 2% of deliveryFee (2500) = 50 F -> vendor gets 19950 F
    }),
    'users/vendor_3': {
      uid: 'vendor_3',
      role: 'vendeur',
      walletBalanceFCFA: 1000,
      vendorWalletBalanceFCFA: 1000,
    },
    'users/courier_3': {
      uid: 'courier_3',
      role: 'livreur',
      isKycVerified: true,
      status: 'en_course',
      walletBalanceFCFA: 0,
      courierWalletBalanceFCFA: 0,
      commissionWalletBalanceFCFA: 0,
      commissionDebtFCFA: 0,
      totalDeliveries: 0,
      completedDeliveries: 0,
    },
    'deliveries/ORD_OPT3': {
      id: '#ORD_OPT3',
      merchantId: 'vendor_3',
      courierId: 'courier_3',
      status: 'en_cours',
      itemValueCOD: 20000,
      deliveryFee: 2500,
      totalCustomerPayable: 22500,
      onlinePayableFCFA: 22500,
      cashToCollectByCourierFCFA: 0,
      productPaidExternally: false,
      customerPaymentMode: 'full_online',
      paymentStatus: 'unpaid',
      remunerationSnapshot: {
        courierId: 'courier_3',
        grossDeliveryFeeFCFA: 2500,
        courierGrossEarningFCFA: 2500,
        netCourierEarningFCFA: 2500,
      },
      createdAt: nowMs - 5000,
    },
    'deliveries/ORD_OPT3/private/otp': { otpCode: '9988' },
  });

  const checkoutRes = await createSasPayOrderCheckout(db, {
    callerUid: 'vendor_3',
    isAdmin: false,
    orderIdInput: 'ORD_OPT3',
    env: SASPAY_ENV,
    nowMs,
    httpPost: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.amount, '22500.00');
      assert.equal(body.metadata.customerPaymentMode, 'full_online');
      assert.equal(body.metadata.productAmountFCFA, 20000);
      assert.equal(body.metadata.deliveryFeeFCFA, 2500);
      return {
        ok: true,
        status: 201,
        json: async () => ({
          data: {
            id: 'cs_opt3_001',
            transaction: 'pay_opt3_001',
            checkout_url: 'https://checkout.saspay.me/session/cs_opt3_001',
            status: 'PENDING',
          },
        }),
      };
    },
  });
  assert.equal(checkoutRes.ok, true);
  if (checkoutRes.ok) assert.equal(checkoutRes.amountFCFA, 22500);

  // Confirm payment via webhook
  const tsSec = Math.floor(nowMs / 1000);
  const payload = JSON.stringify({
    event: 'transaction.success',
    event_id: 'evt_opt3_good',
    data: {
      id: 'pay_opt3_001',
      status: 'SUCCESS',
      amount: '22500.00',
      currency: 'XOF',
      metadata: { orderDocId: 'ORD_OPT3', operationType: 'order_payment', sessionId: 'cs_opt3_001' },
    },
  });
  const whRes = await handleMobileMoneyWebhook(db, {
    rawBody: payload,
    headers: {
      'x-webhook-event': 'transaction.success',
      'x-webhook-signature': signSasPayWebhook(payload, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, tsSec),
      'x-webhook-timestamp': String(tsSec),
    },
    env: SASPAY_ENV,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id: 'cs_opt3_001',
        status: 'SUCCESS',
        amount: '22500.00',
        currency: 'XOF',
      }),
    }),
  });
  assert.equal(whRes.ok, true);

  // Check vendor escrow overview BEFORE POD
  const overviewBefore = await getVendorWalletOverview(db, { merchantUid: 'vendor_3' });
  assert.equal(overviewBefore.vendorWalletBalanceFCFA, 1000);
  assert.equal(overviewBefore.pendingOnlineProductFCFA, 20000);
  assert.equal(overviewBefore.totalVendorEarnedFCFA, 0);

  // Complete POD
  const p0 = makeBaseP0Service(db);
  const podRes = await p0.completeDeliveryPod({
    cleanDocId: 'ORD_OPT3',
    callerUid: 'courier_3',
    callerEmail: 'courier3@livralink.bj',
    isAdmin: false,
    otpCode: '9988',
    signatureDataUrl: '/api/pod/media?path=pod%2FORD_OPT3%2Fsig.png',
    signedByName: 'Client Trois',
  });
  assert.equal(podRes.ok, true);
  if (podRes.ok) {
    // Courier: 2500 - 10% (250) = 2250 F
    assert.equal(podRes.walletCreditAmountFCFA, 2250);
    // Vendor commission is LOCKED at 0% (validated spec): vendor receives FULL 20000 F even if DB had legacy vendorCommissionEnabled: true
    assert.equal(podRes.vendorCreditApplied, true);
    assert.equal(podRes.vendorCreditAmountFCFA, 20000);
    assert.equal(podRes.vendorWalletBalanceAfterFCFA, 21000);
  }

  // Verify idempotency: duplicate POD on an already-delivered order is refused and never double-credits vendor or courier
  const podDup = await p0.completeDeliveryPod({
    cleanDocId: 'ORD_OPT3',
    callerUid: 'admin',
    callerEmail: 'admin@livralink.bj',
    isAdmin: true,
    signedByName: 'Admin Check',
  });
  assert.equal(podDup.ok, false);
  assert.equal(db.store.get('users/vendor_3')!.vendorWalletBalanceFCFA, 21000);
  assert.equal(db.store.get('users/courier_3')!.courierWalletBalanceFCFA, 2250);
  assert.equal(db.store.get('users/courier_3')!.commissionDebtFCFA, 0);
  assert.equal(
    db.store.get('deliveries/ORD_OPT3')!.commissionSettlementStatus,
    'deducted_from_online_payment'
  );

  // Check vendor wallet overview AFTER POD
  const overviewAfter = await getVendorWalletOverview(db, { merchantUid: 'vendor_3' });
  assert.equal(overviewAfter.vendorWalletBalanceFCFA, 21000);
  assert.equal(overviewAfter.pendingOnlineProductFCFA, 0);
  assert.equal(overviewAfter.totalVendorEarnedFCFA, 20000);
});

test('Option 3 (full_online) when assignedCourierId === merchantId merges both credits cleanly in one balance write', async () => {
  const db = createFakeFirestore({
    'system_config/platform_settings': makeCommissionPlatformConfig(),
    'users/same_uid': {
      uid: 'same_uid',
      role: 'livreur',
      isKycVerified: true,
      status: 'en_course',
      walletBalanceFCFA: 500,
      commissionWalletBalanceFCFA: 0,
      commissionDebtFCFA: 0,
      totalDeliveries: 0,
      completedDeliveries: 0,
    },
    'deliveries/ORD_SAME': {
      id: '#ORD_SAME',
      merchantId: 'same_uid',
      courierId: 'same_uid',
      status: 'en_cours',
      itemValueCOD: 10000,
      deliveryFee: 2000,
      totalCustomerPayable: 12000,
      onlinePayableFCFA: 12000,
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      remunerationSnapshot: {
        courierId: 'same_uid',
        grossDeliveryFeeFCFA: 2000,
        courierGrossEarningFCFA: 2000,
        netCourierEarningFCFA: 2000,
      },
    },
    'deliveries/ORD_SAME/private/otp': { otpCode: '1122' },
  });

  const p0 = makeBaseP0Service(db);
  const podRes = await p0.completeDeliveryPod({
    cleanDocId: 'ORD_SAME',
    callerUid: 'same_uid',
    callerEmail: 'same@livralink.bj',
    isAdmin: false,
    otpCode: '1122',
    signatureDataUrl: '/api/pod/media?path=pod%2FORD_SAME%2Fsig.png',
    signedByName: 'Client Same',
  });
  assert.equal(podRes.ok, true);
  // Strict compartment isolation even when courierUid === merchantUid!
  assert.equal(db.store.get('users/same_uid')!.walletBalanceFCFA, 500); // legacy untouched
  assert.equal(db.store.get('users/same_uid')!.vendorWalletBalanceFCFA, 10000); // vendor product ONLY
  assert.equal(db.store.get('users/same_uid')!.courierWalletBalanceFCFA, 1800); // courier delivery (2000 - 10%) ONLY
  if (podRes.ok) {
    assert.equal(podRes.vendorCreditApplied, true);
    assert.equal(podRes.vendorCreditAmountFCFA, 10000);
    assert.equal(podRes.walletCreditAmountFCFA, 1800);
    assert.equal(podRes.vendorWalletBalanceAfterFCFA, 10000);
    assert.equal(podRes.courierWalletBalanceAfterFCFA, 1800);
  }
});
