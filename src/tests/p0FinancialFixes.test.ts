import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  createP0SecurityService,
  P0CollectionRef,
  P0DocumentRef,
  P0DocumentSnapshot,
  P0FirestoreLike,
  P0Query,
  P0Transaction,
  P0WriteBatch,
} from '../server/p0Security';
import {
  executeIsolatedAdminValidationSuite,
  runDeliveryStepValidationTestSuite,
} from '../utils/deliveryValidationTests';
import {
  formatFCFA,
  normalizeFinanceSummary,
  safeFiniteNumber,
} from '../utils/financeSummaryNormalizer';
import {
  DEFAULT_COMMISSIONS_CONFIG,
  DEFAULT_COURIER_REMUNERATION_CONFIG,
  DEFAULT_EXTENDED_PRICING_CONFIG,
} from '../utils/pricingCalculator';

process.env.NODE_ENV = 'test';

const SHARED_HMAC_SECRET = 'livralink-p0-financial-test-secret-0123456789abcdef';

class IsolatedTransactionalMockDb implements P0FirestoreLike {
  public docs = new Map<string, Record<string, any>>();
  public writeLog: Array<{ op: 'set' | 'update' | 'delete'; path: string }> = [];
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

  private makeDocRef(docPath: string): P0DocumentRef {
    const self = this;
    const id = docPath.split('/').pop() || '';
    return {
      id,
      path: docPath,
      collection(subName: string) {
        return self.makeCollectionRef(`${docPath}/${subName}`);
      },
      async get() {
        return self.makeSnap(docPath, self.docs.get(docPath));
      },
      async set(data: Record<string, any>, options?: { merge?: boolean }) {
        self.writeLog.push({ op: 'set', path: docPath });
        const prev = self.docs.get(docPath);
        if (options?.merge && prev) {
          self.docs.set(docPath, { ...structuredClone(prev), ...structuredClone(data) });
        } else {
          self.docs.set(docPath, structuredClone(data));
        }
      },
      async update(data: Record<string, any>) {
        self.writeLog.push({ op: 'update', path: docPath });
        const prev = self.docs.get(docPath);
        if (!prev) throw new Error(`Document does not exist: ${docPath}`);
        self.docs.set(docPath, { ...structuredClone(prev), ...structuredClone(data) });
      },
      async delete() {
        self.writeLog.push({ op: 'delete', path: docPath });
        self.docs.delete(docPath);
      },
    };
  }

  private makeCollectionRef(basePath: string): P0CollectionRef & { get: () => Promise<{ forEach: (cb: (s: P0DocumentSnapshot) => void) => void; docs: P0DocumentSnapshot[]; empty: boolean }> } {
    const self = this;
    const buildQuery = (filters: Array<{ field: string; op: string; value: any }>, maxLimit?: number): P0Query => ({
      where(field: string, op: string, value: any) {
        return buildQuery([...filters, { field, op, value }], maxLimit);
      },
      limit(n: number) {
        return buildQuery(filters, n);
      },
      async get() {
        const prefix = `${basePath}/`;
        const matched: P0DocumentSnapshot[] = [];
        for (const [docPath, data] of self.docs.entries()) {
          if (!docPath.startsWith(prefix)) continue;
          const rest = docPath.slice(prefix.length);
          if (rest.includes('/')) continue;
          const passes = filters.every(({ field, op, value }) => {
            const v = data[field];
            if (op === '<') return typeof v === 'number' && v < value;
            if (op === '==') return v === value;
            return false;
          });
          if (passes) {
            matched.push(self.makeSnap(docPath, data));
            if (maxLimit && matched.length >= maxLimit) break;
          }
        }
        return { empty: matched.length === 0, docs: matched };
      },
    });

    return {
      doc(id: string) {
        return self.makeDocRef(`${basePath}/${id}`);
      },
      where(field: string, op: string, value: any) {
        return buildQuery([{ field, op, value }]);
      },
      limit(n: number) {
        return buildQuery([], n);
      },
      async get() {
        const res = await buildQuery([]).get();
        return {
          ...res,
          forEach: (cb: (s: P0DocumentSnapshot) => void) => res.docs.forEach(cb),
        };
      },
    };
  }

  collection(name: string) {
    return this.makeCollectionRef(name);
  }

