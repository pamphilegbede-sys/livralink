import React, { useEffect, useState, useMemo } from 'react';
import {
  CommissionsConfig,
  CourierRemunerationGeneralConfig,
  DistanceTierRule,
  ExtendedPricingConfig,
} from '../../types';
import { useApp } from '../../context/AppContext';
import { calculateDynamicDeliveryQuote, calculateCourierRemuneration, calculateCommissionBreakdown } from '../../utils/pricingCalculator';
import { downloadCsvFile } from '../../utils/csvExport';
import { formatFCFA, normalizeFinanceSummary } from '../../utils/financeSummaryNormalizer';
import { Calculator } from 'lucide-react';

export const AdminPricingFinancePanel: React.FC<{
  mode: 'pricing' | 'finance';
}> = ({ mode }) => {
  const {
    platformConfig,
    savePlatformConfigSection,
    authorizedGetIdToken,
    showToast,
    hasAdminPermission,
    couriers,
    merchants,
    deliveries,
  } = useApp();

  const canManagePricing = hasAdminPermission('pricing.manage');
  const canManageFinance = hasAdminPermission('finance.manage');
  const canRefund = hasAdminPermission('finance.refund');

  // Local editable states synced from platformConfig
  const [pricingForm, setPricingForm] = useState<ExtendedPricingConfig>(platformConfig.pricing);
  const [remunForm, setRemunForm] = useState<CourierRemunerationGeneralConfig>(platformConfig.courierRemuneration);
  const [commForm, setCommForm] = useState<CommissionsConfig>(platformConfig.commissions);
  const [isSaving, setIsSaving] = useState(false);

  // Simulator inputs
  const [simKm, setSimKm] = useState(5);
  const [simType, setSimType] = useState<'standard' | 'express' | 'urgent'>('standard');
  const [simVehicle, setSimVehicle] = useState<'moto' | 'tricycle' | 'voiture' | 'camionnette'>('moto');
  const [simWeight, setSimWeight] = useState(2);
  const [simFragile, setSimFragile] = useState(false);
  const [simPromo, setSimPromo] = useState('');
  const [simPeak, setSimPeak] = useState(false);

  // Finance summary + refunds
  const [financeSummary, setFinanceSummary] = useState<any | null>(null);
  const [loadingFinance, setLoadingFinance] = useState(false);
  const [financeError, setFinanceError] = useState<string | null>(null);
  const [refundForm, setRefundForm] = useState({
    targetUid: '',
    orderId: '',
    amountFCFA: '1000',
    reason: '',
  });
  const [isRefunding, setIsRefunding] = useState(false);

  useEffect(() => {
    setPricingForm(platformConfig.pricing);
    setRemunForm(platformConfig.courierRemuneration);
    setCommForm(platformConfig.commissions);
  }, [platformConfig]);

  const loadFinanceSummary = async () => {
    setLoadingFinance(true);
    setFinanceError(null);
    try {
      const token = await authorizedGetIdToken();
      if (!token) {
        setFinanceError('Authentification requise pour charger le bilan financier.');
        return;
      }
      const res = await fetch('/api/admin/finance/summary', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        setFinanceSummary(data);
        setFinanceError(null);
      } else {
        setFinanceSummary(null);
        setFinanceError(data?.error || `Erreur serveur lors du chargement du bilan financier (HTTP ${res.status}).`);
      }
    } catch {
      setFinanceSummary(null);
      setFinanceError('Erreur réseau lors du chargement du bilan financier.');
    } finally {
      setLoadingFinance(false);
    }
  };

  useEffect(() => {
    if (mode === 'finance') {
      void loadFinanceSummary();
    }
  }, [mode]);

  const simQuote = useMemo(() => {
    return calculateDynamicDeliveryQuote(
      {
        distanceKm: simKm,
        deliveryType: simType,
        vehicleCategory: simVehicle,
        itemWeightKg: simWeight,
        isFragile: simFragile,
        promoCode: simPromo,
        isPeakPeriod: simPeak,
        allowPromotions: platformConfig.featureFlags.allowPromotions !== false,
      },
      pricingForm
    );
  }, [simKm, simType, simVehicle, simWeight, simFragile, simPromo, simPeak, pricingForm, platformConfig.featureFlags.allowPromotions]);

  const simRemun = useMemo(() => {
    return calculateCourierRemuneration({
      deliveryFeeFCFA: simQuote.finalDeliveryFeeFCFA,
      distanceKm: simKm,
      generalConfig: remunForm,
      commissionsConfig: commForm,
      pricingConfig: pricingForm,
    });
  }, [simQuote.finalDeliveryFeeFCFA, simKm, remunForm, commForm, pricingForm]);

  const simComm = useMemo(() => {
    return calculateCommissionBreakdown({
      deliveryFeeFCFA: simQuote.finalDeliveryFeeFCFA,
      commissionsConfig: commForm,
      pricingConfig: pricingForm,
    });
  }, [simQuote.finalDeliveryFeeFCFA, commForm, pricingForm]);

  const handleSavePricing = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    try {
      const res = await savePlatformConfigSection(
        {
          pricing: pricingForm,
          courierRemuneration: remunForm,
        },
        'Mise à jour des tarifs au km et rémunération générale depuis le Centre de Contrôle'
      );
      if (res.success) {
        showToast('Configuration des tarifs enregistrée. Les commandes passées conservent leur tarif historique.', 'success');
      } else {
        showToast(res.error || 'Erreur lors de la sauvegarde tarifaire.', 'error');
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleCommissionMechanism = async (
    mechanism: 'commissionEnabled' | 'vendorCommissionEnabled' | 'serviceFeeEnabled'
  ) => {
    if (!canManageFinance && !canManagePricing) return;
    const nextEnabled = !(commForm[mechanism] === true);
    const updatedComm: CommissionsConfig = {
      ...commForm,
      [mechanism]: nextEnabled,
    };
    setCommForm(updatedComm);
    setIsSaving(true);

    const labels = {
      commissionEnabled: {
        name: 'commission livreur',
        pct: updatedComm.platformCommissionPercent,
        reasonOn: `Activation de la commission livreur (${updatedComm.platformCommissionPercent}%) sur les frais après POD`,
        reasonOff: `Désactivation de la commission livreur (taux ${updatedComm.platformCommissionPercent}% conservé en attente)`,
        toastOn: `Commission livreur (${updatedComm.platformCommissionPercent}%) activée après confirmation POD.`,
        toastOff: `Commission livreur désactivée (0% appliqué — taux ${updatedComm.platformCommissionPercent}% conservé).`,
      },
      vendorCommissionEnabled: {
        name: 'commission vendeur',
        pct: updatedComm.vendorCommissionPercent,
        reasonOn: `Activation de la commission vendeur (${updatedComm.vendorCommissionPercent}%) après POD`,
        reasonOff: `Désactivation de la commission vendeur (taux ${updatedComm.vendorCommissionPercent}% conservé)`,
        toastOn: `Commission vendeur (${updatedComm.vendorCommissionPercent}%) activée.`,
        toastOff: `Commission vendeur désactivée (0% appliqué — taux ${updatedComm.vendorCommissionPercent}% conservé).`,
      },
      serviceFeeEnabled: {
        name: 'frais de service',
        pct: updatedComm.serviceFeePercent,
        reasonOn: `Activation des frais de service (${updatedComm.serviceFeePercent}%) après POD`,
        reasonOff: `Désactivation des frais de service (taux ${updatedComm.serviceFeePercent}% conservé)`,
        toastOn: `Frais de service (${updatedComm.serviceFeePercent}%) activés.`,
        toastOff: `Frais de service désactivés (0% appliqué — taux ${updatedComm.serviceFeePercent}% conservé).`,
      },
    }[mechanism];

    try {
      const res = await savePlatformConfigSection(
        { commissions: { [mechanism]: nextEnabled } as Partial<CommissionsConfig> },
        nextEnabled ? labels.reasonOn : labels.reasonOff
      );
      if (res.success) {
        showToast(nextEnabled ? labels.toastOn : labels.toastOff, 'success');
        void loadFinanceSummary();
      } else {
        setCommForm((prev) => ({ ...prev, [mechanism]: !nextEnabled }));
        showToast(res.error || `Erreur lors du changement d’état (${labels.name}).`, 'error');
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveCommissions = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    try {
      const res = await savePlatformConfigSection(
        { commissions: commForm },
        'Mise à jour des commissions & frais depuis le Centre de Contrôle'
      );
      if (res.success) {
        showToast('Barème des commissions et frais enregistré.', 'success');
        void loadFinanceSummary();
      } else {
        showToast(res.error || 'Erreur lors de la sauvegarde des commissions.', 'error');
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleExecuteRefund = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!refundForm.targetUid || !refundForm.orderId.trim() || refundForm.reason.trim().length < 3) {
      showToast('Sélectionnez un bénéficiaire, une commande payée (#LL-...) et précisez le motif du remboursement.', 'error');
      return;
    }
    setIsRefunding(true);
    try {
      const token = await authorizedGetIdToken();
      if (!token) return;
      const idempotencyKey = `ref_${refundForm.targetUid}_${Date.now()}`;
      const res = await fetch('/api/admin/refunds', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          targetUid: refundForm.targetUid,
          orderId: refundForm.orderId.trim(),
          amountFCFA: Math.round(Number(refundForm.amountFCFA) || 0),
          reason: refundForm.reason.trim(),
          idempotencyKey,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        showToast(data?.error || 'Échec du remboursement.', 'error');
      } else {
        showToast(`Remboursement crédité avec succès (Nouveau solde : ${formatFCFA(data.balanceAfter)} FCFA).`, 'success');
        setRefundForm({ targetUid: '', orderId: '', amountFCFA: '1000', reason: '' });
        void loadFinanceSummary();
      }
    } finally {
      setIsRefunding(false);
    }
  };

  const addTier = () => {
    const newTier: DistanceTierRule = {
      id: `tier_${Date.now()}`,
      label: 'Nouvelle tranche',
      minKm: 0,
      maxKm: null,
      ratePerKmFCFA: pricingForm.pricePerKmFCFA,
      fixedFeeFCFA: 0,
    };
    setPricingForm((p) => ({ ...p, distanceTiers: [...p.distanceTiers, newTier] }));
  };

  const updateTier = (idx: number, patch: Partial<DistanceTierRule>) => {
    setPricingForm((p) => ({
      ...p,
      distanceTiers: p.distanceTiers.map((t, i) => (i === idx ? { ...t, ...patch } : t)),
    }));
  };

  const removeTier = (idx: number) => {
    setPricingForm((p) => ({
      ...p,
      distanceTiers: p.distanceTiers.filter((_, i) => i !== idx),
    }));
  };

  if (mode === 'finance') {
    const normalizedFinance = normalizeFinanceSummary(financeSummary);
    const kpis = normalizedFinance?.kpis || null;

    return (
      <div className="space-y-6 animate-in fade-in duration-200">
        {financeError && (
          <div className="p-4 rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/60 text-red-900 dark:text-red-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <p className="font-extrabold">Impossible de charger le bilan financier serveur</p>
              <p className="text-red-700 dark:text-red-300 mt-0.5">{financeError}</p>
            </div>
            <button
              type="button"
              onClick={() => void loadFinanceSummary()}
              className="px-3.5 py-2 bg-red-600 hover:bg-red-700 text-white font-bold rounded-xl cursor-pointer shrink-0"
            >
              Réessayer
            </button>
          </div>
        )}

        {/* Financial KPIs */}
        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3">
          {[
            { label: 'CA COD Livré', val: kpis ? `${formatFCFA(kpis.totalTurnoverCOD)} F` : '—', sub: kpis ? `${kpis.deliveredCount} livrée(s)` : undefined, cls: 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white' },
            { label: 'Frais Livrés', val: kpis ? `${formatFCFA(kpis.totalDeliveryFees)} F` : '—', sub: 'Courses livrées', cls: 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-blue-700 dark:text-blue-400' },
            {
              label: 'Comm. Livreurs',
              val: kpis ? `${formatFCFA(kpis.totalPlatformCommissions)} F` : '—',
              sub: kpis && (kpis.estimatedPlatformCommissions || 0) > 0 ? `+ ${formatFCFA(kpis.estimatedPlatformCommissions)} F estimées` : 'Confirmées POD',
              cls: 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-300',
            },
            {
              label: 'Comm. Vendeurs',
              val: kpis ? `${formatFCFA(kpis.totalVendorCommissions)} F` : '—',
              sub: kpis && (kpis.estimatedVendorCommissions || 0) > 0 ? `+ ${formatFCFA(kpis.estimatedVendorCommissions)} F estimées` : 'Confirmées POD',
              cls: 'bg-indigo-50 dark:bg-indigo-950/40 border-indigo-200 dark:border-indigo-800/60 text-indigo-800 dark:text-indigo-300',
            },
            {
              label: 'Frais de Service',
              val: kpis ? `${formatFCFA(kpis.totalServiceFees)} F` : '—',
              sub: kpis && (kpis.estimatedServiceFees || 0) > 0 ? `+ ${formatFCFA(kpis.estimatedServiceFees)} F estimés` : 'Confirmés POD',
              cls: 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/60 text-amber-800 dark:text-amber-300',
            },
            { label: 'Revenus Livreurs', val: kpis ? `${formatFCFA(kpis.totalCourierEarnings)} F` : '—', cls: 'bg-purple-50 dark:bg-purple-950/40 border-purple-200 dark:border-purple-800/60 text-purple-800 dark:text-purple-300' },
            { label: 'Remboursements', val: kpis ? `${formatFCFA(kpis.totalRefundsFCFA)} F` : '—', cls: 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800/60 text-red-800 dark:text-red-300' },
          ].map((k) => (
            <div key={k.label} className={`p-4 rounded-2xl border shadow-2xs ${k.cls}`}>
              <span className="text-[10px] font-bold uppercase opacity-75 block">{k.label}</span>
              <span className="text-base font-black block">{loadingFinance ? '...' : k.val}</span>
              {'sub' in k && k.sub && !loadingFinance && (
                <span className="text-[10px] font-semibold opacity-75 block mt-0.5">{k.sub}</span>
              )}
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Commissions & Fees Config (3 mécanismes strictement indépendants) */}
          <form onSubmit={handleSaveCommissions} className="lg:col-span-6 bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">Barème Commissions &amp; Frais Plateforme</h3>
                <p className="text-slate-500 dark:text-slate-400">Trois mécanismes indépendants calculés uniquement après confirmation finale (POD)</p>
              </div>
              {canManageFinance && (
                <button
                  type="submit"
                  disabled={isSaving}
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold rounded-xl cursor-pointer disabled:opacity-50"
                >
                  {isSaving ? 'Sauvegarde...' : 'Enregistrer'}
                </button>
              )}
            </div>

            {/* A. Commission livreur */}
            <div
              className={`p-3.5 rounded-2xl border space-y-3 transition-colors ${
                commForm.commissionEnabled
                  ? 'bg-emerald-50 dark:bg-emerald-950/35 border-emerald-200 dark:border-emerald-800/70'
                  : 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800/70'
              }`}
            >
              <div className="flex items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-extrabold text-slate-900 dark:text-white">
                      1. Commission livreur (frais de course)
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                        commForm.commissionEnabled
                          ? 'bg-emerald-600 text-white'
                          : 'bg-amber-200 dark:bg-amber-900 text-amber-950 dark:text-amber-200'
                      }`}
                    >
                      {commForm.commissionEnabled
                        ? `Activée (${commForm.platformCommissionPercent}%)`
                        : 'Désactivée (0% appliqué)'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Prélevée uniquement sur les frais dus au livreur après POD. Jamais facturée au vendeur.
                  </p>
                </div>
                {canManageFinance && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(commForm.commissionEnabled)}
                    aria-label="Activer ou désactiver la commission livreur sur les livraisons confirmées"
                    disabled={isSaving}
                    onClick={() => void handleToggleCommissionMechanism('commissionEnabled')}
                    className={`w-12 h-7 flex items-center rounded-full p-1 transition-colors cursor-pointer shrink-0 disabled:opacity-50 ${
                      commForm.commissionEnabled ? 'bg-emerald-600' : 'bg-slate-300 dark:bg-slate-600'
                    }`}
                  >
                    <span
                      className={`bg-white w-5 h-5 rounded-full shadow-md transform transition-transform ${
                        commForm.commissionEnabled ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Taux commission livreur (%)</label>
                  <input
                    type="number"
                    min={0}
                    max={50}
                    step={0.5}
                    value={commForm.platformCommissionPercent}
                    onChange={(e) => setCommForm({ ...commForm, platformCommissionPercent: Number(e.target.value) })}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">
                    Dérogation legacy livreur (%)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={50}
                    step={0.5}
                    value={commForm.courierCommissionPercent}
                    onChange={(e) => setCommForm({ ...commForm, courierCommissionPercent: Number(e.target.value) })}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                  />
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    Champ hérité (fallback uniquement si le taux principal est absent). Le taux commission livreur ci-dessus reste prioritaire.
                  </p>
                </div>
              </div>
            </div>

            {/* B. Commission vendeur (indépendante) */}
            <div
              className={`p-3.5 rounded-2xl border space-y-3 transition-colors ${
                commForm.vendorCommissionEnabled
                  ? 'bg-indigo-50 dark:bg-indigo-950/35 border-indigo-200 dark:border-indigo-800/70'
                  : 'bg-slate-50 dark:bg-slate-800/40 border-slate-200 dark:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-extrabold text-slate-900 dark:text-white">
                      2. Commission vendeur (indépendante)
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                        commForm.vendorCommissionEnabled
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      {commForm.vendorCommissionEnabled
                        ? `Activée (${commForm.vendorCommissionPercent}%)`
                        : 'Désactivée (0%)'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Contrôlée exclusivement par cet interrupteur (OFF et 0% par défaut). Indépendante de la commission livreur.
                  </p>
                </div>
                {canManageFinance && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(commForm.vendorCommissionEnabled)}
                    aria-label="Activer ou désactiver la commission vendeur"
                    disabled={isSaving}
                    onClick={() => void handleToggleCommissionMechanism('vendorCommissionEnabled')}
                    className={`w-12 h-7 flex items-center rounded-full p-1 transition-colors cursor-pointer shrink-0 disabled:opacity-50 ${
                      commForm.vendorCommissionEnabled ? 'bg-indigo-600' : 'bg-slate-300 dark:bg-slate-600'
                    }`}
                  >
                    <span
                      className={`bg-white w-5 h-5 rounded-full shadow-md transform transition-transform ${
                        commForm.vendorCommissionEnabled ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                )}
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Taux commission vendeur (%)</label>
                <input
                  type="number"
                  min={0}
                  max={50}
                  step={0.5}
                  value={commForm.vendorCommissionPercent}
                  onChange={(e) => setCommForm({ ...commForm, vendorCommissionPercent: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
            </div>

            {/* C. Frais de service (indépendants) */}
            <div
              className={`p-3.5 rounded-2xl border space-y-3 transition-colors ${
                commForm.serviceFeeEnabled
                  ? 'bg-sky-50 dark:bg-sky-950/35 border-sky-200 dark:border-sky-800/70'
                  : 'bg-slate-50 dark:bg-slate-800/40 border-slate-200 dark:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-extrabold text-slate-900 dark:text-white">
                      3. Frais de service plateforme (indépendants)
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                        commForm.serviceFeeEnabled
                          ? 'bg-sky-600 text-white'
                          : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      {commForm.serviceFeeEnabled
                        ? `Activés (${commForm.serviceFeePercent}%)`
                        : 'Désactivés (0%)'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Contrôlés exclusivement par cet interrupteur (OFF et 0% par défaut). Indépendants des commissions.
                  </p>
                </div>
                {canManageFinance && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(commForm.serviceFeeEnabled)}
                    aria-label="Activer ou désactiver les frais de service"
                    disabled={isSaving}
                    onClick={() => void handleToggleCommissionMechanism('serviceFeeEnabled')}
                    className={`w-12 h-7 flex items-center rounded-full p-1 transition-colors cursor-pointer shrink-0 disabled:opacity-50 ${
                      commForm.serviceFeeEnabled ? 'bg-sky-600' : 'bg-slate-300 dark:bg-slate-600'
                    }`}
                  >
                    <span
                      className={`bg-white w-5 h-5 rounded-full shadow-md transform transition-transform ${
                        commForm.serviceFeeEnabled ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                )}
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Taux frais de service (%)</label>
                <input
                  type="number"
                  min={0}
                  max={30}
                  step={0.5}
                  value={commForm.serviceFeePercent}
                  onChange={(e) => setCommForm({ ...commForm, serviceFeePercent: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Frais de retrait (%)</label>
                <input
                  type="number"
                  min={0}
                  max={15}
                  step={0.5}
                  value={commForm.withdrawalFeePercent}
                  onChange={(e) => setCommForm({ ...commForm, withdrawalFeePercent: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Frais fixe retrait (FCFA)</label>
                <input
                  type="number"
                  min={0}
                  value={commForm.withdrawalFixedFeeFCFA}
                  onChange={(e) => setCommForm({ ...commForm, withdrawalFixedFeeFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
            </div>
          </form>

          {/* Transactional Idempotent Refund Form */}
          <form onSubmit={handleExecuteRefund} className="lg:col-span-6 bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4 text-xs">
            <div className="border-b border-slate-100 dark:border-slate-800 pb-3">
              <h3 className="text-sm font-extrabold text-red-700 dark:text-red-400">Remboursement Transactionnel Sécurisé</h3>
              <p className="text-slate-500 dark:text-slate-400">Crédit atomique du portefeuille bénéficiaire avec écriture au grand livre &amp; journal d’audit</p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Bénéficiaire (Vendeur ou Livreur) *</label>
                <select
                  required
                  value={refundForm.targetUid}
                  onChange={(e) => setRefundForm({ ...refundForm, targetUid: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl font-bold"
                >
                  <option value="">-- Sélectionner un compte --</option>
                  {merchants.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.storeName} ({m.managerName})
                    </option>
                  ))}
                  {couriers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({formatFCFA(c.walletBalanceFCFA)} F)
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Montant (FCFA) *</label>
                <input
                  type="number"
                  required
                  min={50}
                  value={refundForm.amountFCFA}
                  onChange={(e) => setRefundForm({ ...refundForm, amountFCFA: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl font-bold"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Référence course payée *</label>
                <input
                  required
                  list="refund-orders-list"
                  value={refundForm.orderId}
                  onChange={(e) => setRefundForm({ ...refundForm, orderId: e.target.value })}
                  placeholder="#LL-..."
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
                <datalist id="refund-orders-list">
                  {deliveries.slice(0, 40).map((d) => (
                    <option key={d.id} value={d.id} />
                  ))}
                </datalist>
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Motif officiel *</label>
                <input
                  required
                  value={refundForm.reason}
                  onChange={(e) => setRefundForm({ ...refundForm, reason: e.target.value })}
                  placeholder="Ex: Surfacturation / Colis annulé"
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
            </div>
            {canRefund && (
              <button
                type="submit"
                disabled={isRefunding}
                className="px-4 py-2.5 bg-red-600 hover:bg-red-700 text-white font-extrabold rounded-xl cursor-pointer disabled:opacity-50"
              >
                {isRefunding ? 'Exécution transactionnelle...' : 'Exécuter le Remboursement'}
              </button>
            )}
          </form>
        </div>

        {/* Ledger & Export */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4 text-xs">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
              Journal des Transactions &amp; Remboursements ({(normalizedFinance?.transactions || []).length})
            </h3>
            <button
              type="button"
              onClick={() => {
                const rows = (normalizedFinance?.transactions || []).map((t) => [
                  t.id,
                  t.uid,
                  t.type,
                  t.direction,
                  t.amountFCFA,
                  t.note,
                  t.createdAtIso,
                ]);
                downloadCsvFile(
                  `livralink-finance-${new Date().toISOString().slice(0, 10)}.csv`,
                  ['ID', 'UID', 'Type', 'Direction', 'MontantFCFA', 'Note', 'Date'],
                  rows
                );
              }}
              className="px-3 py-1.5 bg-slate-900 dark:bg-slate-800 dark:hover:bg-slate-700 text-white font-bold rounded-xl cursor-pointer"
            >
              Export CSV Financier
            </button>
          </div>
          <div className="overflow-x-auto max-h-72">
            <table className="w-full text-left">
              <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-700 text-[10px] uppercase text-slate-500 dark:text-slate-400">
                <tr>
                  <th className="px-3 py-2">Réf</th>
                  <th className="px-3 py-2">Compte</th>
                  <th className="px-3 py-2">Type</th>
                  <th className="px-3 py-2">Motif / Note</th>
                  <th className="px-3 py-2 text-right">Montant</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {(normalizedFinance?.transactions || []).map((tx) => (
                  <tr key={tx.id}>
                    <td className="px-3 py-2 font-mono text-[11px] dark:text-slate-300">{tx.id}</td>
                    <td className="px-3 py-2 dark:text-slate-200">{tx.uid}</td>
                    <td className="px-3 py-2 font-bold dark:text-white">{tx.type}</td>
                    <td className="px-3 py-2 text-slate-600 dark:text-slate-400">{tx.note}</td>
                    <td className={`px-3 py-2 text-right font-extrabold ${tx.direction === 'credit' ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}`}>
                      {tx.direction === 'credit' ? '+' : '-'}{formatFCFA(tx.amountFCFA)} F
                    </td>
                  </tr>
                ))}
                {(!normalizedFinance || normalizedFinance.transactions.length === 0) && (
                  <tr>
                    <td colSpan={5} className="p-6 text-center text-slate-400 dark:text-slate-500">
                      {financeError ? 'Données indisponibles suite à une erreur serveur.' : 'Aucune transaction enregistrée dans le grand livre.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    );
  }

  // MODE === 'pricing'
  return (
    <form onSubmit={handleSavePricing} className="space-y-6 animate-in fade-in duration-200">
      <div className="bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="text-xs text-amber-950 dark:text-amber-200">
          <p className="font-extrabold">Protection Historique des Commandes Activée</p>
          <p>
            Chaque modification des tarifs s’applique immédiatement aux <strong>nouvelles</strong> livraisons. Les courses déjà créées conservent définitivement leur <code className="font-mono">pricingSnapshot</code> d’origine.
          </p>
        </div>
        {canManagePricing && (
          <button
            type="submit"
            disabled={isSaving}
            className="px-5 py-2.5 bg-slate-900 hover:bg-slate-800 dark:bg-amber-400 dark:hover:bg-amber-300 text-amber-300 dark:text-slate-950 font-extrabold rounded-xl text-xs shadow-sm cursor-pointer shrink-0 disabled:opacity-50"
          >
            {isSaving ? 'Sauvegarde...' : 'Enregistrer toute la tarification'}
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Core Per-Km & Surcharges + Tiers */}
        <div className="lg:col-span-7 space-y-5 text-xs">
          <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4">
            <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">1. Tarifs de base au kilomètre &amp; Plafonds</h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Prix / km (FCFA)</label>
                <input
                  type="number"
                  min={0}
                  value={pricingForm.pricePerKmFCFA}
                  onChange={(e) => setPricingForm({ ...pricingForm, pricePerKmFCFA: Number(e.target.value), extraPerKmFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl font-bold"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Minimum (FCFA)</label>
                <input
                  type="number"
                  min={50}
                  value={pricingForm.minDeliveryFeeFCFA}
                  onChange={(e) => setPricingForm({ ...pricingForm, minDeliveryFeeFCFA: Number(e.target.value), baseFeeFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Maximum (FCFA)</label>
                <input
                  type="number"
                  min={500}
                  value={pricingForm.maxDeliveryFeeFCFA}
                  onChange={(e) => setPricingForm({ ...pricingForm, maxDeliveryFeeFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Prise en charge fixe</label>
                <input
                  type="number"
                  min={0}
                  value={pricingForm.fixedPickupFeeFCFA}
                  onChange={(e) => setPricingForm({ ...pricingForm, fixedPickupFeeFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Palier arrondi (FCFA)</label>
                <input
                  type="number"
                  min={1}
                  value={pricingForm.roundingStepFCFA}
                  onChange={(e) => setPricingForm({ ...pricingForm, roundingStepFCFA: Number(e.target.value) || 50 })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Supplément fragile</label>
                <input
                  type="number"
                  min={0}
                  value={pricingForm.fragileSurchargeFCFA}
                  onChange={(e) => setPricingForm({ ...pricingForm, fragileSurchargeFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Suppl. poids &gt;5kg (/kg)</label>
                <input
                  type="number"
                  min={0}
                  value={pricingForm.weightSurchargePerKgFCFA}
                  onChange={(e) => setPricingForm({ ...pricingForm, weightSurchargePerKgFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Majoration Nuit/Pointe (%)</label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={pricingForm.nightOrPeakSurchargePercent}
                  onChange={(e) => setPricingForm({ ...pricingForm, nightOrPeakSurchargePercent: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
            </div>
          </div>

          {/* Tranches de distance */}
          <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">2. Tranches de Distance</h3>
              <button type="button" onClick={addTier} className="px-3 py-1 bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 font-bold rounded-xl cursor-pointer">
                + Ajouter tranche
              </button>
            </div>
            <div className="space-y-2">
              {pricingForm.distanceTiers.map((tier, idx) => (
                <div key={tier.id} className="grid grid-cols-12 gap-2 items-center p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700">
                  <input
                    value={tier.label}
                    onChange={(e) => updateTier(idx, { label: e.target.value })}
                    className="col-span-4 px-2 py-1 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 dark:text-slate-100"
                    placeholder="Libellé"
                  />
                  <input
                    type="number"
                    min={0}
                    value={tier.minKm}
                    onChange={(e) => updateTier(idx, { minKm: Number(e.target.value) })}
                    className="col-span-2 px-2 py-1 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 dark:text-slate-100"
                    placeholder="Min km"
                  />
                  <input
                    type="number"
                    min={0}
                    value={tier.maxKm ?? ''}
                    onChange={(e) => updateTier(idx, { maxKm: e.target.value === '' ? null : Number(e.target.value) })}
                    className="col-span-2 px-2 py-1 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 dark:text-slate-100"
                    placeholder="Max (∞)"
                  />
                  <input
                    type="number"
                    min={0}
                    value={tier.ratePerKmFCFA}
                    onChange={(e) => updateTier(idx, { ratePerKmFCFA: Number(e.target.value) })}
                    className="col-span-2 px-2 py-1 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 dark:text-slate-100 font-bold"
                    placeholder="F/km"
                  />
                  <button
                    type="button"
                    onClick={() => removeTier(idx)}
                    className="col-span-2 text-red-600 dark:text-red-400 font-bold cursor-pointer text-center"
                  >
                    Retirer
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Delivery Types & Vehicle Multipliers & Promos */}
          <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4">
            <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">3. Types, Véhicules &amp; Promotions</h3>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="font-bold text-slate-600 dark:text-slate-400 block mb-1">Coeff. Express</label>
                <input
                  type="number"
                  step={0.05}
                  min={1}
                  value={pricingForm.deliveryTypes.expressMultiplier}
                  onChange={(e) =>
                    setPricingForm({
                      ...pricingForm,
                      deliveryTypes: { ...pricingForm.deliveryTypes, expressMultiplier: Number(e.target.value) },
                    })
                  }
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-600 dark:text-slate-400 block mb-1">Coeff. Urgent</label>
                <input
                  type="number"
                  step={0.05}
                  min={1}
                  value={pricingForm.deliveryTypes.urgentMultiplier}
                  onChange={(e) =>
                    setPricingForm({
                      ...pricingForm,
                      deliveryTypes: { ...pricingForm.deliveryTypes, urgentMultiplier: Number(e.target.value) },
                    })
                  }
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-600 dark:text-slate-400 block mb-1">Fixe Urgent (FCFA)</label>
                <input
                  type="number"
                  min={0}
                  value={pricingForm.deliveryTypes.urgentFixedExtraFCFA}
                  onChange={(e) =>
                    setPricingForm({
                      ...pricingForm,
                      deliveryTypes: { ...pricingForm.deliveryTypes, urgentFixedExtraFCFA: Number(e.target.value) },
                    })
                  }
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
            </div>

            <div className="grid grid-cols-4 gap-2">
              {(['moto', 'tricycle', 'voiture', 'camionnette'] as const).map((v) => (
                <div key={v}>
                  <label className="font-bold text-slate-600 dark:text-slate-400 capitalize block mb-1">{v} (x)</label>
                  <input
                    type="number"
                    step={0.05}
                    min={0.5}
                    value={pricingForm.vehicleMultipliers[v]}
                    onChange={(e) =>
                      setPricingForm({
                        ...pricingForm,
                        vehicleMultipliers: { ...pricingForm.vehicleMultipliers, [v]: Number(e.target.value) },
                      })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                  />
                </div>
              ))}
            </div>

            <div className="grid grid-cols-3 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
              <div>
                <label className="font-bold text-slate-600 dark:text-slate-400 block mb-1">Code Promo Actif</label>
                <input
                  value={pricingForm.activePromoCode}
                  onChange={(e) => setPricingForm({ ...pricingForm, activePromoCode: e.target.value.toUpperCase() })}
                  placeholder="EX: LIVRA10"
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl font-mono"
                />
              </div>
              <div>
                <label className="font-bold text-slate-600 dark:text-slate-400 block mb-1">Réduction (%)</label>
                <input
                  type="number"
                  min={0}
                  max={80}
                  value={pricingForm.promoDiscountPercent}
                  onChange={(e) => setPricingForm({ ...pricingForm, promoDiscountPercent: Number(e.target.value) })}
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-600 dark:text-slate-400 block mb-1">Plafond promo (F)</label>
                <input
                  type="number"
                  min={0}
                  value={pricingForm.promoMaxDiscountFCFA}
                  onChange={(e) => setPricingForm({ ...pricingForm, promoMaxDiscountFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Right: General Courier Remuneration + Live Simulator */}
        <div className="lg:col-span-5 space-y-5 text-xs">
          <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-3">
            <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">4. Rémunération Générale des Livreurs</h3>
            <p className="text-slate-500 dark:text-slate-400">Appliquée par défaut à tous les livreurs sauf dérogation individuelle.</p>
            <div>
              <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Mode de calcul</label>
              <select
                value={remunForm.mode}
                onChange={(e) => setRemunForm({ ...remunForm, mode: e.target.value as any })}
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl font-bold"
              >
                <option value="percentage_of_fee">Pourcentage du tarif course</option>
                <option value="per_km_plus_base">Forfait fixe + Tarif / km livreur</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Part livreur (%)</label>
                <input
                  type="number"
                  min={10}
                  max={100}
                  value={remunForm.courierSharePercent}
                  onChange={(e) => setRemunForm({ ...remunForm, courierSharePercent: Number(e.target.value) })}
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Tarif / km livreur (F)</label>
                <input
                  type="number"
                  min={0}
                  value={remunForm.perKmFCFA}
                  onChange={(e) => setRemunForm({ ...remunForm, perKmFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Minimum garanti (F)</label>
                <input
                  type="number"
                  min={50}
                  value={remunForm.minEarningFCFA}
                  onChange={(e) => setRemunForm({ ...remunForm, minEarningFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Bonus pointe / course</label>
                <input
                  type="number"
                  min={0}
                  value={remunForm.peakBonusFCFA}
                  onChange={(e) => setRemunForm({ ...remunForm, peakBonusFCFA: Number(e.target.value) })}
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
              </div>
            </div>
          </div>

          {/* Live Simulator */}
          <div className="bg-slate-900 text-white p-5 rounded-3xl border border-slate-800 space-y-4">
            <h3 className="text-sm font-extrabold text-amber-300 flex items-center gap-2">
              <Calculator className="w-4 h-4" />
              <span>Simulateur Tarifaire en Direct</span>
            </h3>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="text-slate-400 block mb-1">Distance (km)</label>
                <input
                  type="number"
                  min={0.5}
                  step={0.5}
                  value={simKm}
                  onChange={(e) => setSimKm(Number(e.target.value) || 1)}
                  className="w-full px-3 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-white"
                />
              </div>
              <div>
                <label className="text-slate-400 block mb-1">Type de livraison</label>
                <select
                  value={simType}
                  onChange={(e) => setSimType(e.target.value as any)}
                  className="w-full px-3 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-white"
                >
                  <option value="standard">Standard</option>
                  <option value="express">Express</option>
                  <option value="urgent">Urgent</option>
                </select>
              </div>
              <div>
                <label className="text-slate-400 block mb-1">Véhicule</label>
                <select
                  value={simVehicle}
                  onChange={(e) => setSimVehicle(e.target.value as any)}
                  className="w-full px-3 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-white"
                >
                  <option value="moto">Moto</option>
                  <option value="tricycle">Tricycle</option>
                  <option value="voiture">Voiture</option>
                  <option value="camionnette">Camionnette</option>
                </select>
              </div>
              <div>
                <label className="text-slate-400 block mb-1">Poids (kg) / Promo</label>
                <div className="flex gap-1.5">
                  <input
                    type="number"
                    min={0.5}
                    value={simWeight}
                    onChange={(e) => setSimWeight(Number(e.target.value) || 1)}
                    className="w-16 px-2 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-white"
                  />
                  <input
                    value={simPromo}
                    onChange={(e) => setSimPromo(e.target.value.toUpperCase())}
                    placeholder="Code promo"
                    className="flex-1 px-2 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-white"
                  />
                </div>
              </div>
            </div>
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={simFragile} onChange={(e) => setSimFragile(e.target.checked)} />
                <span>Colis fragile</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={simPeak} onChange={(e) => setSimPeak(e.target.checked)} />
                <span>Heure de pointe / nuit</span>
              </label>
            </div>

            <div className="p-4 rounded-2xl bg-slate-800/80 border border-slate-700 space-y-2">
              <div className="flex justify-between">
                <span className="text-slate-300">Tarif km effectif ({simQuote.pricePerKmFCFA} F/km)</span>
                <strong>{simQuote.distanceChargeFCFA.toLocaleString('fr-FR')} FCFA</strong>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-300">Prise en charge &amp; suppléments</span>
                <strong>
                  {(
                    simQuote.pickupFixedFeeFCFA +
                    simQuote.deliveryTypeSurchargeFCFA +
                    simQuote.fragileSurchargeFCFA +
                    simQuote.weightSurchargeFCFA +
                    simQuote.peakSurchargeFCFA
                  ).toLocaleString('fr-FR')}{' '}
                  FCFA
                </strong>
              </div>
              {simQuote.promoDiscountFCFA > 0 && (
                <div className="flex justify-between text-emerald-300">
                  <span>Remise promo</span>
                  <strong>-{simQuote.promoDiscountFCFA.toLocaleString('fr-FR')} FCFA</strong>
                </div>
              )}
              <div className="pt-2 border-t border-slate-700 flex justify-between text-sm">
                <span className="font-bold text-amber-300">Tarif Final Client</span>
                <strong className="text-amber-300">{simQuote.finalDeliveryFeeFCFA.toLocaleString('fr-FR')} FCFA</strong>
              </div>
              <div className="flex justify-between text-emerald-300">
                <span>Gain Net Livreur estimé</span>
                <strong>{simRemun.netCourierEarningFCFA.toLocaleString('fr-FR')} FCFA</strong>
              </div>
              <div className="flex justify-between text-slate-300 text-[11px]">
                <span>
                  Commission livreur ({commForm.commissionEnabled ? `ON · ${commForm.platformCommissionPercent}%` : 'OFF'})
                </span>
                <strong>{simComm.platformCommissionFCFA.toLocaleString('fr-FR')} FCFA</strong>
              </div>
              <div className="flex justify-between text-slate-300 text-[11px]">
                <span>
                  Commission vendeur ({commForm.vendorCommissionEnabled ? `ON · ${commForm.vendorCommissionPercent}%` : 'OFF'})
                </span>
                <strong>{simComm.vendorCommissionFCFA.toLocaleString('fr-FR')} FCFA</strong>
              </div>
              <div className="flex justify-between text-slate-300 text-[11px]">
                <span>
                  Frais de service ({commForm.serviceFeeEnabled ? `ON · ${commForm.serviceFeePercent}%` : 'OFF'})
                </span>
                <strong>{simComm.serviceFeeFCFA.toLocaleString('fr-FR')} FCFA</strong>
              </div>
              <div className="flex justify-between text-blue-300 pt-1 border-t border-slate-700">
                <span>Revenu Net Plateforme estimé</span>
                <strong>{simComm.totalPlatformRevenueFCFA.toLocaleString('fr-FR')} FCFA</strong>
              </div>
            </div>
          </div>
        </div>
      </div>
    </form>
  );
};
