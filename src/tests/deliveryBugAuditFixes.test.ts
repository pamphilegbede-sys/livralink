import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  respondToDeliveryOffer,
  updateCourierDeliveryStatus,
} from '../server/dispatchService';
import { executeDeliveryStatusSync } from '../utils/deliveryStatusSync';
import { mapFirestoreDeliveryToOrder } from '../utils/adminReconciliation';
import type { DeliveryOrder } from '../types';

function createMockFirestore(initial: Record<string, Record<string, any>>) {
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

  const makeSnap = (col: string, id: string) => {
    const data = getColMap(col).get(id);
    return {
      id,
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : structuredClone(data)),
    };
  };

  const makeRef = (col: string, id: string) => ({
    __col: col,
    __id: id,
    id,
    get: async () => makeSnap(col, id),
    set: async (data: any, opts?: { merge?: boolean }) => {
      const m = getColMap(col);
      if (opts?.merge && m.has(id)) {
        m.set(id, { ...m.get(id), ...structuredClone(data) });
      } else {
        m.set(id, structuredClone(data));
      }
    },
    update: async (patch: any) => {
      const m = getColMap(col);
      if (!m.has(id)) throw new Error(`Document missing: ${col}/${id}`);
      m.set(id, { ...m.get(id), ...structuredClone(patch) });
    },
  });

  const makeQuery = (col: string, filters: Array<[string, string, any]>) => ({
    __col: col,
    __filters: filters,
    where: (field: string, op: string, val: any) =>
      makeQuery(col, [...filters, [field, op, val]]),
    get: async () => {
      const m = getColMap(col);
      const docs: any[] = [];
      for (const [id, data] of m.entries()) {
        const match = filters.every(([f, op, v]) => {
          if (op === '==') return data?.[f] === v;
          return false;
        });
        if (match) {
          docs.push({
            id,
            exists: true,
            data: () => structuredClone(data),
          });
        }
      }
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });

  const db = {
    collection: (col: string) => ({
      doc: (id: string) => makeRef(col, id),
      where: (field: string, op: string, val: any) => makeQuery(col, [[field, op, val]]),
      get: async () => {
        const m = getColMap(col);
        const docs = Array.from(m.entries()).map(([id, data]) => ({
          id,
          exists: true,
          data: () => structuredClone(data),
        }));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const writes: Array<() => void> = [];
      const tx = {
        get: async (target: any) => {
          if (target.__filters !== undefined) return target.get();
          return makeSnap(target.__col, target.__id);
        },
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          writes.push(() => {
            const m = getColMap(ref.__col);
            if (opts?.merge && m.has(ref.__id)) {
              m.set(ref.__id, { ...m.get(ref.__id), ...structuredClone(data) });
            } else {
              m.set(ref.__id, structuredClone(data));
            }
          });
        },
        update: (ref: any, patch: any) => {
          writes.push(() => {
            const m = getColMap(ref.__col);
            if (!m.has(ref.__id)) throw new Error(`Document missing: ${ref.__col}/${ref.__id}`);
            m.set(ref.__id, { ...m.get(ref.__id), ...structuredClone(patch) });
          });
        },
      };
      const result = await fn(tx);
      for (const w of writes) w();
      return result;
    },
    __get: (col: string, id: string) => getColMap(col).get(id),
  };

  return db;
}

describe('Delivery System Audit Fixes', () => {
  const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);

  const makePendingOffer = (docId: string, courierUid: string, extra: Record<string, any> = {}) => ({
    id: `#${docId}`,
    orderId: `#${docId}`,
    merchantId: 'vendor_1',
    clientName: 'Client Test',
    clientPhone: '+22997000000',
    status: 'en_attente',
    dispatchState: 'offered',
    targetCourierId: courierUid,
    offerExpiresAt: nowMs + 60_000,
    deliveryFee: 1500,
    itemValueCOD: 5000,
    pickupLocation: { name: 'Boutique A', address: 'Haie Vive', commune: 'Haie Vive', coordinates: [6.36, 2.40] },
    dropoffLocation: { name: 'Client', address: 'Akpakpa', commune: 'Akpakpa', coordinates: [6.36, 2.44] },
    ...extra,
  });

  it('Issue 1: accepts delivery and auto-heals courier KYC flags when kyc/{uid} is valide even if users/{uid} lags behind', async () => {
    const db = createMockFirestore({
      users: {
        c_lag: {
          uid: 'c_lag',
          role: 'livreur',
          fullName: 'Koffi Certifié',
          isKycVerified: false,
          kycStatus: 'en_attente',
          status: 'en_ligne',
          isAvailable: true,
        },
        vendor_1: { uid: 'vendor_1', role: 'vendeur' },
      },
      kyc: {
        c_lag: { id: 'c_lag', userId: 'c_lag', status: 'valide', isApproved: true },
      },
      deliveries: {
        LL100: makePendingOffer('LL100', 'c_lag'),
      },
      priority_missions: {
        LL100: { id: 'LL100', status: 'en_attente', targetCourierId: 'c_lag' },
      },
    });

    const res = await respondToDeliveryOffer(db, {
      orderDocId: 'LL100',
      courierUid: 'c_lag',
      action: 'accept',
      nowMs,
    });

    assert.equal(res.success, true);
    assert.equal(db.__get('deliveries', 'LL100')?.status, 'assignee');
    assert.equal(db.__get('deliveries', 'LL100')?.courierId, 'c_lag');
    assert.equal(db.__get('users', 'c_lag')?.isKycVerified, true);
    assert.equal(db.__get('users', 'c_lag')?.kycStatus, 'valide');
  });

  it('Issue 1: firestore.rules accepts kycStatus == valide alongside isKycVerified == true', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    assert.match(rules, /function isVerifiedCourierDoc\(uData\)[\s\S]*kycStatus', ''\) == 'valide'/);
    const delivFn = rules.slice(
      rules.indexOf('function canNonAdminUpdateDelivery'),
      rules.indexOf('function canVendorReadPrivateOtp')
    );
    assert.ok(delivFn.includes("u.get('isKycVerified', false) == true"));
    assert.ok(delivFn.includes("u.get('kycStatus', '') == 'valide'"));
    const missionFn = rules.slice(
      rules.indexOf('function canNonAdminUpdateMission'),
      rules.indexOf('match /priority_missions/{missionId}')
    );
    assert.ok(missionFn.includes("u.get('isKycVerified', false) == true"));
    assert.ok(missionFn.includes("u.get('kycStatus', '') == 'valide'"));
  });

  it('Issue 2: self-heals stale status=en_course when courier has zero real active deliveries', async () => {
    const db = createMockFirestore({
      users: {
        c_stuck: {
          uid: 'c_stuck',
          role: 'livreur',
          fullName: 'Awa Libre',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_course',
          isAvailable: false,
          acceptsBatchTours: false,
        },
        vendor_1: { uid: 'vendor_1', role: 'vendeur' },
      },
      deliveries: {
        LL_OLD: {
          id: '#LL_OLD',
          merchantId: 'vendor_1',
          courierId: 'c_stuck',
          status: 'echec',
        },
        LL_NEW: makePendingOffer('LL_NEW', 'c_stuck'),
      },
    });

    const res = await respondToDeliveryOffer(db, {
      orderDocId: 'LL_NEW',
      courierUid: 'c_stuck',
      action: 'accept',
      nowMs,
    });

    assert.equal(res.success, true);
    assert.equal(db.__get('deliveries', 'LL_NEW')?.status, 'assignee');
    assert.equal(db.__get('deliveries', 'LL_NEW')?.courierId, 'c_stuck');
  });

  it('Issue 2: rejects COURIER_BUSY with actionable French hint when a real active delivery exists and solo mode is enabled', async () => {
    const db = createMockFirestore({
      users: {
        c_real_busy: {
          uid: 'c_real_busy',
          role: 'livreur',
          fullName: 'Jean Solo',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_course',
          isAvailable: false,
          acceptsBatchTours: false,
        },
      },
      deliveries: {
        LL_ACTIVE: {
          id: '#LL_ACTIVE',
          merchantId: 'vendor_1',
          courierId: 'c_real_busy',
          status: 'en_cours',
        },
        LL_NEXT: makePendingOffer('LL_NEXT', 'c_real_busy'),
      },
    });

    await assert.rejects(
      () =>
        respondToDeliveryOffer(db, {
          orderDocId: 'LL_NEXT',
          courierUid: 'c_real_busy',
          action: 'accept',
          nowMs,
        }),
      (err: any) =>
        err?.code === 'COURIER_BUSY' &&
        String(err?.message || '').includes('Tournées multi-colis')
    );
  });

  it('Issue 3: updateCourierDeliveryStatus advances pickup, handles double-tap idempotency, blocks livree, and releases courier on echec', async () => {
    const db = createMockFirestore({
      users: {
        c1: {
          uid: 'c1',
          role: 'livreur',
          fullName: 'Marc Test',
          isKycVerified: false,
          kycStatus: 'valide',
          status: 'en_course',
          isAvailable: false,
        },
        c_other: {
          uid: 'c_other',
          role: 'livreur',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_ligne',
          isAvailable: true,
        },
      },
      deliveries: {
        LL200: {
          id: '#LL200',
          merchantId: 'vendor_1',
          courierId: 'c1',
          status: 'assignee',
        },
      },
      priority_missions: {
        LL200: { id: 'LL200', courierId: 'c1', status: 'assignee' },
      },
    });

    // Unassigned courier denied
    await assert.rejects(
      () =>
        updateCourierDeliveryStatus(db, {
          orderDocId: 'LL200',
          courierUid: 'c_other',
          status: 'colis_recupere',
          nowMs,
        }),
      (err: any) => err?.code === 'NOT_ASSIGNED_COURIER'
    );

    // Direct 'livree' strictly forbidden
    await assert.rejects(
      () =>
        updateCourierDeliveryStatus(db, {
          orderDocId: 'LL200',
          courierUid: 'c1',
          status: 'livree' as any,
          nowMs,
        }),
      (err: any) => err?.code === 'INVALID_STATUS'
    );

    // Pickup succeeds for courier with kycStatus === 'valide' and heals isKycVerified
    const pickup = await updateCourierDeliveryStatus(db, {
      orderDocId: 'LL200',
      courierUid: 'c1',
      status: 'colis_recupere',
      statusNote: 'Colis récupéré à la boutique',
      nowMs,
    });
    assert.equal(pickup.success, true);
    assert.equal(pickup.status, 'colis_recupere');
    assert.equal(db.__get('deliveries', 'LL200')?.status, 'colis_recupere');
    assert.equal(db.__get('priority_missions', 'LL200')?.status, 'colis_recupere');
    assert.equal(db.__get('users', 'c1')?.isKycVerified, true);

    // Double-tap pickup is idempotent (no red error!)
    const repeat = await updateCourierDeliveryStatus(db, {
      orderDocId: 'LL200',
      courierUid: 'c1',
      status: 'colis_recupere',
      nowMs: nowMs + 1000,
    });
    assert.equal(repeat.success, true);
    assert.equal(repeat.idempotent, true);

    // Reporting 'echec' when no other active deliveries exist releases courier back online
    const failed = await updateCourierDeliveryStatus(db, {
      orderDocId: 'LL200',
      courierUid: 'c1',
      status: 'echec',
      statusNote: 'Client injoignable',
      nowMs: nowMs + 2000,
    });
    assert.equal(failed.success, true);
    assert.equal(failed.courierReleasedOnline, true);
    assert.equal(db.__get('users', 'c1')?.status, 'en_ligne');
    assert.equal(db.__get('users', 'c1')?.isAvailable, true);
  });

  it('Issue 3: mapFirestoreDeliveryToOrder preserves exact firestoreDocId and executeDeliveryStatusSync surfaces real failure reason', async () => {
    const mapped = mapFirestoreDeliveryToOrder(
      { id: '#LL-CUSTOM', clientName: 'Test', status: 'assignee' },
      'actual_doc_id_99'
    );
    assert.equal(mapped.id, '#LL-CUSTOM');
    assert.equal(mapped.firestoreDocId, 'actual_doc_id_99');

    const toasts: Array<{ msg: string; type: string }> = [];
    const result = await executeDeliveryStatusSync({
      orderId: '#LL-CUSTOM',
      cleanDocId: 'actual_doc_id_99',
      newStatus: 'colis_recupere',
      isSupervisory: false,
      previousOrder: mapped as DeliveryOrder,
      completePodEndpoint: async () => ({ ok: false, status: 400, data: null }),
      persistNonPodStatus: async () => {
        throw new Error('Votre dossier KYC doit être validé.');
      },
      setDeliveries: () => {},
      setSelectedDelivery: () => {},
      setCouriers: () => {},
      showToast: (msg, type) => toasts.push({ msg, type }),
    });

    assert.equal(result.ok, false);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].type, 'error');
    assert.ok(toasts[0].msg.includes('Votre dossier KYC doit être validé.'));
  });
});
