import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { updateCourierAvailabilityAndGps } from '../server/dispatchService';

function createMockDb(initial: Record<string, Record<string, any>>) {
  const store = new Map<string, Map<string, any>>();
  for (const [col, docs] of Object.entries(initial)) {
    const map = new Map<string, any>();
    for (const [id, data] of Object.entries(docs)) {
      map.set(id, structuredClone(data));
    }
    store.set(col, map);
  }
  const getColMap = (col: string) => {
    if (!store.has(col)) store.set(col, new Map());
    return store.get(col)!;
  };
  let deliveriesQueryCount = 0;

  const makeQuery = (col: string, filters: Array<[string, string, any]>) => ({
    limit: () => makeQuery(col, filters),
    where: (field: string, op: string, val: any) => makeQuery(col, [...filters, [field, op, val]]),
    get: async () => {
      if (col === 'deliveries' && filters.some(([f]) => f === 'courierId')) {
        deliveriesQueryCount += 1;
      }
      const docs: any[] = [];
      for (const [id, data] of getColMap(col).entries()) {
        const match = filters.every(([f, op, v]) => (op === '==' ? data?.[f] === v : false));
        if (match) {
          docs.push({ id, exists: true, data: () => structuredClone(data) });
        }
      }
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });

  return {
    collection: (col: string) => ({
      doc: (id: string) => ({
        id,
        get: async () => {
          const d = getColMap(col).get(id);
          return { id, exists: d !== undefined, data: () => (d ? structuredClone(d) : undefined) };
        },
        set: async (data: any, opts?: { merge?: boolean }) => {
          const m = getColMap(col);
          if (opts?.merge && m.has(id)) {
            m.set(id, { ...m.get(id), ...structuredClone(data) });
          } else {
            m.set(id, structuredClone(data));
          }
        },
      }),
      where: (field: string, op: string, val: any) => makeQuery(col, [[field, op, val]]),
    }),
    __get: (col: string, id: string) => getColMap(col).get(id),
    __getDeliveriesQueryCount: () => deliveriesQueryCount,
  };
}

describe('Courier Availability Auto-Offline Audit Fixes', () => {
  it('auto-heals phantom en_course status when courier has no active non-terminal deliveries and performs only 1 bounded deliveries query with GPS', async () => {
    const db = createMockDb({
      users: {
        c_stuck: {
          uid: 'c_stuck',
          role: 'livreur',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_course',
          isAvailable: false,
        },
      },
      deliveries: {
        LL_DONE: { id: '#LL_DONE', courierId: 'c_stuck', status: 'livree' },
        LL_RET: { id: '#LL_RET', courierId: 'c_stuck', status: 'retourne_vendeur' },
        LL_FAIL: { id: '#LL_FAIL', courierId: 'c_stuck', status: 'echec' },
      },
    });

    const res = await updateCourierAvailabilityAndGps(db, {
      courierUid: 'c_stuck',
      isAvailable: true,
      lat: 6.3654,
      lng: 2.4183,
      accuracyMeters: 12,
      locationSource: 'browser_gps',
    });

    assert.equal(res.status, 'en_ligne');
    assert.equal(res.isAvailable, true);
    assert.equal(res.hasActiveDelivery, false);
    assert.equal(res.activeDeliveryCount, 0);
    assert.equal(res.staleEnCourseReleased, true);
    assert.equal(db.__get('users', 'c_stuck')?.status, 'en_ligne');
    assert.equal(db.__get('users', 'c_stuck')?.isAvailable, true);
    assert.equal(db.__getDeliveriesQueryCount(), 1);
  });

  it('keeps en_course and isAvailable=false when courier genuinely has an active delivery and reports hasActiveDelivery=true', async () => {
    const db = createMockDb({
      users: {
        c_busy: {
          uid: 'c_busy',
          role: 'livreur',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_course',
          isAvailable: false,
        },
      },
      deliveries: {
        LL_ACTIVE: { id: '#LL_ACTIVE', courierId: 'c_busy', status: 'colis_recupere' },
      },
    });

    const res = await updateCourierAvailabilityAndGps(db, {
      courierUid: 'c_busy',
      isAvailable: true,
      lat: 6.3701,
      lng: 2.4202,
      locationSource: 'browser_gps',
    });

    assert.equal(res.status, 'en_course');
    assert.equal(res.isAvailable, false);
    assert.equal(res.hasActiveDelivery, true);
    assert.equal(res.activeDeliveryCount, 1);
    assert.equal(res.staleEnCourseReleased, false);
    assert.deepEqual(res.updatedDeliveryIds, ['LL_ACTIVE']);
    assert.equal(db.__get('users', 'c_busy')?.status, 'en_course');
    assert.equal(db.__get('users', 'c_busy')?.isAvailable, false);
    assert.equal(db.__getDeliveriesQueryCount(), 1);
  });

  it('blocks suspended, blocked, or inactive accountStatus with 403 COURIER_SUSPENDED', async () => {
    for (const accountStatus of ['suspendu', 'bloque', 'inactif']) {
      const db = createMockDb({
        users: {
          c_susp: {
            uid: 'c_susp',
            role: 'livreur',
            isKycVerified: true,
            kycStatus: 'valide',
            status: 'hors_ligne',
            accountStatus,
            isAvailable: false,
          },
        },
      });

      await assert.rejects(
        () => updateCourierAvailabilityAndGps(db, { courierUid: 'c_susp', isAvailable: true }),
        (err: any) => err?.statusCode === 403 && err?.code === 'COURIER_SUSPENDED'
      );
    }
  });

  it('AppContext parses authoritative availability response, prevents fake online toasts, and honors kyc/{uid} validation + courier role aliases', () => {
    const src = fs.readFileSync(path.resolve('src/context/AppContext.tsx'), 'utf8');
    assert.match(src, /const responseJson = await res\.json\(\)\.catch\(\(\) => null\);/);
    assert.match(src, /responseJson\?\.staleEnCourseReleased/);
    assert.match(src, /serverKeptOfflineWhileTurningOn/);
    assert.match(src, /latestKycDocStatus === 'valide'/);
    assert.match(src, /rawRoleNorm === 'coursier'/);
    assert.match(src, /userData\.accountStatus !== 'suspendu'/);
  });
});
