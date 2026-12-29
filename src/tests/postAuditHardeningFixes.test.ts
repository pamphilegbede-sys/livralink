import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  DEFAULT_LEGACY_PAYOUT_CUTOFF_MS,
  FINANCIAL_COLLECTIONS,
  OFFICIAL_FIREBASE_STORAGE_BUCKET,
  getOrderSettlementEligibilityFailure,
  parseStrictSettlementDateIso,
  recordManualSettlementBatch,
  resolveLegacyPayoutCutoffMs,
} from '../server/financialLedgerService';
import { createP0SecurityService } from '../server/p0Security';
import { ALL_ADMIN_PERMISSIONS, ADMIN_ROLE_PERMISSIONS } from '../server/adminRbac';
import {
  mapFirestoreUserToCourier,
  mapFirestoreUserToMerchant,
  mergeRemoteUsersIntoAdminLists,
} from '../utils/adminReconciliation';
import { createFreshCourierEntity } from '../utils/userIsolation';

process.env.NODE_ENV = 'test';

function createInMemoryDb(
  seed: Record<string, Record<string, any>> = {},
  options?: { failCollection?: string }
) {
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
    collection: (sub: string) => db.collection(`${docPath}/${sub}`),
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
        for (const w of stagedWrites) w();
        return result;
      });
      txQueue = next.catch(() => {});
      return next;
    },
  };
  return db;
}

const VALID_SETTLEMENT_PROOF = `https://firebasestorage.googleapis.com/v0/b/${OFFICIAL_FIREBASE_STORAGE_BUCKET}/o/refund_proofs%2Fstl%2Fproof.pdf`;

// =========================================================================
// FIX A : REMBOURSEMENTS / ANNULATIONS BLOQUENT ATOMIQUEMENT LE RÈGLEMENT
// =========================================================================
test('FIX A: recordManualSettlementBatch blocks refundLock, all blocking refundStatus values, cancelled orders, and rolls back multi-order batches atomically', async () => {
  const blockedOrders: Array<{ label: string; patch: Record<string, any> }> = [
    { label: 'refundLock_true', patch: { refundLock: true } },
    { label: 'refund_requested', patch: { refundStatus: 'requested' } },
    { label: 'refund_reversing_internal', patch: { refundStatus: 'reversing_internal' } },
    { label: 'refund_manual_payout_pending', patch: { refundStatus: 'manual_payout_pending' } },
    { label: 'refund_partial', patch: { refundStatus: 'partial' } },
    { label: 'refund_refunded', patch: { refundStatus: 'refunded' } },
    { label: 'payment_partially_refunded', patch: { paymentStatus: 'partially_refunded' } },
    { label: 'payment_refunded', patch: { paymentStatus: 'refunded' } },
    { label: 'status_annulee', patch: { status: 'annulee' } },
    { label: 'status_cancelled', patch: { status: 'cancelled' } },
  ];

  for (const scenario of blockedOrders) {
    const db = createInMemoryDb({
      'deliveries/ORD_OK': {
        id: '#ORD_OK',
        merchantId: 'v1',
        customerPaymentMode: 'full_online',
        paymentStatus: 'paid',
        paidAmountFCFA: 10000,
        status: 'livree',
      },
      'deliveries/ORD_BLOCKED': {
        id: '#ORD_BLOCKED',
        merchantId: 'v1',
        customerPaymentMode: 'full_online',
        paymentStatus: 'paid',
        paidAmountFCFA: 5000,
        status: 'livree',
        ...scenario.patch,
      },
    });

    const failure = getOrderSettlementEligibilityFailure(db.docs.get('deliveries/ORD_BLOCKED'), 'ORD_BLOCKED');
    assert.ok(failure, `Expected eligibility failure for ${scenario.label}`);
    assert.equal(failure?.code, 'ORDER_REFUND_LOCKED_OR_CANCELLED');

    const res = await recordManualSettlementBatch(db as any, {
      adminUid: 'admin_1',
      adminEmail: 'Pamphile.gbede@gmail.com',
      adminRole: 'super_admin',
      batchReference: `BATCH-${scenario.label}`,
      settledDateIso: '2026-12-20T10:00:00.000Z',
      grossAmountFCFA: 15000,
      netReceivedAmountFCFA: 14700,
      proofUrl: VALID_SETTLEMENT_PROOF,
      orderDocIds: ['ORD_OK', 'ORD_BLOCKED'],
      nowMs: Date.parse('2026-12-28T10:00:00.000Z'),
    });

    assert.equal(res.ok, false, `Batch must be rejected for ${scenario.label}`);
    assert.equal(res.status, 409);
    assert.equal(res.code, 'ORDER_REFUND_LOCKED_OR_CANCELLED');

    // Atomicité : ORD_OK ne doit PAS avoir été marquée settled et aucun lot ne doit être écrit
    assert.equal(db.docs.get('deliveries/ORD_OK')?.settlementStatus, undefined);
    const trackingDocs = Array.from(db.docs.keys()).filter((k) =>
      k.startsWith(`${FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING}/`)
    );
    assert.equal(trackingDocs.length, 0);
  }
});

