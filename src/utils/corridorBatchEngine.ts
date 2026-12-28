import { BENIN_COMMUNES_COORDS, getLocationForCommune } from '../config/maps';
import type { CompatibleParcelCandidate, DeliveryOrder, TourStop } from '../types';
import {
  computeHaversineDistanceKm,
  GpsCoordinatePoint,
  isValidGpsCoordinate,
  resolveOrderPickupCoords,
} from './dispatchEngine';
import { resolveOrderPaymentBreakdown } from './paymentModes';

export const DEFAULT_MAX_PICKUP_DETOUR_KM = 2.0;
export const DEFAULT_MAX_DIRECTION_ANGLE_DEG = 45;
export const DEFAULT_NEARBY_DROPOFF_CLUSTER_KM = 1.5;
export const DEFAULT_MAX_BATCH_RADIUS_FROM_COURIER_KM = 8.0;

export const VEHICLE_DEFAULT_MAX_PARCELS: Record<string, number> = {
  moto: 4,
  tricycle: 6,
  voiture: 6,
  camionnette: 6,
};

export const VEHICLE_DEFAULT_MAX_WEIGHT_KG: Record<string, number> = {
  moto: 20,
  tricycle: 80,
  voiture: 120,
  camionnette: 300,
};

export const VEHICLE_CATEGORY_RANK: Record<string, number> = {
  moto: 1,
  tricycle: 2,
  voiture: 3,
  camionnette: 4,
};

export interface CorridorConfig {
  maxPickupDetourKm?: number;
  maxDirectionAngleDeg?: number;
  nearbyDropoffClusterKm?: number;
  maxRadiusFromCourierKm?: number;
}

export interface CorridorOrderGeometry {
  orderDocId: string;
  orderId: string;
  merchantId?: string;
  vendorName?: string;
  pickupCommune: string;
  pickupLabel: string;
  pickup: GpsCoordinatePoint;
  dropoffCommune: string;
  dropoffLabel: string;
  dropoff: GpsCoordinatePoint;
  bearingDegrees: number;
  distanceKm: number;
  itemWeightKg: number;
  vehicleCategory: 'moto' | 'tricycle' | 'voiture' | 'camionnette';
  estimatedNetEarningFCFA: number;
}

export interface CorridorCompatibilityResult {
  compatible: boolean;
  reason: string;
  score: number;
  pickupDetourKm: number;
  angleDiffDegrees: number | null;
}

export function normalizeVehicleCategoryKey(vehicle?: string | null): 'moto' | 'tricycle' | 'voiture' | 'camionnette' {
  const v = String(vehicle || '').toLowerCase();
  if (v.includes('camion') || v.includes('van') || v.includes('fourgon')) return 'camionnette';
  if (v.includes('voiture') || v.includes('auto') || v.includes('berline')) return 'voiture';
  if (v.includes('tricycle') || v.includes('triporteur')) return 'tricycle';
  return 'moto';
}

export function getDefaultMaxActiveParcelsForVehicle(vehicle?: string | null): number {
  const key = normalizeVehicleCategoryKey(vehicle);
  return VEHICLE_DEFAULT_MAX_PARCELS[key] ?? 4;
}

export function resolveCourierMaxActiveParcels(
  explicitMax: unknown,
  vehicle?: string | null
): number {
  const defaultMax = getDefaultMaxActiveParcelsForVehicle(vehicle);
  if (typeof explicitMax === 'number' && Number.isFinite(explicitMax) && explicitMax >= 1) {
    return Math.min(10, Math.max(1, Math.round(explicitMax)));
  }
  return defaultMax;
}

export function getDefaultMaxWeightKgForVehicle(vehicle?: string | null): number {
  const key = normalizeVehicleCategoryKey(vehicle);
  return VEHICLE_DEFAULT_MAX_WEIGHT_KG[key] ?? 20;
}

export function isVehicleCompatibleWithOrder(
  courierVehicle?: string | null,
  orderVehicleCategory?: string | null
): boolean {
  if (!orderVehicleCategory) return true;
  const courierRank = VEHICLE_CATEGORY_RANK[normalizeVehicleCategoryKey(courierVehicle)] ?? 1;
  const orderRank = VEHICLE_CATEGORY_RANK[normalizeVehicleCategoryKey(orderVehicleCategory)] ?? 1;
  return courierRank >= orderRank;
}

