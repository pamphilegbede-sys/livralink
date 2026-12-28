import { DeliveryOrder, Merchant, Courier, KYCUserRequest } from '../types';
import { reconcileDeliveryTimeline } from './deliveryStatusSync';

export interface FirestoreUserRecord {
  uid?: string;
  id?: string;
  email?: string;
  fullName?: string;
  phone?: string;
  role?: 'vendeur' | 'livreur' | 'admin' | 'client' | string;
  storeName?: string;
  storeCommune?: string;
  storeAddress?: string;
  vehicleType?: string;
  gpsCoordinates?: string;
  locationCommune?: string;
  locationAddress?: string;
  locationLat?: number;
  locationLng?: number;
  locationUpdatedAt?: any;
  locationSource?: string;
  locationAccuracyMeters?: number;
  isAvailable?: boolean;
  isKycVerified?: boolean;
  kycStatus?: string;
  status?: string;
  walletBalanceFCFA?: number;
  vendorWalletBalanceFCFA?: number;
  courierWalletBalanceFCFA?: number;
  legacyWalletBalanceFCFA?: number;
  legacyWalletFrozen?: boolean;
  channel?: 'WhatsApp' | 'Instagram' | 'TikTok' | 'E-commerce';
  createdAt?: any;
  updatedAt?: any;
}

const BENIN_TIME_ZONE = 'Africa/Porto-Novo';

const toBeninDayKey = (date: Date): string => {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BENIN_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
};

export const normalizeDateString = (value: any): string => {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '';
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(trimmed)) {
      return trimmed;
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
    return trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
    return '';
  }
  if (typeof value?.toDate === 'function') {
    try {
      const d = value.toDate();
      if (d instanceof Date && !Number.isNaN(d.getTime())) {
        return d.toISOString();
      }
    } catch {}
  }
  if (typeof value?._seconds === 'number') {
    return new Date(value._seconds * 1000).toISOString();
  }
  if (typeof value?.seconds === 'number') {
    return new Date(value.seconds * 1000).toISOString();
  }
  return '';
};

