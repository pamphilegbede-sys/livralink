import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';

process.env.NODE_ENV = 'test';
process.env.OTP_SECRET_SALT = process.env.OTP_SECRET_SALT || 'scalability_test_secret_salt_min_32_chars_ok';

import {
  invalidateAdminContextCache,
  resolveAdminContext,
} from '../server/adminRbac';
import {
  fetchActiveCouriersForVendorListing,
  listSanitizedCouriersForVendors,
  updateCourierAvailabilityAndGps,
} from '../server/dispatchService';
import { listCompatibleParcelsForCourier } from '../server/tourBatchService';
import { serverApiResponseCache } from '../server/performanceCache';

type DocMap = Record<string, Record<string, any>>;

interface QueryLog {
  collection: string;
  filters: Array<[string, string, any]>;
  orderBys: Array<[string, string]>;
  limit?: number;
}

function createScalabilityMockDb(initial: Record<string, DocMap>) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(initial)) {
    const colMap = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      colMap.set(id, { ...data });
    }
    store.set(col, colMap);
  }

  let docGets = 0;
  let queryRuns = 0;
  const queryLogs: QueryLog[] = [];

  const getColMap = (name: string) => {
    let m = store.get(name);
    if (!m) {
      m = new Map();
      store.set(name, m);
    }
    return m;
  };

  const makeSnap = (id: string, data: Record<string, any> | undefined) => ({
    id,
    exists: data !== undefined,
    data: () => (data ? { ...data } : undefined),
  });

  const makeQuery = (
    colName: string,
    filters: Array<[string, string, any]> = [],
    orderBys: Array<[string, string]> = [],
    maxLimit?: number
  ): any => ({
    where(field: string, op: string, value: any) {
      return makeQuery(colName, [...filters, [field, op, value]], orderBys, maxLimit);
    },
    orderBy(field: string, dir = 'asc') {
      return makeQuery(colName, filters, [...orderBys, [field, dir]], maxLimit);
    },
    limit(n: number) {
      return makeQuery(colName, filters, orderBys, n);
    },
    async get() {
      queryRuns += 1;
      queryLogs.push({ collection: colName, filters, orderBys, limit: maxLimit });
      const colMap = getColMap(colName);
      let rows: Array<[string, Record<string, any>]> = Array.from(colMap.entries());
      for (const [field, op, value] of filters) {
        if (op === '==') {
          rows = rows.filter(([, d]) => d[field] === value);
        }
      }
      for (const [field, dir] of orderBys) {
        rows.sort((a, b) => {
          const av = a[1][field] ?? 0;
          const bv = b[1][field] ?? 0;
          if (av === bv) return 0;
          const cmp = av < bv ? -1 : 1;
          return dir === 'desc' ? -cmp : cmp;
        });
      }
      if (typeof maxLimit === 'number') {
        rows = rows.slice(0, maxLimit);
      }
      const docs = rows.map(([id, data]) => makeSnap(id, data));
      return {
        docs,
        size: docs.length,
        empty: docs.length === 0,
        forEach(cb: (d: any) => void) {
          docs.forEach(cb);
        },
      };
    },
  });

  const db: any = {
    stats: () => ({ docGets, queryRuns, queryLogs }),
    resetStats: () => {
      docGets = 0;
      queryRuns = 0;
      queryLogs.length = 0;
    },
    raw: (col: string, id: string) => getColMap(col).get(id),
    collection(colName: string) {
      const colMap = getColMap(colName);
      return {
        doc(id: string) {
          return {
            id,
            async get() {
              docGets += 1;
              return makeSnap(id, colMap.get(id));
            },
            async set(payload: Record<string, any>, opts?: { merge?: boolean }) {
              if (opts?.merge && colMap.has(id)) {
                colMap.set(id, { ...colMap.get(id)!, ...payload });
              } else {
                colMap.set(id, { ...payload });
              }
            },
            async update(payload: Record<string, any>) {
              colMap.set(id, { ...(colMap.get(id) || {}), ...payload });
            },
            async delete() {
              colMap.delete(id);
            },
          };
        },
        where(field: string, op: string, value: any) {
          return makeQuery(colName, [[field, op, value]]);
        },
        orderBy(field: string, dir = 'asc') {
          return makeQuery(colName, [], [[field, dir]]);
        },
        limit(n: number) {
          return makeQuery(colName, [], [], n);
        },
        async get() {
          return makeQuery(colName).get();
        },
      };
    },
  };

  return db;
}

