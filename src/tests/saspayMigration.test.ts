import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  COMMISSION_COLLECTIONS,
  getPaymentRefDocId,
  getTopupDocId,
  initiateCommissionTopup,
  verifyAndCreditCommissionTopup,
} from '../server/commissionWalletService';
import {
  createSasPayCheckoutSessionOnServer,
  evaluateSasPayConfig,
  fetchSasPayMerchantRates,
  resolvePayoutProviderAdapter,
  verifyOfficialMobileMoneyWebhook,
  verifySasPayPaymentS2S,
} from '../server/mobileMoneyProvider';
import { getSasPayEnabledNetworks } from '../server/mobileMoneyAdapters';
import {
  createSasPayOrderCheckout,
  handleMobileMoneyWebhook,
  PAYMENT_SESSIONS_COLLECTION,
  verifySasPayOrderPayment,
} from '../server/paymentService';
import { invalidatePlatformConfigCache } from '../server/platformConfigService';
import { DEFAULT_COMMISSIONS_CONFIG } from '../utils/pricingCalculator';
import type { P0DocumentRef, P0DocumentSnapshot, P0FirestoreLike } from '../server/p0Security';

process.env.NODE_ENV = 'test';

const SASPAY_SANDBOX_API_KEY = 'sp_sandbox_test_key_0123456789abcdef';
const SASPAY_SANDBOX_WEBHOOK_SECRET = 'whsec_saspay_sandbox_secret_0123456789abcdef';
const SASPAY_LIVE_API_KEY = 'sp_live_fake_test_key_fedcba9876543210';
const SASPAY_LIVE_WEBHOOK_SECRET = 'whsec_saspay_live_fake_secret_fedcba9876543210';

const SASPAY_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  PAYOUT_PROVIDER_MODE: 'saspay',
  SASPAY_ENVIRONMENT: 'sandbox',
  SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
  SASPAY_SANDBOX_API_KEY,
  SASPAY_SANDBOX_WEBHOOK_SECRET,
};

function signSasPayWebhook(rawBody: string, secret: string, tsSec: number): string {
  return crypto.createHmac('sha256', secret).update(`${tsSec}.${rawBody}`, 'utf8').digest('hex');
}

class InMemoryFirestore implements P0FirestoreLike {
  public docs = new Map<string, Record<string, any>>();
  private txChain: Promise<any> = Promise.resolve();

  private makeSnap(docPath: string, data: Record<string, any> | undefined): P0DocumentSnapshot {
    const id = docPath.split('/').pop() || '';
    const cloned = data ? structuredClone(data) : undefined;
    return {
      exists: Boolean(cloned),
      id,
      data: () => (cloned ? structuredClone(cloned) : undefined),
    };
  }

  private mergeObjects(base: Record<string, any>, patch: Record<string, any>): Record<string, any> {
    const out = structuredClone(base);
    for (const [k, v] of Object.entries(structuredClone(patch))) {
      if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
        out[k] = this.mergeObjects(out[k], v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  public doc(docPath: string): P0DocumentRef {
    const self = this;
    const id = docPath.split('/').pop() || '';
    return {
      id,
      path: docPath,
      collection(subName: string) {
        return self.collection(`${docPath}/${subName}`);
      },
      async get() {
        return self.makeSnap(docPath, self.docs.get(docPath));
      },
      async set(data: Record<string, any>, options?: { merge?: boolean }) {
        const prev = self.docs.get(docPath);
        self.docs.set(docPath, options?.merge && prev ? self.mergeObjects(prev, data) : structuredClone(data));
      },
      async update(data: Record<string, any>) {
        const prev = self.docs.get(docPath);
        if (!prev) throw new Error(`Missing doc: ${docPath}`);
        self.docs.set(docPath, { ...structuredClone(prev), ...structuredClone(data) });
      },
      async delete() {
        self.docs.delete(docPath);
      },
    };
  }

  public collection(basePath: string): any {
    const self = this;
    const buildQuery = (filters: Array<{ field: string; op: string; value: any }> = [], maxLimit?: number): any => ({
      doc(id?: string) {
        const docId = id || `auto_${crypto.randomBytes(6).toString('hex')}`;
        return self.doc(`${basePath}/${docId}`);
      },
      where(field: string, op: string, value: any) {
        return buildQuery([...filters, { field, op, value }], maxLimit);
      },
      orderBy() {
        return buildQuery(filters, maxLimit);
      },
      limit(n: number) {
        return buildQuery(filters, n);
      },
      async get() {
        const prefix = `${basePath}/`;
        let matched: Array<{ path: string; data: Record<string, any> }> = [];
        for (const [docPath, data] of self.docs.entries()) {
          if (!docPath.startsWith(prefix)) continue;
          const rest = docPath.slice(prefix.length);
          if (rest.includes('/')) continue;
          const ok = filters.every(({ field, op, value }) => {
            const v = data[field];
            if (op === '==') return v === value;
            if (op === '!=') return v !== value;
            if (op === 'in' && Array.isArray(value)) return value.includes(v);
            return false;
          });
          if (ok) matched.push({ path: docPath, data });
        }
        if (maxLimit && maxLimit > 0) matched = matched.slice(0, maxLimit);
        const docs = matched.map((m) => self.makeSnap(m.path, m.data));
        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
          forEach: (cb: (snap: P0DocumentSnapshot) => void) => docs.forEach(cb),
        };
      },
    });
    return buildQuery();
  }

  public batch(): any {
    const ops: Array<() => Promise<void>> = [];
    return {
      set: (ref: P0DocumentRef, data: Record<string, any>, options?: { merge?: boolean }) => {
        ops.push(() => ref.set(data, options));
      },
      update: (ref: P0DocumentRef, data: Record<string, any>) => {
        ops.push(() => ref.update(data));
      },
      delete: (ref: P0DocumentRef) => {
        ops.push(() => ref.delete());
      },
      commit: async () => {
        for (const op of ops) await op();
      },
    };
  }

  public async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const staging = new Map<string, Record<string, any> | null>();
      const txObj = {
        get: async (ref: any) => {
          if (ref && typeof ref.get === 'function' && typeof ref.path !== 'string') {
            return ref.get();
          }
          const current = staging.has(ref.path) ? staging.get(ref.path) ?? undefined : this.docs.get(ref.path);
          return this.makeSnap(ref.path, current);
        },
        set: (ref: P0DocumentRef, data: Record<string, any>, options?: { merge?: boolean }) => {
          const prev = staging.has(ref.path) ? staging.get(ref.path) ?? undefined : this.docs.get(ref.path);
          staging.set(ref.path, options?.merge && prev ? this.mergeObjects(prev, data) : structuredClone(data));
        },
        update: (ref: P0DocumentRef, data: Record<string, any>) => {
          const prev = staging.has(ref.path) ? staging.get(ref.path) ?? undefined : this.docs.get(ref.path);
          if (!prev) throw new Error(`Missing doc in tx: ${ref.path}`);
          staging.set(ref.path, { ...structuredClone(prev), ...structuredClone(data) });
        },
        delete: (ref: P0DocumentRef) => {
          staging.set(ref.path, null);
        },
      };
      const result = await fn(txObj);
      for (const [k, v] of staging.entries()) {
        if (v === null) this.docs.delete(k);
        else this.docs.set(k, v);
      }
      return result;
    };
    const next = this.txChain.then(run, run);
    this.txChain = next.catch(() => {});
    return next;
  }
}

