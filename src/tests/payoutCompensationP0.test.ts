process.env.NODE_ENV = 'test';

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  COLLECTIONS,
  createP0SecurityService,
  getPayoutIdempotencyDocId,
  type P0FirestoreLike,
  type PayoutStatusVerifier,
} from '../server/p0Security';
import {
  resolvePayoutProviderAdapter,
  resolvePayoutRequestReference,
  verifyPayoutStatusS2S,
} from '../server/mobileMoneyProvider';
import { buildProviderVerifyRequestPlan, extractProviderTransactionPayload } from '../server/mobileMoneyAdapters';
import { handleMobileMoneyWebhook } from '../server/paymentService';

const HMAC_SECRET = 'livralink-p0-phase1-test-secret-0123456789abcdef';
const WEBHOOK_SECRET = 'whsec_livralink_p0_phase1_test_0123456789';

class InMemoryTransactionalDb implements P0FirestoreLike {
  readonly docs = new Map<string, Record<string, any>>();
  private readonly versions = new Map<string, number>();
  beforeCommitWrite?: (path: string, data?: Record<string, any>) => void;

  constructor(initial: Record<string, Record<string, any>> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.docs.set(k, structuredClone(v));
      this.versions.set(k, 1);
    }
  }

  private bumpVersion(path: string) {
    this.versions.set(path, (this.versions.get(path) ?? 0) + 1);
  }

  private cloneDoc(path: string) {
    const val = this.docs.get(path);
    return val ? structuredClone(val) : undefined;
  }

  private makeDocRef(col: string, id: string): any {
    const fullPath = `${col}/${id}`;
    return {
      id,
      path: fullPath,
      collection: (sub: string) => this.collection(`${fullPath}/${sub}`),
      get: async () => {
        const data = this.cloneDoc(fullPath);
        return { exists: data !== undefined, id, data: () => data };
      },
      set: async (data: Record<string, any>, options?: { merge?: boolean }) => {
        if (options?.merge) {
          const prev = this.cloneDoc(fullPath) || {};
          this.docs.set(fullPath, { ...prev, ...structuredClone(data) });
        } else {
          this.docs.set(fullPath, structuredClone(data));
        }
        this.bumpVersion(fullPath);
      },
      update: async (patch: Record<string, any>) => {
        const prev = this.cloneDoc(fullPath);
        if (!prev) throw new Error(`Document not found for update: ${fullPath}`);
        this.docs.set(fullPath, { ...prev, ...structuredClone(patch) });
        this.bumpVersion(fullPath);
      },
      delete: async () => {
        this.docs.delete(fullPath);
        this.bumpVersion(fullPath);
      },
    };
  }

  private makeQuery(col: string, filters: Array<{ field: string; op: string; value: any }>, maxCount?: number): any {
    return {
      where: (field: string, op: string, value: any) =>
        this.makeQuery(col, [...filters, { field, op, value }], maxCount),
      limit: (n: number) => this.makeQuery(col, filters, n),
      get: async () => {
        const prefix = `${col}/`;
        const matches: Array<{ exists: boolean; id: string; data: () => Record<string, any> }> = [];
        for (const [k, v] of this.docs.entries()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          if (rest.includes('/')) continue;
          const ok = filters.every((f) => {
            if (f.op === '==') return v[f.field] === f.value;
            if (f.op === 'in' && Array.isArray(f.value)) return f.value.includes(v[f.field]);
            return true;
          });
          if (!ok) continue;
          const snapData = structuredClone(v);
          matches.push({ exists: true, id: rest, data: () => snapData });
          if (typeof maxCount === 'number' && matches.length >= maxCount) break;
        }
        return { empty: matches.length === 0, docs: matches };
      },
    };
  }

  collection(name: string): any {
    return {
      doc: (id: string) => this.makeDocRef(name, id),
      where: (field: string, op: string, value: any) => this.makeQuery(name, [{ field, op, value }]),
      limit: (n: number) => this.makeQuery(name, [], n),
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const maxAttempts = 8;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const readVersions = new Map<string, number>();
      const staged: Array<{ path: string; data?: Record<string, any>; apply: () => void }> = [];

      const tx = {
        get: async (ref: any) => {
          if (ref && typeof ref.get === 'function' && !ref.path) {
            return ref.get();
          }
          if (!readVersions.has(ref.path)) {
            readVersions.set(ref.path, this.versions.get(ref.path) ?? 0);
          }
          const data = this.cloneDoc(ref.path);
          return { exists: data !== undefined, id: ref.id, data: () => data };
        },
        set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => {
          staged.push({
            path: ref.path,
            data,
            apply: () => {
              if (options?.merge) {
                const prev = this.cloneDoc(ref.path) || {};
                this.docs.set(ref.path, { ...prev, ...structuredClone(data) });
              } else {
                this.docs.set(ref.path, structuredClone(data));
              }
              this.bumpVersion(ref.path);
            },
          });
        },
        update: (ref: any, patch: Record<string, any>) => {
          staged.push({
            path: ref.path,
            data: patch,
            apply: () => {
              const prev = this.cloneDoc(ref.path);
              if (!prev) throw new Error(`tx.update missing doc: ${ref.path}`);
              this.docs.set(ref.path, { ...prev, ...structuredClone(patch) });
              this.bumpVersion(ref.path);
            },
          });
        },
        delete: (ref: any) => {
          staged.push({
            path: ref.path,
            apply: () => {
              this.docs.delete(ref.path);
              this.bumpVersion(ref.path);
            },
          });
        },
      };

      const result = await fn(tx);

      // Optimistic Concurrency Control check across all read documents before committing
      let conflicted = false;
      for (const [path, expectedVersion] of readVersions.entries()) {
        if ((this.versions.get(path) ?? 0) !== expectedVersion) {
          conflicted = true;
          break;
        }
      }
      if (conflicted) {
        if (attempt === maxAttempts - 1) {
          const err: any = new Error('ABORTED: Firestore OCC contention limit exceeded');
          err.code = 10;
          throw err;
        }
        await new Promise((r) => setTimeout(r, 1 + attempt * 2));
        continue;
      }

      // Validate all staged writes BEFORE mutating any document (atomic rollback on error)
      if (this.beforeCommitWrite) {
        for (const op of staged) {
          this.beforeCommitWrite(op.path, op.data);
        }
      }

      for (const op of staged) {
        op.apply();
      }
      return result;
    }
    throw new Error('Unreachable OCC loop');
  }

  batch(): any {
    const ops: Array<() => void> = [];
    return {
      set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => {
        ops.push(() => {
          if (options?.merge) {
            const prev = this.cloneDoc(ref.path) || {};
            this.docs.set(ref.path, { ...prev, ...structuredClone(data) });
          } else {
            this.docs.set(ref.path, structuredClone(data));
          }
          this.bumpVersion(ref.path);
        });
      },
      update: (ref: any, patch: Record<string, any>) => {
        ops.push(() => {
          const prev = this.cloneDoc(ref.path);
          if (!prev) throw new Error(`batch.update missing doc: ${ref.path}`);
          this.docs.set(ref.path, { ...prev, ...structuredClone(patch) });
          this.bumpVersion(ref.path);
        });
      },
      delete: (ref: any) => {
        ops.push(() => {
          this.docs.delete(ref.path);
          this.bumpVersion(ref.path);
        });
      },
      commit: async () => {
        for (const op of ops) op();
      },
    };
  }
}

function signWavePayload(secret: string, rawBody: string, timestampSec: number): string {
  const sig = crypto.createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`, 'utf8').digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

function seedUncertainPayout(
  db: InMemoryTransactionalDb,
  opts: {
    uid: string;
    key: string;
    amount?: number;
    courierBalance?: number;
    legacyBalance?: number;
    status?: 'uncertain' | 'processing' | 'committed' | 'failed';
    providerMode?: string;
    providerReference?: string;
    providerRequestReference?: string;
    processingExpiresAt?: number;
    payoutPhone?: string;
    nowMs: number;
  }
) {
  const amount = opts.amount ?? 5000;
  const docId = getPayoutIdempotencyDocId(opts.uid, opts.key);
  const courierBal = opts.courierBalance ?? 10000;
  const legacyBal = opts.legacyBalance ?? 777;
  const status = opts.status ?? 'uncertain';

  db.docs.set(`users/${opts.uid}`, {
    uid: opts.uid,
    role: 'livreur',
    courierWalletBalanceFCFA: courierBal,
    walletBalanceFCFA: legacyBal,
  });
  db.docs.set(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`, {
    id: docId,
    uid: opts.uid,
    walletType: 'courier',
    idempotencyKey: opts.key,
    amount,
    reservedAmount: amount,
    balanceBefore: courierBal + amount,
    balanceAfter: courierBal,
    status,
    ...(opts.providerMode ? { providerMode: opts.providerMode } : {}),
    ...(opts.providerReference ? { providerReference: opts.providerReference } : {}),
    ...(opts.providerRequestReference ? { providerRequestReference: opts.providerRequestReference } : {}),
    ...(opts.processingExpiresAt !== undefined ? { processingExpiresAt: opts.processingExpiresAt } : {}),
    ...(opts.payoutPhone ? { payoutPhone: opts.payoutPhone } : {}),
    createdAt: opts.nowMs - 60_000,
    updatedAt: opts.nowMs - 60_000,
  });
  db.docs.set(`courier_wallet_transactions/wtx_${docId}`, {
    id: `wtx_${docId}`,
    uid: opts.uid,
    walletType: 'courier',
    idempotencyDocId: docId,
    idempotencyKey: opts.key,
    type: 'payout_debit',
    direction: 'debit',
    amountFCFA: amount,
    balanceBefore: courierBal + amount,
    balanceAfter: courierBal,
    currency: 'XOF',
    status,
    createdAt: opts.nowMs - 60_000,
  });
  if (status === 'uncertain' || status === 'processing') {
    db.docs.set(`${COLLECTIONS.PAYOUT_USER_LOCKS}/${opts.uid}`, {
      uid: opts.uid,
      walletType: 'courier',
      activeDocKeyId: docId,
      idempotencyKey: opts.key,
      amount,
      status,
      updatedAt: opts.nowMs - 60_000,
    });
  }
  return docId;
}