async function startTestServer() {
  const { app } = await import('../../server');
  return new Promise<{ baseUrl: string; close: () => Promise<void> }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test('Scalability: resolveAdminContext caches lookups and invalidates immediately on RBAC change', async () => {
  const db = createScalabilityMockDb({
    admins: {
      ops_1: {
        uid: 'ops_1',
        email: 'ops@livralink.bj',
        roleId: 'responsable_support',
        isActive: true,
      },
    },
    users: {
      normal_1: {
        uid: 'normal_1',
        email: 'vendor@livralink.bj',
        role: 'vendeur',
      },
    },
  });

  // 100 concurrent/sequential calls for the same admin should hit Firestore only once
  for (let i = 0; i < 50; i += 1) {
    const ctx = await resolveAdminContext(db, {
      uid: 'ops_1',
      email: 'ops@livralink.bj',
      email_verified: true,
    });
    assert.equal(ctx.isAdmin, true);
    assert.equal(ctx.roleId, 'responsable_support');
  }
  assert.equal(db.stats().docGets, 1, 'Expected exactly 1 Firestore read for 50 cached admin lookups');

  // Negative lookup caching for non-admin tokens
  db.resetStats();
  for (let i = 0; i < 20; i += 1) {
    const ctx = await resolveAdminContext(db, {
      uid: 'normal_1',
      email: 'vendor@livralink.bj',
      email_verified: true,
    });
    assert.equal(ctx.isAdmin, false);
  }
  assert.equal(db.stats().docGets, 2, 'Expected 2 reads (admins + users) total for 20 non-admin lookups');

  // Mutate admin status + invalidate cache -> immediately reflected
  await db.collection('admins').doc('ops_1').set({ isActive: false }, { merge: true });
  invalidateAdminContextCache(db, 'ops_1');
  const revoked = await resolveAdminContext(db, {
    uid: 'ops_1',
    email: 'ops@livralink.bj',
    email_verified: true,
  });
  assert.equal(revoked.isAdmin, false);
  assert.equal(revoked.isActive, false);
});

test('Scalability: active online courier listing is not starved by >200 offline/suspended couriers', async () => {
  const users: DocMap = {};
  for (let i = 0; i < 220; i += 1) {
    users[`offline_${i}`] = {
      uid: `offline_${i}`,
      role: 'livreur',
      fullName: `Offline ${i}`,
      isKycVerified: i % 2 === 0,
      status: i % 5 === 0 ? 'suspendu' : 'hors_ligne',
      isAvailable: false,
      locationCommune: 'Cotonou',
    };
  }
  const nowIso = new Date().toISOString();
  for (let i = 0; i < 50; i += 1) {
    users[`online_${i}`] = {
      uid: `online_${i}`,
      role: 'livreur',
      fullName: `Online ${i}`,
      isKycVerified: true,
      kycStatus: 'valide',
      status: i < 35 ? 'en_ligne' : 'en_course',
      isAvailable: i < 35,
      locationLat: 6.3703 + i * 0.001,
      locationLng: 2.3912 + i * 0.001,
      locationUpdatedAt: nowIso,
      locationSource: 'live_watch',
      locationCommune: 'Cotonou',
    };
  }

  const db = createScalabilityMockDb({ users });
  const active = await fetchActiveCouriersForVendorListing(db);
  assert.equal(active.length, 50, 'All 50 online/en_course verified couriers must be returned without truncation');

  const sanitized = await listSanitizedCouriersForVendors(db);
  assert.equal(sanitized.length, 50);
  assert.equal(sanitized.filter((c) => c.status === 'en_ligne').length, 35);
  assert.equal(sanitized.filter((c) => c.status === 'en_course').length, 15);
});

test('Scalability: GPS-only ping reports no status/availability/zone change and bounds delivery queries', async () => {
  const nowIso = new Date().toISOString();
  const db = createScalabilityMockDb({
    users: {
      c1: {
        uid: 'c1',
        role: 'livreur',
        status: 'en_ligne',
        isAvailable: true,
        isKycVerified: true,
        locationCommune: 'Cotonou',
        locationLat: 6.37,
        locationLng: 2.39,
        locationUpdatedAt: nowIso,
      },
    },
    deliveries: {
      d1: { id: 'd1', courierId: 'c1', status: 'en_cours' },
    },
  });

  // 1. GPS-only ping
  const ping = await updateCourierAvailabilityAndGps(db, {
    courierUid: 'c1',
    lat: 6.372,
    lng: 2.394,
    locationSource: 'live_watch',
  });
  assert.equal(ping.statusChanged, false);
  assert.equal(ping.availabilityChanged, false);
  assert.equal(ping.zoneChanged, false);
  assert.deepEqual(ping.updatedDeliveryIds, ['d1']);
  const assignedLog = db.stats().queryLogs.find((q: QueryLog) => q.collection === 'deliveries');
  assert.equal(assignedLog?.limit, 50, 'Active courier deliveries query must be bounded with limit(50)');

  // 2. Zone change
  const zoneRes = await updateCourierAvailabilityAndGps(db, {
    courierUid: 'c1',
    zone: 'Abomey-Calavi',
  });
  assert.equal(zoneRes.zoneChanged, true);
  assert.equal(zoneRes.statusChanged, false);

  // 3. Status change to hors_ligne
  db.resetStats();
  const offRes = await updateCourierAvailabilityAndGps(db, {
    courierUid: 'c1',
    status: 'hors_ligne',
    isAvailable: false,
  });
  assert.equal(offRes.statusChanged, true);
  assert.equal(offRes.availabilityChanged, true);
  const targetedLog = db.stats().queryLogs.find((q: QueryLog) =>
    q.filters.some(([f]: [string, string, any]) => f === 'targetCourierId')
  );
  assert.equal(targetedLog?.limit, 50, 'Targeted deliveries query must be bounded with limit(50)');
});

test('Scalability: tourBatchService discovery sorts newest parcels first and caps at 120', async () => {
  const db = createScalabilityMockDb({
    users: {
      c_batch: {
        uid: 'c_batch',
        role: 'livreur',
        isKycVerified: true,
        kycStatus: 'valide',
        status: 'en_ligne',
        vehicleType: 'Moto 125cc',
        acceptsBatchTours: true,
        maxActiveParcels: 4,
        locationLat: 6.37,
        locationLng: 2.39,
      },
    },
    deliveries: {
      old_1: {
        id: 'old_1',
        status: 'en_attente',
        allowBatching: true,
        createdAt: 1000,
        merchantId: 'v1',
        pickupLat: 6.371,
        pickupLng: 2.391,
        dropoffLat: 6.395,
        dropoffLng: 2.415,
        deliveryFee: 1500,
      },
      new_1: {
        id: 'new_1',
        status: 'en_attente',
        allowBatching: true,
        createdAt: 9000,
        merchantId: 'v2',
        pickupLat: 6.372,
        pickupLng: 2.392,
        dropoffLat: 6.396,
        dropoffLng: 2.416,
        deliveryFee: 1800,
      },
    },
  });

  await listCompatibleParcelsForCourier(db, { courierUid: 'c_batch' });
  const pendingQuery = db.stats().queryLogs.find((q: QueryLog) =>
    q.filters.some(([f, , v]: [string, string, any]) => f === 'status' && v === 'en_attente')
  );
  assert.ok(pendingQuery, 'Expected pending deliveries query in tourBatchService');
  assert.deepEqual(pendingQuery.orderBys, [['createdAt', 'desc']]);
  assert.equal(pendingQuery.limit, 120);
});

test('Scalability HTTP load: cache survives GPS pings, CGNAT multi-UID fleet avoids 429, async Brotli stays valid', async (t) => {
  const { baseUrl, close } = await startTestServer();
  const serverMod = await import('../../server');
  serverApiResponseCache.clear();

  const users: DocMap = {};
  const nowIso = new Date().toISOString();
  for (let i = 0; i < 60; i += 1) {
    users[`courier_${i}`] = {
      uid: `courier_${i}`,
      role: 'livreur',
      fullName: `Livreur ${i}`,
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_ligne',
      isAvailable: true,
      locationCommune: 'Cotonou',
      locationLat: 6.365 + i * 0.001,
      locationLng: 2.385 + i * 0.001,
      locationUpdatedAt: nowIso,
      locationSource: 'live_watch',
    };
  }
  for (let i = 0; i < 20; i += 1) {
    users[`vendor_${i}`] = {
      uid: `vendor_${i}`,
      role: 'vendeur',
      fullName: `Vendeur ${i}`,
      emailVerified: true,
    };
  }
  const db = createScalabilityMockDb({ users });

  serverMod.setFirestoreAdminForTests(db);
  serverMod.setTokenVerifierForTests(async (token: string) => {
    const uid = token.replace(/^tok_/, '');
    return {
      uid,
      email: `${uid}@livralink.bj`,
      email_verified: true,
    };
  });

  t.after(async () => {
    serverApiResponseCache.clear();
    serverMod.setTokenVerifierForTests(null);
    serverMod.setFirestoreAdminForTests(null);
    await close();
  });

  // 1. Prime cache with GET /api/couriers/eligible, then blast 40 concurrent vendor reads
  const primeRes = await fetch(`${baseUrl}/api/couriers/eligible`, {
    headers: { Authorization: 'Bearer tok_vendor_0' },
  });
  assert.equal(primeRes.status, 200);
  const queriesAfterPrime = db.stats().queryRuns;

  const burstReads = await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      fetch(`${baseUrl}/api/couriers/eligible`, {
        headers: { Authorization: `Bearer tok_vendor_${i % 20}` },
      })
    )
  );
  assert.ok(burstReads.every((r) => r.status === 200));
  assert.equal(
    db.stats().queryRuns,
    queriesAfterPrime,
    '40 concurrent vendor polls must hit couriers:eligible cache with 0 extra Firestore scans'
  );

  // 2. Send 15 GPS-only live_watch pings -> must NOT invalidate couriers:eligible cache
  const gpsPings = await Promise.all(
    Array.from({ length: 15 }, (_, i) =>
      fetch(`${baseUrl}/api/couriers/availability`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer tok_courier_${i}`,
        },
        body: JSON.stringify({
          lat: 6.37 + i * 0.0005,
          lng: 2.39 + i * 0.0005,
          locationSource: 'live_watch',
        }),
      })
    )
  );
  assert.ok(gpsPings.every((r) => r.status === 200));
  const queriesAfterGpsPings = db.stats().queryRuns;

  const afterGpsRead = await fetch(`${baseUrl}/api/couriers/eligible`, {
    headers: { Authorization: 'Bearer tok_vendor_1' },
  });
  assert.equal(afterGpsRead.status, 200);
  assert.equal(
    db.stats().queryRuns,
    queriesAfterGpsPings,
    'GPS-only pings must NOT trigger couriers:eligible cache invalidation storm'
  );

  // 3. Status change MUST invalidate couriers:eligible cache immediately
  const offRes = await fetch(`${baseUrl}/api/couriers/availability`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer tok_courier_0',
    },
    body: JSON.stringify({ status: 'hors_ligne', isAvailable: false }),
  });
  assert.equal(offRes.status, 200);
  const queriesBeforeStatusRead = db.stats().queryRuns;
  const refreshedRes = await fetch(`${baseUrl}/api/couriers/eligible`, {
    headers: { Authorization: 'Bearer tok_vendor_2' },
  });
  assert.equal(refreshedRes.status, 200);
  assert.ok(
    db.stats().queryRuns > queriesBeforeStatusRead,
    'Status change must invalidate couriers:eligible cache and refresh from Firestore'
  );

  // 4. CGNAT simulation: 150 requests across 10 distinct authenticated UIDs from the SAME IP (127.0.0.1)
  const cgnatResponses = await Promise.all(
    Array.from({ length: 150 }, (_, i) =>
      fetch(`${baseUrl}/api/couriers/eligible`, {
        headers: { Authorization: `Bearer tok_vendor_${i % 10}` },
      })
    )
  );
  const cgnat429s = cgnatResponses.filter((r) => r.status === 429).length;
  assert.equal(cgnat429s, 0, 'CGNAT fleet behind one IP with distinct UIDs must not hit old 120 req/min IP wall');
  assert.equal(cgnatResponses[0].headers.get('x-ratelimit-limit'), '180');

  // 5. Async Brotli compression integrity on >= 1KB JSON payload under concurrent requests
  const fetchRawBr = () =>
    new Promise<{ encoding: string | undefined; count: number }>((resolve, reject) => {
      const url = new URL(`${baseUrl}/api/couriers/eligible`);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'GET',
          headers: {
            'Accept-Encoding': 'br',
            Authorization: 'Bearer tok_vendor_3',
          },
        },
        (httpRes) => {
          const chunks: Buffer[] = [];
          httpRes.on('data', (c) => chunks.push(Buffer.from(c)));
          httpRes.on('end', () => {
            try {
              const buf = Buffer.concat(chunks);
              const enc = httpRes.headers['content-encoding'];
              const text = enc === 'br' ? zlib.brotliDecompressSync(buf).toString('utf8') : buf.toString('utf8');
              const parsed = JSON.parse(text);
              resolve({ encoding: enc, count: parsed.couriers?.length ?? 0 });
            } catch (err) {
              reject(err);
            }
          });
        }
      );
      req.on('error', reject);
      req.end();
    });

  const brResults = await Promise.all(Array.from({ length: 10 }, () => fetchRawBr()));
  for (const item of brResults) {
    assert.equal(item.encoding, 'br');
    assert.equal(item.count, 59, '60 couriers minus courier_0 who went hors_ligne');
  }
});

test('Scalability config: apphosting.yaml runConfig, firestore.indexes.json composites, and server.ts hardening', () => {
  const root = process.cwd();
  const appHostingYaml = fs.readFileSync(path.join(root, 'apphosting.yaml'), 'utf8');
  assert.match(appHostingYaml, /cpu:\s*2/);
  assert.match(appHostingYaml, /memoryMiB:\s*2048/);
  assert.match(appHostingYaml, /minInstances:\s*1/);
  assert.match(appHostingYaml, /maxInstances:\s*20/);
  assert.match(appHostingYaml, /concurrency:\s*80/);
  assert.match(appHostingYaml, /variable:\s*NODE_ENV[\s\S]*?availability:\s*\n\s*-\s*RUNTIME/);

  const indexes = JSON.parse(fs.readFileSync(path.join(root, 'firestore.indexes.json'), 'utf8'));
  assert.ok(Array.isArray(indexes.indexes));
  const hasIndex = (col: string, fields: string[]) =>
    indexes.indexes.some(
      (idx: any) =>
        idx.collectionGroup === col &&
        idx.fields.length === fields.length &&
        fields.every((f, i) => idx.fields[i].fieldPath === f)
    );
  assert.ok(hasIndex('deliveries', ['targetCourierId', 'createdAt']));
  assert.ok(hasIndex('deliveries', ['status', 'allowBatching', 'createdAt']));
  assert.ok(hasIndex('users', ['role', 'isKycVerified', 'status']));
  assert.ok(hasIndex('disputes', ['merchantId', 'createdAt']));

  const serverSource = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
  assert.ok(!serverSource.includes('zlib.brotliCompressSync'), 'Sync Brotli must not remain in server.ts');
  assert.ok(serverSource.includes('zlib.brotliCompress('), 'Async Brotli compression must be active');
  assert.ok(serverSource.includes('server.keepAliveTimeout = 65_000'));
  assert.ok(serverSource.includes('server.headersTimeout = 66_000'));
  assert.ok(serverSource.includes('invalidateAdminContextCache(activeDb, uid)'));

  const pkgJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const buildDep of ['vite', '@vitejs/plugin-react', '@tailwindcss/vite', 'tailwindcss', 'vite-plugin-pwa']) {
    assert.ok(pkgJson.dependencies?.[buildDep], `${buildDep} must stay in dependencies for App Hosting build`);
  }
});