async function seedConfigAndCourier(db: InMemoryFirestore) {
  await db.doc('system_config/platform_settings').set({
    commissions: {
      commissionEnabled: false,
      platformCommissionPercent: 5,
      vendorCommissionEnabled: false,
      vendorCommissionPercent: 0,
      serviceFeeEnabled: false,
      serviceFeePercent: 0,
      commissionCollectionMode: 'prepaid_wallet',
      commissionTopupMinFCFA: 500,
      commissionTopupMaxFCFA: 500000,
    },
  });
  invalidatePlatformConfigCache();
  await db.doc('users/courier_sp').set({
    uid: 'courier_sp',
    email: 'sp@livralink.test',
    fullName: 'Afiavi Dossou',
    phone: '+22997001122',
    role: 'livreur',
    commissionWalletBalanceFCFA: 0,
    commissionDebtFCFA: 0,
    commissionBlocked: false,
    commissionTotalTopupsFCFA: 0,
    commissionTotalPaidFCFA: 0,
    commissionTotalDueFCFA: 0,
  });
}

test('SasPay 1-3: checkout creation, unconfigured fail-closed, invalid API key (401/403)', async () => {
  assert.equal(evaluateSasPayConfig({}).ready, false);
  assert.deepEqual(getSasPayEnabledNetworks({}), ['mtn_bj']);
  assert.deepEqual(getSasPayEnabledNetworks({ SASPAY_ENABLED_NETWORKS: 'mtn_bj, moov_bj' }), ['mtn_bj', 'moov_bj']);

  // Environment / base URL mismatch guard (fail-closed)
  const liveWithSandboxUrl = evaluateSasPayConfig({
    ...SASPAY_ENV,
    SASPAY_ENVIRONMENT: 'live',
    SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
  });
  assert.equal(liveWithSandboxUrl.ready, false);
  assert.match(liveWithSandboxUrl.invalidReason || '', /Incohérence SasPay/);

  const sandboxWithLiveUrl = evaluateSasPayConfig({
    ...SASPAY_ENV,
    SASPAY_ENVIRONMENT: 'sandbox',
    SASPAY_API_BASE_URL: 'https://api.saspay.me/api/v1',
  });
  assert.equal(sandboxWithLiveUrl.ready, false);
  assert.match(sandboxWithLiveUrl.invalidReason || '', /Incohérence SasPay/);

  assert.equal(evaluateSasPayConfig(SASPAY_ENV).ready, true);
  assert.equal(
    evaluateSasPayConfig({
      NODE_ENV: 'test',
      PAYOUT_PROVIDER_MODE: 'saspay',
      SASPAY_ENVIRONMENT: 'live',
      SASPAY_API_BASE_URL: 'https://api.saspay.me/api/v1',
      SASPAY_LIVE_API_KEY,
      SASPAY_LIVE_WEBHOOK_SECRET,
    }).ready,
    true
  );

  const unconf = await createSasPayCheckoutSessionOnServer({
    amountFCFA: 2500,
    description: 'Test',
    metadata: { orderDocId: 'ORD-1' },
    env: {},
  });
  assert.equal(unconf.ok, false);
  assert.equal(unconf.status, 503);
  assert.equal(unconf.code, 'SASPAY_NOT_CONFIGURED');

  const authFail = await createSasPayCheckoutSessionOnServer({
    amountFCFA: 2500,
    description: 'Test 401',
    metadata: { orderDocId: 'ORD-1' },
    env: SASPAY_ENV,
    httpPost: async () => new Response(JSON.stringify({ detail: 'Invalid token' }), { status: 401 }),
  });
  assert.equal(authFail.ok, false);
  assert.equal(authFail.status, 502);
  assert.equal(authFail.code, 'SASPAY_AUTH_FAILED');
  assert.equal(authFail.error?.includes(SASPAY_SANDBOX_API_KEY), false);

  const created = await createSasPayCheckoutSessionOnServer({
    amountFCFA: 2500,
    description: 'Commande ORD-1',
    customerEmail: 'client@test.bj',
    returnUrl: 'https://livralink.oxy-dev.cc/return',
    metadata: { orderDocId: 'ORD-1' },
    env: SASPAY_ENV,
    httpPost: async (url, init) => {
      assert.equal(url, 'https://sandbox-api.saspay.me/api/v1/checkout-sessions/');
      assert.equal(init.headers.Authorization, `Bearer ${SASPAY_SANDBOX_API_KEY}`);
      const payload = JSON.parse(init.body);
      assert.equal(payload.amount, '2500.00');
      assert.equal(payload.currency, 'XOF');
      assert.equal(payload.country, 'BJ');
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            id: 'cs_001',
            transaction: 'pay_001',
            status: 'PENDING',
            checkout_url: 'https://pay.saspay.me/s/cs_001',
          },
        }),
        { status: 201 }
      );
    },
  });
  assert.equal(created.ok, true);
  assert.equal(created.sessionId, 'cs_001');
  assert.equal(created.providerTransactionId, 'pay_001');
  assert.equal(created.checkoutUrl, 'https://pay.saspay.me/s/cs_001');
});