  async runTransaction<T>(updateFunction: (tx: P0Transaction) => Promise<T>): Promise<T> {
    const exec = async () => {
      await Promise.resolve();
      const staging = new Map<string, Record<string, any> | null>();
      const tx: P0Transaction = {
        get: async (ref: P0DocumentRef) => {
          if (staging.has(ref.path)) {
            const staged = staging.get(ref.path);
            return this.makeSnap(ref.path, staged === null ? undefined : staged);
          }
          return this.makeSnap(ref.path, this.docs.get(ref.path));
        },
        set: (ref: P0DocumentRef, data: Record<string, any>, options?: { merge?: boolean }) => {
          const base = staging.has(ref.path) ? staging.get(ref.path) : this.docs.get(ref.path);
          if (options?.merge && base) {
            staging.set(ref.path, { ...structuredClone(base), ...structuredClone(data) });
          } else {
            staging.set(ref.path, structuredClone(data));
          }
        },
        update: (ref: P0DocumentRef, data: Record<string, any>) => {
          const base = staging.has(ref.path) ? staging.get(ref.path) : this.docs.get(ref.path);
          if (!base) throw new Error(`Transaction update failed: missing doc ${ref.path}`);
          staging.set(ref.path, { ...structuredClone(base), ...structuredClone(data) });
        },
        delete: (ref: P0DocumentRef) => {
          staging.set(ref.path, null);
        },
      };
      const result = await updateFunction(tx);
      for (const [docPath, val] of staging.entries()) {
        if (val === null) {
          this.writeLog.push({ op: 'delete', path: docPath });
          this.docs.delete(docPath);
        } else {
          this.writeLog.push({ op: 'set', path: docPath });
          this.docs.set(docPath, val);
        }
      }
      return result;
    };

    const next = this.txChain.then(exec, exec);
    this.txChain = next.catch(() => {});
    return next;
  }

  batch(): P0WriteBatch {
    const ops: Array<() => void> = [];
    return {
      set: (ref, data, options) => {
        ops.push(() => {
          const prev = this.docs.get(ref.path);
          this.docs.set(ref.path, options?.merge && prev ? { ...prev, ...data } : structuredClone(data));
        });
      },
      update: (ref, data) => {
        ops.push(() => {
          const prev = this.docs.get(ref.path);
          if (!prev) throw new Error(`Batch update failed: missing doc ${ref.path}`);
          this.docs.set(ref.path, { ...prev, ...data });
        });
      },
      delete: (ref) => {
        ops.push(() => {
          this.docs.delete(ref.path);
        });
      },
      commit: async () => {
        for (const op of ops) op();
      },
    };
  }
}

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

