import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  angularDifferenceDegrees,
  buildOrderedTourStops,
  computeBearingDegrees,
  evaluateParcelCorridorCompatibility,
  extractOrderCorridorGeometry,
  getDefaultMaxActiveParcelsForVehicle,
  validateBatchCorridorCompatibility,
} from '../utils/corridorBatchEngine';
import { mergePlatformConfigBundle } from '../server/platformConfigService';
import { isCourierEligibleForDispatch } from '../utils/dispatchEngine';
import {
  acceptBatchTour,
  listCompatibleParcelsForCourier,
} from '../server/tourBatchService';
import { respondToDeliveryOffer } from '../server/dispatchService';
import { createP0SecurityService } from '../server/p0Security';

// Minimal deterministic in-memory Firestore mock supporting transactions, queries, and concurrency serialization
function createMockFirestore(seed: Record<string, Record<string, any>> = {}) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(seed)) {
    const m = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, structuredClone(data));
    }
    store.set(col, m);
  }

  let txLock: Promise<any> = Promise.resolve();

  const ensureCol = (colName: string) => {
    if (!store.has(colName)) store.set(colName, new Map());
    return store.get(colName)!;
  };

  const makeSnap = (colName: string, id: string) => {
    const data = ensureCol(colName).get(id);
    return {
      id,
      exists: Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const makeQuery = (colName: string, filters: Array<{ field: string; value: any }> = [], maxLimit?: number) => {
    const execute = async () => {
      const col = ensureCol(colName);
      const docs: any[] = [];
      for (const [id, data] of col.entries()) {
        const matches = filters.every((f) => data?.[f.field] === f.value);
        if (matches) {
          docs.push({
            id,
            exists: true,
            data: () => structuredClone(data),
          });
        }
        if (maxLimit !== undefined && docs.length >= maxLimit) break;
      }
      return { docs };
    };
    return {
      __isQuery: true,
      where: (field: string, _op: string, value: any) => makeQuery(colName, [...filters, { field, value }], maxLimit),
      limit: (n: number) => makeQuery(colName, filters, n),
      get: execute,
    };
  };

  const makeDocRef = (colName: string, id: string): any => ({
    __isDoc: true,
    colName,
    id,
    get: async () => makeSnap(colName, id),
    set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      const col = ensureCol(colName);
      const prev = col.get(id) || {};
      col.set(id, opts?.merge ? { ...prev, ...structuredClone(data) } : structuredClone(data));
    },
    update: async (patch: Record<string, any>) => {
      const col = ensureCol(colName);
      const prev = col.get(id);
      if (!prev) throw new Error(`NOT_FOUND:${colName}/${id}`);
      col.set(id, { ...prev, ...structuredClone(patch) });
    },
    collection: (subName: string) => makeColRef(`${colName}/${id}/${subName}`),
  });

  const makeColRef = (colName: string): any => ({
    doc: (id: string) => makeDocRef(colName, id),
    where: (field: string, _op: string, value: any) => makeQuery(colName, [{ field, value }]),
    limit: (n: number) => makeQuery(colName, [], n),
    get: async () => makeQuery(colName).get(),
  });

  const db = {
    collection: (colName: string) => makeColRef(colName),
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const run = async () => {
        const pendingWrites: Array<() => void> = [];
        const tx = {
          get: async (target: any) => {
            if (target?.__isDoc) {
              return makeSnap(target.colName, target.id);
            }
            if (target?.__isQuery) {
              return target.get();
            }
            return { docs: [] };
          },
          set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
            pendingWrites.push(() => {
              const col = ensureCol(ref.colName);
              const prev = col.get(ref.id) || {};
              col.set(ref.id, opts?.merge ? { ...prev, ...structuredClone(data) } : structuredClone(data));
            });
          },
          update: (ref: any, patch: Record<string, any>) => {
            pendingWrites.push(() => {
              const col = ensureCol(ref.colName);
              const prev = col.get(ref.id);
              if (!prev) throw new Error(`NOT_FOUND:${ref.colName}/${ref.id}`);
              col.set(ref.id, { ...prev, ...structuredClone(patch) });
            });
          },
          delete: (ref: any) => {
            pendingWrites.push(() => {
              ensureCol(ref.colName).delete(ref.id);
            });
          },
        };
        const result = await fn(tx);
        for (const w of pendingWrites) w();
        return result;
      };
      const next = txLock.then(run, run);
      txLock = next.catch(() => {});
      return next;
    },
    getDocData: (colName: string, id: string) => ensureCol(colName).get(id),
    listCol: (colName: string): Array<Record<string, any>> =>
      Array.from(ensureCol(colName).entries()).map(([id, data]) => ({ id, ...data })),
  };

  return db;
}

const makeOrder = (id: string, overrides: Record<string, any> = {}): Record<string, any> => ({
  id: `#${id}`,
  status: 'en_attente',
  merchantId: 'vendor_1',
  merchantStoreName: 'Boutique A',
  clientName: 'Client Secret',
  clientPhone: '+22997001122',
  pickupLocation: {
    name: 'Boutique A',
    address: 'Rue privée 101',
    commune: 'Cotonou - Haie Vive',
    coordinates: [6.3600, 2.4000] as [number, number],
  },
  dropoffLocation: {
    name: 'Client Secret',
    address: 'Portail bleu maison 42',
    details: 'Appeler en arrivant',
    commune: 'Cotonou - Fidjrossè',
    coordinates: [6.3600, 2.3600] as [number, number], // Westbound (~270°)
  },
  itemDescription: 'Colis test',
  itemWeightKg: 2,
  itemFormat: 'M',
  vehicleCategory: 'moto',
  deliveryFee: 1500,
  distanceKm: 4.5,
  itemValueCOD: 12000,
  dispatchState: 'exhausted',
  createdAt: new Date(1700000000000).toISOString(),
  ...overrides,
});

const makeCourier = (uid: string, overrides: Record<string, any> = {}) => ({
  uid,
  role: 'livreur',
  fullName: `Livreur ${uid}`,
  phone: '+22996000000',
  email: `${uid}@livralink.bj`,
  vehicleType: 'Moto 125cc',
  status: 'en_ligne',
  isAvailable: true,
  isKycVerified: true,
  kycStatus: 'valide',
  acceptsBatchTours: true,
  locationLat: 6.3605,
  locationLng: 2.4010,
  locationUpdatedAt: new Date(1700000000000).toISOString(),
  locationSource: 'browser_gps',
  walletBalanceFCFA: 0,
  courierWalletBalanceFCFA: 0,
  vendorWalletBalanceFCFA: 0,
  totalDeliveries: 0,
  completedDeliveries: 0,
  ...overrides,
});

