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

  // Finance summary + refunds + settlements
  const [financeSummary, setFinanceSummary] = useState<any | null>(null);
  const [refundItems, setRefundItems] = useState<any[]>([]);
  const [settlementItems, setSettlementItems] = useState<any[]>([]);
  const [loadingFinance, setLoadingFinance] = useState(false);
  const [financeError, setFinanceError] = useState<string | null>(null);
  const [refundForm, setRefundForm] = useState({
    targetUid: '',
    orderId: '',
    amountFCFA: '1000',
    reason: '',
    vendorReversalFCFA: '',
    courierReversalFCFA: '',
    commissionReversalFCFA: '',
  });
  const [isRefunding, setIsRefunding] = useState(false);
  const [activeRefundActionId, setActiveRefundActionId] = useState<string | null>(null);
  const [refundCompleteForm, setRefundCompleteForm] = useState({
    externalRefundRef: '',
    proofUrl: '',
    failReason: '',
    vendorReversalFCFA: '',
    courierReversalFCFA: '',
    commissionReversalFCFA: '',
  });
  const [isClosingRefund, setIsClosingRefund] = useState(false);
  const [settlementForm, setSettlementForm] = useState({
    batchReference: '',
    settledDateIso: new Date().toISOString().slice(0, 10),
    grossAmountFCFA: '',
    netReceivedAmountFCFA: '',
    proofUrl: '',
    orderDocIds: '',
    notes: '',
  });
  const [isSavingSettlement, setIsSavingSettlement] = useState(false);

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
      const headers = { Authorization: `Bearer ${token}` };
      const [res, refRes, stlRes] = await Promise.all([
        fetch('/api/admin/finance/summary', { headers }),
        fetch('/api/admin/refunds', { headers }).catch(() => null),
        fetch('/api/admin/settlements', { headers }).catch(() => null),
      ]);
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        setFinanceSummary(data);
        setFinanceError(null);
      } else {
        setFinanceSummary(null);
        setFinanceError(data?.error || `Erreur serveur lors du chargement du bilan financier (HTTP ${res.status}).`);
      }
      if (refRes && refRes.ok) {
        const refData = await refRes.json().catch(() => null);
        if (refData?.success && Array.isArray(refData.items)) setRefundItems(refData.items);
      }
      if (stlRes && stlRes.ok) {
        const stlData = await stlRes.json().catch(() => null);
        if (stlData?.success && Array.isArray(stlData.items)) setSettlementItems(stlData.items);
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
    if (mechanism === 'vendorCommissionEnabled' || mechanism === 'serviceFeeEnabled') {
      showToast(
        'Politique métier verrouillée : la commission vendeur et les frais de service restent désactivés à 0%.',
        'info'
      );
      return;
    }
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
      showToast('Sélectionnez un bénéficiaire, une commande payée et précisez le motif du remboursement.', 'error');
      return;
    }
    setIsRefunding(true);
    try {
      const token = await authorizedGetIdToken();
      if (!token) return;
      const payload: Record<string, any> = {
        orderId: refundForm.orderId.trim(),
        targetUid: refundForm.targetUid.trim(),
        amountFCFA: Math.round(Number(refundForm.amountFCFA) || 0),
        reason: refundForm.reason.trim(),
      };
      if (refundForm.vendorReversalFCFA.trim() !== '') {
        payload.vendorReversalFCFA = Number(refundForm.vendorReversalFCFA.trim());
      }
      if (refundForm.courierReversalFCFA.trim() !== '') {
        payload.courierReversalFCFA = Number(refundForm.courierReversalFCFA.trim());
      }
      if (refundForm.commissionReversalFCFA.trim() !== '') {
        payload.commissionReversalFCFA = Number(refundForm.commissionReversalFCFA.trim());
      }
      const res = await fetch('/api/admin/refunds/request', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        showToast(data?.error || 'Échec de création de la demande de remboursement.', 'error');
      } else {
        showToast(
          `Demande de remboursement créée (${data.refund?.id || ''}). Aucun virement SasPay exécuté : clôturez-la avec référence externe et preuve Storage.`,
          'info'
        );
        setRefundForm({
          targetUid: '',
          orderId: '',
          amountFCFA: '1000',
          reason: '',
          vendorReversalFCFA: '',
          courierReversalFCFA: '',
          commissionReversalFCFA: '',
        });
        void loadFinanceSummary();
      }
    } finally {
      setIsRefunding(false);
    }
  };

  const handleCompleteRefund = async (refundItem: any) => {
    if (!refundCompleteForm.externalRefundRef.trim() || !refundCompleteForm.proofUrl.trim()) {
      showToast('Référence externe de remboursement et URL/chemin Firebase Storage (refund_proofs/...) obligatoires.', 'error');
      return;
    }
    setIsClosingRefund(true);
    try {
      const token = await authorizedGetIdToken();
      if (!token) return;
      const body: Record<string, any> = {
        externalRefundRef: refundCompleteForm.externalRefundRef.trim(),
        proofUrl: refundCompleteForm.proofUrl.trim(),
      };
      if (refundCompleteForm.vendorReversalFCFA.trim() !== '') body.vendorReversalFCFA = Number(refundCompleteForm.vendorReversalFCFA.trim());
      if (refundCompleteForm.courierReversalFCFA.trim() !== '') body.courierReversalFCFA = Number(refundCompleteForm.courierReversalFCFA.trim());
      if (refundCompleteForm.commissionReversalFCFA.trim() !== '') body.commissionReversalFCFA = Number(refundCompleteForm.commissionReversalFCFA.trim());

      const res = await fetch(`/api/admin/refunds/${encodeURIComponent(refundItem.id)}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        showToast(data?.error || 'Impossible de clôturer le remboursement.', 'error');
      } else {
        showToast('Remboursement manuel clôturé et contre-passé au grand livre.', 'success');
        setActiveRefundActionId(null);
        setRefundCompleteForm({ externalRefundRef: '', proofUrl: '', failReason: '', vendorReversalFCFA: '', courierReversalFCFA: '', commissionReversalFCFA: '' });
        void loadFinanceSummary();
      }
    } finally {
      setIsClosingRefund(false);
    }
  };

  const handleFailRefund = async (refundItem: any) => {
    if (refundCompleteForm.failReason.trim().length < 3) {
      showToast('Précisez le motif d’échec (min 3 caractères).', 'error');
      return;
    }
    setIsClosingRefund(true);
    try {
      const token = await authorizedGetIdToken();
      if (!token) return;
      const res = await fetch(`/api/admin/refunds/${encodeURIComponent(refundItem.id)}/fail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ reason: refundCompleteForm.failReason.trim() }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        showToast(data?.error || 'Impossible de marquer la demande en échec.', 'error');
      } else {
        showToast('Demande marquée en échec et verrou de remboursement libéré.', 'info');
        setActiveRefundActionId(null);
        setRefundCompleteForm({ externalRefundRef: '', proofUrl: '', failReason: '', vendorReversalFCFA: '', courierReversalFCFA: '', commissionReversalFCFA: '' });
        void loadFinanceSummary();
      }
    } finally {
      setIsClosingRefund(false);
    }
  };

  const handleCreateSettlementBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    const orderDocIds = settlementForm.orderDocIds
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!settlementForm.batchReference.trim() || !settlementForm.settledDateIso.trim() || !settlementForm.proofUrl.trim() || orderDocIds.length === 0) {
      showToast('Référence de lot, date de règlement, preuve Storage (refund_proofs/...) et au moins un ID de commande requis.', 'error');
      return;
    }
    const trimmedDate = settlementForm.settledDateIso.trim();
    setIsSavingSettlement(true);
    try {
      const token = await authorizedGetIdToken();
      if (!token) return;
      const res = await fetch('/api/admin/settlements', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          batchReference: settlementForm.batchReference.trim(),
          settledDateIso: trimmedDate,
          grossAmountFCFA: Math.round(Number(settlementForm.grossAmountFCFA) || 0),
          netReceivedAmountFCFA: Math.round(Number(settlementForm.netReceivedAmountFCFA) || 0),
          proofUrl: settlementForm.proofUrl.trim(),
          orderDocIds,
          notes: settlementForm.notes.trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        showToast(data?.error || 'Échec du rapprochement du lot SasPay.', 'error');
      } else {
        showToast(`Lot de règlement ${data.batchId} rapproché (${(data.settledOrders || []).length} commande(s)).`, 'success');
        setSettlementForm({
          batchReference: '',
          settledDateIso: new Date().toISOString().slice(0, 10),
          grossAmountFCFA: '',
          netReceivedAmountFCFA: '',
          proofUrl: '',
          orderDocIds: '',
          notes: '',
        });
        void loadFinanceSummary();
      }
    } finally {
      setIsSavingSettlement(false);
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

        {/* Financial KPIs (Segregated 8-compartment view) */}
        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3">
          {[
            { label: 'Paiements en ligne', val: kpis ? `${formatFCFA(kpis.onlinePaymentsCollectedFCFA)} F` : '—', sub: 'Options 2 & 3 (SasPay)', cls: 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-blue-700 dark:text-blue-400' },
            { label: 'Espèces Option 1', val: kpis ? `${formatFCFA(kpis.cashCollectedOption1FCFA)} F` : '—', sub: 'Non retirable (journal cash)', cls: 'bg-amber-50 dark:bg-amber-950/35 border-amber-200 dark:border-amber-800/60 text-amber-800 dark:text-amber-300' },
            { label: 'En attente POD', val: kpis ? `${formatFCFA(kpis.pendingEscrowFCFA)} F` : '—', sub: 'Registre interne (escrow)', cls: 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white' },
            { label: 'Fonds Réglés', val: kpis ? `${formatFCFA(kpis.settledFundsFCFA)} F` : '—', sub: kpis ? `Non réglés : ${formatFCFA(kpis.unsettledFundsFCFA)} F` : undefined, cls: 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-300' },
            {
              label: 'Comm. Livreurs',
              val: kpis ? `${formatFCFA(kpis.totalPlatformCommissions)} F` : '—',
              sub: kpis && (kpis.estimatedPlatformCommissions || 0) > 0 ? `+ ${formatFCFA(kpis.estimatedPlatformCommissions)} F estimées` : 'Confirmées POD',
              cls: 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-300',
            },
            {
              label: 'Dettes Ouvertes',
              val: kpis ? `${formatFCFA(kpis.openCommissionDebtsFCFA + kpis.openRegularizationDebtsFCFA)} F` : '—',
              sub: kpis ? `Comm. ${formatFCFA(kpis.openCommissionDebtsFCFA)} • Régul. ${formatFCFA(kpis.openRegularizationDebtsFCFA)}` : undefined,
              cls: 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-300',
            },
            {
              label: 'Remboursements',
              val: kpis ? `${formatFCFA(kpis.totalRefundsFCFA)} F` : '—',
              sub: kpis ? `${kpis.pendingRefundsCount} en attente • Legacy ${formatFCFA(kpis.legacyFrozenTotalFCFA)} F` : undefined,
              cls: 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800/60 text-red-800 dark:text-red-300',
            },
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
        {kpis && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
            <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <span className="text-slate-500 dark:text-slate-400 font-semibold">Soldes vendeurs</span>
              <span className="font-black dark:text-white">{formatFCFA(kpis.vendorWalletsTotalFCFA)} F</span>
            </div>
            <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <span className="text-slate-500 dark:text-slate-400 font-semibold">Soldes livreurs</span>
              <span className="font-black dark:text-white">{formatFCFA(kpis.courierWalletsTotalFCFA)} F</span>
            </div>
            <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <span className="text-slate-500 dark:text-slate-400 font-semibold">Retraits réussis</span>
              <span className="font-black text-emerald-700 dark:text-emerald-400">{formatFCFA(kpis.payoutsSucceeded)} F</span>
            </div>
            <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <span className="text-slate-500 dark:text-slate-400 font-semibold">Anciens soldes gelés</span>
              <span className="font-black text-amber-700 dark:text-amber-400">{formatFCFA(kpis.legacyFrozenTotalFCFA)} F</span>
            </div>
          </div>
        )}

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

            {/* B. Commission vendeur (verrouillée à 0%) */}
            <div className="p-3.5 rounded-2xl border space-y-2 bg-slate-50 dark:bg-slate-800/40 border-slate-200 dark:border-slate-700">
              <div className="flex items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-extrabold text-slate-900 dark:text-white">
                      2. Commission vendeur (verrouillée)
                    </span>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                      Désactivée · 0%
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Verrouillée par la spécification validée (`vendorCommissionEnabled = false`, `0%`). Aucun prélèvement sur le prix produit vendeur.
                  </p>
                </div>
              </div>
              <input
                type="number"
                disabled
                value={0}
                readOnly
                className="w-full px-3 py-2 border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 text-slate-500 rounded-xl cursor-not-allowed"
              />
            </div>

            {/* C. Frais de service (verrouillés à 0%) */}
            <div className="p-3.5 rounded-2xl border space-y-2 bg-slate-50 dark:bg-slate-800/40 border-slate-200 dark:border-slate-700">
              <div className="flex items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-extrabold text-slate-900 dark:text-white">
                      3. Frais de service plateforme (verrouillés)
                    </span>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                      Désactivés · 0%
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Verrouillés par la spécification validée (`serviceFeeEnabled = false`, `0%`).
                  </p>
                </div>
              </div>
              <input
                type="number"
                disabled
                value={0}
                readOnly
                className="w-full px-3 py-2 border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 text-slate-500 rounded-xl cursor-not-allowed"
              />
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

          {/* Refund Request Form (manual verified workflow) */}
          <form onSubmit={handleExecuteRefund} className="lg:col-span-6 bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4 text-xs">
            <div className="border-b border-slate-100 dark:border-slate-800 pb-3">
              <h3 className="text-sm font-extrabold text-red-700 dark:text-red-400">Demande de Remboursement Manuel Vérifié</h3>
              <p className="text-slate-500 dark:text-slate-400">
                Aucun virement SasPay n’est lancé automatiquement. Créez la demande, effectuez le remboursement réel puis clôturez-la avec référence externe et preuve Storage.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Référence course payée *</label>
                <input
                  required
                  list="refund-orders-list"
                  value={refundForm.orderId}
                  onChange={(e) => setRefundForm({ ...refundForm, orderId: e.target.value })}
                  placeholder="ID document Firestore ou #LL-..."
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl"
                />
                <datalist id="refund-orders-list">
                  {deliveries.slice(0, 60).map((d) => (
                    <option key={d.id} value={d.firestoreDocId || d.id}>
                      {d.id} — {d.clientName || ''}
                    </option>
                  ))}
                </datalist>
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Bénéficiaire (Vendeur, Livreur ou Client) *</label>
                <select
                  required
                  value={refundForm.targetUid}
                  onChange={(e) => setRefundForm({ ...refundForm, targetUid: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl font-bold"
                >
                  <option value="">-- Sélectionner un compte --</option>
                  {(() => {
                    const ord = deliveries.find(
                      (d) => d.id === refundForm.orderId.trim() || d.firestoreDocId === refundForm.orderId.trim()
                    );
                    if (ord && (ord as any).clientId) {
                      return (
                        <option value={(ord as any).clientId}>
                          Client : {ord.clientName || (ord as any).clientId}
                        </option>
                      );
                    }
                    return null;
                  })()}
                  {merchants.map((m) => (
                    <option key={m.id} value={m.id}>
                      Vendeur : {m.storeName} ({m.managerName})
                    </option>
                  ))}
                  {couriers.map((c) => (
                    <option key={c.id} value={c.id}>
                      Livreur : {c.name} ({formatFCFA(c.courierWalletBalanceFCFA)} F)
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="font-bold text-slate-700 dark:text-slate-300 block mb-1">Montant (FCFA) *</label>
                <input
                  type="number"
                  required
                  min={1}
                  step={1}
                  value={refundForm.amountFCFA}
                  onChange={(e) => setRefundForm({ ...refundForm, amountFCFA: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 rounded-xl font-bold"
                />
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
            <div className="grid grid-cols-3 gap-2 pt-1">
              <div>
                <label className="text-[10px] font-bold text-slate-500 block mb-1">Reprise vendeur (opt.)</label>
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={refundForm.vendorReversalFCFA}
                  onChange={(e) => setRefundForm({ ...refundForm, vendorReversalFCFA: e.target.value })}
                  placeholder="FCFA"
                  className="w-full px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 rounded-lg"
                />
              </div>
              <div>
                <label className="text-[10px] font-bold text-slate-500 block mb-1">Reprise livreur (opt.)</label>
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={refundForm.courierReversalFCFA}
                  onChange={(e) => setRefundForm({ ...refundForm, courierReversalFCFA: e.target.value })}
                  placeholder="FCFA"
                  className="w-full px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 rounded-lg"
                />
              </div>
              <div>
                <label className="text-[10px] font-bold text-slate-500 block mb-1">Reprise comm. (opt.)</label>
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={refundForm.commissionReversalFCFA}
                  onChange={(e) => setRefundForm({ ...refundForm, commissionReversalFCFA: e.target.value })}
                  placeholder="FCFA"
                  className="w-full px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-800 rounded-lg"
                />
              </div>
            </div>
            {canRefund && (
              <button
                type="submit"
                disabled={isRefunding}
                className="px-4 py-2.5 bg-red-600 hover:bg-red-700 text-white font-extrabold rounded-xl cursor-pointer disabled:opacity-50"
              >
                {isRefunding ? 'Création en cours...' : 'Créer une demande de remboursement'}
              </button>
            )}
          </form>
        </div>

        {/* Pending & Historical Refunds Table */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4 text-xs">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                Demandes de Remboursement ({refundItems.length})
              </h3>
              <p className="text-slate-500 dark:text-slate-400">Clôturez avec référence externe unique + preuve Firebase Storage (`refund_proofs/...`)</p>
            </div>
          </div>
          <div className="overflow-x-auto max-h-80">
            <table className="w-full text-left">
              <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-700 text-[10px] uppercase text-slate-500 dark:text-slate-400">
                <tr>
                  <th className="px-3 py-2">ID</th>
                  <th className="px-3 py-2">Commande</th>
                  <th className="px-3 py-2">Montant</th>
                  <th className="px-3 py-2">Statut</th>
                  <th className="px-3 py-2">Réf. externe</th>
                  <th className="px-3 py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {refundItems.map((rf) => {
                  const isOpen = ['requested', 'reversing_internal', 'manual_payout_pending'].includes(String(rf.status || ''));
                  return (
                    <React.Fragment key={rf.id}>
                      <tr>
                        <td className="px-3 py-2 font-mono text-[11px] dark:text-slate-300">{rf.id}</td>
                        <td className="px-3 py-2 dark:text-slate-200">{rf.orderId || rf.orderDocId}</td>
                        <td className="px-3 py-2 font-bold dark:text-white">{formatFCFA(rf.amountFCFA)} F</td>
                        <td className="px-3 py-2 font-bold">{rf.status}</td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-500">{rf.externalRefundRef || '—'}</td>
                        <td className="px-3 py-2 text-right">
                          {isOpen && canRefund ? (
                            <button
                              type="button"
                              onClick={() => {
                                setActiveRefundActionId(activeRefundActionId === rf.id ? null : rf.id);
                                setRefundCompleteForm({
                                  externalRefundRef: '',
                                  proofUrl: '',
                                  failReason: '',
                                  vendorReversalFCFA: rf.vendorReversalFCFA !== undefined ? String(rf.vendorReversalFCFA) : '',
                                  courierReversalFCFA: rf.courierReversalFCFA !== undefined ? String(rf.courierReversalFCFA) : '',
                                  commissionReversalFCFA: rf.commissionReversalFCFA !== undefined ? String(rf.commissionReversalFCFA) : '',
                                });
                              }}
                              className="px-2.5 py-1 bg-slate-900 text-white rounded-lg font-bold cursor-pointer"
                            >
                              {activeRefundActionId === rf.id ? 'Fermer' : 'Traiter'}
                            </button>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                      </tr>
                      {activeRefundActionId === rf.id && isOpen && canRefund && (
                        <tr className="bg-slate-50 dark:bg-slate-800/40">
                          <td colSpan={6} className="p-3 space-y-2">
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                              <input
                                type="text"
                                placeholder="Référence externe SasPay / MoMo *"
                                value={refundCompleteForm.externalRefundRef}
                                onChange={(e) => setRefundCompleteForm({ ...refundCompleteForm, externalRefundRef: e.target.value })}
                                className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
                              />
                              <input
                                type="text"
                                placeholder="Chemin/URL preuve (refund_proofs/id/fichier.png) *"
                                value={refundCompleteForm.proofUrl}
                                onChange={(e) => setRefundCompleteForm({ ...refundCompleteForm, proofUrl: e.target.value })}
                                className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
                              />
                            </div>
                            <div className="grid grid-cols-3 gap-2">
                              <input
                                type="number"
                                min={0}
                                placeholder="Reprise vendeur (opt.)"
                                value={refundCompleteForm.vendorReversalFCFA}
                                onChange={(e) => setRefundCompleteForm({ ...refundCompleteForm, vendorReversalFCFA: e.target.value })}
                                className="px-2.5 py-1 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
                              />
                              <input
                                type="number"
                                min={0}
                                placeholder="Reprise livreur (opt.)"
                                value={refundCompleteForm.courierReversalFCFA}
                                onChange={(e) => setRefundCompleteForm({ ...refundCompleteForm, courierReversalFCFA: e.target.value })}
                                className="px-2.5 py-1 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
                              />
                              <input
                                type="number"
                                min={0}
                                placeholder="Reprise comm. (opt.)"
                                value={refundCompleteForm.commissionReversalFCFA}
                                onChange={(e) => setRefundCompleteForm({ ...refundCompleteForm, commissionReversalFCFA: e.target.value })}
                                className="px-2.5 py-1 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
                              />
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                disabled={isClosingRefund}
                                onClick={() => void handleCompleteRefund(rf)}
                                className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-lg cursor-pointer disabled:opacity-50"
                              >
                                Clôturer (vérifié)
                              </button>
                              <input
                                type="text"
                                placeholder="Motif d’échec..."
                                value={refundCompleteForm.failReason}
                                onChange={(e) => setRefundCompleteForm({ ...refundCompleteForm, failReason: e.target.value })}
                                className="px-2.5 py-1 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
                              />
                              <button
                                type="button"
                                disabled={isClosingRefund}
                                onClick={() => void handleFailRefund(rf)}
                                className="px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white font-bold rounded-lg cursor-pointer disabled:opacity-50"
                              >
                                Marquer en échec
                              </button>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
                {refundItems.length === 0 && (
                  <tr>
                    <td colSpan={6} className="p-4 text-center text-slate-400">Aucune demande de remboursement enregistrée.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Manual SasPay Settlement Batches */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4 text-xs">
          <div>
            <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
              Lots de Règlement SasPay ({settlementItems.filter((s) => s.recordType === 'settlement_batch').length})
            </h3>
            <p className="text-slate-500 dark:text-slate-400">
              Rapprochement manuel vérifié des virements SasPay reçus. Débloque les fonds éligibles au retrait.
            </p>
          </div>
          {canManageFinance && (
            <form onSubmit={handleCreateSettlementBatch} className="grid grid-cols-1 md:grid-cols-3 gap-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700">
              <input
                required
                placeholder="Référence lot SasPay *"
                value={settlementForm.batchReference}
                onChange={(e) => setSettlementForm({ ...settlementForm, batchReference: e.target.value })}
                className="px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-xl"
              />
              <input
                type="date"
                value={settlementForm.settledDateIso}
                onChange={(e) => setSettlementForm({ ...settlementForm, settledDateIso: e.target.value })}
                className="px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-xl"
              />
              <input
                required
                type="number"
                min={1}
                placeholder="Montant brut (FCFA) *"
                value={settlementForm.grossAmountFCFA}
                onChange={(e) => setSettlementForm({ ...settlementForm, grossAmountFCFA: e.target.value })}
                className="px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-xl"
              />
              <input
                required
                type="number"
                min={1}
                placeholder="Net reçu banque (FCFA) *"
                value={settlementForm.netReceivedAmountFCFA}
                onChange={(e) => setSettlementForm({ ...settlementForm, netReceivedAmountFCFA: e.target.value })}
                className="px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-xl"
              />
              <input
                required
                placeholder="Preuve (refund_proofs/lot/relevé.pdf) *"
                value={settlementForm.proofUrl}
                onChange={(e) => setSettlementForm({ ...settlementForm, proofUrl: e.target.value })}
                className="px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-xl"
              />
              <input
                required
                placeholder="IDs commandes séparés par virgules *"
                value={settlementForm.orderDocIds}
                onChange={(e) => setSettlementForm({ ...settlementForm, orderDocIds: e.target.value })}
                className="px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-xl"
              />
              <div className="md:col-span-3 flex items-center gap-3">
                <input
                  placeholder="Notes de rapprochement (optionnel)"
                  value={settlementForm.notes}
                  onChange={(e) => setSettlementForm({ ...settlementForm, notes: e.target.value })}
                  className="flex-1 px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-xl"
                />
                <button
                  type="submit"
                  disabled={isSavingSettlement}
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold rounded-xl cursor-pointer disabled:opacity-50"
                >
                  {isSavingSettlement ? 'Enregistrement...' : 'Rapprocher le lot'}
                </button>
              </div>
            </form>
          )}
          <div className="overflow-x-auto max-h-56">
            <table className="w-full text-left">
              <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-700 text-[10px] uppercase text-slate-500">
                <tr>
                  <th className="px-3 py-2">Référence</th>
                  <th className="px-3 py-2">Type</th>
                  <th className="px-3 py-2">Statut</th>
                  <th className="px-3 py-2 text-right">Brut</th>
                  <th className="px-3 py-2 text-right">Net</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {settlementItems.slice(0, 30).map((st) => (
                  <tr key={st.id}>
                    <td className="px-3 py-2 font-mono text-[11px] dark:text-slate-300">{st.batchReference || st.orderId || st.id}</td>
                    <td className="px-3 py-2 dark:text-slate-200">{st.recordType === 'settlement_batch' ? 'Lot' : 'Commande'}</td>
                    <td className="px-3 py-2 font-bold">{st.settlementStatus}</td>
                    <td className="px-3 py-2 text-right">{formatFCFA(st.grossAmountFCFA)} F</td>
                    <td className="px-3 py-2 text-right font-bold">{st.netReceivedAmountFCFA ? `${formatFCFA(st.netReceivedAmountFCFA)} F` : '—'}</td>
                  </tr>
                ))}
                {settlementItems.length === 0 && (
                  <tr>
                    <td colSpan={5} className="p-4 text-center text-slate-400">Aucun règlement PSP enregistré.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Ledger & Export */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4 text-xs">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
              Journal Multi-Compartiments ({(normalizedFinance?.transactions || []).length})
            </h3>
            <button
              type="button"
              onClick={() => {
                const rows = (normalizedFinance?.transactions || []).map((t) => [
                  t.id,
                  t.ledgerSource || '',
                  t.uid,
                  t.type,
                  t.direction,
                  t.amountFCFA,
                  t.note,
                  t.createdAtIso,
                ]);
                downloadCsvFile(
                  `livralink-finance-${new Date().toISOString().slice(0, 10)}.csv`,
                  ['ID', 'Source', 'UID', 'Type', 'Direction', 'MontantFCFA', 'Note', 'Date'],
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
                  <th className="px-3 py-2">Réf / Source</th>
                  <th className="px-3 py-2">Compte</th>
                  <th className="px-3 py-2">Type</th>
                  <th className="px-3 py-2">Motif / Note</th>
                  <th className="px-3 py-2 text-right">Montant</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {(normalizedFinance?.transactions || []).map((tx) => (
                  <tr key={`${tx.ledgerSource || 'tx'}_${tx.id}`}>
                    <td className="px-3 py-2 font-mono text-[11px] dark:text-slate-300">
                      <div>{tx.id}</div>
                      {tx.ledgerSource && (
                        <div className={`text-[9px] ${tx.isLegacyFrozen ? 'text-amber-600 font-bold' : 'text-slate-400'}`}>
                          {tx.ledgerSource}{tx.isLegacyFrozen ? ' (legacy gelé)' : ''}
                        </div>
                      )}
                    </td>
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
                <span>Commission vendeur (verrouillée OFF · 0%)</span>
                <strong>0 FCFA</strong>
              </div>
              <div className="flex justify-between text-slate-300 text-[11px]">
                <span>Frais de service (verrouillés OFF · 0%)</span>
                <strong>0 FCFA</strong>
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