test('Phase 1 P0 (1-8, 12, 15, 16): Compensation strictly requires S2S definitive failure and protects ledger/wallet invariants', async (t) => {
  const nowMs = Date.UTC(2026, 11, 29, 10, 0, 0);

  const runBlockedCase = async (
    label: string,
    verifier: PayoutStatusVerifier,
    expectedStatus: number,
    expectedCode: string,
    expectAnomalyPrefix?: string
  ) => {
    await t.test(label, async () => {
      const db = new InMemoryTransactionalDb();
      const docId = seedUncertainPayout(db, {
        uid: 'c_p0',
        key: 'k_p0',
        amount: 5000,
        courierBalance: 10000,
        legacyBalance: 777,
        providerMode: 'mtn_momo',
        providerReference: '11111111-2222-4333-8444-555555555555',
        nowMs,
      });
      const svc = createP0SecurityService(db, {
        getSecretSalt: () => HMAC_SECRET,
        now: () => nowMs,
        verifyPayoutStatus: verifier,
      });

      const res = await svc.reconcileWalletPayout({
        adminUid: 'admin_1',
        targetUid: 'c_p0',
        idempotencyKey: 'k_p0',
        resolution: 'compensate_failed',
        reason: 'L’opérateur a dit que ça avait échoué au téléphone',
      });

      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, expectedStatus);
        assert.equal(res.code, expectedCode);
      }
      assert.equal(db.docs.get('users/c_p0')?.courierWalletBalanceFCFA, 10000);
      assert.equal(db.docs.get('users/c_p0')?.walletBalanceFCFA, 777);
      assert.equal(db.docs.get(`courier_wallet_transactions/wrev_${docId}`), undefined);
      assert.ok(db.docs.get(`${COLLECTIONS.PAYOUT_USER_LOCKS}/c_p0`));
      assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.status, 'uncertain');

      if (expectAnomalyPrefix) {
        const hasAnom = Array.from(db.docs.keys()).some((k) =>
          k.startsWith(`${COLLECTIONS.FINANCIAL_ANOMALIES}/${expectAnomalyPrefix}`)
        );
        assert.equal(hasAnom, true, `Expected anomaly starting with ${expectAnomalyPrefix}`);
      }
    });
  };

  await runBlockedCase(
    '1. unknown status refuses compensation',
    async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'unknown',
      rawStatus: 'weird_custom_state',
      definitiveFailure: false,
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    409,
    'EXTERNAL_STATUS_UNKNOWN'
  );

  await runBlockedCase(
    '2. pending status refuses compensation',
    async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'pending',
      rawStatus: 'PENDING',
      definitiveFailure: false,
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    409,
    'PAYOUT_STILL_PENDING'
  );

  await runBlockedCase(
    '3. S2S timeout refuses compensation and preserves lock',
    async () => {
      throw new DOMException('The operation timed out', 'TimeoutError');
    },
    503,
    'EXTERNAL_STATUS_UNKNOWN'
  );

  await runBlockedCase(
    '4. S2S HTTP 500 refuses compensation and preserves lock',
    async (req) => ({
      verified: false,
      providerMode: req.providerMode,
      status: 'unknown',
      httpStatus: 500,
      checkedAt: nowMs,
      statusSource: 'psp_s2s_error',
      error: 'HTTP 500',
    }),
    503,
    'EXTERNAL_STATUS_UNKNOWN'
  );

  await runBlockedCase(
    '5. amount mismatch refuses compensation and persists anomaly',
    async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'failed',
      rawStatus: 'failed',
      definitiveFailure: true,
      amountFCFA: 4999,
      currency: 'XOF',
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    422,
    'PAYOUT_S2S_AMOUNT_MISMATCH',
    'anom_payout_s2s_mismatch_'
  );

  await runBlockedCase(
    '6. currency mismatch refuses compensation and persists anomaly',
    async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'failed',
      rawStatus: 'failed',
      definitiveFailure: true,
      amountFCFA: 5000,
      currency: 'EUR',
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    422,
    'PAYOUT_S2S_CURRENCY_MISMATCH',
    'anom_payout_s2s_mismatch_'
  );

  await runBlockedCase(
    '7. succeeded external status refuses compensation and persists conflict anomaly',
    async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'succeeded',
      rawStatus: 'SUCCESSFUL',
      definitiveFailure: false,
      amountFCFA: 5000,
      currency: 'XOF',
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    409,
    'PAYOUT_ALREADY_SUCCEEDED_EXTERNAL',
    'anom_payout_s2s_conflict_'
  );

  await t.test('8a. ambiguous status (rejected/cancelled) is NOT treated as definitive failure', async () => {
    const parsedRejected = extractProviderTransactionPayload('mtn_momo', { status: 'REJECTED', amount: '5000', currency: 'XOF' });
    assert.equal(parsedRejected.payoutStatus, 'failed');
    assert.equal(parsedRejected.isDefinitiveFailure, false);

    const parsedEmpty = extractProviderTransactionPayload('mtn_momo', { amount: '5000', currency: 'XOF' });
    assert.equal(parsedEmpty.payoutStatus, 'unknown');
    assert.equal(parsedEmpty.status, 'unknown');
    assert.equal(parsedEmpty.isDefinitiveFailure, false);

    const db = new InMemoryTransactionalDb();
    seedUncertainPayout(db, {
      uid: 'c_amb',
      key: 'k_amb',
      providerMode: 'mtn_momo',
      providerReference: '11111111-2222-4333-8444-666666666666',
      nowMs,
    });
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: async (req) => ({
        verified: true,
        providerMode: req.providerMode,
        providerReference: req.providerReference,
        status: 'failed',
        rawStatus: 'rejected',
        definitiveFailure: false,
        amountFCFA: 5000,
        currency: 'XOF',
        checkedAt: nowMs,
        statusSource: 'psp_s2s_verified',
      }),
    });
    const res = await svc.reconcileWalletPayout({
      adminUid: 'admin_1',
      targetUid: 'c_amb',
      idempotencyKey: 'k_amb',
      resolution: 'compensate_failed',
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, 'EXTERNAL_STATUS_UNKNOWN');
  });

  await t.test('8b, 15, 16. verified definitive failed allows strictly one atomic compensation under concurrency and preserves walletBalanceFCFA', async () => {
    const db = new InMemoryTransactionalDb();
    const docId = seedUncertainPayout(db, {
      uid: 'c_ok',
      key: 'k_ok',
      amount: 5000,
      courierBalance: 10000,
      legacyBalance: 777,
      providerMode: 'mtn_momo',
      providerReference: '11111111-2222-4333-8444-777777777777',
      payoutPhone: '+2290197000001',
      nowMs,
    });

    const svc = createP0SecurityService(db, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: async (req) => ({
        verified: true,
        providerMode: req.providerMode,
        providerReference: req.providerReference,
        status: 'failed',
        rawStatus: 'failed',
        definitiveFailure: true,
        amountFCFA: 5000,
        currency: 'XOF',
        beneficiaryPhone: '+2290197000001',
        checkedAt: nowMs,
        statusSource: 'psp_s2s_verified',
      }),
    });

    const [r1, r2] = await Promise.all([
      svc.reconcileWalletPayout({
        adminUid: 'admin_1',
        targetUid: 'c_ok',
        idempotencyKey: 'k_ok',
        resolution: 'compensate_failed',
      }),
      svc.reconcileWalletPayout({
        adminUid: 'admin_2',
        targetUid: 'c_ok',
        idempotencyKey: 'k_ok',
        resolution: 'compensate_failed',
      }),
    ]);

    assert.equal([r1, r2].filter((r) => r.ok).length, 1);
    assert.equal([r1, r2].filter((r) => !r.ok).length, 1);
    assert.equal(db.docs.get('users/c_ok')?.courierWalletBalanceFCFA, 15000);
    assert.equal(db.docs.get('users/c_ok')?.walletBalanceFCFA, 777);
    assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_USER_LOCKS}/c_ok`), undefined);
    const revDocs = Array.from(db.docs.keys()).filter((k) => k === `courier_wallet_transactions/wrev_${docId}`);
    assert.equal(revDocs.length, 1);
    assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.providerStatus, 'failed');
    assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.providerStatusSource, 'psp_s2s_verified');
  });

  await t.test('12. expired processing lease never unlocks or retries automatically', async () => {
    const db = new InMemoryTransactionalDb();
    seedUncertainPayout(db, {
      uid: 'c_exp',
      key: 'k_exp',
      status: 'processing',
      processingExpiresAt: nowMs - 10_000,
      nowMs,
    });
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
    });
    const retry = await svc.commitWalletPayout({
      callerUid: 'c_exp',
      idempotencyKey: 'k_exp',
      amount: 5000,
    });
    assert.equal(retry.ok, false);
    if (!retry.ok) {
      assert.equal(retry.status, 409);
      assert.equal(retry.code, 'UNCERTAIN_REQUIRES_STATUS_CHECK');
    }
    assert.ok(db.docs.get(`${COLLECTIONS.PAYOUT_USER_LOCKS}/c_exp`));
    assert.equal(db.docs.get('users/c_exp')?.courierWalletBalanceFCFA, 10000);
  });
});

test('Phase 1 P0 (9, 10, 11): MTN MoMo HTTP 202 X-Reference-Id persisted pre-call & on uncertain; SasPay/Kkiapay payout lookup strictly blocked', async () => {
  const nowMs = Date.UTC(2026, 11, 29, 11, 0, 0);

  // 10. SasPay payout verify refuses fallback to pay-in endpoint
  assert.throws(
    () =>
      buildProviderVerifyRequestPlan({
        mode: 'saspay',
        baseUrl: 'https://sandbox.saspay.me',
        apiKey: 'sas-key',
        providerReference: 'pay_123',
        resourceType: 'payout',
      }),
    (err: any) => err?.code === 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED'
  );
  let sasCalled = false;
  const sasVerify = await verifyPayoutStatusS2S(
    {
      uid: 'u1',
      idempotencyKey: 'k1',
      payoutDocId: 'd1',
      providerMode: 'saspay',
      providerReference: 'pay_123',
      expectedAmountFCFA: 5000,
      expectedCurrency: 'XOF',
    },
    {
      env: { MOBILE_MONEY_API_BASE_URL: 'https://sandbox.saspay.me', MOBILE_MONEY_API_KEY: 'sas-key' },
      httpGet: async () => {
        sasCalled = true;
        throw new Error('Should never call pay-in endpoint for payout');
      },
    }
  );
  assert.equal(sasVerify.verified, false);
  assert.equal(sasVerify.code, 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED');
  assert.equal(sasCalled, false);

  // 11. Kkiapay payout verify refuses fallback to pay-in endpoint
  assert.throws(
    () =>
      buildProviderVerifyRequestPlan({
        mode: 'kkiapay',
        baseUrl: 'https://api-sandbox.kkiapay.me',
        apiKey: 'kk-key',
        providerReference: 'tx_123',
        resourceType: 'payout',
      }),
    (err: any) => err?.code === 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED'
  );
  let kkCalled = false;
  const kkVerify = await verifyPayoutStatusS2S(
    {
      uid: 'u1',
      idempotencyKey: 'k1',
      payoutDocId: 'd1',
      providerMode: 'kkiapay',
      providerReference: 'tx_123',
      expectedAmountFCFA: 5000,
      expectedCurrency: 'XOF',
    },
    {
      env: { MOBILE_MONEY_API_BASE_URL: 'https://api-sandbox.kkiapay.me', MOBILE_MONEY_API_KEY: 'kk-key' },
      httpPost: async () => {
        kkCalled = true;
        throw new Error('Should never call Kkiapay pay-in endpoint for payout');
      },
    }
  );
  assert.equal(kkVerify.verified, false);
  assert.equal(kkVerify.code, 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED');
  assert.equal(kkCalled, false);

  // 9. MTN MoMo HTTP 202 persists X-Reference-Id BEFORE external call AND on uncertain outcome
  const db = new InMemoryTransactionalDb({
    'users/c_momo': {
      uid: 'c_momo',
      role: 'livreur',
      courierWalletBalanceFCFA: 10000,
      walletBalanceFCFA: 777,
      regularizationDebtFCFA: 0,
      regularizationBlocked: false,
      commissionDebtFCFA: 0,
      commissionBlocked: false,
    },
    'psp_settlement_tracking/stl_ord_ord_m1': {
      id: 'stl_ord_ord_m1',
      orderDocId: 'ord_m1',
      settlementStatus: 'settled',
      withdrawableEligible: true,
      netSettledAmountFCFA: 10000,
      grossAmountFCFA: 10000,
    },
    'courier_wallet_transactions/cwt_pod_ord_m1': {
      id: 'cwt_pod_ord_m1',
      uid: 'c_momo',
      orderDocId: 'ord_m1',
      type: 'delivery_earning',
      direction: 'credit',
      amountFCFA: 10000,
      status: 'committed',
      createdAt: nowMs - 1000,
    },
  });

  const momoEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    PAYOUT_PROVIDER_MODE: 'mtn_momo',
    MOBILE_MONEY_API_BASE_URL: 'https://sandbox.momodeveloper.mtn.com',
    MOBILE_MONEY_API_KEY: 'momo-token',
    MOBILE_MONEY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    MTN_MOMO_SUBSCRIPTION_KEY: 'momo-sub-key',
    MTN_MOMO_TARGET_ENVIRONMENT: 'sandbox',
  };

  let preCallRef: string | undefined;
  let sentXRefId: string | undefined;
  const docId = getPayoutIdempotencyDocId('c_momo', 'k_momo_202');

  const momoAdapter = resolvePayoutProviderAdapter(momoEnv, async (_url, init) => {
    preCallRef = db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.providerReference;
    sentXRefId = (init?.headers as Record<string, string>)?.['X-Reference-Id'];
    return {
      ok: true,
      status: 202,
      json: async () => ({}),
      text: async () => '',
    } as any;
  });

  const svc = createP0SecurityService(db, {
    getSecretSalt: () => HMAC_SECRET,
    now: () => nowMs,
    payoutProviderMode: 'mtn_momo',
    payoutRequestReferenceFactory: (req) => resolvePayoutRequestReference('mtn_momo', req),
    payoutProvider: momoAdapter,
  });

  const verified = await svc.verifyWalletPayoutIdempotency({
    callerUid: 'c_momo',
    idempotencyKey: 'k_momo_202',
    amount: 4000,
    walletType: 'courier',
  });
  assert.equal(verified.ok, true);

  const commitRes = await svc.commitWalletPayout({
    callerUid: 'c_momo',
    idempotencyKey: 'k_momo_202',
    amount: 4000,
    operator: 'mtn_momo',
    payoutPhone: '+2290197000002',
  });
  assert.equal(commitRes.ok, false);
  if (!commitRes.ok) assert.equal(commitRes.status, 202);

  const expectedRef = resolvePayoutRequestReference('mtn_momo', {
    uid: 'c_momo',
    amount: 4000,
    idempotencyKey: 'k_momo_202',
  });
  assert.ok(expectedRef);
  assert.equal(preCallRef, expectedRef);
  assert.equal(sentXRefId, expectedRef);
  const savedDoc = db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`);
  assert.equal(savedDoc?.status, 'uncertain');
  assert.equal(savedDoc?.providerMode, 'mtn_momo');
  assert.equal(savedDoc?.providerReference, expectedRef);
  assert.equal(savedDoc?.providerRequestReference, expectedRef);
  assert.equal(savedDoc?.providerStatus, 'pending');
  assert.equal(db.docs.get('users/c_momo')?.walletBalanceFCFA, 777);
});

