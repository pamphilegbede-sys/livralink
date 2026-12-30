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

const TEST_HMAC_SECRET = 'livralink-commission-test-hmac-secret-0123456789abcdef';

const SASPAY_TEST_API_KEY = 'sp_test_key_0123456789abcdef';
const SASPAY_WEBHOOK_SECRET = 'whsec_test_saspay_secret_0123456789';

const SASPAY_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  SASPAY_ENVIRONMENT: 'sandbox',
  SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
  SASPAY_SANDBOX_API_KEY: SASPAY_TEST_API_KEY,
  SASPAY_SANDBOX_WEBHOOK_SECRET: SASPAY_WEBHOOK_SECRET,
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
        get: async (ref: any) => {
          if (ref && typeof ref.path !== 'string' && typeof ref.get === 'function') {
            return ref.get();
          }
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
  // Option 1 (cash_on_delivery) MUST NEVER credit a withdrawable electronic wallet
  assert.equal(Number(courier.walletBalanceFCFA || 0), 0);
  assert.equal(Number(courier.courierWalletBalanceFCFA || 0), 0);
  assert.equal(courier.commissionWalletBalanceFCFA, 0);
  assert.equal(courier.commissionDebtFCFA, 0);
  assert.equal(courier.commissionBlocked, false);
  assert.equal((pod as any).cashEventRecorded, true);
});