// =========================================================================
// FIX B : PENDING ESCROW FCFA SANS DOUBLE COMPTAGE ET MULTI-CHAMPS LEGACY
// =========================================================================
test('FIX B & FIX I & FIX J: GET /api/admin/merchants/:uid/details computes pendingEscrowFCFA cleanly, strips walletBalanceFCFA from vendor, and fetches >250 refunds scoped by merchant/order', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const seed: Record<string, Record<string, any>> = {
    'users/vendor_target': {
      uid: 'vendor_target',
      role: 'vendeur',
      storeName: 'Atelier Cotonou',
      vendorWalletBalanceFCFA: 12000,
      walletBalanceFCFA: 54000, // legacy archive ONLY
      legacyWalletFrozen: true,
    },
    'users/vendor_other': {
      uid: 'vendor_other',
      role: 'vendeur',
      storeName: 'Autre Boutique',
    },
    // 12 commandes pour vendor_target afin de dépasser la taille d'un chunk Firestore `in` (= 10)
    ...Object.fromEntries(
      Array.from({ length: 12 }, (_, idx) => [
        `deliveries/ORD_T_${idx + 1}`,
        {
          id: `#ORD_T_${idx + 1}`,
          merchantId: 'vendor_target',
          customerPaymentMode: 'full_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 5000,
          itemValueCOD: idx === 2 ? 6000 : idx === 3 ? 2000 : 4000,
          vendorCreditApplied: idx !== 2 && idx !== 3,
          status: idx === 3 ? 'en_cours' : 'livree',
          createdAt: 1000 + idx,
        },
      ])
    ),
    // Escrows dans ORDER_ESCROW_LEDGER :
    // 1) Avec vendorPendingAmountFCFA -> 4500 FCFA
    [`${FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER}/esc_1`]: {
      id: 'esc_1',
      merchantId: 'vendor_target',
      orderDocId: 'ORD_T_1',
      status: 'pending_pod',
      vendorPendingAmountFCFA: 4500,
    },
    // 2) Ancien document avec productAmountFCFA -> 3500 FCFA
    [`${FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER}/esc_2`]: {
      id: 'esc_2',
      merchantId: 'vendor_target',
      orderDocId: 'ORD_T_2',
      status: 'pending_pod',
      productAmountFCFA: 3500,
    },
    // 3) ORD_T_3 présente dans order_escrow_ledger ET non créditée -> NE DOIT PAS être comptée en double
    [`${FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER}/oesc_dup`]: {
      id: 'oesc_dup',
      merchantId: 'vendor_target',
      orderDocId: 'ORD_T_3',
      status: 'pending_pod',
      vendorPendingAmountFCFA: 6000,
    },
    // 280 refunds appartenant à vendor_other pour dépasser l'ancien limit(250) global
    ...Object.fromEntries(
      Array.from({ length: 280 }, (_, idx) => [
        `${FINANCIAL_COLLECTIONS.REFUNDS}/ref_noise_${String(idx + 1).padStart(3, '0')}`,
        {
          id: `ref_noise_${idx + 1}`,
          merchantId: 'vendor_other',
          targetUid: 'client_other',
          orderDocId: `ORD_OTHER_${idx + 1}`,
          amountFCFA: 1000,
          status: 'completed',
          completedAt: 10_000 + idx,
        },
      ])
    ),
    // 3 refunds ciblés pour vendor_target via différents champs (merchantId, targetUid, 12e commande orderDocId)
    [`${FINANCIAL_COLLECTIONS.REFUNDS}/ref_t_by_merchant`]: {
      id: 'ref_t_by_merchant',
      merchantId: 'vendor_target',
      targetUid: 'client_a',
      orderDocId: 'ORD_T_1',
      amountFCFA: 1500,
      status: 'completed',
      completedAt: 20_001,
    },
    [`${FINANCIAL_COLLECTIONS.REFUNDS}/ref_t_by_target`]: {
      id: 'ref_t_by_target',
      targetUid: 'vendor_target',
      orderDocId: 'ORD_T_2',
      amountFCFA: 2000,
      status: 'completed',
      completedAt: 20_002,
    },
    [`${FINANCIAL_COLLECTIONS.REFUNDS}/ref_t_by_order12`]: {
      id: 'ref_t_by_order12',
      targetUid: 'client_b',
      orderDocId: 'ORD_T_12',
      amountFCFA: 2500,
      status: 'completed',
      completedAt: 20_003,
    },
  };

  const db = createInMemoryDb(seed);
  serverMod.setFirestoreAdminForTests(db as any);
  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'super-tok') return { uid: 'super_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    throw new Error('Unauthorized');
  });

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const res = await fetch(`${baseUrl}/api/admin/merchants/vendor_target/details`, {
    headers: { Authorization: 'Bearer super-tok' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);

  // FIX B : 4500 (esc_1) + 3500 (esc_2) + 6000 (oesc_dup sans double-comptage ORD_T_3) + 2000 (ORD_T_4 fallback) = 16000
  assert.equal(body.stats.pendingEscrowFCFA, 16000);

  // FIX I : res.vendor NE DOIT PAS contenir walletBalanceFCFA legacy, mais stats.legacyWalletBalanceFCFA le conserve en lecture seule
  assert.equal('walletBalanceFCFA' in body.vendor, false);
  assert.equal(body.vendor.walletBalanceFCFA, undefined);
  assert.equal(body.stats.legacyWalletBalanceFCFA, 54000);
  assert.equal(body.stats.vendorWalletBalanceFCFA, 12000);

  // FIX J : tous les 3 refunds ciblés sont remontés malgré >280 documents tiers dans la collection refunds
  assert.equal(body.refunds.length, 3);
  assert.equal(body.stats.totalRefundsFCFA, 6000);
  assert.equal(body.truncated, false);
});