test('Phase 1 P0 (13, 14, 17 + symmetric webhook S2S): Late contradictions and invalid signatures persist deterministic anomalies without mutating balances', async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const db = new InMemoryTransactionalDb();

  const failedDocId = seedUncertainPayout(db, {
    uid: 'c_late_ok',
    key: 'k_late_ok',
    amount: 3000,
    courierBalance: 13000,
    legacyBalance: 777,
    status: 'failed',
    providerMode: 'wave',
    providerReference: 'wave_ref_late_ok',
    nowMs,
  });
  const committedDocId = seedUncertainPayout(db, {
    uid: 'c_late_fail',
    key: 'k_late_fail',
    amount: 3000,
    courierBalance: 7000,
    legacyBalance: 777,
    status: 'committed',
    providerMode: 'wave',
    providerReference: 'wave_ref_late_fail',
    nowMs,
  });
  const activeDocId = seedUncertainPayout(db, {
    uid: 'c_sym',
    key: 'k_sym',
    amount: 3000,
    courierBalance: 7000,
    legacyBalance: 777,
    status: 'uncertain',
    providerMode: 'wave',
    providerReference: 'wave_ref_sym',
    nowMs,
  });

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    PAYOUT_PROVIDER_MODE: 'wave',
    MOBILE_MONEY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    MOBILE_MONEY_API_BASE_URL: 'https://api.wave.com',
    MOBILE_MONEY_API_KEY: 'wave-api-key',
  };

  // 13. Late succeeded webhook after compensation (failed)
  const lateOkBody = JSON.stringify({
    eventId: 'evt_late_ok_1',
    event: 'payout.succeeded',
    data: {
      uid: 'c_late_ok',
      payoutIdempotencyKey: 'k_late_ok',
      providerReference: 'wave_ref_late_ok',
      amountFCFA: 3000,
      currency: 'XOF',
      status: 'succeeded',
    },
  });
  const lateOkRes = await handleMobileMoneyWebhook(db, {
    rawBody: Buffer.from(lateOkBody),
    headers: { 'wave-signature': signWavePayload(WEBHOOK_SECRET, lateOkBody, nowSec) },
    env,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'succeeded', amount: 3000, currency: 'XOF', id: 'wave_ref_late_ok' }),
      text: async () => JSON.stringify({ status: 'succeeded' }),
    }) as any,
  });
  assert.equal(lateOkRes.ok, true);
  assert.equal(db.docs.get('users/c_late_ok')?.courierWalletBalanceFCFA, 13000);
  assert.equal(db.docs.get('users/c_late_ok')?.walletBalanceFCFA, 777);
  assert.equal(
    db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_late_success_${failedDocId}`)?.code,
    'LATE_SUCCESS_AFTER_COMPENSATION'
  );

  // 14. Late failed webhook after committed
  const lateFailBody = JSON.stringify({
    eventId: 'evt_late_fail_1',
    event: 'payout.failed',
    data: {
      uid: 'c_late_fail',
      payoutIdempotencyKey: 'k_late_fail',
      providerReference: 'wave_ref_late_fail',
      amountFCFA: 3000,
      currency: 'XOF',
      status: 'failed',
    },
  });
  const lateFailRes = await handleMobileMoneyWebhook(db, {
    rawBody: Buffer.from(lateFailBody),
    headers: { 'wave-signature': signWavePayload(WEBHOOK_SECRET, lateFailBody, nowSec) },
    env,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'failed', amount: 3000, currency: 'XOF', id: 'wave_ref_late_fail' }),
      text: async () => JSON.stringify({ status: 'failed' }),
    }) as any,
  });
  assert.equal(lateFailRes.ok, true);
  assert.equal(db.docs.get('users/c_late_fail')?.courierWalletBalanceFCFA, 7000);
  assert.equal(db.docs.get('users/c_late_fail')?.walletBalanceFCFA, 777);
  assert.equal(
    db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_late_failure_${committedDocId}`)?.code,
    'LATE_FAILURE_AFTER_COMMIT'
  );

  // Symmetric S2S check on payout.failed webhook: S2S says 'succeeded' -> rejected 422 + anomaly persisted
  const symBody = JSON.stringify({
    eventId: 'evt_sym_1',
    event: 'payout.failed',
    data: {
      uid: 'c_sym',
      payoutIdempotencyKey: 'k_sym',
      providerReference: 'wave_ref_sym',
      amountFCFA: 3000,
      currency: 'XOF',
      status: 'failed',
    },
  });
  const symRes = await handleMobileMoneyWebhook(db, {
    rawBody: Buffer.from(symBody),
    headers: { 'wave-signature': signWavePayload(WEBHOOK_SECRET, symBody, nowSec) },
    env,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'succeeded', amount: 3000, currency: 'XOF', id: 'wave_ref_sym' }),
      text: async () => JSON.stringify({ status: 'succeeded' }),
    }) as any,
  });
  assert.equal(symRes.ok, false);
  assert.equal(symRes.status, 422);
  assert.equal(symRes.code, 'S2S_STATUS_NOT_FAILED');
  assert.equal(db.docs.get('users/c_sym')?.courierWalletBalanceFCFA, 7000);
  assert.equal(
    db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_payout_s2s_conflict_${activeDocId}`)?.code,
    'WEBHOOK_S2S_STATUS_CONFLICT'
  );

  // 17. Badly signed webhook -> 401, no mutation, throttled WEBHOOK_SIGNATURE_INVALID persisted
  const badSigRes = await handleMobileMoneyWebhook(db, {
    rawBody: Buffer.from(lateOkBody),
    headers: { 'wave-signature': `t=${nowSec},v1=${'0'.repeat(64)}` },
    env,
    nowMs,
  });
  assert.equal(badSigRes.ok, false);
  assert.equal(badSigRes.status, 401);
  assert.equal(badSigRes.code, 'INVALID_WEBHOOK_SIGNATURE');
  const sigAnomalies = Array.from(db.docs.entries()).filter(
    ([k, v]) => k.startsWith(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_wh_sig_`) && v.code === 'WEBHOOK_SIGNATURE_INVALID'
  );
  assert.equal(sigAnomalies.length, 1);
});