describe('corridorBatchEngine pure logic', () => {
  it('computes default capacity per vehicle category', () => {
    assert.equal(getDefaultMaxActiveParcelsForVehicle('Moto 125cc'), 4);
    assert.equal(getDefaultMaxActiveParcelsForVehicle('Tricycle'), 6);
    assert.equal(getDefaultMaxActiveParcelsForVehicle('Voiture'), 6);
    assert.equal(getDefaultMaxActiveParcelsForVehicle('Camionnette'), 6);
  });

  it('accepts same-corridor parcels and rejects opposite directions', () => {
    const bearingWest = computeBearingDegrees({ lat: 6.36, lng: 2.40 }, { lat: 6.36, lng: 2.36 });
    const bearingEast = computeBearingDegrees({ lat: 6.36, lng: 2.40 }, { lat: 6.36, lng: 2.44 });
    assert.ok(angularDifferenceDegrees(bearingWest, bearingEast) > 170);

    const g1 = extractOrderCorridorGeometry('o1', makeOrder('LL-1'));
    const g2 = extractOrderCorridorGeometry('o2', makeOrder('LL-2', {
      merchantId: 'vendor_2',
      merchantStoreName: 'Boutique B',
      pickupLocation: { name: 'Boutique B', address: 'Rue 2', commune: 'Cotonou - Haie Vive', coordinates: [6.362, 2.398] },
      dropoffLocation: { name: 'Client 2', address: 'Rue B', commune: 'Cotonou - Fidjrossè', coordinates: [6.362, 2.355] },
    }));
    const gOpp = extractOrderCorridorGeometry('o3', makeOrder('LL-3', {
      dropoffLocation: { name: 'Client Opp', address: 'Est', commune: 'Cotonou - Akpakpa', coordinates: [6.360, 2.455] },
    }));

    assert.equal(validateBatchCorridorCompatibility({ orders: [g1, g2], courierVehicle: 'Moto' }).ok, true);
    const bad = validateBatchCorridorCompatibility({ orders: [g1, gOpp], courierVehicle: 'Moto' });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'CORRIDOR_INCOMPATIBLE');
  });

  it('guarantees every pickup stop strictly precedes its dropoff stop', () => {
    const orders = [
      extractOrderCorridorGeometry('o1', makeOrder('LL-1')),
      extractOrderCorridorGeometry('o2', makeOrder('LL-2', {
        merchantId: 'vendor_2',
        pickupLocation: { name: 'Boutique B', address: 'Rue B', commune: 'Haie Vive', coordinates: [6.361, 2.401] },
        dropoffLocation: { name: 'Client 2', address: 'Rue C', commune: 'Fidjrossè', coordinates: [6.358, 2.352] },
      })),
    ];
    const { stops } = buildOrderedTourStops(orders, { lat: 6.360, lng: 2.400 });
    assert.equal(stops.length, 4);
    for (const o of orders) {
      const pIdx = stops.findIndex((s) => s.orderDocId === o.orderDocId && s.kind === 'pickup');
      const dIdx = stops.findIndex((s) => s.orderDocId === o.orderDocId && s.kind === 'dropoff');
      assert.ok(pIdx >= 0 && dIdx > pIdx);
    }
  });
});

describe('dispatchEngine batch eligibility regression', () => {
  it('keeps strict solo rejection by default and allows opt-in batch when under capacity', () => {
    const busyCourier = {
      id: 'c1',
      role: 'livreur',
      status: 'en_course',
      isAvailable: false,
      isKycVerified: true,
      acceptsBatchTours: true,
      activeParcelCount: 1,
      maxActiveParcels: 4,
    };
    assert.equal(isCourierEligibleForDispatch(busyCourier), false);
    assert.equal(isCourierEligibleForDispatch(busyCourier, { allowBatchingWhenEnCourse: true }), true);
    assert.equal(
      isCourierEligibleForDispatch({ ...busyCourier, activeParcelCount: 4 }, { allowBatchingWhenEnCourse: true }),
      false
    );
    assert.equal(
      isCourierEligibleForDispatch({ ...busyCourier, acceptsBatchTours: false }, { allowBatchingWhenEnCourse: true }),
      false
    );
  });
});

