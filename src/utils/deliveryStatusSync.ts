import type { Courier, DeliveryOrder, DeliveryStatus, CourierSettings } from '../types';
import type { UserProfile } from '../firebase/authService';

export interface CompletePodResponsePayload {
  success?: boolean;
  error?: string;
  statusNote?: string;
  podData?: DeliveryOrder['podData'];
  remunerationSnapshot?: DeliveryOrder['remunerationSnapshot'];
  commissionSnapshot?: DeliveryOrder['commissionSnapshot'];
  commissionApplied?: boolean;
  commissionAmountFCFA?: number;
  commissionRatePercent?: number;
  commissionEnabled?: boolean;
  walletCreditApplied?: boolean;
  walletCreditAmountFCFA?: number;
  walletBalanceAfterFCFA?: number;
  courierWalletBalanceAfterFCFA?: number;
  courierReleasedOnline?: boolean;
  deliveredAt?: number;
}

export function parseOrderTimeMs(value: unknown): number {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (typeof (value as any)?.toDate === 'function') {
    try {
      const d = (value as any).toDate();
      if (d instanceof Date && !Number.isNaN(d.getTime())) return d.getTime();
    } catch {}
  }
  if (typeof (value as any)?._seconds === 'number') {
    return (value as any)._seconds * 1000;
  }
  if (typeof (value as any)?.seconds === 'number') {
    return (value as any).seconds * 1000;
  }
  return 0;
}