test('Active prepaid mode charges strictly on deliveryFee (never COD): COD debits prepaid wallet, paid online deducts from delivery fee', async () => {
  // Option 1: cash_on_delivery -> courier receives full deliveryFee and pays commission from prepaid wallet
  {
    const db = new InMemoryFirestore();
    await seedPrepaidPlatformConfig(db, { commissionEnabled: true, platformCommissionPercent: 5 });
    const { sec, otpCode } = await seedCourierAndOrder(db, {
      courierUid: 'courier_cash_on_delivery',
      orderId: 'LL-MODE-cash_on_delivery',
      deliveryFee: 2000,
      itemValueCOD: 50000, // High COD MUST NOT affect commission!
      customerPaymentMode: 'cash_on_delivery',
      commissionWalletBalanceFCFA: 500,
      commissionEnabled: true,
      platformCommissionPercent: 5,
    });

    const pod = await sec.completeDeliveryPod({
      cleanDocId: 'LL-MODE-cash_on_delivery',
      callerUid: 'courier_cash_on_delivery',
      isAdmin: false,
      otpCode,
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-MODE-cash_on_delivery%2Fsig.png',
      signedByName: 'Client Mode',
    });
    assert.equal(pod.ok, true);

    const courier = (await db.doc('users/courier_cash_on_delivery').get()).data()!;
    // Option 1: physical cash only, NEVER credited into withdrawable wallet
    assert.equal(Number(courier.walletBalanceFCFA || 0), 0);
    assert.equal(Number(courier.courierWalletBalanceFCFA || 0), 0);
    assert.equal(courier.commissionWalletBalanceFCFA, 400);
    assert.equal(courier.commissionTotalPaidFCFA, 100);
    assert.equal(courier.commissionDebtFCFA, 0);
    assert.equal(courier.commissionBlocked, false);

    const order = (await db.doc('deliveries/LL-MODE-cash_on_delivery').get()).data()!;
    assert.equal(order.commissionSettlementStatus, 'paid_from_wallet');
    assert.equal(order.commissionSnapshot.platformCommissionFCFA, 100);
    assert.equal(order.cashEventRecorded, true);
  }

  // Option 3 (legacy alias online): blocked while unpaid, deducted directly from online fee when paid (zero prepaid debit)
  {
    const db = new InMemoryFirestore();
    await seedPrepaidPlatformConfig(db, { commissionEnabled: true, platformCommissionPercent: 5 });
    const { sec, otpCode } = await seedCourierAndOrder(db, {
      courierUid: 'courier_online',
      orderId: 'LL-MODE-online',
      deliveryFee: 2000,
      itemValueCOD: 50000,
      customerPaymentMode: 'online',
      commissionWalletBalanceFCFA: 500,
      commissionEnabled: true,
      platformCommissionPercent: 5,
    });

    const blockedPod = await sec.completeDeliveryPod({
      cleanDocId: 'LL-MODE-online',
      callerUid: 'courier_online',
      isAdmin: false,
      otpCode,
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-MODE-online%2Fsig.png',
      signedByName: 'Client Mode',
    });
    assert.equal(blockedPod.ok, false);

    await db.doc('deliveries/LL-MODE-online').update({ paymentStatus: 'paid' });
    const pod = await sec.completeDeliveryPod({
      cleanDocId: 'LL-MODE-online',
      callerUid: 'courier_online',
      isAdmin: false,
      otpCode,
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-MODE-online%2Fsig.png',
      signedByName: 'Client Mode',
    });
    assert.equal(pod.ok, true);

    const courier = (await db.doc('users/courier_online').get()).data()!;
    assert.equal(courier.courierWalletBalanceFCFA, 1900); // 2000 - 5% (100) in segregated courier compartment
    assert.equal(Number(courier.walletBalanceFCFA || 0), 0); // legacy walletBalanceFCFA untouched
    assert.equal(courier.commissionWalletBalanceFCFA, 500); // untouched
    assert.equal(courier.commissionDebtFCFA, 0);

    const order = (await db.doc('deliveries/LL-MODE-online').get()).data()!;
    assert.equal(order.commissionSettlementStatus, 'deducted_from_online_payment');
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

test('FedaPay permanent removal: webhooks rejected, zero HTTP calls, historical records read-only, no auto-credit', async () => {
  const retiredPayload = {
    name: 'transaction.approved',
    entity: {
      id: 555001,
      reference: 'fp_ref_555001',
      status: 'approved',
      amount: 2000,
      currency: { iso: 'XOF' },
      custom_metadata: {
        operationType: 'commission_topup',
        topupId: 'cwtop_legacy_pending',
        internalReference: 'CW-LEG-PEND',
        courierUid: 'courier_legacy',
      },
    },
  };
  const rawBody = JSON.stringify(retiredPayload);
  const forgedFedaSig = signFedaPayHeader(rawBody, SASPAY_WEBHOOK_SECRET);

  // 1. Even with matching HMAC secret, FedaPay webhook header/mode MUST be rejected
  for (const mode of ['fedapay', 'saspay', 'simulator']) {
    const check = verifyOfficialMobileMoneyWebhook({
      configuredMode: mode,
      rawBody,
      headers: { 'x-fedapay-signature': forgedFedaSig },
      secret: SASPAY_WEBHOOK_SECRET,
    });
    assert.equal(check.valid, false);
  }

  // 2. Payload extraction does not recognize legacy FedaPay v1/transaction envelopes
  const extracted = extractProviderTransactionPayload('fedapay', retiredPayload);
  assert.equal(extracted.providerTransactionId, undefined);
  assert.equal(extracted.topupId, undefined);

  // 3. New commission top-up ALWAYS uses SasPay even if caller passes extra provider field
  const db = new InMemoryFirestore();
  await db.doc('users/courier_legacy').set({
    uid: 'courier_legacy',
    role: 'livreur',
    email: 'legacy-courier@livralink.bj',
    commissionWalletBalanceFCFA: 500,
    commissionDebtFCFA: 0,
    commissionBlocked: false,
  });

  const newTopup = await initiateCommissionTopup(db, {
    courierUid: 'courier_legacy',
    amountFCFA: 1000,
    idempotencyKey: 'idem_must_use_saspay',
    env: SASPAY_ENV,
    httpPost: async (url: string) => {
      assert.equal(url.includes('fedapay'), false);
      assert.equal(url, 'https://sandbox-api.saspay.me/api/v1/checkout-sessions/');
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            id: 'cs_sp_only',
            transaction: 'tx_sp_only',
            status: 'PENDING',
            checkout_url: 'https://pay.saspay.me/checkout/cs_sp_only',
          },
        }),
        { status: 201 }
      );
    },
    ...( { provider: 'fedapay' } as Record<string, unknown> ),
  } as any);
  assert.equal(newTopup.ok, true);
  assert.equal(newTopup.topup?.provider, 'saspay');

  // 4. Historical approved FedaPay record stays readable with 0 external calls & unchanged fields
  const approvedLegacyDoc = {
    id: 'cwtop_legacy_approved',
    uid: 'courier_legacy',
    amountFCFA: 3000,
    currency: 'XOF' as const,
    provider: 'fedapay' as const,
    status: 'approved' as const,
    internalReference: 'CW-LEG-APP',
    providerTransactionId: '555000',
    creditedWalletAmountFCFA: 3000,
    settledDebtAmountFCFA: 0,
    settledDebtIds: [],
    createdAt: Date.now() - 86_400_000,
    updatedAt: Date.now() - 86_400_000,
  };
  await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/cwtop_legacy_approved`).set(approvedLegacyDoc);

  // 5. Historical unreconciled pending FedaPay record triggers 0 HTTP calls, 0 auto-credits, stays unchanged
  const pendingLegacyDoc = {
    id: 'cwtop_legacy_pending',
    uid: 'courier_legacy',
    amountFCFA: 2000,
    currency: 'XOF' as const,
    provider: 'fedapay' as const,
    status: 'pending' as const,
    internalReference: 'CW-LEG-PEND',
    providerTransactionId: '555001',
    createdAt: Date.now() - 40_000,
    updatedAt: Date.now() - 40_000,
  };
  await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/cwtop_legacy_pending`).set(pendingLegacyDoc);

  let httpCallCount = 0;
  const forbidHttp = async () => {
    httpCallCount += 1;
    throw new Error('Zero HTTP requests allowed for retired FedaPay archives');
  };

  const approvedRead = await verifyAndCreditCommissionTopup(db, {
    topupId: 'cwtop_legacy_approved',
    callerUid: 'courier_legacy',
    env: SASPAY_ENV,
    httpGet: forbidHttp,
  });
  assert.equal(approvedRead.ok, true);
  assert.equal(approvedRead.duplicate, true);
  assert.equal(approvedRead.topup?.provider, 'fedapay');
  assert.equal(approvedRead.topup?.amountFCFA, 3000);
  assert.equal(httpCallCount, 0);

  const pendingAttempt = await verifyAndCreditCommissionTopup(db, {
    topupId: 'cwtop_legacy_pending',
    callerUid: 'courier_legacy',
    env: SASPAY_ENV,
    httpGet: forbidHttp,
  });
  assert.equal(pendingAttempt.ok, false);
  assert.equal(pendingAttempt.status, 409);
  assert.equal(pendingAttempt.code, 'LEGACY_PROVIDER_RECONCILIATION_REQUIRED');
  assert.equal(httpCallCount, 0);

  // Reconciliation skips retired FedaPay record cleanly without external calls or auto-credit
  const legacyOnlyDb = new InMemoryFirestore();
  await legacyOnlyDb.doc('users/courier_legacy').set({
    uid: 'courier_legacy',
    role: 'livreur',
    email: 'legacy-courier@livralink.bj',
    commissionWalletBalanceFCFA: 500,
    commissionDebtFCFA: 0,
    commissionBlocked: false,
  });
  await legacyOnlyDb.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/cwtop_legacy_pending`).set(pendingLegacyDoc);

  const rec = await reconcilePendingCommissionTopups(legacyOnlyDb, {
    env: SASPAY_ENV,
    httpGet: forbidHttp,
  });
  assert.equal(rec.checked, 0);
  assert.equal(rec.approved, 0);
  assert.equal(rec.legacySkipped.length, 1);
  assert.equal(rec.legacySkipped[0].topupId, 'cwtop_legacy_pending');
  assert.equal(rec.legacySkipped[0].provider, 'fedapay');
  assert.equal(httpCallCount, 0);

  // Courier balance and persisted historical records remain completely untouched
  assert.equal((await db.doc('users/courier_legacy').get()).data()!.commissionWalletBalanceFCFA, 500);
  assert.equal((await legacyOnlyDb.doc('users/courier_legacy').get()).data()!.commissionWalletBalanceFCFA, 500);
  assert.deepEqual(
    (await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/cwtop_legacy_approved`).get()).data(),
    approvedLegacyDoc
  );
  assert.deepEqual(
    (await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/cwtop_legacy_pending`).get()).data(),
    pendingLegacyDoc
  );
  assert.deepEqual(
    (await legacyOnlyDb.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/cwtop_legacy_pending`).get()).data(),
    pendingLegacyDoc
  );

  // Summary & Admin overview expose read-only historical archive flags without mutating DB docs
  const summary = await getCourierCommissionWalletSummary(db, 'courier_legacy', SASPAY_ENV);
  const legacyInSummary = summary.topups.find((t: any) => t.id === 'cwtop_legacy_pending');
  assert.equal(legacyInSummary?.provider, 'fedapay');
  assert.equal(legacyInSummary?.legacyHistorical, true);
  assert.equal(legacyInSummary?.requiresManualReconciliation, true);

  const overview = await getAdminCommissionOverview(db, SASPAY_ENV);
  const legacyInAdmin = overview.recentTopups.find((t: any) => t.id === 'cwtop_legacy_pending');
  assert.equal(legacyInAdmin?.provider, 'fedapay');
  assert.equal(legacyInAdmin?.legacyHistorical, true);
  assert.equal(legacyInAdmin?.requiresManualReconciliation, true);
});