export function computeBearingDegrees(from: GpsCoordinatePoint, to: GpsCoordinatePoint): number {
  if (!isValidGpsCoordinate(from.lat, from.lng) || !isValidGpsCoordinate(to.lat, to.lng)) {
    return 0;
  }
  if (Math.abs(from.lat - to.lat) < 1e-6 && Math.abs(from.lng - to.lng) < 1e-6) {
    return 0;
  }
  const lat1 = (from.lat * Math.PI) / 180;
  const lat2 = (to.lat * Math.PI) / 180;
  const dLng = ((to.lng - from.lng) * Math.PI) / 180;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  return Math.round((((deg % 360) + 360) % 360) * 10) / 10;
}

export function angularDifferenceDegrees(a: number, b: number): number {
  const diff = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return Math.round(diff * 10) / 10;
}

export function resolveOrderDropoffCoords(
  order: Partial<DeliveryOrder> & { dropoffLocation?: any }
): GpsCoordinatePoint {
  const coords = order?.dropoffLocation?.coordinates;
  if (Array.isArray(coords) && coords.length === 2 && isValidGpsCoordinate(coords[0], coords[1])) {
    return { lat: Number(coords[0]), lng: Number(coords[1]) };
  }
  const commune = String(order?.dropoffLocation?.commune || order?.dropoffLocation?.address || '').trim();
  if (commune) {
    const loc = getLocationForCommune(commune);
    if (loc && isValidGpsCoordinate(loc.lat, loc.lng)) {
      return { lat: loc.lat, lng: loc.lng };
    }
  }
  const fallback = BENIN_COMMUNES_COORDS['Cotonou - Cadjehoun'] || BENIN_COMMUNES_COORDS['Cotonou - Haie Vive'];
  return { lat: fallback.lat, lng: fallback.lng };
}

export function extractOrderCorridorGeometry(
  orderDocId: string,
  order: Partial<DeliveryOrder> & Record<string, any>,
  estimatedNetEarningFCFA?: number
): CorridorOrderGeometry {
  const pickup = resolveOrderPickupCoords(order);
  const dropoff = resolveOrderDropoffCoords(order);
  const rawDist = Number(order.distanceKm ?? order.pricingSnapshot?.distanceKm);
  const distanceKm =
    Number.isFinite(rawDist) && rawDist > 0
      ? Math.round(rawDist * 100) / 100
      : computeHaversineDistanceKm(pickup, dropoff);
  const rawWeight = Number(order.itemWeightKg);
  const itemWeightKg = Number.isFinite(rawWeight) && rawWeight > 0 ? Math.round(rawWeight * 10) / 10 : 1;
  const earning =
    typeof estimatedNetEarningFCFA === 'number' && Number.isFinite(estimatedNetEarningFCFA)
      ? Math.round(estimatedNetEarningFCFA)
      : typeof order.remunerationSnapshot?.netCourierEarningFCFA === 'number'
      ? Math.round(order.remunerationSnapshot.netCourierEarningFCFA)
      : Math.round(Number(order.deliveryFee || 0));

  return {
    orderDocId,
    orderId: String(order.id || `#${orderDocId}`),
    merchantId: typeof order.merchantId === 'string' ? order.merchantId : undefined,
    vendorName: String(
      order.merchantStoreName || order.pickupLocation?.name || 'Boutique vendeur'
    ).trim(),
    pickupCommune: String(order.pickupLocation?.commune || 'Cotonou').trim(),
    pickupLabel: String(order.pickupLocation?.name || order.pickupLocation?.commune || 'Point de retrait').trim(),
    pickup,
    dropoffCommune: String(order.dropoffLocation?.commune || 'Cotonou').trim(),
    dropoffLabel: String(order.dropoffLocation?.commune || 'Destination').trim(),
    dropoff,
    bearingDegrees: computeBearingDegrees(pickup, dropoff),
    distanceKm: Number.isFinite(distanceKm) ? distanceKm : 0,
    itemWeightKg,
    vehicleCategory: normalizeVehicleCategoryKey(order.vehicleCategory),
    estimatedNetEarningFCFA: Math.max(0, earning),
  };
}

