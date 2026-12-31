import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildSasPayCancelCheckoutSessionPlan,
  buildSasPayCheckoutSessionPlan,
  buildSasPayCheckoutSessionStatusPlan,
  buildSasPayGetCheckoutSessionPlan,
  buildSasPayListCheckoutSessionsPlan,
  SASPAY_DOCUMENTED_WEBHOOK_EVENTS,
} from '../server/mobileMoneyAdapters';
import {
  cancelSasPayCheckoutSessionOnServer,
  getSasPayCheckoutSessionOnServer,
  getSasPayCheckoutSessionStatusOnServer,
  listSasPayCheckoutSessionsOnServer,
} from '../server/mobileMoneyProvider';
import {
  cancelAdminSasPayCheckoutSession,
  createAdminSasPayCheckoutSession,
  getAdminSasPayOverview,
  handleMobileMoneyWebhook,
  PAYMENT_SESSIONS_COLLECTION,
  verifyAdminSasPayCheckoutSession,
} from '../server/paymentService';
import type { P0FirestoreLike } from '../server/p0Security';

const SASPAY_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  SASPAY_ENVIRONMENT: 'sandbox',
  SASPAY_API_BASE_URL: 'https://sandbox-api.saspay.me/api/v1',
  SASPAY_SANDBOX_API_KEY: 'sk_test_saspay_admin_secret_123456',
  SASPAY_SANDBOX_WEBHOOK_SECRET: 'whsec_test_saspay_admin_secret_9876543210',
  SASPAY_ENABLED_NETWORKS: 'mtn_bj',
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
    get: async () => makeSnap(docPath),
    set: async (data: Record<string, any>) => {
      store.set(docPath, structuredClone(data));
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
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: Record<string, any>) => {
          store.set(ref.path, structuredClone(data));
        },
        update: (ref: any, patch: Record<string, any>) => {
          const existing = store.get(ref.path);
          if (!existing) throw new Error(`Document not found in tx: ${ref.path}`);
          store.set(ref.path, { ...structuredClone(existing), ...structuredClone(patch) });
        },
        delete: (ref: any) => {
          store.delete(ref.path);
        },
      };
      return fn(tx);
    },
  };

  return db;
}

test('SasPay adapters cover all official checkout-sessions endpoints and 13 webhook events', () => {
  assert.equal(SASPAY_DOCUMENTED_WEBHOOK_EVENTS.length, 13);
  for (const evt of [
    'transaction.created',
    'transaction.success',
    'transaction.failed',
    'transaction.cancelled',
    'settlement.requested',
    'settlement.approved',
    'settlement.success',
    'settlement.failed',
    'settlement.cancelled',
    'wallet_transfer.requested',
    'wallet_transfer.completed',
    'wallet_transfer.rejected',
    'webhook.test',
  ]) {
    assert.ok((SASPAY_DOCUMENTED_WEBHOOK_EVENTS as readonly string[]).includes(evt), `missing ${evt}`);
  }

  const createPlan = buildSasPayCheckoutSessionPlan({
    baseUrl: 'https://sandbox-api.saspay.me/api/v1/',
    apiKey: 'sk_test_abc',
    amountFCFA: 7500,
    description: 'Facture admin #101',
    customerPhone: '0197001122',
    customerEmail: 'client@example.com',
    returnUrl: 'https://livralink.oxy-dev.cc/?view=admin&tab=saspay',
    metadata: { operationType: 'admin_checkout' },
  });
  assert.equal(createPlan.url, 'https://sandbox-api.saspay.me/api/v1/checkout-sessions/');
  assert.equal(createPlan.method, 'POST');
  const createBody = JSON.parse(createPlan.body || '{}');
  assert.equal(createBody.amount, '7500.00');
  assert.equal(createBody.currency, 'XOF');
  assert.equal(createBody.customer_phone, '+2290197001122');

  const listPlan = buildSasPayListCheckoutSessionsPlan({
    baseUrl: 'https://sandbox-api.saspay.me/api/v1',
    apiKey: 'sk_test_abc',
    status: 'pending',
    pageSize: 25,
    page: 2,
  });
  assert.equal(
    listPlan.url,
    'https://sandbox-api.saspay.me/api/v1/checkout-sessions/?status=PENDING&page_size=25&page=2'
  );
  assert.equal(listPlan.method, 'GET');

  const getPlan = buildSasPayGetCheckoutSessionPlan({
    baseUrl: 'https://sandbox-api.saspay.me/api/v1',
    apiKey: 'sk_test_abc',
    sessionId: 'cs_123',
  });
  assert.equal(getPlan.url, 'https://sandbox-api.saspay.me/api/v1/checkout-sessions/cs_123/');

  const statusPlan = buildSasPayCheckoutSessionStatusPlan({
    baseUrl: 'https://sandbox-api.saspay.me/api/v1',
    apiKey: 'sk_test_abc',
    sessionId: 'cs_123',
  });
  assert.equal(statusPlan.url, 'https://sandbox-api.saspay.me/api/v1/checkout-sessions/cs_123/status/');

  const cancelPlan = buildSasPayCancelCheckoutSessionPlan({
    baseUrl: 'https://sandbox-api.saspay.me/api/v1',
    apiKey: 'sk_test_abc',
    sessionId: 'cs_123',
  });
  assert.equal(cancelPlan.url, 'https://sandbox-api.saspay.me/api/v1/checkout-sessions/cs_123/cancel/');
  assert.equal(cancelPlan.method, 'POST');
});

