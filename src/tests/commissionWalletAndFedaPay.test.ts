import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  COMMISSION_COLLECTIONS,
  getTopupDocId,
  getPaymentRefDocId,
  initiateCommissionTopup,
  verifyAndCreditCommissionTopup,
  reconcilePendingCommissionTopups,
  getCourierCommissionWalletSummary,
  getAdminCommissionOverview,
} from '../server/commissionWalletService';
import {
  evaluateSasPayConfig,
  resolvePayoutProviderAdapter,
  verifyOfficialMobileMoneyWebhook,
} from '../server/mobileMoneyProvider';
import {
  extractProviderTransactionPayload,
} from '../server/mobileMoneyAdapters';
import {
  createP0SecurityService,
  type P0DocumentRef,
  type P0DocumentSnapshot,
  type P0FirestoreLike,
} from '../server/p0Security';
import {
  invalidatePlatformConfigCache,
} from '../server/platformConfigService';
import {
  respondToDeliveryOffer,
} from '../server/dispatchService';
import {
  acceptBatchTour,
} from '../server/tourBatchService';
import {
  COMMISSION_DEBT_BLOCK_MESSAGE,
  DEFAULT_COMMISSIONS_CONFIG,
  calculateCommissionIntegerFCFA,
} from '../utils/pricingCalculator';

process.env.NODE_ENV = 'test';

const FEDAPAY_TEST_SECRET = 'sk_sandbox_test_key_0123456789abcdef';
const FEDAPAY_WEBHOOK_SECRET = 'whsec_test_fedapay_secret_0123456789';
const TEST_HMAC_SECRET = 'livralink-commission-test-hmac-secret-0123456789abcdef';

const SASPAY_TEST_API_KEY = 'sp_test_key_0123456789abcdef';
const SASPAY_WEBHOOK_SECRET = 'whsec_test_saspay_secret_0123456789';

const SASPAY_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  SASPAY_ENVIRONMENT: 'sandbox',
  SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
  SASPAY_API_KEY: SASPAY_TEST_API_KEY,
  SASPAY_WEBHOOK_SECRET: SASPAY_WEBHOOK_SECRET,
};

const FEDAPAY_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  FEDAPAY_ENVIRONMENT: 'sandbox',
  FEDAPAY_SECRET_KEY: FEDAPAY_TEST_SECRET,
  FEDAPAY_WEBHOOK_SECRET: FEDAPAY_WEBHOOK_SECRET,
};