export function evaluateParcelCorridorCompatibility(params: {
  candidate: CorridorOrderGeometry;
  anchorOrders: CorridorOrderGeometry[];
  courierCoords?: GpsCoordinatePoint | null;
  courierVehicle?: string | null;
  maxActiveParcels?: number;
  maxWeightKg?: number;
  config?: CorridorConfig;
}): CorridorCompatibilityResult {
  const {
    candidate,
    anchorOrders,
    courierCoords,
    courierVehicle,
    config,
  } = params;

  const maxPickupDetourKm = config?.maxPickupDetourKm ?? DEFAULT_MAX_PICKUP_DETOUR_KM;
  const maxDirectionAngleDeg = config?.maxDirectionAngleDeg ?? DEFAULT_MAX_DIRECTION_ANGLE_DEG;
  const nearbyDropoffClusterKm = config?.nearbyDropoffClusterKm ?? DEFAULT_NEARBY_DROPOFF_CLUSTER_KM;
  const maxRadiusFromCourierKm = config?.maxRadiusFromCourierKm ?? DEFAULT_MAX_BATCH_RADIUS_FROM_COURIER_KM;
  const maxActiveParcels = params.maxActiveParcels ?? getDefaultMaxActiveParcelsForVehicle(courierVehicle);
  const maxWeightKg = params.maxWeightKg ?? getDefaultMaxWeightKgForVehicle(courierVehicle);

  if (!isVehicleCompatibleWithOrder(courierVehicle, candidate.vehicleCategory)) {
    return {
      compatible: false,
      reason: `Véhicule insuffisant pour ce colis (${candidate.vehicleCategory}).`,
      score: 0,
      pickupDetourKm: Infinity,
      angleDiffDegrees: null,
    };
  }

  if (anchorOrders.length >= maxActiveParcels) {
    return {
      compatible: false,
      reason: `Capacité maximale atteinte (${maxActiveParcels} colis).`,
      score: 0,
      pickupDetourKm: Infinity,
      angleDiffDegrees: null,
    };
  }

  const currentWeight = anchorOrders.reduce((sum, o) => sum + (Number.isFinite(o.itemWeightKg) ? o.itemWeightKg : 0), 0);
  if (currentWeight + candidate.itemWeightKg > maxWeightKg) {
    return {
      compatible: false,
      reason: `Poids cumulé dépassé (${(currentWeight + candidate.itemWeightKg).toFixed(1)} kg / ${maxWeightKg} kg).`,
      score: 0,
      pickupDetourKm: Infinity,
      angleDiffDegrees: null,
    };
  }

  if (anchorOrders.length === 0) {
    const hasCourierGps = Boolean(
      courierCoords && isValidGpsCoordinate(courierCoords.lat, courierCoords.lng)
    );
    const pickupDist = hasCourierGps
      ? computeHaversineDistanceKm(courierCoords!, candidate.pickup)
      : 0;
    if (hasCourierGps && Number.isFinite(pickupDist) && pickupDist > maxRadiusFromCourierKm) {
      return {
        compatible: false,
        reason: `Point de retrait trop éloigné (${pickupDist.toFixed(1)} km > ${maxRadiusFromCourierKm} km).`,
        score: 0,
        pickupDetourKm: pickupDist,
        angleDiffDegrees: null,
      };
    }
    const score = hasCourierGps
      ? Math.max(10, Math.round(100 - (Number.isFinite(pickupDist) ? pickupDist * 8 : 0)))
      : 50;
    return {
      compatible: true,
      reason: hasCourierGps
        ? 'Premier colis disponible dans votre zone'
        : 'Premier colis disponible (position GPS non renseignée, distance non vérifiée)',
      score,
      pickupDetourKm: Number.isFinite(pickupDist) ? pickupDist : 0,
      angleDiffDegrees: null,
    };
  }

  const primaryAnchor = anchorOrders[0];
  const primaryPickupDist = computeHaversineDistanceKm(primaryAnchor.pickup, candidate.pickup);
  const pickupDists = anchorOrders.map((a) => computeHaversineDistanceKm(a.pickup, candidate.pickup));
  const minPickupDist = Math.min(...pickupDists);
  const maxAnchorPickupDist = Math.max(...pickupDists);
  if (
    !Number.isFinite(primaryPickupDist) ||
    !Number.isFinite(minPickupDist) ||
    primaryPickupDist > maxPickupDetourKm ||
    minPickupDist > maxPickupDetourKm
  ) {
    const reportedDist = Number.isFinite(primaryPickupDist) && primaryPickupDist > maxPickupDetourKm
      ? primaryPickupDist
      : minPickupDist;
    return {
      compatible: false,
      reason: `Retrait éloigné de la tournée (${Number.isFinite(reportedDist) ? reportedDist.toFixed(1) : '?'} km > ${maxPickupDetourKm} km).`,
      score: 0,
      pickupDetourKm: reportedDist,
      angleDiffDegrees: null,
    };
  }

  const sameDropoffCluster = anchorOrders.some(
    (a) => computeHaversineDistanceKm(a.dropoff, candidate.dropoff) <= nearbyDropoffClusterKm
  );
  // Compare against ALL existing anchors (not just nearest) to prevent transitive zigzag drift (e.g. 0° -> 40° -> 80°).
  const angleDiffs = anchorOrders.map((a) => angularDifferenceDegrees(a.bearingDegrees, candidate.bearingDegrees));
  const worstAngleDiff = Math.max(...angleDiffs);

  const isVeryShortLeg =
    candidate.distanceKm <= 0.8 &&
    anchorOrders.some((a) => computeHaversineDistanceKm(a.dropoff, candidate.dropoff) <= maxPickupDetourKm);

  if (!sameDropoffCluster && !isVeryShortLeg && worstAngleDiff > maxDirectionAngleDeg) {
    return {
      compatible: false,
      reason: `Direction incompatible avec la tournée (${worstAngleDiff.toFixed(0)}° > ${maxDirectionAngleDeg}°).`,
      score: 0,
      pickupDetourKm: maxAnchorPickupDist,
      angleDiffDegrees: worstAngleDiff,
    };
  }

  const pickupPenalty = Math.max(minPickupDist, primaryPickupDist * 0.8) * 22;
  const anglePenalty = sameDropoffCluster ? 0 : worstAngleDiff * 0.8;
  const score = Math.max(10, Math.min(100, Math.round(100 - pickupPenalty - anglePenalty)));

  const reason = sameDropoffCluster
    ? `Zone de livraison voisine • retrait à ${minPickupDist.toFixed(1)} km`
    : `Même axe (${worstAngleDiff.toFixed(0)}°) • retrait à ${minPickupDist.toFixed(1)} km`;

  return {
    compatible: true,
    reason,
    score,
    pickupDetourKm: Math.round(minPickupDist * 100) / 100,
    angleDiffDegrees: Math.round(worstAngleDiff * 10) / 10,
  };
}