test('Admin SasPay server helpers list, inspect, check status, and cancel checkout sessions safely', async () => {
  const listRes = await listSasPayCheckoutSessionsOnServer({
    status: 'PENDING',
    env: SASPAY_ENV,
    httpGet: async (url) => {
      assert.equal(
        url,
        'https://sandbox-api.saspay.me/api/v1/checkout-sessions/?status=PENDING&page_size=50'
      );
      return {
        ok: true,
        status: 200,
        json: async () => ({
          count: 1,
          results: [
            {
              id: 'cs_remote_1',
              slug: 'facture-101',
              checkout_url: 'https://sandbox-checkout.saspay.me/facture-101',
              amount: '5000.00',
              currency: 'XOF',
              description: 'Facture #101',
              status: 'PENDING',
              customer_email: 'client@bj.test',
              expires_at: '2026-12-28T12:00:00Z',
            },
            {
              id: 'cs_unsafe_url',
              checkout_url: 'javascript:alert(1)',
              amount: '1000.00',
              currency: 'XOF',
              description: 'Unsafe URL test',
              status: 'PENDING',
            },
          ],
        }),
      };
    },
  });

  assert.equal(listRes.ok, true);
  assert.equal(listRes.sessions?.length, 2);
  assert.equal(listRes.sessions?.[0].amountFCFA, 5000);
  assert.equal(listRes.sessions?.[0].checkoutUrl, 'https://sandbox-checkout.saspay.me/facture-101');
  assert.equal(listRes.sessions?.[1].checkoutUrl, null); // Blocks non-HTTPS URLs

  const detailRes = await getSasPayCheckoutSessionOnServer({
    sessionId: 'cs_remote_1',
    env: SASPAY_ENV,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          id: 'cs_remote_1',
          amount: '5000.00',
          currency: 'XOF',
          status: 'PAID',
          transaction: 'pay_tx_99',
          checkout_url: 'https://sandbox-checkout.saspay.me/facture-101',
        },
      }),
    }),
  });
  assert.equal(detailRes.ok, true);
  assert.equal(detailRes.session?.status, 'PAID');
  assert.equal(detailRes.session?.transaction, 'pay_tx_99');

  const statusRes = await getSasPayCheckoutSessionStatusOnServer({
    sessionId: 'cs_remote_1',
    env: SASPAY_ENV,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id: 'cs_remote_1',
        status: 'EXPIRED',
        expires_at: '2026-12-27T00:00:00Z',
      }),
    }),
  });
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.sessionStatus, 'EXPIRED');

  const cancelRes = await cancelSasPayCheckoutSessionOnServer({
    sessionId: 'cs_remote_1',
    env: SASPAY_ENV,
    httpPost: async (url) => {
      assert.equal(url, 'https://sandbox-api.saspay.me/api/v1/checkout-sessions/cs_remote_1/cancel/');
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'cs_remote_1', status: 'CANCELLED' }),
      };
    },
  });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.sessionStatus, 'CANCELLED');
});

