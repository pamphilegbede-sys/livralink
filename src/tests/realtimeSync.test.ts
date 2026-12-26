import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  mergeDeliveryRecords,
  reconcileDeliveryTimeline,
  syncSelectedDeliveryWithList,
} from '../utils/deliveryStatusSync';
import { mapFirestoreDeliveryToOrder } from '../utils/adminReconciliation';
import {
  buildAcceptedVendorNotification,
  respondToDeliveryOffer,
  updateCourierDeliveryStatus,
} from '../server/dispatchService';
import type { DeliveryOrder, DeliveryStatus } from '../types';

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

  return {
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
    __listCol: (col: string) => Array.from(getColMap(col).entries()).map(([id, data]) => ({ id, ...data })),
  };
}

const FROZEN_INITIAL_TIMELINE: DeliveryOrder['timeline'] = [
  { id: 't1', stepNumber: 1, title: 'Commande créée', description: 'Créée', timestamp: '09:00', status: 'completed' },
  { id: 't2', stepNumber: 2, title: 'Recherche livreur', description: 'En attente', status: 'active' },
  { id: 't3', stepNumber: 3, title: 'Acceptation livreur', description: 'En attente', status: 'pending' },
  { id: 't4', stepNumber: 4, title: 'Récupération colis', description: 'En attente', status: 'pending' },
  { id: 't5', stepNumber: 5, title: 'En cours de livraison', description: 'En attente', status: 'pending' },
  { id: 't6', stepNumber: 6, title: 'Preuve de livraison (POD)', description: 'En attente', status: 'pending' },
];