export function validateBatchCorridorCompatibility(params: {
  orders: CorridorOrderGeometry[];
  courierCoords?: GpsCoordinatePoint | null;
  courierVehicle?: string | null;
  maxActiveParcels?: number;
  maxWeightKg?: number;
  config?: CorridorConfig;
}): {
  ok: boolean;
  code?: 'CAPACITY_EXCEEDED' | 'WEIGHT_EXCEEDED' | 'VEHICLE_INCOMPATIBLE' | 'CORRIDOR_INCOMPATIBLE';
  reason?: string;
  offendingOrderDocIds: string[];
} {
  const { orders, courierVehicle, config } = params;
  const maxActiveParcels = params.maxActiveParcels ?? getDefaultMaxActiveParcelsForVehicle(courierVehicle);
  const maxWeightKg = params.maxWeightKg ?? getDefaultMaxWeightKgForVehicle(courierVehicle);

  if (orders.length > maxActiveParcels) {
    return {
      ok: false,
      code: 'CAPACITY_EXCEEDED',
      reason: `Capacité maximale dépassée (${orders.length} colis demandés, maximum ${maxActiveParcels} pour votre véhicule).`,
      offendingOrderDocIds: orders.slice(maxActiveParcels).map((o) => o.orderDocId),
    };
  }

  const totalWeight = orders.reduce((s, o) => s + (Number.isFinite(o.itemWeightKg) ? o.itemWeightKg : 0), 0);
  if (totalWeight > maxWeightKg) {
    return {
      ok: false,
      code: 'WEIGHT_EXCEEDED',
      reason: `Poids total dépassé (${totalWeight.toFixed(1)} kg > ${maxWeightKg} kg).`,
      offendingOrderDocIds: orders.map((o) => o.orderDocId),
    };
  }

  const incompatibleVehicle = orders.filter((o) => !isVehicleCompatibleWithOrder(courierVehicle, o.vehicleCategory));
  if (incompatibleVehicle.length > 0) {
    return {
      ok: false,
      code: 'VEHICLE_INCOMPATIBLE',
      reason: 'Un ou plusieurs colis exigent un véhicule de catégorie supérieure.',
      offendingOrderDocIds: incompatibleVehicle.map((o) => o.orderDocId),
    };
  }

  if (orders.length <= 1) {
    return { ok: true, offendingOrderDocIds: [] };
  }

  const anchor = orders[0];
  const accepted: CorridorOrderGeometry[] = [anchor];
  for (let i = 1; i < orders.length; i += 1) {
    const candidate = orders[i];
    const check = evaluateParcelCorridorCompatibility({
      candidate,
      anchorOrders: accepted,
      courierCoords: params.courierCoords,
      courierVehicle,
      maxActiveParcels,
      maxWeightKg,
      config,
    });
    if (!check.compatible) {
      return {
        ok: false,
        code: 'CORRIDOR_INCOMPATIBLE',
        reason: `${candidate.orderId} : ${check.reason}`,
        offendingOrderDocIds: [candidate.orderDocId],
      };
    }
    accepted.push(candidate);
  }

  return { ok: true, offendingOrderDocIds: [] };
}