export const formatShortDateFr = (isoOrDate?: string): string => {
  if (!isoOrDate) return 'Date non renseignée';
  const trimmed = String(isoOrDate).trim();
  if (!trimmed) return 'Date non renseignée';
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return parsed.toLocaleDateString('fr-FR', {
    timeZone: BENIN_TIME_ZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
};

export const isSameDayIso = (isoOrDate?: string, referenceDate: Date | string = new Date()): boolean => {
  if (!isoOrDate) return false;
  const trimmed = String(isoOrDate).trim();
  if (!trimmed || /^\d{1,2}:\d{2}(:\d{2})?$/.test(trimmed)) return false;
  const parsed = new Date(trimmed);
  const refParsed = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  if (Number.isNaN(parsed.getTime()) || Number.isNaN(refParsed.getTime())) return false;
  return toBeninDayKey(parsed) === toBeninDayKey(refParsed);
};

export const mapFirestoreUserToMerchant = (data: FirestoreUserRecord, docId: string): Merchant => {
  const uid = (data.uid || docId || '').trim();
  const fullName = (data.fullName || data.email?.split('@')[0] || 'Vendeur LivraLink').trim();
  const storeName = (data.storeName || `Boutique ${fullName}`).trim();
  const normalizedStatus: Merchant['status'] =
    data.status === 'suspendu'
      ? 'suspendu'
      : data.status === 'en_attente_kyc'
      ? 'en_attente_kyc'
      : 'actif';

  return {
    id: uid,
    storeName,
    managerName: fullName,
    phone: (data.phone || '').trim() || 'Non renseigné',
    email: (data.email || '').trim().toLowerCase(),
    commune: (data.storeCommune || data.locationCommune || 'Cotonou').trim(),
    address: (data.storeAddress || data.locationAddress || '').trim(),
    channel: data.channel || 'WhatsApp',
    totalOrders: 0,
    totalVolumeFCFA: 0,
    rating: 5.0,
    status: normalizedStatus,
    isVerified: Boolean(data.isKycVerified || data.kycStatus === 'valide'),
    vendorWalletBalanceFCFA:
      typeof data.vendorWalletBalanceFCFA === 'number' && Number.isFinite(data.vendorWalletBalanceFCFA)
        ? data.vendorWalletBalanceFCFA
        : 0,
    legacyWalletBalanceFCFA:
      typeof data.legacyWalletBalanceFCFA === 'number' && Number.isFinite(data.legacyWalletBalanceFCFA)
        ? data.legacyWalletBalanceFCFA
        : typeof data.walletBalanceFCFA === 'number' && Number.isFinite(data.walletBalanceFCFA)
        ? data.walletBalanceFCFA
        : 0,
    legacyWalletFrozen: Boolean(data.legacyWalletFrozen),
    createdAt: normalizeDateString(data.createdAt),
  };
};

export const mapFirestoreUserToCourier = (data: FirestoreUserRecord, docId: string): Courier => {
  const uid = (data.uid || docId || '').trim();
  const fullName = (data.fullName || data.email?.split('@')[0] || 'Livreur LivraLink').trim();
  const initials =
    fullName
      .split(' ')
      .map((n) => n[0])
      .filter(Boolean)
      .join('')
      .toUpperCase()
      .substring(0, 2) || 'CR';
  const isAccredited = Boolean(data.isKycVerified || data.kycStatus === 'valide');
  const status: Courier['status'] =
    data.status === 'suspendu'
      ? 'suspendu'
      : data.status === 'en_course'
      ? 'en_course'
      : data.status === 'en_ligne'
      ? 'en_ligne'
      : isAccredited
      ? 'en_ligne'
      : 'hors_ligne';

  return {
    id: uid,
    name: fullName,
    phone: (data.phone || '').trim(),
    email: (data.email || '').trim().toLowerCase(),
    avatarInitials: initials,
    rating: 5.0,
    totalDeliveries: 0,
    vehicle: (data.vehicleType || 'Moto 125cc').trim(),
    vehiclePlate: '',
    zone: (data.locationCommune || 'Cotonou & Alentours').trim(),
    distanceKm: 1.0,
    etaMinutes: 8,
    status,
    isAvailable: data.isAvailable !== false && status === 'en_ligne',
    courierWalletBalanceFCFA:
      typeof data.courierWalletBalanceFCFA === 'number' && Number.isFinite(data.courierWalletBalanceFCFA)
        ? data.courierWalletBalanceFCFA
        : 0,
    ...(typeof data.vendorWalletBalanceFCFA === 'number' && Number.isFinite(data.vendorWalletBalanceFCFA)
      ? { vendorWalletBalanceFCFA: data.vendorWalletBalanceFCFA }
      : {}),
    legacyWalletBalanceFCFA:
      typeof data.legacyWalletBalanceFCFA === 'number' && Number.isFinite(data.legacyWalletBalanceFCFA)
        ? data.legacyWalletBalanceFCFA
        : typeof data.walletBalanceFCFA === 'number' && Number.isFinite(data.walletBalanceFCFA)
        ? data.walletBalanceFCFA
        : 0,
    legacyWalletFrozen: Boolean(data.legacyWalletFrozen),
    priceFCFA: 2000,
    commissionFCFA: 0,
    netEarningFCFA: 2000,
    badge: isAccredited ? 'Livreur Vérifié KYC' : 'Nouveau Livreur',
    isKycVerified: isAccredited,
    kycStatus: (data.kycStatus as Courier['kycStatus']) || (isAccredited ? 'valide' : 'non_soumis'),
    locationLat: typeof data.locationLat === 'number' && Number.isFinite(data.locationLat) ? data.locationLat : undefined,
    locationLng: typeof data.locationLng === 'number' && Number.isFinite(data.locationLng) ? data.locationLng : undefined,
    locationUpdatedAt: normalizeDateString(data.locationUpdatedAt) || undefined,
    locationSource: typeof data.locationSource === 'string' ? data.locationSource : undefined,
    locationAccuracyMeters: typeof data.locationAccuracyMeters === 'number' && Number.isFinite(data.locationAccuracyMeters) ? data.locationAccuracyMeters : undefined,
    createdAt: normalizeDateString(data.createdAt),
  };
};

export const mapFirestoreDeliveryToOrder = (data: any, docId: string): DeliveryOrder => {
  const id = data.id || data.orderId || docId;
  const createdIso = normalizeDateString(data.createdAt);
  const clientName = data.clientName || 'Client';
  const cod = typeof data.itemValueCOD === 'number' ? data.itemValueCOD : 0;
  const fee = typeof data.deliveryFee === 'number' ? data.deliveryFee : 0;

  return {
    id,
    firestoreDocId: docId || undefined,
    clientName,
    clientPhone: data.clientPhone || '',
    clientNote: data.clientNote || '',
    isClientVerified: Boolean(data.clientPhone),
    channel: data.channel || 'WhatsApp',
    pickupLocation: data.pickupLocation || {
      name: data.merchantStoreName || 'Boutique Vendeur',
      address: 'Cotonou, Bénin',
      commune: 'Cotonou - Haie Vive',
    },
    dropoffLocation: data.dropoffLocation || {
      name: clientName,
      address: 'Cotonou, Bénin',
      commune: 'Cotonou - Centre',
    },
    itemDescription: data.itemDescription || 'Colis',
    itemWeightKg: typeof data.itemWeightKg === 'number' ? data.itemWeightKg : 1,
    itemFormat: data.itemFormat || 'M',
    isFragile: Boolean(data.isFragile),
    itemValueCOD: cod,
    deliveryFee: fee,
    totalCustomerPayable: typeof data.totalCustomerPayable === 'number' ? data.totalCustomerPayable : cod + fee,
    pricingSnapshot: data.pricingSnapshot,
    remunerationSnapshot: data.remunerationSnapshot,
    commissionSnapshot: data.commissionSnapshot,
    ...(typeof data.commissionApplied === 'boolean' ? { commissionApplied: data.commissionApplied } : {}),
    ...(typeof data.commissionAmountFCFA === 'number' ? { commissionAmountFCFA: data.commissionAmountFCFA } : {}),
    ...(typeof data.commissionRatePercent === 'number' ? { commissionRatePercent: data.commissionRatePercent } : {}),
    ...(typeof data.commissionEnabled === 'boolean' ? { commissionEnabled: data.commissionEnabled } : {}),
    ...(typeof data.walletCreditApplied === 'boolean' ? { walletCreditApplied: data.walletCreditApplied } : {}),
    ...(typeof data.walletCreditAmountFCFA === 'number' ? { walletCreditAmountFCFA: data.walletCreditAmountFCFA } : {}),
    ...(data.deliveredAt !== undefined ? { deliveredAt: data.deliveredAt } : {}),
    courier: data.courier || (data.courierId ? {
      id: data.courierId,
      name: data.courierName || 'Coursier LivraLink',
      phone: '',
      avatarInitials: (data.courierName || 'CL').slice(0, 2).toUpperCase(),
      rating: 5.0,
      totalDeliveries: 0,
      vehicle: 'Moto',
      zone: 'Cotonou',
      distanceKm: 1,
      etaMinutes: 10,
      status: 'en_course',
      priceFCFA: fee,
      commissionFCFA: Number(data.commissionSnapshot?.platformCommissionFCFA ?? data.commissionAmountFCFA ?? data.remunerationSnapshot?.platformCommissionFCFA ?? 0),
      netEarningFCFA: Number(data.remunerationSnapshot?.netCourierEarningFCFA ?? fee),
    } : undefined),
    courierId: data.courierId || data.courier?.id || undefined,
    courierName: data.courierName || data.courier?.name || undefined,
    assignedAt: normalizeDateString(data.assignedAt) || undefined,
    ...(data.acceptedAt !== undefined ? { acceptedAt: normalizeDateString(data.acceptedAt) || undefined } : {}),
    ...(data.pickedUpAt !== undefined ? { pickedUpAt: normalizeDateString(data.pickedUpAt) || undefined } : {}),
    ...(data.inTransitAt !== undefined ? { inTransitAt: normalizeDateString(data.inTransitAt) || undefined } : {}),
    ...(data.updatedAt !== undefined ? { updatedAt: normalizeDateString(data.updatedAt) || undefined } : {}),
    status: data.status || 'en_attente',
    statusNote: data.statusNote || '',
    createdAt: createdIso,
    estimatedArrival: data.estimatedArrival || 'Dans ~20 min',
    otpCode: typeof data.otpCode === 'string' && data.otpCode.trim() ? data.otpCode.trim() : undefined,
    merchantId: data.merchantId,
    merchantEmail: data.merchantEmail,
    merchantStoreName: data.merchantStoreName || data.pickupLocation?.name,
    timeline: reconcileDeliveryTimeline({
      status: data.status || 'en_attente',
      existingTimeline: Array.isArray(data.timeline) ? data.timeline : [],
      statusNote: data.statusNote || '',
      courierName: data.courier?.name || data.courierName,
      dispatchMode:
        data.dispatchMode === 'direct'
          ? 'direct'
          : data.dispatchMode === 'open'
          ? 'open'
          : data.dispatchMode === 'auto'
          ? 'auto'
          : undefined,
      dispatchState: data.dispatchState || undefined,
      createdAt: data.createdAt,
      assignedAt: data.assignedAt,
      acceptedAt: data.acceptedAt,
      pickedUpAt: data.pickedUpAt,
      inTransitAt: data.inTransitAt,
      deliveredAt: data.deliveredAt,
      failedAt: data.failedAt,
      returnedToVendorAt: data.returnedToVendorAt,
      returnProof: data.returnProof,
      updatedAt: data.updatedAt,
    }),
    podData: data.podData || data.pod,
    ...(data.returnProof ? { returnProof: data.returnProof } : {}),
    ...(data.returnedToVendorAt ? { returnedToVendorAt: normalizeDateString(data.returnedToVendorAt) } : {}),
    ...(data.failedAt ? { failedAt: normalizeDateString(data.failedAt) } : {}),
    courierLat: typeof data.courierLat === 'number' ? data.courierLat : undefined,
    courierLng: typeof data.courierLng === 'number' ? data.courierLng : undefined,
    courierLocationUpdatedAt: normalizeDateString(data.courierLocationUpdatedAt) || undefined,
    dispatchMode:
      data.dispatchMode === 'direct'
        ? 'direct'
        : data.dispatchMode === 'open'
        ? 'open'
        : data.dispatchMode === 'auto'
        ? 'auto'
        : undefined,
    dispatchState: data.dispatchState || undefined,
    preferredCourierId: data.preferredCourierId ?? undefined,
    preferredCourierName: data.preferredCourierName ?? undefined,
    targetCourierId: data.targetCourierId ?? undefined,
    targetCourierName: data.targetCourierName ?? undefined,
    targetCourierDistanceKm: typeof data.targetCourierDistanceKm === 'number' ? data.targetCourierDistanceKm : undefined,
    targetIsPreferred: typeof data.targetIsPreferred === 'boolean' ? data.targetIsPreferred : undefined,
    candidateQueue: Array.isArray(data.candidateQueue) ? data.candidateQueue : undefined,
    rejectedCourierIds: Array.isArray(data.rejectedCourierIds) ? data.rejectedCourierIds : undefined,
    expiredCourierIds: Array.isArray(data.expiredCourierIds) ? data.expiredCourierIds : undefined,
    offerAttempt: typeof data.offerAttempt === 'number' ? data.offerAttempt : undefined,
    offerTimeoutSeconds: typeof data.offerTimeoutSeconds === 'number' ? data.offerTimeoutSeconds : undefined,
    offerStartedAt: typeof data.offerStartedAt === 'number' ? data.offerStartedAt : undefined,
    offerExpiresAt: typeof data.offerExpiresAt === 'number' ? data.offerExpiresAt : undefined,
    dispatchFailureReason: typeof data.dispatchFailureReason === 'string' ? data.dispatchFailureReason : undefined,
  };
};

export const doesOrderBelongToMerchant = (order: DeliveryOrder, merchant: Merchant): boolean => {
  if (order.merchantId) {
    return Boolean(merchant.id && order.merchantId === merchant.id);
  }
  if (
    order.merchantEmail &&
    merchant.email &&
    order.merchantEmail.toLowerCase().trim() === merchant.email.toLowerCase().trim()
  ) {
    return true;
  }
  return false;
};

export const enrichMerchantsWithDeliveries = (
  merchants: Merchant[],
  deliveries: DeliveryOrder[]
): Merchant[] => {
  return merchants.map((m) => {
    const owned = deliveries.filter((d) => doesOrderBelongToMerchant(d, m));
    const totalOrders = owned.length;
    const totalVolumeFCFA = owned.reduce((sum, d) => sum + (d.itemValueCOD || 0), 0);
    return {
      ...m,
      totalOrders,
      totalVolumeFCFA,
    };
  });
};

export interface MerchantReportSummary {
  merchant: Merchant;
  totalOrders: number;
  deliveredOrders: number;
  pendingOrders: number;
  failedOrders: number;
  /** Chiffre d'affaires COD des commandes effectivement livrées (status === 'livree'). */
  totalVolumeCOD: number;
  /** Frais de livraison des commandes effectivement livrées (status === 'livree'). */
  totalDeliveryFees: number;
  /** Volume COD cumulé de toutes les commandes (y compris en attente, en cours et échecs). */
  allOrdersVolumeCOD: number;
  /** Frais de livraison cumulés de toutes les commandes (y compris en attente, en cours et échecs). */
  allOrdersDeliveryFees: number;
  registeredToday: boolean;
}

export const buildMerchantReportSummaries = (
  merchants: Merchant[],
  deliveries: DeliveryOrder[],
  referenceDate: Date | string = new Date()
): MerchantReportSummary[] => {
  return merchants
    .map((merchant) => {
      const owned = deliveries.filter((d) => doesOrderBelongToMerchant(d, merchant));
      const delivered = owned.filter((d) => d.status === 'livree');
      const deliveredOrders = delivered.length;
      const failedOrders = owned.filter((d) => d.status === 'echec').length;
      const pendingOrders = owned.length - deliveredOrders - failedOrders;
      const totalVolumeCOD = delivered.reduce((sum, d) => sum + (d.itemValueCOD || 0), 0);
      const totalDeliveryFees = delivered.reduce((sum, d) => sum + (d.deliveryFee || 0), 0);
      const allOrdersVolumeCOD = owned.reduce((sum, d) => sum + (d.itemValueCOD || 0), 0);
      const allOrdersDeliveryFees = owned.reduce((sum, d) => sum + (d.deliveryFee || 0), 0);
      return {
        merchant,
        totalOrders: owned.length,
        deliveredOrders,
        pendingOrders,
        failedOrders,
        totalVolumeCOD,
        totalDeliveryFees,
        allOrdersVolumeCOD,
        allOrdersDeliveryFees,
        registeredToday: isSameDayIso(merchant.createdAt, referenceDate),
      };
    })
    .sort((a, b) => {
      const timeA = a.merchant.createdAt ? new Date(a.merchant.createdAt).getTime() : 0;
      const timeB = b.merchant.createdAt ? new Date(b.merchant.createdAt).getTime() : 0;
      return (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA);
    });
};

export const mergeRemoteUsersIntoAdminLists = (params: {
  remoteUsers: FirestoreUserRecord[];
  existingMerchants: Merchant[];
  existingCouriers: Courier[];
  deliveries: DeliveryOrder[];
}): { merchants: Merchant[]; couriers: Courier[] } => {
  const { remoteUsers, existingMerchants, existingCouriers, deliveries } = params;

  const merchantMap = new Map<string, Merchant>();
  const courierMap = new Map<string, Courier>();

  const findExistingMerchantKey = (uid: string, email: string): string | undefined => {
    for (const [k, m] of merchantMap.entries()) {
      if (m.id === uid || (email && m.email?.toLowerCase().trim() === email)) {
        return k;
      }
    }
    return undefined;
  };

  const findExistingCourierKey = (uid: string, email: string): string | undefined => {
    for (const [k, c] of courierMap.entries()) {
      if (c.id === uid || (email && c.email?.toLowerCase().trim() === email)) {
        return k;
      }
    }
    return undefined;
  };

  existingMerchants.forEach((m) => {
    const key = m.id ? `id:${m.id}` : `email:${(m.email || '').toLowerCase().trim()}`;
    merchantMap.set(key, m);
  });
  existingCouriers.forEach((c) => {
    const key = c.id ? `id:${c.id}` : `email:${(c.email || '').toLowerCase().trim()}`;
    courierMap.set(key, c);
  });

  remoteUsers.forEach((u) => {
    const uid = (u.uid || u.id || '').trim();
    if (!uid) return;
    const role = (u.role || 'vendeur').toLowerCase().trim();
    const normEmail = (u.email || '').toLowerCase().trim();

    if (role === 'vendeur') {
      const mapped = mapFirestoreUserToMerchant(u, uid);
      const existingKey = findExistingMerchantKey(uid, normEmail);
      const prev = existingKey ? merchantMap.get(existingKey) : undefined;
      if (existingKey) merchantMap.delete(existingKey);
      merchantMap.set(`id:${uid}`, {
        ...(prev || {}),
        ...mapped,
        createdAt: mapped.createdAt || prev?.createdAt || '',
        isVerified: prev?.isVerified || mapped.isVerified,
        preferredRateDiscountPercent: prev?.preferredRateDiscountPercent ?? 0,
        vendorWalletBalanceFCFA:
          typeof u.vendorWalletBalanceFCFA === 'number' && Number.isFinite(u.vendorWalletBalanceFCFA)
            ? mapped.vendorWalletBalanceFCFA
            : (prev?.vendorWalletBalanceFCFA ?? mapped.vendorWalletBalanceFCFA ?? 0),
        legacyWalletBalanceFCFA:
          typeof u.legacyWalletBalanceFCFA === 'number' || typeof u.walletBalanceFCFA === 'number'
            ? mapped.legacyWalletBalanceFCFA
            : (prev?.legacyWalletBalanceFCFA ?? mapped.legacyWalletBalanceFCFA ?? 0),
        legacyWalletFrozen: Boolean(
          u.legacyWalletFrozen !== undefined ? u.legacyWalletFrozen : prev?.legacyWalletFrozen
        ),
        status: u.status === 'suspendu' ? 'suspendu' : prev?.status === 'suspendu' && !u.status ? 'suspendu' : mapped.status,
      });
    } else if (role === 'livreur') {
      const mapped = mapFirestoreUserToCourier(u, uid);
      const existingKey = findExistingCourierKey(uid, normEmail);
      const prev = existingKey ? courierMap.get(existingKey) : undefined;
      if (existingKey) courierMap.delete(existingKey);
      const { walletBalanceFCFA: _ignoredLegacyPrev, ...cleanPrev } = prev || {};
      courierMap.set(`id:${uid}`, {
        ...cleanPrev,
        ...mapped,
        createdAt: mapped.createdAt || prev?.createdAt || '',
        courierWalletBalanceFCFA:
          typeof u.courierWalletBalanceFCFA === 'number' && Number.isFinite(u.courierWalletBalanceFCFA)
            ? mapped.courierWalletBalanceFCFA
            : (prev?.courierWalletBalanceFCFA ?? mapped.courierWalletBalanceFCFA ?? 0),
        legacyWalletBalanceFCFA:
          typeof u.legacyWalletBalanceFCFA === 'number' || typeof u.walletBalanceFCFA === 'number'
            ? mapped.legacyWalletBalanceFCFA
            : (prev?.legacyWalletBalanceFCFA ?? mapped.legacyWalletBalanceFCFA ?? 0),
        legacyWalletFrozen: Boolean(
          u.legacyWalletFrozen !== undefined ? u.legacyWalletFrozen : prev?.legacyWalletFrozen
        ),
        totalDeliveries: prev?.totalDeliveries ?? mapped.totalDeliveries,
        isKycVerified: Boolean(prev?.isKycVerified || mapped.isKycVerified),
      });
    }
  });

  const mergedMerchants = enrichMerchantsWithDeliveries(Array.from(merchantMap.values()), deliveries).sort((a, b) => {
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA);
  });

  const mergedCouriers = Array.from(courierMap.values()).sort((a, b) => {
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA);
  });

  return { merchants: mergedMerchants, couriers: mergedCouriers };
};