test('Admin Checkout lifecycle: create standalone, verify S2S, webhook update, cancel, and overview hides secrets', async () => {
  const db = createFakeFirestore();
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  // Create standalone admin checkout session
  const created = await createAdminSasPayCheckoutSession(db, {
    adminUid: 'admin_1',
    amountFCFA: 12000,
    description: 'Paiement partenaire Cotonou',
    customerName: 'Boutique Test',
    customerEmail: 'boutique@test.bj',
    customerPhone: '0197009988',
    env: SASPAY_ENV,
    nowMs,
    httpPost: async () => ({
      ok: true,
      status: 201,
      json: async () => ({
        data: {
          id: 'cs_admin_01',
          slug: 'partenaire-cotonou',
          transaction: 'pay_admin_01',
          checkout_url: 'https://sandbox-checkout.saspay.me/partenaire-cotonou',
          status: 'PENDING',
          expires_at: '2026-12-28T10:00:00Z',
        },
      }),
    }),
  });
  assert.equal(created.ok, true);
  assert.equal(created.session?.sessionId, 'cs_admin_01');
  assert.equal(created.session?.operationType, 'admin_checkout');

  // Webhook transaction.created logs without marking paid
  const createdRaw = JSON.stringify({
    event: 'transaction.created',
    event_id: 'evt_created_1',
    data: {
      id: 'pay_admin_01',
      amount: '12000.00',
      currency: 'XOF',
      status: 'PENDING',
      metadata: { operationType: 'admin_checkout', sessionId: 'cs_admin_01' },
    },
  });
  const whCreated = await handleMobileMoneyWebhook(db, {
    rawBody: createdRaw,
    headers: {
      'x-webhook-event': 'transaction.created',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(createdRaw, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, nowSec),
    },
    env: SASPAY_ENV,
    nowMs,
  });
  assert.equal(whCreated.ok, true);
  assert.equal(whCreated.code, 'EVENT_ACKNOWLEDGED_NO_CREDIT');
  assert.equal(db.store.get(`${PAYMENT_SESSIONS_COLLECTION}/ps_cs_admin_01`)?.status, 'pending');

  // Webhook transaction.success verifies S2S and updates standalone session to approved
  const successRaw = JSON.stringify({
    event: 'transaction.success',
    event_id: 'evt_success_1',
    data: {
      id: 'pay_admin_01',
      amount: '12000.00',
      currency: 'XOF',
      status: 'SUCCESS',
      metadata: { operationType: 'admin_checkout', sessionId: 'cs_admin_01' },
    },
  });
  const whSuccess = await handleMobileMoneyWebhook(db, {
    rawBody: successRaw,
    headers: {
      'x-webhook-event': 'transaction.success',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(successRaw, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, nowSec),
    },
    env: SASPAY_ENV,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          id: 'pay_admin_01',
          amount: '12000.00',
          currency: 'XOF',
          status: 'SUCCESS',
          metadata: { operationType: 'admin_checkout', sessionId: 'cs_admin_01' },
        },
      }),
    }),
  });
  assert.equal(whSuccess.ok, true);
  assert.equal(whSuccess.type, 'admin_checkout');
  assert.equal(whSuccess.paymentStatus, 'paid');
  assert.equal(db.store.get(`${PAYMENT_SESSIONS_COLLECTION}/ps_cs_admin_01`)?.status, 'approved');

  // Webhook test event
  const testRaw = JSON.stringify({
    event: 'webhook.test',
    event_id: 'evt_test_1',
    data: { id: 'test_1', reference: 'admin_diag' },
  });
  const whTest = await handleMobileMoneyWebhook(db, {
    rawBody: testRaw,
    headers: {
      'x-webhook-event': 'webhook.test',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(testRaw, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, nowSec),
    },
    env: SASPAY_ENV,
    nowMs,
  });
  assert.equal(whTest.ok, true);
  assert.equal(whTest.type, 'webhook_test');
  assert.equal(whTest.code, 'WEBHOOK_TEST_ACKNOWLEDGED');

  // Settlement & wallet_transfer webhook events acknowledged & deduplicated
  const settleRaw = JSON.stringify({
    event: 'settlement.success',
    event_id: 'evt_settle_1',
    data: { id: 'stl_1', amount: '50000.00', currency: 'XOF' },
  });
  const whSettle1 = await handleMobileMoneyWebhook(db, {
    rawBody: settleRaw,
    headers: {
      'x-webhook-event': 'settlement.success',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(settleRaw, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, nowSec),
    },
    env: SASPAY_ENV,
    nowMs,
  });
  const whSettle2 = await handleMobileMoneyWebhook(db, {
    rawBody: settleRaw,
    headers: {
      'x-webhook-event': 'settlement.success',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(settleRaw, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, nowSec),
    },
    env: SASPAY_ENV,
    nowMs,
  });
  assert.equal(whSettle1.ok, true);
  assert.equal(whSettle1.type, 'settlement');
  assert.equal(whSettle2.duplicate, true);

  // Cancel a second session updates local session + order lock
  db.store.set(`${PAYMENT_SESSIONS_COLLECTION}/ps_cs_cancel_me`, {
    id: 'ps_cs_cancel_me',
    sessionId: 'cs_cancel_me',
    orderDocId: 'ORD_99',
    status: 'pending',
    amountFCFA: 3000,
    createdAt: nowMs,
  });
  db.store.set(`${PAYMENT_SESSIONS_COLLECTION}/pslock_ORD_99`, {
    id: 'pslock_ORD_99',
    sessionId: 'cs_cancel_me',
    orderDocId: 'ORD_99',
    status: 'ready',
  });
  const cancelAdmin = await cancelAdminSasPayCheckoutSession(db, {
    sessionId: 'cs_cancel_me',
    env: SASPAY_ENV,
    nowMs,
    httpPost: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'cs_cancel_me', status: 'CANCELLED' }),
    }),
  });
  assert.equal(cancelAdmin.ok, true);
  assert.equal(db.store.get(`${PAYMENT_SESSIONS_COLLECTION}/ps_cs_cancel_me`)?.status, 'cancelled');
  assert.equal(db.store.get(`${PAYMENT_SESSIONS_COLLECTION}/pslock_ORD_99`)?.status, 'cancelled');

  // Verify standalone session S2S
  const verifyAdmin = await verifyAdminSasPayCheckoutSession(db, {
    adminUid: 'admin_1',
    sessionId: 'cs_admin_01',
    env: SASPAY_ENV,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: { id: 'pay_admin_01', amount: '12000.00', currency: 'XOF', status: 'SUCCESS' },
      }),
    }),
  });
  assert.equal(verifyAdmin.ok, true);
  assert.equal(verifyAdmin.paymentStatus, 'paid');

  // Overview aggregates KPIs & NEVER leaks secrets
  const overview = await getAdminSasPayOverview(db, {
    env: SASPAY_ENV,
    appOrigin: 'https://livralink.oxy-dev.cc',
  });
  assert.equal(overview.config.ready, true);
  assert.equal(overview.config.hasApiKey, true);
  assert.equal(overview.config.hasWebhookSecret, true);
  assert.equal(overview.webhooks.primaryUrl, 'https://livralink.oxy-dev.cc/api/webhooks/saspay');
  assert.equal(overview.webhooks.legacyAliasUrl, 'https://livralink.oxy-dev.cc/api/webhooks/mobile-money');
  assert.equal(overview.kpis.totalSessions, 2); // lock doc excluded
  assert.equal(overview.kpis.paidSessions, 1);
  assert.equal(overview.kpis.confirmedVolumeFCFA, 12000);
  assert.equal(overview.kpis.failedOrCancelledSessions, 1);
  assert.equal(overview.kpis.testWebhooksReceived, 1);
  const serializedOverview = JSON.stringify(overview);
  assert.equal(serializedOverview.includes(SASPAY_ENV.SASPAY_SANDBOX_API_KEY!), false);
  assert.equal(serializedOverview.includes(SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!), false);
});