test('resolvePayoutProviderAdapter never treats HTTP 2xx pending/failed as succeeded and blocks retired FedaPay', async () => {
  const retiredEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    PAYOUT_PROVIDER_MODE: 'fedapay',
    MOBILE_MONEY_API_BASE_URL: 'https://api.fedapay.com/v1',
    MOBILE_MONEY_API_KEY: 'live_key_123',
    MOBILE_MONEY_WEBHOOK_SECRET: 'webhook_hmac_secret_123456',
  };
  const retiredAdapter = resolvePayoutProviderAdapter(retiredEnv, async () => {
    throw new Error('Must never call HTTP for retired FedaPay');
  });
  const retiredRes = await retiredAdapter({
    uid: 'u1',
    amount: 1000,
    operator: 'mtn',
    payoutPhone: '+22997001122',
    idempotencyKey: 'k0',
  });
  assert.equal(retiredRes.outcome, 'failed');
  assert.equal(retiredRes.isSimulatedProvider, false);

  const liveEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    PAYOUT_PROVIDER_MODE: 'wave',
    MOBILE_MONEY_API_BASE_URL: 'https://api.example-psp.test',
    MOBILE_MONEY_API_KEY: 'live_key_123',
    MOBILE_MONEY_WEBHOOK_SECRET: 'webhook_hmac_secret_123456',
  };

  const pendingAdapter = resolvePayoutProviderAdapter(liveEnv, async () =>
    new Response(JSON.stringify({ id: 'tx_1', status: 'pending' }), { status: 200 })
  );
  const pendingRes = await pendingAdapter({
    uid: 'u1',
    amount: 1000,
    operator: 'wave',
    payoutPhone: '+221770001122',
    idempotencyKey: 'k1',
  });
  assert.equal(pendingRes.outcome, 'uncertain');

  const failedAdapter = resolvePayoutProviderAdapter(liveEnv, async () =>
    new Response(JSON.stringify({ id: 'tx_2', status: 'failed' }), { status: 200 })
  );
  const failedRes = await failedAdapter({
    uid: 'u1',
    amount: 1000,
    operator: 'wave',
    payoutPhone: '+221770001122',
    idempotencyKey: 'k2',
  });
  assert.equal(failedRes.outcome, 'failed');

  const paidAdapter = resolvePayoutProviderAdapter(liveEnv, async () =>
    new Response(JSON.stringify({ id: 'tx_3', status: 'paid' }), { status: 200 })
  );
  const paidRes = await paidAdapter({
    uid: 'u1',
    amount: 1000,
    operator: 'wave',
    payoutPhone: '+221770001122',
    idempotencyKey: 'k3',
  });
  assert.equal(paidRes.outcome, 'succeeded');
});