const KYC_SLOT_DEFS: Array<{
  slotKey: 'idFront' | 'idBack' | 'drivingLicenseFront' | 'drivingLicenseBack';
  docType: 'id_front' | 'id_back' | 'driving_license_front' | 'driving_license_back';
  label: string;
  shortLabel: string;
  optional: boolean;
}> = [
  {
    slotKey: 'idFront',
    docType: 'id_front',
    label: "Recto de la pièce d'identité",
    shortLabel: 'Recto pièce',
    optional: false,
  },
  {
    slotKey: 'idBack',
    docType: 'id_back',
    label: "Verso de la pièce d'identité",
    shortLabel: 'Verso pièce',
    optional: false,
  },
  {
    slotKey: 'drivingLicenseFront',
    docType: 'driving_license_front',
    label: 'Permis de conduire — Recto (facultatif)',
    shortLabel: 'Permis recto',
    optional: true,
  },
  {
    slotKey: 'drivingLicenseBack',
    docType: 'driving_license_back',
    label: 'Permis de conduire — Verso (facultatif)',
    shortLabel: 'Permis verso',
    optional: true,
  },
];

const parseKycUploadedMeta = (
  raw: any,
  slotKey: 'idFront' | 'idBack' | 'drivingLicenseFront' | 'drivingLicenseBack' | 'drivingLicense',
  fallbackDocType: 'id_front' | 'id_back' | 'driving_license_front' | 'driving_license_back' | 'driving_license'
) => {
  if (!raw || typeof raw !== 'object') return undefined;
  const storagePath = typeof raw.storagePath === 'string' ? raw.storagePath.trim() : '';
  if (!storagePath) return undefined;
  const uploaded = raw.uploaded !== false;
  return {
    uploaded,
    storagePath,
    docType: (typeof raw.docType === 'string' && raw.docType.trim() ? raw.docType.trim() : fallbackDocType) as any,
    fileName: typeof raw.fileName === 'string' && raw.fileName.trim()
      ? raw.fileName.trim()
      : storagePath.split('/').pop() || `${slotKey}.bin`,
    originalFileName: typeof raw.originalFileName === 'string' && raw.originalFileName.trim()
      ? raw.originalFileName.trim()
      : undefined,
    mimeType: typeof raw.mimeType === 'string' ? raw.mimeType.trim() : '',
    size: typeof raw.size === 'number' && Number.isFinite(raw.size) ? raw.size : undefined,
    uploadedAt: normalizeDateString(raw.uploadedAt) || '',
    uploadedBy: typeof raw.uploadedBy === 'string' ? raw.uploadedBy.trim() : '',
  };
};

