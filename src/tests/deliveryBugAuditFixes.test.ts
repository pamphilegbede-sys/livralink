import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  listOpenPendingDeliveriesForCourier,
  respondToDeliveryOffer,
  startOrRelaunchDeliveryDispatch,
  updateCourierDeliveryStatus,
} from '../server/dispatchService';
import { executeDeliveryStatusSync } from '../utils/deliveryStatusSync';
import { mapFirestoreDeliveryToOrder } from '../utils/adminReconciliation';
import { getLiveOrderCourierTrackingStatus } from '../utils/dispatchEngine';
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

  it('8th status: rejects retourne_vendeur if delivery is not in echec', async () => {
    const db = createMockFirestore({
      users: {
        c1: {
          uid: 'c1',
          role: 'livreur',
          fullName: 'Marc Test',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_course',
          isAvailable: false,
        },
      },
      deliveries: {
        LL300: {
          id: '#LL300',
          merchantId: 'vendor_1',
          courierId: 'c1',
          status: 'assignee',
        },
        LL301: {
          id: '#LL301',
          merchantId: 'vendor_1',
          courierId: 'c1',
          status: 'en_cours',
        },
      },
    });

    for (const docId of ['LL300', 'LL301']) {
      await assert.rejects(
        () =>
          updateCourierDeliveryStatus(db, {
            orderDocId: docId,
            courierUid: 'c1',
            status: 'retourne_vendeur',
            returnProof: { receivedByName: 'Boutique Alpha' },
            nowMs,
          }),
        (err: any) => err?.code === 'INVALID_TRANSITION'
      );
    }
  });

  it('8th status: confirms echec -> retourne_vendeur with immutable returnProof, syncs mission, notifies vendor, is idempotent, and locks terminal state', async () => {
    const db = createMockFirestore({
      users: {
        c1: {
          uid: 'c1',
          role: 'livreur',
          fullName: 'Marc Test',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_ligne',
          isAvailable: true,
        },
      },
      deliveries: {
        LL400: {
          id: '#LL400',
          merchantId: 'vendor_1',
          merchantStoreName: 'Boutique Zéro',
          courierId: 'c1',
          status: 'echec',
        },
      },
      priority_missions: {
        LL400: { id: 'LL400', courierId: 'c1', status: 'echec' },
      },
    });

    const returned = await updateCourierDeliveryStatus(db, {
      orderDocId: 'LL400',
      courierUid: 'c1',
      status: 'retourne_vendeur',
      returnProof: {
        receivedByName: 'Mme Akossiwa',
        returnReason: 'Client absent / non présenté',
        note: 'Colis remis intact au comptoir',
      },
      nowMs,
    });

    assert.equal(returned.success, true);
    assert.equal(returned.status, 'retourne_vendeur');
    assert.equal(returned.idempotent, false);

    const saved = db.__get('deliveries', 'LL400');
    assert.equal(saved?.status, 'retourne_vendeur');
    assert.ok(saved?.returnedToVendorAt);
    assert.equal(saved?.returnProof?.receivedByName, 'Mme Akossiwa');
    assert.equal(saved?.returnProof?.returnedByCourierId, 'c1');
    assert.equal(saved?.returnProof?.returnedByCourierName, 'Marc Test');
    assert.equal(saved?.returnProof?.returnReason, 'Client absent / non présenté');
    assert.equal(saved?.returnProof?.note, 'Colis remis intact au comptoir');
    assert.equal(saved?.returnProof?.confirmedByRole, 'livreur');
    assert.ok(saved?.returnProof?.returnedAt);

    // Synced to priority_missions
    assert.equal(db.__get('priority_missions', 'LL400')?.status, 'retourne_vendeur');

    // Vendor notification persisted
    const notif = db.__get('notifications', `notif_status_LL400_retourne_vendeur_${nowMs}`);
    assert.ok(notif);
    assert.equal(notif.recipientId, 'vendor_1');
    assert.equal(notif.title, 'Colis retourné au vendeur');

    // Idempotent repeat tap
    const repeat = await updateCourierDeliveryStatus(db, {
      orderDocId: 'LL400',
      courierUid: 'c1',
      status: 'retourne_vendeur',
      nowMs: nowMs + 5000,
    });
    assert.equal(repeat.success, true);
    assert.equal(repeat.idempotent, true);

    // Transitions out of retourne_vendeur are permanently locked
    for (const badNext of ['echec', 'en_cours', 'colis_recupere'] as const) {
      await assert.rejects(
        () =>
          updateCourierDeliveryStatus(db, {
            orderDocId: 'LL400',
            courierUid: 'c1',
            status: badNext,
            nowMs: nowMs + 6000,
          }),
        (err: any) => err?.code === 'ALREADY_TERMINAL'
      );
    }
  });

  it('8th status: firestore.rules enforces retourne_vendeur transition and OTP terminal lock', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    assert.ok(rules.includes("'retourne_vendeur'"));
    assert.ok(rules.includes("oldStatus == 'echec' && newStatus == 'retourne_vendeur'"));
    const otpFn = rules.slice(
      rules.indexOf('function canVendorWritePrivateOtp'),
      rules.indexOf('function isNonAdminAllowedUserCreate') !== -1
        ? rules.indexOf('function isNonAdminAllowedUserCreate')
        : rules.indexOf('match /delivery_private_otps/')
    );
    assert.ok(otpFn.includes("'retourne_vendeur'"));
  });

  it('8th status: reconciliation preserves returnProof and tracking reports terminal state', () => {
    const proof = {
      returnedAt: '2026-12-25T09:00:00.000Z',
      returnedByCourierId: 'c1',
      returnedByCourierName: 'Marc Test',
      receivedByName: 'Mme Akossiwa',
      returnReason: 'Client injoignable',
      note: 'Remis intact',
      confirmedByRole: 'livreur' as const,
    };
    const mapped = mapFirestoreDeliveryToOrder(
      {
        id: '#LL400',
        status: 'retourne_vendeur',
        failedAt: '2026-12-25T08:00:00.000Z',
        returnedToVendorAt: '2026-12-25T09:00:00.000Z',
        returnProof: proof,
      },
      'LL400'
    );
    assert.equal(mapped.status, 'retourne_vendeur');
    assert.equal(mapped.returnedToVendorAt, '2026-12-25T09:00:00.000Z');
    assert.equal(mapped.failedAt, '2026-12-25T08:00:00.000Z');
    assert.deepEqual(mapped.returnProof, proof);
    assert.equal(getLiveOrderCourierTrackingStatus(mapped), 'terminal');
  });

  it('Role normalization: courier with role alias (coursier/Livreur) accepts offer and auto-heals role to livreur', async () => {
    for (const [uid, rawRole] of [
      ['c_alias_1', 'coursier'],
      ['c_alias_2', 'Livreur'],
      ['c_alias_3', 'courier'],
    ] as const) {
      const db = createMockFirestore({
        users: {
          [uid]: {
            uid,
            role: rawRole,
            fullName: `Livreur ${uid}`,
            isKycVerified: true,
            kycStatus: 'valide',
            status: 'en_ligne',
            isAvailable: true,
          },
        },
        deliveries: {
          [`ORD_${uid}`]: makePendingOffer(`ORD_${uid}`, uid),
        },
      });

      const res = await respondToDeliveryOffer(db, {
        orderDocId: `ORD_${uid}`,
        courierUid: uid,
        action: 'accept',
        nowMs,
      });

      assert.equal(res.success, true);
      assert.equal(db.__get('deliveries', `ORD_${uid}`)?.status, 'assignee');
      assert.equal(db.__get('deliveries', `ORD_${uid}`)?.courierId, uid);
      assert.equal(db.__get('users', uid)?.role, 'livreur');
    }
  });

  it('Role normalization: account with missing or vendeur role AND approved courier KYC accepts & heals; genuine vendor is rejected with 403 ROLE_NOT_COURIER', async () => {
    const db = createMockFirestore({
      users: {
        c_drifted_vendor: {
          uid: 'c_drifted_vendor',
          role: 'vendeur',
          fullName: 'Koffi Coursier Drifted',
          isKycVerified: false,
          kycStatus: 'non_soumis',
          status: 'en_ligne',
          isAvailable: true,
        },
        c_missing_role: {
          uid: 'c_missing_role',
          fullName: 'Awa Missing Role',
          isKycVerified: false,
          kycStatus: 'non_soumis',
          status: 'en_ligne',
          isAvailable: true,
        },
        genuine_vendor: {
          uid: 'genuine_vendor',
          role: 'vendeur',
          fullName: 'Boutique Vraie',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_ligne',
          isAvailable: true,
        },
      },
      kyc: {
        c_drifted_vendor: { id: 'c_drifted_vendor', userId: 'c_drifted_vendor', role: 'coursier', status: 'valide', isApproved: true },
        c_missing_role: { id: 'c_missing_role', userId: 'c_missing_role', role: 'livreur', status: 'valide', isApproved: true },
      },
      deliveries: {
        LL_OPEN_1: makePendingOffer('LL_OPEN_1', '', {
          targetCourierId: null,
          dispatchMode: 'open',
          dispatchState: 'open',
          offerExpiresAt: null,
        }),
        LL_OPEN_2: makePendingOffer('LL_OPEN_2', '', {
          targetCourierId: null,
          dispatchMode: 'open',
          dispatchState: 'open',
          offerExpiresAt: null,
        }),
        LL_OPEN_3: makePendingOffer('LL_OPEN_3', '', {
          targetCourierId: null,
          dispatchMode: 'open',
          dispatchState: 'open',
          offerExpiresAt: null,
        }),
      },
    });

    // Drifted role with approved courier KYC succeeds and heals
    const res1 = await respondToDeliveryOffer(db, {
      orderDocId: 'LL_OPEN_1',
      courierUid: 'c_drifted_vendor',
      action: 'accept',
      nowMs,
    });
    assert.equal(res1.success, true);
    assert.equal(db.__get('users', 'c_drifted_vendor')?.role, 'livreur');
    assert.equal(db.__get('users', 'c_drifted_vendor')?.isKycVerified, true);

    // Missing role with approved courier KYC succeeds and heals
    const res2 = await respondToDeliveryOffer(db, {
      orderDocId: 'LL_OPEN_2',
      courierUid: 'c_missing_role',
      action: 'accept',
      nowMs,
    });
    assert.equal(res2.success, true);
    assert.equal(db.__get('users', 'c_missing_role')?.role, 'livreur');
    assert.equal(db.__get('users', 'c_missing_role')?.isKycVerified, true);

    // Genuine vendor (no courier KYC dossier) is strictly rejected with 403 ROLE_NOT_COURIER
    await assert.rejects(
      () =>
        respondToDeliveryOffer(db, {
          orderDocId: 'LL_OPEN_3',
          courierUid: 'genuine_vendor',
          action: 'accept',
          nowMs,
        }),
      (err: any) => err?.code === 'ROLE_NOT_COURIER' && err?.statusCode === 403
    );
  });

  it('Open broadcast dispatch: notifies all online verified couriers, lists legacy docs missing targetCourierId, keeps open on refuse, and awards first accept atomically', async () => {
    const db = createMockFirestore({
      users: {
        vendor_1: { uid: 'vendor_1', role: 'vendeur', fullName: 'Boutique Express' },
        c1: {
          uid: 'c1',
          role: 'livreur',
          fullName: 'Courier One',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_ligne',
          isAvailable: true,
          locationLat: 6.365,
          locationLng: 2.418,
          locationUpdatedAt: nowMs,
        },
        c2: {
          uid: 'c2',
          role: 'coursier',
          fullName: 'Courier Two',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_ligne',
          isAvailable: true,
          locationLat: 6.370,
          locationLng: 2.425,
          locationUpdatedAt: nowMs,
        },
      },
      deliveries: {
        LL_BROADCAST: {
          id: '#LL_BROADCAST',
          orderId: '#LL_BROADCAST',
          merchantId: 'vendor_1',
          clientName: 'Client Broadcast',
          status: 'en_attente',
          deliveryFee: 1500,
          pickupLocation: { name: 'Boutique', address: 'Haie Vive', commune: 'Cotonou - Haie Vive', coordinates: [6.365, 2.418] },
          dropoffLocation: { name: 'Client', address: 'Akpakpa', commune: 'Cotonou - Akpakpa', coordinates: [6.36, 2.44] },
        },
        LL_LEGACY: {
          id: '#LL_LEGACY',
          orderId: '#LL_LEGACY',
          merchantId: 'vendor_1',
          clientName: 'Client Legacy',
          status: 'en_attente',
          deliveryFee: 1200,
          // deliberately omits targetCourierId to simulate legacy docs
          pickupLocation: { name: 'Boutique', address: 'Cadjehoun', commune: 'Cotonou - Cadjehoun', coordinates: [6.36, 2.40] },
          dropoffLocation: { name: 'Client', address: 'Ganhi', commune: 'Cotonou - Ganhi', coordinates: [6.35, 2.42] },
        },
      },
      priority_missions: {
        LL_BROADCAST: { id: 'LL_BROADCAST', status: 'en_attente', merchantId: 'vendor_1' },
      },
    });

    const startRes = await startOrRelaunchDeliveryDispatch(db, {
      orderDocId: 'LL_BROADCAST',
      callerUid: 'vendor_1',
      dispatchMode: 'open',
      nowMs,
    });

    assert.equal(startRes.dispatchMode, 'open');
    assert.equal(startRes.dispatchState, 'open');
    assert.equal(startRes.targetCourierId, null);
    assert.equal(db.__get('deliveries', 'LL_BROADCAST')?.dispatchState, 'open');
    assert.equal(db.__get('deliveries', 'LL_BROADCAST')?.targetCourierId, null);

    // Both couriers are notified
    const notifSnap = await db.collection('notifications').get();
    const notifiedRecipients = new Set(
      notifSnap.docs
        .map((d) => d.data())
        .filter((n) => n?.orderDocId === 'LL_BROADCAST' && n?.type === 'priority_mission')
        .map((n) => n.recipientId)
    );
    assert.equal(notifiedRecipients.has('c1'), true);
    assert.equal(notifiedRecipients.has('c2'), true);
    assert.equal(notifiedRecipients.size, 2);

    // Both couriers see BOTH the open broadcast AND the legacy doc missing targetCourierId
    const openForC1 = await listOpenPendingDeliveriesForCourier(db, { courierUid: 'c1', nowMs });
    const openForC2 = await listOpenPendingDeliveriesForCourier(db, { courierUid: 'c2', nowMs });
    assert.ok(openForC1.some((d) => d.firestoreDocId === 'LL_BROADCAST'));
    assert.ok(openForC1.some((d) => d.firestoreDocId === 'LL_LEGACY'));
    assert.ok(openForC2.some((d) => d.firestoreDocId === 'LL_BROADCAST'));
    assert.ok(openForC2.some((d) => d.firestoreDocId === 'LL_LEGACY'));

    // Courier 1 refuses -> order stays 'open' and visible to Courier 2, hidden from Courier 1
    const refuseRes = await respondToDeliveryOffer(db, {
      orderDocId: 'LL_BROADCAST',
      courierUid: 'c1',
      action: 'refuse',
      nowMs: nowMs + 1000,
    });
    assert.equal(refuseRes.success, true);
    assert.equal(db.__get('deliveries', 'LL_BROADCAST')?.dispatchState, 'open');
    assert.equal(db.__get('deliveries', 'LL_BROADCAST')?.status, 'en_attente');
    assert.ok(db.__get('deliveries', 'LL_BROADCAST')?.rejectedCourierIds?.includes('c1'));

    const openForC1After = await listOpenPendingDeliveriesForCourier(db, { courierUid: 'c1', nowMs: nowMs + 1000 });
    const openForC2After = await listOpenPendingDeliveriesForCourier(db, { courierUid: 'c2', nowMs: nowMs + 1000 });
    assert.equal(openForC1After.some((d) => d.firestoreDocId === 'LL_BROADCAST'), false);
    assert.equal(openForC2After.some((d) => d.firestoreDocId === 'LL_BROADCAST'), true);

    // Courier 2 accepts LL_BROADCAST, then Courier 1 tries -> 409 ALREADY_ASSIGNED
    const acceptWinner = await respondToDeliveryOffer(db, {
      orderDocId: 'LL_BROADCAST',
      courierUid: 'c2',
      action: 'accept',
      nowMs: nowMs + 2000,
    });
    assert.equal(acceptWinner.success, true);
    assert.equal(db.__get('deliveries', 'LL_BROADCAST')?.courierId, 'c2');
    assert.equal(db.__get('deliveries', 'LL_BROADCAST')?.status, 'assignee');

    await assert.rejects(
      () =>
        respondToDeliveryOffer(db, {
          orderDocId: 'LL_BROADCAST',
          courierUid: 'c1',
          action: 'accept',
          nowMs: nowMs + 2100,
        }),
      (err: any) => err?.code === 'ALREADY_ASSIGNED' && err?.statusCode === 409
    );
  });
});
