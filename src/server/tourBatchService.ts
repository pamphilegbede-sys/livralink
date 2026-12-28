import crypto from 'crypto';
import { getAssignedCourierIdFromOrder } from './p0Security';
import { loadPlatformConfigBundle } from './platformConfigService';
import { computeAssignedCourierSnapshotsFromBundle } from './pricingEngine';
import {
  buildAcceptedVendorNotification,
  buildCourierSnapshotFromUser,
  makeDispatchError,
  normalizeLocationUpdatedAtForApi,
  resolveAndVerifyCourierRoleInTx,
} from './dispatchService';
import {
  calculateCourierRemuneration,
  COMMISSION_DEBT_BLOCK_MESSAGE,
  isCourierBlockedByCommissionDebt,
} from '../utils/pricingCalculator';
import {
  computeHaversineDistanceKm,
  DEFAULT_GPS_MAX_AGE_MS,
  evaluateCourierGpsFreshness,
  isNonTerminalOrderStatus,
  isValidGpsCoordinate,
} from '../utils/dispatchEngine';
import {
  CorridorConfig,
  CorridorOrderGeometry,
  estimateTourBatchSummary,
  evaluateParcelCorridorCompatibility,
  extractOrderCorridorGeometry,
  getDefaultMaxWeightKgForVehicle,
  resolveCourierMaxActiveParcels,
  sanitizeOrderForCompatibleDiscovery,
  validateBatchCorridorCompatibility,
} from '../utils/corridorBatchEngine';
import type { CompatibleParcelCandidate, CourierTour } from '../types';

export interface BatchTourError extends Error {
  statusCode: number;
  code: string;
  offendingOrderDocIds?: string[];
}

function makeBatchError(
  statusCode: number,
  code: string,
  message: string,
  offendingOrderDocIds?: string[]
): BatchTourError {
  const err = makeDispatchError(statusCode, code, message) as BatchTourError;
  if (offendingOrderDocIds && offendingOrderDocIds.length > 0) {
    err.offendingOrderDocIds = offendingOrderDocIds;
  }
  return err;
}

function isOrderHeldByOtherExclusiveOffer(delivery: Record<string, any>, courierUid: string, nowMs: number): boolean {
  const targetId = typeof delivery.targetCourierId === 'string' ? delivery.targetCourierId.trim() : '';
  if (!targetId || targetId === courierUid) return false;
  if (typeof delivery.offerExpiresAt === 'number' && delivery.offerExpiresAt > nowMs) {
    return true;
  }
  // If targeted to another courier with dispatchState === 'offered' and no expiry timestamp, be conservative
  if (delivery.dispatchState === 'offered' && typeof delivery.offerExpiresAt !== 'number') {
    return true;
  }
  return false;
}

const ACTIVE_DELIVERY_STATUSES = ['assignee', 'acceptee', 'colis_recupere', 'en_cours'] as const;

async function queryDocsSafe(queryOrCol: any, tx?: any): Promise<any[]> {
  try {
    if (tx && typeof tx.get === 'function') {
      const snap = await tx.get(queryOrCol);
      return Array.isArray(snap?.docs) ? snap.docs : [];
    }
  } catch {
    // Fallback for test mocks whose tx.get accepts DocumentReferences only
  }
  const snap = await queryOrCol.get();
  return Array.isArray(snap?.docs) ? snap.docs : [];
}

async function queryActiveCourierDeliveries(delivCol: any, courierUid: string, tx?: any): Promise<any[]> {
  if (typeof delivCol.where !== 'function') {
    return queryDocsSafe(delivCol, tx);
  }
  const probe = delivCol.where('courierId', '==', courierUid);
  if (typeof probe.where === 'function') {
    const batches = await Promise.all(
      ACTIVE_DELIVERY_STATUSES.map((st) => queryDocsSafe(delivCol.where('courierId', '==', courierUid).where('status', '==', st), tx))
    );
    const seen = new Set<string>();
    const merged: any[] = [];
    for (const batch of batches) {
      for (const docSnap of batch) {
        if (!seen.has(docSnap.id)) {
          seen.add(docSnap.id);
          merged.push(docSnap);
        }
      }
    }
    return merged;
  }
  return queryDocsSafe(probe, tx);
}