export interface NormalizedKycSlotEntry {
  slotKey: 'idFront' | 'idBack' | 'drivingLicenseFront' | 'drivingLicenseBack';
  docType: 'id_front' | 'id_back' | 'driving_license_front' | 'driving_license_back';
  label: string;
  shortLabel: string;
  optional: boolean;
  uploaded: boolean;
  meta?: NonNullable<KYCUserRequest['documents']['idFront']>;
}

export const getKycDocumentSlots = (kyc?: Partial<KYCUserRequest> | null): NormalizedKycSlotEntry[] => {
  const docs = (kyc?.documents || {}) as KYCUserRequest['documents'];
  const isCip = String(kyc?.idType || '').trim().toUpperCase() === 'CIP';

  return KYC_SLOT_DEFS.reduce<NormalizedKycSlotEntry[]>((acc, def) => {
    const meta =
      docs[def.slotKey] ||
      (def.slotKey === 'drivingLicenseFront' ? docs.drivingLicense : undefined);
    const isUploaded = Boolean(
      meta && meta.uploaded !== false && typeof meta.storagePath === 'string' && meta.storagePath.trim().length > 0
    );

    if (isCip && def.slotKey === 'idBack') {
      if (!isUploaded) {
        return acc;
      }
      acc.push({
        slotKey: def.slotKey,
        docType: def.docType,
        label: 'Verso complémentaire (facultatif)',
        shortLabel: 'Verso (opt.)',
        optional: true,
        uploaded: true,
        meta,
      });
      return acc;
    }

    acc.push({
      slotKey: def.slotKey,
      docType: def.docType,
      label: isCip && def.slotKey === 'idFront' ? 'Face unique du CIP' : def.label,
      shortLabel: isCip && def.slotKey === 'idFront' ? 'Face CIP' : def.shortLabel,
      optional: def.optional,
      uploaded: isUploaded,
      meta: isUploaded ? meta : undefined,
    });
    return acc;
  }, []);
};