test('Regression: verifyAndCreditCommissionTopup rejects missing/empty S2S currency (fail-closed XOF)', async () => {
  const db = new InMemoryFirestore();
  await db.doc('users/courier_curr_miss').set({
    uid: 'courier_curr_miss',
    role: 'livreur',
    email: 'curr-miss@livralink.bj',
    commissionWalletBalanceFCFA: 0,
    commissionDebtFCFA: 0,
    commissionBlocked: false,
  });

  const topupId = 'cwtop_missing_currency_1';
  await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/${topupId}`).set({
    id: topupId,
    uid: 'courier_curr_miss',
    amountFCFA: 2500,
    currency: 'XOF',
    provider: 'saspay',
    status: 'pending',
    internalReference: 'CW-MISS-CURR-1',
    providerTransactionId: 'sp_tx_missing_curr_1',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const anomalies: string[] = [];
  const res = await verifyAndCreditCommissionTopup(db, {
    topupId,
    callerUid: 'courier_curr_miss',
    env: SASPAY_ENV,
    onAnomaly: (type) => anomalies.push(type),
    httpGet: async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            id: 'sp_tx_missing_curr_1',
            status: 'APPROVED',
            amount: '2500.00',
            metadata: {
              operationType: 'commission_topup',
              topupId,
              courierUid: 'courier_curr_miss',
              internalReference: 'CW-MISS-CURR-1',
            },
          },
        }),
        { status: 200 }
      ),
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, 400);
  assert.equal(res.code, 'CURRENCY_MISMATCH');
  assert.equal(anomalies.includes('TOPUP_CURRENCY_MISMATCH'), true);
  const courierAfter = (await db.doc('users/courier_curr_miss').get()).data();
  assert.equal(courierAfter?.commissionWalletBalanceFCFA, 0);
  const topupAfter = (await db.doc(`${COMMISSION_COLLECTIONS.TOPUPS}/${topupId}`).get()).data();
  assert.equal(topupAfter?.status, 'pending');
});