test('Server and Admin UI contract: raw body parser covers /api/webhooks/saspay and AdminConsole mounts AdminSasPayPanel', () => {
  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const adminConsoleSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/views/AdminConsole.tsx'), 'utf8');
  const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/admin/AdminSasPayPanel.tsx'), 'utf8');

  assert.ok(serverSrc.includes("req.path === '/api/webhooks/saspay'"));
  assert.ok(serverSrc.includes("app.post('/api/webhooks/saspay'"));
  assert.ok(serverSrc.includes("app.get('/api/admin/saspay/overview'"));
  assert.ok(serverSrc.includes("app.get('/api/admin/saspay/checkout-sessions'"));
  assert.ok(serverSrc.includes("app.post('/api/admin/saspay/checkout-sessions'"));
  assert.ok(serverSrc.includes("app.post('/api/admin/saspay/webhooks/test'"));
  assert.ok(adminConsoleSrc.includes('AdminSasPayPanel'));
  assert.ok(adminConsoleSrc.includes("id: 'saspay'"));
  assert.equal(panelSrc.includes('dangerouslySetInnerHTML'), false);
  assert.equal(panelSrc.includes('SASPAY_API_KEY='), false);
  assert.ok(serverSrc.includes('SASPAY_IAM_DENIED_MESSAGE'));
  assert.ok(serverSrc.includes("code: 'IAM_PERMISSION_DENIED'"));
  assert.equal(serverSrc.includes('process.env.SASPAY_WEBHOOK_SECRET || process.env.MOBILE_MONEY_WEBHOOK_SECRET'), false);
});