function sanitizeDocId(raw: unknown): string {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
}

export async function listCompatibleParcelsForCourier(
  activeDb: any,
  params: {
    courierUid: string;
    nowMs?: number;
    corridorConfig?: CorridorConfig;
  }
): Promise<{
  success: true;
  parcels: CompatibleParcelCandidate[];
  activeTour: {
    tourId: string | null;
    activeParcelCount: number;
    maxActiveParcels: number;
    remainingCapacity: number;
    activeWeightKg: number;
    maxWeightKg: number;
    acceptsBatchTours: boolean;
    vendorCount: number;
    stopSequence: CourierTour['stopSequence'];
    totalEstimatedDistanceKm: number;
  };
}> {
  const { courierUid, nowMs = Date.now(), corridorConfig } = params;
  const [{ bundle }, courierSnap] = await Promise.all([
    loadPlatformConfigBundle(activeDb),
    activeDb.collection('users').doc(courierUid).get(),
  ]);

  if (!courierSnap?.exists) {
    throw makeBatchError(403, 'COURIER_PROFILE_MISSING', 'Profil livreur introuvable.');
  }
  const courierData = courierSnap.data() || {};
  const roleCheck = await resolveAndVerifyCourierRoleInTx(activeDb, null, courierUid, courierData);
  if (!roleCheck.allowed) {
    throw makeBatchError(403, 'ROLE_NOT_COURIER', 'Accès réservé aux comptes livreur.');
  }
  if (!roleCheck.kycDocApproved) {
    throw makeBatchError(403, 'KYC_REQUIRED', 'Votre dossier KYC doit être validé pour consulter les colis compatibles.');
  }
  if (courierData.status === 'suspendu') {
    throw makeBatchError(403, 'COURIER_SUSPENDED', 'Votre compte livreur est suspendu.');
  }

  const vehicleType = String(courierData.vehicleType || courierData.vehicle || 'Moto 125cc');
  const maxActiveParcels = resolveCourierMaxActiveParcels(courierData.maxActiveParcels, vehicleType);
  const maxWeightKg = getDefaultMaxWeightKgForVehicle(vehicleType);
  const acceptsBatchTours = courierData.acceptsBatchTours === true;

  const courierCoords =
    isValidGpsCoordinate(courierData.locationLat, courierData.locationLng)
      ? { lat: Number(courierData.locationLat), lng: Number(courierData.locationLng) }
      : null;

  const delivCol = activeDb.collection('deliveries');
  let pendingQuery: any = delivCol;
  if (typeof delivCol.where === 'function') {
    let filtered = delivCol.where('status', '==', 'en_attente');
    if (typeof filtered?.orderBy === 'function') {
      filtered = filtered.orderBy('createdAt', 'desc');
    }
    pendingQuery = typeof filtered?.limit === 'function' ? filtered.limit(120) : filtered;
  }

  const [assignedDocs, pendingDocs] = await Promise.all([
    queryActiveCourierDeliveries(delivCol, courierUid),
    queryDocsSafe(pendingQuery),
  ]);

  const activeGeometries: CorridorOrderGeometry[] = [];
  let activeTourId: string | null = null;
  for (const docSnap of assignedDocs) {
    const d = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
    if (getAssignedCourierIdFromOrder(d) !== courierUid) continue;
    if (!isNonTerminalOrderStatus(d.status)) continue;
    if (!activeTourId && typeof d.tourId === 'string' && d.tourId.trim()) {
      activeTourId = d.tourId.trim();
    }
    activeGeometries.push(extractOrderCorridorGeometry(docSnap.id, d));
  }

  const activeSummary = estimateTourBatchSummary(activeGeometries, courierCoords);
  const candidates: CompatibleParcelCandidate[] = [];

  for (const docSnap of pendingDocs) {
    const d = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
    if (d.status !== 'en_attente') continue;
    if (getAssignedCourierIdFromOrder(d)) continue;
    if (d.allowBatching === false) continue;
    if (isOrderHeldByOtherExclusiveOffer(d, courierUid, nowMs)) continue;

    const fee = Math.round(Number(d.deliveryFee || 0));
    const routeDistKm = Number(d.distanceKm ?? d.pricingSnapshot?.distanceKm ?? 1) || 1;
    const estimatedNet = calculateCourierRemuneration({
      deliveryFeeFCFA: fee,
      distanceKm: routeDistKm,
      courierId: courierUid,
      individualConfig:
        courierData.remunerationConfig && typeof courierData.remunerationConfig === 'object'
          ? courierData.remunerationConfig
          : null,
      generalConfig: bundle.courierRemuneration,
      commissionsConfig: bundle.commissions,
      pricingConfig: bundle.pricing,
    }).netCourierEarningFCFA;

    const geometry = extractOrderCorridorGeometry(docSnap.id, d, estimatedNet);
    const pickupDistanceFromCourierKm = courierCoords
      ? computeHaversineDistanceKm(courierCoords, geometry.pickup)
      : null;

    const compat = evaluateParcelCorridorCompatibility({
      candidate: geometry,
      anchorOrders: activeGeometries,
      courierCoords,
      courierVehicle: vehicleType,
      maxActiveParcels,
      maxWeightKg,
      config: corridorConfig,
    });

    candidates.push(
      sanitizeOrderForCompatibleDiscovery({
        geometry,
        rawOrder: d,
        pickupDistanceFromCourierKm,
        isTargetedToCaller: d.targetCourierId === courierUid,
        compatibility: compat,
      })
    );
  }

  candidates.sort((a, b) => {
    if (a.isTargetedToCaller !== b.isTargetedToCaller) return a.isTargetedToCaller ? -1 : 1;
    if (a.compatibleWithActiveTour !== b.compatibleWithActiveTour) {
      return a.compatibleWithActiveTour ? -1 : 1;
    }
    if (b.compatibilityScore !== a.compatibilityScore) return b.compatibilityScore - a.compatibilityScore;
    const distA = a.pickupDistanceFromCourierKm ?? Infinity;
    const distB = b.pickupDistanceFromCourierKm ?? Infinity;
    return distA - distB;
  });

  return {
    success: true,
    parcels: candidates,
    activeTour: {
      tourId: activeTourId,
      activeParcelCount: activeGeometries.length,
      maxActiveParcels,
      remainingCapacity: Math.max(0, maxActiveParcels - activeGeometries.length),
      activeWeightKg: activeSummary.totalWeightKg,
      maxWeightKg,
      acceptsBatchTours,
      vendorCount: activeSummary.vendorCount,
      stopSequence: activeSummary.stops,
      totalEstimatedDistanceKm: activeSummary.totalDistanceKm,
    },
  };
}

