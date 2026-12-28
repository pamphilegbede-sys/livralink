import crypto from 'crypto';
import { getAssignedCourierIdFromOrder } from './p0Security';
import { loadPlatformConfigBundle } from './platformConfigService';
import type { PlatformConfigBundle } from '../types';
import { computeAssignedCourierSnapshotsFromBundle } from './pricingEngine';
import {
  calculateCourierRemuneration,
  COMMISSION_DEBT_BLOCK_MESSAGE,
  isCourierBlockedByCommissionDebt,
} from '../utils/pricingCalculator';
import {
  clampOfferTimeoutSeconds,
  computeHaversineDistanceKm,
  DEFAULT_GPS_MAX_AGE_MS,
  DispatchCourierInput,
  evaluateCourierGpsFreshness,
  isCourierEligibleForDispatch,
  isNonTerminalOrderStatus,
  isValidGpsCoordinate,
  rankDispatchCandidates,
  RankedCourierCandidate,
  resolveOrderPickupCoords,
} from '../utils/dispatchEngine';
import {
  estimateTourBatchSummary,
  extractOrderCorridorGeometry,
  getDefaultMaxWeightKgForVehicle,
  resolveCourierMaxActiveParcels,
  validateBatchCorridorCompatibility,
} from '../utils/corridorBatchEngine';
import { reconcileDeliveryTimeline } from '../utils/deliveryStatusSync';

export interface DispatchActionError extends Error {
  statusCode: number;
  code: string;
}

export function makeDispatchError(statusCode: number, code: string, message: string): DispatchActionError {
  const err = new Error(message) as DispatchActionError;
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

export function buildCourierSnapshotFromUser(
  courierUid: string,
  userData: Record<string, any>,
  deliveryFee: number,
  distanceKm?: number | null,
  remuneration?: { commissionFCFA: number; netEarningFCFA: number }
) {
  const name = String(userData.fullName || userData.name || 'Coursier LivraLink').trim();
  const initials =
    name
      .split(/\s+/)
      .map((n: string) => n[0])
      .filter(Boolean)
      .join('')
      .toUpperCase()
      .slice(0, 2) || 'CR';
  const dist = typeof distanceKm === 'number' && Number.isFinite(distanceKm) ? distanceKm : 1.0;
  const etaMinutes = Math.max(3, Math.round(((dist * 1.25) / 26) * 60 + 3));

  return {
    id: courierUid,
    name,
    phone: String(userData.phone || '').trim(),
    email: String(userData.email || '').trim().toLowerCase(),
    avatarInitials: initials,
    rating: typeof userData.rating === 'number' && Number.isFinite(userData.rating) ? userData.rating : 5.0,
    totalDeliveries: typeof userData.totalDeliveries === 'number' && Number.isFinite(userData.totalDeliveries) ? userData.totalDeliveries : 0,
    vehicle: String(userData.vehicleType || 'Moto 125cc').trim(),
    zone: String(userData.locationCommune || 'Cotonou').trim(),
    distanceKm: dist,
    etaMinutes,
    status: 'en_course' as const,
    isAvailable: false,
    priceFCFA: deliveryFee,
    commissionFCFA: remuneration ? remuneration.commissionFCFA : 0,
    netEarningFCFA: remuneration ? remuneration.netEarningFCFA : deliveryFee,
    isKycVerified: true,
    kycStatus: 'valide' as const,
    ...(typeof userData.locationLat === 'number' ? { locationLat: userData.locationLat } : {}),
    ...(typeof userData.locationLng === 'number' ? { locationLng: userData.locationLng } : {}),
    ...(userData.locationUpdatedAt ? { locationUpdatedAt: String(userData.locationUpdatedAt) } : {}),
  };
}

export function normalizeLocationUpdatedAtForApi(value: any): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value?.toDate === 'function') {
    try {
      return value.toDate().toISOString();
    } catch {
      return undefined;
    }
  }
  if (typeof value?._seconds === 'number') return new Date(value._seconds * 1000).toISOString();
  if (typeof value?.seconds === 'number') return new Date(value.seconds * 1000).toISOString();
  return undefined;
}

const COURIER_ROLE_ALIASES = new Set(['livreur', 'coursier', 'courier', 'driver']);

export function normalizeUserRole(rawRole: unknown): string {
  return String(rawRole ?? '').trim().toLowerCase();
}

export function isCourierRoleValue(rawRole: unknown): boolean {
  return COURIER_ROLE_ALIASES.has(normalizeUserRole(rawRole));
}

export function isOpenOrUnassignedOffer(delivery: Record<string, any> | null | undefined, nowMs: number = Date.now()): boolean {
  if (!delivery) return false;
  if (delivery.status !== 'en_attente') return false;
  if (getAssignedCourierIdFromOrder(delivery)) return false;
  const targetId = typeof delivery.targetCourierId === 'string' ? delivery.targetCourierId.trim() : '';
  if (!targetId) return true;
  if (delivery.dispatchMode === 'open' || delivery.dispatchState === 'open') return true;
  if (delivery.dispatchState === 'searching' || delivery.dispatchState === 'exhausted') return true;
  if (
    delivery.dispatchState === 'offered' &&
    typeof delivery.offerExpiresAt === 'number' &&
    nowMs > delivery.offerExpiresAt
  ) {
    return true;
  }
  return false;
}

export async function resolveAndVerifyCourierRoleInTx(
  activeDb: any,
  tx: any,
  courierUid: string,
  courierData: Record<string, any>
): Promise<{
  allowed: boolean;
  shouldHealRole: boolean;
  shouldHealKyc: boolean;
  kycDocApproved: boolean;
}> {
  const normalizedRole = normalizeUserRole(courierData.role);
  const directCourierRole = isCourierRoleValue(normalizedRole);
  const kycVerifiedOnUser = Boolean(courierData.isKycVerified || courierData.kycStatus === 'valide');

  let kycSnap: any = null;
  let kycData: Record<string, any> = {};
  let kycDocApproved = false;
  let kycIndicatesCourier = false;

  const loadKycIfNeeded = async () => {
    if (kycSnap !== null) return;
    const kycRef = activeDb.collection('kyc').doc(courierUid);
    kycSnap = tx && typeof tx.get === 'function' ? await tx.get(kycRef) : await kycRef.get();
    kycData = kycSnap?.exists ? kycSnap.data() || {} : {};
    kycDocApproved = Boolean(
      kycSnap?.exists &&
      (kycData.status === 'valide' || kycData.isApproved === true) &&
      kycData.isApproved !== false
    );
    kycIndicatesCourier = Boolean(
      kycSnap?.exists && (isCourierRoleValue(kycData.role) || (typeof kycData.vehicleType === 'string' && kycData.vehicleType.trim().length > 0))
    );
  };

  if (directCourierRole) {
    if (!kycVerifiedOnUser) {
      await loadKycIfNeeded();
    }
    return {
      allowed: true,
      shouldHealRole: courierData.role !== 'livreur',
      shouldHealKyc: kycDocApproved ? (courierData.isKycVerified !== true || courierData.kycStatus !== 'valide') : (kycVerifiedOnUser && (courierData.isKycVerified !== true || courierData.kycStatus !== 'valide')),
      kycDocApproved: kycVerifiedOnUser || kycDocApproved,
    };
  }

  // Missing role or stale 'vendeur' role: check if an admin-approved courier KYC dossier proves this account is a courier.
  // Genuine vendors without an approved courier KYC dossier remain strictly rejected with ROLE_NOT_COURIER.
  if (!normalizedRole || normalizedRole === 'vendeur') {
    await loadKycIfNeeded();
    if (kycDocApproved && kycIndicatesCourier) {
      return {
        allowed: true,
        shouldHealRole: true,
        shouldHealKyc: courierData.isKycVerified !== true || courierData.kycStatus !== 'valide',
        kycDocApproved: true,
      };
    }
  }

  return {
    allowed: false,
    shouldHealRole: false,
    shouldHealKyc: false,
    kycDocApproved: false,
  };
}

function mapCourierDocToInput(docSnap: any): DispatchCourierInput | null {
  const data = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
  if (data.role && !isCourierRoleValue(data.role)) return null;
  const uid = String(data.uid || docSnap.id || '').trim();
  if (!uid) return null;
  return {
    id: uid,
    name: data.fullName || data.name || 'Livreur LivraLink',
    fullName: data.fullName || data.name || 'Livreur LivraLink',
    phone: data.phone || '',
    email: data.email || '',
    vehicle: data.vehicleType || 'Moto 125cc',
    vehicleType: data.vehicleType || 'Moto 125cc',
    zone: data.locationCommune || 'Cotonou',
    locationCommune: data.locationCommune || 'Cotonou',
    role: 'livreur',
    status: data.status,
    isAvailable: data.isAvailable,
    isKycVerified: Boolean(data.isKycVerified || data.kycStatus === 'valide'),
    kycStatus: data.kycStatus,
    locationLat: typeof data.locationLat === 'number' ? data.locationLat : undefined,
    locationLng: typeof data.locationLng === 'number' ? data.locationLng : undefined,
    gpsCoordinates: data.gpsCoordinates,
    locationUpdatedAt: normalizeLocationUpdatedAtForApi(data.locationUpdatedAt),
    locationSource: data.locationSource,
    locationAccuracyMeters: typeof data.locationAccuracyMeters === 'number' ? data.locationAccuracyMeters : undefined,
    rating: typeof data.rating === 'number' ? data.rating : 5.0,
    totalDeliveries: typeof data.totalDeliveries === 'number' ? data.totalDeliveries : 0,
    remunerationConfig:
      data.remunerationConfig && typeof data.remunerationConfig === 'object'
        ? data.remunerationConfig
        : undefined,
  };
}

export async function fetchAllCouriersFromFirestore(activeDb: any): Promise<DispatchCourierInput[]> {
  const usersCol = activeDb.collection('users');
  const byId = new Map<string, DispatchCourierInput>();

  if (typeof usersCol.where === 'function') {
    const primaryQuery = usersCol.where('role', '==', 'livreur');
    const primarySnap =
      typeof primaryQuery.limit === 'function'
        ? await primaryQuery.limit(500).get()
        : await primaryQuery.get();
    for (const docSnap of Array.isArray(primarySnap?.docs) ? primarySnap.docs : []) {
      const mapped = mapCourierDocToInput(docSnap);
      if (mapped) byId.set(mapped.id, mapped);
    }

    // Also include legacy courier accounts stored with alias 'coursier' when present
    try {
      const aliasQuery = usersCol.where('role', '==', 'coursier');
      const aliasSnap =
        typeof aliasQuery.limit === 'function'
          ? await aliasQuery.limit(500).get()
          : await aliasQuery.get();
      for (const docSnap of Array.isArray(aliasSnap?.docs) ? aliasSnap.docs : []) {
        const mapped = mapCourierDocToInput(docSnap);
        if (mapped && !byId.has(mapped.id)) byId.set(mapped.id, mapped);
      }
    } catch {
      // Ignore alias lookup failures on minimal mocks
    }
    return Array.from(byId.values());
  }

  const snap = await usersCol.get();
  const docs = Array.isArray(snap?.docs) ? snap.docs : [];
  for (const docSnap of docs) {
    const mapped = mapCourierDocToInput(docSnap);
    if (mapped) byId.set(mapped.id, mapped);
  }
  return Array.from(byId.values());
}