test('P0-1: POD completion atomically credits courier wallet from remunerationSnapshot, writes ledger, updates counters/availability, and prevents double credit', async (t) => {
  const validPhoto = '/api/pod/media?path=pod%2FLL-FIN-1%2Fphoto.jpg';
  const validSig = '/api/pod/media?path=pod%2FLL-FIN-1%2Fsig.png';

  await t.test('1 & 4. POD credits netCourierEarningFCFA (never itemValueCOD), creates wallet_transactions entry, increments counters, and releases courier online', async () => {
    const db = new IsolatedTransactionalMockDb();
    const svc = createP0SecurityService(db as any, {
      getSecretSalt: () => SHARED_HMAC_SECRET,
      now: () => 1_780_000_000_000,
    });

    await db.collection('users').doc('courier_fin_1').set({
      uid: 'courier_fin_1',
      role: 'livreur',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_course',
      isAvailable: false,
      walletBalanceFCFA: 2500,
      courierWalletBalanceFCFA: 2500,
      totalDeliveries: 4,
      completedDeliveries: 4,
    });

    await db.collection('deliveries').doc('LL-FIN-1').set({
      id: '#LL-FIN-1',
      merchantId: 'vendor_1',
      courierId: 'courier_fin_1',
      clientName: 'Awa Client',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      itemValueCOD: 50000, // MUST NEVER be credited to courier!
      deliveryFee: 1500,
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 1500,
        courierGrossEarningFCFA: 1200,
        platformCommissionFCFA: 300,
        netCourierEarningFCFA: 1200,
      },
    });
    await db.collection('deliveries').doc('LL-FIN-1').collection('private').doc('otp').set({
      otpCode: '4921',
      merchantId: 'vendor_1',
    });

    const vRes = await svc.verifyDeliveryPodOtp({
      cleanDocId: 'LL-FIN-1',
      callerUid: 'courier_fin_1',
      isAdmin: false,
      rawCode: '4921',
    });
    assert.equal(vRes.ok, true);
    if (!vRes.ok) return;

    const podRes = await svc.completeDeliveryPod({
      cleanDocId: 'LL-FIN-1',
      callerUid: 'courier_fin_1',
      isAdmin: false,
      podOtpToken: vRes.podOtpToken,
      photoUrl: validPhoto,
      signatureDataUrl: validSig,
      signedByName: 'Awa Client',
    });

    assert.equal(podRes.ok, true);
    if (!podRes.ok) return;

    assert.equal(podRes.walletCreditApplied, true);
    assert.equal(podRes.walletCreditAmountFCFA, 1200);
    assert.equal(podRes.walletBalanceAfterFCFA, 3700);
    assert.equal(podRes.courierReleasedOnline, true);

    const courierAfter = (await db.collection('users').doc('courier_fin_1').get()).data()!;
    assert.equal(courierAfter.courierWalletBalanceFCFA, 3700); // 2500 + 1200, NEVER +50000 COD or +1500 deliveryFee
    assert.equal(courierAfter.walletBalanceFCFA, 2500); // legacy untouched
    assert.equal(courierAfter.totalDeliveries, 5);
    assert.equal(courierAfter.completedDeliveries, 5);
    assert.equal(courierAfter.status, 'en_ligne');
    assert.equal(courierAfter.isAvailable, true);

    const delivAfter = (await db.collection('deliveries').doc('LL-FIN-1').get()).data()!;
    assert.equal(delivAfter.status, 'livree');
    assert.equal(delivAfter.walletCreditApplied, true);
    assert.equal(delivAfter.walletCreditAmountFCFA, 1200);

    const wtxAfter = (await db.collection('courier_wallet_transactions').doc('crwt_pod_LL-FIN-1').get()).data()!;
    assert.equal(wtxAfter.uid, 'courier_fin_1');
    assert.equal(wtxAfter.type, 'delivery_earning');
    assert.equal(wtxAfter.direction, 'credit');
    assert.equal(wtxAfter.amountFCFA, 1200);
    assert.equal(wtxAfter.balanceBefore, 2500);
    assert.equal(wtxAfter.balanceAfter, 3700);
    assert.equal(wtxAfter.orderDocId, 'LL-FIN-1');
    assert.equal(wtxAfter.idempotencyKey, 'pod_courier_credit_LL-FIN-1');
  });

  await t.test('2. Same delivery cannot be credited twice on sequential retry', async () => {
    const db = new IsolatedTransactionalMockDb();
    const svc = createP0SecurityService(db as any, {
      getSecretSalt: () => SHARED_HMAC_SECRET,
      now: () => 1_780_000_001_000,
    });

    await db.collection('users').doc('courier_retry').set({
      uid: 'courier_retry',
      role: 'livreur',
      isKycVerified: true,
      status: 'en_course',
      walletBalanceFCFA: 1000,
      courierWalletBalanceFCFA: 1000,
      totalDeliveries: 1,
    });
    await db.collection('deliveries').doc('LL-RETRY-1').set({
      id: '#LL-RETRY-1',
      merchantId: 'vendor_1',
      courierId: 'courier_retry',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      itemValueCOD: 30000,
      deliveryFee: 1000,
      remunerationSnapshot: { netCourierEarningFCFA: 850 },
    });
    await db.collection('deliveries').doc('LL-RETRY-1').collection('private').doc('otp').set({
      otpCode: '1122',
    });

    const first = await svc.completeDeliveryPod({
      cleanDocId: 'LL-RETRY-1',
      callerUid: 'courier_retry',
      isAdmin: false,
      otpCode: '1122',
      photoUrl: '/api/pod/media?path=pod%2FLL-RETRY-1%2Fp.jpg',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-RETRY-1%2Fs.png',
      signedByName: 'Client',
    });
    assert.equal(first.ok, true);

    const retry = await svc.completeDeliveryPod({
      cleanDocId: 'LL-RETRY-1',
      callerUid: 'courier_retry',
      isAdmin: false,
      otpCode: '1122',
      photoUrl: '/api/pod/media?path=pod%2FLL-RETRY-1%2Fp.jpg',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-RETRY-1%2Fs.png',
      signedByName: 'Client',
    });
    assert.equal(retry.ok, false);
    if (!retry.ok) assert.equal(retry.status, 409);

    const courierAfter = (await db.collection('users').doc('courier_retry').get()).data()!;
    assert.equal(courierAfter.courierWalletBalanceFCFA, 1850);
    assert.equal(courierAfter.totalDeliveries, 2);
  });

  await t.test('3. Two concurrent completeDeliveryPod calls cannot double credit courier wallet', async () => {
    const db = new IsolatedTransactionalMockDb();
    const instanceA = createP0SecurityService(db as any, {
      getSecretSalt: () => SHARED_HMAC_SECRET,
      now: () => 1_780_000_002_000,
    });
    const instanceB = createP0SecurityService(db as any, {
      getSecretSalt: () => SHARED_HMAC_SECRET,
      now: () => 1_780_000_002_050,
    });

    await db.collection('users').doc('courier_conc').set({
      uid: 'courier_conc',
      role: 'livreur',
      isKycVerified: true,
      status: 'en_course',
      walletBalanceFCFA: 500,
      courierWalletBalanceFCFA: 500,
      totalDeliveries: 0,
    });
    await db.collection('deliveries').doc('LL-CONC-1').set({
      id: '#LL-CONC-1',
      merchantId: 'vendor_1',
      courierId: 'courier_conc',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      itemValueCOD: 75000,
      deliveryFee: 2000,
      remunerationSnapshot: { netCourierEarningFCFA: 1700 },
    });
    await db.collection('deliveries').doc('LL-CONC-1').collection('private').doc('otp').set({
      otpCode: '5588',
    });

    const verify = await instanceA.verifyDeliveryPodOtp({
      cleanDocId: 'LL-CONC-1',
      callerUid: 'courier_conc',
      isAdmin: false,
      rawCode: '5588',
    });
    assert.equal(verify.ok, true);
    if (!verify.ok) return;

    const [r1, r2] = await Promise.all([
      instanceA.completeDeliveryPod({
        cleanDocId: 'LL-CONC-1',
        callerUid: 'courier_conc',
        isAdmin: false,
        podOtpToken: verify.podOtpToken,
        photoUrl: '/api/pod/media?path=pod%2FLL-CONC-1%2Fp.jpg',
        signatureDataUrl: '/api/pod/media?path=pod%2FLL-CONC-1%2Fs.png',
        signedByName: 'Client Conc',
      }),
      instanceB.completeDeliveryPod({
        cleanDocId: 'LL-CONC-1',
        callerUid: 'courier_conc',
        isAdmin: false,
        podOtpToken: verify.podOtpToken,
        photoUrl: '/api/pod/media?path=pod%2FLL-CONC-1%2Fp.jpg',
        signatureDataUrl: '/api/pod/media?path=pod%2FLL-CONC-1%2Fs.png',
        signedByName: 'Client Conc',
      }),
    ]);

    assert.equal([r1, r2].filter((r) => r.ok).length, 1);
    assert.equal([r1, r2].filter((r) => !r.ok).length, 1);

    const courierAfter = (await db.collection('users').doc('courier_conc').get()).data()!;
    assert.equal(courierAfter.courierWalletBalanceFCFA, 2200);
    assert.equal(courierAfter.totalDeliveries, 1);
  });

  await t.test('Courier remains unavailable if suspended, unverified KYC, offline, or still handling another active delivery', async () => {
    const db = new IsolatedTransactionalMockDb();
    const svc = createP0SecurityService(db as any, {
      getSecretSalt: () => SHARED_HMAC_SECRET,
      now: () => 1_780_000_003_000,
    });

    await db.collection('users').doc('courier_busy').set({
      uid: 'courier_busy',
      role: 'livreur',
      isKycVerified: true,
      status: 'en_course',
      isAvailable: false,
      walletBalanceFCFA: 0,
      courierWalletBalanceFCFA: 0,
      totalDeliveries: 2,
    });
    await db.collection('deliveries').doc('LL-DONE-1').set({
      id: '#LL-DONE-1',
      merchantId: 'vendor_1',
      courierId: 'courier_busy',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      deliveryFee: 1000,
      remunerationSnapshot: { netCourierEarningFCFA: 900 },
    });
    await db.collection('deliveries').doc('LL-ACTIVE-2').set({
      id: '#LL-ACTIVE-2',
      merchantId: 'vendor_1',
      courierId: 'courier_busy',
      status: 'en_cours',
      deliveryFee: 1000,
    });
    await db.collection('deliveries').doc('LL-DONE-1').collection('private').doc('otp').set({ otpCode: '3344' });

    const res = await svc.completeDeliveryPod({
      cleanDocId: 'LL-DONE-1',
      callerUid: 'courier_busy',
      isAdmin: false,
      otpCode: '3344',
      photoUrl: '/api/pod/media?path=pod%2FLL-DONE-1%2Fp.jpg',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-DONE-1%2Fs.png',
      signedByName: 'Client Busy',
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.courierReleasedOnline, false);

    const courierAfter = (await db.collection('users').doc('courier_busy').get()).data()!;
    assert.equal(courierAfter.courierWalletBalanceFCFA, 900);
    assert.equal(courierAfter.status, 'en_course');
    assert.equal(courierAfter.isAvailable, false);
  });

  await t.test('Missing remunerationSnapshot never blindly credits deliveryFee or itemValueCOD', async () => {
    const db = new IsolatedTransactionalMockDb();
    const svc = createP0SecurityService(db as any, {
      getSecretSalt: () => SHARED_HMAC_SECRET,
      now: () => 1_780_000_004_000,
    });

    await db.collection('users').doc('courier_nosnap').set({
      uid: 'courier_nosnap',
      role: 'livreur',
      isKycVerified: true,
      status: 'en_course',
      walletBalanceFCFA: 4000,
      totalDeliveries: 0,
    });
    await db.collection('deliveries').doc('LL-NOSNAP-1').set({
      id: '#LL-NOSNAP-1',
      merchantId: 'vendor_1',
      courierId: 'courier_nosnap',
      status: 'en_cours',
      itemValueCOD: 45000,
      deliveryFee: 2500,
    });
    await db.collection('deliveries').doc('LL-NOSNAP-1').collection('private').doc('otp').set({ otpCode: '7766' });

    const res = await svc.completeDeliveryPod({
      cleanDocId: 'LL-NOSNAP-1',
      callerUid: 'courier_nosnap',
      isAdmin: false,
      otpCode: '7766',
      photoUrl: '/api/pod/media?path=pod%2FLL-NOSNAP-1%2Fp.jpg',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-NOSNAP-1%2Fs.png',
      signedByName: 'Client',
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.walletCreditApplied, false);
    assert.equal(res.walletCreditAmountFCFA, 0);

    const courierAfter = (await db.collection('users').doc('courier_nosnap').get()).data()!;
    assert.equal(courierAfter.walletBalanceFCFA, 4000);
    assert.equal((await db.collection('wallet_transactions').doc('wtx_pod_LL-NOSNAP-1').get()).exists, false);
  });
});

test('P0-2: Admin validation suite is strictly isolated in memory and never triggers real mutations', async () => {
  const stepResults = await runDeliveryStepValidationTestSuite();
  assert.equal(stepResults.length, 5);
  assert.ok(stepResults.every((r) => r.passed));

  const suiteResults = await executeIsolatedAdminValidationSuite({
    couriersCount: 3,
    merchantsCount: 2,
    authorizedAdminEmails: ['pamphile.gbede@gmail.com'],
    allowExpressCreation: true,
    pricingConfig: DEFAULT_EXTENDED_PRICING_CONFIG,
    courierRemunerationConfig: DEFAULT_COURIER_REMUNERATION_CONFIG,
    commissionsConfig: DEFAULT_COMMISSIONS_CONFIG,
    isEmailAuthorizedAdmin: (email: string) => email.trim().toLowerCase() === 'pamphile.gbede@gmail.com',
  });

  assert.ok(suiteResults.length >= 10);
  assert.ok(suiteResults.every((r) => r.status === 'SUCCESS'));

  // Verify AppContext.tsx delegates runAdminValidationSuite purely to executeIsolatedAdminValidationSuite
  const appCtx = fs.readFileSync(path.join(process.cwd(), 'src/context/AppContext.tsx'), 'utf8');
  const suiteBlockMatch = appCtx.match(/const runAdminValidationSuite = async[\s\S]*?return executeIsolatedAdminValidationSuite[\s\S]*?\};/);
  assert.ok(suiteBlockMatch, 'runAdminValidationSuite must delegate cleanly to executeIsolatedAdminValidationSuite');
  assert.doesNotMatch(suiteBlockMatch[0], /adjustCourierWallet|approveKYC|createDelivery|addCourier|addMerchant|setPricingRules|updateFeatureFlag|impersonateMerchant/);
});