describe('Real-Time Bidirectional Sync (Courier ↔ Vendor)', () => {
  const baseMs = Date.UTC(2026, 11, 26, 10, 0, 0); // 11:00 Africa/Porto-Novo (UTC+1)

  it('reconcileDeliveryTimeline handles all 8 LivraLink statuses cleanly and keeps open broadcast copy', () => {
    const statuses: DeliveryStatus[] = [
      'en_attente',
      'assignee',
      'acceptee',
      'colis_recupere',
      'en_cours',
      'livree',
      'echec',
      'retourne_vendeur',
    ];

    for (const status of statuses) {
      const steps = reconcileDeliveryTimeline({
        status,
        dispatchMode: status === 'en_attente' ? 'open' : undefined,
        courierName: status === 'en_attente' ? undefined : 'Koffi Livreur',
        createdAt: '2026-12-26T09:00:00.000Z',
        assignedAt: '2026-12-26T09:05:00.000Z',
        acceptedAt: '2026-12-26T09:07:00.000Z',
        pickedUpAt: '2026-12-26T09:20:00.000Z',
        inTransitAt: '2026-12-26T09:25:00.000Z',
        deliveredAt: status === 'livree' ? '2026-12-26T09:50:00.000Z' : undefined,
        failedAt: status === 'echec' || status === 'retourne_vendeur' ? '2026-12-26T09:55:00.000Z' : undefined,
        returnedToVendorAt: status === 'retourne_vendeur' ? '2026-12-26T10:30:00.000Z' : undefined,
        returnProof:
          status === 'retourne_vendeur'
            ? ({ receivedByName: 'Boutique A', returnReason: 'Client absent' } as any)
            : undefined,
      });

      if (status === 'en_attente') {
        assert.equal(steps[1].status, 'completed');
        assert.equal(steps[2].status, 'active');
        assert.match(steps[1].title, /Diffusion ouverte/i);
      } else if (status === 'assignee') {
        // With acceptedAt present, step 3 (Mission acceptée) is completed and step 4 (Colis récupéré) is active
        assert.equal(steps[1].status, 'completed');
        assert.equal(steps[2].status, 'completed');
        assert.equal(steps[3].status, 'active');
      } else if (status === 'acceptee') {
        assert.equal(steps[2].status, 'completed');
        assert.equal(steps[3].status, 'active');
      } else if (status === 'colis_recupere') {
        assert.equal(steps[3].status, 'completed');
        assert.equal(steps[4].status, 'active');
        assert.equal(steps[3].timestamp, '10:20'); // Africa/Porto-Novo UTC+1
      } else if (status === 'en_cours') {
        assert.equal(steps[4].status, 'completed');
        assert.equal(steps[5].status, 'active');
      } else if (status === 'livree') {
        assert.equal(steps.length, 6);
        assert.equal(steps[5].status, 'completed');
      } else if (status === 'echec') {
        assert.equal(steps.length, 7);
        assert.equal(steps[6].stepNumber, 7);
        assert.equal(steps[6].status, 'failed');
      } else if (status === 'retourne_vendeur') {
        assert.equal(steps.length, 8);
        assert.equal(steps[6].status, 'completed');
        assert.equal(steps[7].stepNumber, 8);
        assert.equal(steps[7].status, 'completed');
        assert.match(steps[7].description, /Boutique A/);
      }
    }
  });

  it('mapFirestoreDeliveryToOrder heals legacy Firestore docs with frozen creation-time timelines', () => {
    const mapped = mapFirestoreDeliveryToOrder(
      {
        id: '#LL-RT-1',
        merchantId: 'vendor_1',
        status: 'colis_recupere',
        courierName: 'Koffi Test',
        createdAt: '2026-12-26T08:00:00.000Z',
        pickedUpAt: '2026-12-26T10:00:00.000Z', // 11:00 Benin
        timeline: FROZEN_INITIAL_TIMELINE,
      },
      'LL-RT-1'
    );

    assert.equal(mapped.status, 'colis_recupere');
    assert.equal(mapped.timeline[3].stepNumber, 4);
    assert.equal(mapped.timeline[3].status, 'completed');
    assert.equal(mapped.timeline[3].timestamp, '11:00');
    assert.equal(mapped.timeline[4].stepNumber, 5);
    assert.equal(mapped.timeline[4].status, 'active');
  });

  it('mergeDeliveryRecords protects fresher/terminal status and live GPS from stale companion docs', () => {
    const freshOrder = mapFirestoreDeliveryToOrder(
      {
        id: '#LL-RT-2',
        merchantId: 'vendor_1',
        status: 'colis_recupere',
        courierId: 'c1',
        courierName: 'Koffi Test',
        courierLat: 6.3712,
        courierLng: 2.4189,
        courierLocationUpdatedAt: '2026-12-26T10:05:00.000Z',
        pickedUpAt: '2026-12-26T10:05:00.000Z',
        updatedAt: '2026-12-26T10:05:00.000Z',
      },
      'LL-RT-2'
    );

    const staleMission = mapFirestoreDeliveryToOrder(
      {
        id: '#LL-RT-2',
        merchantId: 'vendor_1',
        status: 'en_attente',
        courierLat: 6.3600,
        courierLng: 2.4000,
        createdAt: '2026-12-26T09:50:00.000Z',
        timeline: FROZEN_INITIAL_TIMELINE,
      },
      'LL-RT-2'
    );

    const merged = mergeDeliveryRecords(freshOrder, staleMission);
    assert.equal(merged.status, 'colis_recupere');
    assert.equal(merged.courierId, 'c1');
    assert.equal(merged.courierLat, 6.3712);
    assert.equal(merged.timeline[3].status, 'completed');

    const deliveredOrder = mapFirestoreDeliveryToOrder(
      {
        id: '#LL-RT-3',
        merchantId: 'vendor_1',
        status: 'livree',
        deliveredAt: '2026-12-26T10:20:00.000Z',
        updatedAt: '2026-12-26T10:20:00.000Z',
      },
      'LL-RT-3'
    );
    const staleInTransit = mapFirestoreDeliveryToOrder(
      {
        id: '#LL-RT-3',
        merchantId: 'vendor_1',
        status: 'en_cours',
        updatedAt: '2026-12-26T10:25:00.000Z',
      },
      'LL-RT-3'
    );
    assert.equal(mergeDeliveryRecords(deliveredOrder, staleInTransit).status, 'livree');
  });

  it('syncSelectedDeliveryWithList preserves reference when unchanged and updates immediately on change', () => {
    const initial = mapFirestoreDeliveryToOrder(
      {
        id: '#LL-RT-4',
        merchantId: 'vendor_1',
        status: 'acceptee',
        updatedAt: '2026-12-26T10:00:00.000Z',
      },
      'LL-RT-4'
    );
    const sameRef = syncSelectedDeliveryWithList(initial, [initial]);
    assert.equal(sameRef, initial);

    const advanced = mapFirestoreDeliveryToOrder(
      {
        id: '#LL-RT-4',
        merchantId: 'vendor_1',
        status: 'colis_recupere',
        pickedUpAt: '2026-12-26T10:05:00.000Z',
        updatedAt: '2026-12-26T10:05:00.000Z',
      },
      'LL-RT-4'
    );
    const updatedRef = syncSelectedDeliveryWithList(initial, [advanced]);
    assert.notEqual(updatedRef, initial);
    assert.equal(updatedRef?.status, 'colis_recupere');
    assert.equal(updatedRef?.timeline[3].status, 'completed');
  });

  it('buildAcceptedVendorNotification uses canonical vendeur_tracking actionView', () => {
    const notif = buildAcceptedVendorNotification({
      orderDisplayId: '#LL-RT-5',
      orderDocId: 'LL-RT-5',
      merchantId: 'vendor_1',
      courierUid: 'c1',
      courierName: 'Koffi',
      nowMs: baseMs,
    });
    assert.equal(notif.data.actionView, 'vendeur_tracking');
    assert.equal(notif.data.orderDocId, 'LL-RT-5');
  });

  it('backend dispatchService persists reconciled timeline, timestamps, and vendor notification metadata across accept → pickup → en_cours → echec → retourne_vendeur', async () => {
    const db = createMockFirestore({
      users: {
        c1: {
          uid: 'c1',
          role: 'livreur',
          fullName: 'Koffi Express',
          isKycVerified: true,
          kycStatus: 'valide',
          status: 'en_ligne',
          isAvailable: true,
        },
        vendor_1: {
          uid: 'vendor_1',
          role: 'vendeur',
        },
      },
      deliveries: {
        LLRT9: {
          id: '#LLRT9',
          orderId: '#LLRT9',
          merchantId: 'vendor_1',
          status: 'en_attente',
          dispatchMode: 'open',
          dispatchState: 'open',
          targetCourierId: null,
          createdAt: new Date(baseMs - 60_000).toISOString(),
          timeline: FROZEN_INITIAL_TIMELINE,
          deliveryFee: 1500,
          itemValueCOD: 8000,
          pickupLocation: { name: 'Boutique A', address: 'Haie Vive', commune: 'Haie Vive', coordinates: [6.36, 2.4] },
          dropoffLocation: { name: 'Client', address: 'Akpakpa', commune: 'Akpakpa', coordinates: [6.36, 2.44] },
        },
      },
      priority_missions: {
        LLRT9: {
          id: 'LLRT9',
          merchantId: 'vendor_1',
          status: 'en_attente',
          dispatchMode: 'open',
          targetCourierId: null,
        },
      },
    });

    await respondToDeliveryOffer(db, {
      orderDocId: 'LLRT9',
      courierUid: 'c1',
      action: 'accept',
      nowMs: baseMs,
    });
    let doc = db.__get('deliveries', 'LLRT9');
    assert.equal(doc.status, 'assignee');
    assert.equal(doc.dispatchState, 'assigned');
    assert.ok(doc.acceptedAt);
    assert.equal(doc.timeline[2].status, 'completed');
    assert.equal(doc.timeline[3].status, 'active');

    const acceptNotifs = db.__listCol('notifications').filter((n) => n.type === 'order_accepted');
    assert.ok(acceptNotifs.length >= 1);
    assert.equal(acceptNotifs[0].actionView, 'vendeur_tracking');
    assert.equal(acceptNotifs[0].orderDocId, 'LLRT9');

    await updateCourierDeliveryStatus(db, {
      orderDocId: 'LLRT9',
      courierUid: 'c1',
      status: 'colis_recupere',
      statusNote: 'Colis pris en boutique',
      nowMs: baseMs + 120_000,
    });
    doc = db.__get('deliveries', 'LLRT9');
    assert.equal(doc.status, 'colis_recupere');
    assert.ok(doc.pickedUpAt);
    assert.equal(doc.timeline[3].status, 'completed');
    assert.equal(doc.timeline[4].status, 'active');

    await updateCourierDeliveryStatus(db, {
      orderDocId: 'LLRT9',
      courierUid: 'c1',
      status: 'en_cours',
      nowMs: baseMs + 240_000,
    });
    doc = db.__get('deliveries', 'LLRT9');
    assert.equal(doc.status, 'en_cours');
    assert.ok(doc.inTransitAt);
    assert.equal(doc.timeline[4].status, 'completed');
    assert.equal(doc.timeline[5].status, 'active');

    await updateCourierDeliveryStatus(db, {
      orderDocId: 'LLRT9',
      courierUid: 'c1',
      status: 'echec',
      statusNote: 'Client injoignable',
      nowMs: baseMs + 360_000,
    });
    doc = db.__get('deliveries', 'LLRT9');
    assert.equal(doc.status, 'echec');
    assert.ok(doc.failedAt);
    assert.equal(doc.timeline.length, 7);
    assert.equal(doc.timeline[6].status, 'failed');

    await updateCourierDeliveryStatus(db, {
      orderDocId: 'LLRT9',
      courierUid: 'c1',
      status: 'retourne_vendeur',
      returnProof: {
        receivedByName: 'Maman Boutique',
        returnReason: 'Client absent après 3 appels',
        photoUrl: 'data:image/jpeg;base64,/9j/4AAQ',
        signatureUrl: 'data:image/png;base64,iVBOR',
      } as any,
      nowMs: baseMs + 600_000,
    });
    doc = db.__get('deliveries', 'LLRT9');
    assert.equal(doc.status, 'retourne_vendeur');
    assert.ok(doc.returnedToVendorAt);
    assert.equal(doc.timeline.length, 8);
    assert.equal(doc.timeline[7].status, 'completed');

    const statusNotifs = db.__listCol('notifications').filter((n) => n.type === 'order_status');
    assert.ok(statusNotifs.length >= 4);
    assert.ok(statusNotifs.every((n) => n.orderDocId === 'LLRT9' && n.actionView === 'vendeur_tracking'));
  });

  it('AppContext enforces resilient onSnapshot fallbacks, live merge, selectedDelivery sync, resync events, and courier-sender alerts', () => {
    const appContextSrc = fs.readFileSync(path.resolve('src/context/AppContext.tsx'), 'utf8');
    assert.match(appContextSrc, /attachOrderedSnapshotWithFallback/);
    assert.match(appContextSrc, /syncSelectedDeliveryWithList\(prev,\s*deliveries\)/);
    assert.match(appContextSrc, /mergeDeliveryRecords\(/);
    assert.match(appContextSrc, /addEventListener\('focus',\s*scheduleCatchUpResync\)/);
    assert.match(appContextSrc, /addEventListener\('online',\s*scheduleCatchUpResync\)/);
    assert.match(appContextSrc, /addEventListener\('visibilitychange',\s*handleVisibilityChange\)/);
    assert.match(appContextSrc, /n\.senderId !== firebaseUser\.uid/);
    assert.doesNotMatch(appContextSrc, /n\.senderId === 'system_backend'/);
    assert.match(appContextSrc, /'order_created'/);
  });
});