export function formatTimelineClockFr(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(trimmed) || trimmed === 'Maintenant') {
      return trimmed;
    }
  }
  const ms = parseOrderTimeMs(value);
  if (ms <= 0) return undefined;
  try {
    return new Intl.DateTimeFormat('fr-FR', {
      timeZone: 'Africa/Porto-Novo',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }
}

export interface ReconcileTimelineInput {
  status: DeliveryStatus;
  existingTimeline?: DeliveryOrder['timeline'];
  statusNote?: string;
  courierName?: string;
  dispatchMode?: DeliveryOrder['dispatchMode'];
  dispatchState?: DeliveryOrder['dispatchState'];
  createdAt?: unknown;
  assignedAt?: unknown;
  acceptedAt?: unknown;
  pickedUpAt?: unknown;
  inTransitAt?: unknown;
  deliveredAt?: unknown;
  failedAt?: unknown;
  returnedToVendorAt?: unknown;
  returnProof?: DeliveryOrder['returnProof'];
  updatedAt?: unknown;
}

export function reconcileDeliveryTimeline(
  input: ReconcileTimelineInput
): DeliveryOrder['timeline'] {
  const {
    status,
    existingTimeline = [],
    statusNote,
    courierName,
    dispatchMode,
    dispatchState,
    createdAt,
    assignedAt,
    acceptedAt,
    pickedUpAt,
    inTransitAt,
    deliveredAt,
    failedAt,
    returnedToVendorAt,
    returnProof,
    updatedAt,
  } = input;

  const byStep = new Map<number, DeliveryOrder['timeline'][number]>();
  for (const step of existingTimeline || []) {
    if (step && typeof step.stepNumber === 'number') {
      byStep.set(step.stepNumber, step);
    }
  }

  const hasCourier = Boolean(courierName && courierName.trim());
  const isOpenBroadcast = dispatchMode === 'open' || dispatchState === 'open';
  const createdTs = byStep.get(1)?.timestamp || formatTimelineClockFr(createdAt) || 'Maintenant';
  const assignedTs =
    formatTimelineClockFr(assignedAt) ||
    formatTimelineClockFr(acceptedAt) ||
    (status !== 'en_attente' ? byStep.get(2)?.timestamp || formatTimelineClockFr(updatedAt) : byStep.get(2)?.timestamp);
  const acceptedTs =
    formatTimelineClockFr(acceptedAt) ||
    formatTimelineClockFr(assignedAt) ||
    (['acceptee', 'colis_recupere', 'en_cours', 'livree', 'echec', 'retourne_vendeur'].includes(status)
      ? byStep.get(3)?.timestamp || formatTimelineClockFr(updatedAt)
      : undefined);
  const pickedUpTs =
    formatTimelineClockFr(pickedUpAt) ||
    (['colis_recupere', 'en_cours', 'livree'].includes(status)
      ? byStep.get(4)?.timestamp || formatTimelineClockFr(updatedAt)
      : undefined);
  const inTransitTs =
    formatTimelineClockFr(inTransitAt) ||
    (['en_cours', 'livree'].includes(status)
      ? byStep.get(5)?.timestamp || formatTimelineClockFr(updatedAt)
      : undefined);
  const deliveredTs =
    formatTimelineClockFr(deliveredAt) ||
    (status === 'livree' ? byStep.get(6)?.timestamp || formatTimelineClockFr(updatedAt) : undefined);
  const failedTs =
    formatTimelineClockFr(failedAt) ||
    (['echec', 'retourne_vendeur'].includes(status)
      ? byStep.get(7)?.timestamp || formatTimelineClockFr(updatedAt)
      : undefined);
  const returnedTs =
    formatTimelineClockFr(returnedToVendorAt) ||
    formatTimelineClockFr(returnProof?.returnedAt) ||
    (status === 'retourne_vendeur' ? byStep.get(8)?.timestamp || formatTimelineClockFr(updatedAt) : undefined);

  const step1: DeliveryOrder['timeline'][number] = {
    id: byStep.get(1)?.id || 't1',
    stepNumber: 1,
    title: byStep.get(1)?.title || 'Commande créée',
    description: byStep.get(1)?.description || 'Enregistrée avec succès (tarif certifié serveur)',
    timestamp: createdTs,
    status: 'completed',
  };

  const step2Status: DeliveryOrder['timeline'][number]['status'] = 'completed';
  const step2: DeliveryOrder['timeline'][number] = {
    id: byStep.get(2)?.id || 't2',
    stepNumber: 2,
    title: hasCourier
      ? 'Livreur assigné'
      : isOpenBroadcast
      ? 'Diffusion ouverte aux livreurs'
      : 'Attribution intelligente GPS',
    description: hasCourier
      ? `Attribuée à ${courierName!.trim()}`
      : isOpenBroadcast
      ? 'Diffusée simultanément à tous les livreurs vérifiés en ligne'
      : 'Recherche du livreur préféré ou du coursier actif le plus proche du point de collecte',
    ...(assignedTs || createdTs ? { timestamp: assignedTs || createdTs } : {}),
    status: step2Status,
  };

  let step3Status: DeliveryOrder['timeline'][number]['status'] = 'active';
  let step3Title = hasCourier ? 'Mission acceptée' : isOpenBroadcast ? 'En attente d’acceptation' : 'Proposition séquentielle en cours';
  let step3Desc = hasCourier
    ? 'En attente de prise en charge du colis'
    : isOpenBroadcast
    ? 'Le premier livreur vérifié qui accepte prend la course'
    : 'En attente de réponse du livreur ciblé';

  const isAcceptedAssignee = status === 'assignee' && Boolean(acceptedAt);

  if (status === 'assignee' && !isAcceptedAssignee) {
    step3Status = 'active';
    step3Title = 'Mission assignée';
    step3Desc = hasCourier
      ? `Assignée à ${courierName!.trim()} • En attente de récupération du colis`
      : 'En attente de récupération du colis';
  } else if (
    isAcceptedAssignee ||
    ['acceptee', 'colis_recupere', 'en_cours', 'livree', 'echec', 'retourne_vendeur'].includes(status)
  ) {
    step3Status = 'completed';
    step3Title = 'Mission acceptée';
    step3Desc = hasCourier
      ? `Prise en charge par ${courierName!.trim()}`
      : byStep.get(3)?.description || 'Livreur en route vers le point de retrait';
  }

  const step3: DeliveryOrder['timeline'][number] = {
    id: byStep.get(3)?.id || 't3',
    stepNumber: 3,
    title: step3Title,
    description: step3Desc,
    ...(acceptedTs ? { timestamp: acceptedTs } : {}),
    status: step3Status,
  };

  const pickupCompleted =
    ['colis_recupere', 'en_cours', 'livree'].includes(status) ||
    (['echec', 'retourne_vendeur'].includes(status) && Boolean(pickedUpAt || byStep.get(4)?.status === 'completed'));
  const step4Status: DeliveryOrder['timeline'][number]['status'] = pickupCompleted
    ? 'completed'
    : status === 'acceptee' || isAcceptedAssignee
    ? 'active'
    : 'pending';
  const step4: DeliveryOrder['timeline'][number] = {
    id: byStep.get(4)?.id || 't4',
    stepNumber: 4,
    title: 'Colis récupéré',
    description: pickupCompleted
      ? (status === 'colis_recupere' && statusNote) || 'Colis récupéré chez le marchand'
      : 'Point de collecte boutique',
    ...(pickedUpTs ? { timestamp: pickedUpTs } : {}),
    status: step4Status,
  };

  const transitCompleted = status === 'en_cours' || status === 'livree';
  const step5Status: DeliveryOrder['timeline'][number]['status'] = transitCompleted
    ? 'completed'
    : status === 'colis_recupere'
    ? 'active'
    : 'pending';
  const step5: DeliveryOrder['timeline'][number] = {
    id: byStep.get(5)?.id || 't5',
    stepNumber: 5,
    title: 'En cours de livraison',
    description: transitCompleted
      ? (status === 'en_cours' && statusNote) || 'Colis en transit vers le client'
      : 'En transit vers client',
    ...(inTransitTs ? { timestamp: inTransitTs } : {}),
    status: step5Status,
  };

  const step6Status: DeliveryOrder['timeline'][number]['status'] =
    status === 'livree' ? 'completed' : status === 'en_cours' ? 'active' : 'pending';
  const step6: DeliveryOrder['timeline'][number] = {
    id: byStep.get(6)?.id || 't6',
    stepNumber: 6,
    title: status === 'livree' ? 'Livrée (POD certifiée)' : 'Preuve de livraison (POD)',
    description:
      status === 'livree'
        ? statusNote || 'Livraison confirmée et certifiée par le serveur (OTP + Signature)'
        : 'Validation obligatoire : Code OTP + Photo en direct + Signature tactile',
    ...(deliveredTs ? { timestamp: deliveredTs } : {}),
    status: step6Status,
  };

  const steps: DeliveryOrder['timeline'] = [step1, step2, step3, step4, step5, step6];

  if (status === 'echec' || status === 'retourne_vendeur') {
    steps.push({
      id: byStep.get(7)?.id || 't7',
      stepNumber: 7,
      title: 'Échec documenté',
      description:
        (status === 'echec' && statusNote) ||
        byStep.get(7)?.description ||
        'Incident / échec de livraison signalé par le livreur',
      ...(failedTs ? { timestamp: failedTs } : {}),
      status: status === 'echec' ? 'failed' : 'completed',
    });
  }

  if (status === 'retourne_vendeur') {
    const recipient = returnProof?.receivedByName ? `Remis à ${returnProof.receivedByName}` : 'Colis restitué à la boutique';
    const reasonSuffix = returnProof?.returnReason ? ` (${returnProof.returnReason})` : '';
    steps.push({
      id: byStep.get(8)?.id || 't8',
      stepNumber: 8,
      title: 'Retourné au vendeur',
      description: statusNote || `${recipient}${reasonSuffix}`,
      ...(returnedTs ? { timestamp: returnedTs } : {}),
      status: 'completed',
    });
  }

  return steps;
}

export function buildUpdatedStatusTimeline(
  timeline: DeliveryOrder['timeline'],
  newStatus: DeliveryStatus
): DeliveryOrder['timeline'] {
  return reconcileDeliveryTimeline({
    status: newStatus,
    existingTimeline: timeline,
    updatedAt: Date.now(),
  });
}

const DELIVERY_STATUS_RANK: Record<DeliveryStatus, number> = {
  en_attente: 0,
  assignee: 1,
  acceptee: 2,
  colis_recupere: 3,
  en_cours: 4,
  echec: 5,
  livree: 6,
  retourne_vendeur: 6,
};

export function getOrderFreshnessMs(ord?: Partial<DeliveryOrder> | null): number {
  if (!ord) return 0;
  return Math.max(
    parseOrderTimeMs((ord as any).updatedAt),
    parseOrderTimeMs(ord.returnedToVendorAt),
    parseOrderTimeMs(ord.failedAt),
    parseOrderTimeMs(ord.deliveredAt),
    parseOrderTimeMs((ord as any).inTransitAt),
    parseOrderTimeMs((ord as any).pickedUpAt),
    parseOrderTimeMs((ord as any).acceptedAt),
    parseOrderTimeMs(ord.assignedAt),
    parseOrderTimeMs(ord.courierLocationUpdatedAt),
    parseOrderTimeMs(ord.createdAt)
  );
}

export function mergeDeliveryRecords(
  prevOrd: DeliveryOrder | undefined,
  nextOrd: DeliveryOrder
): DeliveryOrder {
  if (!prevOrd) {
    return {
      ...nextOrd,
      timeline: reconcileDeliveryTimeline({
        status: nextOrd.status,
        existingTimeline: nextOrd.timeline,
        statusNote: nextOrd.statusNote,
        courierName: nextOrd.courier?.name || nextOrd.courierName,
        dispatchMode: nextOrd.dispatchMode,
        dispatchState: nextOrd.dispatchState,
        createdAt: nextOrd.createdAt,
        assignedAt: nextOrd.assignedAt,
        acceptedAt: (nextOrd as any).acceptedAt,
        pickedUpAt: (nextOrd as any).pickedUpAt,
        inTransitAt: (nextOrd as any).inTransitAt,
        deliveredAt: nextOrd.deliveredAt,
        failedAt: nextOrd.failedAt,
        returnedToVendorAt: nextOrd.returnedToVendorAt,
        returnProof: nextOrd.returnProof,
        updatedAt: (nextOrd as any).updatedAt,
      }),
    };
  }

  const prevRank = DELIVERY_STATUS_RANK[prevOrd.status] ?? 0;
  const nextRank = DELIVERY_STATUS_RANK[nextOrd.status] ?? 0;
  const prevMs = getOrderFreshnessMs(prevOrd);
  const nextMs = getOrderFreshnessMs(nextOrd);

  const prevIsTerminal = prevOrd.status === 'livree' || prevOrd.status === 'retourne_vendeur';
  const nextIsTerminal = nextOrd.status === 'livree' || nextOrd.status === 'retourne_vendeur';

  // Protect terminal states and fresher status from being overwritten by a stale companion doc (e.g. priority_missions)
  const keepPrevStatus =
    (prevIsTerminal && !nextIsTerminal) ||
    (!prevIsTerminal && !nextIsTerminal && prevRank > nextRank && prevMs >= nextMs);

  const resolvedStatus = keepPrevStatus ? prevOrd.status : nextOrd.status;
  const resolvedStatusNote = keepPrevStatus
    ? prevOrd.statusNote || nextOrd.statusNote
    : nextOrd.statusNote || prevOrd.statusNote;

  const merged: DeliveryOrder = {
    ...prevOrd,
    ...nextOrd,
    status: resolvedStatus,
    statusNote: resolvedStatusNote,
    ...(prevOrd.courier && !nextOrd.courier ? { courier: prevOrd.courier } : {}),
    ...(prevOrd.courierId && !nextOrd.courierId ? { courierId: prevOrd.courierId } : {}),
    ...(prevOrd.courierName && !nextOrd.courierName ? { courierName: prevOrd.courierName } : {}),
    ...(prevOrd.podData && !nextOrd.podData ? { podData: prevOrd.podData } : {}),
    ...(prevOrd.returnProof && !nextOrd.returnProof ? { returnProof: prevOrd.returnProof } : {}),
    ...(prevOrd.otpCode && !nextOrd.otpCode ? { otpCode: prevOrd.otpCode } : {}),
    ...(prevMs > nextMs && typeof prevOrd.courierLat === 'number' && typeof prevOrd.courierLng === 'number'
      ? {
          courierLat: prevOrd.courierLat,
          courierLng: prevOrd.courierLng,
          courierLocationUpdatedAt: prevOrd.courierLocationUpdatedAt,
        }
      : {}),
  };

  merged.timeline = reconcileDeliveryTimeline({
    status: merged.status,
    existingTimeline: nextOrd.timeline?.length ? nextOrd.timeline : prevOrd.timeline,
    statusNote: merged.statusNote,
    courierName: merged.courier?.name || merged.courierName,
    dispatchMode: merged.dispatchMode,
    dispatchState: merged.dispatchState,
    createdAt: merged.createdAt,
    assignedAt: merged.assignedAt,
    acceptedAt: (merged as any).acceptedAt,
    pickedUpAt: (merged as any).pickedUpAt,
    inTransitAt: (merged as any).inTransitAt,
    deliveredAt: merged.deliveredAt,
    failedAt: merged.failedAt,
    returnedToVendorAt: merged.returnedToVendorAt,
    returnProof: merged.returnProof,
    updatedAt: (merged as any).updatedAt,
  });

  return merged;
}

export function syncSelectedDeliveryWithList(
  currentSelected: DeliveryOrder | null,
  nextDeliveries: DeliveryOrder[]
): DeliveryOrder | null {
  if (!currentSelected || !Array.isArray(nextDeliveries) || nextDeliveries.length === 0) {
    return currentSelected;
  }
  const normId = currentSelected.id.replace(/^#/, '');
  const match = nextDeliveries.find(
    (d) =>
      d.id === currentSelected.id ||
      d.id.replace(/^#/, '') === normId ||
      (currentSelected.firestoreDocId && d.firestoreDocId === currentSelected.firestoreDocId)
  );
  if (!match) return currentSelected;

  const unchanged =
    match.status === currentSelected.status &&
    match.statusNote === currentSelected.statusNote &&
    match.courierId === currentSelected.courierId &&
    match.courierName === currentSelected.courierName &&
    match.targetCourierId === currentSelected.targetCourierId &&
    match.dispatchState === currentSelected.dispatchState &&
    match.courierLat === currentSelected.courierLat &&
    match.courierLng === currentSelected.courierLng &&
    match.courierLocationUpdatedAt === currentSelected.courierLocationUpdatedAt &&
    match.offerExpiresAt === currentSelected.offerExpiresAt &&
    match.otpCode === currentSelected.otpCode &&
    match.deliveredAt === currentSelected.deliveredAt &&
    match.failedAt === currentSelected.failedAt &&
    match.returnedToVendorAt === currentSelected.returnedToVendorAt &&
    (match as any).updatedAt === (currentSelected as any).updatedAt &&
    match.timeline.length === currentSelected.timeline.length &&
    match.timeline.every((s, idx) => {
      const prev = currentSelected.timeline[idx];
      return prev && prev.status === s.status && prev.title === s.title && prev.timestamp === s.timestamp;
    }) &&
    Boolean(match.podData) === Boolean(currentSelected.podData) &&
    Boolean(match.returnProof) === Boolean(currentSelected.returnProof);

  return unchanged ? currentSelected : match;
}

export function applyStatusPatchToOrder(
  ord: DeliveryOrder,
  newStatus: DeliveryStatus,
  note?: string,
  serverPodData?: CompletePodResponsePayload,
  returnProof?: DeliveryOrder['returnProof']
): DeliveryOrder {
  const nowIso = new Date().toISOString();
  const nextStatusNote = serverPodData?.statusNote || note || `Statut mis à jour : ${newStatus}`;
  const updatedTimeline = reconcileDeliveryTimeline({
    status: newStatus,
    existingTimeline: ord.timeline,
    statusNote: nextStatusNote,
    courierName: ord.courier?.name || ord.courierName,
    dispatchMode: ord.dispatchMode,
    dispatchState: ord.dispatchState,
    createdAt: ord.createdAt,
    assignedAt: ord.assignedAt,
    acceptedAt: (ord as any).acceptedAt,
    pickedUpAt: newStatus === 'colis_recupere' ? nowIso : (ord as any).pickedUpAt,
    inTransitAt: newStatus === 'en_cours' ? nowIso : (ord as any).inTransitAt,
    deliveredAt: serverPodData?.deliveredAt ?? (newStatus === 'livree' ? nowIso : ord.deliveredAt),
    failedAt: newStatus === 'echec' ? nowIso : ord.failedAt,
    returnedToVendorAt:
      newStatus === 'retourne_vendeur' ? returnProof?.returnedAt || nowIso : ord.returnedToVendorAt,
    returnProof: returnProof || ord.returnProof,
    updatedAt: nowIso,
  });
  const serverPatch: Partial<DeliveryOrder> = serverPodData
    ? {
        ...(serverPodData.statusNote ? { statusNote: serverPodData.statusNote } : {}),
        ...(serverPodData.podData ? { podData: serverPodData.podData } : {}),
        ...(serverPodData.remunerationSnapshot ? { remunerationSnapshot: serverPodData.remunerationSnapshot } : {}),
        ...(serverPodData.commissionSnapshot ? { commissionSnapshot: serverPodData.commissionSnapshot } : {}),
        ...(typeof serverPodData.commissionApplied === 'boolean'
          ? { commissionApplied: serverPodData.commissionApplied }
          : {}),
        ...(typeof serverPodData.commissionAmountFCFA === 'number'
          ? { commissionAmountFCFA: serverPodData.commissionAmountFCFA }
          : {}),
        ...(typeof serverPodData.commissionRatePercent === 'number'
          ? { commissionRatePercent: serverPodData.commissionRatePercent }
          : {}),
        ...(typeof serverPodData.commissionEnabled === 'boolean'
          ? { commissionEnabled: serverPodData.commissionEnabled }
          : {}),
        ...(typeof serverPodData.walletCreditApplied === 'boolean'
          ? { walletCreditApplied: serverPodData.walletCreditApplied }
          : {}),
        ...(typeof serverPodData.walletCreditAmountFCFA === 'number'
          ? { walletCreditAmountFCFA: serverPodData.walletCreditAmountFCFA }
          : {}),
        ...(serverPodData.deliveredAt !== undefined ? { deliveredAt: serverPodData.deliveredAt } : {}),
      }
    : {};

  return {
    ...ord,
    status: newStatus,
    statusNote: nextStatusNote,
    timeline: updatedTimeline,
    ...(newStatus === 'colis_recupere' ? { pickedUpAt: nowIso } : {}),
    ...(newStatus === 'en_cours' ? { inTransitAt: nowIso } : {}),
    ...(newStatus === 'echec' ? { failedAt: nowIso } : {}),
    ...(newStatus === 'retourne_vendeur' && returnProof
      ? { returnProof, returnedToVendorAt: returnProof.returnedAt }
      : {}),
    updatedAt: nowIso,
    ...serverPatch,
  };
}

export interface ExecuteDeliveryStatusSyncParams {
  orderId: string;
  cleanDocId: string;
  newStatus: DeliveryStatus;
  note?: string;
  isSupervisory: boolean;
  previousOrder?: DeliveryOrder | null;
  previousSelectedDelivery?: DeliveryOrder | null;
  currentUserProfileUid?: string;
  completePodEndpoint: (
    cleanDocId: string,
    signedByName: string
  ) => Promise<{ ok: boolean; status: number; data: CompletePodResponsePayload | null }>;
  persistNonPodStatus: (
    cleanDocId: string,
    newStatus: DeliveryStatus,
    note?: string
  ) => Promise<void>;
  persistMissionDeliveredBestEffort?: (cleanDocId: string) => Promise<void>;
  setDeliveries: (updater: (prev: DeliveryOrder[]) => DeliveryOrder[]) => void;
  setSelectedDelivery: (updater: (prev: DeliveryOrder | null) => DeliveryOrder | null) => void;
  setCouriers: (updater: (prev: Courier[]) => Courier[]) => void;
  setUserProfile?: (updater: (prev: UserProfile | null) => UserProfile | null) => void;
  setCourierSettings?: (updater: (prev: CourierSettings) => CourierSettings) => void;
  onPodConfirmed?: (payload: CompletePodResponsePayload) => void;
  onNonPodSynced?: () => void;
  showToast: (message: string, type: 'success' | 'error' | 'info') => void;
}

export async function executeDeliveryStatusSync(
  params: ExecuteDeliveryStatusSyncParams
): Promise<{ ok: boolean; error?: string }> {
  const {
    orderId,
    cleanDocId,
    newStatus,
    note,
    isSupervisory,
    previousOrder,
    previousSelectedDelivery,
    currentUserProfileUid,
    completePodEndpoint,
    persistNonPodStatus,
    persistMissionDeliveredBestEffort,
    setDeliveries,
    setSelectedDelivery,
    setCouriers,
    setUserProfile,
    setCourierSettings,
    onPodConfirmed,
    onNonPodSynced,
    showToast,
  } = params;

  const restorePreviousState = () => {
    if (previousOrder) {
      setDeliveries((prev) => prev.map((ord) => (ord.id === orderId ? previousOrder : ord)));
    }
    if (previousSelectedDelivery && previousSelectedDelivery.id === orderId) {
      setSelectedDelivery((prev) => (prev && prev.id === orderId ? previousSelectedDelivery : prev));
    }
  };

  if (newStatus === 'livree') {
    if (!isSupervisory) {
      const reason = 'Certification POD requise avant clôture de livraison.';
      restorePreviousState();
      showToast(reason, 'error');
      return { ok: false, error: reason };
    }

    try {
      const { ok, data } = await completePodEndpoint(
        cleanDocId,
        previousOrder?.clientName || 'Destinataire'
      );
      if (!ok || !data?.success) {
        const errorMsg = data?.error || 'Certification POD refusée par le serveur. La livraison n’a pas été clôturée.';
        restorePreviousState();
        showToast(errorMsg, 'error');
        return { ok: false, error: errorMsg };
      }

      const targetCourierId = previousOrder?.courierId || previousOrder?.courier?.id;
      setDeliveries((prev) =>
        prev.map((ord) =>
          ord.id === orderId ? applyStatusPatchToOrder(ord, 'livree', note, data) : ord
        )
      );
      setSelectedDelivery((prev) =>
        prev && prev.id === orderId ? applyStatusPatchToOrder(prev, 'livree', note, data) : prev
      );

      const nextCourierWalletBalance =
        typeof data.courierWalletBalanceAfterFCFA === 'number'
          ? data.courierWalletBalanceAfterFCFA
          : typeof data.walletBalanceAfterFCFA === 'number'
            ? data.walletBalanceAfterFCFA
            : undefined;

      if (targetCourierId) {
        setCouriers((prev) =>
          prev.map((c) =>
            c.id === targetCourierId
              ? {
                  ...c,
                  ...(typeof nextCourierWalletBalance === 'number'
                    ? { courierWalletBalanceFCFA: nextCourierWalletBalance }
                    : {}),
                  totalDeliveries: (c.totalDeliveries || 0) + 1,
                  completedDeliveries: (c.completedDeliveries ?? c.totalDeliveries ?? 0) + 1,
                  ...(data.courierReleasedOnline === true
                    ? { status: 'en_ligne' as const, isAvailable: true }
                    : {}),
                }
              : c
          )
        );

        if (currentUserProfileUid && currentUserProfileUid === targetCourierId) {
          if (typeof nextCourierWalletBalance === 'number' && setUserProfile) {
            setUserProfile((prev) =>
              prev ? { ...prev, courierWalletBalanceFCFA: nextCourierWalletBalance } : prev
            );
          }
          if (data.courierReleasedOnline === true && setCourierSettings) {
            setCourierSettings((prev) => ({ ...prev, isAvailable: true }));
          }
        }
      }

      if (persistMissionDeliveredBestEffort) {
        await persistMissionDeliveredBestEffort(cleanDocId).catch(() => {});
      }

      onPodConfirmed?.(data);
      return { ok: true };
    } catch (err: any) {
      const errorMsg = err?.message || 'Erreur réseau lors de la certification POD serveur.';
      restorePreviousState();
      showToast(errorMsg, 'error');
      return { ok: false, error: errorMsg };
    }
  }

  try {
    await persistNonPodStatus(cleanDocId, newStatus, note);
    onNonPodSynced?.();
    return { ok: true };
  } catch (err: any) {
    const rawMsg = typeof err?.message === 'string' ? err.message.trim() : '';
    const errorMsg = rawMsg || 'Impossible de synchroniser le statut avec le serveur.';
    restorePreviousState();
    const displayMsg = rawMsg
      ? `Échec de mise à jour (${orderId}) : ${rawMsg}`
      : `Échec de mise à jour (${orderId}) : état précédent restauré.`;
    showToast(displayMsg, 'error');
    return { ok: false, error: errorMsg };
  }
}