test('FIX I: GET /api/admin/couriers/:uid/details strips legacy walletBalanceFCFA from res.courier while keeping stats.legacyWalletBalanceFCFA', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const db = createInMemoryDb({
    'users/courier_target': {
      uid: 'courier_target',
      role: 'livreur',
      fullName: 'Sèdjro Coursier',
      courierWalletBalanceFCFA: 8500,
      walletBalanceFCFA: 31000,
      legacyWalletFrozen: true,
    },
  });
  serverMod.setFirestoreAdminForTests(db as any);
  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'super-tok') return { uid: 'super_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    throw new Error('Unauthorized');
  });

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const res = await fetch(`${baseUrl}/api/admin/couriers/courier_target/details`, {
    headers: { Authorization: 'Bearer super-tok' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal('walletBalanceFCFA' in body.courier, false);
  assert.equal(body.courier.walletBalanceFCFA, undefined);
  assert.equal(body.stats.courierWalletBalanceFCFA, 8500);
  assert.equal(body.stats.legacyWalletBalanceFCFA, 31000);
});

// =========================================================================
// FIX C : ERREURS FIRESTORE NON MASQUÉES SUR GET /api/admin/finance/summary
// =========================================================================
test('FIX C: GET /api/admin/finance/summary returns HTTP 500 FINANCE_SUMMARY_READ_ERROR when Firestore fails instead of masking zeroes', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'super-tok') return { uid: 'super_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    throw new Error('Unauthorized');
  });
  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // 1) Échec lecture sur une collection financière critique -> HTTP 500 explicite
  const failingDb = createInMemoryDb({}, { failCollection: FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING });
  serverMod.setFirestoreAdminForTests(failingDb as any);
  const errRes = await fetch(`${baseUrl}/api/admin/finance/summary`, {
    headers: { Authorization: 'Bearer super-tok' },
  });
  assert.equal(errRes.status, 500);
  const errBody = await errRes.json();
  assert.equal(errBody.success, false);
  assert.equal(errBody.code, 'FINANCE_SUMMARY_READ_ERROR');

  // 2) Nominal -> HTTP 200 avec données saines
  const healthyDb = createInMemoryDb({
    'deliveries/d_ok': {
      id: '#d_ok',
      status: 'livree',
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 10000,
    },
  });
  serverMod.setFirestoreAdminForTests(healthyDb as any);
  const okRes = await fetch(`${baseUrl}/api/admin/finance/summary`, {
    headers: { Authorization: 'Bearer super-tok' },
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.success, true);
  assert.ok(okBody.kpis);
  assert.equal(okBody.kpis.onlinePaymentsCollectedFCFA, 10000);
});