/**
 * Precedence-constrained nearest-neighbor ordering:
 * - Pickups first (nearest from courier position), followed by dropoffs in nearest-neighbor order.
 * - Guarantees every parcel's pickup appears strictly before its dropoff.
 */
export function buildOrderedTourStops(
  orders: CorridorOrderGeometry[],
  courierCoords?: GpsCoordinatePoint | null
): { stops: TourStop[]; totalDistanceKm: number } {
  if (orders.length === 0) {
    return { stops: [], totalDistanceKm: 0 };
  }

  let currentPos: GpsCoordinatePoint =
    courierCoords && isValidGpsCoordinate(courierCoords.lat, courierCoords.lng)
      ? courierCoords
      : orders[0].pickup;

  const remainingPickups = [...orders];
  const orderedStops: TourStop[] = [];
  let totalDistanceKm = 0;

  while (remainingPickups.length > 0) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remainingPickups.length; i += 1) {
      const d = computeHaversineDistanceKm(currentPos, remainingPickups[i].pickup);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const picked = remainingPickups.splice(bestIdx, 1)[0];
    if (orderedStops.length > 0 || (courierCoords && isValidGpsCoordinate(courierCoords.lat, courierCoords.lng))) {
      totalDistanceKm += Number.isFinite(bestDist) ? bestDist : 0;
    }
    orderedStops.push({
      orderDocId: picked.orderDocId,
      orderId: picked.orderId,
      kind: 'pickup',
      sequence: orderedStops.length + 1,
      commune: picked.pickupCommune,
      label: picked.pickupLabel,
      lat: picked.pickup.lat,
      lng: picked.pickup.lng,
      vendorId: picked.merchantId,
      vendorName: picked.vendorName,
    });
    currentPos = picked.pickup;
  }

  const remainingDropoffs = [...orders];
  while (remainingDropoffs.length > 0) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remainingDropoffs.length; i += 1) {
      const d = computeHaversineDistanceKm(currentPos, remainingDropoffs[i].dropoff);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const dropped = remainingDropoffs.splice(bestIdx, 1)[0];
    totalDistanceKm += Number.isFinite(bestDist) ? bestDist : 0;
    orderedStops.push({
      orderDocId: dropped.orderDocId,
      orderId: dropped.orderId,
      kind: 'dropoff',
      sequence: orderedStops.length + 1,
      commune: dropped.dropoffCommune,
      label: dropped.dropoffLabel,
      lat: dropped.dropoff.lat,
      lng: dropped.dropoff.lng,
      vendorId: dropped.merchantId,
      vendorName: dropped.vendorName,
    });
    currentPos = dropped.dropoff;
  }

  return {
    stops: orderedStops,
    totalDistanceKm: Math.round(totalDistanceKm * 100) / 100,
  };
}