test('P0-4: firestore.indexes.json wallet_transactions index uses uid + createdAt (never userId)', () => {
  const indexes = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'firestore.indexes.json'), 'utf8'));
  const walletIndex = (indexes.indexes || []).find((idx: any) => idx.collectionGroup === 'wallet_transactions');
  assert.ok(walletIndex, 'wallet_transactions index must exist');
  assert.deepEqual(walletIndex.fields, [
    { fieldPath: 'uid', order: 'ASCENDING' },
    { fieldPath: 'createdAt', order: 'DESCENDING' },
  ]);
});

test('P0-5: Finance summary normalizer prevents undefined .toLocaleString() crashes and AdminPricingFinancePanel surfaces errors honestly', () => {
  assert.equal(safeFiniteNumber(undefined), 0);
  assert.equal(safeFiniteNumber(null), 0);
  assert.equal(safeFiniteNumber(Number.NaN), 0);
  assert.equal(formatFCFA(undefined), '0');
  assert.equal(formatFCFA(Number.NaN), '0');

  const normalized = normalizeFinanceSummary({
    success: true,
    kpis: {
      totalTurnoverCOD: 125000,
      totalDeliveryFees: 14500,
      totalPlatformCommissions: 2100,
      totalVendorCommissions: 900,
      totalCourierEarnings: 11500,
      totalRefundsFCFA: 500,
      deliveredCount: 8,
    },
    transactions: [
      { id: 'wtx_1', uid: 'c1', type: 'payout_debit', amountFCFA: 5000, createdAt: 1_780_000_000_000 },
      { id: 'wtx_2', uid: 'c1', type: 'delivery_earning', direction: 'credit', amountFCFA: 1200, note: 'POD', createdAtIso: '2026-11-26T00:00:00.000Z' },
    ],
  });

  assert.ok(normalized);
  assert.equal(normalized.kpis.totalTurnoverCOD, 125000);
  assert.equal(normalized.kpis.totalDeliveryFees, 14500);
  assert.equal(normalized.kpis.totalPlatformCommissions, 2100);
  assert.equal(normalized.kpis.totalVendorCommissions, 900);
  assert.equal(normalized.kpis.totalCourierEarnings, 11500);
  assert.equal(normalized.kpis.totalRefundsFCFA, 500);
  assert.equal(normalized.transactions.length, 2);
  assert.equal(normalized.transactions[0].direction, 'debit');
  assert.ok(normalized.transactions[0].createdAtIso.length > 0);
  assert.equal(normalized.transactions[1].direction, 'credit');

  const panelSource = fs.readFileSync(path.join(process.cwd(), 'src/components/admin/AdminPricingFinancePanel.tsx'), 'utf8');
  assert.match(panelSource, /financeError/);
  assert.doesNotMatch(panelSource, /turnoverCODFCFA\.toLocaleString/);
  assert.doesNotMatch(panelSource, /recentTransactions/);
});