// =========================================================================
// FIX D : RÉGULARISATION LEGACY STRICTE ET ARCHIVAGE SANS RÉACTIVATION WALLET
// =========================================================================
test('FIX D: reconcileWalletPayout legacy_historical blocks ambiguous/recent payouts and archives verified pre-cutoff payouts without mutating walletBalanceFCFA', async () => {
  const { COLLECTIONS, getPayoutIdempotencyDocId } = await import('../server/p0Security');
  const preCutoffMs = Date.UTC(2026, 5, 10, 12, 0, 0); // 2026-06-10 (< 2026-07-01)
  const postCutoffMs = Date.UTC(2026, 8, 10, 12, 0, 0); // 2026-09-10 (>= 2026-07-01)
  const secretOpts = { getSecretSalt: () => 'x'.repeat(40) };

  const s2sOpts = {
    ...secretOpts,
    verifyPayoutStatus: async (req: any) => ({
      verified: true,
      providerMode: req.providerMode,
      providerReference: req.providerReference,
      status: 'failed' as const,
      rawStatus: 'failed',
      definitiveFailure: true,
      amountFCFA: req.expectedAmountFCFA,
      currency: 'XOF',
      checkedAt: postCutoffMs,
      statusSource: 'psp_s2s_verified',
    }),
  };

  // 1) Timestamp manquant -> AMBIGUOUS_LEGACY_PAYOUT (rejeté même avec manualRegularization)
  {
    const docKeyId = getPayoutIdempotencyDocId('c_no_ts', 'k_no_ts');
    const db = createInMemoryDb({
      'users/c_no_ts': { uid: 'c_no_ts', role: 'livreur', walletBalanceFCFA: 9000, courierWalletBalanceFCFA: 1000 },
      [`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docKeyId}`]: {
        id: docKeyId,
        uid: 'c_no_ts',
        amountFCFA: 3000,
        status: 'processing',
        idempotencyKey: 'k_no_ts',
        providerMode: 'mtn_momo',
        providerReference: '11111111-1111-4111-8111-111111110001',
      },
      [`${COLLECTIONS.WALLET_TRANSACTIONS}/wtx_${docKeyId}`]: {
        uid: 'c_no_ts',
        idempotencyKey: 'k_no_ts',
        status: 'processing',
        amountFCFA: 3000,
      },
    });
    const p0 = createP0SecurityService(db as any, s2sOpts);
    const res = await p0.reconcileWalletPayout({
      adminUid: 'super_1',
      adminEmail: 'Pamphile.gbede@gmail.com',
      targetUid: 'c_no_ts',
      idempotencyKey: 'k_no_ts',
      resolution: 'compensate_failed',
      manualRegularization: {
        targetCompartment: 'legacy_historical',
        justification: 'Régularisation audit legacy sans horodatage',
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'AMBIGUOUS_LEGACY_PAYOUT');
    assert.equal(db.docs.get('users/c_no_ts')?.walletBalanceFCFA, 9000);
  }

  // 2) Preuve wallet_transactions absente -> AMBIGUOUS_LEGACY_PAYOUT
  {
    const docKeyId = getPayoutIdempotencyDocId('c_no_wtx', 'k_no_wtx');
    const db = createInMemoryDb({
      'users/c_no_wtx': { uid: 'c_no_wtx', role: 'livreur', walletBalanceFCFA: 9000, courierWalletBalanceFCFA: 1000 },
      [`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docKeyId}`]: {
        id: docKeyId,
        uid: 'c_no_wtx',
        amountFCFA: 3000,
        status: 'processing',
        idempotencyKey: 'k_no_wtx',
        createdAt: preCutoffMs,
        providerMode: 'mtn_momo',
        providerReference: '11111111-1111-4111-8111-111111110002',
      },
    });
    const p0 = createP0SecurityService(db as any, s2sOpts);
    const res = await p0.reconcileWalletPayout({
      adminUid: 'super_1',
      adminEmail: 'Pamphile.gbede@gmail.com',
      targetUid: 'c_no_wtx',
      idempotencyKey: 'k_no_wtx',
      resolution: 'compensate_failed',
      manualRegularization: {
        targetCompartment: 'legacy_historical',
        justification: 'Régularisation sans trace wallet_transactions',
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'AMBIGUOUS_LEGACY_PAYOUT');
  }

  // 3) Payout récent (>= cutoff) forcé en legacy_historical -> RECENT_PAYOUT_LEGACY_FORBIDDEN
  {
    const docKeyId = getPayoutIdempotencyDocId('c_recent', 'k_recent');
    const db = createInMemoryDb({
      'users/c_recent': { uid: 'c_recent', role: 'livreur', walletBalanceFCFA: 9000, courierWalletBalanceFCFA: 1000 },
      [`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docKeyId}`]: {
        id: docKeyId,
        uid: 'c_recent',
        amountFCFA: 3000,
        status: 'processing',
        idempotencyKey: 'k_recent',
        createdAt: postCutoffMs,
        providerMode: 'mtn_momo',
        providerReference: '11111111-1111-4111-8111-111111110003',
      },
      [`${COLLECTIONS.WALLET_TRANSACTIONS}/wtx_${docKeyId}`]: {
        uid: 'c_recent',
        idempotencyKey: 'k_recent',
        status: 'processing',
        amountFCFA: 3000,
      },
    });
    const p0 = createP0SecurityService(db as any, s2sOpts);
    const res = await p0.reconcileWalletPayout({
      adminUid: 'super_1',
      adminEmail: 'Pamphile.gbede@gmail.com',
      targetUid: 'c_recent',
      idempotencyKey: 'k_recent',
      resolution: 'compensate_failed',
      manualRegularization: {
        targetCompartment: 'legacy_historical',
        justification: 'Tentative sur retrait postérieur au cutoff',
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'RECENT_PAYOUT_LEGACY_FORBIDDEN');
  }

  // 4) Payout legacy pré-cutoff vérifié avec wtx -> bloqué sans preuve S2S, puis archivé via legacyWalletBalanceFCFA + legacy_wallet_archives avec S2S vérifié
  {
    const docKeyId = getPayoutIdempotencyDocId('c_valid_leg', 'k_valid_leg');
    const db = createInMemoryDb({
      'users/c_valid_leg': {
        uid: 'c_valid_leg',
        role: 'livreur',
        walletBalanceFCFA: 4000,
        legacyWalletBalanceFCFA: 4000,
        courierWalletBalanceFCFA: 2000,
        legacyWalletFrozen: false,
      },
      [`${COLLECTIONS.PAYOUT_IDEMPOTENCY}/${docKeyId}`]: {
        id: docKeyId,
        uid: 'c_valid_leg',
        reservedAmount: 2500,
        amountFCFA: 2500,
        status: 'processing',
        idempotencyKey: 'k_valid_leg',
        createdAt: preCutoffMs,
        providerMode: 'mtn_momo',
        providerReference: '11111111-1111-4111-8111-111111110004',
      },
      [`${COLLECTIONS.WALLET_TRANSACTIONS}/wtx_${docKeyId}`]: {
        uid: 'c_valid_leg',
        idempotencyKey: 'k_valid_leg',
        status: 'processing',
        amountFCFA: 2500,
      },
    });
    const p0Unverified = createP0SecurityService(db as any, secretOpts);
    const blockedRes = await p0Unverified.reconcileWalletPayout({
      adminUid: 'super_1',
      adminEmail: 'Pamphile.gbede@gmail.com',
      targetUid: 'c_valid_leg',
      idempotencyKey: 'k_valid_leg',
      resolution: 'compensate_failed',
      manualRegularization: {
        targetCompartment: 'legacy_historical',
        justification: 'Retrait historique échoué antérieur à la migration juillet 2026',
      },
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.code, 'PAYOUT_S2S_VERIFIER_UNAVAILABLE');

    const p0 = createP0SecurityService(db as any, s2sOpts);
    const res = await p0.reconcileWalletPayout({
      adminUid: 'super_1',
      adminEmail: 'Pamphile.gbede@gmail.com',
      targetUid: 'c_valid_leg',
      idempotencyKey: 'k_valid_leg',
      resolution: 'compensate_failed',
      manualRegularization: {
        targetCompartment: 'legacy_historical',
        justification: 'Retrait historique échoué antérieur à la migration juillet 2026',
      },
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.statusAfter, 'failed');
      assert.equal(res.regularizationTargetCompartment, 'legacy_historical');
    }
    const userDoc = db.docs.get('users/c_valid_leg')!;
    // walletBalanceFCFA brut ne doit JAMAIS être réactivé ou muté
    assert.equal(userDoc.walletBalanceFCFA, 4000);
    // Compartiments actifs intacts
    assert.equal(userDoc.courierWalletBalanceFCFA, 2000);
    // Archive legacy créditée et figée
    assert.equal(userDoc.legacyWalletBalanceFCFA, 6500);
    assert.equal(userDoc.legacyWalletFrozen, true);

    const archiveDocs = Array.from(db.docs.entries()).filter(([k]) =>
      k.startsWith('legacy_wallet_archives/')
    );
    assert.equal(archiveDocs.length, 1);
    assert.equal(archiveDocs[0][1].amountFCFA, 2500);
    assert.equal(archiveDocs[0][1].reconciledBy, 'super_1');
  }
});

// =========================================================================
// FIX E : VERROUILLAGE PRODUCTION DU CUTOFF LEGACY_PAYOUT_CUTOFF_MS
// =========================================================================
test('FIX E: resolveLegacyPayoutCutoffMs enforces bounded cutoff <= DEFAULT_LEGACY_PAYOUT_CUTOFF_MS and <= now in production', () => {
  const prevEnv = process.env.NODE_ENV;
  const prevCutoff = process.env.LEGACY_PAYOUT_CUTOFF_MS;
  try {
    process.env.NODE_ENV = 'production';
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);

    // Par défaut en production sans env -> DEFAULT_LEGACY_PAYOUT_CUTOFF_MS
    delete process.env.LEGACY_PAYOUT_CUTOFF_MS;
    assert.equal(resolveLegacyPayoutCutoffMs(undefined, { isProduction: true, nowMs }), DEFAULT_LEGACY_PAYOUT_CUTOFF_MS);

    // Env future ou > DEFAULT_LEGACY_PAYOUT_CUTOFF_MS -> CONFIGURATION_ERROR
    process.env.LEGACY_PAYOUT_CUTOFF_MS = String(Date.UTC(2027, 0, 1, 0, 0, 0));
    assert.throws(
      () => resolveLegacyPayoutCutoffMs(undefined, { isProduction: true, nowMs }),
      /CONFIGURATION_ERROR/
    );

    // Env invalide -> CONFIGURATION_ERROR
    process.env.LEGACY_PAYOUT_CUTOFF_MS = 'not-a-number';
    assert.throws(
      () => resolveLegacyPayoutCutoffMs(undefined, { isProduction: true, nowMs }),
      /CONFIGURATION_ERROR/
    );

    // Cutoff antérieur ou égal à DEFAULT_LEGACY_PAYOUT_CUTOFF_MS -> accepté
    const earlierCutoff = Date.UTC(2026, 5, 15, 0, 0, 0);
    process.env.LEGACY_PAYOUT_CUTOFF_MS = String(earlierCutoff);
    assert.equal(resolveLegacyPayoutCutoffMs(undefined, { isProduction: true, nowMs }), earlierCutoff);
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevCutoff === undefined) delete process.env.LEGACY_PAYOUT_CUTOFF_MS;
    else process.env.LEGACY_PAYOUT_CUTOFF_MS = prevCutoff;
  }
});

// =========================================================================
// FIX F : VALIDATION POD STRICTE Y COMPRIS POUR ADMIN (PAS DE STRIPPING SILENCIEUX)
// =========================================================================
test('FIX F: completeDeliveryPod strictly validates provided signature/photo URLs even when isAdmin=true and allows admin_override only when omitted', async () => {
  const orderId = 'ORD_POD_ADMIN';
  const validSig = `https://firebasestorage.googleapis.com/v0/b/${OFFICIAL_FIREBASE_STORAGE_BUCKET}/o/pod%2F${orderId}%2Fsig.png`;
  const validPhoto = `https://firebasestorage.googleapis.com/v0/b/${OFFICIAL_FIREBASE_STORAGE_BUCKET}/o/pod%2F${orderId}%2Fphoto.jpg`;
  const crossOrderSig = `https://firebasestorage.googleapis.com/v0/b/${OFFICIAL_FIREBASE_STORAGE_BUCKET}/o/pod%2FOTHER_ORD%2Fsig.png`;

  const makeSeed = () => ({
    'deliveries/ORD_POD_ADMIN': {
      id: '#ORD_POD_ADMIN',
      status: 'en_cours',
      courierId: 'c_pod_1',
      merchantId: 'v_pod_1',
      deliveryFee: 1500,
      itemValueCOD: 5000,
      customerPaymentMode: 'cash_on_delivery',
    },
  });

  // 1) URL externe non fiable fournie par admin -> 400 (jamais nettoyée silencieusement)
  {
    const db = createInMemoryDb(makeSeed());
    const p0 = createP0SecurityService(db as any, { getSecretSalt: () => 'x'.repeat(40) });
    const res = await p0.completeDeliveryPod({
      cleanDocId: orderId,
      callerUid: 'admin_1',
      callerEmail: 'Pamphile.gbede@gmail.com',
      isAdmin: true,
      signatureDataUrl: 'https://evil.example.com/sig.png',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    if (!res.ok) assert.match(res.error, /signature/i);
    assert.equal(db.docs.get('deliveries/ORD_POD_ADMIN')?.status, 'en_cours');
  }

  // 2) URL cross-order (/api/pod/media ou Storage autre commande) fournie par admin -> 400
  {
    const db = createInMemoryDb(makeSeed());
    const p0 = createP0SecurityService(db as any, { getSecretSalt: () => 'x'.repeat(40) });
    const resSig = await p0.completeDeliveryPod({
      cleanDocId: orderId,
      callerUid: 'admin_1',
      callerEmail: 'Pamphile.gbede@gmail.com',
      isAdmin: true,
      signatureDataUrl: crossOrderSig,
    });
    assert.equal(resSig.ok, false);
    assert.equal(resSig.status, 400);
    if (!resSig.ok) assert.match(resSig.error, /signature/i);

    const resPhoto = await p0.completeDeliveryPod({
      cleanDocId: orderId,
      callerUid: 'admin_1',
      callerEmail: 'Pamphile.gbede@gmail.com',
      isAdmin: true,
      photoUrl: `/api/pod/media?path=pod%2FOTHER_ORD%2Fphoto.jpg`,
    });
    assert.equal(resPhoto.ok, false);
    assert.equal(resPhoto.status, 400);
    if (!resPhoto.ok) assert.match(resPhoto.error, /photo/i);
  }

  // 3) Chaîne blanche seule -> 400
  {
    const db = createInMemoryDb(makeSeed());
    const p0 = createP0SecurityService(db as any, { getSecretSalt: () => 'x'.repeat(40) });
    const res = await p0.completeDeliveryPod({
      cleanDocId: orderId,
      callerUid: 'admin_1',
      callerEmail: 'Pamphile.gbede@gmail.com',
      isAdmin: true,
      signatureDataUrl: '   ',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
  }

  // 4) Admin avec URLs Storage valides scopées à la commande -> 200 avec preuves conservées
  {
    const db = createInMemoryDb(makeSeed());
    const p0 = createP0SecurityService(db as any, { getSecretSalt: () => 'x'.repeat(40) });
    const res = await p0.completeDeliveryPod({
      cleanDocId: orderId,
      callerUid: 'admin_1',
      callerEmail: 'Pamphile.gbede@gmail.com',
      isAdmin: true,
      signatureDataUrl: validSig,
      photoUrl: validPhoto,
      signedByName: 'Client Récepteur',
    });
    assert.equal(res.ok, true);
    const saved = db.docs.get('deliveries/ORD_POD_ADMIN')!;
    assert.equal(saved.status, 'livree');
    assert.equal(saved.podData.signatureDataUrl, validSig);
    assert.equal(saved.podData.photoUrl, validPhoto);
  }

  // 5) Admin sans URL (urgence admin_override) -> 200
  {
    const db = createInMemoryDb(makeSeed());
    const p0 = createP0SecurityService(db as any, { getSecretSalt: () => 'x'.repeat(40) });
    const res = await p0.completeDeliveryPod({
      cleanDocId: orderId,
      callerUid: 'admin_1',
      callerEmail: 'Pamphile.gbede@gmail.com',
      isAdmin: true,
      signedByName: 'Clôture urgente',
    });
    assert.equal(res.ok, true);
    const saved = db.docs.get('deliveries/ORD_POD_ADMIN')!;
    assert.equal(saved.podData.type, 'admin_override');
  }
});

// =========================================================================
// FIX G & FIX H : COMPARTIMENTS ISOLÉS À LA CRÉATION & HYDRATATION CLIENT
// =========================================================================
test('FIX G & FIX H: Admin directory creation initializes isolated wallet compartments and client hydration never falls back to legacy walletBalanceFCFA', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const db = createInMemoryDb();
  serverMod.setFirestoreAdminForTests(db as any);
  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'super-tok') return { uid: 'super_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    throw new Error('Unauthorized');
  });

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // Creation livreur -> courierWalletBalanceFCFA: 0, sans walletBalanceFCFA
  const cRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super-tok' },
    body: JSON.stringify({ uid: 'c_isolated_1', role: 'livreur', fullName: 'Bio Livreur' }),
  });
  assert.equal(cRes.status, 201);
  const cDoc = db.docs.get('users/c_isolated_1')!;
  assert.equal(cDoc.courierWalletBalanceFCFA, 0);
  assert.equal('walletBalanceFCFA' in cDoc, false);

  // Creation vendeur -> vendorWalletBalanceFCFA: 0, sans walletBalanceFCFA
  const vRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super-tok' },
    body: JSON.stringify({ uid: 'v_isolated_1', role: 'vendeur', fullName: 'Bénin Shop' }),
  });
  assert.equal(vRes.status, 201);
  const vDoc = db.docs.get('users/v_isolated_1')!;
  assert.equal(vDoc.vendorWalletBalanceFCFA, 0);
  assert.equal('walletBalanceFCFA' in vDoc, false);

  // Anti-tamper sur nouveaux champs aussi (ex: courierWalletBalanceFCFA: 1000)
  const tamperNewRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super-tok' },
    body: JSON.stringify({ uid: 'c_tamper', role: 'livreur', fullName: 'Hacker', courierWalletBalanceFCFA: 5000 }),
  });
  assert.equal(tamperNewRes.status, 400);

  // Hydratation client : mapFirestoreUserToCourier, mapFirestoreUserToMerchant, mergeRemoteUsersIntoAdminLists, createFreshCourierEntity
  const mappedMerchant = mapFirestoreUserToMerchant(
    { uid: 'vm1', role: 'vendeur', walletBalanceFCFA: 75000, legacyWalletFrozen: true },
    'vm1'
  );
  assert.equal(mappedMerchant.vendorWalletBalanceFCFA, 0);
  assert.equal(mappedMerchant.legacyWalletBalanceFCFA, 75000);
  assert.equal(mappedMerchant.legacyWalletFrozen, true);

  const merged = mergeRemoteUsersIntoAdminLists({
    remoteUsers: [
      { uid: 'cm1', role: 'livreur', fullName: 'Coursier Test', walletBalanceFCFA: 50000, legacyWalletFrozen: true },
    ],
    existingMerchants: [],
    existingCouriers: [
      {
        id: 'cm1',
        name: 'Old',
        phone: '',
        avatarInitials: 'OL',
        rating: 5,
        totalDeliveries: 0,
        vehicle: 'Moto',
        zone: 'Cotonou',
        distanceKm: 1,
        etaMinutes: 5,
        status: 'en_ligne',
        walletBalanceFCFA: 50000,
        priceFCFA: 2000,
        commissionFCFA: 0,
        netEarningFCFA: 2000,
      },
    ],
    deliveries: [],
  });
  assert.equal(merged.couriers[0].courierWalletBalanceFCFA, 0);
  assert.equal(merged.couriers[0].legacyWalletBalanceFCFA, 50000);
  assert.equal(merged.couriers[0].walletBalanceFCFA, undefined);

  const fresh = createFreshCourierEntity({ uid: 'fresh_1', fullName: 'Fresh Courier' });
  assert.equal(fresh.courierWalletBalanceFCFA, 0);
  assert.equal(fresh.walletBalanceFCFA, undefined);
});