test('Phase 1 P0 HTTP: reconcile-payout blocks client-supplied external status and /api/admin/finance/anomalies enforces RBAC', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const db = new InMemoryTransactionalDb({
    [`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_test_1`]: {
      id: 'anom_test_1',
      category: 'payout_webhook',
      code: 'LATE_SUCCESS_AFTER_COMPENSATION',
      severity: 'critical',
      providerMode: 'wave',
      providerReference: 'wave_ref_1',
      recordedAt: 1_750_000_000_000,
      recordedAtIso: '2026-12-29T10:00:00.000Z',
    },
  });

  serverMod.setFirestoreAdminForTests(db as any);
  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'admin-tok') return { uid: 'admin_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    if (tok === 'user-tok') return { uid: 'user_1', email: 'user@livralink.bj', email_verified: true };
    throw new Error('Unauthorized');
  });

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // Forbidden client fields rejected with 400 CLIENT_EXTERNAL_STATUS_FORBIDDEN
  const clientRes = await fetch(`${baseUrl}/api/admin/wallet/reconcile-payout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'c_1',
      idempotencyKey: 'k_1',
      resolution: 'compensate_failed',
      observedStatus: 'failed',
      skipVerification: true,
    }),
  });
  assert.equal(clientRes.status, 400);
  assert.equal((await clientRes.json()).code, 'CLIENT_EXTERNAL_STATUS_FORBIDDEN');

  // Client-supplied providerReference is also strictly forbidden on confirm_succeeded
  const clientRefRes = await fetch(`${baseUrl}/api/admin/wallet/reconcile-payout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
    body: JSON.stringify({
      targetUid: 'c_1',
      idempotencyKey: 'k_1',
      resolution: 'confirm_succeeded',
      providerReference: 'ADMIN_RECON_SPOOF_123',
    }),
  });
  assert.equal(clientRefRes.status, 400);
  assert.equal((await clientRefRes.json()).code, 'CLIENT_EXTERNAL_STATUS_FORBIDDEN');

  // Non-admin blocked from reading financial_anomalies
  const userAnomRes = await fetch(`${baseUrl}/api/admin/finance/anomalies`, {
    headers: { Authorization: 'Bearer user-tok' },
  });
  assert.equal(userAnomRes.status, 403);

  // Admin can read financial_anomalies (read-only)
  const adminAnomRes = await fetch(`${baseUrl}/api/admin/finance/anomalies`, {
    headers: { Authorization: 'Bearer admin-tok' },
  });
  assert.equal(adminAnomRes.status, 200);
  const adminAnomBody = await adminAnomRes.json();
  assert.equal(adminAnomBody.success, true);
  assert.equal(adminAnomBody.anomalies.length, 1);
  assert.equal(adminAnomBody.anomalies[0].code, 'LATE_SUCCESS_AFTER_COMPENSATION');
});