test('getAdminSasPayOverview degrades gracefully on Firestore PERMISSION_DENIED and null db without leaking secrets', async () => {
  const deniedDb: any = {
    doc: () => {
      throw new Error('unexpected doc call');
    },
    collection: () => ({
      doc: () => {
        throw new Error('unexpected collection.doc call');
      },
      where: () => ({ limit: () => ({ get: async () => ({ docs: [] }) }), get: async () => ({ docs: [] }) }),
      limit: () => ({
        get: async () => {
          const err: any = new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.');
          err.code = 7;
          throw err;
        },
      }),
      get: async () => {
        const err: any = new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.');
        err.code = 7;
        throw err;
      },
    }),
    runTransaction: async () => {
      throw new Error('unexpected tx call');
    },
  };

  const deniedOverview = await getAdminSasPayOverview(deniedDb, {
    env: SASPAY_ENV,
    appOrigin: 'https://livralink.oxy-dev.cc',
  });
  assert.equal(deniedOverview.storageStatus, 'iam_permission_denied');
  assert.ok(deniedOverview.storageWarning && deniedOverview.storageWarning.length > 10);
  assert.equal(deniedOverview.config.ready, true);
  assert.equal(deniedOverview.config.hasApiKey, true);
  assert.equal(deniedOverview.config.hasWebhookSecret, true);
  assert.equal(deniedOverview.webhooks.primaryUrl, 'https://livralink.oxy-dev.cc/api/webhooks/saspay');
  assert.equal(deniedOverview.webhooks.documentedEvents.length, 13);
  assert.equal(deniedOverview.kpis.totalSessions, 0);
  assert.deepEqual(deniedOverview.sessions, []);
  assert.deepEqual(deniedOverview.recentWebhooks, []);
  const serialized = JSON.stringify(deniedOverview);
  assert.equal(serialized.includes(SASPAY_ENV.SASPAY_SANDBOX_API_KEY!), false);
  assert.equal(serialized.includes(SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!), false);

  const nullDbOverview = await getAdminSasPayOverview(null, {
    env: SASPAY_ENV,
    appOrigin: 'https://livralink.oxy-dev.cc',
  });
  assert.equal(nullDbOverview.storageStatus, 'firestore_unavailable');
  assert.equal(nullDbOverview.config.ready, true);
  assert.deepEqual(nullDbOverview.sessions, []);
});