export async function fetchActiveCouriersForVendorListing(activeDb: any): Promise<DispatchCourierInput[]> {
  const usersCol = activeDb.collection('users');
  // Use targeted indexed queries when chained .where().where() is supported (real Firestore Admin SDK)
  if (typeof usersCol.where === 'function') {
    const roleQuery = usersCol.where('role', '==', 'livreur');
    if (typeof roleQuery?.where === 'function') {
      try {
        const verifiedQuery = roleQuery.where('isKycVerified', '==', true);
        if (typeof verifiedQuery?.where === 'function') {
          const onlineQ = verifiedQuery.where('status', '==', 'en_ligne');
          const busyQ = verifiedQuery.where('status', '==', 'en_course');
          const [onlineSnap, busySnap] = await Promise.all([
            typeof onlineQ?.limit === 'function' ? onlineQ.limit(500).get() : onlineQ.get(),
            typeof busyQ?.limit === 'function' ? busyQ.limit(300).get() : busyQ.get(),
          ]);
          const byId = new Map<string, DispatchCourierInput>();
          for (const docSnap of [...(onlineSnap?.docs || []), ...(busySnap?.docs || [])]) {
            const mapped = mapCourierDocToInput(docSnap);
            if (mapped) byId.set(mapped.id, mapped);
          }
          if (byId.size > 0) {
            return Array.from(byId.values());
          }
          // Safe fallback if legacy verified couriers only carry kycStatus === 'valide' without isKycVerified boolean
          // or if no online/busy couriers exist at all (return empty fast if fallback not needed)
          const allSnap = typeof roleQuery.limit === 'function' ? await roleQuery.limit(500).get() : await roleQuery.get();
          const allDocs = Array.isArray(allSnap?.docs) ? allSnap.docs : [];
          return allDocs.map(mapCourierDocToInput).filter((c: DispatchCourierInput | null): c is DispatchCourierInput => Boolean(c));
        }
      } catch {
        // Composite index not yet deployed or lightweight mock: gracefully fall back to single-filter query
      }
    }
  }
  return fetchAllCouriersFromFirestore(activeDb);
}

export async function listSanitizedCouriersForVendors(activeDb: any, nowMs: number = Date.now()) {
  const rawCouriers = await fetchActiveCouriersForVendorListing(activeDb);
  return rawCouriers
    .filter((c) => Boolean(c.isKycVerified || c.kycStatus === 'valide') && c.status !== 'suspendu')
    .map((c) => {
      const gpsEval = evaluateCourierGpsFreshness(c, nowMs, DEFAULT_GPS_MAX_AGE_MS);
      const isOnlineAndAvailable = c.status === 'en_ligne' && c.isAvailable !== false;
      const exposeLiveGps = Boolean(isOnlineAndAvailable && gpsEval.valid && gpsEval.coords);
      const name = String(c.fullName || c.name || 'Livreur LivraLink').trim();
      const initials =
        name
          .split(/\s+/)
          .map((p) => p[0])
          .filter(Boolean)
          .join('')
          .toUpperCase()
          .slice(0, 2) || 'CR';
      return {
        id: c.id,
        name,
        phone: '',
        avatarInitials: initials,
        rating: c.rating ?? 5.0,
        totalDeliveries: c.totalDeliveries ?? 0,
        vehicle: c.vehicleType || c.vehicle || 'Moto 125cc',
        zone: c.locationCommune || c.zone || 'Cotonou',
        distanceKm: 1.0,
        etaMinutes: 8,
        status: (c.status as 'en_ligne' | 'en_course' | 'hors_ligne' | 'suspendu') || 'hors_ligne',
        isAvailable: isCourierEligibleForDispatch(c),
        priceFCFA: 2000,
        commissionFCFA: 0,
        netEarningFCFA: 2000,
        badge: 'Livreur Vérifié KYC',
        isKycVerified: true,
        kycStatus: 'valide' as const,
        ...(exposeLiveGps && gpsEval.coords
          ? {
              locationLat: gpsEval.coords.lat,
              locationLng: gpsEval.coords.lng,
              locationUpdatedAt:
                typeof c.locationUpdatedAt === 'string'
                  ? c.locationUpdatedAt
                  : gpsEval.updatedAtMs
                  ? new Date(gpsEval.updatedAtMs).toISOString()
                  : undefined,
              locationSource: c.locationSource,
              locationAccuracyMeters: c.locationAccuracyMeters,
            }
          : {
              locationLat: undefined,
              locationLng: undefined,
              locationUpdatedAt: undefined,
              locationSource: undefined,
              locationAccuracyMeters: undefined,
            }),
        gpsFresh: exposeLiveGps,
        gpsStatus: exposeLiveGps
          ? ('live' as const)
          : gpsEval.reason === 'stale_gps'
          ? ('stale' as const)
          : ('unavailable' as const),
      };
    });
}

function buildTargetedOfferNotification(params: {
  senderId: string;
  target: RankedCourierCandidate;
  orderDisplayId: string;
  orderDocId: string;
  delivery: Record<string, any>;
  offerTimeoutSeconds: number;
  nowMs: number;
  bundle?: PlatformConfigBundle;
}) {
  const { senderId, target, orderDisplayId, orderDocId, delivery, offerTimeoutSeconds, nowMs, bundle } = params;
  const fee = Number(delivery.deliveryFee || 0);
  const routeDistKm = Number(delivery.distanceKm ?? delivery.pricingSnapshot?.distanceKm ?? 1) || 1;
  const estimatedNet = bundle
    ? calculateCourierRemuneration({
        deliveryFeeFCFA: fee,
        distanceKm: routeDistKm,
        courierId: target.courierId,
        individualConfig: target.remunerationConfig || null,
        generalConfig: bundle.courierRemuneration,
        commissionsConfig: bundle.commissions,
        pricingConfig: bundle.pricing,
      }).netCourierEarningFCFA
    : fee;
  const pickupCommune = delivery.pickupLocation?.commune || 'Collecte';
  const dropoffCommune = delivery.dropoffLocation?.commune || 'Destination';
  const distText =
    typeof target.distanceKm === 'number' && Number.isFinite(target.distanceKm)
      ? `à ${target.distanceKm.toFixed(1)} km`
      : 'zone proche';
  const prefTag = target.isPreferred ? 'Livreur préféré • ' : '';
  const notifId = `notif_offer_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;

  return {
    id: notifId,
    data: {
      id: notifId,
      senderId,
      recipientId: target.courierId,
      type: 'priority_mission',
      title: `${target.isPreferred ? 'Mission prioritaire' : 'Nouvelle proposition de course'} (${orderDisplayId})`,
      message: `${prefTag}Course ${orderDisplayId} (${distText}) : ${pickupCommune} → ${dropoffCommune} • Gain estimé : ${estimatedNet.toLocaleString('fr-FR')} FCFA. Répondez sous ${offerTimeoutSeconds}s.`,
      orderId: orderDisplayId,
      orderDocId,
      actionView: 'livreur_missions',
      isRead: false,
      read: false,
      createdAt: nowMs,
      timestamp: new Date(nowMs).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
    },
  };
}

function buildExhaustedVendorNotification(params: {
  senderId: string;
  merchantId: string;
  orderDisplayId: string;
  orderDocId: string;
  reason: string;
  nowMs: number;
}) {
  const { senderId, merchantId, orderDisplayId, orderDocId, reason, nowMs } = params;
  const notifId = `notif_exhausted_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
  return {
    id: notifId,
    data: {
      id: notifId,
      senderId,
      recipientId: merchantId,
      type: 'order_status',
      title: `Aucun livreur disponible (${orderDisplayId})`,
      message: `${reason} Votre commande ${orderDisplayId} reste enregistrée en attente. Vous pouvez relancer la recherche à tout moment.`,
      orderId: orderDisplayId,
      orderDocId,
      actionView: 'vendeur-tracking',
      isRead: false,
      read: false,
      createdAt: nowMs,
      timestamp: new Date(nowMs).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
    },
  };
}