test('Phase 1B (1-8): Webhook S2S fail-closed sur definitiveFailure, références, montant/devise et Wave sans config S2S', async (t) => {
  const nowMs = Date.UTC(2026, 11, 29, 13, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const waveEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    PAYOUT_PROVIDER_MODE: 'wave',
    MOBILE_MONEY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    MOBILE_MONEY_API_BASE_URL: 'https://api.wave.com',
    MOBILE_MONEY_API_KEY: 'wave-api-key',
  };

  const makeFailedWebhook = (uid: string, key: string, ref: string, amountFCFA = 4000, currency = 'XOF') => {
    const body = JSON.stringify({
      eventId: `evt_${uid}_${key}`,
      event: 'payout.failed',
      data: {
        uid,
        payoutIdempotencyKey: key,
        providerReference: ref,
        amountFCFA,
        currency,
        status: 'failed',
      },
    });
    return {
      body,
      headers: { 'wave-signature': signWavePayload(WEBHOOK_SECRET, body, nowSec) },
    };
  };

  await t.test('1. Webhook failed avec definitiveFailure: true est accepté et compense une seule fois', async () => {
    const db = new InMemoryTransactionalDb();
    const docId = seedUncertainPayout(db, {
      uid: 'c_1b_ok',
      key: 'k_1b_ok',
      amount: 4000,
      courierBalance: 8000,
      legacyBalance: 777,
      providerMode: 'wave',
      providerReference: 'wave_1b_ok',
      nowMs,
    });
    const { body, headers } = makeFailedWebhook('c_1b_ok', 'k_1b_ok', 'wave_1b_ok', 4000);
    const res = await handleMobileMoneyWebhook(db, {
      rawBody: Buffer.from(body),
      headers,
      env: waveEnv,
      nowMs,
      verifyPayoutStatusForTests: async () => ({
        verified: true,
        providerMode: 'wave',
        providerReference: 'wave_1b_ok',
        status: 'failed',
        payoutStatus: 'failed',
        definitiveFailure: true,
        rawStatus: 'failed',
        amountFCFA: 4000,
        currency: 'XOF',
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(db.docs.get('users/c_1b_ok')?.courierWalletBalanceFCFA, 12000);
    assert.equal(db.docs.get('users/c_1b_ok')?.walletBalanceFCFA, 777);
    assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.status, 'failed');
    assert.ok(db.docs.get(`courier_wallet_transactions/wrev_${docId}`));
  });

  const runRejectedFailedCase = async (
    title: string,
    uid: string,
    verifierResult: Record<string, any>,
    expectedCode: string,
    expectedAnomalyCode: string,
    anomPrefix = 'anom_payout_s2s_conflict_'
  ) => {
    await t.test(title, async () => {
      const db = new InMemoryTransactionalDb();
      const docId = seedUncertainPayout(db, {
        uid,
        key: `k_${uid}`,
        amount: 4000,
        courierBalance: 8000,
        legacyBalance: 777,
        providerMode: 'wave',
        providerReference: `ref_${uid}`,
        nowMs,
      });
      const { body, headers } = makeFailedWebhook(uid, `k_${uid}`, `ref_${uid}`, 4000);
      const res = await handleMobileMoneyWebhook(db, {
        rawBody: Buffer.from(body),
        headers,
        env: waveEnv,
        nowMs,
        verifyPayoutStatusForTests: async () => verifierResult as any,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 422);
      assert.equal(res.code, expectedCode);
      assert.equal(db.docs.get('users/c_1b_ok')?.courierWalletBalanceFCFA, undefined);
      assert.equal(db.docs.get(`users/${uid}`)?.courierWalletBalanceFCFA, 8000);
      assert.equal(db.docs.get(`users/${uid}`)?.walletBalanceFCFA, 777);
      assert.equal(db.docs.get(`courier_wallet_transactions/wrev_${docId}`), undefined);
      assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.status, 'uncertain');
      assert.equal(
        db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/${anomPrefix}${docId}`)?.code,
        expectedAnomalyCode
      );
    });
  };

  await runRejectedFailedCase(
    '2. Webhook failed avec definitiveFailure: false est refusé (422) + anomalie',
    'c_1b_df_false',
    {
      verified: true,
      providerMode: 'wave',
      providerReference: 'ref_c_1b_df_false',
      status: 'failed',
      payoutStatus: 'failed',
      definitiveFailure: false,
      rawStatus: 'rejected',
      amountFCFA: 4000,
      currency: 'XOF',
    },
    'S2S_STATUS_NOT_FAILED',
    'WEBHOOK_S2S_STATUS_CONFLICT'
  );

  await runRejectedFailedCase(
    '3. Webhook failed avec definitiveFailure: undefined est refusé (422) + anomalie',
    'c_1b_df_undef',
    {
      verified: true,
      providerMode: 'wave',
      providerReference: 'ref_c_1b_df_undef',
      status: 'failed',
      payoutStatus: 'failed',
      definitiveFailure: undefined,
      rawStatus: 'failed',
      amountFCFA: 4000,
      currency: 'XOF',
    },
    'S2S_STATUS_NOT_FAILED',
    'WEBHOOK_S2S_STATUS_CONFLICT'
  );

  await runRejectedFailedCase(
    '4. Webhook failed avec propriété definitiveFailure absente est refusé (422) + anomalie',
    'c_1b_df_absent',
    {
      verified: true,
      providerMode: 'wave',
      providerReference: 'ref_c_1b_df_absent',
      status: 'failed',
      payoutStatus: 'failed',
      rawStatus: 'failed',
      amountFCFA: 4000,
      currency: 'XOF',
    },
    'S2S_STATUS_NOT_FAILED',
    'WEBHOOK_S2S_STATUS_CONFLICT'
  );

  await runRejectedFailedCase(
    '5a. Webhook: référence S2S différente refusée (422) + anomalie',
    'c_1b_wh_ref_diff',
    {
      verified: true,
      providerMode: 'wave',
      providerReference: 'other_wave_ref_999',
      status: 'failed',
      definitiveFailure: true,
      amountFCFA: 4000,
      currency: 'XOF',
    },
    'PAYOUT_S2S_REFERENCE_MISMATCH',
    'PAYOUT_S2S_REFERENCE_MISMATCH',
    'anom_payout_s2s_mismatch_'
  );

  await runRejectedFailedCase(
    '6a. Webhook: référence S2S absente refusée (422) + anomalie',
    'c_1b_wh_ref_miss',
    {
      verified: true,
      providerMode: 'wave',
      providerReference: undefined,
      status: 'failed',
      definitiveFailure: true,
      amountFCFA: 4000,
      currency: 'XOF',
    },
    'PAYOUT_S2S_MISSING_REFERENCE',
    'PAYOUT_S2S_MISSING_REFERENCE',
    'anom_payout_s2s_mismatch_'
  );

  await runRejectedFailedCase(
    '7a. Webhook: montant S2S incohérent refusé (422) + anomalie',
    'c_1b_wh_amt',
    {
      verified: true,
      providerMode: 'wave',
      providerReference: 'ref_c_1b_wh_amt',
      status: 'failed',
      definitiveFailure: true,
      amountFCFA: 3500,
      currency: 'XOF',
    },
    'S2S_AMOUNT_MISMATCH',
    'S2S_AMOUNT_MISMATCH',
    'anom_payout_s2s_mismatch_'
  );

  await runRejectedFailedCase(
    '7b. Webhook: devise S2S non-XOF refusée (422) + anomalie',
    'c_1b_wh_cur',
    {
      verified: true,
      providerMode: 'wave',
      providerReference: 'ref_c_1b_wh_cur',
      status: 'failed',
      definitiveFailure: true,
      amountFCFA: 4000,
      currency: 'EUR',
    },
    'S2S_CURRENCY_MISMATCH',
    'S2S_CURRENCY_MISMATCH',
    'anom_payout_s2s_mismatch_'
  );

  await t.test('5b & 6b. reconcileWalletPayout refuse référence S2S absente ou différente (422) + anomalie', async () => {
    for (const badRef of ['', 'different_momo_ref']) {
      const db = new InMemoryTransactionalDb();
      const docId = seedUncertainPayout(db, {
        uid: 'c_1b_rec_ref',
        key: 'k_1b_rec_ref',
        amount: 5000,
        courierBalance: 10000,
        providerMode: 'mtn_momo',
        providerReference: '11111111-2222-4333-8444-888888888888',
        nowMs,
      });
      const svc = createP0SecurityService(db, {
        getSecretSalt: () => HMAC_SECRET,
        now: () => nowMs,
        verifyPayoutStatus: async () => ({
          verified: true,
          providerMode: 'mtn_momo',
          providerReference: badRef || undefined,
          status: 'failed',
          definitiveFailure: true,
          amountFCFA: 5000,
          currency: 'XOF',
          checkedAt: nowMs,
          statusSource: 'psp_s2s_verified',
        }),
      });
      const res = await svc.reconcileWalletPayout({
        adminUid: 'admin_1',
        targetUid: 'c_1b_rec_ref',
        idempotencyKey: 'k_1b_rec_ref',
        resolution: 'compensate_failed',
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 422);
        assert.equal(
          res.code,
          badRef ? 'PAYOUT_S2S_REFERENCE_MISMATCH' : 'PAYOUT_S2S_MISSING_REFERENCE'
        );
      }
      assert.equal(db.docs.get('users/c_1b_rec_ref')?.courierWalletBalanceFCFA, 10000);
      assert.equal(db.docs.get(`courier_wallet_transactions/wrev_${docId}`), undefined);
      assert.ok(db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_payout_s2s_mismatch_${docId}`));
    }
  });

  await t.test('8. Webhook payout Wave sans configuration S2S (BASE_URL/API_KEY absents) refuse en 503 fail-closed', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    // Simulate production webhook dispatch without NODE_ENV=test S2S override hook
    process.env.NODE_ENV = 'production';
    try {
      const db = new InMemoryTransactionalDb();
      const docId = seedUncertainPayout(db, {
        uid: 'c_1b_wave_nocfg',
        key: 'k_1b_wave_nocfg',
        amount: 4000,
        courierBalance: 9000,
        providerMode: 'wave',
        providerReference: 'wave_nocfg_1',
        nowMs,
      });
      const body = JSON.stringify({
        eventId: 'evt_wave_nocfg_1',
        event: 'payout.succeeded',
        data: {
          uid: 'c_1b_wave_nocfg',
          payoutIdempotencyKey: 'k_1b_wave_nocfg',
          providerReference: 'wave_nocfg_1',
          amountFCFA: 4000,
          currency: 'XOF',
          status: 'succeeded',
        },
      });
      const res = await handleMobileMoneyWebhook(db, {
        rawBody: Buffer.from(body),
        headers: { 'wave-signature': signWavePayload(WEBHOOK_SECRET, body, nowSec) },
        env: {
          NODE_ENV: 'production',
          PAYOUT_PROVIDER_MODE: 'wave',
          MOBILE_MONEY_WEBHOOK_SECRET: WEBHOOK_SECRET,
          MOBILE_MONEY_API_BASE_URL: '',
          MOBILE_MONEY_API_KEY: '',
        },
        nowMs,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 503);
      assert.equal(res.code, 'S2S_VERIFICATION_UNAVAILABLE');
      assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.status, 'uncertain');
      assert.equal(db.docs.get('users/c_1b_wave_nocfg')?.courierWalletBalanceFCFA, 9000);
      assert.equal(
        db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_payout_s2s_unavailable_${docId}`)?.code,
        'S2S_VERIFICATION_UNAVAILABLE'
      );
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});

test('Phase 1B (9-14): Mutations inter-phases, concurrence réelle OCC/webhook, atomicité anomalies et anti-double-compensation', async (t) => {
  const nowMs = Date.UTC(2026, 11, 29, 14, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);

  await t.test('9. Mutation de providerReference entre vérification S2S et transaction Firestore bloque en 409', async () => {
    const db = new InMemoryTransactionalDb();
    const docId = seedUncertainPayout(db, {
      uid: 'c_mut_ref',
      key: 'k_mut_ref',
      amount: 5000,
      courierBalance: 10000,
      providerMode: 'mtn_momo',
      providerReference: 'ref_initial_1',
      nowMs,
    });
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: async (req) => {
        // Concurrent write mutates providerReference after pre-S2S read and before db.runTransaction
        await db.collection(COLLECTIONS.PAYOUT_IDEMPOTENCY).doc(docId).update({
          providerReference: 'ref_mutated_2',
        });
        return {
          verified: true,
          providerMode: req.providerMode,
          providerReference: req.providerReference,
          status: 'failed',
          definitiveFailure: true,
          amountFCFA: 5000,
          currency: 'XOF',
          checkedAt: nowMs,
          statusSource: 'psp_s2s_verified',
        };
      },
    });
    const res = await svc.reconcileWalletPayout({
      adminUid: 'admin_1',
      targetUid: 'c_mut_ref',
      idempotencyKey: 'k_mut_ref',
      resolution: 'compensate_failed',
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 409);
      assert.equal(res.code, 'PAYOUT_STATE_CHANGED_DURING_S2S');
    }
    assert.equal(db.docs.get('users/c_mut_ref')?.courierWalletBalanceFCFA, 10000);
    assert.equal(db.docs.get(`courier_wallet_transactions/wrev_${docId}`), undefined);
    assert.equal(
      db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_payout_s2s_conflict_${docId}`)?.code,
      'PAYOUT_STATE_CHANGED_DURING_S2S'
    );
  });

  await t.test('10. Mutation de reservedAmount entre vérification S2S et transaction Firestore bloque en 409', async () => {
    const db = new InMemoryTransactionalDb();
    const docId = seedUncertainPayout(db, {
      uid: 'c_mut_amt',
      key: 'k_mut_amt',
      amount: 5000,
      courierBalance: 10000,
      providerMode: 'mtn_momo',
      providerReference: 'ref_amt_1',
      nowMs,
    });
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: async (req) => {
        await db.collection(COLLECTIONS.PAYOUT_IDEMPOTENCY).doc(docId).update({
          reservedAmount: 9000,
        });
        return {
          verified: true,
          providerMode: req.providerMode,
          providerReference: req.providerReference,
          status: 'failed',
          definitiveFailure: true,
          amountFCFA: 5000,
          currency: 'XOF',
          checkedAt: nowMs,
          statusSource: 'psp_s2s_verified',
        };
      },
    });
    const res = await svc.reconcileWalletPayout({
      adminUid: 'admin_1',
      targetUid: 'c_mut_amt',
      idempotencyKey: 'k_mut_amt',
      resolution: 'compensate_failed',
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 409);
      assert.equal(res.code, 'PAYOUT_STATE_CHANGED_DURING_S2S');
    }
    assert.equal(db.docs.get('users/c_mut_amt')?.courierWalletBalanceFCFA, 10000);
    assert.equal(db.docs.get(`courier_wallet_transactions/wrev_${docId}`), undefined);
    assert.equal(
      db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_payout_s2s_conflict_${docId}`)?.code,
      'PAYOUT_STATE_CHANGED_DURING_S2S'
    );
  });

  await t.test('11. Concurrence réelle: webhook payout.succeeded valide pendant compensate_failed en attente S2S -> pas de double crédit ni wrev', async () => {
    const db = new InMemoryTransactionalDb();
    const docId = seedUncertainPayout(db, {
      uid: 'c_race_wh',
      key: 'k_race_wh',
      amount: 6000,
      courierBalance: 14000,
      legacyBalance: 777,
      providerMode: 'wave',
      providerReference: 'wave_race_1',
      nowMs,
    });

    let signalS2sEntered!: () => void;
    const s2sEntered = new Promise<void>((r) => {
      signalS2sEntered = r;
    });
    let releaseAdminAfterWebhook!: () => void;
    const webhookDoneGate = new Promise<void>((r) => {
      releaseAdminAfterWebhook = r;
    });

    const svc = createP0SecurityService(db, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: async (req) => {
        signalS2sEntered();
        await webhookDoneGate;
        return {
          verified: true,
          providerMode: req.providerMode,
          providerReference: req.providerReference,
          status: 'failed',
          definitiveFailure: true,
          amountFCFA: 6000,
          currency: 'XOF',
          checkedAt: nowMs,
          statusSource: 'psp_s2s_verified',
        };
      },
    });

    const adminPromise = svc.reconcileWalletPayout({
      adminUid: 'admin_race',
      targetUid: 'c_race_wh',
      idempotencyKey: 'k_race_wh',
      resolution: 'compensate_failed',
    });

    await s2sEntered;

    const whBody = JSON.stringify({
      eventId: 'evt_race_ok_1',
      event: 'payout.succeeded',
      data: {
        uid: 'c_race_wh',
        payoutIdempotencyKey: 'k_race_wh',
        providerReference: 'wave_race_1',
        amountFCFA: 6000,
        currency: 'XOF',
        status: 'succeeded',
      },
    });
    const whRes = await handleMobileMoneyWebhook(db, {
      rawBody: Buffer.from(whBody),
      headers: { 'wave-signature': signWavePayload(WEBHOOK_SECRET, whBody, nowSec) },
      env: {
        NODE_ENV: 'production',
        PAYOUT_PROVIDER_MODE: 'wave',
        MOBILE_MONEY_WEBHOOK_SECRET: WEBHOOK_SECRET,
        MOBILE_MONEY_API_BASE_URL: 'https://api.wave.com',
        MOBILE_MONEY_API_KEY: 'wave-key',
      },
      nowMs,
      verifyPayoutStatusForTests: async () => ({
        verified: true,
        providerMode: 'wave',
        providerReference: 'wave_race_1',
        status: 'paid',
        amountFCFA: 6000,
        currency: 'XOF',
      }),
    });

    releaseAdminAfterWebhook();
    const adminRes = await adminPromise;

    assert.equal(whRes.ok, true);
    assert.equal(adminRes.ok, false);
    if (!adminRes.ok) {
      assert.equal(adminRes.status, 409);
      assert.equal(adminRes.code, 'PAYOUT_STATE_CHANGED_DURING_S2S');
    }
    assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.status, 'committed');
    assert.equal(db.docs.get('users/c_race_wh')?.courierWalletBalanceFCFA, 14000);
    assert.equal(db.docs.get('users/c_race_wh')?.walletBalanceFCFA, 777);
    assert.equal(db.docs.get(`courier_wallet_transactions/wrev_${docId}`), undefined);
  });

  await t.test('12 & 13. Échec d’écriture financial_anomalies roll back contradiction_terminal puis rejeu persiste eventRef + anomalie atomiquement', async () => {
    const db = new InMemoryTransactionalDb();
    const docId = seedUncertainPayout(db, {
      uid: 'c_anom_atom',
      key: 'k_anom_atom',
      amount: 3000,
      courierBalance: 13000,
      legacyBalance: 777,
      status: 'failed',
      providerMode: 'wave',
      providerReference: 'wave_anom_atom',
      nowMs,
    });

    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      PAYOUT_PROVIDER_MODE: 'wave',
      MOBILE_MONEY_WEBHOOK_SECRET: WEBHOOK_SECRET,
      MOBILE_MONEY_API_BASE_URL: 'https://api.wave.com',
      MOBILE_MONEY_API_KEY: 'wave-key',
    };
    const body = JSON.stringify({
      eventId: 'evt_anom_atom_1',
      event: 'payout.succeeded',
      data: {
        uid: 'c_anom_atom',
        payoutIdempotencyKey: 'k_anom_atom',
        providerReference: 'wave_anom_atom',
        amountFCFA: 3000,
        currency: 'XOF',
        status: 'succeeded',
      },
    });
    const headers = { 'wave-signature': signWavePayload(WEBHOOK_SECRET, body, nowSec) };

    // 12. Inject Firestore write failure when writing financial_anomalies/anom_late_*
    db.beforeCommitWrite = (path) => {
      if (path.startsWith(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_late_`)) {
        throw new Error('SIMULATED_ANOMALY_PERSISTENCE_FAILURE');
      }
    };

    await assert.rejects(
      () =>
        handleMobileMoneyWebhook(db, {
          rawBody: Buffer.from(body),
          headers,
          env,
          nowMs,
          verifyPayoutStatusForTests: async () => ({
            verified: true,
            providerMode: 'wave',
            providerReference: 'wave_anom_atom',
            status: 'paid',
            amountFCFA: 3000,
            currency: 'XOF',
          }),
        }),
      /SIMULATED_ANOMALY_PERSISTENCE_FAILURE/
    );

    // Neither mobile_money_webhook_events nor financial_anomalies was persisted; balance unchanged
    const eventDocsAfterFail = Array.from(db.docs.keys()).filter((k) =>
      k.startsWith(`${COLLECTIONS.WEBHOOK_EVENTS}/`)
    );
    assert.equal(eventDocsAfterFail.length, 0);
    assert.equal(db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_late_success_${docId}`), undefined);
    assert.equal(db.docs.get('users/c_anom_atom')?.courierWalletBalanceFCFA, 13000);

    // 13a. Replay succeeds cleanly and writes BOTH eventRef and anomaly atomically
    db.beforeCommitWrite = undefined;
    const replayRes = await handleMobileMoneyWebhook(db, {
      rawBody: Buffer.from(body),
      headers,
      env,
      nowMs,
      verifyPayoutStatusForTests: async () => ({
        verified: true,
        providerMode: 'wave',
        providerReference: 'wave_anom_atom',
        status: 'paid',
        amountFCFA: 3000,
        currency: 'XOF',
      }),
    });
    assert.equal(replayRes.ok, true);
    const eventDocsAfterSuccess = Array.from(db.docs.entries()).filter(([k]) =>
      k.startsWith(`${COLLECTIONS.WEBHOOK_EVENTS}/`)
    );
    assert.equal(eventDocsAfterSuccess.length, 1);
    assert.equal(eventDocsAfterSuccess[0][1]?.status, 'contradiction_terminal');
    assert.equal(
      db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_late_success_${docId}`)?.code,
      'LATE_SUCCESS_AFTER_COMPENSATION'
    );
    assert.equal(db.docs.get('users/c_anom_atom')?.courierWalletBalanceFCFA, 13000);

    // 13b. Replay self-healing if contradiction_terminal existed without its anomaly doc
    db.docs.delete(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_late_success_${docId}`);
    const healRes = await handleMobileMoneyWebhook(db, {
      rawBody: Buffer.from(body),
      headers,
      env,
      nowMs,
      verifyPayoutStatusForTests: async () => ({
        verified: true,
        providerMode: 'wave',
        providerReference: 'wave_anom_atom',
        status: 'paid',
        amountFCFA: 3000,
        currency: 'XOF',
      }),
    });
    assert.equal(healRes.ok, true);
    assert.equal(
      db.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_late_success_${docId}`)?.code,
      'LATE_SUCCESS_AFTER_COMPENSATION'
    );
  });

  await t.test('14. Double compensation concurrente sous OCC réel + blocage si wrev_* existe déjà', async () => {
    const db = new InMemoryTransactionalDb();
    const docId = seedUncertainPayout(db, {
      uid: 'c_occ_2x',
      key: 'k_occ_2x',
      amount: 5000,
      courierBalance: 10000,
      legacyBalance: 777,
      providerMode: 'mtn_momo',
      providerReference: 'momo_occ_1',
      nowMs,
    });
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: async (req) => ({
        verified: true,
        providerMode: req.providerMode,
        providerReference: req.providerReference,
        status: 'failed',
        definitiveFailure: true,
        amountFCFA: 5000,
        currency: 'XOF',
        checkedAt: nowMs,
        statusSource: 'psp_s2s_verified',
      }),
    });

    const results = await Promise.all([
      svc.reconcileWalletPayout({
        adminUid: 'admin_a',
        targetUid: 'c_occ_2x',
        idempotencyKey: 'k_occ_2x',
        resolution: 'compensate_failed',
      }),
      svc.reconcileWalletPayout({
        adminUid: 'admin_b',
        targetUid: 'c_occ_2x',
        idempotencyKey: 'k_occ_2x',
        resolution: 'compensate_failed',
      }),
      svc.reconcileWalletPayout({
        adminUid: 'admin_c',
        targetUid: 'c_occ_2x',
        idempotencyKey: 'k_occ_2x',
        resolution: 'compensate_failed',
      }),
    ]);

    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(results.filter((r) => !r.ok).length, 2);
    assert.equal(db.docs.get('users/c_occ_2x')?.courierWalletBalanceFCFA, 15000);
    assert.equal(db.docs.get('users/c_occ_2x')?.walletBalanceFCFA, 777);

    // Pre-existing reversal doc defense-in-depth on another uncertain payout
    const dbPreRev = new InMemoryTransactionalDb();
    const docPreRev = seedUncertainPayout(dbPreRev, {
      uid: 'c_prerev',
      key: 'k_prerev',
      amount: 5000,
      courierBalance: 10000,
      providerMode: 'mtn_momo',
      providerReference: 'momo_prerev_1',
      nowMs,
    });
    await dbPreRev.collection('courier_wallet_transactions').doc(`wrev_${docPreRev}`).set({
      id: `wrev_${docPreRev}`,
      uid: 'c_prerev',
      amountFCFA: 5000,
      direction: 'credit',
    });
    const svcPreRev = createP0SecurityService(dbPreRev, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: async (req) => ({
        verified: true,
        providerMode: req.providerMode,
        providerReference: req.providerReference,
        status: 'failed',
        definitiveFailure: true,
        amountFCFA: 5000,
        currency: 'XOF',
        checkedAt: nowMs,
        statusSource: 'psp_s2s_verified',
      }),
    });
    const blockedPreRev = await svcPreRev.reconcileWalletPayout({
      adminUid: 'admin_1',
      targetUid: 'c_prerev',
      idempotencyKey: 'k_prerev',
      resolution: 'compensate_failed',
    });
    assert.equal(blockedPreRev.ok, false);
    if (!blockedPreRev.ok) {
      assert.equal(blockedPreRev.status, 409);
      assert.equal(blockedPreRev.code, 'PAYOUT_REVERSAL_ALREADY_EXISTS');
    }
    assert.equal(dbPreRev.docs.get('users/c_prerev')?.courierWalletBalanceFCFA, 10000);
  });
});