export function estimateTourBatchSummary(
  orders: CorridorOrderGeometry[],
  courierCoords?: GpsCoordinatePoint | null
) {
  const { stops, totalDistanceKm } = buildOrderedTourStops(orders, courierCoords);
  const vendorIds = new Set(
    orders.map((o) => (o.merchantId || o.vendorName || o.orderDocId).trim()).filter(Boolean)
  );
  const totalWeightKg = Math.round(
    orders.reduce((sum, o) => sum + (Number.isFinite(o.itemWeightKg) ? o.itemWeightKg : 0), 0) * 10
  ) / 10;
  const totalEstimatedEarningFCFA = Math.round(
    orders.reduce((sum, o) => sum + (Number.isFinite(o.estimatedNetEarningFCFA) ? o.estimatedNetEarningFCFA : 0), 0)
  );

  return {
    parcelCount: orders.length,
    vendorCount: vendorIds.size,
    totalWeightKg,
    totalDistanceKm,
    totalEstimatedEarningFCFA,
    stops,
  };
}

/**
 * Strips all client PII (phone, name, exact dropoff street address/details, OTP, POD)
 * before exposing unassigned corridor-compatible parcels to a KYC-verified courier.
 */
export function sanitizeOrderForCompatibleDiscovery(params: {
  geometry: CorridorOrderGeometry;
  rawOrder: Record<string, any>;
  pickupDistanceFromCourierKm: number | null;
  isTargetedToCaller: boolean;
  compatibility: CorridorCompatibilityResult;
}): CompatibleParcelCandidate {
  const { geometry, rawOrder, pickupDistanceFromCourierKm, isTargetedToCaller, compatibility } = params;
  const deliveryTypeRaw = String(rawOrder.deliveryType || 'standard');
  const deliveryType: 'standard' | 'express' | 'urgent' =
    deliveryTypeRaw === 'urgent' || deliveryTypeRaw === 'express' ? deliveryTypeRaw : 'standard';
  const formatRaw = String(rawOrder.itemFormat || 'M');
  const itemFormat: 'S' | 'M' | 'L' | 'XL' =
    formatRaw === 'S' || formatRaw === 'L' || formatRaw === 'XL' ? formatRaw : 'M';

  return {
    orderDocId: geometry.orderDocId,
    orderId: geometry.orderId,
    merchantId: geometry.merchantId || '',
    vendorName: geometry.vendorName || 'Boutique vendeur',
    pickupCommune: geometry.pickupCommune,
    pickupLabel: geometry.pickupLabel,
    pickupLat: geometry.pickup.lat,
    pickupLng: geometry.pickup.lng,
    dropoffCommune: geometry.dropoffCommune,
    dropoffLat: geometry.dropoff.lat,
    dropoffLng: geometry.dropoff.lng,
    distanceKm: geometry.distanceKm,
    pickupDistanceFromCourierKm:
      pickupDistanceFromCourierKm !== null && Number.isFinite(pickupDistanceFromCourierKm)
        ? Math.round(pickupDistanceFromCourierKm * 100) / 100
        : null,
    bearingDegrees: geometry.bearingDegrees,
    deliveryType,
    vehicleCategory: geometry.vehicleCategory,
    itemFormat,
    itemWeightKg: geometry.itemWeightKg,
    isFragile: Boolean(rawOrder.isFragile),
    hasCOD: resolveOrderPaymentBreakdown(rawOrder).cashToCollectByCourierFCFA > 0,
    deliveryFeeFCFA: Math.round(Number(rawOrder.deliveryFee || 0)),
    estimatedNetEarningFCFA: geometry.estimatedNetEarningFCFA,
    isTargetedToCaller,
    compatibleWithActiveTour: compatibility.compatible,
    compatibilityScore: compatibility.score,
    compatibilityReason: compatibility.reason,
    createdAt: typeof rawOrder.createdAt === 'string' ? rawOrder.createdAt : undefined,
  };
}