export function buildAcceptedVendorNotification(params: {
  courierUid: string;
  courierName: string;
  merchantId: string;
  orderDisplayId: string;
  orderDocId: string;
  nowMs: number;
}) {
  const { courierUid, courierName, merchantId, orderDisplayId, orderDocId, nowMs } = params;
  const notifId = `notif_accept_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
  return {
    id: notifId,
    data: {
      id: notifId,
      senderId: courierUid,
      recipientId: merchantId,
      type: 'order_accepted',
      title: `Livreur trouvé pour ${orderDisplayId}`,
      message: `${courierName} a accepté votre course ${orderDisplayId} et prend en charge la collecte.`,
      orderId: orderDisplayId,
      orderDocId,
      actionView: 'vendeur_tracking',
      isRead: false,
      read: false,
      createdAt: nowMs,
      timestamp: new Date(nowMs).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
    },
  };
}

async function selectFirstEligibleCandidateInTx(
  tx: any,
  activeDb: any,
  candidates: RankedCourierCandidate[]
): Promise<{
  selected: RankedCourierCandidate | null;
  skippedIds: string[];
}> {
  const skippedIds: string[] = [];
  for (const candidate of candidates) {
    const candidateUserSnap = await tx.get(activeDb.collection('users').doc(candidate.courierId));
    const candidateUserData = candidateUserSnap?.exists ? candidateUserSnap.data() || {} : null;
    if (!candidateUserSnap?.exists || isCourierEligibleForDispatch({ ...candidateUserData, id: candidate.courierId })) {
      return { selected: candidate, skippedIds };
    }
    skippedIds.push(candidate.courierId);
  }
  return { selected: null, skippedIds };
}

function buildOpenBroadcastOfferNotification(params: {
  senderId: string;
  recipientId: string;
  orderDisplayId: string;
  orderDocId: string;
  delivery: Record<string, any>;
  nowMs: number;
  bundle?: PlatformConfigBundle;
}) {
  const { senderId, recipientId, orderDisplayId, orderDocId, delivery, nowMs, bundle } = params;
  const fee = Number(delivery.deliveryFee || 0);
  const routeDistKm = Number(delivery.distanceKm ?? delivery.pricingSnapshot?.distanceKm ?? 1) || 1;
  const estimatedNet = bundle
    ? calculateCourierRemuneration({
        deliveryFeeFCFA: fee,
        distanceKm: routeDistKm,
        courierId: recipientId,
        individualConfig: null,
        generalConfig: bundle.courierRemuneration,
        commissionsConfig: bundle.commissions,
        pricingConfig: bundle.pricing,
      }).netCourierEarningFCFA
    : fee;
  const pickupCommune = delivery.pickupLocation?.commune || 'Collecte';
  const dropoffCommune = delivery.dropoffLocation?.commune || 'Destination';
  const notifId = `notif_open_${nowMs}_${recipientId.slice(0, 8)}_${crypto.randomBytes(3).toString('hex')}`;

  return {
    id: notifId,
    data: {
      id: notifId,
      senderId,
      recipientId,
      type: 'priority_mission',
      title: `Nouvelle livraison disponible (${orderDisplayId})`,
      message: `Course ${orderDisplayId} : ${pickupCommune} → ${dropoffCommune} • Gain estimé : ${estimatedNet.toLocaleString('fr-FR')} FCFA. Premier livreur qui accepte la prend !`,
      orderId: orderDisplayId,
      orderDocId,
      actionView: 'livreur_missions',
      isRead: false,
      read: false,
      createdAt: nowMs,
      timestamp: new Date(nowMs).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
    },
  };
}

export async function listOpenPendingDeliveriesForCourier(
  activeDb: any,
  params: {
    courierUid: string;
    maxResults?: number;
    nowMs?: number;
  }
): Promise<Array<{ id: string; [key: string]: any }>> {
  const { courierUid, maxResults = 80, nowMs = Date.now() } = params;
  const delivCol = activeDb.collection('deliveries');
  let q: any = delivCol;
  if (typeof delivCol.where === 'function') {
    let filtered = delivCol.where('status', '==', 'en_attente');
    if (typeof filtered?.orderBy === 'function') {
      try {
        filtered = filtered.orderBy('createdAt', 'desc');
      } catch {
        // ignore if unsupported by mock
      }
    }
    q = typeof filtered?.limit === 'function' ? filtered.limit(Math.min(200, Math.max(20, maxResults * 2))) : filtered;
  }
  const snap = await q.get();
  const docs = Array.isArray(snap?.docs) ? snap.docs : [];
  const results: Array<{ id: string; [key: string]: any }> = [];
  for (const docSnap of docs) {
    const data = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
    if (data.status !== 'en_attente' || getAssignedCourierIdFromOrder(data)) continue;
    const isTargetedToMe = data.targetCourierId === courierUid;
    const isRejectedByMe =
      Array.isArray(data.rejectedCourierIds) && data.rejectedCourierIds.includes(courierUid);
    if (isRejectedByMe && !isTargetedToMe) continue;
    const isOpen = isOpenOrUnassignedOffer(data, nowMs);
    if (!isTargetedToMe && !isOpen) continue;
    results.push({
      ...data,
      _firestoreDocId: docSnap.id,
      firestoreDocId: docSnap.id,
      id: data.id || docSnap.id,
    });
    if (results.length >= maxResults) break;
  }
  return results;
}

export async function startOrRelaunchDeliveryDispatch(
  activeDb: any,
  params: {
    orderDocId: string;
    callerUid: string;
    isAdmin?: boolean;
    dispatchMode?: 'open' | 'auto';
    preferredCourierId?: string | null;
    offerTimeoutSeconds?: number;
    relaunch?: boolean;
    nowMs?: number;
  }
) {
  const {
    orderDocId,
    callerUid,
    isAdmin = false,
    dispatchMode: requestedMode,
    preferredCourierId,
    offerTimeoutSeconds,
    relaunch = false,
    nowMs = Date.now(),
  } = params;

  const [{ bundle }, allCouriers] = await Promise.all([
    loadPlatformConfigBundle(activeDb),
    fetchAllCouriersFromFirestore(activeDb),
  ]);
  const deliveryRef = activeDb.collection('deliveries').doc(orderDocId);
  const missionRef = activeDb.collection('priority_missions').doc(orderDocId);

  return activeDb.runTransaction(async (tx: any) => {
    const [deliverySnap, missionSnap] = await Promise.all([
      tx.get(deliveryRef),
      tx.get(missionRef),
    ]);

    if (!deliverySnap?.exists) {
      throw makeDispatchError(404, 'ORDER_NOT_FOUND', 'Livraison introuvable.');
    }

    const delivery = deliverySnap.data() || {};
    if (!isAdmin && delivery.merchantId !== callerUid) {
      throw makeDispatchError(403, 'FORBIDDEN', 'Seul le vendeur propriétaire peut lancer le dispatching de cette commande.');
    }
    if (delivery.status !== 'en_attente' || getAssignedCourierIdFromOrder(delivery)) {
      throw makeDispatchError(409, 'ALREADY_ASSIGNED', 'Cette course est déjà attribuée ou clôturée.');
    }

    const effectiveMode: 'open' | 'auto' =
      requestedMode === 'open'
        ? 'open'
        : requestedMode === 'auto'
        ? 'auto'
        : delivery.dispatchMode === 'open'
        ? 'open'
        : 'auto';

    if (effectiveMode === 'open') {
      const orderDisplayId = String(delivery.id || orderDocId);
      const nowIso = new Date(nowMs).toISOString();
      const verifiedOnlineCouriers = allCouriers
        .filter((c) => isCourierEligibleForDispatch(c))
        .slice(0, 50);

      const statusNote =
        verifiedOnlineCouriers.length > 0
          ? `Diffusée à ${verifiedOnlineCouriers.length} livreur(s) vérifié(s) en ligne — premier arrivé, premier servi.`
          : 'Ouverte à tous les livreurs vérifiés — visible dès qu’un livreur est en ligne.';

      tx.update(deliveryRef, {
        dispatchMode: 'open',
        dispatchState: 'open',
        targetCourierId: null,
        targetCourierName: null,
        targetCourierDistanceKm: null,
        targetIsPreferred: false,
        candidateQueue: [],
        ...(relaunch ? { rejectedCourierIds: [], expiredCourierIds: [] } : {}),
        offerStartedAt: nowMs,
        offerExpiresAt: null,
        dispatchFailureReason: '',
        status: 'en_attente',
        statusNote,
        updatedAt: nowIso,
      });

      if (missionSnap?.exists) {
        tx.update(missionRef, {
          dispatchMode: 'open',
          dispatchState: 'open',
          targetCourierId: null,
          targetCourierName: null,
          targetCourierDistanceKm: null,
          targetIsPreferred: false,
          offerStartedAt: nowMs,
          offerExpiresAt: null,
          updatedAt: nowIso,
        });
      }

      for (const courier of verifiedOnlineCouriers) {
        const notif = buildOpenBroadcastOfferNotification({
          senderId: callerUid,
          recipientId: courier.id,
          orderDisplayId,
          orderDocId,
          delivery,
          nowMs,
          bundle,
        });
        tx.set(activeDb.collection('notifications').doc(notif.id), notif.data);
      }

      return {
        success: true,
        orderDocId,
        orderId: orderDisplayId,
        dispatchMode: 'open' as const,
        dispatchState: 'open' as const,
        targetCourierId: null,
        targetCourierName: null,
        targetCourierDistanceKm: null,
        targetIsPreferred: false,
        notifiedCourierCount: verifiedOnlineCouriers.length,
        candidateQueue: [],
        offerAttempt: Number(delivery.offerAttempt || 0),
        offerStartedAt: nowMs,
        offerExpiresAt: null,
        statusNote,
      };
    }

    const merchantSnap = delivery.merchantId
      ? await tx.get(activeDb.collection('users').doc(delivery.merchantId))
      : null;
    const merchantData = merchantSnap?.exists ? merchantSnap.data() || {} : {};

    const effectivePreferredId =
      preferredCourierId !== undefined
        ? (preferredCourierId || null)
        : (delivery.preferredCourierId ?? merchantData.preferredCourierId ?? null);

    const timeoutSeconds = clampOfferTimeoutSeconds(
      offerTimeoutSeconds ?? delivery.offerTimeoutSeconds ?? merchantData.dispatchOfferTimeoutSeconds
    );

    const rejectedIds: string[] = relaunch
      ? []
      : Array.isArray(delivery.rejectedCourierIds)
      ? delivery.rejectedCourierIds
      : [];
    const expiredIds: string[] = relaunch
      ? []
      : Array.isArray(delivery.expiredCourierIds)
      ? delivery.expiredCourierIds
      : [];
    const excludedIds = Array.from(new Set([...rejectedIds, ...expiredIds]));

    const pickupCoords = resolveOrderPickupCoords(delivery);
    const ranked = rankDispatchCandidates({
      pickupCoords,
      couriers: allCouriers,
      preferredCourierId: effectivePreferredId,
      excludedCourierIds: excludedIds,
      nowMs,
      gpsMaxAgeMs: DEFAULT_GPS_MAX_AGE_MS,
    });

    const preferredRecord = effectivePreferredId
      ? allCouriers.find((c) => c.id === effectivePreferredId)
      : undefined;
    const preferredName =
      preferredRecord?.fullName ||
      preferredRecord?.name ||
      delivery.preferredCourierName ||
      merchantData.preferredCourierName ||
      null;

    const orderDisplayId = String(delivery.id || orderDocId);
    const nowIso = new Date(nowMs).toISOString();

    const { selected: target, skippedIds } =
      ranked.candidates.length > 0
        ? await selectFirstEligibleCandidateInTx(tx, activeDb, ranked.candidates)
        : { selected: null, skippedIds: [] };

    if (target) {
      const filteredQueue = ranked.queue.filter((q) => !skippedIds.includes(q.courierId));
      const updatedExpiredIds = Array.from(new Set([...expiredIds, ...skippedIds]));

      const offerExpiresAt = nowMs + timeoutSeconds * 1000;
      const attempt = relaunch ? 1 : Number(delivery.offerAttempt || 0) + 1;
      const statusNote = target.isPreferred
        ? `Proposition envoyée en priorité au livreur préféré ${target.name} (délai ${timeoutSeconds}s).`
        : ranked.preferredFallbackReason
        ? `${ranked.preferredFallbackReason} Proposition envoyée au livreur le plus proche : ${target.name} (${target.distanceKm !== null ? `${target.distanceKm.toFixed(1)} km` : 'GPS actif'}).`
        : `Proposition envoyée au livreur le plus proche : ${target.name} (${target.distanceKm !== null ? `${target.distanceKm.toFixed(1)} km` : 'GPS actif'}).`;

      const patch = {
        dispatchMode: 'auto',
        dispatchState: 'offered',
        preferredCourierId: effectivePreferredId,
        preferredCourierName: preferredName,
        targetCourierId: target.courierId,
        targetCourierName: target.name,
        targetCourierDistanceKm: target.distanceKm,
        targetIsPreferred: target.isPreferred,
        candidateQueue: filteredQueue,
        rejectedCourierIds: rejectedIds,
        expiredCourierIds: updatedExpiredIds,
        offerAttempt: attempt,
        offerTimeoutSeconds: timeoutSeconds,
        offerStartedAt: nowMs,
        offerExpiresAt,
        dispatchFailureReason: ranked.preferredFallbackReason || '',
        statusNote,
        updatedAt: nowIso,
      };

      tx.update(deliveryRef, patch);
      if (missionSnap?.exists) {
        tx.update(missionRef, {
          dispatchMode: 'auto',
          dispatchState: 'offered',
          preferredCourierId: effectivePreferredId,
          preferredCourierName: preferredName,
          targetCourierId: target.courierId,
          targetCourierName: target.name,
          targetCourierDistanceKm: target.distanceKm,
          targetIsPreferred: target.isPreferred,
          offerAttempt: attempt,
          offerTimeoutSeconds: timeoutSeconds,
          offerStartedAt: nowMs,
          offerExpiresAt,
          updatedAt: nowIso,
        });
      }

      const notif = buildTargetedOfferNotification({
        senderId: callerUid,
        target,
        orderDisplayId,
        orderDocId,
        delivery,
        offerTimeoutSeconds: timeoutSeconds,
        nowMs,
        bundle,
      });
      tx.set(activeDb.collection('notifications').doc(notif.id), notif.data);

      return {
        success: true,
        orderDocId,
        orderId: orderDisplayId,
        dispatchState: 'offered' as const,
        targetCourierId: target.courierId,
        targetCourierName: target.name,
        targetCourierDistanceKm: target.distanceKm,
        targetIsPreferred: target.isPreferred,
        preferredFallbackReason: ranked.preferredFallbackReason || null,
        candidateQueue: filteredQueue,
        offerAttempt: attempt,
        offerTimeoutSeconds: timeoutSeconds,
        offerStartedAt: nowMs,
        offerExpiresAt,
        excludedStats: ranked.excludedStats,
      };
    }

    // Zero eligible couriers — NEVER delete the delivery, keep status 'en_attente' with dispatchState 'exhausted'
    const exhaustionReason =
      ranked.preferredFallbackReason ||
      'Aucun livreur actif et disponible avec position GPS récente n\'a été trouvé à proximité.';
    const patch = {
      dispatchMode: 'auto',
      dispatchState: 'exhausted',
      preferredCourierId: effectivePreferredId,
      preferredCourierName: preferredName,
      targetCourierId: null,
      targetCourierName: null,
      targetCourierDistanceKm: null,
      targetIsPreferred: false,
      candidateQueue: [],
      rejectedCourierIds: rejectedIds,
      expiredCourierIds: expiredIds,
      offerTimeoutSeconds: timeoutSeconds,
      offerStartedAt: null,
      offerExpiresAt: null,
      dispatchFailureReason: exhaustionReason,
      status: 'en_attente',
      statusNote: 'Aucun livreur disponible actuellement — commande conservée en attente.',
      updatedAt: nowIso,
    };

    tx.update(deliveryRef, patch);
    if (missionSnap?.exists) {
      tx.update(missionRef, {
        dispatchMode: 'auto',
        dispatchState: 'exhausted',
        targetCourierId: null,
        targetCourierName: null,
        targetCourierDistanceKm: null,
        targetIsPreferred: false,
        offerExpiresAt: null,
        updatedAt: nowIso,
      });
    }

    if (delivery.merchantId) {
      const notif = buildExhaustedVendorNotification({
        senderId: 'system_dispatch',
        merchantId: delivery.merchantId,
        orderDisplayId,
        orderDocId,
        reason: exhaustionReason,
        nowMs,
      });
      tx.set(activeDb.collection('notifications').doc(notif.id), notif.data);
    }

    return {
      success: true,
      orderDocId,
      orderId: orderDisplayId,
      dispatchState: 'exhausted' as const,
      targetCourierId: null,
      targetCourierName: null,
      targetCourierDistanceKm: null,
      targetIsPreferred: false,
      preferredFallbackReason: ranked.preferredFallbackReason || null,
      dispatchFailureReason: exhaustionReason,
      candidateQueue: [],
      offerAttempt: Number(delivery.offerAttempt || 0),
      offerTimeoutSeconds: timeoutSeconds,
      excludedStats: ranked.excludedStats,
    };
  });
}

export async function respondToDeliveryOffer(
  activeDb: any,
  params: {
    orderDocId: string;
    courierUid: string;
    action: 'accept' | 'refuse';
    reason?: string;
    nowMs?: number;
  }
) {
  const { orderDocId, courierUid, action, reason, nowMs = Date.now() } = params;
  const [{ bundle }, allCouriers] = await Promise.all([
    loadPlatformConfigBundle(activeDb),
    action === 'refuse' ? fetchAllCouriersFromFirestore(activeDb) : Promise.resolve([]),
  ]);

  const deliveryRef = activeDb.collection('deliveries').doc(orderDocId);
  const missionRef = activeDb.collection('priority_missions').doc(orderDocId);
  const courierRef = activeDb.collection('users').doc(courierUid);

  return activeDb.runTransaction(async (tx: any) => {
    const [deliverySnap, missionSnap, courierSnap] = await Promise.all([
      tx.get(deliveryRef),
      tx.get(missionRef),
      tx.get(courierRef),
    ]);

    if (!deliverySnap?.exists) {
      throw makeDispatchError(404, 'ORDER_NOT_FOUND', 'Livraison introuvable.');
    }
    if (!courierSnap?.exists) {
      throw makeDispatchError(403, 'COURIER_PROFILE_MISSING', 'Profil livreur introuvable.');
    }

    const courierData = courierSnap.data() || {};
    const roleCheck = await resolveAndVerifyCourierRoleInTx(activeDb, tx, courierUid, courierData);
    if (!roleCheck.allowed) {
      throw makeDispatchError(403, 'ROLE_NOT_COURIER', 'Seul un compte livreur peut répondre à une proposition.');
    }
    const shouldHealCourierRole = roleCheck.shouldHealRole;
    const shouldHealCourierKyc = roleCheck.shouldHealKyc;
    if (!roleCheck.kycDocApproved) {
      throw makeDispatchError(403, 'KYC_REQUIRED', 'Votre dossier KYC doit être validé avant d\'accepter une livraison.');
    }
    if (courierData.status === 'suspendu' || courierData.accountStatus === 'suspendu' || courierData.accountStatus === 'bloque') {
      throw makeDispatchError(403, 'COURIER_SUSPENDED', 'Votre compte livreur est actuellement suspendu.');
    }

    const delivery = deliverySnap.data() || {};
    const existingAssignedCourierId = getAssignedCourierIdFromOrder(delivery);
    if (delivery.status !== 'en_attente' || existingAssignedCourierId) {
      throw makeDispatchError(409, 'ALREADY_ASSIGNED', 'Cette livraison a déjà été attribuée à un autre livreur.');
    }

    const targetCourierId = typeof delivery.targetCourierId === 'string' ? delivery.targetCourierId.trim() : '';
    const isTargetedToThisCourier = Boolean(targetCourierId && targetCourierId === courierUid);
    const isOpenOffer = isOpenOrUnassignedOffer(delivery, nowMs);

    if (!isTargetedToThisCourier && !isOpenOffer) {
      throw makeDispatchError(
        403,
        'NOT_TARGETED_COURIER',
        'Cette proposition de livraison n\'est pas actuellement attribuée à votre compte.'
      );
    }

    const orderDisplayId = String(delivery.id || orderDocId);
    const nowIso = new Date(nowMs).toISOString();

    if (action === 'accept') {
      if (isCourierBlockedByCommissionDebt(courierData)) {
        throw makeDispatchError(403, 'COMMISSION_DEBT_BLOCKED', COMMISSION_DEBT_BLOCK_MESSAGE);
      }
      if (courierData.regularizationBlocked === true || Number(courierData.regularizationDebtFCFA || 0) > 0) {
        throw makeDispatchError(
          403,
          'REGULARIZATION_DEBT_BLOCKED',
          `Nouvelle mission bloquée : une dette de régularisation de ${Math.round(Number(courierData.regularizationDebtFCFA || 0)).toLocaleString('fr-FR')} FCFA doit être apurée.`
        );
      }
      if (courierData.status === 'hors_ligne') {
        throw makeDispatchError(409, 'COURIER_OFFLINE', 'Passez en ligne et disponible pour accepter cette livraison.');
      }
      let activeTourIdForOffer: string | null = null;
      let existingTourDataForOffer: Record<string, any> | null = null;
      let existingTourRefForOffer: any = null;
      let existingActiveOfferDocs: any[] = [];
      let combinedTourGeometries: ReturnType<typeof extractOrderCorridorGeometry>[] = [];
      let maxParcelsForOffer = resolveCourierMaxActiveParcels(courierData.maxActiveParcels, courierData.vehicleType || courierData.vehicle);
      let isJoiningActiveTour = false;

      if (courierData.status === 'en_course') {
        const delivCol = activeDb.collection('deliveries');
        const activeStatuses = ['assignee', 'acceptee', 'colis_recupere', 'en_cours'];
        let rawActiveDocs: any[] = [];
        if (typeof delivCol.where === 'function') {
          const probe = delivCol.where('courierId', '==', courierUid);
          if (typeof probe.where === 'function') {
            const batches = await Promise.all(
              activeStatuses.map(async (st) => {
                const q = delivCol.where('courierId', '==', courierUid).where('status', '==', st);
                const snap =
                  typeof tx.get === 'function'
                    ? await tx.get(q).catch(() => q.get())
                    : await q.get();
                return Array.isArray(snap?.docs) ? snap.docs : [];
              })
            );
            const seen = new Set<string>();
            for (const b of batches) {
              for (const docSnap of b) {
                if (!seen.has(docSnap.id)) {
                  seen.add(docSnap.id);
                  rawActiveDocs.push(docSnap);
                }
              }
            }
          } else {
            const snap =
              typeof tx.get === 'function'
                ? await tx.get(probe).catch(() => probe.get())
                : await probe.get();
            rawActiveDocs = Array.isArray(snap?.docs) ? snap.docs : [];
          }
        } else {
          const snap = await delivCol.get();
          rawActiveDocs = Array.isArray(snap?.docs) ? snap.docs : [];
        }

        existingActiveOfferDocs = rawActiveDocs.filter((docSnap: any) => {
          if (docSnap.id === orderDocId) return false;
          const d = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
          return getAssignedCourierIdFromOrder(d) === courierUid && isNonTerminalOrderStatus(d.status);
        });

        // Only enforce busy/batching limits if the courier genuinely has active non-terminal deliveries.
        // If existingActiveOfferDocs is empty, status === 'en_course' was stale and self-heals on accept.
        if (existingActiveOfferDocs.length > 0) {
          const acceptsBatch = courierData.acceptsBatchTours === true;
          if (!acceptsBatch) {
            throw makeDispatchError(
              409,
              'COURIER_BUSY',
              'Vous avez déjà une livraison active en cours. Terminez-la ou activez l’option « Tournées multi-colis » dans vos paramètres.'
            );
          }
          if (delivery.allowBatching === false) {
            throw makeDispatchError(
              409,
              'BATCH_NOT_ALLOWED',
              'Ce colis ne peut pas être regroupé avec votre tournée en cours.'
            );
          }
          if (existingActiveOfferDocs.length >= maxParcelsForOffer) {
            throw makeDispatchError(
              409,
              'CAPACITY_EXCEEDED',
              `Capacité maximale atteinte (${existingActiveOfferDocs.length}/${maxParcelsForOffer} colis actifs).`
            );
          }

          isJoiningActiveTour = true;
          for (const docSnap of existingActiveOfferDocs) {
            const d = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
            if (!activeTourIdForOffer && typeof d.tourId === 'string' && d.tourId.trim()) {
              activeTourIdForOffer = d.tourId.trim();
            }
          }
          if (activeTourIdForOffer) {
            existingTourRefForOffer = activeDb.collection('courier_tours').doc(activeTourIdForOffer);
            const existingTourSnap = await tx.get(existingTourRefForOffer);
            existingTourDataForOffer = existingTourSnap?.exists ? existingTourSnap.data() || null : null;
          }
        }
      } else if (courierData.isAvailable === false) {
        throw makeDispatchError(409, 'COURIER_OFFLINE', 'Passez en ligne et disponible pour accepter cette livraison.');
      }
      if (typeof delivery.offerExpiresAt === 'number' && nowMs > delivery.offerExpiresAt) {
        throw makeDispatchError(410, 'OFFER_EXPIRED', 'Le délai de réponse pour cette proposition de course est expiré.');
      }

      const merchantSnap =
        delivery.merchantId && typeof delivery.merchantId === 'string'
          ? await tx.get(activeDb.collection('users').doc(delivery.merchantId))
          : null;
      const merchantData = merchantSnap?.exists ? merchantSnap.data() || null : null;

      const fee = Number(delivery.deliveryFee || 0);
      const pickupCoords = resolveOrderPickupCoords(delivery);
      const courierLat = typeof courierData.locationLat === 'number' ? courierData.locationLat : undefined;
      const courierLng = typeof courierData.locationLng === 'number' ? courierData.locationLng : undefined;
      const courierCoords = isValidGpsCoordinate(courierLat, courierLng)
        ? { lat: courierLat!, lng: courierLng! }
        : null;
      const distKm = courierCoords
        ? computeHaversineDistanceKm(pickupCoords, courierCoords)
        : delivery.targetCourierDistanceKm ?? 1.0;

      const snapshots = computeAssignedCourierSnapshotsFromBundle({
        bundle,
        deliveryData: delivery,
        courierUid,
        courierData,
        vendorData: merchantData,
      });

      if (isJoiningActiveTour) {
        const vehicleType = String(courierData.vehicleType || courierData.vehicle || 'Moto 125cc');
        const maxWeightKg = getDefaultMaxWeightKgForVehicle(vehicleType);
        const existingGeoms = existingActiveOfferDocs.map((docSnap: any) =>
          extractOrderCorridorGeometry(docSnap.id, (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {})
        );
        const candidateGeom = extractOrderCorridorGeometry(orderDocId, delivery, snapshots.netCourierEarningFCFA);
        combinedTourGeometries = [...existingGeoms, candidateGeom];

        const compatCheck = validateBatchCorridorCompatibility({
          orders: combinedTourGeometries,
          courierCoords,
          courierVehicle: vehicleType,
          maxActiveParcels: maxParcelsForOffer,
          maxWeightKg,
        });
        if (!compatCheck.ok) {
          const statusCode =
            compatCheck.code === 'CAPACITY_EXCEEDED' || compatCheck.code === 'WEIGHT_EXCEEDED' ? 409 : 400;
          throw makeDispatchError(
            statusCode,
            compatCheck.code || 'CORRIDOR_INCOMPATIBLE',
            compatCheck.reason || 'Cette course n\'est pas compatible avec votre tournée en cours.'
          );
        }
      }

      const tourSummary = isJoiningActiveTour
        ? estimateTourBatchSummary(combinedTourGeometries, courierCoords)
        : null;
      const resolvedTourId = isJoiningActiveTour
        ? activeTourIdForOffer || `tour_${courierUid.slice(0, 8)}_${nowMs}_${crypto.randomBytes(3).toString('hex')}`
        : null;
      const pickupIndexByDocId = new Map<string, number>();
      if (tourSummary) {
        tourSummary.stops.forEach((s) => {
          if (s.kind === 'pickup' && !pickupIndexByDocId.has(s.orderDocId)) {
            pickupIndexByDocId.set(s.orderDocId, s.sequence);
          }
        });
      }

      const courierSnapshot = buildCourierSnapshotFromUser(courierUid, courierData, fee, distKm, {
        commissionFCFA: snapshots.courierCommissionFCFA,
        netEarningFCFA: snapshots.netCourierEarningFCFA,
      });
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

      tx.update(deliveryRef, {
        courierId: courierUid,
        courierName: courierSnapshot.name,
        courier: courierSnapshot,
        remunerationSnapshot: snapshots.remunerationSnapshot,
        commissionSnapshot: snapshots.commissionSnapshot,
        status: 'assignee',
        dispatchState: 'assigned',
        targetCourierId: null,
        targetCourierName: null,
        ...(resolvedTourId
          ? {
              tourId: resolvedTourId,
              tourOrderIndex: pickupIndexByDocId.get(orderDocId) ?? null,
            }
          : {}),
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
        statusNote: resolvedTourId
          ? `Acceptée en tournée (${combinedTourGeometries.length} colis) par ${courierSnapshot.name}`
          : `Acceptée par ${courierSnapshot.name}${delivery.targetIsPreferred ? ' (Livreur préféré)' : ''}`,
        acceptedAt: nowIso,
        timeline: reconcileDeliveryTimeline({
          status: 'assignee',
          existingTimeline: Array.isArray(delivery.timeline) ? delivery.timeline : [],
          statusNote: resolvedTourId
            ? `Acceptée en tournée (${combinedTourGeometries.length} colis) par ${courierSnapshot.name}`
            : `Acceptée par ${courierSnapshot.name}${delivery.targetIsPreferred ? ' (Livreur préféré)' : ''}`,
          courierName: courierSnapshot.name,
          dispatchMode: delivery.dispatchMode,
          dispatchState: 'assigned',
          createdAt: delivery.createdAt,
          assignedAt: nowIso,
          acceptedAt: nowIso,
          updatedAt: nowIso,
        }),
      });

      if (resolvedTourId && tourSummary) {
        // Attach any previously solo active deliveries into the newly formed tour
        for (const docSnap of existingActiveOfferDocs) {
          tx.update(activeDb.collection('deliveries').doc(docSnap.id), {
            tourId: resolvedTourId,
            tourOrderIndex: pickupIndexByDocId.get(docSnap.id) ?? null,
            updatedAt: nowIso,
          });
        }
        const mergedDocIds = Array.from(
          new Set([
            ...(Array.isArray(existingTourDataForOffer?.orderDocIds)
              ? existingTourDataForOffer.orderDocIds
              : existingActiveOfferDocs.map((d: any) => d.id)),
            orderDocId,
          ])
        );
        const mergedOrderIds = Array.from(
          new Set([
            ...(Array.isArray(existingTourDataForOffer?.orderIds)
              ? existingTourDataForOffer.orderIds
              : combinedTourGeometries.map((g) => g.orderId)),
            orderDisplayId,
          ])
        );
        tx.set(
          existingTourRefForOffer || activeDb.collection('courier_tours').doc(resolvedTourId),
          {
            id: resolvedTourId,
            courierId: courierUid,
            courierName: String(courierData.fullName || courierData.name || 'Livreur LivraLink').trim(),
            status: 'active',
            orderDocIds: mergedDocIds,
            orderIds: mergedOrderIds,
            stopSequence: tourSummary.stops,
            totalEstimatedDistanceKm: tourSummary.totalDistanceKm,
            totalEstimatedEarningFCFA: tourSummary.totalEstimatedEarningFCFA,
            totalWeightKg: tourSummary.totalWeightKg,
            maxCapacityParcels: maxParcelsForOffer,
            vendorCount: tourSummary.vendorCount,
            createdAt:
              typeof existingTourDataForOffer?.createdAt === 'string'
                ? existingTourDataForOffer.createdAt
                : nowIso,
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }

      if (missionSnap?.exists) {
        tx.update(missionRef, {
          courierId: courierUid,
          courierName: courierSnapshot.name,
          status: 'assignee',
          dispatchState: 'assigned',
          targetCourierId: null,
          targetCourierName: null,
          ...(resolvedTourId
            ? {
                tourId: resolvedTourId,
                tourOrderIndex: pickupIndexByDocId.get(orderDocId) ?? null,
              }
            : {}),
          assignedAt: nowIso,
          updatedAt: nowIso,
        });
      }

      tx.update(courierRef, {
        status: 'en_course',
        isAvailable: false,
        ...(shouldHealCourierRole ? { role: 'livreur' } : {}),
        ...(shouldHealCourierKyc ? { isKycVerified: true, kycStatus: 'valide' } : {}),
        updatedAt: nowIso,
      });

      if (delivery.merchantId) {
        const notif = buildAcceptedVendorNotification({
          courierUid,
          courierName: courierSnapshot.name,
          merchantId: delivery.merchantId,
          orderDisplayId,
          orderDocId,
          nowMs,
        });
        tx.set(activeDb.collection('notifications').doc(notif.id), notif.data);
      }

      return {
        success: true,
        action: 'accept' as const,
        orderDocId,
        orderId: orderDisplayId,
        dispatchState: 'assigned' as const,
        ...(resolvedTourId ? { tourId: resolvedTourId } : {}),
        courier: courierSnapshot,
        remunerationSnapshot: snapshots.remunerationSnapshot,
        commissionSnapshot: snapshots.commissionSnapshot,
      };
    }

    // action === 'refuse'
    const prevRejected: string[] = Array.isArray(delivery.rejectedCourierIds) ? delivery.rejectedCourierIds : [];
    const rejectedIds = Array.from(new Set([...prevRejected, courierUid]));

    // For open broadcast / untargeted offers, refusing only hides it for this courier without closing it for others
    if (!targetCourierId || delivery.dispatchMode === 'open' || delivery.dispatchState === 'open') {
      tx.update(deliveryRef, {
        rejectedCourierIds: rejectedIds,
        updatedAt: nowIso,
      });
      if (missionSnap?.exists) {
        tx.update(missionRef, {
          updatedAt: nowIso,
        });
      }
      return {
        success: true,
        action: 'refuse' as const,
        orderDocId,
        orderId: orderDisplayId,
        dispatchState: (delivery.dispatchState || 'open') as 'open',
        targetCourierId: null,
        targetCourierName: null,
      };
    }

    const expiredIds: string[] = Array.isArray(delivery.expiredCourierIds) ? delivery.expiredCourierIds : [];
    const excludedIds = Array.from(new Set([...rejectedIds, ...expiredIds]));

    const pickupCoords = resolveOrderPickupCoords(delivery);
    const ranked = rankDispatchCandidates({
      pickupCoords,
      couriers: allCouriers,
      preferredCourierId: delivery.preferredCourierId || null,
      excludedCourierIds: excludedIds,
      nowMs,
      gpsMaxAgeMs: DEFAULT_GPS_MAX_AGE_MS,
    });

    const timeoutSeconds = clampOfferTimeoutSeconds(delivery.offerTimeoutSeconds);

    const { selected: nextTarget, skippedIds: refuseSkippedIds } =
      ranked.candidates.length > 0
        ? await selectFirstEligibleCandidateInTx(tx, activeDb, ranked.candidates)
        : { selected: null, skippedIds: [] };

    if (nextTarget) {
      const filteredQueue = ranked.queue.filter((q) => !refuseSkippedIds.includes(q.courierId));
      const updatedExpiredIds = Array.from(new Set([...expiredIds, ...refuseSkippedIds]));
      const nextExpiresAt = nowMs + timeoutSeconds * 1000;
      const nextAttempt = Number(delivery.offerAttempt || 1) + 1;
      const statusNote = `Refusée par ${courierData.fullName || 'un livreur'}${reason ? ` (${reason})` : ''} • Proposition envoyée au livreur suivant : ${nextTarget.name}${nextTarget.distanceKm !== null ? ` (${nextTarget.distanceKm.toFixed(1)} km)` : ''}.`;

      tx.update(deliveryRef, {
        dispatchState: 'offered',
        targetCourierId: nextTarget.courierId,
        targetCourierName: nextTarget.name,
        targetCourierDistanceKm: nextTarget.distanceKm,
        targetIsPreferred: nextTarget.isPreferred,
        candidateQueue: filteredQueue,
        rejectedCourierIds: rejectedIds,
        expiredCourierIds: updatedExpiredIds,
        offerAttempt: nextAttempt,
        offerTimeoutSeconds: timeoutSeconds,
        offerStartedAt: nowMs,
        offerExpiresAt: nextExpiresAt,
        statusNote,
        updatedAt: nowIso,
      });

      if (missionSnap?.exists) {
        tx.update(missionRef, {
          dispatchState: 'offered',
          targetCourierId: nextTarget.courierId,
          targetCourierName: nextTarget.name,
          targetCourierDistanceKm: nextTarget.distanceKm,
          targetIsPreferred: nextTarget.isPreferred,
          offerAttempt: nextAttempt,
          offerTimeoutSeconds: timeoutSeconds,
          offerStartedAt: nowMs,
          offerExpiresAt: nextExpiresAt,
          updatedAt: nowIso,
        });
      }

      const notif = buildTargetedOfferNotification({
        senderId: delivery.merchantId || 'system_dispatch',
        target: nextTarget,
        orderDisplayId,
        orderDocId,
        delivery,
        offerTimeoutSeconds: timeoutSeconds,
        nowMs,
        bundle,
      });
      tx.set(activeDb.collection('notifications').doc(notif.id), notif.data);

      return {
        success: true,
        action: 'refuse' as const,
        orderDocId,
        orderId: orderDisplayId,
        dispatchState: 'offered' as const,
        targetCourierId: nextTarget.courierId,
        targetCourierName: nextTarget.name,
        targetCourierDistanceKm: nextTarget.distanceKm,
        offerAttempt: nextAttempt,
        offerStartedAt: nowMs,
        offerExpiresAt: nextExpiresAt,
        candidateQueue: filteredQueue,
      };
    }

    const exhaustionReason =
      'Tous les livreurs éligibles à proximité ont refusé ou sont actuellement indisponibles.';
    tx.update(deliveryRef, {
      dispatchState: 'exhausted',
      targetCourierId: null,
      targetCourierName: null,
      targetCourierDistanceKm: null,
      targetIsPreferred: false,
      candidateQueue: [],
      rejectedCourierIds: rejectedIds,
      expiredCourierIds: expiredIds,
      offerExpiresAt: null,
      dispatchFailureReason: exhaustionReason,
      status: 'en_attente',
      statusNote: 'Aucun autre livreur disponible actuellement — commande en attente.',
      updatedAt: nowIso,
    });

    if (missionSnap?.exists) {
      tx.update(missionRef, {
        dispatchState: 'exhausted',
        targetCourierId: null,
        targetCourierName: null,
        targetCourierDistanceKm: null,
        targetIsPreferred: false,
        offerExpiresAt: null,
        updatedAt: nowIso,
      });
    }

    if (delivery.merchantId) {
      const notif = buildExhaustedVendorNotification({
        senderId: 'system_dispatch',
        merchantId: delivery.merchantId,
        orderDisplayId,
        orderDocId,
        reason: exhaustionReason,
        nowMs,
      });
      tx.set(activeDb.collection('notifications').doc(notif.id), notif.data);
    }

    return {
      success: true,
      action: 'refuse' as const,
      orderDocId,
      orderId: orderDisplayId,
      dispatchState: 'exhausted' as const,
      targetCourierId: null,
      targetCourierName: null,
      dispatchFailureReason: exhaustionReason,
      candidateQueue: [],
    };
  });
}

export async function advanceExpiredOrUnavailableOffer(
  activeDb: any,
  params: {
    orderDocId: string;
    callerUid?: string;
    isAdmin?: boolean;
    forceReason?: 'timeout' | 'target_unavailable';
    nowMs?: number;
  }
) {
  const { orderDocId, callerUid, isAdmin = false, forceReason, nowMs = Date.now() } = params;
  const [{ bundle }, allCouriers] = await Promise.all([
    loadPlatformConfigBundle(activeDb),
    fetchAllCouriersFromFirestore(activeDb),
  ]);

  const deliveryRef = activeDb.collection('deliveries').doc(orderDocId);
  const missionRef = activeDb.collection('priority_missions').doc(orderDocId);

  return activeDb.runTransaction(async (tx: any) => {
    const [deliverySnap, missionSnap] = await Promise.all([
      tx.get(deliveryRef),
      tx.get(missionRef),
    ]);

    if (!deliverySnap?.exists) {
      throw makeDispatchError(404, 'ORDER_NOT_FOUND', 'Livraison introuvable.');
    }

    const delivery = deliverySnap.data() || {};
    if (callerUid && !isAdmin && delivery.merchantId !== callerUid && delivery.targetCourierId !== callerUid) {
      throw makeDispatchError(403, 'FORBIDDEN', 'Autorisation refusée pour faire progresser cette offre.');
    }

    if (delivery.status !== 'en_attente' || getAssignedCourierIdFromOrder(delivery)) {
      return {
        success: true,
        advanced: false,
        reason: 'already_assigned_or_closed',
        dispatchState: delivery.dispatchState || 'assigned',
        targetCourierId: null,
      };
    }

    const currentTargetId = delivery.targetCourierId ? String(delivery.targetCourierId) : '';
    if (!currentTargetId) {
      return {
        success: true,
        advanced: false,
        reason: 'no_active_target',
        dispatchState: delivery.dispatchState || 'exhausted',
        targetCourierId: null,
      };
    }

    const targetSnap = await tx.get(activeDb.collection('users').doc(currentTargetId));
    const targetData = targetSnap?.exists ? targetSnap.data() || {} : null;
    const targetStillEligible = Boolean(
      targetData && isCourierEligibleForDispatch({ ...targetData, id: currentTargetId })
    );
    const isExpired = typeof delivery.offerExpiresAt === 'number' && nowMs >= delivery.offerExpiresAt;

    if (!isExpired && targetStillEligible && forceReason !== 'target_unavailable') {
      return {
        success: true,
        advanced: false,
        reason: 'offer_still_active',
        dispatchState: delivery.dispatchState || 'offered',
        targetCourierId: currentTargetId,
        offerExpiresAt: delivery.offerExpiresAt,
      };
    }

    const prevExpired: string[] = Array.isArray(delivery.expiredCourierIds) ? delivery.expiredCourierIds : [];
    const expiredIds = Array.from(new Set([...prevExpired, currentTargetId]));
    const rejectedIds: string[] = Array.isArray(delivery.rejectedCourierIds) ? delivery.rejectedCourierIds : [];
    const excludedIds = Array.from(new Set([...rejectedIds, ...expiredIds]));

    const pickupCoords = resolveOrderPickupCoords(delivery);
    const ranked = rankDispatchCandidates({
      pickupCoords,
      couriers: allCouriers,
      preferredCourierId: delivery.preferredCourierId || null,
      excludedCourierIds: excludedIds,
      nowMs,
      gpsMaxAgeMs: DEFAULT_GPS_MAX_AGE_MS,
    });

    const orderDisplayId = String(delivery.id || orderDocId);
    const nowIso = new Date(nowMs).toISOString();
    const timeoutSeconds = clampOfferTimeoutSeconds(delivery.offerTimeoutSeconds);
    const skipLabel = !targetStillEligible || forceReason === 'target_unavailable'
      ? 'Livreur devenu indisponible'
      : 'Délai expiré';

    const { selected: nextTarget, skippedIds: advSkippedIds } =
      ranked.candidates.length > 0
        ? await selectFirstEligibleCandidateInTx(tx, activeDb, ranked.candidates)
        : { selected: null, skippedIds: [] };

    if (nextTarget) {
      const filteredQueue = ranked.queue.filter((q) => !advSkippedIds.includes(q.courierId));
      const updatedExpiredIds = Array.from(new Set([...expiredIds, ...advSkippedIds]));
      const nextExpiresAt = nowMs + timeoutSeconds * 1000;
      const nextAttempt = Number(delivery.offerAttempt || 1) + 1;
      const statusNote = `${skipLabel} pour ${delivery.targetCourierName || currentTargetId} • Proposition transférée à ${nextTarget.name}${nextTarget.distanceKm !== null ? ` (${nextTarget.distanceKm.toFixed(1)} km)` : ''}.`;

      tx.update(deliveryRef, {
        dispatchState: 'offered',
        targetCourierId: nextTarget.courierId,
        targetCourierName: nextTarget.name,
        targetCourierDistanceKm: nextTarget.distanceKm,
        targetIsPreferred: nextTarget.isPreferred,
        candidateQueue: filteredQueue,
        rejectedCourierIds: rejectedIds,
        expiredCourierIds: updatedExpiredIds,
        offerAttempt: nextAttempt,
        offerTimeoutSeconds: timeoutSeconds,
        offerStartedAt: nowMs,
        offerExpiresAt: nextExpiresAt,
        statusNote,
        updatedAt: nowIso,
      });

      if (missionSnap?.exists) {
        tx.update(missionRef, {
          dispatchState: 'offered',
          targetCourierId: nextTarget.courierId,
          targetCourierName: nextTarget.name,
          targetCourierDistanceKm: nextTarget.distanceKm,
          targetIsPreferred: nextTarget.isPreferred,
          offerAttempt: nextAttempt,
          offerTimeoutSeconds: timeoutSeconds,
          offerStartedAt: nowMs,
          offerExpiresAt: nextExpiresAt,
          updatedAt: nowIso,
        });
      }

      const notif = buildTargetedOfferNotification({
        senderId: delivery.merchantId || 'system_dispatch',
        target: nextTarget,
        orderDisplayId,
        orderDocId,
        delivery,
        offerTimeoutSeconds: timeoutSeconds,
        nowMs,
        bundle,
      });
      tx.set(activeDb.collection('notifications').doc(notif.id), notif.data);

      return {
        success: true,
        advanced: true,
        reason: isExpired ? 'timeout' : 'target_unavailable',
        orderDocId,
        orderId: orderDisplayId,
        dispatchState: 'offered' as const,
        targetCourierId: nextTarget.courierId,
        targetCourierName: nextTarget.name,
        targetCourierDistanceKm: nextTarget.distanceKm,
        offerAttempt: nextAttempt,
        offerStartedAt: nowMs,
        offerExpiresAt: nextExpiresAt,
        candidateQueue: filteredQueue,
      };
    }

    const exhaustionReason =
      'Aucun autre livreur actif et disponible à proximité après expiration ou indisponibilité.';
    tx.update(deliveryRef, {
      dispatchState: 'exhausted',
      targetCourierId: null,
      targetCourierName: null,
      targetCourierDistanceKm: null,
      targetIsPreferred: false,
      candidateQueue: [],
      rejectedCourierIds: rejectedIds,
      expiredCourierIds: expiredIds,
      offerExpiresAt: null,
      dispatchFailureReason: exhaustionReason,
      status: 'en_attente',
      statusNote: 'Aucun livreur disponible actuellement — commande conservée en attente.',
      updatedAt: nowIso,
    });

    if (missionSnap?.exists) {
      tx.update(missionRef, {
        dispatchState: 'exhausted',
        targetCourierId: null,
        targetCourierName: null,
        targetCourierDistanceKm: null,
        targetIsPreferred: false,
        offerExpiresAt: null,
        updatedAt: nowIso,
      });
    }

    if (delivery.merchantId) {
      const notif = buildExhaustedVendorNotification({
        senderId: 'system_dispatch',
        merchantId: delivery.merchantId,
        orderDisplayId,
        orderDocId,
        reason: exhaustionReason,
        nowMs,
      });
      tx.set(activeDb.collection('notifications').doc(notif.id), notif.data);
    }

    return {
      success: true,
      advanced: true,
      reason: isExpired ? 'timeout' : 'target_unavailable',
      orderDocId,
      orderId: orderDisplayId,
      dispatchState: 'exhausted' as const,
      targetCourierId: null,
      targetCourierName: null,
      dispatchFailureReason: exhaustionReason,
      candidateQueue: [],
    };
  });
}

export async function updateCourierAvailabilityAndGps(
  activeDb: any,
  params: {
    courierUid: string;
    isAvailable?: boolean;
    status?: 'en_ligne' | 'hors_ligne';
    lat?: number;
    lng?: number;
    accuracyMeters?: number;
    locationSource?: 'browser_gps' | 'live_watch' | 'manual' | 'benin_default';
    zone?: string;
    nowMs?: number;
  }
) {
  const {
    courierUid,
    isAvailable,
    status,
    lat,
    lng,
    accuracyMeters,
    locationSource,
    zone,
    nowMs = Date.now(),
  } = params;

  const userRef = activeDb.collection('users').doc(courierUid);
  const userSnap = await userRef.get();
  if (!userSnap?.exists) {
    throw makeDispatchError(404, 'USER_NOT_FOUND', 'Profil livreur introuvable.');
  }
  const userData = userSnap.data() || {};
  const roleCheck = await resolveAndVerifyCourierRoleInTx(activeDb, null, courierUid, userData);
  if (!roleCheck.allowed) {
    throw makeDispatchError(403, 'ROLE_NOT_COURIER', 'Seul un livreur peut mettre à jour sa disponibilité.');
  }
  if (
    userData.status === 'suspendu' ||
    userData.accountStatus === 'suspendu' ||
    userData.accountStatus === 'bloque' ||
    userData.accountStatus === 'inactif'
  ) {
    throw makeDispatchError(403, 'COURIER_SUSPENDED', 'Compte livreur suspendu ou inactif.');
  }

  const nowIso = new Date(nowMs).toISOString();
  const updatePayload: Record<string, any> = {
    ...(roleCheck.shouldHealRole ? { role: 'livreur' } : {}),
    ...(roleCheck.shouldHealKyc ? { isKycVerified: true, kycStatus: 'valide' } : {}),
    updatedAt: nowIso,
  };

  const hasValidGps = isValidGpsCoordinate(lat, lng);
  const wantsStatusMutation =
    status === 'en_ligne' || status === 'hors_ligne' || typeof isAvailable === 'boolean';

  // Fetch assigned deliveries at most once when checking stale 'en_course' OR propagating live GPS
  let assignedDocs: Array<{ id: string; data: any }> = [];
  if (hasValidGps || (userData.status === 'en_course' && wantsStatusMutation)) {
    try {
      const deliveriesCol = activeDb.collection('deliveries');
      let assignedQuery: any =
        typeof deliveriesCol.where === 'function'
          ? deliveriesCol.where('courierId', '==', courierUid)
          : deliveriesCol;
      if (typeof assignedQuery?.limit === 'function') {
        assignedQuery = assignedQuery.limit(50);
      }
      const assignedSnap = await assignedQuery.get();
      const rawDocs = Array.isArray(assignedSnap?.docs) ? assignedSnap.docs : [];
      assignedDocs = rawDocs.map((docSnap: any) => ({
        id: docSnap.id,
        data: (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {},
      }));
    } catch {}
  }

  const activeAssignedDocs = assignedDocs.filter(
    (entry) =>
      getAssignedCourierIdFromOrder(entry.data) === courierUid &&
      isNonTerminalOrderStatus(entry.data.status)
  );
  const hasActiveDelivery = activeAssignedDocs.length > 0;
  let staleEnCourseReleased = false;

  if (userData.status !== 'en_course') {
    if (status === 'en_ligne' || status === 'hors_ligne') {
      updatePayload.status = status;
      updatePayload.isAvailable = isAvailable !== undefined ? Boolean(isAvailable) : status === 'en_ligne';
    } else if (typeof isAvailable === 'boolean') {
      updatePayload.isAvailable = isAvailable;
      updatePayload.status = isAvailable ? 'en_ligne' : 'hors_ligne';
    }
  } else if (wantsStatusMutation) {
    if (!hasActiveDelivery) {
      // Auto-heal phantom 'en_course' status when no active non-terminal delivery remains
      staleEnCourseReleased = true;
      if (status === 'en_ligne' || status === 'hors_ligne') {
        updatePayload.status = status;
        updatePayload.isAvailable = isAvailable !== undefined ? Boolean(isAvailable) : status === 'en_ligne';
      } else {
        updatePayload.isAvailable = Boolean(isAvailable);
        updatePayload.status = isAvailable ? 'en_ligne' : 'hors_ligne';
      }
    } else {
      updatePayload.isAvailable = false;
    }
  }

  if (hasValidGps) {
    updatePayload.locationLat = lat;
    updatePayload.locationLng = lng;
    updatePayload.gpsCoordinates = `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`;
    updatePayload.locationUpdatedAt = nowIso;
    updatePayload.locationSource = locationSource || 'browser_gps';
    if (typeof accuracyMeters === 'number' && Number.isFinite(accuracyMeters) && accuracyMeters >= 0) {
      updatePayload.locationAccuracyMeters = Math.round(accuracyMeters);
    }
  }

  if (zone && typeof zone === 'string' && zone.trim()) {
    updatePayload.locationCommune = zone.trim().slice(0, 128);
  }

  await userRef.set(updatePayload, { merge: true });

  // Propagate live courier GPS coordinates to all active non-terminal assigned deliveries
  const updatedDeliveryIds: string[] = [];
  if (hasValidGps && activeAssignedDocs.length > 0) {
    const deliveriesCol = activeDb.collection('deliveries');
    for (const entry of activeAssignedDocs) {
      await deliveriesCol.doc(entry.id).set(
        {
          courierLat: lat,
          courierLng: lng,
          courierLocationUpdatedAt: nowIso,
          updatedAt: nowIso,
        },
        { merge: true }
      ).catch(() => {});
      updatedDeliveryIds.push(entry.id);
    }
  }

  // If courier just went offline/unavailable, advance any pending offer currently waiting on them
  const nextStatus = updatePayload.status || userData.status;
  const nextIsAvailable = updatePayload.isAvailable ?? (userData.isAvailable !== false);
  const nextZone = updatePayload.locationCommune ?? userData.locationCommune;
  const statusChanged = updatePayload.status !== undefined && updatePayload.status !== userData.status;
  const availabilityChanged =
    updatePayload.isAvailable !== undefined && updatePayload.isAvailable !== (userData.isAvailable !== false);
  const zoneChanged =
    updatePayload.locationCommune !== undefined && updatePayload.locationCommune !== userData.locationCommune;

  const becameUnavailable =
    updatePayload.status === 'hors_ligne' || updatePayload.isAvailable === false;
  const advancedOrders: string[] = [];

  if (becameUnavailable) {
    try {
      const deliveriesCol = activeDb.collection('deliveries');
      let targetedQuery: any =
        typeof deliveriesCol.where === 'function'
          ? deliveriesCol.where('targetCourierId', '==', courierUid)
          : deliveriesCol;
      if (typeof targetedQuery?.limit === 'function') {
        targetedQuery = targetedQuery.limit(50);
      }
      const targetedSnap = await targetedQuery.get();
      const docs = Array.isArray(targetedSnap?.docs) ? targetedSnap.docs : [];
      for (const docSnap of docs) {
        const d = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
        if (d.status === 'en_attente' && d.targetCourierId === courierUid) {
          await advanceExpiredOrUnavailableOffer(activeDb, {
            orderDocId: docSnap.id,
            callerUid: courierUid,
            forceReason: 'target_unavailable',
            nowMs,
          }).catch(() => {});
          advancedOrders.push(docSnap.id);
        }
      }
    } catch {}
  }

  return {
    success: true,
    uid: courierUid,
    status: nextStatus,
    isAvailable: nextIsAvailable,
    zone: nextZone,
    statusChanged,
    availabilityChanged,
    zoneChanged,
    hasActiveDelivery,
    activeDeliveryCount: activeAssignedDocs.length,
    staleEnCourseReleased,
    locationLat: updatePayload.locationLat ?? userData.locationLat,
    locationLng: updatePayload.locationLng ?? userData.locationLng,
    locationUpdatedAt: updatePayload.locationUpdatedAt ?? userData.locationUpdatedAt,
    locationSource: updatePayload.locationSource ?? userData.locationSource,
    advancedOrders,
    updatedDeliveryIds,
  };
}

export async function updateCourierDeliveryStatus(
  activeDb: any,
  input: {
    orderDocId: string;
    courierUid: string;
    status: 'colis_recupere' | 'en_cours' | 'echec' | 'retourne_vendeur';
    statusNote?: string;
    returnProof?: {
      receivedByName?: string;
      returnReason?: string;
      note?: string;
    };
    nowMs?: number;
  }
) {
  const { orderDocId, courierUid, status: nextStatus } = input;
  const nowMs = typeof input.nowMs === 'number' ? input.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (!['colis_recupere', 'en_cours', 'echec', 'retourne_vendeur'].includes(nextStatus)) {
    throw makeDispatchError(
      400,
      'INVALID_STATUS',
      'Statut non autorisé. La clôture livrée doit passer par la validation OTP / POD.'
    );
  }

  const deliveryRef = activeDb.collection('deliveries').doc(orderDocId);
  const missionRef = activeDb.collection('priority_missions').doc(orderDocId);
  const courierRef = activeDb.collection('users').doc(courierUid);
  const kycRef = activeDb.collection('kyc').doc(courierUid);

  return activeDb.runTransaction(async (tx: any) => {
    const [deliverySnap, missionSnap, courierSnap] = await Promise.all([
      tx.get(deliveryRef),
      tx.get(missionRef),
      tx.get(courierRef),
    ]);

    if (!deliverySnap?.exists) {
      throw makeDispatchError(404, 'ORDER_NOT_FOUND', 'Livraison introuvable.');
    }
    if (!courierSnap?.exists) {
      throw makeDispatchError(403, 'COURIER_PROFILE_MISSING', 'Profil livreur introuvable.');
    }

    const courierData = courierSnap.data() || {};
    const roleCheck = await resolveAndVerifyCourierRoleInTx(activeDb, tx, courierUid, courierData);
    if (!roleCheck.allowed) {
      throw makeDispatchError(403, 'ROLE_NOT_COURIER', 'Action réservée au livreur assigné.');
    }
    if (courierData.status === 'suspendu' || courierData.accountStatus === 'suspendu' || courierData.accountStatus === 'bloque') {
      throw makeDispatchError(403, 'COURIER_SUSPENDED', 'Votre compte livreur est actuellement suspendu.');
    }
    const shouldHealCourierRole = roleCheck.shouldHealRole;
    const shouldHealCourierKyc = roleCheck.shouldHealKyc;
    if (!roleCheck.kycDocApproved) {
      throw makeDispatchError(403, 'KYC_REQUIRED', 'Votre dossier KYC doit être validé avant de mettre à jour une livraison.');
    }

    const delivery = deliverySnap.data() || {};
    const assignedCourierId = getAssignedCourierIdFromOrder(delivery);
    if (!assignedCourierId || assignedCourierId !== courierUid) {
      throw makeDispatchError(403, 'NOT_ASSIGNED_COURIER', 'Vous ne pouvez mettre à jour que les livraisons qui vous sont assignées.');
    }

    const currentStatus = String(delivery.status || '');
    if (currentStatus === 'livree') {
      throw makeDispatchError(409, 'ALREADY_TERMINAL', 'Cette livraison est déjà clôturée (livrée).');
    }
    if (currentStatus === 'retourne_vendeur' && nextStatus !== 'retourne_vendeur') {
      throw makeDispatchError(409, 'ALREADY_TERMINAL', 'Ce colis a déjà été retourné au vendeur.');
    }

    // Idempotent repeats (double-tap protection)
    if (
      currentStatus === nextStatus ||
      (nextStatus === 'colis_recupere' && currentStatus === 'en_cours')
    ) {
      if (shouldHealCourierKyc || shouldHealCourierRole) {
        tx.update(courierRef, {
          ...(shouldHealCourierRole ? { role: 'livreur' } : {}),
          ...(shouldHealCourierKyc ? { isKycVerified: true, kycStatus: 'valide' } : {}),
          updatedAt: nowIso,
        });
      }
      return {
        success: true,
        orderDocId,
        orderId: String(delivery.id || orderDocId),
        status: currentStatus,
        statusNote: delivery.statusNote || '',
        ...(delivery.returnProof ? { returnProof: delivery.returnProof } : {}),
        ...(delivery.returnedToVendorAt ? { returnedToVendorAt: delivery.returnedToVendorAt } : {}),
        idempotent: true,
        courierReleasedOnline: false,
      };
    }

    const allowedFrom: Record<'colis_recupere' | 'en_cours' | 'echec' | 'retourne_vendeur', string[]> = {
      colis_recupere: ['assignee', 'acceptee'],
      en_cours: ['assignee', 'acceptee', 'colis_recupere'],
      echec: ['assignee', 'acceptee', 'colis_recupere', 'en_cours'],
      retourne_vendeur: ['echec'],
    };

    if (!allowedFrom[nextStatus].includes(currentStatus)) {
      throw makeDispatchError(
        409,
        'INVALID_TRANSITION',
        `Transition impossible de « ${currentStatus} » vers « ${nextStatus} ».`
      );
    }

    // On 'echec' (or 'retourne_vendeur' if courier is still marked en_course), verify remaining active deliveries BEFORE writes
    let remainingActiveCount = 0;
    const shouldCheckRelease =
      nextStatus === 'echec' || (nextStatus === 'retourne_vendeur' && courierData.status === 'en_course');
    if (shouldCheckRelease) {
      const delivCol = activeDb.collection('deliveries');
      const activeStatuses = ['assignee', 'acceptee', 'colis_recupere', 'en_cours'];
      let rawActiveDocs: any[] = [];
      if (typeof delivCol.where === 'function') {
        const probe = delivCol.where('courierId', '==', courierUid);
        if (typeof probe.where === 'function') {
          const batches = await Promise.all(
            activeStatuses.map(async (st) => {
              const q = delivCol.where('courierId', '==', courierUid).where('status', '==', st);
              const snap =
                typeof tx.get === 'function'
                  ? await tx.get(q).catch(() => q.get())
                  : await q.get();
              return Array.isArray(snap?.docs) ? snap.docs : [];
            })
          );
          const seen = new Set<string>();
          for (const b of batches) {
            for (const docSnap of b) {
              if (!seen.has(docSnap.id)) {
                seen.add(docSnap.id);
                rawActiveDocs.push(docSnap);
              }
            }
          }
        } else {
          const snap =
            typeof tx.get === 'function'
              ? await tx.get(probe).catch(() => probe.get())
              : await probe.get();
          rawActiveDocs = Array.isArray(snap?.docs) ? snap.docs : [];
        }
      } else {
        const snap = await delivCol.get();
        rawActiveDocs = Array.isArray(snap?.docs) ? snap.docs : [];
      }

      remainingActiveCount = rawActiveDocs.filter((docSnap: any) => {
        if (docSnap.id === orderDocId) return false;
        const d = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
        return getAssignedCourierIdFromOrder(d) === courierUid && isNonTerminalOrderStatus(d.status);
      }).length;
    }

    let builtReturnProof:
      | {
          returnedAt: string;
          returnedByCourierId: string;
          returnedByCourierName: string;
          receivedByName: string;
          returnReason?: string;
          note?: string;
          confirmedByRole: 'livreur';
        }
      | undefined;

    if (nextStatus === 'retourne_vendeur') {
      const courierDisplayName = String(
        courierData.fullName || courierData.name || delivery.courierName || 'Coursier LivraLink'
      )
        .trim()
        .slice(0, 128);
      const rawRecipient = String(
        input.returnProof?.receivedByName ||
          delivery.merchantStoreName ||
          delivery.pickupLocation?.name ||
          'Boutique vendeur'
      )
        .trim()
        .slice(0, 128);
      const cleanReason =
        typeof input.returnProof?.returnReason === 'string' && input.returnProof.returnReason.trim()
          ? input.returnProof.returnReason.trim().slice(0, 120)
          : undefined;
      const cleanReturnNote =
        typeof input.returnProof?.note === 'string' && input.returnProof.note.trim()
          ? input.returnProof.note.trim().slice(0, 240)
          : undefined;

      builtReturnProof = {
        returnedAt: nowIso,
        returnedByCourierId: courierUid,
        returnedByCourierName: courierDisplayName,
        receivedByName: rawRecipient || 'Boutique vendeur',
        ...(cleanReason ? { returnReason: cleanReason } : {}),
        ...(cleanReturnNote ? { note: cleanReturnNote } : {}),
        confirmedByRole: 'livreur',
      };
    }

    const cleanNote =
      typeof input.statusNote === 'string' && input.statusNote.trim()
        ? input.statusNote.trim().slice(0, 240)
        : nextStatus === 'colis_recupere'
        ? 'Colis récupéré chez le marchand • En route vers le destinataire'
        : nextStatus === 'en_cours'
        ? 'Colis en transit vers le client'
        : nextStatus === 'retourne_vendeur'
        ? `Colis retourné au vendeur • Remis à ${builtReturnProof?.receivedByName || 'la boutique'}${builtReturnProof?.returnReason ? ` (${builtReturnProof.returnReason})` : ''}`
        : 'Incident signalé par le livreur';

    tx.update(deliveryRef, {
      status: nextStatus,
      statusNote: cleanNote,
      ...(nextStatus === 'colis_recupere' ? { pickedUpAt: nowIso } : {}),
      ...(nextStatus === 'en_cours' ? { inTransitAt: nowIso } : {}),
      ...(nextStatus === 'echec' ? { failedAt: nowIso } : {}),
      ...(nextStatus === 'retourne_vendeur' && builtReturnProof
        ? { returnProof: builtReturnProof, returnedToVendorAt: nowIso }
        : {}),
      timeline: reconcileDeliveryTimeline({
        status: nextStatus,
        existingTimeline: Array.isArray(delivery.timeline) ? delivery.timeline : [],
        statusNote: cleanNote,
        courierName: delivery.courier?.name || delivery.courierName || courierData.fullName || courierData.name,
        dispatchMode: delivery.dispatchMode,
        dispatchState: delivery.dispatchState,
        createdAt: delivery.createdAt,
        assignedAt: delivery.assignedAt,
        acceptedAt: delivery.acceptedAt,
        pickedUpAt: nextStatus === 'colis_recupere' ? nowIso : delivery.pickedUpAt,
        inTransitAt: nextStatus === 'en_cours' ? nowIso : delivery.inTransitAt,
        deliveredAt: delivery.deliveredAt,
        failedAt: nextStatus === 'echec' ? nowIso : delivery.failedAt,
        returnedToVendorAt: nextStatus === 'retourne_vendeur' ? nowIso : delivery.returnedToVendorAt,
        returnProof: builtReturnProof || delivery.returnProof,
        updatedAt: nowIso,
      }),
      updatedAt: nowIso,
    });

    if (missionSnap?.exists) {
      tx.update(missionRef, {
        status: nextStatus,
        updatedAt: nowIso,
      });
    }

    let courierReleasedOnline = false;
    if (shouldCheckRelease && remainingActiveCount === 0 && courierData.status === 'en_course') {
      courierReleasedOnline = true;
      tx.update(courierRef, {
        status: 'en_ligne',
        isAvailable: true,
        ...(shouldHealCourierRole ? { role: 'livreur' } : {}),
        ...(shouldHealCourierKyc ? { isKycVerified: true, kycStatus: 'valide' } : {}),
        updatedAt: nowIso,
      });
    } else if (nextStatus === 'echec' && remainingActiveCount === 0) {
      courierReleasedOnline = true;
      tx.update(courierRef, {
        status: 'en_ligne',
        isAvailable: true,
        ...(shouldHealCourierRole ? { role: 'livreur' } : {}),
        ...(shouldHealCourierKyc ? { isKycVerified: true, kycStatus: 'valide' } : {}),
        updatedAt: nowIso,
      });
    } else if (shouldHealCourierKyc || shouldHealCourierRole) {
      tx.update(courierRef, {
        ...(shouldHealCourierRole ? { role: 'livreur' } : {}),
        ...(shouldHealCourierKyc ? { isKycVerified: true, kycStatus: 'valide' } : {}),
        updatedAt: nowIso,
      });
    }

    if (delivery.merchantId) {
      const orderDisplayId = String(delivery.id || orderDocId);
      const notifId = `notif_status_${orderDocId}_${nextStatus}_${nowMs}`;
      const titleMap: Record<'colis_recupere' | 'en_cours' | 'echec' | 'retourne_vendeur', string> = {
        colis_recupere: 'Colis récupéré par le livreur',
        en_cours: 'Colis en cours de livraison',
        echec: 'Incident / Échec de livraison',
        retourne_vendeur: 'Colis retourné au vendeur',
      };
      tx.set(activeDb.collection('notifications').doc(notifId), {
        id: notifId,
        senderId: courierUid,
        recipientId: delivery.merchantId,
        type: 'order_status',
        title: titleMap[nextStatus],
        message: `${orderDisplayId} : ${cleanNote}`,
        orderId: orderDisplayId,
        orderDocId,
        actionView: 'vendeur_tracking',
        isRead: false,
        read: false,
        createdAt: nowMs,
        timestamp: new Date(nowMs).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      });
    }

    return {
      success: true,
      orderDocId,
      orderId: String(delivery.id || orderDocId),
      status: nextStatus,
      statusNote: cleanNote,
      ...(builtReturnProof ? { returnProof: builtReturnProof, returnedToVendorAt: nowIso } : {}),
      idempotent: false,
      courierReleasedOnline,
    };
  });
}