test('Phase F-04 (1-17): confirm_succeeded exige vérification S2S stricte, anti-course et zéro ADMIN_RECON', async (t) => {
  const nowMs = Date.UTC(2026, 11, 29, 15, 0, 0);

  await t.test('1 & 17. Payout confirmé par S2S réel (HTTP mock MTN MoMo & Wave) est réconcilié et garde soldes/ledger cohérents', async () => {
    const db = new InMemoryTransactionalDb();
    const momoRef = '11111111-3333-4444-8555-666666666666';
    const docId = seedUncertainPayout(db, {
      uid: 'c_f04_ok',
      key: 'k_f04_ok',
      amount: 5000,
      courierBalance: 10000,
      legacyBalance: 777,
      providerMode: 'mtn_momo',
      providerReference: momoRef,
      payoutPhone: '+2290197000001',
      nowMs,
    });
    // Seed vendor balance too to ensure strict compartment isolation
    const uDoc = db.docs.get('users/c_f04_ok')!;
    uDoc.vendorWalletBalanceFCFA = 4500;

    let calledUrl = '';
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: (req) =>
        verifyPayoutStatusS2S(req, {
          env: {
            NODE_ENV: 'production',
            PAYOUT_PROVIDER_MODE: 'mtn_momo',
            MOBILE_MONEY_API_BASE_URL: 'https://momoapi.momo.africa',
            MOBILE_MONEY_API_KEY: 'momo-token',
            MTN_MOMO_SUBSCRIPTION_KEY: 'momo-sub',
            MTN_MOMO_TARGET_ENVIRONMENT: 'mtnbenin',
          },
          httpGet: async (url) => {
            calledUrl = url;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                amount: '5000',
                currency: 'XOF',
                externalId: 'k_f04_ok',
                payee: { partyIdType: 'MSISDN', partyId: '2290197000001' },
                status: 'SUCCESSFUL',
              }),
            };
          },
        }),
    });

    const res = await svc.reconcileWalletPayout({
      adminUid: 'admin_f04',
      adminEmail: 'admin@livralink.bj',
      targetUid: 'c_f04_ok',
      idempotencyKey: 'k_f04_ok',
      resolution: 'confirm_succeeded',
      reason: 'Vérification S2S suite au timeout MTN MoMo',
    });

    assert.equal(calledUrl, `https://momoapi.momo.africa/disbursement/v1_0/transfer/${momoRef}`);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.statusAfter, 'committed');
      assert.equal(res.providerReference, momoRef);
      assert.equal(res.providerStatus, 'succeeded');
      assert.equal(res.providerStatusSource, 'psp_s2s_api');
    }
    assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.status, 'committed');
    assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.providerReference, momoRef);
    assert.equal(db.docs.get(`courier_wallet_transactions/wtx_${docId}`)?.status, 'committed');
    assert.equal(db.docs.get(`courier_wallet_transactions/wtx_${docId}`)?.providerReference, momoRef);
    assert.equal(db.docs.get(`courier_wallet_transactions/wrev_${docId}`), undefined);
    assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_USER_LOCKS}/c_f04_ok`), undefined);
    assert.equal(db.docs.get('users/c_f04_ok')?.courierWalletBalanceFCFA, 10000);
    assert.equal(db.docs.get('users/c_f04_ok')?.vendorWalletBalanceFCFA, 4500);
    assert.equal(db.docs.get('users/c_f04_ok')?.walletBalanceFCFA, 777);
  });

  const runRejectedConfirm = async (
    label: string,
    opts: {
      setup?: (db: InMemoryTransactionalDb, docId: string) => void;
      verifier?: PayoutStatusVerifier;
      verifierNull?: boolean;
      expectedStatus: number;
      expectedCode: string;
      expectAnomalyPrefix?: string;
      providerMode?: string;
      providerReference?: string;
      payoutPhone?: string;
      status?: 'uncertain' | 'processing' | 'committed' | 'failed';
      clientProviderReference?: string;
    }
  ) => {
    await t.test(label, async () => {
      const db = new InMemoryTransactionalDb();
      const docId = seedUncertainPayout(db, {
        uid: 'c_f04_neg',
        key: 'k_f04_neg',
        amount: 5000,
        courierBalance: 10000,
        legacyBalance: 777,
        status: opts.status ?? 'uncertain',
        providerMode: opts.providerMode !== undefined ? opts.providerMode : 'mtn_momo',
        providerReference:
          opts.providerReference !== undefined ? opts.providerReference : '22222222-3333-4444-8555-777777777777',
        payoutPhone: opts.payoutPhone ?? '+2290197000001',
        nowMs,
      });
      if (opts.setup) opts.setup(db, docId);

      const svc = createP0SecurityService(db, {
        getSecretSalt: () => HMAC_SECRET,
        now: () => nowMs,
        ...(opts.verifierNull ? {} : { verifyPayoutStatus: opts.verifier }),
      });

      const res = await svc.reconcileWalletPayout({
        adminUid: 'admin_f04',
        targetUid: 'c_f04_neg',
        idempotencyKey: 'k_f04_neg',
        resolution: 'confirm_succeeded',
        ...(opts.clientProviderReference ? { providerReference: opts.clientProviderReference } : {}),
        reason: 'Tentative confirmation',
      });

      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, opts.expectedStatus);
        assert.equal(res.code, opts.expectedCode);
      }
      assert.equal(db.docs.get('users/c_f04_neg')?.courierWalletBalanceFCFA, 10000);
      assert.equal(db.docs.get('users/c_f04_neg')?.walletBalanceFCFA, 777);
      assert.equal(db.docs.get(`courier_wallet_transactions/wtx_${docId}`)?.status, opts.status ?? 'uncertain');
      if (opts.status === 'failed') {
        assert.equal(db.docs.get(`courier_wallet_transactions/wrev_${docId}`)?.status, 'committed');
      } else {
        assert.equal(db.docs.get(`courier_wallet_transactions/wrev_${docId}`), undefined);
      }
      if ((opts.status ?? 'uncertain') === 'uncertain') {
        assert.ok(db.docs.get(`${COLLECTIONS.PAYOUT_USER_LOCKS}/c_f04_neg`));
        assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.status, 'uncertain');
      }
      if (opts.expectAnomalyPrefix) {
        const hasAnom = Array.from(db.docs.keys()).some((k) =>
          k.startsWith(`${COLLECTIONS.FINANCIAL_ANOMALIES}/${opts.expectAnomalyPrefix}`)
        );
        assert.equal(hasAnom, true, `Expected anomaly starting with ${opts.expectAnomalyPrefix}`);
      }
    });
  };

  await runRejectedConfirm('2a. Réponse HTTP 200 avec statut pending est refusée', {
    verifier: (req) =>
      verifyPayoutStatusS2S(req, {
        env: {
          NODE_ENV: 'production',
          MOBILE_MONEY_API_BASE_URL: 'https://momoapi.momo.africa',
          MOBILE_MONEY_API_KEY: 'momo-token',
          MTN_MOMO_SUBSCRIPTION_KEY: 'momo-sub',
        },
        httpGet: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ status: 'PENDING', amount: '5000', currency: 'XOF' }),
        }),
      }),
    expectedStatus: 409,
    expectedCode: 'PAYOUT_STILL_PENDING',
  });

  await runRejectedConfirm('2b. Réponse HTTP 200 avec statut unknown/vide est refusée', {
    verifier: (req) =>
      verifyPayoutStatusS2S(req, {
        env: {
          NODE_ENV: 'production',
          MOBILE_MONEY_API_BASE_URL: 'https://momoapi.momo.africa',
          MOBILE_MONEY_API_KEY: 'momo-token',
          MTN_MOMO_SUBSCRIPTION_KEY: 'momo-sub',
        },
        httpGet: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ message: 'ok' }),
        }),
      }),
    expectedStatus: 409,
    expectedCode: 'EXTERNAL_STATUS_UNKNOWN',
  });

  await runRejectedConfirm('3. Statut failed est refusé pour confirm_succeeded + anomalie', {
    verifier: (req) =>
      verifyPayoutStatusS2S(req, {
        env: {
          NODE_ENV: 'production',
          MOBILE_MONEY_API_BASE_URL: 'https://momoapi.momo.africa',
          MOBILE_MONEY_API_KEY: 'momo-token',
          MTN_MOMO_SUBSCRIPTION_KEY: 'momo-sub',
        },
        httpGet: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ status: 'FAILED', amount: '5000', currency: 'XOF' }),
        }),
      }),
    expectedStatus: 409,
    expectedCode: 'PAYOUT_FAILED_EXTERNAL',
    expectAnomalyPrefix: 'anom_payout_s2s_conflict_',
  });

  await runRejectedConfirm('4. Référence externe incorrecte est refusée + anomalie', {
    verifier: async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: 'WRONG-REF-999',
      status: 'succeeded',
      amountFCFA: 5000,
      currency: 'XOF',
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    expectedStatus: 422,
    expectedCode: 'PAYOUT_S2S_REFERENCE_MISMATCH',
    expectAnomalyPrefix: 'anom_payout_s2s_mismatch_',
  });

  await runRejectedConfirm('5. Montant incorrect est refusé + anomalie', {
    verifier: async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'succeeded',
      amountFCFA: 4500,
      currency: 'XOF',
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    expectedStatus: 422,
    expectedCode: 'PAYOUT_S2S_AMOUNT_MISMATCH',
    expectAnomalyPrefix: 'anom_payout_s2s_mismatch_',
  });

  await runRejectedConfirm('6. Devise différente de XOF est refusée + anomalie', {
    verifier: async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'succeeded',
      amountFCFA: 5000,
      currency: 'USD',
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    expectedStatus: 422,
    expectedCode: 'PAYOUT_S2S_CURRENCY_MISMATCH',
    expectAnomalyPrefix: 'anom_payout_s2s_mismatch_',
  });

  await runRejectedConfirm('7. Fournisseur différent est refusé + anomalie', {
    verifier: async (req) => ({
      verified: true,
      providerMode: 'wave',
      providerReference: req.providerReference,
      status: 'succeeded',
      amountFCFA: 5000,
      currency: 'XOF',
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    expectedStatus: 422,
    expectedCode: 'PAYOUT_S2S_PROVIDER_MISMATCH',
    expectAnomalyPrefix: 'anom_payout_s2s_mismatch_',
  });

  await runRejectedConfirm('8. Bénéficiaire incohérent est refusé + anomalie', {
    payoutPhone: '+2290197000001',
    verifier: async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'succeeded',
      amountFCFA: 5000,
      currency: 'XOF',
      beneficiaryPhone: '+2290197999999',
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    expectedStatus: 422,
    expectedCode: 'PAYOUT_S2S_BENEFICIARY_MISMATCH',
    expectAnomalyPrefix: 'anom_payout_s2s_mismatch_',
  });

  await runRejectedConfirm('9. Timeout S2S laisse l’opération financière inchangée', {
    verifier: async () => {
      throw new DOMException('The operation timed out', 'TimeoutError');
    },
    expectedStatus: 503,
    expectedCode: 'EXTERNAL_STATUS_UNKNOWN',
  });

  await runRejectedConfirm('10. Erreur réseau S2S (via verifyPayoutStatusS2S) laisse l’opération inchangée', {
    verifier: (req) =>
      verifyPayoutStatusS2S(req, {
        env: {
          NODE_ENV: 'production',
          MOBILE_MONEY_API_BASE_URL: 'https://momoapi.momo.africa',
          MOBILE_MONEY_API_KEY: 'momo-token',
          MTN_MOMO_SUBSCRIPTION_KEY: 'momo-sub',
        },
        httpGet: async () => {
          throw new Error('ECONNRESET');
        },
      }),
    expectedStatus: 503,
    expectedCode: 'PSP_TIMEOUT_OR_NETWORK',
  });

  await runRejectedConfirm('11. Credentials absents entraînent un refus fail-closed PSP_CONFIG_MISSING', {
    verifier: (req) =>
      verifyPayoutStatusS2S(req, {
        env: {
          NODE_ENV: 'production',
          PAYOUT_PROVIDER_MODE: 'mtn_momo',
        },
      }),
    expectedStatus: 503,
    expectedCode: 'PSP_CONFIG_MISSING',
  });

  await runRejectedConfirm('12a. Fournisseur saspay sans capacité S2S payout est refusé', {
    providerMode: 'saspay',
    providerReference: 'SP_REF_001',
    verifier: (req) =>
      verifyPayoutStatusS2S(req, {
        env: {
          NODE_ENV: 'production',
          MOBILE_MONEY_API_BASE_URL: 'https://api.saspay.me/api/v1',
          MOBILE_MONEY_API_KEY: 'saspay-key',
        },
      }),
    expectedStatus: 409,
    expectedCode: 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED',
  });

  await runRejectedConfirm('12b. Fournisseur kkiapay sans capacité S2S payout est refusé', {
    providerMode: 'kkiapay',
    providerReference: 'KK_REF_001',
    verifier: (req) =>
      verifyPayoutStatusS2S(req, {
        env: {
          NODE_ENV: 'production',
          MOBILE_MONEY_API_BASE_URL: 'https://api.kkiapay.me',
          MOBILE_MONEY_API_KEY: 'kk-key',
        },
      }),
    expectedStatus: 409,
    expectedCode: 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED',
  });

  await runRejectedConfirm('16a. Référence absente + client providerReference refusés sans jamais fabriquer ADMIN_RECON_', {
    providerReference: '',
    clientProviderReference: 'MOMO_CLIENT_SPOOF',
    verifier: async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'succeeded',
      amountFCFA: 5000,
      currency: 'XOF',
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    expectedStatus: 409,
    expectedCode: 'MISSING_PROVIDER_REFERENCE',
  });

  await runRejectedConfirm('16b. Référence synthétique ADMIN_RECON_ préexistante refusée', {
    providerReference: 'ADMIN_RECON_ABCDEF123456',
    verifier: async (req) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'succeeded',
      amountFCFA: 5000,
      currency: 'XOF',
      checkedAt: nowMs,
      statusSource: 'psp_s2s_verified',
    }),
    expectedStatus: 409,
    expectedCode: 'MISSING_PROVIDER_REFERENCE',
  });

  await runRejectedConfirm('15a. Payout déjà compensé (status=failed) ne peut pas être confirmé tardivement', {
    status: 'failed',
    setup: (db, docId) => {
      db.docs.set(`courier_wallet_transactions/wrev_${docId}`, {
        id: `wrev_${docId}`,
        uid: 'c_f04_neg',
        type: 'payout_reversal_credit',
        direction: 'credit',
        amountFCFA: 5000,
        status: 'committed',
      });
    },
    verifier: async () => {
      throw new Error('Should not even call S2S on terminal failed payout');
    },
    expectedStatus: 409,
    expectedCode: 'PAYOUT_ALREADY_TERMINAL',
  });

  await t.test('13. Deux réconciliations confirm_succeeded concurrentes ne produisent qu’une seule finalisation', async () => {
    const db = new InMemoryTransactionalDb();
    const docId = seedUncertainPayout(db, {
      uid: 'c_f04_occ',
      key: 'k_f04_occ',
      amount: 5000,
      courierBalance: 10000,
      legacyBalance: 777,
      providerMode: 'wave',
      providerReference: 'wave_occ_confirm_1',
      nowMs,
    });
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: async (req) => ({
        verified: true,
        providerMode: req.providerMode,
        providerReference: req.providerReference,
        status: 'succeeded',
        amountFCFA: 5000,
        currency: 'XOF',
        checkedAt: nowMs,
        statusSource: 'psp_s2s_verified',
      }),
    });

    const results = await Promise.all([
      svc.reconcileWalletPayout({
        adminUid: 'admin_a',
        targetUid: 'c_f04_occ',
        idempotencyKey: 'k_f04_occ',
        resolution: 'confirm_succeeded',
      }),
      svc.reconcileWalletPayout({
        adminUid: 'admin_b',
        targetUid: 'c_f04_occ',
        idempotencyKey: 'k_f04_occ',
        resolution: 'confirm_succeeded',
      }),
    ]);

    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(results.filter((r) => !r.ok).length, 1);
    assert.equal(db.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docId}`)?.status, 'committed');
    assert.equal(db.docs.get('users/c_f04_occ')?.courierWalletBalanceFCFA, 10000);
    assert.equal(db.docs.get(`courier_wallet_transactions/wrev_${docId}`), undefined);
  });

  await t.test('14 & 15b. Mutation Firestore (réf/montant OU wrev_* compensé) pendant S2S bloque la confirmation tardive', async () => {
    // 14a. Reference + amount mutated during S2S
    const dbMut = new InMemoryTransactionalDb();
    const docMut = seedUncertainPayout(dbMut, {
      uid: 'c_f04_mut',
      key: 'k_f04_mut',
      amount: 5000,
      courierBalance: 10000,
      legacyBalance: 777,
      providerMode: 'mtn_momo',
      providerReference: 'momo_mut_1',
      nowMs,
    });
    const svcMut = createP0SecurityService(dbMut, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: async (req) => {
        await dbMut.collection(COLLECTIONS.PAYOUT_IDEMPOTENCY).doc(docMut).update({
          providerReference: 'momo_mut_tampered',
          reservedAmount: 9000,
        });
        return {
          verified: true,
          providerMode: req.providerMode,
          providerReference: req.providerReference,
          status: 'succeeded',
          amountFCFA: 5000,
          currency: 'XOF',
          checkedAt: nowMs,
          statusSource: 'psp_s2s_verified',
        };
      },
    });
    const mutRes = await svcMut.reconcileWalletPayout({
      adminUid: 'admin_mut',
      targetUid: 'c_f04_mut',
      idempotencyKey: 'k_f04_mut',
      resolution: 'confirm_succeeded',
    });
    assert.equal(mutRes.ok, false);
    if (!mutRes.ok) {
      assert.equal(mutRes.status, 409);
      assert.equal(mutRes.code, 'PAYOUT_STATE_CHANGED_DURING_S2S');
    }
    assert.equal(dbMut.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docMut}`)?.status, 'uncertain');
    assert.equal(
      dbMut.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_payout_s2s_conflict_${docMut}`)?.code,
      'PAYOUT_STATE_CHANGED_DURING_S2S'
    );

    // 15b. Concurrent compensation completes during S2S -> confirm_succeeded MUST fail cleanly without overriding failed/wrev_*
    const dbRace = new InMemoryTransactionalDb();
    const docRace = seedUncertainPayout(dbRace, {
      uid: 'c_f04_race_rev',
      key: 'k_f04_race_rev',
      amount: 5000,
      courierBalance: 10000,
      legacyBalance: 777,
      providerMode: 'wave',
      providerReference: 'wave_race_rev_1',
      nowMs,
    });
    const svcRace = createP0SecurityService(dbRace, {
      getSecretSalt: () => HMAC_SECRET,
      now: () => nowMs,
      verifyPayoutStatus: async (req) => {
        await dbRace.collection('courier_wallet_transactions').doc(`wrev_${docRace}`).set({
          id: `wrev_${docRace}`,
          uid: 'c_f04_race_rev',
          direction: 'credit',
          amountFCFA: 5000,
          status: 'committed',
        });
        return {
          verified: true,
          providerMode: req.providerMode,
          providerReference: req.providerReference,
          status: 'succeeded',
          amountFCFA: 5000,
          currency: 'XOF',
          checkedAt: nowMs,
          statusSource: 'psp_s2s_verified',
        };
      },
    });
    const raceRevRes = await svcRace.reconcileWalletPayout({
      adminUid: 'admin_race_rev',
      targetUid: 'c_f04_race_rev',
      idempotencyKey: 'k_f04_race_rev',
      resolution: 'confirm_succeeded',
    });
    assert.equal(raceRevRes.ok, false);
    if (!raceRevRes.ok) {
      assert.equal(raceRevRes.status, 409);
      assert.equal(raceRevRes.code, 'PAYOUT_REVERSAL_ALREADY_EXISTS');
    }
    assert.equal(dbRace.docs.get(`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docRace}`)?.status, 'uncertain');
    assert.equal(
      dbRace.docs.get(`${COLLECTIONS.FINANCIAL_ANOMALIES}/anom_payout_s2s_conflict_${docRace}`)?.code,
      'PAYOUT_REVERSAL_ALREADY_EXISTS'
    );
  });
});