/**
 * In-memory Firestore mock supporting subcollections, queries, batches, and serialized transactions.
 */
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
    const buildQuery = (
      filters: Array<{ field: string; op: string; value: any }> = [],
      maxLimit?: number
    ): any => ({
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
            if (op === '<') return typeof v === 'number' && v < value;
            if (op === '>') return typeof v === 'number' && v > value;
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
        get: async (ref: P0DocumentRef) => {
          const current = staging.has(ref.path)
            ? staging.get(ref.path) ?? undefined
            : this.docs.get(ref.path);
          return this.makeSnap(ref.path, current);
        },
        set: (ref: P0DocumentRef, data: Record<string, any>, options?: { merge?: boolean }) => {
          const prev = staging.has(ref.path)
            ? staging.get(ref.path) ?? undefined
            : this.docs.get(ref.path);
          staging.set(
            ref.path,
            options?.merge && prev ? this.mergeObjects(prev, data) : structuredClone(data)
          );
        },
        update: (ref: P0DocumentRef, data: Record<string, any>) => {
          const prev = staging.has(ref.path)
            ? staging.get(ref.path) ?? undefined
            : this.docs.get(ref.path);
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

async function seedPrepaidPlatformConfig(
  db: InMemoryFirestore,
  overrides: { commissionEnabled?: boolean; platformCommissionPercent?: number; min?: number; max?: number } = {}
) {
  await db.doc('system_config/platform_settings').set({
    commissions: {
      commissionEnabled: overrides.commissionEnabled ?? false,
      platformCommissionPercent: overrides.platformCommissionPercent ?? 5,
      vendorCommissionEnabled: false,
      vendorCommissionPercent: 0,
      serviceFeeEnabled: false,
      serviceFeePercent: 0,
      commissionCollectionMode: 'prepaid_wallet',
      commissionTopupMinFCFA: overrides.min ?? 500,
      commissionTopupMaxFCFA: overrides.max ?? 500000,
      commissionsActivatedAt: overrides.commissionEnabled ? new Date().toISOString() : undefined,
    },
    updatedAt: new Date().toISOString(),
  });
  invalidatePlatformConfigCache();
}

async function seedCourierAndOrder(
  db: InMemoryFirestore,
  params: {
    courierUid: string;
    orderId: string;
    deliveryFee: number;
    itemValueCOD?: number;
    customerPaymentMode?: 'cash_on_delivery' | 'online';
    walletBalanceFCFA?: number;
    commissionWalletBalanceFCFA?: number;
    commissionDebtFCFA?: number;
    commissionBlocked?: boolean;
    status?: string;
    commissionEnabled?: boolean;
    platformCommissionPercent?: number;
  }
) {
  const sec = createP0SecurityService(db, { getSecretSalt: () => TEST_HMAC_SECRET });
  await db.doc(`users/${params.courierUid}`).set({
    uid: params.courierUid,
    email: `${params.courierUid}@livralink.test`,
    fullName: 'Livreur Test',
    phone: '+22997001122',
    role: 'livreur',
    isKycVerified: true,
    kycStatus: 'valide',
    isAvailable: true,
    walletBalanceFCFA: params.walletBalanceFCFA ?? 0,
    commissionWalletBalanceFCFA: params.commissionWalletBalanceFCFA ?? 0,
    commissionDebtFCFA: params.commissionDebtFCFA ?? 0,
    commissionBlocked: params.commissionBlocked ?? false,
    commissionTotalTopupsFCFA: params.commissionWalletBalanceFCFA ?? 0,
    commissionTotalPaidFCFA: 0,
    commissionTotalDueFCFA: params.commissionDebtFCFA ?? 0,
  });

  const rate = params.platformCommissionPercent ?? 5;
  const enabled = params.commissionEnabled ?? true;
  const orderDoc: Record<string, any> = {
    id: params.orderId,
    merchantId: 'vendor_1',
    courierId: params.courierUid,
    status: params.status ?? 'en_cours',
    deliveryFee: params.deliveryFee,
    itemValueCOD: params.itemValueCOD ?? 0,
    customerPaymentMode: params.customerPaymentMode ?? 'cash_on_delivery',
    distanceKm: 4,
    remunerationSnapshot: {
      basePayFCFA: params.deliveryFee,
      netCourierEarningFCFA: params.deliveryFee,
      grossDeliveryFeeFCFA: params.deliveryFee,
      platformCommissionPercent: enabled ? rate : 0,
      platformCommissionFCFA: 0,
      commissionEnabled: enabled,
    },
    pickupLocation: { commune: 'Cotonou', district: 'Haie Vive', address: 'Rue 1' },
    dropoffLocation: { commune: 'Cotonou', district: 'Fidjrossè', address: 'Rue 2' },
    createdAt: new Date().toISOString(),
  };
  await db.doc(`deliveries/${params.orderId}`).set(orderDoc);
  const otpCode = '4242';
  await db.doc(`deliveries/${params.orderId}/private/otp`).set({ otpCode });
  return { sec, otpCode };
}

function signFedaPayHeader(rawBody: string, secret: string, tsSec?: number): string {
  const t = tsSec ?? Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},s=${sig}`;
}

test('Defaults keep courier commissions disabled (free mode) with prepaid_wallet mode', () => {
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.commissionEnabled, false);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.platformCommissionPercent, 5);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionEnabled, false);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionPercent, 0);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeeEnabled, false);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeePercent, 0);
  assert.equal(DEFAULT_COMMISSIONS_CONFIG.commissionCollectionMode, undefined);
  assert.equal(calculateCommissionIntegerFCFA(1500, 5), 75);
});

test('Free mode (commissionEnabled = false) charges 0 commission and creates no debt', async () => {
  const db = new InMemoryFirestore();
  await seedPrepaidPlatformConfig(db, { commissionEnabled: false, platformCommissionPercent: 5 });
  const { sec, otpCode } = await seedCourierAndOrder(db, {
    courierUid: 'courier_free',
    orderId: 'LL-FREE-1',
    deliveryFee: 2000,
    itemValueCOD: 25000,
    commissionWalletBalanceFCFA: 0,
    commissionEnabled: false,
  });

  const pod = await sec.completeDeliveryPod({
    cleanDocId: 'LL-FREE-1',
    callerUid: 'courier_free',
    isAdmin: false,
    otpCode,
    signatureDataUrl: '/api/pod/media?path=pod%2FLL-FREE-1%2Fsig.png',
    signedByName: 'Client Free',
  });
  assert.equal(pod.ok, true);

  const courier = (await db.doc('users/courier_free').get()).data()!;
  assert.equal(courier.walletBalanceFCFA, 2000);
  assert.equal(courier.commissionWalletBalanceFCFA, 0);
  assert.equal(courier.commissionDebtFCFA, 0);
  assert.equal(courier.commissionBlocked, false);
});

test('Active prepaid mode charges strictly on deliveryFee (never COD), credits full earning, and ignores customer payment mode', async () => {
  for (const mode of ['cash_on_delivery', 'online'] as const) {
    const db = new InMemoryFirestore();
    await seedPrepaidPlatformConfig(db, { commissionEnabled: true, platformCommissionPercent: 5 });
    const { sec, otpCode } = await seedCourierAndOrder(db, {
      courierUid: `courier_${mode}`,
      orderId: `LL-MODE-${mode}`,
      deliveryFee: 2000,
      itemValueCOD: 50000, // High COD MUST NOT affect commission!
      customerPaymentMode: mode,
      commissionWalletBalanceFCFA: 500,
      commissionEnabled: true,
      platformCommissionPercent: 5,
    });

    const pod = await sec.completeDeliveryPod({
      cleanDocId: `LL-MODE-${mode}`,
      callerUid: `courier_${mode}`,
      isAdmin: false,
      otpCode,
      signatureDataUrl: `/api/pod/media?path=pod%2FLL-MODE-${mode}%2Fsig.png`,
      signedByName: 'Client Mode',
    });
    assert.equal(pod.ok, true);

    const courier = (await db.doc(`users/courier_${mode}`).get()).data()!;
    // Full delivery fee credited to earnings wallet (NO double charge!)
    assert.equal(courier.walletBalanceFCFA, 2000);
    // 5% of 2000 = 100 FCFA (NOT 5% of 52000!)
    assert.equal(courier.commissionWalletBalanceFCFA, 400);
    assert.equal(courier.commissionTotalPaidFCFA, 100);
    assert.equal(courier.commissionDebtFCFA, 0);
    assert.equal(courier.commissionBlocked, false);

    const order = (await db.doc(`deliveries/LL-MODE-${mode}`).get()).data()!;
    assert.equal(order.commissionSettlementStatus, 'paid_from_wallet');
    assert.equal(order.commissionSnapshot.platformCommissionFCFA, 100);
  }
});

test('Partial prepaid balance debits down to 0, records remaining debt, and blocks new missions while allowing active delivery completion', async () => {
  const db = new InMemoryFirestore();
  await seedPrepaidPlatformConfig(db, { commissionEnabled: true, platformCommissionPercent: 10 });
  const { sec, otpCode } = await seedCourierAndOrder(db, {
    courierUid: 'courier_debt',
    orderId: 'LL-DEBT-1',
    deliveryFee: 2000, // 10% = 200 FCFA commission
    commissionWalletBalanceFCFA: 60, // Short by 140 FCFA
    commissionEnabled: true,
    platformCommissionPercent: 10,
  });

  const pod1 = await sec.completeDeliveryPod({
    cleanDocId: 'LL-DEBT-1',
    callerUid: 'courier_debt',
    isAdmin: false,
    otpCode,
    signatureDataUrl: '/api/pod/media?path=pod%2FLL-DEBT-1%2Fsig.png',
    signedByName: 'Client Debt',
  });
  assert.equal(pod1.ok, true);

  const courierAfter1 = (await db.doc('users/courier_debt').get()).data()!;
  assert.equal(courierAfter1.commissionWalletBalanceFCFA, 0);
  assert.equal(courierAfter1.commissionTotalPaidFCFA, 60);
  assert.equal(courierAfter1.commissionDebtFCFA, 140);
  assert.equal(courierAfter1.commissionBlocked, true);

  // New mission offer acceptance MUST be blocked with exact French message
  await db.doc('deliveries/LL-OFFER-1').set({
    id: 'LL-OFFER-1',
    merchantId: 'vendor_1',
    status: 'en_attente',
    dispatchState: 'offered',
    targetCourierId: 'courier_debt',
    offerExpiresAt: Date.now() + 60_000,
    deliveryFee: 1500,
  });
  await assert.rejects(
    () =>
      respondToDeliveryOffer(db, {
        orderDocId: 'LL-OFFER-1',
        courierUid: 'courier_debt',
        action: 'accept',
      }),
    (err: any) => {
      assert.equal(err?.statusCode, 403);
      assert.equal(err?.code, 'COMMISSION_DEBT_BLOCKED');
      assert.equal(err?.message, COMMISSION_DEBT_BLOCK_MESSAGE);
      return true;
    }
  );

  // New batch tour acceptance MUST also be blocked
  await db.doc('delivery_tours/TOUR-1').set({
    id: 'TOUR-1',
    status: 'ouverte',
    merchantId: 'vendor_1',
    deliveryIds: ['LL-OFFER-1'],
    dispatchState: 'offered',
    targetCourierId: 'courier_debt',
    offerExpiresAt: Date.now() + 60_000,
  });
  await assert.rejects(
    () =>
      acceptBatchTour(db, {
        orderDocIds: ['LL-OFFER-1'],
        courierUid: 'courier_debt',
      }),
    (err: any) => {
      assert.equal(err?.statusCode, 403);
      assert.equal(err?.code, 'COMMISSION_DEBT_BLOCKED');
      assert.equal(err?.message, COMMISSION_DEBT_BLOCK_MESSAGE);
      return true;
    }
  );

  // Already-started delivery MUST still be completable even though courier is blocked!
  await db.doc('deliveries/LL-ACTIVE-2').set({
    id: 'LL-ACTIVE-2',
    merchantId: 'vendor_1',
    courierId: 'courier_debt',
    status: 'en_cours',
    deliveryFee: 1000,
    remunerationSnapshot: {
      basePayFCFA: 1000,
      netCourierEarningFCFA: 1000,
      grossDeliveryFeeFCFA: 1000,
      platformCommissionPercent: 10,
      platformCommissionFCFA: 0,
      commissionEnabled: true,
    },
  });
  await db.doc('deliveries/LL-ACTIVE-2/private/otp').set({ otpCode: '5656' });
  const pod2 = await sec.completeDeliveryPod({
    cleanDocId: 'LL-ACTIVE-2',
    callerUid: 'courier_debt',
    isAdmin: false,
    otpCode: '5656',
    signatureDataUrl: '/api/pod/media?path=pod%2FLL-ACTIVE-2%2Fsig.png',
    signedByName: 'Client Active 2',
  });
  assert.equal(pod2.ok, true);

  const courierAfter2 = (await db.doc('users/courier_debt').get()).data()!;
  assert.equal(courierAfter2.commissionDebtFCFA, 240); // 140 + 100
});

test('Top-up validation, SasPay initiation, idempotency, S2S verification, FIFO debt settlement, and reuse blocking', async () => {
  const db = new InMemoryFirestore();
  await seedPrepaidPlatformConfig(db, { commissionEnabled: true, platformCommissionPercent: 5, min: 500, max: 50000 });
  await db.doc('users/courier_top').set({
    uid: 'courier_top',
    email: 'ctop@livralink.test',
    fullName: 'Koffi Mensah',
    phone: '+22997009988',
    role: 'livreur',
    commissionWalletBalanceFCFA: 0,
    commissionDebtFCFA: 350,
    commissionBlocked: true,
    commissionTotalTopupsFCFA: 0,
    commissionTotalPaidFCFA: 0,
    commissionTotalDueFCFA: 350,
  });
  await db.doc(`${COMMISSION_COLLECTIONS.DEBTS}/debt_old`).set({
    debtId: 'debt_old',
    courierId: 'courier_top',
    orderId: 'LL-OLD',
    originalAmountFCFA: 200,
    remainingAmountFCFA: 200,
    status: 'open',
    createdAt: 1000,
  });
  await db.doc(`${COMMISSION_COLLECTIONS.DEBTS}/debt_new`).set({
    debtId: 'debt_new',
    courierId: 'courier_top',
    orderId: 'LL-NEW',
    originalAmountFCFA: 150,
    remainingAmountFCFA: 150,
    status: 'open',
    createdAt: 2000,
  });

  // Unconfigured SasPay fails closed 503
  assert.equal(evaluateSasPayConfig({}).ready, false);
  const unconf = await initiateCommissionTopup(db, {
    courierUid: 'courier_top',
    amountFCFA: 1000,
    idempotencyKey: 'idem_unconf',
    env: {},
  });
  assert.equal(unconf.ok, false);
  assert.equal(unconf.status, 503);
  assert.equal(unconf.code, 'SASPAY_NOT_CONFIGURED');

  // Invalid amounts rejected
  for (const badAmount of [-500, 0, 100, 999999, 1234.5, Number.NaN, 'abc']) {
    const res = await initiateCommissionTopup(db, {
      courierUid: 'courier_top',
      amountFCFA: badAmount,
      idempotencyKey: `idem_bad_${String(badAmount)}`,
      env: SASPAY_ENV,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
  }

  // Valid SasPay initiation (POST /api/v1/checkout-sessions/)
  const calls: string[] = [];
  let createdMeta: Record<string, any> = {};
  const mockPost = async (url: string, init: any) => {
    calls.push(url);
    const body = init.body ? JSON.parse(init.body) : {};
    if (url.endsWith('/api/v1/checkout-sessions/')) {
      assert.equal(body.currency, 'XOF');
      assert.equal(body.country, 'BJ');
      createdMeta = body.metadata || {};
      return new Response(JSON.stringify({
        success: true,
        data: {
          id: 'cs_saspay_987654',
          transaction: 'tx_saspay_987654',
          status: 'PENDING',
          checkout_url: 'https://pay.saspay.me/checkout/cs_saspay_987654',
          metadata: body.metadata,
        },
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const init1 = await initiateCommissionTopup(db, {
    courierUid: 'courier_top',
    amountFCFA: 1000,
    idempotencyKey: 'idem_ok_1',
    env: SASPAY_ENV,
    httpPost: mockPost,
  });
  assert.equal(init1.ok, true);
  assert.equal(init1.topup?.provider, 'saspay');
  assert.equal(init1.topup?.providerTransactionId, 'tx_saspay_987654');
  assert.equal(init1.topup?.checkoutUrl, 'https://pay.saspay.me/checkout/cs_saspay_987654');
  assert.equal(calls.length, 1);

  // Duplicate idempotency key returns existing topup without creating another SasPay session
  const initDup = await initiateCommissionTopup(db, {
    courierUid: 'courier_top',
    amountFCFA: 1000,
    idempotencyKey: 'idem_ok_1',
    env: SASPAY_ENV,
    httpPost: mockPost,
  });
  assert.equal(initDup.ok, true);
  assert.equal(initDup.duplicate, true);
  assert.equal(calls.length, 1);

  const topupId = getTopupDocId('courier_top', 'idem_ok_1');

  // Mismatched amount from S2S MUST be rejected
  const badAmountVerify = await verifyAndCreditCommissionTopup(db, {
    topupId,
    callerUid: 'courier_top',
    env: SASPAY_ENV,
    httpGet: async () => new Response(JSON.stringify({
      success: true,
      data: {
        id: 'tx_saspay_987654',
        status: 'SUCCESS',
        amount: '500.00', // Wrong amount!
        currency: 'XOF',
        metadata: createdMeta,
      },
    }), { status: 200 }),
  });
  assert.equal(badAmountVerify.ok, false);
  assert.equal(badAmountVerify.status, 400);
  assert.equal(badAmountVerify.code, 'AMOUNT_MISMATCH');

  // Valid S2S verification run concurrently twice -> credits ONLY ONCE!
  const goodGet = async () => new Response(JSON.stringify({
    success: true,
    data: {
      id: 'tx_saspay_987654',
      status: 'SUCCESS',
      amount: '1000.00',
      currency: 'XOF',
      metadata: createdMeta,
    },
  }), { status: 200 });

  const [v1, v2] = await Promise.all([
    verifyAndCreditCommissionTopup(db, { topupId, callerUid: 'courier_top', env: SASPAY_ENV, httpGet: goodGet }),
    verifyAndCreditCommissionTopup(db, { topupId, callerUid: 'courier_top', env: SASPAY_ENV, httpGet: goodGet }),
  ]);
  assert.equal(v1.ok, true);
  assert.equal(v2.ok, true);
  assert.equal(v1.duplicate === true || v2.duplicate === true, true);

  // Verify FIFO debt settlement & unblock: 1000 - 200 - 150 = 650 FCFA remaining
  const courierAfter = (await db.doc('users/courier_top').get()).data()!;
  assert.equal(courierAfter.commissionWalletBalanceFCFA, 650);
  assert.equal(courierAfter.commissionDebtFCFA, 0);
  assert.equal(courierAfter.commissionBlocked, false);
  assert.equal(courierAfter.commissionTotalTopupsFCFA, 1000);
  assert.equal(courierAfter.commissionTotalPaidFCFA, 350);
  assert.equal((await db.doc(`${COMMISSION_COLLECTIONS.DEBTS}/debt_old`).get()).data()!.status, 'settled');
  assert.equal((await db.doc(`${COMMISSION_COLLECTIONS.DEBTS}/debt_new`).get()).data()!.status, 'settled');
  assert.equal((await db.doc(`${COMMISSION_COLLECTIONS.PAYMENT_REFS}/${getPaymentRefDocId('saspay', 'tx_saspay_987654')}`).get()).exists, true);

  // Reusing the exact same SasPay transaction ID on a second topup MUST fail with 409 TRANSACTION_ALREADY_USED
  const secondTopupId = getTopupDocId('courier_top', 'idem_reuse');
  await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/${secondTopupId}`).set({
    id: secondTopupId,
    uid: 'courier_top',
    amountFCFA: 1000,
    currency: 'XOF',
    provider: 'saspay',
    status: 'pending',
    internalReference: 'CW-REUSE',
    providerTransactionId: 'tx_saspay_987654',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  const reuseGet = async () => new Response(JSON.stringify({
    success: true,
    data: {
      id: 'tx_saspay_987654',
      status: 'SUCCESS',
      amount: '1000.00',
      currency: 'XOF',
      metadata: {
        operationType: 'commission_topup',
        topupId: secondTopupId,
        internalReference: 'CW-REUSE',
        courierUid: 'courier_top',
      },
    },
  }), { status: 200 });
  const reuseRes = await verifyAndCreditCommissionTopup(db, {
    topupId: secondTopupId,
    callerUid: 'courier_top',
    env: SASPAY_ENV,
    httpGet: reuseGet,
  });
  assert.equal(reuseRes.ok, false);
  assert.equal(reuseRes.status, 409);
  assert.equal(reuseRes.code, 'TRANSACTION_ALREADY_USED');

  // Verify courier summary and admin overview helpers return coherent numbers
  const summary = await getCourierCommissionWalletSummary(db, 'courier_top', SASPAY_ENV);
  assert.equal(summary.balanceFCFA, 650);
  assert.equal(summary.debtFCFA, 0);
  assert.equal(summary.blocked, false);
  assert.equal(summary.totalTopupsFCFA, 1000);
  assert.equal(summary.saspayReady, true);

  const overview = await getAdminCommissionOverview(db, SASPAY_ENV);
  assert.equal(overview.kpis.totalTopupsConfirmedFCFA, 1000);
  assert.equal(overview.kpis.indebtedCouriersCount, 0);
  assert.equal(overview.saspay.ready, true);
  assert.equal(overview.saspay.payoutSupported, false);
});

test('FedaPay webhook signature verification, anti-replay, real payload extraction, and reconciliation', async () => {
  const realWebhookPayload = {
    name: 'transaction.approved',
    entity: {
      id: 555001,
      reference: 'fp_ref_555001',
      status: 'approved',
      amount: 2000,
      currency: { iso: 'XOF' },
      custom_metadata: {
        operationType: 'commission_topup',
        topupId: 'cwtop_test_1',
        internalReference: 'CW-TEST-1',
        courierUid: 'courier_rec',
      },
    },
  };
  const rawBody = JSON.stringify(realWebhookPayload);
  const validSig = signFedaPayHeader(rawBody, FEDAPAY_WEBHOOK_SECRET);
  const validCheck = verifyOfficialMobileMoneyWebhook({
    configuredMode: 'fedapay',
    rawBody,
    headers: { 'x-fedapay-signature': validSig },
    secret: FEDAPAY_WEBHOOK_SECRET,
  });
  assert.equal(validCheck.valid, true);

  // Tampered signature MUST be rejected
  const badCheck = verifyOfficialMobileMoneyWebhook({
    configuredMode: 'fedapay',
    rawBody,
    headers: { 'x-fedapay-signature': 't=9999999999,s=deadbeef' },
    secret: FEDAPAY_WEBHOOK_SECRET,
  });
  assert.equal(badCheck.valid, false);

  // Replayed old timestamp MUST be rejected
  const staleSig = signFedaPayHeader(rawBody, FEDAPAY_WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600);
  const staleCheck = verifyOfficialMobileMoneyWebhook({
    configuredMode: 'fedapay',
    rawBody,
    headers: { 'x-fedapay-signature': staleSig },
    secret: FEDAPAY_WEBHOOK_SECRET,
  });
  assert.equal(staleCheck.valid, false);

  // Payload extraction parses real FedaPay shape
  const extracted = extractProviderTransactionPayload('fedapay', realWebhookPayload);
  assert.equal(extracted.providerTransactionId, '555001');
  assert.equal(extracted.currency, 'XOF');
  assert.equal(extracted.amountFCFA, 2000);
  assert.equal(extracted.customMetadata?.operationType, 'commission_topup');
  assert.equal(extracted.topupId, 'cwtop_test_1');
  assert.equal(extracted.courierUid, 'courier_rec');

  // Reconciliation confirms stuck pending topup strictly via S2S
  const db = new InMemoryFirestore();
  await db.doc('users/courier_rec').set({
    uid: 'courier_rec',
    role: 'livreur',
    commissionWalletBalanceFCFA: 0,
    commissionDebtFCFA: 0,
    commissionBlocked: false,
  });
  await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/cwtop_test_1`).set({
    id: 'cwtop_test_1',
    uid: 'courier_rec',
    amountFCFA: 2000,
    currency: 'XOF',
    provider: 'fedapay',
    status: 'pending',
    internalReference: 'CW-TEST-1',
    providerTransactionId: '555001',
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now() - 10_000,
  });

  const rec = await reconcilePendingCommissionTopups(db, {
    env: FEDAPAY_ENV,
    httpGet: async () => new Response(JSON.stringify({ 'v1/transaction': realWebhookPayload.entity }), { status: 200 }),
  });
  assert.equal(rec.checked, 1);
  assert.equal(rec.approved, 1);
  assert.equal((await db.doc('users/courier_rec').get()).data()!.commissionWalletBalanceFCFA, 2000);
});

test('resolvePayoutProviderAdapter never treats HTTP 2xx pending/failed as succeeded', async () => {
  const liveEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    PAYOUT_PROVIDER_MODE: 'fedapay',
    MOBILE_MONEY_API_BASE_URL: 'https://api.example-psp.test/v1',
    MOBILE_MONEY_API_KEY: 'live_key_123',
    MOBILE_MONEY_WEBHOOK_SECRET: 'webhook_hmac_secret_123456',
  };

  const pendingAdapter = resolvePayoutProviderAdapter(liveEnv, async () =>
    new Response(JSON.stringify({ id: 'tx_1', status: 'pending' }), { status: 200 })
  );
  const pendingRes = await pendingAdapter({
    uid: 'u1',
    amount: 1000,
    operator: 'mtn',
    payoutPhone: '+22997001122',
    idempotencyKey: 'k1',
  });
  assert.equal(pendingRes.outcome, 'uncertain');

  const failedAdapter = resolvePayoutProviderAdapter(liveEnv, async () =>
    new Response(JSON.stringify({ id: 'tx_2', status: 'failed' }), { status: 200 })
  );
  const failedRes = await failedAdapter({
    uid: 'u1',
    amount: 1000,
    operator: 'mtn',
    payoutPhone: '+22997001122',
    idempotencyKey: 'k2',
  });
  assert.equal(failedRes.outcome, 'failed');

  const paidAdapter = resolvePayoutProviderAdapter(liveEnv, async () =>
    new Response(JSON.stringify({ id: 'tx_3', status: 'paid' }), { status: 200 })
  );
  const paidRes = await paidAdapter({
    uid: 'u1',
    amount: 1000,
    operator: 'mtn',
    payoutPhone: '+22997001122',
    idempotencyKey: 'k3',
  });
  assert.equal(paidRes.outcome, 'succeeded');
});