export async function acceptBatchTour(
  activeDb: any,
  params: {
    courierUid: string;
    orderDocIds: string[];
    nowMs?: number;
    corridorConfig?: CorridorConfig;
  }
) {
  const { courierUid, nowMs = Date.now(), corridorConfig } = params;
  const uniqueIds = Array.from(
    new Set(
      (Array.isArray(params.orderDocIds) ? params.orderDocIds : [])
        .map((id) => sanitizeDocId(id))
        .filter(Boolean)
    )
  );

  if (uniqueIds.length === 0) {
    throw makeBatchError(400, 'EMPTY_BATCH', 'Sélectionnez au moins un colis à accepter.');
  }
  if (uniqueIds.length > 10) {
    throw makeBatchError(400, 'BATCH_TOO_LARGE', 'Maximum 10 colis par acceptation groupée.');
  }

  const { bundle } = await loadPlatformConfigBundle(activeDb);
  const courierRef = activeDb.collection('users').doc(courierUid);
  const delivCol = activeDb.collection('deliveries');
  const missionsCol = activeDb.collection('priority_missions');
  const toursCol = activeDb.collection('courier_tours');

  return activeDb.runTransaction(async (tx: any) => {
    // 1. ALL READS FIRST (Firestore transaction requirement)
    const courierSnap = await tx.get(courierRef);
    if (!courierSnap?.exists) {
      throw makeBatchError(403, 'COURIER_PROFILE_MISSING', 'Profil livreur introuvable.');
    }
    const courierData = courierSnap.data() || {};
    const roleCheck = await resolveAndVerifyCourierRoleInTx(activeDb, tx, courierUid, courierData);
    if (!roleCheck.allowed) {
      throw makeBatchError(403, 'ROLE_NOT_COURIER', 'Seul un compte livreur peut accepter une tournée.');
    }
    if (!roleCheck.kycDocApproved) {
      throw makeBatchError(403, 'KYC_REQUIRED', 'Votre dossier KYC doit être validé avant d\'accepter des colis.');
    }
    if (courierData.status === 'suspendu') {
      throw makeBatchError(403, 'COURIER_SUSPENDED', 'Votre compte livreur est actuellement suspendu.');
    }
    if (isCourierBlockedByCommissionDebt(courierData)) {
      throw makeBatchError(403, 'COMMISSION_DEBT_BLOCKED', COMMISSION_DEBT_BLOCK_MESSAGE);
    }
    if (courierData.regularizationBlocked === true || Number(courierData.regularizationDebtFCFA || 0) > 0) {
      throw makeBatchError(
        403,
        'REGULARIZATION_DEBT_BLOCKED',
        `Nouvelle tournée bloquée : une dette de régularisation de ${Math.round(Number(courierData.regularizationDebtFCFA || 0)).toLocaleString('fr-FR')} FCFA doit être apurée.`
      );
    }
    if (courierData.status === 'hors_ligne') {
      throw makeBatchError(409, 'COURIER_OFFLINE', 'Passez en ligne avant d\'accepter une tournée.');
    }

    const vehicleType = String(courierData.vehicleType || courierData.vehicle || 'Moto 125cc');
    const maxActiveParcels = resolveCourierMaxActiveParcels(courierData.maxActiveParcels, vehicleType);
    const maxWeightKg = getDefaultMaxWeightKgForVehicle(vehicleType);
    const acceptsBatchTours = courierData.acceptsBatchTours === true;

    const activeDocs = await queryActiveCourierDeliveries(delivCol, courierUid, tx);
    const existingActiveGeometries: CorridorOrderGeometry[] = [];
    const existingActiveIds = new Set<string>();
    let existingTourId: string | null = null;
    for (const docSnap of activeDocs) {
      const d = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
      if (getAssignedCourierIdFromOrder(d) !== courierUid) continue;
      if (!isNonTerminalOrderStatus(d.status)) continue;
      existingActiveIds.add(docSnap.id);
      if (!existingTourId && typeof d.tourId === 'string' && d.tourId.trim()) {
        existingTourId = d.tourId.trim();
      }
      existingActiveGeometries.push(extractOrderCorridorGeometry(docSnap.id, d));
    }

    if ((existingActiveGeometries.length > 0 || uniqueIds.length > 1) && !acceptsBatchTours) {
      throw makeBatchError(
        403,
        'BATCH_TOURS_DISABLED',
        'Activez l\'option « Tournées multi-colis » dans vos paramètres livreur pour regrouper plusieurs colis.'
      );
    }

    const duplicateIds = uniqueIds.filter((id) => existingActiveIds.has(id));
    if (duplicateIds.length > 0) {
      throw makeBatchError(409, 'ALREADY_ASSIGNED', 'Un ou plusieurs colis font déjà partie de votre tournée.', duplicateIds);
    }

    if (existingActiveGeometries.length + uniqueIds.length > maxActiveParcels) {
      throw makeBatchError(
        409,
        'CAPACITY_EXCEEDED',
        `Capacité maximale dépassée (${existingActiveGeometries.length + uniqueIds.length}/${maxActiveParcels} colis pour votre véhicule).`,
        uniqueIds
      );
    }

    const deliveryRefs = uniqueIds.map((id) => delivCol.doc(id));
    const missionRefs = uniqueIds.map((id) => missionsCol.doc(id));
    const existingTourRef = existingTourId ? toursCol.doc(existingTourId) : null;

    const [deliverySnaps, missionSnaps, existingTourSnap] = await Promise.all([
      Promise.all(deliveryRefs.map((ref) => tx.get(ref))),
      Promise.all(missionRefs.map((ref) => tx.get(ref))),
      existingTourRef ? tx.get(existingTourRef) : Promise.resolve(null),
    ]);

    const merchantIds = new Set<string>();
    const missingIds: string[] = [];
    const unavailableIds: string[] = [];
    const reservedByOtherIds: string[] = [];
    const notBatchableIds: string[] = [];

    for (let i = 0; i < uniqueIds.length; i += 1) {
      const snap = deliverySnaps[i];
      const docId = uniqueIds[i];
      if (!snap?.exists) {
        missingIds.push(docId);
        continue;
      }
      const d = snap.data() || {};
      if (d.status !== 'en_attente' || getAssignedCourierIdFromOrder(d)) {
        unavailableIds.push(docId);
        continue;
      }
      if (d.allowBatching === false && (existingActiveGeometries.length > 0 || uniqueIds.length > 1)) {
        notBatchableIds.push(docId);
        continue;
      }
      if (isOrderHeldByOtherExclusiveOffer(d, courierUid, nowMs)) {
        reservedByOtherIds.push(docId);
        continue;
      }
      if (typeof d.merchantId === 'string' && d.merchantId.trim()) {
        merchantIds.add(d.merchantId.trim());
      }
    }

    if (missingIds.length > 0) {
      throw makeBatchError(404, 'ORDER_NOT_FOUND', 'Un ou plusieurs colis sélectionnés sont introuvables.', missingIds);
    }
    if (unavailableIds.length > 0) {
      throw makeBatchError(
        409,
        'ALREADY_ASSIGNED',
        'Un ou plusieurs colis ont déjà été acceptés par un autre livreur. Aucun colis n\'a été attribué.',
        unavailableIds
      );
    }
    if (reservedByOtherIds.length > 0) {
      throw makeBatchError(
        409,
        'OFFER_RESERVED',
        'Un ou plusieurs colis sont actuellement réservés en priorité à un autre livreur.',
        reservedByOtherIds
      );
    }
    if (notBatchableIds.length > 0) {
      throw makeBatchError(
        409,
        'BATCH_NOT_ALLOWED',
        'Un ou plusieurs colis ne peuvent pas être regroupés en tournée.',
        notBatchableIds
      );
    }

    const merchantIdList = Array.from(merchantIds);
    const merchantSnaps = await Promise.all(
      merchantIdList.map((mId) => tx.get(activeDb.collection('users').doc(mId)))
    );
    const merchantMap = new Map<string, Record<string, any> | null>();
    merchantIdList.forEach((mId, idx) => {
      merchantMap.set(mId, merchantSnaps[idx]?.exists ? merchantSnaps[idx].data() || null : null);
    });

    // 2. SERVER-SIDE CORRIDOR & CAPACITY VALIDATION + PER-ORDER SNAPSHOTS
    const courierCoords =
      isValidGpsCoordinate(courierData.locationLat, courierData.locationLng)
        ? { lat: Number(courierData.locationLat), lng: Number(courierData.locationLng) }
        : null;

    const preparedOrders: Array<{
      docId: string;
      deliveryRef: any;
      missionRef: any;
      missionExists: boolean;
      raw: Record<string, any>;
      orderDisplayId: string;
      geometry: CorridorOrderGeometry;
      snapshots: ReturnType<typeof computeAssignedCourierSnapshotsFromBundle>;
      courierSnapshot: ReturnType<typeof buildCourierSnapshotFromUser>;
    }> = [];

    for (let i = 0; i < uniqueIds.length; i += 1) {
      const docId = uniqueIds[i];
      const raw = deliverySnaps[i].data() || {};
      const merchantData = typeof raw.merchantId === 'string' ? merchantMap.get(raw.merchantId) || null : null;
      const snapshots = computeAssignedCourierSnapshotsFromBundle({
        bundle,
        deliveryData: raw,
        courierUid,
        courierData,
        vendorData: merchantData,
      });
      const geometry = extractOrderCorridorGeometry(docId, raw, snapshots.netCourierEarningFCFA);
      const distKm = courierCoords
        ? computeHaversineDistanceKm(courierCoords, geometry.pickup)
        : raw.targetCourierDistanceKm ?? 1.0;
      const courierSnapshot = buildCourierSnapshotFromUser(
        courierUid,
        courierData,
        Math.round(Number(raw.deliveryFee || 0)),
        distKm,
        {
          commissionFCFA: snapshots.courierCommissionFCFA,
          netEarningFCFA: snapshots.netCourierEarningFCFA,
        }
      );

      preparedOrders.push({
        docId,
        deliveryRef: deliveryRefs[i],
        missionRef: missionRefs[i],
        missionExists: Boolean(missionSnaps[i]?.exists),
        raw,
        orderDisplayId: String(raw.id || docId),
        geometry,
        snapshots,
        courierSnapshot,
      });
    }

    const combinedGeometries = [
      ...existingActiveGeometries,
      ...preparedOrders.map((p) => p.geometry),
    ];

    const compatCheck = validateBatchCorridorCompatibility({
      orders: combinedGeometries,
      courierCoords,
      courierVehicle: vehicleType,
      maxActiveParcels,
      maxWeightKg,
      config: corridorConfig,
    });

    if (!compatCheck.ok) {
      const statusCode =
        compatCheck.code === 'CAPACITY_EXCEEDED' || compatCheck.code === 'WEIGHT_EXCEEDED' ? 409 : 400;
      throw makeBatchError(
        statusCode,
        compatCheck.code || 'CORRIDOR_INCOMPATIBLE',
        compatCheck.reason || 'Les colis sélectionnés ne sont pas compatibles sur le même tronçon.',
        compatCheck.offendingOrderDocIds
      );
    }

    // 3. ATOMIC WRITES (all validation passed)
    const nowIso = new Date(nowMs).toISOString();
    const summary = estimateTourBatchSummary(combinedGeometries, courierCoords);
    const shouldUseTourDoc = combinedGeometries.length > 1 || Boolean(existingTourId);
    const tourId = shouldUseTourDoc
      ? existingTourId || `tour_${courierUid.slice(0, 8)}_${nowMs}_${crypto.randomBytes(3).toString('hex')}`
      : null;

    const courierGpsEval = evaluateCourierGpsFreshness(
      {
        id: courierUid,
        locationLat: courierData.locationLat,
        locationLng: courierData.locationLng,
        locationUpdatedAt: normalizeLocationUpdatedAtForApi(courierData.locationUpdatedAt),
        locationSource: courierData.locationSource,
      },
      nowMs,
      DEFAULT_GPS_MAX_AGE_MS
    );

    const pickupIndexByDocId = new Map<string, number>();
    summary.stops.forEach((s) => {
      if (s.kind === 'pickup' && !pickupIndexByDocId.has(s.orderDocId)) {
        pickupIndexByDocId.set(s.orderDocId, s.sequence);
      }
    });

    for (const item of preparedOrders) {
      const tourOrderIndex = pickupIndexByDocId.get(item.docId) ?? null;
      tx.update(item.deliveryRef, {
        courierId: courierUid,
        courierName: item.courierSnapshot.name,
        courier: item.courierSnapshot,
        remunerationSnapshot: item.snapshots.remunerationSnapshot,
        commissionSnapshot: item.snapshots.commissionSnapshot,
        status: 'assignee',
        dispatchState: 'assigned',
        targetCourierId: null,
        targetCourierName: null,
        tourId,
        tourOrderIndex,
        assignedAt: nowIso,
        updatedAt: nowIso,
        ...(courierGpsEval.valid && courierGpsEval.coords
          ? {
              courierLat: courierGpsEval.coords.lat,
              courierLng: courierGpsEval.coords.lng,
              courierLocationUpdatedAt: courierGpsEval.updatedAtMs
                ? new Date(courierGpsEval.updatedAtMs).toISOString()
                : nowIso,
            }
          : {}),
        statusNote:
          tourId && combinedGeometries.length > 1
            ? `Acceptée en tournée (${combinedGeometries.length} colis) par ${item.courierSnapshot.name}`
            : `Acceptée par ${item.courierSnapshot.name}`,
      });

      if (item.missionExists) {
        tx.update(item.missionRef, {
          courierId: courierUid,
          courierName: item.courierSnapshot.name,
          status: 'assignee',
          dispatchState: 'assigned',
          targetCourierId: null,
          targetCourierName: null,
          tourId,
          tourOrderIndex,
          assignedAt: nowIso,
          updatedAt: nowIso,
        });
      }

      if (typeof item.raw.merchantId === 'string' && item.raw.merchantId.trim()) {
        const notif = buildAcceptedVendorNotification({
          courierUid,
          courierName: item.courierSnapshot.name,
          merchantId: item.raw.merchantId.trim(),
          orderDisplayId: item.orderDisplayId,
          orderDocId: item.docId,
          nowMs,
        });
        tx.set(activeDb.collection('notifications').doc(notif.id), notif.data);
      }
    }

    if (tourId) {
      const existingTourData = existingTourSnap?.exists ? existingTourSnap.data() || {} : null;
      const mergedDocIds = Array.from(
        new Set([...(Array.isArray(existingTourData?.orderDocIds) ? existingTourData.orderDocIds : existingActiveGeometries.map((g) => g.orderDocId)), ...uniqueIds])
      );
      const mergedOrderIds = Array.from(
        new Set([...(Array.isArray(existingTourData?.orderIds) ? existingTourData.orderIds : existingActiveGeometries.map((g) => g.orderId)), ...preparedOrders.map((p) => p.orderDisplayId)])
      );
      const tourDoc: CourierTour = {
        id: tourId,
        courierId: courierUid,
        courierName: String(courierData.fullName || courierData.name || 'Livreur LivraLink').trim(),
        status: 'active',
        orderDocIds: mergedDocIds,
        orderIds: mergedOrderIds,
        stopSequence: summary.stops,
        totalEstimatedDistanceKm: summary.totalDistanceKm,
        totalEstimatedEarningFCFA: summary.totalEstimatedEarningFCFA,
        totalWeightKg: summary.totalWeightKg,
        maxCapacityParcels: maxActiveParcels,
        vendorCount: summary.vendorCount,
        createdAt: typeof existingTourData?.createdAt === 'string' ? existingTourData.createdAt : nowIso,
        updatedAt: nowIso,
      };
      tx.set(toursCol.doc(tourId), tourDoc, { merge: true });
    }

    tx.update(courierRef, {
      status: 'en_course',
      isAvailable: false,
      updatedAt: nowIso,
    });

    const auditId = `audit_batch_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;
    tx.set(activeDb.collection('audit_logs').doc(auditId), {
      id: auditId,
      adminUid: courierUid,
      adminEmail: String(courierData.email || '').trim().toLowerCase(),
      adminRole: 'livreur',
      category: 'delivery',
      action: 'BATCH_TOUR_ACCEPTED',
      targetType: tourId ? 'courier_tour' : 'delivery',
      targetId: tourId || uniqueIds[0],
      newValue: {
        orderDocIds: uniqueIds,
        orderIds: preparedOrders.map((p) => p.orderDisplayId),
        totalActiveInTour: combinedGeometries.length,
        vendorCount: summary.vendorCount,
        totalEstimatedDistanceKm: summary.totalDistanceKm,
      },
      result: 'success',
      timestamp: nowIso,
      createdAtMs: nowMs,
    });

    return {
      success: true,
      tourId,
      acceptedOrderDocIds: uniqueIds,
      acceptedOrderIds: preparedOrders.map((p) => p.orderDisplayId),
      activeParcelCount: combinedGeometries.length,
      vendorCount: summary.vendorCount,
      totalEstimatedDistanceKm: summary.totalDistanceKm,
      totalEstimatedEarningFCFA: summary.totalEstimatedEarningFCFA,
      stopSequence: summary.stops,
    };
  });
}