describe('tourBatchService & independent POD completion', () => {
  const nowMs = 1700000100000;

  it('lists sanitized parcels without client PII and hides unexpired exclusive offers for other couriers', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1'),
      },
      deliveries: {
        open_1: makeOrder('LL-OPEN'),
        reserved_other: makeOrder('LL-RES', {
          targetCourierId: 'c_other',
          dispatchState: 'offered',
          offerExpiresAt: nowMs + 25000,
        }),
      },
    });

    const res = await listCompatibleParcelsForCourier(db, { courierUid: 'c1', nowMs });
    assert.equal(res.parcels.length, 1);
    const p = res.parcels[0] as any;
    assert.equal(p.orderDocId, 'open_1');
    assert.equal(p.clientPhone, undefined);
    assert.equal(p.clientName, undefined);
    assert.equal(p.dropoffAddress, undefined);
    assert.equal(p.hasCOD, true);
  });

  it('accepts multiple compatible parcels from different vendors atomically and emits per-vendor notifications', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1'),
        vendor_1: { uid: 'vendor_1', role: 'vendeur', storeName: 'Boutique A' },
        vendor_2: { uid: 'vendor_2', role: 'vendeur', storeName: 'Boutique B' },
      },
      deliveries: {
        o1: makeOrder('LL-1', { merchantId: 'vendor_1', deliveryFee: 1500 }),
        o2: makeOrder('LL-2', {
          merchantId: 'vendor_2',
          merchantStoreName: 'Boutique B',
          deliveryFee: 2000,
          pickupLocation: { name: 'Boutique B', address: 'Rue 2', commune: 'Cotonou - Haie Vive', coordinates: [6.362, 2.399] },
          dropoffLocation: { name: 'Client 2', address: 'Rue B', commune: 'Cotonou - Fidjrossè', coordinates: [6.361, 2.356] },
        }),
      },
    });

    const accepted = await acceptBatchTour(db, {
      courierUid: 'c1',
      orderDocIds: ['o1', 'o2'],
      nowMs,
    });
    assert.equal(accepted.success, true);
    assert.ok(accepted.tourId);
    assert.equal(accepted.vendorCount, 2);
    assert.equal(accepted.activeParcelCount, 2);

    const o1 = db.getDocData('deliveries', 'o1')!;
    const o2 = db.getDocData('deliveries', 'o2')!;
    assert.equal(o1.tourId, accepted.tourId);
    assert.equal(o2.tourId, accepted.tourId);
    assert.equal(o1.courierId, 'c1');
    assert.equal(o2.courierId, 'c1');

    const notifs = db.listCol('notifications');
    assert.equal(notifs.filter((n) => n.recipientId === 'vendor_1').length, 1);
    assert.equal(notifs.filter((n) => n.recipientId === 'vendor_2').length, 1);
  });

  it('rolls back entire batch atomically when 1 parcel is already taken', async () => {
    const db = createMockFirestore({
      users: { c1: makeCourier('c1') },
      deliveries: {
        o1: makeOrder('LL-1'),
        o2: makeOrder('LL-2', { merchantId: 'vendor_2' }),
        o3_taken: makeOrder('LL-3', { status: 'assignee', courierId: 'c_other' }),
      },
    });

    await assert.rejects(
      () => acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1', 'o2', 'o3_taken'], nowMs }),
      (err: any) => err?.code === 'ALREADY_ASSIGNED'
    );

    assert.equal(db.getDocData('deliveries', 'o1')!.status, 'en_attente');
    assert.equal(db.getDocData('deliveries', 'o2')!.status, 'en_attente');
    assert.equal(db.getDocData('courier_tours', db.listCol('courier_tours')[0]?.id || 'none'), undefined);
  });

  it('rejects incompatible corridor and capacity overflow server-side', async () => {
    const db = createMockFirestore({
      users: { c1: makeCourier('c1', { vehicleType: 'Moto 125cc' }) },
      deliveries: {
        o1: makeOrder('LL-1'),
        o2: makeOrder('LL-2'),
        o3: makeOrder('LL-3'),
        o4: makeOrder('LL-4'),
        o5: makeOrder('LL-5'),
        o_opp: makeOrder('LL-OPP', {
          dropoffLocation: { name: 'Opp', address: 'Est', commune: 'Akpakpa', coordinates: [6.360, 2.460] },
        }),
      },
    });

    await assert.rejects(
      () => acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1', 'o_opp'], nowMs }),
      (err: any) => err?.code === 'CORRIDOR_INCOMPATIBLE'
    );

    await assert.rejects(
      () => acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1', 'o2', 'o3', 'o4', 'o5'], nowMs }),
      (err: any) => err?.code === 'CAPACITY_EXCEEDED'
    );
  });

  it('handles concurrent acceptance of the same parcel cleanly (exactly 1 winner)', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1'),
        c2: makeCourier('c2'),
      },
      deliveries: {
        o1: makeOrder('LL-RACE'),
      },
    });

    const results = await Promise.allSettled([
      acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1'], nowMs }),
      acceptBatchTour(db, { courierUid: 'c2', orderDocIds: ['o1'], nowMs }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal((rejected[0].reason as any)?.code, 'ALREADY_ASSIGNED');
  });

  it('preserves strict solo mode when acceptsBatchTours is false', async () => {
    const db = createMockFirestore({
      users: { c_solo: makeCourier('c_solo', { acceptsBatchTours: false, status: 'en_course', isAvailable: false }) },
      deliveries: {
        active_1: makeOrder('LL-ACT', { status: 'en_cours', courierId: 'c_solo' }),
        offer_2: makeOrder('LL-OFF2', { targetCourierId: 'c_solo', dispatchState: 'offered', offerExpiresAt: nowMs + 30000 }),
      },
    });

    await assert.rejects(
      () => respondToDeliveryOffer(db, { orderDocId: 'offer_2', courierUid: 'c_solo', action: 'accept', nowMs }),
      (err: any) => err?.code === 'COURIER_BUSY'
    );

    await assert.rejects(
      () => acceptBatchTour(db, { courierUid: 'c_solo', orderDocIds: ['offer_2'], nowMs }),
      (err: any) => err?.code === 'BATCH_TOURS_DISABLED'
    );
  });

  it('completes POD independently per parcel and closes tour/releases courier only after the last parcel', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1'),
        vendor_1: { uid: 'vendor_1', role: 'vendeur' },
        vendor_2: { uid: 'vendor_2', role: 'vendeur' },
      },
      deliveries: {
        o1: makeOrder('LL-1', {
          merchantId: 'vendor_1',
          deliveryFee: 1500,
          customerPaymentMode: 'delivery_fee_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 1500,
        }),
        o2: makeOrder('LL-2', {
          merchantId: 'vendor_2',
          deliveryFee: 2000,
          customerPaymentMode: 'delivery_fee_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 2000,
          pickupLocation: { name: 'B2', address: 'R2', commune: 'Haie Vive', coordinates: [6.361, 2.399] },
          dropoffLocation: { name: 'C2', address: 'R2', commune: 'Fidjrossè', coordinates: [6.361, 2.356] },
        }),
      },
      'deliveries/o1/private': {
        otp: { otpCode: '1234', merchantId: 'vendor_1' },
      },
      'deliveries/o2/private': {
        otp: { otpCode: '5678', merchantId: 'vendor_2' },
      },
      system_config: {
        platform_settings: {
          commissions: {
            commissionEnabled: false,
            platformCommissionPercent: 5,
            vendorCommissionEnabled: false,
            vendorCommissionPercent: 0,
            serviceFeeEnabled: false,
            serviceFeePercent: 0,
          },
        },
      },
    });

    const batch = await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1', 'o2'], nowMs });
    const tourId = batch.tourId!;
    const p0 = createP0SecurityService(db as any, {
      getSecretSalt: () => 'unit-test-hmac-secret-salt-minimum-32-chars-ok',
      now: () => nowMs + 60_000,
    });

    await db.collection('deliveries').doc('o1').update({ status: 'colis_recupere' });

    const pod1 = await p0.completeDeliveryPod({
      cleanDocId: 'o1',
      callerUid: 'c1',
      callerEmail: 'c1@livralink.bj',
      isAdmin: false,
      otpCode: '1234',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo1%2Fsignature_1.png?alt=media&token=abc',
      signedByName: 'Client 1',
    });
    assert.equal(pod1.ok, true, `pod1 failed: ${JSON.stringify(pod1)}`);
    if (pod1.ok) {
      assert.equal(pod1.courierReleasedOnline, false);
      assert.equal(pod1.walletCreditAmountFCFA, 1500);
    }
    assert.equal(db.getDocData('users', 'c1')!.status, 'en_course');
    assert.equal(db.getDocData('courier_tours', tourId)!.status, 'active');
    assert.equal(db.getDocData('deliveries', 'o2')!.status, 'assignee');

    await db.collection('deliveries').doc('o2').update({ status: 'colis_recupere' });

    const pod2 = await p0.completeDeliveryPod({
      cleanDocId: 'o2',
      callerUid: 'c1',
      callerEmail: 'c1@livralink.bj',
      isAdmin: false,
      otpCode: '5678',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo2%2Fsignature_2.png?alt=media&token=def',
      signedByName: 'Client 2',
    });
    assert.equal(pod2.ok, true, `pod2 failed: ${JSON.stringify(pod2)}`);
    if (pod2.ok) {
      assert.equal(pod2.courierReleasedOnline, true);
      assert.equal(pod2.walletCreditAmountFCFA, 2000);
    }
    assert.equal(db.getDocData('users', 'c1')!.status, 'en_ligne');
    assert.equal(db.getDocData('users', 'c1')!.courierWalletBalanceFCFA, 3500);
    assert.equal(db.getDocData('users', 'c1')!.walletBalanceFCFA, 0);
    assert.equal(db.listCol('courier_wallet_transactions').length, 2);
    assert.equal(db.listCol('vendor_wallet_transactions').length, 0);
    assert.equal(db.getDocData('courier_tours', tourId)!.status, 'completed');
  });

  it('applies 5% courier commission independently per parcel when commissionEnabled is true without double-counting', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1'),
        vendor_1: { uid: 'vendor_1', role: 'vendeur' },
        vendor_2: { uid: 'vendor_2', role: 'vendeur' },
      },
      deliveries: {
        o1: makeOrder('LL-1', {
          merchantId: 'vendor_1',
          deliveryFee: 1000,
          customerPaymentMode: 'delivery_fee_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 1000,
        }),
        o2: makeOrder('LL-2', {
          merchantId: 'vendor_2',
          deliveryFee: 2000,
          customerPaymentMode: 'delivery_fee_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 2000,
          pickupLocation: { name: 'B2', address: 'R2', commune: 'Haie Vive', coordinates: [6.361, 2.399] },
          dropoffLocation: { name: 'C2', address: 'R2', commune: 'Fidjrossè', coordinates: [6.361, 2.356] },
        }),
      },
      'deliveries/o1/private': { otp: { otpCode: '1111', merchantId: 'vendor_1' } },
      'deliveries/o2/private': { otp: { otpCode: '2222', merchantId: 'vendor_2' } },
      system_config: {
        platform_settings: {
          commissions: {
            commissionEnabled: true,
            platformCommissionPercent: 5,
            vendorCommissionEnabled: false,
            vendorCommissionPercent: 0,
            serviceFeeEnabled: false,
            serviceFeePercent: 0,
          },
        },
      },
    });

    await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1', 'o2'], nowMs });
    await db.collection('deliveries').doc('o1').update({ status: 'colis_recupere' });
    await db.collection('deliveries').doc('o2').update({ status: 'colis_recupere' });

    const p0 = createP0SecurityService(db as any, {
      getSecretSalt: () => 'unit-test-hmac-secret-salt-minimum-32-chars-ok',
      now: () => nowMs + 60_000,
    });

    const pod1 = await p0.completeDeliveryPod({
      cleanDocId: 'o1',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '1111',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo1%2Fsig.png?alt=media&token=1',
      signedByName: 'C1',
    });
    const pod2 = await p0.completeDeliveryPod({
      cleanDocId: 'o2',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '2222',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo2%2Fsig.png?alt=media&token=2',
      signedByName: 'C2',
    });

    assert.equal(pod1.ok && pod1.walletCreditAmountFCFA, 950);
    assert.equal(pod1.ok && pod1.commissionAmountFCFA, 50);
    assert.equal(pod2.ok && pod2.walletCreditAmountFCFA, 1900);
    assert.equal(pod2.ok && pod2.commissionAmountFCFA, 100);
    assert.equal(db.getDocData('users', 'c1')!.courierWalletBalanceFCFA, 2850);
    assert.equal(db.getDocData('users', 'c1')!.walletBalanceFCFA, 0);
    assert.equal(db.listCol('courier_wallet_transactions').length, 2);
    assert.equal(db.listCol('platform_ledger').filter((e) => e.type === 'platform_commission').length, 2);
    assert.equal(db.listCol('commission_debts').length, 0);
    assert.equal(db.listCol('wallet_transactions').length, 0);
  });

  it('prevents transitive corridor drift (0° -> 40° -> 80° rejected)', () => {
    const basePickup = { lat: 6.3600, lng: 2.4000 };
    const pointAtBearing = (deg: number, distDeg = 0.05): [number, number] => {
      const rad = (deg * Math.PI) / 180;
      return [
        Math.round((basePickup.lat + Math.cos(rad) * distDeg) * 1e6) / 1e6,
        Math.round((basePickup.lng + Math.sin(rad) * distDeg) * 1e6) / 1e6,
      ];
    };

    const g0 = extractOrderCorridorGeometry('g0', makeOrder('LL-0', {
      dropoffLocation: { name: 'D0', address: 'A', commune: 'Zone 0', coordinates: pointAtBearing(0) },
    }));
    const g40 = extractOrderCorridorGeometry('g40', makeOrder('LL-40', {
      dropoffLocation: { name: 'D40', address: 'A', commune: 'Zone 40', coordinates: pointAtBearing(40) },
    }));
    const g80 = extractOrderCorridorGeometry('g80', makeOrder('LL-80', {
      dropoffLocation: { name: 'D80', address: 'A', commune: 'Zone 80', coordinates: pointAtBearing(80) },
    }));

    assert.equal(validateBatchCorridorCompatibility({ orders: [g0, g40], courierVehicle: 'Moto' }).ok, true);
    const drift = validateBatchCorridorCompatibility({ orders: [g0, g40, g80], courierVehicle: 'Moto' });
    assert.equal(drift.ok, false);
    assert.equal(drift.code, 'CORRIDOR_INCOMPATIBLE');
    assert.deepEqual(drift.offendingOrderDocIds, ['g80']);
  });

  it('rejects pickup too far (> 2 km), weight overflow (> 20 kg Moto), vehicle mismatch, and allowBatching:false', async () => {
    const g1 = extractOrderCorridorGeometry('o1', makeOrder('LL-1', { itemWeightKg: 12 }));
    const gFar = extractOrderCorridorGeometry('o_far', makeOrder('LL-FAR', {
      pickupLocation: { name: 'Loin', address: 'Loin', commune: 'Calavi', coordinates: [6.4100, 2.3500] },
      dropoffLocation: { name: 'D', address: 'D', commune: 'Calavi', coordinates: [6.4100, 2.3100] },
    }));
    const farCheck = validateBatchCorridorCompatibility({ orders: [g1, gFar], courierVehicle: 'Moto' });
    assert.equal(farCheck.ok, false);
    assert.equal(farCheck.code, 'CORRIDOR_INCOMPATIBLE');

    const gHeavy = extractOrderCorridorGeometry('o_heavy', makeOrder('LL-HEAVY', { itemWeightKg: 12 }));
    const weightCheck = validateBatchCorridorCompatibility({ orders: [g1, gHeavy], courierVehicle: 'Moto' });
    assert.equal(weightCheck.ok, false);
    assert.equal(weightCheck.code, 'WEIGHT_EXCEEDED');

    const gCar = extractOrderCorridorGeometry('o_car', makeOrder('LL-CAR', { vehicleCategory: 'voiture' }));
    const vehCheck = validateBatchCorridorCompatibility({ orders: [gCar], courierVehicle: 'Moto' });
    assert.equal(vehCheck.ok, false);
    assert.equal(vehCheck.code, 'VEHICLE_INCOMPATIBLE');

    const db = createMockFirestore({
      users: { c1: makeCourier('c1') },
      deliveries: {
        o1: makeOrder('LL-1'),
        o_nobatch: makeOrder('LL-NB', { allowBatching: false }),
      },
    });
    await assert.rejects(
      () => acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1', 'o_nobatch'], nowMs }),
      (err: any) => err?.code === 'BATCH_NOT_ALLOWED'
    );
  });

  it('supports same-vendor batch and records BATCH_TOUR_ACCEPTED audit log', async () => {
    const db = createMockFirestore({
      users: { c1: makeCourier('c1'), vendor_1: { uid: 'vendor_1', role: 'vendeur' } },
      deliveries: {
        o1: makeOrder('LL-SV1', { merchantId: 'vendor_1' }),
        o2: makeOrder('LL-SV2', { merchantId: 'vendor_1' }),
      },
    });
    const res = await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1', 'o2'], nowMs });
    assert.equal(res.success, true);
    assert.equal(res.vendorCount, 1);
    assert.equal(res.activeParcelCount, 2);
    const logs = db.listCol('audit_logs');
    assert.ok(logs.some((l) => l.action === 'BATCH_TOUR_ACCEPTED' && l.targetId === res.tourId));
  });

  it('flags missing courier GPS transparently during open parcel discovery', () => {
    const g1 = extractOrderCorridorGeometry('o1', makeOrder('LL-GPS'));
    const compat = evaluateParcelCorridorCompatibility({
      candidate: g1,
      anchorOrders: [],
      courierCoords: null,
      courierVehicle: 'Moto',
    });
    assert.equal(compat.compatible, true);
    assert.match(compat.reason, /GPS non renseignée/i);
  });

  it('enforces corridor/batching/tour creation in respondToDeliveryOffer when courier is en_course', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1', { status: 'en_course', isAvailable: false, acceptsBatchTours: true }),
        vendor_1: { uid: 'vendor_1', role: 'vendeur' },
        vendor_2: { uid: 'vendor_2', role: 'vendeur' },
      },
      deliveries: {
        active_1: makeOrder('LL-ACT1', { status: 'en_cours', courierId: 'c1', merchantId: 'vendor_1' }),
        offer_opp: makeOrder('LL-OFF-OPP', {
          merchantId: 'vendor_2',
          targetCourierId: 'c1',
          dispatchState: 'offered',
          offerExpiresAt: nowMs + 30_000,
          dropoffLocation: { name: 'Est', address: 'Est', commune: 'Akpakpa', coordinates: [6.3600, 2.4600] },
        }),
        offer_nobatch: makeOrder('LL-OFF-NB', {
          merchantId: 'vendor_2',
          allowBatching: false,
          targetCourierId: 'c1',
          dispatchState: 'offered',
          offerExpiresAt: nowMs + 30_000,
        }),
        offer_ok: makeOrder('LL-OFF-OK', {
          merchantId: 'vendor_2',
          merchantStoreName: 'Boutique B',
          targetCourierId: 'c1',
          dispatchState: 'offered',
          offerExpiresAt: nowMs + 30_000,
          pickupLocation: { name: 'Boutique B', address: 'R2', commune: 'Haie Vive', coordinates: [6.3610, 2.3990] },
          dropoffLocation: { name: 'C2', address: 'R2', commune: 'Fidjrossè', coordinates: [6.3610, 2.3550] },
        }),
        offer_expired: makeOrder('LL-OFF-EXP', {
          targetCourierId: 'c1',
          dispatchState: 'offered',
          offerExpiresAt: nowMs - 1000,
        }),
      },
    });

    await assert.rejects(
      () => respondToDeliveryOffer(db, { orderDocId: 'offer_opp', courierUid: 'c1', action: 'accept', nowMs }),
      (err: any) => err?.code === 'CORRIDOR_INCOMPATIBLE'
    );
    await assert.rejects(
      () => respondToDeliveryOffer(db, { orderDocId: 'offer_nobatch', courierUid: 'c1', action: 'accept', nowMs }),
      (err: any) => err?.code === 'BATCH_NOT_ALLOWED'
    );
    await assert.rejects(
      () => respondToDeliveryOffer(db, { orderDocId: 'offer_expired', courierUid: 'c1', action: 'accept', nowMs }),
      (err: any) => err?.code === 'OFFER_EXPIRED'
    );

    const accepted = await respondToDeliveryOffer(db, {
      orderDocId: 'offer_ok',
      courierUid: 'c1',
      action: 'accept',
      nowMs,
    });
    assert.equal(accepted.success, true);
    assert.ok((accepted as any).tourId);
    const tourId = (accepted as any).tourId as string;
    assert.equal(db.getDocData('deliveries', 'active_1')!.tourId, tourId);
    assert.equal(db.getDocData('deliveries', 'offer_ok')!.tourId, tourId);
    const tour = db.getDocData('courier_tours', tourId)!;
    assert.equal(tour.status, 'active');
    assert.equal(tour.vendorCount, 2);
    assert.equal(tour.orderDocIds.length, 2);
  });

  it('keeps courier en_course and tour active even with 25+ historical livree deliveries (Bug #3 regression)', async () => {
    const historical: Record<string, any> = {};
    for (let i = 1; i <= 25; i += 1) {
      historical[`hist_${i}`] = makeOrder(`LL-H${i}`, {
        status: 'livree',
        courierId: 'c1',
      });
    }
    const db = createMockFirestore({
      users: { c1: makeCourier('c1'), vendor_1: { uid: 'vendor_1', role: 'vendeur' } },
      deliveries: {
        ...historical,
        o1: makeOrder('LL-A1', { merchantId: 'vendor_1', deliveryFee: 1200 }),
        o2: makeOrder('LL-A2', { merchantId: 'vendor_1', deliveryFee: 1300 }),
      },
      'deliveries/o1/private': { otp: { otpCode: '3333', merchantId: 'vendor_1' } },
      'deliveries/o2/private': { otp: { otpCode: '4444', merchantId: 'vendor_1' } },
      system_config: {
        platform_settings: {
          commissions: {
            commissionEnabled: false,
            platformCommissionPercent: 5,
            vendorCommissionEnabled: false,
            vendorCommissionPercent: 0,
            serviceFeeEnabled: false,
            serviceFeePercent: 0,
          },
        },
      },
    });

    const batch = await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1', 'o2'], nowMs });
    await db.collection('deliveries').doc('o1').update({ status: 'colis_recupere' });
    await db.collection('deliveries').doc('o2').update({ status: 'colis_recupere' });

    const p0 = createP0SecurityService(db as any, {
      getSecretSalt: () => 'unit-test-hmac-secret-salt-minimum-32-chars-ok',
      now: () => nowMs + 60_000,
    });

    const pod1 = await p0.completeDeliveryPod({
      cleanDocId: 'o1',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '3333',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo1%2Fs.png?alt=media&token=1',
      signedByName: 'C1',
    });
    assert.equal(pod1.ok, true);
    assert.equal(pod1.ok && pod1.courierReleasedOnline, false);
    assert.equal(db.getDocData('users', 'c1')!.status, 'en_course');
    assert.equal(db.getDocData('courier_tours', batch.tourId!)!.status, 'active');

    const pod2 = await p0.completeDeliveryPod({
      cleanDocId: 'o2',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '4444',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo2%2Fs.png?alt=media&token=2',
      signedByName: 'C2',
    });
    assert.equal(pod2.ok, true);
    assert.equal(pod2.ok && pod2.courierReleasedOnline, true);
    assert.equal(db.getDocData('users', 'c1')!.status, 'en_ligne');
    assert.equal(db.getDocData('courier_tours', batch.tourId!)!.status, 'completed');
  });

  it('enforces auth/KYC/role/offline rejections, wrong OTP, cross-courier POD block, and POD idempotency', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1'),
        c2: makeCourier('c2'),
        c_nokyc: makeCourier('c_nokyc', { isKycVerified: false, kycStatus: 'en_attente' }),
        c_off: makeCourier('c_off', { status: 'hors_ligne', isAvailable: false }),
        c_susp: makeCourier('c_susp', { status: 'suspendu', isAvailable: false }),
        v1: { uid: 'v1', role: 'vendeur', isKycVerified: true },
      },
      deliveries: {
        o1: makeOrder('LL-SEC1', {
          merchantId: 'v1',
          deliveryFee: 1500,
          customerPaymentMode: 'delivery_fee_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 1500,
        }),
        o2: makeOrder('LL-SEC2', {
          merchantId: 'v1',
          deliveryFee: 1500,
          customerPaymentMode: 'delivery_fee_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 1500,
        }),
      },
      'deliveries/o1/private': { otp: { otpCode: '9876', merchantId: 'v1' } },
      'deliveries/o2/private': { otp: { otpCode: '6789', merchantId: 'v1' } },
      system_config: {
        platform_settings: {
          commissions: {
            commissionEnabled: true,
            platformCommissionPercent: 5,
            vendorCommissionEnabled: false,
            vendorCommissionPercent: 0,
            serviceFeeEnabled: false,
            serviceFeePercent: 0,
          },
        },
      },
    });

    await assert.rejects(() => listCompatibleParcelsForCourier(db, { courierUid: 'v1', nowMs }), (e: any) => e?.code === 'ROLE_NOT_COURIER');
    await assert.rejects(() => listCompatibleParcelsForCourier(db, { courierUid: 'c_nokyc', nowMs }), (e: any) => e?.code === 'KYC_REQUIRED');
    await assert.rejects(() => acceptBatchTour(db, { courierUid: 'c_off', orderDocIds: ['o1'], nowMs }), (e: any) => e?.code === 'COURIER_OFFLINE');
    await assert.rejects(() => acceptBatchTour(db, { courierUid: 'c_susp', orderDocIds: ['o1'], nowMs }), (e: any) => e?.code === 'COURIER_SUSPENDED');

    await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1', 'o2'], nowMs });
    await db.collection('deliveries').doc('o1').update({ status: 'colis_recupere' });

    const p0 = createP0SecurityService(db as any, {
      getSecretSalt: () => 'unit-test-hmac-secret-salt-minimum-32-chars-ok',
      now: () => nowMs + 60_000,
    });

    // Cross-courier POD attempt rejected
    const cross = await p0.completeDeliveryPod({
      cleanDocId: 'o1',
      callerUid: 'c2',
      isAdmin: false,
      otpCode: '9876',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo1%2Fs.png?alt=media&token=1',
      signedByName: 'Intruder',
    });
    assert.equal(cross.ok, false);
    assert.equal(!cross.ok && cross.status, 403);

    // Wrong OTP rejected without crediting wallet
    const badOtp = await p0.completeDeliveryPod({
      cleanDocId: 'o1',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '0000',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo1%2Fs.png?alt=media&token=1',
      signedByName: 'C1',
    });
    assert.equal(badOtp.ok, false);
    assert.equal(db.getDocData('users', 'c1')!.courierWalletBalanceFCFA, 0);
    assert.equal(db.getDocData('users', 'c1')!.walletBalanceFCFA, 0);

    // Valid POD + idempotent retry (only 1 credit, 1 commission)
    const ok1 = await p0.completeDeliveryPod({
      cleanDocId: 'o1',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '9876',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo1%2Fs.png?alt=media&token=1',
      signedByName: 'Client 1',
    });
    assert.equal(ok1.ok, true);
    const retry = await p0.completeDeliveryPod({
      cleanDocId: 'o1',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '9876',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo1%2Fs.png?alt=media&token=1',
      signedByName: 'Client 1',
    });
    assert.equal(retry.ok, false);
    assert.equal(db.getDocData('users', 'c1')!.courierWalletBalanceFCFA, 1425);
    assert.equal(db.getDocData('users', 'c1')!.walletBalanceFCFA, 0);
    assert.equal(
      db.listCol('courier_wallet_transactions').filter((t) => t.type === 'delivery_earning').length,
      1
    );
    assert.equal(
      db.listCol('platform_ledger').filter((t) => t.type === 'platform_commission').length,
      1
    );
    assert.equal(db.listCol('wallet_transactions').length, 0);
  });

  it('does not credit wallet on failed parcel (echec) and preserves remaining parcel in tour', async () => {
    const db = createMockFirestore({
      users: { c1: makeCourier('c1'), v1: { uid: 'v1', role: 'vendeur', vendorWalletBalanceFCFA: 0 } },
      deliveries: {
        o1: makeOrder('LL-F1', {
          merchantId: 'v1',
          deliveryFee: 1500,
          customerPaymentMode: 'delivery_fee_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 1500,
        }),
        o2: makeOrder('LL-F2', {
          merchantId: 'v1',
          deliveryFee: 2000,
          customerPaymentMode: 'delivery_fee_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 2000,
        }),
      },
      'deliveries/o2/private': { otp: { otpCode: '5555', merchantId: 'v1' } },
      system_config: {
        platform_settings: {
          commissions: {
            commissionEnabled: false,
            platformCommissionPercent: 5,
            vendorCommissionEnabled: false,
            vendorCommissionPercent: 0,
            serviceFeeEnabled: false,
            serviceFeePercent: 0,
          },
        },
      },
    });
    const batch = await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['o1', 'o2'], nowMs });
    // Simulate parcel o1 marked failed/cancelled
    await db.collection('deliveries').doc('o1').update({ status: 'echec' });
    await db.collection('deliveries').doc('o2').update({ status: 'colis_recupere' });

    const p0 = createP0SecurityService(db as any, {
      getSecretSalt: () => 'unit-test-hmac-secret-salt-minimum-32-chars-ok',
      now: () => nowMs + 60_000,
    });
    const pod2 = await p0.completeDeliveryPod({
      cleanDocId: 'o2',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '5555',
      signatureDataUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2Fo2%2Fs.png?alt=media&token=2',
      signedByName: 'C2',
    });
    assert.equal(pod2.ok, true);
    assert.equal(pod2.ok && pod2.courierReleasedOnline, true);
    assert.equal(db.getDocData('users', 'c1')!.courierWalletBalanceFCFA, 2000);
    assert.equal(db.getDocData('users', 'c1')!.walletBalanceFCFA, 0);
    assert.equal(db.listCol('courier_wallet_transactions').length, 1);
    assert.equal(db.getDocData('courier_wallet_transactions', 'crwt_pod_o1'), undefined);
    assert.ok(db.getDocData('courier_wallet_transactions', 'crwt_pod_o2'));
    assert.equal(db.getDocData('courier_tours', batch.tourId!)!.status, 'completed');
  });

  it('preserves decoupled default financial parameters and UI/logout regressions', () => {
    const defaults = mergePlatformConfigBundle();
    assert.equal(defaults.commissions.commissionEnabled, false);
    assert.equal(defaults.commissions.platformCommissionPercent, 5);
    assert.equal(defaults.commissions.vendorCommissionEnabled, false);
    assert.equal(defaults.commissions.vendorCommissionPercent, 0);
    assert.equal(defaults.commissions.serviceFeeEnabled, false);
    assert.equal(defaults.commissions.serviceFeePercent, 0);

    const missionsSrc = fs.readFileSync(path.resolve('src/components/views/LivreurMissions.tsx'), 'utf8');
    assert.match(missionsSrc, /activeTab === 'en_cours' && !\(d\.status === 'assignee'/);
    assert.match(missionsSrc, /En cours \(\{isolatedDeliveries\.filter\(\(d\) => d\.status === 'assignee'/);
    assert.match(missionsSrc, /selectedBatchCompatibilityById/);

    const appCtxSrc = fs.readFileSync(path.resolve('src/context/AppContext.tsx'), 'utf8');
    assert.match(appCtxSrc, /setCompatibleParcels\(\[\]\);\s*setActiveTourMeta\(null\);/);
  });
});

describe('multi-parcel tour payment mode & accounting non-regression', () => {
  const nowMs = 1700000200000;
  const podSig = (orderDocId: string) =>
    `https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/pod%2F${orderDocId}%2Fsig.png?alt=media&token=ok`;

  it('cash-only multi-parcel tour (Option 1): zero electronic credit, cash events recorded, 5% prepaid commission & debt on shortage', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1', { commissionWalletBalanceFCFA: 100 }),
        v1: { uid: 'v1', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
        v2: { uid: 'v2', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
      },
      deliveries: {
        cash1: makeOrder('LL-C1', {
          merchantId: 'v1',
          itemValueCOD: 20000,
          deliveryFee: 2000, // 5% = 100 F -> exact debit from prepaid wallet
          customerPaymentMode: 'cash_on_delivery',
        }),
        cash2: makeOrder('LL-C2', {
          merchantId: 'v2',
          itemValueCOD: 15000,
          deliveryFee: 2500, // 5% = 125 F -> prepaid wallet empty -> creates commission debt
          customerPaymentMode: 'cash_on_delivery',
          pickupLocation: { name: 'B2', address: 'R2', commune: 'Haie Vive', coordinates: [6.361, 2.399] },
          dropoffLocation: { name: 'C2', address: 'R2', commune: 'Fidjrossè', coordinates: [6.361, 2.356] },
        }),
      },
      'deliveries/cash1/private': { otp: { otpCode: '1111', merchantId: 'v1' } },
      'deliveries/cash2/private': { otp: { otpCode: '2222', merchantId: 'v2' } },
      system_config: {
        platform_settings: {
          commissions: {
            commissionEnabled: true,
            platformCommissionPercent: 5,
            commissionCollectionMode: 'prepaid_wallet',
            vendorCommissionEnabled: true, // Must remain overridden/locked to 0%
            vendorCommissionPercent: 10,
            serviceFeeEnabled: true,
            serviceFeePercent: 5,
          },
        },
      },
    });

    const batch = await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['cash1', 'cash2'], nowMs });
    const p0 = createP0SecurityService(db as any, {
      getSecretSalt: () => 'unit-test-hmac-secret-salt-minimum-32-chars-ok',
      now: () => nowMs + 60_000,
    });

    await db.collection('deliveries').doc('cash1').update({ status: 'colis_recupere' });
    const r1 = await p0.completeDeliveryPod({
      cleanDocId: 'cash1',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '1111',
      signatureDataUrl: podSig('cash1'),
      signedByName: 'Client 1',
    });
    assert.equal(r1.ok, true);
    if (r1.ok) {
      assert.equal(r1.walletCreditAmountFCFA, 0);
      assert.equal(r1.courierReleasedOnline, false);
    }

    // Even with a 0-FCFA debt after cash1, courier must still finish accepted cash2
    await db.collection('deliveries').doc('cash2').update({ status: 'colis_recupere' });
    const r2 = await p0.completeDeliveryPod({
      cleanDocId: 'cash2',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '2222',
      signatureDataUrl: podSig('cash2'),
      signedByName: 'Client 2',
    });
    assert.equal(r2.ok, true);
    if (r2.ok) {
      assert.equal(r2.walletCreditAmountFCFA, 0);
      assert.equal(r2.courierReleasedOnline, true);
    }

    const c1 = db.getDocData('users', 'c1')!;
    assert.equal(c1.courierWalletBalanceFCFA, 0);
    assert.equal(c1.walletBalanceFCFA, 0);
    assert.equal(c1.commissionWalletBalanceFCFA, 0);
    assert.equal(c1.commissionDebtFCFA, 125);
    assert.equal(c1.commissionBlocked, true);
    assert.equal(db.getDocData('users', 'v1')!.vendorWalletBalanceFCFA, 0);
    assert.equal(db.getDocData('users', 'v2')!.vendorWalletBalanceFCFA, 0);
    assert.equal(db.listCol('courier_wallet_transactions').length, 0);
    assert.equal(db.listCol('vendor_wallet_transactions').length, 0);
    assert.equal(db.listCol('courier_cash_events').length, 2);
    assert.equal(db.listCol('commission_debts').length, 1);
    assert.equal(db.getDocData('courier_tours', batch.tourId!)!.status, 'completed');
    assert.equal(db.listCol('platform_ledger').filter((e) => e.type === 'platform_commission').length, 2);
  });

  it('electronic multi-parcel tour (Options 2 & 3): hides false COD badge, credits courier/vendor separately, 5% delivery-only commission, 0% vendor commission', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1'),
        v1: { uid: 'v1', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
        v2: { uid: 'v2', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
      },
      deliveries: {
        opt2: makeOrder('LL-O2', {
          merchantId: 'v1',
          itemValueCOD: 20000, // Paid externally in Option 2 -> hasCOD must be false!
          deliveryFee: 2500, // 5% = 125 F, net courier = 2375 F
          customerPaymentMode: 'delivery_fee_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 2500,
        }),
        opt3: makeOrder('LL-O3', {
          merchantId: 'v2',
          itemValueCOD: 20000, // Paid online in Option 3 -> hasCOD must be false!
          deliveryFee: 2500, // 5% = 125 F, net courier = 2375 F, vendor = 20000 F (0% fee)
          customerPaymentMode: 'full_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 22500,
          pickupLocation: { name: 'B2', address: 'R2', commune: 'Haie Vive', coordinates: [6.361, 2.399] },
          dropoffLocation: { name: 'C2', address: 'R2', commune: 'Fidjrossè', coordinates: [6.361, 2.356] },
        }),
      },
      'deliveries/opt2/private': { otp: { otpCode: '3131', merchantId: 'v1' } },
      'deliveries/opt3/private': { otp: { otpCode: '4242', merchantId: 'v2' } },
      system_config: {
        platform_settings: {
          commissions: {
            commissionEnabled: true,
            platformCommissionPercent: 5,
            vendorCommissionEnabled: true,
            vendorCommissionPercent: 15,
            serviceFeeEnabled: true,
            serviceFeePercent: 8,
          },
        },
      },
    });

    // Verify discovery never advertises false COD badge on online-paid parcels
    const discovery = await listCompatibleParcelsForCourier(db, { courierUid: 'c1', nowMs });
    assert.equal(discovery.parcels.length, 2);
    for (const p of discovery.parcels) {
      assert.equal(p.hasCOD, false);
    }

    await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['opt2', 'opt3'], nowMs });
    await db.collection('deliveries').doc('opt2').update({ status: 'colis_recupere' });
    await db.collection('deliveries').doc('opt3').update({ status: 'colis_recupere' });

    const p0 = createP0SecurityService(db as any, {
      getSecretSalt: () => 'unit-test-hmac-secret-salt-minimum-32-chars-ok',
      now: () => nowMs + 60_000,
    });

    const rOpt2 = await p0.completeDeliveryPod({
      cleanDocId: 'opt2',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '3131',
      signatureDataUrl: podSig('opt2'),
      signedByName: 'Client O2',
    });
    const rOpt3 = await p0.completeDeliveryPod({
      cleanDocId: 'opt3',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '4242',
      signatureDataUrl: podSig('opt3'),
      signedByName: 'Client O3',
    });

    assert.equal(rOpt2.ok && rOpt2.walletCreditAmountFCFA, 2375);
    assert.equal(rOpt2.ok && rOpt2.commissionAmountFCFA, 125);
    assert.equal(rOpt3.ok && rOpt3.walletCreditAmountFCFA, 2375);
    assert.equal(rOpt3.ok && rOpt3.commissionAmountFCFA, 125);
    assert.equal(db.getDocData('users', 'c1')!.courierWalletBalanceFCFA, 4750);
    assert.equal(db.getDocData('users', 'c1')!.vendorWalletBalanceFCFA, 0);
    assert.equal(db.getDocData('users', 'c1')!.walletBalanceFCFA, 0);
    assert.equal(db.getDocData('users', 'v1')!.vendorWalletBalanceFCFA, 0);
    assert.equal(db.getDocData('users', 'v2')!.vendorWalletBalanceFCFA, 20000);
    assert.equal(db.listCol('courier_wallet_transactions').length, 2);
    assert.equal(db.listCol('vendor_wallet_transactions').length, 1);
    assert.equal(db.listCol('courier_cash_events').length, 0);
    assert.equal(db.listCol('commission_debts').length, 0);
    assert.equal(db.listCol('platform_ledger').filter((e) => e.type === 'platform_commission').length, 2);
  });

  it('mixed 3-mode tour (cash + delivery_fee_online + full_online) with repeated POD idempotence and isolated balances', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1'),
        v_cash: { uid: 'v_cash', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
        v_opt2: { uid: 'v_opt2', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
        v_opt3: { uid: 'v_opt3', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
      },
      deliveries: {
        m_cash: makeOrder('LL-MC', {
          merchantId: 'v_cash',
          itemValueCOD: 10000,
          deliveryFee: 1500,
          // Missing customerPaymentMode intentionally -> MUST safely default to cash_on_delivery!
        }),
        m_opt2: makeOrder('LL-M2', {
          merchantId: 'v_opt2',
          itemValueCOD: 18000,
          deliveryFee: 2000,
          customerPaymentMode: 'delivery_fee_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 2000,
          pickupLocation: { name: 'B2', address: 'R2', commune: 'Haie Vive', coordinates: [6.361, 2.399] },
          dropoffLocation: { name: 'C2', address: 'R2', commune: 'Fidjrossè', coordinates: [6.361, 2.356] },
        }),
        m_opt3: makeOrder('LL-M3', {
          merchantId: 'v_opt3',
          itemValueCOD: 25000,
          deliveryFee: 2500,
          customerPaymentMode: 'full_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 27500,
          pickupLocation: { name: 'B3', address: 'R3', commune: 'Haie Vive', coordinates: [6.3605, 2.3995] },
          dropoffLocation: { name: 'C3', address: 'R3', commune: 'Fidjrossè', coordinates: [6.3605, 2.3555] },
        }),
      },
      'deliveries/m_cash/private': { otp: { otpCode: '1001', merchantId: 'v_cash' } },
      'deliveries/m_opt2/private': { otp: { otpCode: '1002', merchantId: 'v_opt2' } },
      'deliveries/m_opt3/private': { otp: { otpCode: '1003', merchantId: 'v_opt3' } },
      system_config: {
        platform_settings: {
          commissions: {
            commissionEnabled: true,
            platformCommissionPercent: 5,
            vendorCommissionEnabled: false,
            vendorCommissionPercent: 0,
            serviceFeeEnabled: false,
            serviceFeePercent: 0,
          },
        },
      },
    });

    const batch = await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['m_cash', 'm_opt2', 'm_opt3'], nowMs });
    await db.collection('deliveries').doc('m_cash').update({ status: 'colis_recupere' });
    await db.collection('deliveries').doc('m_opt2').update({ status: 'colis_recupere' });
    await db.collection('deliveries').doc('m_opt3').update({ status: 'colis_recupere' });

    const p0 = createP0SecurityService(db as any, {
      getSecretSalt: () => 'unit-test-hmac-secret-salt-minimum-32-chars-ok',
      now: () => nowMs + 60_000,
    });

    const r1 = await p0.completeDeliveryPod({
      cleanDocId: 'm_cash',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '1001',
      signatureDataUrl: podSig('m_cash'),
      signedByName: 'C1',
    });
    const r2 = await p0.completeDeliveryPod({
      cleanDocId: 'm_opt2',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '1002',
      signatureDataUrl: podSig('m_opt2'),
      signedByName: 'C2',
    });
    const r3 = await p0.completeDeliveryPod({
      cleanDocId: 'm_opt3',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '1003',
      signatureDataUrl: podSig('m_opt3'),
      signedByName: 'C3',
    });
    // Repeat POD validations -> must NOT double-credit or double-record commission
    const r2Dup = await p0.completeDeliveryPod({
      cleanDocId: 'm_opt2',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '1002',
      signatureDataUrl: podSig('m_opt2'),
      signedByName: 'C2',
    });
    const r3Dup = await p0.completeDeliveryPod({
      cleanDocId: 'm_opt3',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '1003',
      signatureDataUrl: podSig('m_opt3'),
      signedByName: 'C3',
    });

    assert.equal(r1.ok && r1.walletCreditAmountFCFA, 0);
    assert.equal(r1.ok && r1.courierReleasedOnline, false);
    assert.equal(r2.ok && r2.walletCreditAmountFCFA, 1900); // 2000 - 100
    assert.equal(r2.ok && r2.courierReleasedOnline, false);
    assert.equal(r3.ok && r3.walletCreditAmountFCFA, 2375); // 2500 - 125
    assert.equal(r3.ok && r3.courierReleasedOnline, true);
    assert.equal(r2Dup.ok, false);
    assert.equal(r3Dup.ok, false);

    assert.equal(db.getDocData('users', 'c1')!.courierWalletBalanceFCFA, 4275);
    assert.equal(db.getDocData('users', 'c1')!.walletBalanceFCFA, 0);
    assert.equal(db.getDocData('users', 'v_cash')!.vendorWalletBalanceFCFA, 0);
    assert.equal(db.getDocData('users', 'v_opt2')!.vendorWalletBalanceFCFA, 0);
    assert.equal(db.getDocData('users', 'v_opt3')!.vendorWalletBalanceFCFA, 25000);
    assert.equal(db.listCol('courier_cash_events').length, 1);
    assert.equal(db.listCol('courier_wallet_transactions').length, 2);
    assert.equal(db.listCol('vendor_wallet_transactions').length, 1);
    assert.equal(db.listCol('platform_ledger').filter((e) => e.type === 'platform_commission').length, 3);
    assert.equal(db.getDocData('courier_tours', batch.tourId!)!.status, 'completed');
  });

  it('one cash parcel + one online parcel: isolates cash event and electronic credit cleanly', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1'),
        v1: { uid: 'v1', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
      },
      deliveries: {
        p_cash: makeOrder('LL-PC', {
          merchantId: 'v1',
          itemValueCOD: 12000,
          deliveryFee: 1500,
          customerPaymentMode: 'cash_on_delivery',
        }),
        p_online: makeOrder('LL-PO', {
          merchantId: 'v1',
          itemValueCOD: 20000,
          deliveryFee: 2500,
          customerPaymentMode: 'full_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 22500,
        }),
      },
      'deliveries/p_cash/private': { otp: { otpCode: '5001', merchantId: 'v1' } },
      'deliveries/p_online/private': { otp: { otpCode: '5002', merchantId: 'v1' } },
      system_config: {
        platform_settings: {
          commissions: {
            commissionEnabled: false,
            platformCommissionPercent: 5,
            vendorCommissionEnabled: false,
            vendorCommissionPercent: 0,
            serviceFeeEnabled: false,
            serviceFeePercent: 0,
          },
        },
      },
    });

    await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['p_cash', 'p_online'], nowMs });
    await db.collection('deliveries').doc('p_cash').update({ status: 'colis_recupere' });
    await db.collection('deliveries').doc('p_online').update({ status: 'colis_recupere' });

    const p0 = createP0SecurityService(db as any, {
      getSecretSalt: () => 'unit-test-hmac-secret-salt-minimum-32-chars-ok',
      now: () => nowMs + 60_000,
    });

    const rCash = await p0.completeDeliveryPod({
      cleanDocId: 'p_cash',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '5001',
      signatureDataUrl: podSig('p_cash'),
      signedByName: 'Cash Client',
    });
    assert.equal(rCash.ok && rCash.walletCreditAmountFCFA, 0);
    assert.equal(rCash.ok && rCash.courierReleasedOnline, false);
    assert.equal(db.getDocData('users', 'c1')!.courierWalletBalanceFCFA, 0);
    assert.equal(db.getDocData('users', 'v1')!.vendorWalletBalanceFCFA, 0);

    const rOnline = await p0.completeDeliveryPod({
      cleanDocId: 'p_online',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '5002',
      signatureDataUrl: podSig('p_online'),
      signedByName: 'Online Client',
    });
    assert.equal(rOnline.ok && rOnline.walletCreditAmountFCFA, 2500);
    assert.equal(rOnline.ok && rOnline.courierReleasedOnline, true);
    assert.equal(db.getDocData('users', 'c1')!.courierWalletBalanceFCFA, 2500);
    assert.equal(db.getDocData('users', 'v1')!.vendorWalletBalanceFCFA, 20000);
    assert.equal(db.listCol('courier_cash_events').length, 1);
    assert.equal(db.listCol('courier_wallet_transactions').length, 1);
    assert.equal(db.listCol('vendor_wallet_transactions').length, 1);
    assert.equal(db.listCol('platform_ledger').filter((e) => e.type === 'platform_commission').length, 0);
  });

  it('failure (echec) of one parcel in a mixed tour leaves zero credit for failed parcel and settles remaining parcel accurately', async () => {
    const db = createMockFirestore({
      users: {
        c1: makeCourier('c1'),
        v1: { uid: 'v1', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
        v2: { uid: 'v2', role: 'vendeur', vendorWalletBalanceFCFA: 0 },
      },
      deliveries: {
        fail_opt3: makeOrder('LL-FO3', {
          merchantId: 'v1',
          itemValueCOD: 30000,
          deliveryFee: 2500,
          customerPaymentMode: 'full_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 32500,
        }),
        ok_opt3: makeOrder('LL-OK3', {
          merchantId: 'v2',
          itemValueCOD: 20000,
          deliveryFee: 2000,
          customerPaymentMode: 'full_online',
          paymentStatus: 'paid',
          paidAmountFCFA: 22000,
        }),
      },
      'deliveries/ok_opt3/private': { otp: { otpCode: '8080', merchantId: 'v2' } },
      system_config: {
        platform_settings: {
          commissions: {
            commissionEnabled: true,
            platformCommissionPercent: 5,
            vendorCommissionEnabled: false,
            vendorCommissionPercent: 0,
            serviceFeeEnabled: false,
            serviceFeePercent: 0,
          },
        },
      },
    });

    const batch = await acceptBatchTour(db, { courierUid: 'c1', orderDocIds: ['fail_opt3', 'ok_opt3'], nowMs });
    await db.collection('deliveries').doc('fail_opt3').update({ status: 'echec' });
    await db.collection('deliveries').doc('ok_opt3').update({ status: 'colis_recupere' });

    const p0 = createP0SecurityService(db as any, {
      getSecretSalt: () => 'unit-test-hmac-secret-salt-minimum-32-chars-ok',
      now: () => nowMs + 60_000,
    });
    const res = await p0.completeDeliveryPod({
      cleanDocId: 'ok_opt3',
      callerUid: 'c1',
      isAdmin: false,
      otpCode: '8080',
      signatureDataUrl: podSig('ok_opt3'),
      signedByName: 'Client OK',
    });
    assert.equal(res.ok && res.walletCreditAmountFCFA, 1900);
    assert.equal(res.ok && res.commissionAmountFCFA, 100);
    assert.equal(db.getDocData('users', 'c1')!.courierWalletBalanceFCFA, 1900);
    assert.equal(db.getDocData('users', 'v1')!.vendorWalletBalanceFCFA, 0);
    assert.equal(db.getDocData('users', 'v2')!.vendorWalletBalanceFCFA, 20000);
    assert.equal(db.getDocData('courier_wallet_transactions', 'crwt_pod_fail_opt3'), undefined);
    assert.equal(db.getDocData('vendor_wallet_transactions', 'vwt_pod_fail_opt3'), undefined);
    assert.equal(db.getDocData('platform_ledger', 'pl_comm_fail_opt3'), undefined);
    assert.equal(db.getDocData('courier_tours', batch.tourId!)!.status, 'completed');
  });

  it('keeps vehicle capacity, weight, pickup distance, and bearing thresholds unchanged', () => {
    assert.equal(getDefaultMaxActiveParcelsForVehicle('Moto 125cc'), 4);
    assert.equal(getDefaultMaxActiveParcelsForVehicle('Tricycle'), 6);
    assert.equal(getDefaultMaxActiveParcelsForVehicle('Voiture'), 6);
    assert.equal(getDefaultMaxActiveParcelsForVehicle('Camionnette'), 6);

    const a = extractOrderCorridorGeometry('a', makeOrder('LL-A', { itemWeightKg: 15 }));
    const bHeavy = extractOrderCorridorGeometry('b', makeOrder('LL-B', { itemWeightKg: 6 }));
    assert.equal(validateBatchCorridorCompatibility({ orders: [a, bHeavy], courierVehicle: 'Moto' }).code, 'WEIGHT_EXCEEDED');

    const bFar = extractOrderCorridorGeometry('bf', makeOrder('LL-BF', {
      pickupLocation: { name: 'Loin', address: 'Loin', commune: 'Calavi', coordinates: [6.4100, 2.3500] },
      dropoffLocation: { name: 'D', address: 'D', commune: 'Calavi', coordinates: [6.4100, 2.3100] },
    }));
    assert.equal(validateBatchCorridorCompatibility({ orders: [a, bFar], courierVehicle: 'Moto' }).code, 'CORRIDOR_INCOMPATIBLE');

    const bOpp = extractOrderCorridorGeometry('bo', makeOrder('LL-BO', {
      dropoffLocation: { name: 'Est', address: 'Est', commune: 'Akpakpa', coordinates: [6.3600, 2.4600] },
    }));
    assert.equal(validateBatchCorridorCompatibility({ orders: [a, bOpp], courierVehicle: 'Moto' }).code, 'CORRIDOR_INCOMPATIBLE');
  });
});
