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
  courierReleasedOnline?: boolean;
  deliveredAt?: number;
}

export function buildUpdatedStatusTimeline(
  timeline: DeliveryOrder['timeline'],
  newStatus: DeliveryStatus
): DeliveryOrder['timeline'] {
  return (timeline || []).map((step, idx) => {
    if (newStatus === 'livree') return { ...step, status: 'completed' as const };
    if (newStatus === 'en_cours' && idx <= 4) return { ...step, status: 'completed' as const };
    if (newStatus === 'colis_recupere' && idx <= 3) return { ...step, status: 'completed' as const };
    return step;
  });
}

export function applyStatusPatchToOrder(
  ord: DeliveryOrder,
  newStatus: DeliveryStatus,
  note?: string,
  serverPodData?: CompletePodResponsePayload,
  returnProof?: DeliveryOrder['returnProof']
): DeliveryOrder {
  const updatedTimeline = buildUpdatedStatusTimeline(ord.timeline, newStatus);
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
    statusNote: serverPodData?.statusNote || note || `Statut mis à jour : ${newStatus}`,
    timeline: updatedTimeline,
    ...(newStatus === 'retourne_vendeur' && returnProof
      ? { returnProof, returnedToVendorAt: returnProof.returnedAt }
      : {}),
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

      if (targetCourierId) {
        setCouriers((prev) =>
          prev.map((c) =>
            c.id === targetCourierId
              ? {
                  ...c,
                  ...(typeof data.walletBalanceAfterFCFA === 'number'
                    ? { walletBalanceFCFA: data.walletBalanceAfterFCFA }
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
          if (typeof data.walletBalanceAfterFCFA === 'number' && setUserProfile) {
            setUserProfile((prev) =>
              prev ? { ...prev, walletBalanceFCFA: data.walletBalanceAfterFCFA } : prev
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