// =========================================================================
// FIX K & FIX L : RBAC SUPER ADMIN POUR OVERRIDE NET > BRUT & DATE STRICTE
// =========================================================================
test('FIX K & FIX L: POST /api/admin/settlements enforces super_admin finance.settlement_override for net>gross, logs full audit metadata, and strictly validates settledDateIso without fallback', async (t) => {
  const serverMod = await import('../../server');
  const server = http.createServer(serverMod.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Vérification matrice RBAC statique
  assert.ok(ALL_ADMIN_PERMISSIONS.includes('finance.settlement_override'));
  assert.ok(ADMIN_ROLE_PERMISSIONS.super_admin.includes('finance.settlement_override'));
  assert.equal(ADMIN_ROLE_PERMISSIONS.admin_financier.includes('finance.settlement_override'), false);
  assert.equal(ADMIN_ROLE_PERMISSIONS.admin_general.includes('finance.settlement_override'), false);

  const db = createInMemoryDb({
    'admins/financier_1': {
      uid: 'financier_1',
      email: 'finance@livralink.bj',
      roleId: 'admin_financier',
      isActive: true,
    },
    'admins/general_1': {
      uid: 'general_1',
      email: 'general@livralink.bj',
      roleId: 'admin_general',
      isActive: true,
    },
    'deliveries/ORD_K_1': {
      id: '#ORD_K_1',
      merchantId: 'v_k_1',
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 10000,
      status: 'livree',
    },
    'deliveries/ORD_K_2': {
      id: '#ORD_K_2',
      merchantId: 'v_k_1',
      customerPaymentMode: 'full_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 10000,
      status: 'livree',
    },
  });

  serverMod.setFirestoreAdminForTests(db as any);
  serverMod.setTokenVerifierForTests(async (tok: string) => {
    if (tok === 'super-tok') return { uid: 'super_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
    if (tok === 'fin-tok') return { uid: 'financier_1', email: 'finance@livralink.bj', email_verified: true };
    if (tok === 'gen-tok') return { uid: 'general_1', email: 'general@livralink.bj', email_verified: true };
    throw new Error('Unauthorized');
  });

  t.after(async () => {
    serverMod.setFirestoreAdminForTests(null);
    serverMod.setTokenVerifierForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // FIX K1 : admin_financier avec finance.manage ne peut PAS activer allowNetExceedingGross -> 403
  const finOverrideRes = await fetch(`${baseUrl}/api/admin/settlements`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fin-tok' },
    body: JSON.stringify({
      batchReference: 'BATCH-OVER-FIN',
      settledDateIso: '2026-12-20',
      grossAmountFCFA: 10000,
      netReceivedAmountFCFA: 11000,
      proofUrl: VALID_SETTLEMENT_PROOF,
      orderDocIds: ['ORD_K_1'],
      allowNetExceedingGross: true,
      netExceedingGrossReason: 'Tentative dépassement par admin financier',
    }),
  });
  assert.equal(finOverrideRes.status, 403);
  assert.equal((await finOverrideRes.json()).code, 'SETTLEMENT_OVERRIDE_FORBIDDEN');

  // FIX K2 : admin_general sans super_admin ne peut PAS activer allowNetExceedingGross -> 403
  const genOverrideRes = await fetch(`${baseUrl}/api/admin/settlements`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gen-tok' },
    body: JSON.stringify({
      batchReference: 'BATCH-OVER-GEN',
      settledDateIso: '2026-12-20',
      grossAmountFCFA: 10000,
      netReceivedAmountFCFA: 11000,
      proofUrl: VALID_SETTLEMENT_PROOF,
      orderDocIds: ['ORD_K_1'],
      allowNetExceedingGross: true,
      netExceedingGrossReason: 'Tentative dépassement par admin general',
    }),
  });
  assert.equal(genOverrideRes.status, 403);
  assert.equal((await genOverrideRes.json()).code, 'SETTLEMENT_OVERRIDE_FORBIDDEN');

  // FIX L : dates manquantes, invalides, calendrier faux ou futures -> 400 sans jamais fallback sur new Date()
  for (const badDate of ['', '   ', '12/01/2026', '2026-02-30', '2026-13-01', '2099-01-01T00:00:00.000Z']) {
    const resBadDate = await fetch(`${baseUrl}/api/admin/settlements`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super-tok' },
      body: JSON.stringify({
        batchReference: `BATCH-DATE-${badDate.length}`,
        settledDateIso: badDate,
        grossAmountFCFA: 10000,
        netReceivedAmountFCFA: 9800,
        proofUrl: VALID_SETTLEMENT_PROOF,
        orderDocIds: ['ORD_K_1'],
      }),
    });
    assert.equal(resBadDate.status, 400, `Expected 400 for settledDateIso="${badDate}"`);
    const errPayload = await resBadDate.json();
    assert.ok(
      errPayload.code === 'INVALID_SETTLED_DATE' || errPayload.code === 'FUTURE_SETTLED_DATE_FORBIDDEN',
      `Unexpected code ${errPayload.code} for "${badDate}"`
    );
  }

  // Vérification directe parseStrictSettlementDateIso sur cas valides et timezone ISO
  const parsedDateOnly = parseStrictSettlementDateIso('2026-12-27', Date.UTC(2026, 11, 28, 12, 0, 0));
  assert.equal(parsedDateOnly.ok, true);
  if (parsedDateOnly.ok) assert.equal(parsedDateOnly.iso, '2026-12-27T00:00:00.000Z');

  const parsedOffset = parseStrictSettlementDateIso('2026-12-28T01:00:00+01:00', Date.UTC(2026, 11, 28, 12, 0, 0));
  assert.equal(parsedOffset.ok, true);
  if (parsedOffset.ok) assert.equal(parsedOffset.iso, '2026-12-28T00:00:00.000Z');

  // FIX K3 : SuperAdmin autorisé pour allowNetExceedingGross -> 201 + audit complet vérifié
  const superOverrideRes = await fetch(`${baseUrl}/api/admin/settlements`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super-tok' },
    body: JSON.stringify({
      batchReference: 'BATCH-SUPER-OVER-2026',
      settledDateIso: '2026-12-20',
      grossAmountFCFA: 10000,
      netReceivedAmountFCFA: 10450,
      proofUrl: VALID_SETTLEMENT_PROOF,
      orderDocIds: ['ORD_K_2'],
      allowNetExceedingGross: true,
      netExceedingGrossReason: 'Régularisation avoir SasPay validée par le SuperAdmin',
    }),
  });
  assert.equal(superOverrideRes.status, 201);
  const superBody = await superOverrideRes.json();
  assert.equal(superBody.success, true);
  assert.equal(superBody.settledDateIso, '2026-12-20T00:00:00.000Z');

  const auditLogs = Array.from(db.docs.entries())
    .filter(([k]) => k.startsWith('admin_audit_logs/'))
    .map(([, v]) => v);
  const overrideDeniedLogs = auditLogs.filter((l) => l.action === 'PSP_SETTLEMENT_OVERRIDE_DENIED' && l.result === 'denied');
  assert.equal(overrideDeniedLogs.length, 2);

  const recordedLog = auditLogs.find((l) => l.action === 'PSP_SETTLEMENT_BATCH_RECORDED');
  assert.ok(recordedLog);
  assert.equal(recordedLog.newValue.batchReference, 'BATCH-SUPER-OVER-2026');
  assert.equal(recordedLog.newValue.settledDateIso, '2026-12-20T00:00:00.000Z');
  assert.equal(recordedLog.newValue.grossAmountFCFA, 10000);
  assert.equal(recordedLog.newValue.netReceivedAmountFCFA, 10450);
  assert.equal(recordedLog.newValue.observedFeeDeltaFCFA, -450);
  assert.equal(recordedLog.newValue.netExceedingGrossJustified, true);
  assert.equal(recordedLog.newValue.netExceedingGrossReason, 'Régularisation avoir SasPay validée par le SuperAdmin');
  assert.equal(recordedLog.newValue.adminRole, 'super_admin');
  assert.deepEqual(recordedLog.newValue.settledOrders, ['ORD_K_2']);
});