const normalizeKycAiAnalysis = (raw: any): KYCUserRequest['aiAnalysis'] => {
  if (!raw || typeof raw !== 'object') return undefined;
  const rawStatus = typeof raw.status === 'string' ? raw.status.trim() : 'not_started';
  const status =
    rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'processing' || rawStatus === 'not_started'
      ? rawStatus
      : rawStatus === 'pending'
      ? 'processing'
      : 'not_started';

  return {
    ...raw,
    status,
    provider: raw.provider === 'gemini' ? 'gemini' : 'gemini',
    analyzedAt: raw.analyzedAt ? normalizeDateString(raw.analyzedAt) : undefined,
    startedAt: raw.startedAt ? normalizeDateString(raw.startedAt) : undefined,
    crossChecks: Array.isArray(raw.crossChecks) ? raw.crossChecks : undefined,
    warnings: Array.isArray(raw.warnings) ? raw.warnings : undefined,
    issues: Array.isArray(raw.issues) ? raw.issues : undefined,
    recommendations: Array.isArray(raw.recommendations) ? raw.recommendations : undefined,
  };
};

export const mapFirestoreKycToRequest = (data: any, docId: string): KYCUserRequest => {
  const fullName = String(data.fullName || 'Livreur LivraLink').trim();
  const nameParts = fullName.split(/\s+/).filter(Boolean);
  const derivedLastName = nameParts.length > 0 ? nameParts[0] : '';
  const derivedFirstName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : '';

  const rawDocs = data.documents && typeof data.documents === 'object' ? data.documents : {};
  const idFront = parseKycUploadedMeta(rawDocs.idFront, 'idFront', 'id_front');
  const idBack = parseKycUploadedMeta(rawDocs.idBack, 'idBack', 'id_back');
  const drivingLicenseFront = parseKycUploadedMeta(rawDocs.drivingLicenseFront, 'drivingLicenseFront', 'driving_license_front');
  const drivingLicenseBack = parseKycUploadedMeta(rawDocs.drivingLicenseBack, 'drivingLicenseBack', 'driving_license_back');
  const legacyDrivingLicense = !drivingLicenseFront
    ? parseKycUploadedMeta(rawDocs.drivingLicense, 'drivingLicense', 'driving_license')
    : undefined;

  const legacyPath = typeof data.documentStoragePath === 'string' ? data.documentStoragePath.trim() : '';
  const legacyUrl = typeof (data.documentPhotoUrl || data.cniUrl) === 'string' ? String(data.documentPhotoUrl || data.cniUrl).trim() : '';

  return {
    id: data.id || docId,
    courierId: data.courierId || data.userId || docId,
    lastName: data.lastName || derivedLastName,
    firstName: data.firstName || derivedFirstName,
    fullName,
    phone: data.phone || '',
    email: data.email || '',
    role: data.role === 'marchand' ? 'marchand' : 'coursier',
    vehicleType: data.vehicleType || 'Moto 125cc',
    vehiclePlate: data.vehiclePlate || '',
    idType: data.idType || undefined,
    npi: data.npi || '',
    idNumber: data.idNumber || '',
    ifuNumber: data.ifuNumber || '',
    operatingZone: data.operatingZone || data.zone || 'Cotonou',
    documents: {
      ...(idFront ? { idFront } : {}),
      ...(idBack ? { idBack } : {}),
      ...(drivingLicenseFront ? { drivingLicenseFront } : {}),
      ...(drivingLicenseBack ? { drivingLicenseBack } : {}),
      ...(legacyDrivingLicense ? { drivingLicense: legacyDrivingLicense } : {}),
      cni: Boolean(
        idFront?.uploaded ||
          idBack?.uploaded ||
          rawDocs.cni === true ||
          legacyUrl ||
          legacyPath
      ),
      permis: Boolean(
        drivingLicenseFront?.uploaded ||
          drivingLicenseBack?.uploaded ||
          legacyDrivingLicense?.uploaded ||
          rawDocs.permis === true ||
          data.permisUrl
      ),
    },
    status: data.status || 'en_attente',
    submittedAt: normalizeDateString(data.submittedAt || data.createdAt),
    rejectionReason: data.rejectionReason,
    documentPhotoUrl: legacyUrl || undefined,
    documentStoragePath: legacyPath || idFront?.storagePath || '',
    documentMimeType: data.documentMimeType || idFront?.mimeType || '',
    documentFileName: data.documentFileName || idFront?.originalFileName || idFront?.fileName || '',
    aiAnalysis: normalizeKycAiAnalysis(data.aiAnalysis),
  };
};