test('P0-3 & P0-9: GET /api/admin/sync-overview performs zero Firestore writes & financial routes enforce RBAC (401/403)', async (t) => {
  const { baseUrl, close } = await startTestServer();
  const serverMod = await import('../../server');
  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await close();
  });

  await t.test('GET /api/admin/sync-overview executes zero Firestore writes', async () => {
    const spyDb = new IsolatedTransactionalMockDb();
    await spyDb.collection('users').doc('courier_real_1').set({
      uid: 'courier_real_1',
      role: 'livreur',
      fullName: 'Existing Courier',
    });
    spyDb.writeLog.length = 0;

    serverMod.setTokenVerifierForTests(async (tok) => {
      if (tok === 'admin-tok') {
        return { uid: 'admin_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      }
      throw new Error('Unauthorized');
    });
    serverMod.setFirestoreAdminForTests(spyDb);

    const res = await fetch(`${baseUrl}/api/admin/sync-overview`, {
      headers: { Authorization: 'Bearer admin-tok' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(spyDb.writeLog.length, 0, 'GET /api/admin/sync-overview must perform ZERO Firestore writes');

    // Also verify server.ts sync-overview route has no .set() call
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    const syncMatch = serverSrc.match(/app\.get\('\/api\/admin\/sync-overview'[\s\S]*?return res\.json\(/);
    assert.ok(syncMatch);
    assert.doesNotMatch(syncMatch[0], /activeDb\.[\s\S]{0,120}\.(set|update|delete)\(/);
  });

  await t.test('Financial endpoints reject unauthenticated (401) and non-admin/unauthorized (403) callers', async () => {
    serverMod.setTokenVerifierForTests(async (tok) => {
      if (tok === 'vendor-tok') {
        return { uid: 'vendor_unauth', email: 'vendor@livralink.bj', email_verified: true };
      }
      if (tok === 'courier-other-tok') {
        return { uid: 'courier_intruder', email: 'intruder@livralink.bj', email_verified: true };
      }
      throw new Error('Unauthorized');
    });

    const db = new IsolatedTransactionalMockDb();
    await db.collection('deliveries').doc('LL-FIN-SEC-1').set({
      id: '#LL-FIN-SEC-1',
      merchantId: 'vendor_unauth',
      courierId: 'courier_assigned_real',
      status: 'en_cours',
      remunerationSnapshot: { netCourierEarningFCFA: 1000 },
    });
    serverMod.setFirestoreAdminForTests(db);

    // 401 checks
    for (const reqSpec of [
      { method: 'GET', path: '/api/admin/finance/summary' },
      { method: 'POST', path: '/api/admin/wallet/adjust', body: { targetUid: 'courier_assigned_real', amount: 500, type: 'credit' } },
      { method: 'POST', path: '/api/admin/refunds', body: { targetUid: 'vendor_unauth', orderId: 'LL-FIN-SEC-1', amountFCFA: 500, reason: 'Test' } },
      { method: 'POST', path: '/api/deliveries/LL-FIN-SEC-1/complete-pod', body: { otpCode: '1234' } },
    ]) {
      const res = await fetch(`${baseUrl}${reqSpec.path}`, {
        method: reqSpec.method,
        headers: { 'Content-Type': 'application/json' },
        ...(reqSpec.body ? { body: JSON.stringify(reqSpec.body) } : {}),
      });
      assert.equal(res.status, 401, `${reqSpec.method} ${reqSpec.path} must return 401 when unauthenticated`);
    }

    // 403 checks for non-admin on admin financial routes
    for (const reqSpec of [
      { method: 'GET', path: '/api/admin/finance/summary' },
      { method: 'POST', path: '/api/admin/wallet/adjust', body: { targetUid: 'courier_assigned_real', amount: 500, type: 'credit' } },
      { method: 'POST', path: '/api/admin/refunds', body: { targetUid: 'vendor_unauth', orderId: 'LL-FIN-SEC-1', amountFCFA: 500, reason: 'Test' } },
    ]) {
      const res = await fetch(`${baseUrl}${reqSpec.path}`, {
        method: reqSpec.method,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer vendor-tok' },
        ...(reqSpec.body ? { body: JSON.stringify(reqSpec.body) } : {}),
      });
      assert.equal(res.status, 403, `${reqSpec.method} ${reqSpec.path} must return 403 for non-admin user`);
    }

    // 403 check for unassigned courier calling complete-pod
    const prevSalt = process.env.OTP_SECRET_SALT;
    process.env.OTP_SECRET_SALT = SHARED_HMAC_SECRET;
    try {
      const podForbidden = await fetch(`${baseUrl}/api/deliveries/LL-FIN-SEC-1/complete-pod`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer courier-other-tok' },
        body: JSON.stringify({
          otpCode: '1234',
          photoUrl: '/api/pod/media?path=pod%2FLL-FIN-SEC-1%2Fp.jpg',
          signatureDataUrl: '/api/pod/media?path=pod%2FLL-FIN-SEC-1%2Fs.png',
          signedByName: 'Intruder',
        }),
      });
      assert.equal(podForbidden.status, 403);
    } finally {
      if (prevSalt === undefined) delete process.env.OTP_SECRET_SALT;
      else process.env.OTP_SECRET_SALT = prevSalt;
    }
  });
});
