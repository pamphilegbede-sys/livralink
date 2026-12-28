import React, { useState, useMemo } from 'react';
import {
  AccountLifecycleStatus,
  Courier,
  CourierIndividualRemunerationConfig,
} from '../../types';
import { useApp } from '../../context/AppContext';
import { ConfirmActionModal } from '../modals/ConfirmActionModal';
import { calculateCourierRemuneration } from '../../utils/pricingCalculator';
import { GoogleMapDelivery, OnlineCourierPin } from '../maps/GoogleMapDelivery';
import {
  courierRecordToDispatchInput,
  DEFAULT_GPS_MAX_AGE_MS,
  evaluateCourierGpsFreshness,
} from '../../utils/dispatchEngine';
import {
  Bike,
  Check,
  CreditCard,
  Crown,
  IdCard,
  Mail,
  Phone,
  Plus,
  Star,
  Trash2,
  X,
} from 'lucide-react';

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  actif: { label: 'Actif', cls: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60' },
  en_ligne: { label: 'En ligne', cls: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60' },
  hors_ligne: { label: 'Hors ligne', cls: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700' },
  en_course: { label: 'En course', cls: 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800/60' },
  inactif: { label: 'Inactif', cls: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700' },
  suspendu: { label: 'Suspendu', cls: 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800/60' },
  bloque: { label: 'Bloqué', cls: 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border-red-300 dark:border-red-800/60' },
};

export const AdminCouriersPanel: React.FC<{
  onOpenAddCourier: () => void;
}> = ({ onOpenAddCourier }) => {
  const {
    couriers,
    deliveries,
    platformConfig,
    authorizedGetIdToken,
    refreshAdminData,
    showToast,
    impersonateCourier,
    adjustCourierWallet,
    hasAdminPermission,
    deleteCourier,
    addAuditLog,
  } = useApp();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [kycFilter, setKycFilter] = useState<'all' | 'verified' | 'unverified'>('all');
  const [showFleetMap, setShowFleetMap] = useState(true);

  const [detailCourier, setDetailCourier] = useState<Courier | null>(null);
  const [deleteTargetCourier, setDeleteTargetCourier] = useState<Courier | null>(null);
  const [detailTab, setDetailTab] = useState<'overview' | 'remuneration' | 'edit'>('overview');
  const [detailData, setDetailData] = useState<any | null>(null);
  const [isLoadingDetails, setIsLoadingDetails] = useState(false);

  // Edit profile state
  const [editProfile, setEditProfile] = useState<{
    fullName: string;
    email: string;
    phone: string;
    vehicle: string;
    vehiclePlate: string;
    zone: string;
    accountStatus: AccountLifecycleStatus;
    blockedReason: string;
  }>({
    fullName: '',
    email: '',
    phone: '',
    vehicle: 'Moto 125cc',
    vehiclePlate: '',
    zone: 'Cotonou',
    accountStatus: 'actif',
    blockedReason: '',
  });

  // Individual remuneration state
  const [remunForm, setRemunForm] = useState<CourierIndividualRemunerationConfig>({
    useGeneralTariff: true,
    customPricePerKmFCFA: undefined,
    customMinEarningFCFA: undefined,
    customFixedBonusFCFA: 0,
    bonusFCFA: 0,
    malusFCFA: 0,
    malusReason: '',
    customCommissionRatePercent: undefined,
    specialConditions: '',
  });
  const [simKm, setSimKm] = useState(4);
  const [simFee, setSimFee] = useState(800);
  const [isSaving, setIsSaving] = useState(false);

  // Wallet quick adjustment (NEW-05)
  const [walletAmount, setWalletAmount] = useState('1000');
  const [walletNote, setWalletNote] = useState('');
  const [isAdjustingWallet, setIsAdjustingWallet] = useState(false);
  const [pendingWalletAdjKey, setPendingWalletAdjKey] = useState<{ signature: string; key: string } | null>(null);

  const canManage = hasAdminPermission('couriers.manage');
  const canRemun = hasAdminPermission('couriers.remuneration');
  const canFinance = hasAdminPermission('finance.manage');

  const filteredCouriers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return couriers.filter((c) => {
      const effStatus = c.accountStatus || c.status;
      if (statusFilter !== 'all' && effStatus !== statusFilter) return false;
      if (kycFilter === 'verified' && !c.isKycVerified) return false;
      if (kycFilter === 'unverified' && c.isKycVerified) return false;
      if (!q) return true;
      return (
        (c.name || '').toLowerCase().includes(q) ||
        (c.email || '').toLowerCase().includes(q) ||
        (c.phone || '').toLowerCase().includes(q) ||
        (c.zone || '').toLowerCase().includes(q) ||
        (c.vehicle || '').toLowerCase().includes(q)
      );
    });
  }, [couriers, search, statusFilter, kycFilter]);

  const liveFleetPins = useMemo<OnlineCourierPin[]>(() => {
    const now = Date.now();
    return couriers
      .filter((c) => c.status === 'en_ligne' || c.status === 'en_course')
      .map((c) => {
        const gpsEval = evaluateCourierGpsFreshness(courierRecordToDispatchInput(c), now, DEFAULT_GPS_MAX_AGE_MS);
        return { c, gpsEval };
      })
      .filter(({ gpsEval }) => gpsEval.valid && gpsEval.coords)
      .map(({ c, gpsEval }) => ({
        id: c.id,
        name: c.name,
        position: gpsEval.coords!,
        vehicle: c.vehicle,
        zone: c.zone,
        status: c.status === 'en_course' ? 'en_course' : 'en_ligne',
        isSelected: detailCourier?.id === c.id,
      }));
  }, [couriers, detailCourier?.id]);

  const openCourierModal = async (courier: Courier, initialTab: 'overview' | 'remuneration' | 'edit' = 'overview') => {
    setDetailCourier(courier);
    setDetailTab(initialTab);
    setDetailData(null);
    setEditProfile({
      fullName: courier.name || '',
      email: courier.email || '',
      phone: courier.phone || '',
      vehicle: courier.vehicle || 'Moto 125cc',
      vehiclePlate: courier.vehiclePlate || '',
      zone: courier.zone || 'Cotonou',
      accountStatus: (courier.accountStatus || (courier.status === 'suspendu' ? 'suspendu' : 'actif')) as AccountLifecycleStatus,
      blockedReason: courier.blockedReason || '',
    });
    const curRemun = courier.remunerationConfig || { useGeneralTariff: true };
    setRemunForm({
      useGeneralTariff: curRemun.useGeneralTariff !== false,
      customPricePerKmFCFA: curRemun.customPricePerKmFCFA ?? platformConfig.courierRemuneration.perKmFCFA,
      customMinEarningFCFA: curRemun.customMinEarningFCFA ?? platformConfig.courierRemuneration.minEarningFCFA,
      customFixedBonusFCFA: curRemun.customFixedBonusFCFA ?? 0,
      bonusFCFA: curRemun.bonusFCFA ?? 0,
      malusFCFA: curRemun.malusFCFA ?? 0,
      malusReason: curRemun.malusReason || '',
      customCommissionRatePercent: curRemun.customCommissionRatePercent ?? undefined,
      specialConditions: curRemun.specialConditions || '',
    });

    setIsLoadingDetails(true);
    try {
      const token = await authorizedGetIdToken();
      if (token) {
        const res = await fetch(`/api/admin/couriers/${encodeURIComponent(courier.id)}/details`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.success) {
          setDetailData(data);
          const serverCourier = data.courier || data.user;
          if (serverCourier?.remunerationConfig) {
            const srvRem = serverCourier.remunerationConfig as CourierIndividualRemunerationConfig;
            setRemunForm({
              useGeneralTariff: srvRem.useGeneralTariff !== false,
              customPricePerKmFCFA: srvRem.customPricePerKmFCFA ?? platformConfig.courierRemuneration.perKmFCFA,
              customMinEarningFCFA: srvRem.customMinEarningFCFA ?? platformConfig.courierRemuneration.minEarningFCFA,
              customFixedBonusFCFA: srvRem.customFixedBonusFCFA ?? 0,
              bonusFCFA: srvRem.bonusFCFA ?? 0,
              malusFCFA: srvRem.malusFCFA ?? 0,
              malusReason: srvRem.malusReason || '',
              customCommissionRatePercent: srvRem.customCommissionRatePercent ?? undefined,
              specialConditions: srvRem.specialConditions || '',
            });
          }
        }
      }
    } catch {}
    setIsLoadingDetails(false);
  };

  const handleAdjustWallet = async (type: 'credit' | 'debit') => {
    if (!detailCourier || isAdjustingWallet) return;
    const numericAmount = Math.round(Number(walletAmount) || 0);
    if (numericAmount <= 0) {
      showToast('Veuillez saisir un montant entier positif.', 'error');
      return;
    }
    const effectiveNote = walletNote.trim() || (type === 'credit' ? 'Crédit admin' : 'Débit admin');
    const signature = `${detailCourier.id}:${type}:${numericAmount}:${effectiveNote}`;
    const idempotencyKey =
      pendingWalletAdjKey && pendingWalletAdjKey.signature === signature
        ? pendingWalletAdjKey.key
        : `cw_adm_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    if (!pendingWalletAdjKey || pendingWalletAdjKey.signature !== signature) {
      setPendingWalletAdjKey({ signature, key: idempotencyKey });
    }

    setIsAdjustingWallet(true);
    try {
      const result = await adjustCourierWallet(detailCourier.id, numericAmount, type, effectiveNote, idempotencyKey);
      if (result?.ok) {
        setPendingWalletAdjKey(null);
        if (typeof result.balanceAfter === 'number') {
          const nextBal = result.balanceAfter;
          setDetailCourier((prev) =>
            prev && prev.id === detailCourier.id
              ? { ...prev, courierWalletBalanceFCFA: nextBal }
              : prev
          );
          setDetailData((prev: any) =>
            prev
              ? {
                  ...prev,
                  courier: prev.courier ? { ...prev.courier, courierWalletBalanceFCFA: nextBal } : prev.courier,
                  stats: prev.stats ? { ...prev.stats, courierWalletBalanceFCFA: nextBal } : prev.stats,
                }
              : prev
          );
        }
        const token = await authorizedGetIdToken();
        if (token) {
          const refreshRes = await fetch(`/api/admin/couriers/${encodeURIComponent(detailCourier.id)}/details`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          const refreshed = await refreshRes.json().catch(() => null);
          if (refreshRes.ok && refreshed?.success) {
            setDetailData(refreshed);
          }
        }
      }
    } finally {
      setIsAdjustingWallet(false);
    }
  };

  const handleSaveCourierProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detailCourier) return;
    if ((editProfile.accountStatus === 'suspendu' || editProfile.accountStatus === 'bloque') && editProfile.blockedReason.trim().length < 3) {
      showToast('Motif requis pour suspendre ou bloquer un livreur.', 'error');
      return;
    }
    setIsSaving(true);
    try {
      const token = await authorizedGetIdToken();
      if (!token) return;
      const res = await fetch(`/api/admin/couriers/${encodeURIComponent(detailCourier.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          fullName: editProfile.fullName.trim(),
          email: editProfile.email.trim(),
          phone: editProfile.phone.trim(),
          vehicleType: editProfile.vehicle.trim(),
          vehiclePlate: editProfile.vehiclePlate.trim(),
          locationCommune: editProfile.zone.trim(),
          accountStatus: editProfile.accountStatus,
          blockedReason: editProfile.blockedReason.trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        showToast(data?.error || 'Erreur lors de la mise à jour du livreur.', 'error');
      } else {
        showToast(`Profil de ${editProfile.fullName} enregistré.`, 'success');
        addAuditLog('system', `Livreur modifié : ${editProfile.fullName}`, `Statut : ${editProfile.accountStatus}`);
        await refreshAdminData(true);
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveRemuneration = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detailCourier) return;
    const malusVal = Number(remunForm.malusFCFA) || 0;
    if (!remunForm.useGeneralTariff && malusVal > 0 && (!remunForm.malusReason || remunForm.malusReason.trim().length < 3)) {
      showToast('Un malus nécessite obligatoirement une justification claire.', 'error');
      return;
    }
    setIsSaving(true);
    try {
      const token = await authorizedGetIdToken();
      if (!token) return;
      const res = await fetch(`/api/admin/couriers/${encodeURIComponent(detailCourier.id)}/remuneration`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          useGeneralTariff: remunForm.useGeneralTariff,
          customPricePerKmFCFA: remunForm.useGeneralTariff ? null : Number(remunForm.customPricePerKmFCFA || 0),
          customMinEarningFCFA: remunForm.useGeneralTariff ? null : Number(remunForm.customMinEarningFCFA || 0),
          customFixedBonusFCFA: Number(remunForm.customFixedBonusFCFA || 0),
          bonusFCFA: Number(remunForm.bonusFCFA || 0),
          malusFCFA: malusVal,
          malusReason: (remunForm.malusReason || '').trim(),
          customCommissionRatePercent:
            remunForm.customCommissionRatePercent !== null && remunForm.customCommissionRatePercent !== undefined
              ? Number(remunForm.customCommissionRatePercent)
              : null,
          specialConditions: (remunForm.specialConditions || '').trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        showToast(data?.error || 'Impossible de sauvegarder la rémunération individuelle.', 'error');
      } else {
        showToast(
          remunForm.useGeneralTariff
            ? `${detailCourier.name} repassé au tarif général de la plateforme.`
            : `Rémunération personnalisée enregistrée pour ${detailCourier.name}.`,
          'success'
        );
        await refreshAdminData(true);
      }
    } finally {
      setIsSaving(false);
    }
  };

  const quickStatus = async (courier: Courier, nextStatus: AccountLifecycleStatus) => {
    try {
      const token = await authorizedGetIdToken();
      if (!token) return;
      const res = await fetch(`/api/admin/couriers/${encodeURIComponent(courier.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          accountStatus: nextStatus,
          blockedReason:
            nextStatus === 'suspendu' || nextStatus === 'bloque'
              ? 'Décision administrative depuis le Centre de Contrôle'
              : '',
        }),
      });
      if (res.ok) {
        showToast(`Statut de ${courier.name} mis à jour : ${nextStatus}.`, 'success');
        await refreshAdminData(true);
      }
    } catch {}
  };

  const simulatedRemun = useMemo(() => {
    return calculateCourierRemuneration({
      deliveryFeeFCFA: simFee,
      distanceKm: simKm,
      courierId: detailCourier?.id,
      individualConfig: remunForm,
      generalConfig: platformConfig.courierRemuneration,
      commissionsConfig: platformConfig.commissions,
      pricingConfig: platformConfig.pricing,
    });
  }, [simFee, simKm, detailCourier?.id, remunForm, platformConfig]);

  return (
    <div className="space-y-5 animate-in fade-in duration-200">
      {/* Toolbar */}
      <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl sm:rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
            <Bike className="w-5 h-5 text-blue-600 dark:text-blue-400 shrink-0" />
            <span>Flotte Livreurs &amp; Rémunérations ({filteredCouriers.length}/{couriers.length})</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Supervision GPS, validation KYC, portefeuilles, suspensions et tarification individuelle par livreur
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Rechercher nom, tél, zone..."
            className="px-3 py-1.5 text-xs border border-slate-300 dark:border-slate-700 rounded-xl bg-slate-50 dark:bg-slate-800 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-800 focus:ring-2 focus:ring-blue-500 outline-none w-48"
          />
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-1.5 text-xs font-bold border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-800 dark:text-slate-100"
          >
            <option value="all">Tous statuts</option>
            <option value="en_ligne">En ligne</option>
            <option value="en_course">En course</option>
            <option value="hors_ligne">Hors ligne</option>
            <option value="suspendu">Suspendus</option>
            <option value="bloque">Bloqués</option>
          </select>
          <select
            value={kycFilter}
            onChange={(e) => setKycFilter(e.target.value as any)}
            className="px-3 py-1.5 text-xs font-bold border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-800 dark:text-slate-100"
          >
            <option value="all">Tout KYC</option>
            <option value="verified">KYC Validé</option>
            <option value="unverified">Non vérifié</option>
          </select>
          <button
            type="button"
            onClick={() => setShowFleetMap((prev) => !prev)}
            className="px-3 py-1.5 text-xs font-bold border border-slate-300 dark:border-slate-700 rounded-xl bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            {showFleetMap ? 'Masquer carte flotte' : `Carte flotte (${liveFleetPins.length})`}
          </button>
          {canManage && (
            <button
              type="button"
              onClick={onOpenAddCourier}
              className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl text-xs shadow-xs flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Nouveau livreur</span>
            </button>
          )}
        </div>
      </div>

      {/* Live Fleet Google Map */}
      {showFleetMap && (
        <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl sm:rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                Carte GPS Flotte en Direct ({liveFleetPins.length} livreur(s) actif(s) localisé(s))
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Seuls les livreurs en ligne ou en course ayant transmis un signal GPS valide sont affichés. Cliquez sur un marqueur pour inspecter le profil.
              </p>
            </div>
            <div className="flex items-center gap-2 text-[11px] font-bold">
              <span className="px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60">
                En ligne
              </span>
              <span className="px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60">
                En course
              </span>
            </div>
          </div>
          <GoogleMapDelivery
            onlineCouriers={liveFleetPins}
            onSelectOnlineCourier={(courierId) => {
              const target = couriers.find((c) => c.id === courierId);
              if (target) void openCourierModal(target, 'overview');
            }}
            showTravelModeSelector={false}
            heightClass="h-[280px]"
          />
        </div>
      )}

      {/* Couriers Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {filteredCouriers.map((courier) => {
          const effStatus = courier.accountStatus || courier.status || 'hors_ligne';
          const badge = STATUS_BADGE[effStatus] || STATUS_BADGE.hors_ligne;
          const customTariffActive = courier.remunerationConfig && courier.remunerationConfig.useGeneralTariff === false;
          const courierDeliveries = deliveries.filter((d) => d.courier?.id === courier.id);
          const doneCount = courierDeliveries.filter((d) => d.status === 'livree').length;
          const gpsEval = evaluateCourierGpsFreshness(courierRecordToDispatchInput(courier), Date.now(), DEFAULT_GPS_MAX_AGE_MS);

          return (
            <div
              key={courier.id}
              className="bg-white dark:bg-slate-900 rounded-2xl sm:rounded-3xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs hover:shadow-md transition-all flex flex-col justify-between gap-4"
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <h3 className="font-extrabold text-sm text-slate-900 dark:text-white truncate">{courier.name}</h3>
                      {courier.isKycVerified ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-extrabold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60">
                          <Check className="w-2.5 h-2.5" />
                          <span>KYC</span>
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded-full text-[9px] font-extrabold bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60">
                          KYC requis
                        </span>
                      )}
                      {customTariffActive && (
                        <span className="px-1.5 py-0.5 rounded-full text-[9px] font-extrabold bg-purple-50 dark:bg-purple-950/50 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800/60">
                          Tarif perso
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 truncate flex items-center gap-1.5 mt-0.5">
                      <Bike className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span className="truncate">{courier.vehicle} {courier.vehiclePlate ? `(${courier.vehiclePlate})` : ''}</span>
                      <span>·</span>
                      <Star className="w-3 h-3 text-amber-500 fill-amber-400 shrink-0" />
                      <span>{(courier.rating || 5).toFixed(1)}</span>
                    </p>
                  </div>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold border shrink-0 ${badge.cls}`}>
                    {badge.label}
                  </span>
                </div>

                <div className="text-[11px] text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/60 rounded-xl p-2.5 border border-slate-100 dark:border-slate-800 space-y-1">
                  <p className="truncate flex items-center gap-1.5">
                    <Mail className="w-3 h-3 text-slate-400 shrink-0" />
                    <span className="truncate">{courier.email || '—'}</span>
                  </p>
                  <p className="flex items-center gap-1.5">
                    <Phone className="w-3 h-3 text-slate-400 shrink-0" />
                    <span>{courier.phone || '—'}</span>
                  </p>
                  <p className="truncate">
                    Zone : {courier.zone || 'Cotonou'}
                    {typeof courier.locationLat === 'number' && typeof courier.locationLng === 'number' && (
                      <span className="text-slate-400 dark:text-slate-500 font-mono ml-1">
                        ({courier.locationLat.toFixed(4)}, {courier.locationLng.toFixed(4)})
                      </span>
                    )}
                  </p>
                  <p className={`text-[10px] font-bold ${gpsEval.valid ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}`}>
                    {gpsEval.valid ? 'Signal GPS actif (< 10 min)' : 'Signal GPS absent ou ancien'}
                  </p>
                </div>

                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="p-2 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-800">
                    <span className="text-[10px] text-slate-500 dark:text-slate-400 block font-bold">Missions</span>
                    <span className="text-sm font-black text-slate-900 dark:text-white">{doneCount || courier.completedDeliveries || courier.totalDeliveries || 0}</span>
                  </div>
                  <div className="p-2 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-800/60">
                    <span className="text-[10px] text-emerald-700 dark:text-emerald-400 block font-bold">Solde élec.</span>
                    <span className="text-xs font-black text-emerald-800 dark:text-emerald-300">{(courier.courierWalletBalanceFCFA || 0).toLocaleString('fr-FR')} F</span>
                  </div>
                  <div className="p-2 rounded-xl bg-blue-50/70 dark:bg-blue-950/40 border border-blue-100 dark:border-blue-800/60">
                    <span className="text-[10px] text-blue-700 dark:text-blue-400 block font-bold">Tarif/km</span>
                    <span className="text-xs font-black text-blue-900 dark:text-blue-300">
                      {customTariffActive
                        ? `${courier.remunerationConfig?.customPricePerKmFCFA ?? platformConfig.courierRemuneration.perKmFCFA} F`
                        : 'Général'}
                    </span>
                  </div>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => openCourierModal(courier, 'overview')}
                  className="px-2.5 py-1.5 bg-slate-900 dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 text-white rounded-xl text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                >
                  <IdCard className="w-3.5 h-3.5" />
                  <span>Fiche</span>
                </button>
                {canRemun && (
                  <button
                    type="button"
                    onClick={() => openCourierModal(courier, 'remuneration')}
                    className="px-2.5 py-1.5 bg-purple-50 dark:bg-purple-950/40 hover:bg-purple-100 dark:hover:bg-purple-900/50 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800/60 rounded-xl text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <CreditCard className="w-3.5 h-3.5" />
                    <span>Rémunération</span>
                  </button>
                )}
                {canManage && (
                  <>
                    <button
                      type="button"
                      onClick={() => openCourierModal(courier, 'edit')}
                      className="px-2.5 py-1.5 bg-blue-50 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-900/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800/60 rounded-xl text-[11px] font-bold cursor-pointer"
                    >
                      Éditer
                    </button>
                    {effStatus === 'suspendu' || effStatus === 'bloque' ? (
                      <button
                        type="button"
                        onClick={() => quickStatus(courier, 'actif')}
                        className="px-2.5 py-1.5 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 rounded-xl text-[11px] font-bold cursor-pointer"
                      >
                        Activer
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => quickStatus(courier, 'suspendu')}
                        className="px-2.5 py-1.5 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800/60 rounded-xl text-[11px] font-bold cursor-pointer"
                      >
                        Suspendre
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => impersonateCourier(courier.id)}
                      className="px-2 py-1.5 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60 rounded-xl text-[11px] font-bold cursor-pointer inline-flex items-center justify-center"
                      title="Ouvrir l'espace livreur en Mode Directeur"
                    >
                      <Crown className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTargetCourier(courier)}
                      className="px-2 py-1.5 text-slate-400 hover:text-red-600 dark:hover:text-red-400 rounded-xl text-[11px] cursor-pointer ml-auto inline-flex items-center justify-center"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}

        {filteredCouriers.length === 0 && (
          <div className="col-span-full bg-white dark:bg-slate-900 p-8 rounded-3xl border border-dashed border-slate-300 dark:border-slate-700 text-center text-xs text-slate-500 dark:text-slate-400">
            Aucun livreur ne correspond à votre recherche.
          </div>
        )}
      </div>

      {/* Rich Courier Sheet Modal */}
      {detailCourier && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setDetailCourier(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 dark:text-slate-100 rounded-3xl max-w-3xl w-full max-h-[92vh] overflow-y-auto p-6 space-y-5 shadow-2xl border border-slate-200 dark:border-slate-800"
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-4 border-b border-slate-100 dark:border-slate-800 pb-4">
              <div>
                <h3 className="text-lg font-extrabold text-slate-900 dark:text-white">{detailCourier.name}</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {detailCourier.email} · {detailCourier.phone} · Solde élec. :{' '}
                  <strong className="text-emerald-700 dark:text-emerald-400">{(detailCourier.courierWalletBalanceFCFA || 0).toLocaleString('fr-FR')} FCFA</strong>
                  {(detailCourier.legacyWalletBalanceFCFA || 0) > 0 && (
                    <span className="ml-2 text-amber-700 dark:text-amber-300">
                      (Ancien gelé : {(detailCourier.legacyWalletBalanceFCFA || 0).toLocaleString('fr-FR')} F)
                    </span>
                  )}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetailCourier(null)}
                className="p-1.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 cursor-pointer"
                aria-label="Fermer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Sub-tabs */}
            <div className="flex items-center gap-1.5 p-1 bg-slate-100 dark:bg-slate-800 rounded-2xl w-fit">
              <button
                type="button"
                onClick={() => setDetailTab('overview')}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer ${
                  detailTab === 'overview' ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-2xs' : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Synthèse &amp; Portefeuille
              </button>
              {canRemun && (
                <button
                  type="button"
                  onClick={() => setDetailTab('remuneration')}
                  className={`px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer ${
                    detailTab === 'remuneration' ? 'bg-white dark:bg-slate-900 text-purple-700 dark:text-purple-400 shadow-2xs' : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Rémunération Individuelle
                </button>
              )}
              {canManage && (
                <button
                  type="button"
                  onClick={() => setDetailTab('edit')}
                  className={`px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer ${
                    detailTab === 'edit' ? 'bg-white dark:bg-slate-900 text-blue-700 dark:text-blue-400 shadow-2xs' : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Modifier &amp; Statut
                </button>
              )}
            </div>

            {/* TAB 1: Overview */}
            {detailTab === 'overview' && (
              <div className="space-y-4">
                {isLoadingDetails ? (
                  <p className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">Chargement de l’historique et des statistiques...</p>
                ) : (
                  <>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
                        <span className="text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase">Total Missions</span>
                        <p className="text-lg font-black text-slate-900 dark:text-white">{detailData?.stats?.totalMissions ?? 0}</p>
                      </div>
                      <div className="p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60">
                        <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-400 uppercase">Livrées</span>
                        <p className="text-lg font-black text-emerald-800 dark:text-emerald-300">
                          {detailData?.stats?.completedDeliveries ?? detailData?.stats?.deliveredMissions ?? 0}
                        </p>
                      </div>
                      <div className="p-3 rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/60">
                        <span className="text-[10px] font-bold text-red-700 dark:text-red-400 uppercase">Échecs / Annulées</span>
                        <p className="text-lg font-black text-red-800 dark:text-red-300">
                          {detailData?.stats?.cancelledOrFailedDeliveries ?? detailData?.stats?.cancelledMissions ?? 0}
                        </p>
                      </div>
                      <div className="p-3 rounded-2xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/60">
                        <span className="text-[10px] font-bold text-blue-700 dark:text-blue-400 uppercase">Total Gains</span>
                        <p className="text-base font-black text-blue-900 dark:text-blue-300">
                          {(detailData?.stats?.totalEarningsFCFA ?? detailData?.stats?.totalFeesFCFA ?? 0).toLocaleString('fr-FR')} F
                        </p>
                      </div>
                    </div>

                    {canFinance && (
                      <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row sm:items-end gap-3">
                        <div className="flex-1 text-xs">
                          <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Ajustement rapide Portefeuille (FCFA)</label>
                          <div className="flex gap-2">
                            <input
                              type="number"
                              min={100}
                              value={walletAmount}
                              onChange={(e) => setWalletAmount(e.target.value)}
                              className="w-28 px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 dark:text-slate-100"
                            />
                            <input
                              type="text"
                              value={walletNote}
                              onChange={(e) => setWalletNote(e.target.value)}
                              placeholder="Motif (prime, régularisation...)"
                              className="flex-1 px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 dark:text-slate-100"
                            />
                          </div>
                        </div>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={isAdjustingWallet}
                            onClick={() => void handleAdjustWallet('credit')}
                            className="px-3 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl cursor-pointer disabled:cursor-not-allowed"
                          >
                            {isAdjustingWallet ? 'Traitement...' : '+ Créditer'}
                          </button>
                          <button
                            type="button"
                            disabled={isAdjustingWallet}
                            onClick={() => void handleAdjustWallet('debit')}
                            className="px-3 py-2 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl cursor-pointer disabled:cursor-not-allowed"
                          >
                            {isAdjustingWallet ? 'Traitement...' : '- Débiter'}
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="space-y-2">
                      <h4 className="text-xs font-extrabold text-slate-800 dark:text-slate-200 uppercase">Dernières courses du livreur</h4>
                      <div className="max-h-48 overflow-y-auto border border-slate-200 dark:border-slate-700 rounded-2xl divide-y divide-slate-100 dark:divide-slate-800">
                        {(detailData?.orders || detailData?.deliveries || []).slice(0, 10).map((d: any) => (
                          <div key={d.id} className="p-2.5 flex items-center justify-between text-xs">
                            <span>
                              <strong>{d.id}</strong> — {d.dropoffLocation?.commune || 'Cotonou'}
                            </span>
                            <span className="font-bold">{(d.deliveryFee || 0).toLocaleString('fr-FR')} F · {d.status}</span>
                          </div>
                        ))}
                        {(!detailData?.orders?.length && !detailData?.deliveries?.length) && (
                          <p className="p-4 text-center text-xs text-slate-400 dark:text-slate-500">Aucune course enregistrée.</p>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* TAB 2: Individual Remuneration */}
            {detailTab === 'remuneration' && (
              <form onSubmit={handleSaveRemuneration} className="space-y-4">
                <div className="p-4 rounded-2xl border-2 border-purple-200 dark:border-purple-800/60 bg-purple-50/50 dark:bg-purple-950/30 flex items-center justify-between gap-4">
                  <div>
                    <p className="text-sm font-extrabold text-purple-950 dark:text-purple-200">Utiliser le tarif général de la plateforme</p>
                    <p className="text-xs text-purple-700 dark:text-purple-300">
                      Si activé, ce livreur suit exactement les règles globales ({platformConfig.courierRemuneration.courierSharePercent}% ou{' '}
                      {platformConfig.courierRemuneration.perKmFCFA} FCFA/km).
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setRemunForm((prev) => ({ ...prev, useGeneralTariff: !prev.useGeneralTariff }))}
                    className={`px-4 py-2 rounded-xl text-xs font-extrabold cursor-pointer transition-all ${
                      remunForm.useGeneralTariff
                        ? 'bg-emerald-600 text-white'
                        : 'bg-purple-700 text-white'
                    }`}
                  >
                    {remunForm.useGeneralTariff ? 'OUI (Tarif Général)' : 'NON (Tarif Individuel)'}
                  </button>
                </div>

                {!remunForm.useGeneralTariff && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
                    <div>
                      <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Tarif personnalisé / km (FCFA)</label>
                      <input
                        type="number"
                        min={0}
                        value={remunForm.customPricePerKmFCFA ?? ''}
                        onChange={(e) => setRemunForm({ ...remunForm, customPricePerKmFCFA: Number(e.target.value) })}
                        className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Gain minimum garanti / course (FCFA)</label>
                      <input
                        type="number"
                        min={0}
                        value={remunForm.customMinEarningFCFA ?? ''}
                        onChange={(e) => setRemunForm({ ...remunForm, customMinEarningFCFA: Number(e.target.value) })}
                        className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Prime fixe / course (FCFA)</label>
                      <input
                        type="number"
                        min={0}
                        value={remunForm.customFixedBonusFCFA ?? 0}
                        onChange={(e) => setRemunForm({ ...remunForm, customFixedBonusFCFA: Number(e.target.value) })}
                        className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Commission spécifique plateforme (%)</label>
                      <input
                        type="number"
                        min={0}
                        max={50}
                        placeholder="Laisser vide pour défaut"
                        value={remunForm.customCommissionRatePercent ?? ''}
                        onChange={(e) =>
                          setRemunForm({
                            ...remunForm,
                            customCommissionRatePercent: e.target.value === '' ? undefined : Number(e.target.value),
                          })
                        }
                        className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="font-bold text-emerald-700 dark:text-emerald-400 block mb-1">Bonus exceptionnel (FCFA)</label>
                      <input
                        type="number"
                        min={0}
                        value={remunForm.bonusFCFA ?? 0}
                        onChange={(e) => setRemunForm({ ...remunForm, bonusFCFA: Number(e.target.value) })}
                        className="w-full px-3 py-2 border border-emerald-300 dark:border-emerald-800 rounded-xl bg-white dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="font-bold text-red-700 dark:text-red-400 block mb-1">Malus (FCFA)</label>
                      <input
                        type="number"
                        min={0}
                        value={remunForm.malusFCFA ?? 0}
                        onChange={(e) => setRemunForm({ ...remunForm, malusFCFA: Number(e.target.value) })}
                        className="w-full px-3 py-2 border border-red-300 dark:border-red-800 rounded-xl bg-white dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    {(Number(remunForm.malusFCFA) || 0) > 0 && (
                      <div className="sm:col-span-2">
                        <label className="font-bold text-red-700 dark:text-red-400 block mb-1">Justification obligatoire du malus *</label>
                        <input
                          required
                          value={remunForm.malusReason || ''}
                          onChange={(e) => setRemunForm({ ...remunForm, malusReason: e.target.value })}
                          placeholder="Ex: Retard répété ou non-respect procédure POD"
                          className="w-full px-3 py-2 border border-red-300 dark:border-red-800 bg-red-50/40 dark:bg-red-950/40 dark:text-slate-100 rounded-xl"
                        />
                      </div>
                    )}
                    <div className="sm:col-span-2">
                      <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Conditions particulières / notes</label>
                      <textarea
                        rows={2}
                        value={remunForm.specialConditions || ''}
                        onChange={(e) => setRemunForm({ ...remunForm, specialConditions: e.target.value })}
                        className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>
                )}

                {/* Simulator */}
                <div className="p-4 rounded-2xl bg-slate-900 text-white space-y-3 border border-slate-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-extrabold text-amber-300">Simulateur de Gain Net Livreur</span>
                    <div className="flex items-center gap-2 text-xs">
                      <label>Dist (km):</label>
                      <input
                        type="number"
                        min={0.5}
                        step={0.5}
                        value={simKm}
                        onChange={(e) => setSimKm(Number(e.target.value) || 1)}
                        className="w-16 px-2 py-1 rounded-lg bg-slate-800 border border-slate-700 text-white"
                      />
                      <label>Tarif client:</label>
                      <input
                        type="number"
                        min={100}
                        step={50}
                        value={simFee}
                        onChange={(e) => setSimFee(Number(e.target.value) || 100)}
                        className="w-20 px-2 py-1 rounded-lg bg-slate-800 border border-slate-700 text-white"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-center text-xs">
                    <div className="p-2 rounded-xl bg-slate-800">
                      <span className="text-slate-400 block">Base calculée</span>
                      <strong>{simulatedRemun.courierGrossEarningFCFA.toLocaleString('fr-FR')} F</strong>
                    </div>
                    <div className="p-2 rounded-xl bg-slate-800">
                      <span className="text-slate-400 block">Commission ({simulatedRemun.platformCommissionRatePercent}%)</span>
                      <strong>{simulatedRemun.platformCommissionFCFA.toLocaleString('fr-FR')} F</strong>
                    </div>
                    <div className="p-2 rounded-xl bg-emerald-600/30 border border-emerald-500/40">
                      <span className="text-emerald-200 block">Net Livreur</span>
                      <strong className="text-emerald-300 text-sm">{simulatedRemun.netCourierEarningFCFA.toLocaleString('fr-FR')} F</strong>
                    </div>
                  </div>
                </div>

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setDetailCourier(null)}
                    className="px-4 py-2 text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-xl cursor-pointer"
                  >
                    Fermer
                  </button>
                  <button
                    type="submit"
                    disabled={isSaving}
                    className="px-5 py-2 text-xs font-extrabold bg-purple-600 hover:bg-purple-700 text-white rounded-xl cursor-pointer disabled:opacity-50"
                  >
                    {isSaving ? 'Sauvegarde...' : 'Enregistrer la rémunération'}
                  </button>
                </div>
              </form>
            )}

            {/* TAB 3: Edit Profile */}
            {detailTab === 'edit' && (
              <form onSubmit={handleSaveCourierProfile} className="space-y-3 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Nom complet</label>
                    <input
                      required
                      value={editProfile.fullName}
                      onChange={(e) => setEditProfile({ ...editProfile, fullName: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Téléphone</label>
                    <input
                      value={editProfile.phone}
                      onChange={(e) => setEditProfile({ ...editProfile, phone: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">E-mail</label>
                    <input
                      type="email"
                      value={editProfile.email}
                      onChange={(e) => setEditProfile({ ...editProfile, email: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Zone principale</label>
                    <input
                      value={editProfile.zone}
                      onChange={(e) => setEditProfile({ ...editProfile, zone: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Type de véhicule</label>
                    <input
                      value={editProfile.vehicle}
                      onChange={(e) => setEditProfile({ ...editProfile, vehicle: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Immatriculation</label>
                    <input
                      value={editProfile.vehiclePlate}
                      onChange={(e) => setEditProfile({ ...editProfile, vehiclePlate: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Statut du compte</label>
                    <select
                      value={editProfile.accountStatus}
                      onChange={(e) => setEditProfile({ ...editProfile, accountStatus: e.target.value as AccountLifecycleStatus })}
                      className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl font-bold"
                    >
                      <option value="actif">Actif</option>
                      <option value="inactif">Inactif</option>
                      <option value="suspendu">Suspendu</option>
                      <option value="bloque">Bloqué (Auth Firebase désactivé)</option>
                    </select>
                  </div>
                </div>
                {(editProfile.accountStatus === 'suspendu' || editProfile.accountStatus === 'bloque') && (
                  <div>
                    <label className="font-bold text-red-700 dark:text-red-400 block mb-1">Motif officiel *</label>
                    <input
                      required
                      value={editProfile.blockedReason}
                      onChange={(e) => setEditProfile({ ...editProfile, blockedReason: e.target.value })}
                      className="w-full px-3 py-2 border border-red-300 dark:border-red-800 bg-red-50/40 dark:bg-red-950/40 dark:text-slate-100 rounded-xl"
                    />
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="submit"
                    disabled={isSaving}
                    className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-extrabold rounded-xl cursor-pointer disabled:opacity-50"
                  >
                    {isSaving ? 'Mise à jour...' : 'Sauvegarder le profil'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
      <ConfirmActionModal
        isOpen={Boolean(deleteTargetCourier)}
        title="Supprimer le livreur"
        message={`Supprimer le livreur ${deleteTargetCourier?.name || ''} ? Cette action est irréversible.`}
        confirmLabel="Supprimer"
        variant="danger"
        onConfirm={() => {
          if (deleteTargetCourier) {
            deleteCourier(deleteTargetCourier.id);
          }
          setDeleteTargetCourier(null);
        }}
        onCancel={() => setDeleteTargetCourier(null)}
      />
    </div>
  );
};