test('admin_checkout atomicity: concurrent success, no downgrade after approved, tx id mismatch 409, and rollback on write error', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const baseDb = createFakeFirestore({
    [`${PAYMENT_SESSIONS_COLLECTION}/ps_cs_adm_atomic`]: {
      id: 'ps_cs_adm_atomic',
      sessionId: 'cs_adm_atomic',
      providerTransactionId: 'pay_adm_atomic_1',
      operationType: 'admin_checkout',
      amountFCFA: 15000,
      currency: 'XOF',
      status: 'pending',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
  });

  // Serialize runTransaction to mirror real Firestore optimistic concurrency isolation
  let txQueue = Promise.resolve();
  let failNextCommit = false;
  const db: any = {
    ...baseDb,
    store: baseDb.store,
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const prev = txQueue;
      let release!: () => void;
      txQueue = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        const stagedSets = new Map<string, Record<string, any>>();
        const stagedUpdates = new Map<string, Record<string, any>>();
        const tx = {
          get: async (ref: any) => ref.get(),
          set: (ref: any, data: Record<string, any>) => {
            stagedSets.set(ref.path, structuredClone(data));
          },
          update: (ref: any, patch: Record<string, any>) => {
            stagedUpdates.set(ref.path, structuredClone(patch));
          },
          delete: (ref: any) => {
            baseDb.store.delete(ref.path);
          },
        };
        const result = await fn(tx);
        if (failNextCommit) {
          failNextCommit = false;
          throw new Error('SIMULATED_FIRESTORE_COMMIT_FAILURE');
        }
        for (const [docPath, patch] of stagedUpdates.entries()) {
          const existing = baseDb.store.get(docPath);
          if (!existing) throw new Error(`Document not found in tx: ${docPath}`);
          baseDb.store.set(docPath, { ...structuredClone(existing), ...patch });
        }
        for (const [docPath, data] of stagedSets.entries()) {
          baseDb.store.set(docPath, data);
        }
        return result;
      } finally {
        release();
      }
    },
  };

  // D1. Mismatched providerTransactionId -> 409 PROVIDER_TX_ID_MISMATCH
  const mismatchTxRaw = JSON.stringify({
    event: 'transaction.success',
    event_id: 'evt_adm_tx_mismatch',
    data: {
      id: 'pay_adm_WRONG_ID',
      amount: '15000.00',
      currency: 'XOF',
      status: 'SUCCESS',
      metadata: { operationType: 'admin_checkout', sessionId: 'cs_adm_atomic' },
    },
  });
  const mismatchTxRes = await handleMobileMoneyWebhook(db, {
    rawBody: mismatchTxRaw,
    headers: {
      'x-webhook-event': 'transaction.success',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(mismatchTxRaw, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, nowSec),
    },
    env: SASPAY_ENV,
    nowMs,
  });
  assert.equal(mismatchTxRes.ok, false);
  assert.equal(mismatchTxRes.status, 409);
  assert.equal(mismatchTxRes.code, 'PROVIDER_TX_ID_MISMATCH');

  // D2. Firestore commit error inside transaction -> ZERO partial update
  const successRaw = JSON.stringify({
    event: 'transaction.success',
    event_id: 'evt_adm_atomic_ok',
    data: {
      id: 'pay_adm_atomic_1',
      amount: '15000.00',
      currency: 'XOF',
      status: 'SUCCESS',
      metadata: { operationType: 'admin_checkout', sessionId: 'cs_adm_atomic' },
    },
  });
  const successHeaders = {
    'x-webhook-event': 'transaction.success',
    'x-webhook-timestamp': String(nowSec),
    'x-webhook-signature': signSasPayWebhook(successRaw, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, nowSec),
  };
  const s2sSuccessGet = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: {
        id: 'pay_adm_atomic_1',
        amount: '15000.00',
        currency: 'XOF',
        status: 'SUCCESS',
        metadata: { operationType: 'admin_checkout', sessionId: 'cs_adm_atomic' },
      },
    }),
  });

  failNextCommit = true;
  await assert.rejects(
    () =>
      handleMobileMoneyWebhook(db, {
        rawBody: successRaw,
        headers: successHeaders,
        env: SASPAY_ENV,
        nowMs,
        httpGet: s2sSuccessGet,
      }),
    /SIMULATED_FIRESTORE_COMMIT_FAILURE/
  );
  assert.equal(db.store.get(`${PAYMENT_SESSIONS_COLLECTION}/ps_cs_adm_atomic`)?.status, 'pending');
  const webhookCountAfterRollback = Array.from(baseDb.store.keys()).filter((k) => k.startsWith('webhook_events/')).length;
  assert.equal(webhookCountAfterRollback, 0);

  // D3. Two concurrent transaction.success webhooks -> exactly one effective write, one duplicate: true
  const [r1, r2] = await Promise.all([
    handleMobileMoneyWebhook(db, {
      rawBody: successRaw,
      headers: successHeaders,
      env: SASPAY_ENV,
      nowMs,
      httpGet: s2sSuccessGet,
    }),
    handleMobileMoneyWebhook(db, {
      rawBody: successRaw,
      headers: successHeaders,
      env: SASPAY_ENV,
      nowMs,
      httpGet: s2sSuccessGet,
    }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal([r1.duplicate, r2.duplicate].filter((d) => d === false).length, 1);
  assert.equal([r1.duplicate, r2.duplicate].filter((d) => d === true).length, 1);
  assert.equal(db.store.get(`${PAYMENT_SESSIONS_COLLECTION}/ps_cs_adm_atomic`)?.status, 'approved');

  // D4. Late transaction.failed webhook after approved -> never downgrades status
  const lateFailRaw = JSON.stringify({
    event: 'transaction.failed',
    event_id: 'evt_adm_late_fail',
    data: {
      id: 'pay_adm_atomic_1',
      amount: '15000.00',
      currency: 'XOF',
      status: 'FAILED',
      metadata: { operationType: 'admin_checkout', sessionId: 'cs_adm_atomic' },
    },
  });
  const lateFailRes = await handleMobileMoneyWebhook(db, {
    rawBody: lateFailRaw,
    headers: {
      'x-webhook-event': 'transaction.failed',
      'x-webhook-timestamp': String(nowSec),
      'x-webhook-signature': signSasPayWebhook(lateFailRaw, SASPAY_ENV.SASPAY_SANDBOX_WEBHOOK_SECRET!, nowSec),
    },
    env: SASPAY_ENV,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          id: 'pay_adm_atomic_1',
          amount: '15000.00',
          currency: 'XOF',
          status: 'FAILED',
          metadata: { operationType: 'admin_checkout', sessionId: 'cs_adm_atomic' },
        },
      }),
    }),
  });
  assert.equal(lateFailRes.ok, true);
  assert.equal(lateFailRes.duplicate, true);
  assert.equal(lateFailRes.alreadyTerminal, true);
  assert.equal(db.store.get(`${PAYMENT_SESSIONS_COLLECTION}/ps_cs_adm_atomic`)?.status, 'approved');

  // D5. verifyAdminSasPayCheckoutSession also never downgrades an already approved session
  const verifyDowngradeAttempt = await verifyAdminSasPayCheckoutSession(db, {
    adminUid: 'admin_1',
    sessionId: 'cs_adm_atomic',
    env: SASPAY_ENV,
    nowMs,
    httpGet: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: { id: 'pay_adm_atomic_1', amount: '15000.00', currency: 'XOF', status: 'FAILED' },
      }),
    }),
  });
  assert.equal(verifyDowngradeAttempt.ok, true);
  assert.equal(verifyDowngradeAttempt.paymentStatus, 'paid');
  assert.equal(verifyDowngradeAttempt.sessionStatus, 'PAID');
  assert.equal(db.store.get(`${PAYMENT_SESSIONS_COLLECTION}/ps_cs_adm_atomic`)?.status, 'approved');
});