test('SasPay 4-8 & 19: PENDING, SUCCESS, FAILED, CANCELLED, and S2S error never credit wallet', async () => {
  const db = new InMemoryFirestore();
  await seedConfigAndCourier(db);

  const makeTopup = async (key: string, txId: string) => {
    const id = getTopupDocId('courier_sp', key);
    await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/${id}`).set({
      id,
      uid: 'courier_sp',
      provider: 'saspay',
      internalReference: `REF-${key}`,
      providerTransactionId: txId,
      amountFCFA: 1500,
      currency: 'XOF',
      status: 'pending',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    return id;
  };

  // PENDING
  const pendingId = await makeTopup('pending_1', 'pay_pending');
  const pendingRes = await verifyAndCreditCommissionTopup(db, {
    topupId: pendingId,
    callerUid: 'courier_sp',
    env: SASPAY_ENV,
    httpGet: async () =>
      new Response(JSON.stringify({ success: true, data: { id: 'pay_pending', status: 'PENDING', amount: '1500.00', currency: 'XOF' } }), { status: 200 }),
  });
  assert.equal(pendingRes.ok, true);
  assert.equal(pendingRes.topupStatus, 'verifying');
  assert.equal((await db.doc('users/courier_sp').get()).data()!.commissionWalletBalanceFCFA, 0);

  // S2S failure (HTTP 500)
  const errId = await makeTopup('err_1', 'pay_err');
  const errRes = await verifyAndCreditCommissionTopup(db, {
    topupId: errId,
    callerUid: 'courier_sp',
    env: SASPAY_ENV,
    httpGet: async () => new Response('Server error', { status: 500 }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.code, 'S2S_VERIFICATION_FAILED');
  assert.equal((await db.doc('users/courier_sp').get()).data()!.commissionWalletBalanceFCFA, 0);

  // FAILED
  const failId = await makeTopup('fail_1', 'pay_fail');
  const failRes = await verifyAndCreditCommissionTopup(db, {
    topupId: failId,
    callerUid: 'courier_sp',
    env: SASPAY_ENV,
    httpGet: async () =>
      new Response(JSON.stringify({ success: true, data: { id: 'pay_fail', status: 'FAILED', amount: '1500.00', currency: 'XOF' } }), { status: 200 }),
  });
  assert.equal(failRes.ok, true);
  assert.equal(failRes.topupStatus, 'failed');
  assert.equal((await db.doc('users/courier_sp').get()).data()!.commissionWalletBalanceFCFA, 0);

  // CANCELLED
  const cancelId = await makeTopup('cancel_1', 'pay_cancel');
  const cancelRes = await verifyAndCreditCommissionTopup(db, {
    topupId: cancelId,
    callerUid: 'courier_sp',
    env: SASPAY_ENV,
    httpGet: async () =>
      new Response(JSON.stringify({ success: true, data: { id: 'pay_cancel', status: 'CANCELLED', amount: '1500.00', currency: 'XOF' } }), { status: 200 }),
  });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.topupStatus, 'cancelled');
  assert.equal((await db.doc('users/courier_sp').get()).data()!.commissionWalletBalanceFCFA, 0);

  // SUCCESS
  const okId = await makeTopup('ok_1', 'pay_ok');
  const okRes = await verifyAndCreditCommissionTopup(db, {
    topupId: okId,
    callerUid: 'courier_sp',
    env: SASPAY_ENV,
    httpGet: async (url) => {
      assert.equal(url, 'https://sandbox-api.saspay.me/api/v1/payments/pay_ok/verify/');
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            id: 'pay_ok',
            status: 'SUCCESS',
            amount: '1500.00',
            currency: 'XOF',
            metadata: { internalReference: 'REF-ok_1', courierUid: 'courier_sp', topupId: okId },
          },
        }),
        { status: 200 }
      );
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.topupStatus, 'approved');
  assert.equal((await db.doc('users/courier_sp').get()).data()!.commissionWalletBalanceFCFA, 1500);
});

test('SasPay 9-12 & 21: webhook signature, expired timestamp, transaction.created no-credit, and dedup', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const db = new InMemoryFirestore();
  await seedConfigAndCourier(db);

  const topupId = getTopupDocId('courier_sp', 'wh_topup_1');
  await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/${topupId}`).set({
    id: topupId,
    uid: 'courier_sp',
    provider: 'saspay',
    internalReference: 'REF-WH-1',
    providerTransactionId: 'pay_wh_1',
    amountFCFA: 2000,
    currency: 'XOF',
    status: 'pending',
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  const createdRaw = JSON.stringify({
    event: 'transaction.created',
    data: { id: 'pay_wh_1', status: 'PENDING', amount: '2000.00', currency: 'XOF', metadata: { operationType: 'commission_topup', topupId, courierUid: 'courier_sp' } },
  });
  const createdRes = await handleMobileMoneyWebhook(db, {
    rawBody: createdRaw,
    headers: {
      'x-webhook-event': 'transaction.created',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(createdRaw, SASPAY_SANDBOX_WEBHOOK_SECRET, nowSec),
    },
    env: SASPAY_ENV,
    nowMs,
  });
  assert.equal(createdRes.ok, true);
  assert.equal(createdRes.status, 200);
  assert.equal(createdRes.code, 'EVENT_ACKNOWLEDGED_NO_CREDIT');
  assert.equal((await db.doc('users/courier_sp').get()).data()!.commissionWalletBalanceFCFA, 0);

  // Invalid signature
  const successPayload = JSON.stringify({
    event: 'transaction.success',
    data: {
      id: 'pay_wh_1',
      status: 'SUCCESS',
      amount: '2000.00',
      currency: 'XOF',
      metadata: { operationType: 'commission_topup', topupId, internalReference: 'REF-WH-1', courierUid: 'courier_sp' },
    },
  });
  const badSigRes = await handleMobileMoneyWebhook(db, {
    rawBody: successPayload,
    headers: {
      'x-webhook-event': 'transaction.success',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': '0'.repeat(64),
    },
    env: SASPAY_ENV,
    nowMs,
  });
  assert.equal(badSigRes.ok, false);
  assert.equal(badSigRes.status, 401);

  // Expired timestamp (> 5 min)
  const expiredTs = nowSec - 301;
  const expiredCheck = verifyOfficialMobileMoneyWebhook({
    configuredMode: 'saspay',
    rawBody: successPayload,
    headers: {
      'x-webhook-event': 'transaction.success',
      'x-webhook-timestamp': String(expiredTs),
      'x-webhook-signature': signSasPayWebhook(successPayload, SASPAY_SANDBOX_WEBHOOK_SECRET, expiredTs),
    },
    secret: SASPAY_SANDBOX_WEBHOOK_SECRET,
    nowSeconds: nowSec,
  });
  assert.equal(expiredCheck.valid, false);

  // Valid signature -> S2S verify -> credit
  const goodGet = async () =>
    new Response(
      JSON.stringify({
        success: true,
        data: {
          id: 'pay_wh_1',
          status: 'SUCCESS',
          amount: '2000.00',
          currency: 'XOF',
          metadata: { operationType: 'commission_topup', topupId, internalReference: 'REF-WH-1', courierUid: 'courier_sp' },
        },
      }),
      { status: 200 }
    );
  const okHeaders = {
    'x-webhook-event': 'transaction.success',
    'x-webhook-timestamp': String(nowSec),
    'x-webhook-signature': signSasPayWebhook(successPayload, SASPAY_SANDBOX_WEBHOOK_SECRET, nowSec),
  };
  const wh1 = await handleMobileMoneyWebhook(db, { rawBody: successPayload, headers: okHeaders, env: SASPAY_ENV, nowMs, httpGet: goodGet });
  assert.equal(wh1.ok, true);
  assert.equal(wh1.duplicate, false);
  assert.equal((await db.doc('users/courier_sp').get()).data()!.commissionWalletBalanceFCFA, 2000);

  // Repeated webhook -> deduplicated, no double credit
  const wh2 = await handleMobileMoneyWebhook(db, { rawBody: successPayload, headers: okHeaders, env: SASPAY_ENV, nowMs, httpGet: goodGet });
  assert.equal(wh2.ok, true);
  assert.equal(wh2.duplicate, true);
  assert.equal((await db.doc('users/courier_sp').get()).data()!.commissionWalletBalanceFCFA, 2000);
});

test('SasPay 13-16 & 20: wrong amount, wrong currency, double credit / tx reuse, FIFO debt settlement, concurrency', async () => {
  const db = new InMemoryFirestore();
  await seedConfigAndCourier(db);
  await db.doc('users/courier_sp').update({ commissionDebtFCFA: 400, commissionBlocked: true });
  await db.doc(`${COMMISSION_COLLECTIONS.DEBTS}/debt_1`).set({
    id: 'debt_1',
    courierId: 'courier_sp',
    orderId: 'ORD-D1',
    commissionAmountFCFA: 400,
    remainingAmountFCFA: 400,
    paidAmountFCFA: 0,
    status: 'open',
    createdAt: 100,
  });

  const init = await initiateCommissionTopup(db, {
    courierUid: 'courier_sp',
    amountFCFA: 1000,
    idempotencyKey: 'idem_sp_fifo_1',
    env: SASPAY_ENV,
    httpPost: async () =>
      new Response(JSON.stringify({ success: true, data: { id: 'cs_fifo', transaction: 'pay_fifo', checkout_url: 'https://pay.saspay.me/fifo' } }), { status: 201 }),
  });
  assert.equal(init.ok, true);
  const topupId = init.topup!.id;

  // Wrong currency
  const badCurr = await verifyAndCreditCommissionTopup(db, {
    topupId,
    callerUid: 'courier_sp',
    env: SASPAY_ENV,
    httpGet: async () =>
      new Response(JSON.stringify({ success: true, data: { id: 'pay_fifo', status: 'SUCCESS', amount: '1000.00', currency: 'EUR' } }), { status: 200 }),
  });
  assert.equal(badCurr.ok, false);
  assert.equal(badCurr.code, 'CURRENCY_MISMATCH');

  // Wrong amount
  const badAmt = await verifyAndCreditCommissionTopup(db, {
    topupId,
    callerUid: 'courier_sp',
    env: SASPAY_ENV,
    httpGet: async () =>
      new Response(JSON.stringify({ success: true, data: { id: 'pay_fifo', status: 'SUCCESS', amount: '900.00', currency: 'XOF' } }), { status: 200 }),
  });
  assert.equal(badAmt.ok, false);
  assert.equal(badAmt.code, 'AMOUNT_MISMATCH');

  // Concurrent valid verifications -> exactly one credit + FIFO settlement
  const goodGet = async () =>
    new Response(
      JSON.stringify({
        success: true,
        data: {
          id: 'pay_fifo',
          status: 'SUCCESS',
          amount: '1000.00',
          currency: 'XOF',
          metadata: { operationType: 'commission_topup', topupId, courierUid: 'courier_sp', internalReference: init.topup!.internalReference },
        },
      }),
      { status: 200 }
    );
  const results = await Promise.all([
    verifyAndCreditCommissionTopup(db, { topupId, callerUid: 'courier_sp', env: SASPAY_ENV, httpGet: goodGet }),
    verifyAndCreditCommissionTopup(db, { topupId, callerUid: 'courier_sp', env: SASPAY_ENV, httpGet: goodGet }),
    verifyAndCreditCommissionTopup(db, { topupId, callerUid: 'courier_sp', env: SASPAY_ENV, httpGet: goodGet }),
  ]);
  assert.equal(results.filter((r) => r.ok && !r.duplicate).length, 1);
  assert.equal(results.filter((r) => r.ok && r.duplicate).length, 2);

  const courier = (await db.doc('users/courier_sp').get()).data()!;
  assert.equal(courier.commissionWalletBalanceFCFA, 600);
  assert.equal(courier.commissionDebtFCFA, 0);
  assert.equal(courier.commissionBlocked, false);
  assert.equal((await db.doc(`${COMMISSION_COLLECTIONS.PAYMENT_REFS}/${getPaymentRefDocId('saspay', 'pay_fifo')}`).get()).exists, true);

  // Tx reuse blocked
  const reuseId = getTopupDocId('courier_sp', 'idem_sp_reuse');
  await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/${reuseId}`).set({
    id: reuseId,
    uid: 'courier_sp',
    provider: 'saspay',
    internalReference: 'REF-REUSE-SP',
    providerTransactionId: 'pay_fifo',
    amountFCFA: 1000,
    currency: 'XOF',
    status: 'pending',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  const reuse = await verifyAndCreditCommissionTopup(db, {
    topupId: reuseId,
    callerUid: 'courier_sp',
    env: SASPAY_ENV,
    httpGet: async () =>
      new Response(JSON.stringify({ success: true, data: { id: 'pay_fifo', status: 'SUCCESS', amount: '1000.00', currency: 'XOF', metadata: { internalReference: 'REF-REUSE-SP', courierUid: 'courier_sp' } } }), { status: 200 }),
  });
  assert.equal(reuse.ok, false);
  assert.equal(reuse.status, 409);
  assert.equal(reuse.code, 'TRANSACTION_ALREADY_USED');
});

test('SasPay 17-18 & 22-24: cash_on_delivery unaffected, defaults preserved, checkout lock, my-rates, PAYOUT fail-closed', async () => {
  // Commission defaults preserved
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.commissionEnabled, false);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.platformCommissionPercent, 5);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionEnabled, false);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionPercent, 0);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeeEnabled, false);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeePercent, 0);

  // PAYOUT strictly isolated / fail-closed
  const payoutAdapter = resolvePayoutProviderAdapter({
    ...SASPAY_ENV,
    NODE_ENV: 'production',
    MOBILE_MONEY_API_BASE_URL: 'https://api.saspay.me/api/v1',
    MOBILE_MONEY_API_KEY: SASPAY_SANDBOX_API_KEY,
    MOBILE_MONEY_WEBHOOK_SECRET: SASPAY_SANDBOX_WEBHOOK_SECRET,
  });
  const payoutRes = await payoutAdapter({
    uid: 'courier_sp',
    amount: 5000,
    operator: 'mtn',
    payoutPhone: '+22997001122',
    idempotencyKey: 'payout_lock_1',
  });
  assert.equal(payoutRes.outcome, 'failed');
  assert.equal(payoutRes.error?.includes('PAYOUT_REQUIRES_IP_WHITELIST'), true);

  // my-rates dynamic fetch
  const ratesRes = await fetchSasPayMerchantRates({
    env: SASPAY_ENV,
    httpGet: async (url) => {
      assert.equal(url, 'https://sandbox-api.saspay.me/api/v1/pricing/my-rates/');
      return new Response(
        JSON.stringify({
          success: true,
          data: [{ network: 'mtn_bj', country: 'BJ', fee_charge_mode: 'ADD_ON', payin_fee_percent: 2.0, payout_fee_percent: 1.5 }],
        }),
        { status: 200 }
      );
    },
  });
  assert.equal(ratesRes.ok, true);
  assert.equal(ratesRes.rates?.[0]?.fee_charge_mode, 'ADD_ON');
  assert.equal(ratesRes.rates?.[0]?.network, 'mtn_bj');

  // cash_on_delivery order rejected for online checkout
  const db = new InMemoryFirestore();
  await db.doc('deliveries/ORD-COD').set({
    id: 'ORD-COD',
    merchantId: 'vendor_1',
    customerPaymentMode: 'cash_on_delivery',
    totalCustomerPayable: 5000,
    paymentStatus: 'pending',
  });
  const codCheckout = await createSasPayOrderCheckout(db, {
    callerUid: 'vendor_1',
    isAdmin: false,
    orderIdInput: 'ORD-COD',
    env: SASPAY_ENV,
  });
  assert.equal(codCheckout.ok, false);
  assert.equal(codCheckout.code, 'PAYMENT_MODE_NOT_ONLINE');

  // Online order checkout uses Firestore lock against duplicate sessions
  await db.doc('deliveries/ORD-ONL').set({
    id: 'ORD-ONL',
    merchantId: 'vendor_1',
    clientId: 'client_1',
    customerPaymentMode: 'online',
    totalCustomerPayable: 6500,
    paymentStatus: 'pending',
  });
  let postCount = 0;
  const mockPost = async () => {
    postCount += 1;
    return new Response(
      JSON.stringify({
        success: true,
        data: { id: 'cs_ord_1', transaction: 'pay_ord_1', checkout_url: 'https://pay.saspay.me/ord1' },
      }),
      { status: 201 }
    );
  };
  const ch1 = await createSasPayOrderCheckout(db, {
    callerUid: 'client_1',
    isAdmin: false,
    orderIdInput: 'ORD-ONL',
    env: SASPAY_ENV,
    httpPost: mockPost,
  });
  const ch2 = await createSasPayOrderCheckout(db, {
    callerUid: 'client_1',
    isAdmin: false,
    orderIdInput: 'ORD-ONL',
    env: SASPAY_ENV,
    httpPost: mockPost,
  });
  assert.equal(ch1.ok, true);
  assert.equal(ch2.ok, true);
  assert.equal(ch2.duplicate, true);
  assert.equal(postCount, 1);
  assert.equal((await db.doc(`${PAYMENT_SESSIONS_COLLECTION}/ps_cs_ord_1`).get()).exists, true);

  // S2S verify marks online order paid
  const ver = await verifySasPayOrderPayment(db, {
    callerUid: 'client_1',
    isAdmin: false,
    sessionId: 'cs_ord_1',
    env: SASPAY_ENV,
    httpGet: async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: { id: 'pay_ord_1', status: 'SUCCESS', amount: '6500.00', currency: 'XOF', metadata: { orderDocId: 'ORD-ONL' } },
        }),
        { status: 200 }
      ),
  });
  assert.equal(ver.ok, true);
  assert.equal(ver.paymentStatus, 'paid');
  assert.equal((await db.doc('deliveries/ORD-ONL').get()).data()!.paymentStatus, 'paid');
  assert.equal((await db.doc('deliveries/ORD-ONL').get()).data()!.paymentProvider, 'saspay');

  // Verify S2S helper rejects simulated IDs
  const simCheck = await verifySasPayPaymentS2S({ paymentId: 'SIM_LLP_12345', env: SASPAY_ENV });
  assert.equal(simCheck.verified, false);
});

test('SasPay strict Sandbox/Live separation: all 12 mandatory scenarios + anti-bypass guards', async () => {
  const sandboxEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PAYOUT_PROVIDER_MODE: 'saspay',
    SASPAY_ENVIRONMENT: 'sandbox',
    SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
    SASPAY_SANDBOX_API_KEY,
    SASPAY_SANDBOX_WEBHOOK_SECRET,
  };
  const liveEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PAYOUT_PROVIDER_MODE: 'saspay',
    SASPAY_ENVIRONMENT: 'live',
    SASPAY_API_BASE_URL: 'https://api.saspay.me/api/v1',
    SASPAY_LIVE_API_KEY,
    SASPAY_LIVE_WEBHOOK_SECRET,
  };

  // 1. Sandbox avec ses propres clés -> accepté
  const cfgSandboxOk = evaluateSasPayConfig(sandboxEnv);
  assert.equal(cfgSandboxOk.ready, true);
  assert.equal(cfgSandboxOk.environment, 'sandbox');
  assert.equal(cfgSandboxOk.credentialSource, 'sandbox_dedicated');
  assert.equal(cfgSandboxOk.apiKey, SASPAY_SANDBOX_API_KEY);
  assert.equal(cfgSandboxOk.webhookSecret, SASPAY_SANDBOX_WEBHOOK_SECRET);

  // 2. Live avec ses propres clés -> accepté (aucun appel réseau)
  const cfgLiveOk = evaluateSasPayConfig(liveEnv);
  assert.equal(cfgLiveOk.ready, true);
  assert.equal(cfgLiveOk.environment, 'live');
  assert.equal(cfgLiveOk.credentialSource, 'live_dedicated');
  assert.equal(cfgLiveOk.apiKey, SASPAY_LIVE_API_KEY);
  assert.equal(cfgLiveOk.webhookSecret, SASPAY_LIVE_WEBHOOK_SECRET);

  // 3. Sandbox sans clé Sandbox -> refusé
  const cfgSandboxNoKey = evaluateSasPayConfig({
    SASPAY_ENVIRONMENT: 'sandbox',
    SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
    SASPAY_SANDBOX_WEBHOOK_SECRET,
  });
  assert.equal(cfgSandboxNoKey.ready, false);
  assert.equal(cfgSandboxNoKey.apiKey, '');
  assert.equal(cfgSandboxNoKey.webhookSecret, '');

  // 4. Live sans clé Live -> refusé
  const cfgLiveNoKey = evaluateSasPayConfig({
    SASPAY_ENVIRONMENT: 'live',
    SASPAY_API_BASE_URL: 'https://api.saspay.me/api/v1',
    SASPAY_LIVE_WEBHOOK_SECRET,
  });
  assert.equal(cfgLiveNoKey.ready, false);
  assert.equal(cfgLiveNoKey.apiKey, '');
  assert.equal(cfgLiveNoKey.webhookSecret, '');

  // 5. Live avec uniquement des clés Sandbox (ou génériques) -> refusé
  const cfgLiveOnlySandbox = evaluateSasPayConfig({
    SASPAY_ENVIRONMENT: 'live',
    SASPAY_API_BASE_URL: 'https://api.saspay.me/api/v1',
    SASPAY_SANDBOX_API_KEY,
    SASPAY_SANDBOX_WEBHOOK_SECRET,
  });
  assert.equal(cfgLiveOnlySandbox.ready, false);
  assert.equal(cfgLiveOnlySandbox.apiKey, '');
  assert.equal(cfgLiveOnlySandbox.webhookSecret, '');

  const cfgLiveOnlyLegacy = evaluateSasPayConfig({
    SASPAY_ENVIRONMENT: 'live',
    SASPAY_API_BASE_URL: 'https://api.saspay.me/api/v1',
    SASPAY_API_KEY: SASPAY_SANDBOX_API_KEY,
    SASPAY_WEBHOOK_SECRET: SASPAY_SANDBOX_WEBHOOK_SECRET,
  });
  assert.equal(cfgLiveOnlyLegacy.ready, false);
  assert.equal(cfgLiveOnlyLegacy.apiKey, '');

  // 6. Sandbox avec uniquement des clés Live -> refusé
  const cfgSandboxOnlyLive = evaluateSasPayConfig({
    SASPAY_ENVIRONMENT: 'sandbox',
    SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
    SASPAY_LIVE_API_KEY,
    SASPAY_LIVE_WEBHOOK_SECRET,
  });
  assert.equal(cfgSandboxOnlyLive.ready, false);
  assert.equal(cfgSandboxOnlyLive.apiKey, '');
  assert.equal(cfgSandboxOnlyLive.webhookSecret, '');

  // 7. URL Live associée à Sandbox -> refusé
  const cfgSandboxWithLiveUrl = evaluateSasPayConfig({
    ...sandboxEnv,
    SASPAY_API_BASE_URL: 'https://api.saspay.me/api/v1',
  });
  assert.equal(cfgSandboxWithLiveUrl.ready, false);
  assert.equal(cfgSandboxWithLiveUrl.baseUrl, '');

  // 8. URL Sandbox associée à Live -> refusé
  const cfgLiveWithSandboxUrl = evaluateSasPayConfig({
    ...liveEnv,
    SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
  });
  assert.equal(cfgLiveWithSandboxUrl.ready, false);
  assert.equal(cfgLiveWithSandboxUrl.baseUrl, '');

  // Scénarios supplémentaires de robustesse URL / environnement / collision / compatibilité temporaire
  assert.equal(evaluateSasPayConfig({ SASPAY_SANDBOX_API_KEY, SASPAY_SANDBOX_WEBHOOK_SECRET }).ready, false); // env absent
  assert.equal(
    evaluateSasPayConfig({
      SASPAY_ENVIRONMENT: 'staging',
      SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
      SASPAY_SANDBOX_API_KEY,
      SASPAY_SANDBOX_WEBHOOK_SECRET,
    }).ready,
    false
  ); // env invalide
  assert.equal(
    evaluateSasPayConfig({
      ...sandboxEnv,
      SASPAY_API_BASE_URL: 'http://sandbox-api.saspay.me/api/v1',
    }).ready,
    false
  ); // HTTP interdit
  assert.equal(
    evaluateSasPayConfig({
      ...liveEnv,
      SASPAY_API_BASE_URL: 'https://api.saspay.me.evil.example/api/v1',
    }).ready,
    false
  ); // hôte arbitraire interdit
  assert.equal(
    evaluateSasPayConfig({
      ...sandboxEnv,
      SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v2',
    }).ready,
    false
  ); // chemin non officiel
  assert.equal(
    evaluateSasPayConfig({
      ...sandboxEnv,
      SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1?x=1',
    }).ready,
    false
  ); // query string interdite

  // Collision de secrets Sandbox === Live -> refusé
  assert.equal(
    evaluateSasPayConfig({
      ...liveEnv,
      SASPAY_SANDBOX_API_KEY: SASPAY_LIVE_API_KEY,
      SASPAY_SANDBOX_WEBHOOK_SECRET,
    }).ready,
    false
  );
  assert.equal(
    evaluateSasPayConfig({
      ...sandboxEnv,
      SASPAY_LIVE_API_KEY,
      SASPAY_LIVE_WEBHOOK_SECRET: SASPAY_SANDBOX_WEBHOOK_SECRET,
    }).ready,
    false
  );

  // Compatibilité temporaire Sandbox uniquement (refusée sans URL sandbox explicite, acceptée avec avertissement sinon)
  const legacyNoUrl = evaluateSasPayConfig({
    SASPAY_ENVIRONMENT: 'sandbox',
    SASPAY_API_KEY: SASPAY_SANDBOX_API_KEY,
    SASPAY_WEBHOOK_SECRET: SASPAY_SANDBOX_WEBHOOK_SECRET,
  });
  assert.equal(legacyNoUrl.ready, false);

  const legacyMixedWithDedicated = evaluateSasPayConfig({
    SASPAY_ENVIRONMENT: 'sandbox',
    SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
    SASPAY_SANDBOX_API_KEY,
    SASPAY_WEBHOOK_SECRET: SASPAY_SANDBOX_WEBHOOK_SECRET,
  });
  assert.equal(legacyMixedWithDedicated.ready, false);

  const legacySandboxOk = evaluateSasPayConfig({
    SASPAY_ENVIRONMENT: 'sandbox',
    SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
    SASPAY_API_KEY: SASPAY_SANDBOX_API_KEY,
    SASPAY_WEBHOOK_SECRET: SASPAY_SANDBOX_WEBHOOK_SECRET,
  });
  assert.equal(legacySandboxOk.ready, true);
  assert.equal(legacySandboxOk.credentialSource, 'sandbox_legacy_temp');
  assert.equal(legacySandboxOk.legacySandboxFallbackActive, true);
  assert.ok(legacySandboxOk.warnings.length > 0);

  // 9-12. Signatures webhook Sandbox / Live croisées
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const db = new InMemoryFirestore();
  const makeTestEvent = (id: string) =>
    JSON.stringify({
      event: 'webhook.test',
      event_id: id,
      data: { id, reference: 'sep_test' },
    });

  // 9. Signature webhook Sandbox vérifiée en Sandbox -> acceptée
  const body9 = makeTestEvent('evt_sep_9');
  const wh9 = await handleMobileMoneyWebhook(db, {
    rawBody: body9,
    headers: {
      'x-webhook-event': 'webhook.test',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(body9, SASPAY_SANDBOX_WEBHOOK_SECRET, nowSec),
    },
    env: sandboxEnv,
    nowMs,
  });
  assert.equal(wh9.ok, true);
  assert.equal(wh9.status, 200);

  // 10. Signature webhook Sandbox vérifiée en Live -> refusée
  const body10 = makeTestEvent('evt_sep_10');
  const wh10 = await handleMobileMoneyWebhook(db, {
    rawBody: body10,
    headers: {
      'x-webhook-event': 'webhook.test',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(body10, SASPAY_SANDBOX_WEBHOOK_SECRET, nowSec),
    },
    env: liveEnv,
    nowMs,
  });
  assert.equal(wh10.ok, false);
  assert.equal(wh10.status, 401);

  // 11. Signature webhook Live vérifiée en Live -> acceptée (aucun appel réseau pour webhook.test)
  const body11 = makeTestEvent('evt_sep_11');
  const wh11 = await handleMobileMoneyWebhook(db, {
    rawBody: body11,
    headers: {
      'x-webhook-event': 'webhook.test',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(body11, SASPAY_LIVE_WEBHOOK_SECRET, nowSec),
    },
    env: liveEnv,
    nowMs,
  });
  assert.equal(wh11.ok, true);
  assert.equal(wh11.status, 200);

  // 12. Signature webhook Live vérifiée en Sandbox -> refusée
  const body12 = makeTestEvent('evt_sep_12');
  const wh12 = await handleMobileMoneyWebhook(db, {
    rawBody: body12,
    headers: {
      'x-webhook-event': 'webhook.test',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(body12, SASPAY_LIVE_WEBHOOK_SECRET, nowSec),
    },
    env: sandboxEnv,
    nowMs,
  });
  assert.equal(wh12.ok, false);
  assert.equal(wh12.status, 401);

  // Anti-bypass : MOBILE_MONEY_WEBHOOK_SECRET ne doit jamais valider un webhook SasPay
  const fallbackSecret = 'whsec_mobile_money_generic_0123456789abcdef';
  const bodyBypass = makeTestEvent('evt_sep_bypass_mm');
  const whBypassMm = await handleMobileMoneyWebhook(db, {
    rawBody: bodyBypass,
    headers: {
      'x-webhook-event': 'webhook.test',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(bodyBypass, fallbackSecret, nowSec),
    },
    env: {
      NODE_ENV: 'test',
      PAYOUT_PROVIDER_MODE: 'saspay',
      SASPAY_ENVIRONMENT: 'live',
      SASPAY_API_BASE_URL: 'https://api.saspay.me/api/v1',
      MOBILE_MONEY_WEBHOOK_SECRET: fallbackSecret,
    },
    nowMs,
  });
  assert.equal(whBypassMm.ok, false);
  assert.equal(whBypassMm.code, 'SASPAY_NOT_CONFIGURED');

  // Anti-bypass : SASPAY_*_WEBHOOK_SECRET ne doit jamais valider un webhook non-SasPay (ex: wave)
  const waveBody = JSON.stringify({ id: 'w_evt_1', type: 'payout.succeeded', data: { id: 'p_1' } });
  const waveSig = `t=${nowSec},v1=${signSasPayWebhook(waveBody, SASPAY_SANDBOX_WEBHOOK_SECRET, nowSec)}`;
  const whBypassWave = await handleMobileMoneyWebhook(db, {
    rawBody: waveBody,
    headers: {
      'wave-signature': waveSig,
    },
    env: {
      NODE_ENV: 'test',
      PAYOUT_PROVIDER_MODE: 'wave',
      MOBILE_MONEY_API_BASE_URL: 'https://api.wave.com',
      MOBILE_MONEY_API_KEY: 'wave_fake_key_123456',
      SASPAY_ENVIRONMENT: 'sandbox',
      SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
      SASPAY_SANDBOX_API_KEY,
      SASPAY_SANDBOX_WEBHOOK_SECRET,
    },
    nowMs,
  });
  assert.equal(whBypassWave.ok, false);
  assert.equal(whBypassWave.code, 'WEBHOOK_SECRET_MISSING');

  // Vérification fail-closed de verifySasPayPaymentS2S et fetchSasPayMerchantRates en cas de mauvaise config
  const s2sMisconf = await verifySasPayPaymentS2S({
    paymentId: 'pay_sep_1',
    env: cfgLiveWithSandboxUrl.environment ? { ...liveEnv, SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1' } : {},
  });
  assert.equal(s2sMisconf.verified, false);

  const ratesMisconf = await fetchSasPayMerchantRates({
    env: cfgLiveOnlySandbox.environment ? {
      SASPAY_ENVIRONMENT: 'live',
      SASPAY_API_BASE_URL: 'https://api.saspay.me/api/v1',
      SASPAY_SANDBOX_API_KEY,
      SASPAY_SANDBOX_WEBHOOK_SECRET,
    } : {},
  });
  assert.equal(ratesMisconf.ok, false);
  assert.equal(ratesMisconf.code, 'SASPAY_NOT_CONFIGURED');
});
