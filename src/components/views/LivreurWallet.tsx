import React, { useCallback, useEffect, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { Header } from '../common/Header';
import { Sidebar } from '../common/Sidebar';
import { MobileBottomNav } from '../common/MobileBottomNav';
import { auth } from '../../firebase/config';
import {
  COMMISSION_DEBT_BLOCK_MESSAGE,
  calculatePostDeliveryCommission,
  isCourierBlockedByCommissionDebt,
} from '../../utils/pricingCalculator';
import type {
  CommissionDebtRecord,
  CommissionTopupRecord,
  CommissionWalletTransaction,
} from '../../types';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bike,
  CheckCircle2,
  Clock,
  CreditCard,
  ExternalLink,
  Handshake,
  PiggyBank,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
  Wallet,
  XCircle,
} from 'lucide-react';

interface CommissionWalletSummary {
  balanceFCFA: number;
  debtFCFA: number;
  blocked: boolean;
  blockMessage: string | null;
  totalTopupsFCFA: number;
  totalPaidFCFA: number;
  totalDueFCFA: number;
  commissionEnabled: boolean;
  commissionCollectionMode: string;
  commissionRatePercent: number;
  topupMinFCFA: number;
  topupMaxFCFA: number;
  saspayReady: boolean;
  saspayEnvironment: string;
  enabledNetworks?: string[];
  payoutSupported?: boolean;
  openDebts: CommissionDebtRecord[];
  topups: CommissionTopupRecord[];
  transactions: CommissionWalletTransaction[];
}

const TOPUP_STATUS_META: Record<
  string,
  { label: string; badgeClass: string; icon: 'clock' | 'spin' | 'ok' | 'err' }
> = {
  pending: {
    label: 'En attente',
    badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
    icon: 'clock',
  },
  verifying: {
    label: 'Vérification en cours',
    badgeClass: 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300',
    icon: 'spin',
  },
  approved: {
    label: 'Paiement confirmé',
    badgeClass: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300',
    icon: 'ok',
  },
  failed: {
    label: 'Échec',
    badgeClass: 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300',
    icon: 'err',
  },
  cancelled: {
    label: 'Annulé',
    badgeClass: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
    icon: 'err',
  },
};

const LEDGER_TYPE_LABELS: Record<string, { label: string; positive: boolean }> = {
  topup_credit: { label: 'Recharge confirmée (SasPay)', positive: true },
  commission_debit: { label: 'Commission prélevée après POD', positive: false },
  debt_recorded: { label: 'Commission due enregistrée', positive: false },
  debt_settlement: { label: 'Régularisation de dette', positive: true },
  adjustment: { label: 'Ajustement administratif', positive: true },
};

function generateClientIdempotencyKey(uid: string, amount: number): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cwtop_${uid}_${amount}_${crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `cwtop_${uid}_${amount}_${Date.now()}_${hex}`;
}

function formatDateFR(value: number | string | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString('fr-FR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const LivreurWallet: React.FC = () => {
  const {
    showToast,
    couriers,
    selectedCourier,
    userProfile,
    deliveries,
    firebaseUser,
    isAdminAuthenticated,
    isUserMasterAdmin,
    platformConfig,
  } = useApp();

  const initialTab = (() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('tab') === 'commissions') return 'commissions' as const;
    }
    return 'commissions' as const;
  })();

  const [activeTab, setActiveTab] = useState<'commissions' | 'gains'>(initialTab);

  // Commission prepaid wallet state
  const [commissionData, setCommissionData] = useState<CommissionWalletSummary | null>(null);
  const [commissionLoading, setCommissionLoading] = useState(false);
  const [commissionError, setCommissionError] = useState<string | null>(null);
  const [topupAmount, setTopupAmount] = useState('2000');
  const [isInitiatingTopup, setIsInitiatingTopup] = useState(false);
  const [verifyingTopupId, setVerifyingTopupId] = useState<string | null>(null);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawOperator, setWithdrawOperator] = useState<'mtn' | 'moov' | 'celtiis'>('mtn');
  const [withdrawPhone, setWithdrawPhone] = useState('');
  const [isWithdrawing, setIsWithdrawing] = useState(false);

  const activeUid = userProfile?.uid || firebaseUser?.uid || '';
  const isSupervisory = isAdminAuthenticated && isUserMasterAdmin;

  // Trouver le livreur connecté pour isoler strictement son solde par UID
  const matchingCourier =
    (activeUid ? couriers.find((c) => c.id === activeUid) : undefined) ||
    (isSupervisory ? selectedCourier : undefined);

  // Solde électronique livreur (Options 2 & 3 confirmées uniquement). L'ancien champ walletBalanceFCFA est gelé/archivé.
  const availableBalance =
    matchingCourier?.courierWalletBalanceFCFA ??
    userProfile?.courierWalletBalanceFCFA ??
    0;
  const legacyFrozenBalance =
    matchingCourier?.legacyWalletBalanceFCFA ??
    (matchingCourier?.legacyWalletFrozen ? matchingCourier?.walletBalanceFCFA ?? 0 : 0);
  const cashCollectedFromProfile =
    matchingCourier?.cashCollectedTotalFCFA ??
    0;

  const fetchCommissionWallet = useCallback(async () => {
    const currentUser = auth.currentUser;
    if (!currentUser) return;
    setCommissionLoading(true);
    setCommissionError(null);
    try {
      const idToken = await currentUser.getIdToken();
      const res = await fetch('/api/courier/commission-wallet', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setCommissionError(json.error || 'Impossible de charger votre portefeuille de commissions.');
        return;
      }
      setCommissionData(json as CommissionWalletSummary);
    } catch {
      setCommissionError('Erreur réseau lors du chargement du portefeuille de commissions.');
    } finally {
      setCommissionLoading(false);
    }
  }, []);

  useEffect(() => {
    if (firebaseUser || auth.currentUser) {
      void fetchCommissionWallet();
    }
  }, [firebaseUser, fetchCommissionWallet]);

  // Calcul dynamique des livraisons de ce livreur (par UID uniquement)
  const myDeliveries = deliveries.filter((d) => {
    if (activeUid) {
      return d.courier?.id === activeUid || d.courierId === activeUid;
    }
    if (isSupervisory && matchingCourier?.id) {
      return d.courier?.id === matchingCourier.id || d.courierId === matchingCourier.id;
    }
    return false;
  });

  const myCompletedDeliveries = myDeliveries.filter((d) => d.status === 'livree');

  const getConfirmedOrderCommissionFCFA = (d: (typeof myDeliveries)[number]): number => {
    if (d.status !== 'livree') return 0;
    if (d.commissionSnapshot?.calculatedOnConfirmation === true) {
      if (d.commissionSnapshot.commissionEnabled === false) return 0;
      return Number(d.commissionSnapshot.platformCommissionFCFA || 0);
    }
    if (d.commissionApplied === true && typeof d.commissionAmountFCFA === 'number') {
      return Number(d.commissionAmountFCFA || 0);
    }
    return 0;
  };

  const getConfirmedOrderNetFCFA = (d: (typeof myDeliveries)[number]): number => {
    if (d.status !== 'livree') return 0;
    if (typeof d.remunerationSnapshot?.netCourierEarningFCFA === 'number') {
      return d.remunerationSnapshot.netCourierEarningFCFA;
    }
    if (typeof d.walletCreditAmountFCFA === 'number') {
      return d.walletCreditAmountFCFA;
    }
    return Math.max(0, (d.deliveryFee || 0) - getConfirmedOrderCommissionFCFA(d));
  };

  const myOption1CompletedDeliveries = myCompletedDeliveries.filter(
    (d) => (d.customerPaymentMode || 'cash_on_delivery') === 'cash_on_delivery'
  );
  const myElectronicCompletedDeliveries = myCompletedDeliveries.filter(
    (d) =>
      d.customerPaymentMode === 'delivery_fee_online' ||
      d.customerPaymentMode === 'full_online'
  );

  // Correction P0-D : NE compter les espèces COD que sur les livraisons Option 1 (cash_on_delivery) !
  const pendingCODToReturn = myOption1CompletedDeliveries.reduce(
    (sum, d) => sum + (d.itemValueCOD || 0),
    0
  );

  const totalConfirmedNetEarnings = myCompletedDeliveries.reduce(
    (sum, d) => sum + getConfirmedOrderNetFCFA(d),
    0
  );

  const totalElectronicEarnings = myElectronicCompletedDeliveries.reduce(
    (sum, d) => sum + getConfirmedOrderNetFCFA(d),
    0
  );

  const totalCashDeliveryFees = myOption1CompletedDeliveries.reduce(
    (sum, d) => sum + Math.max(0, (d.deliveryFee || 0) - getConfirmedOrderCommissionFCFA(d)),
    0
  );

  const totalGrossCompletedFees = myCompletedDeliveries.reduce(
    (sum, d) => sum + (d.deliveryFee || 0),
    0
  );

  const totalConfirmedCommission = myCompletedDeliveries.reduce(
    (sum, d) => sum + getConfirmedOrderCommissionFCFA(d),
    0
  );

  const isCommissionEnabled =
    commissionData?.commissionEnabled ?? platformConfig?.commissions?.commissionEnabled === true;
  const configuredCommissionPercent =
    commissionData?.commissionRatePercent ?? platformConfig?.commissions?.platformCommissionPercent ?? 5;
  const topupMin = commissionData?.topupMinFCFA ?? platformConfig?.commissions?.commissionTopupMinFCFA ?? 500;
  const topupMax = commissionData?.topupMaxFCFA ?? platformConfig?.commissions?.commissionTopupMaxFCFA ?? 500000;

  const isBlocked =
    commissionData?.blocked ?? isCourierBlockedByCommissionDebt(userProfile);
  const currentDebtFCFA =
    commissionData?.debtFCFA ?? Number(userProfile?.commissionDebtFCFA || 0);
  const regularizationDebtFCFA = Math.max(
    0,
    Math.round(Number(matchingCourier?.regularizationDebtFCFA ?? userProfile?.regularizationDebtFCFA ?? 0))
  );
  const isRegularizationBlocked =
    Boolean(matchingCourier?.regularizationBlocked ?? userProfile?.regularizationBlocked) ||
    regularizationDebtFCFA > 0;
  const prepaidBalanceFCFA =
    commissionData?.balanceFCFA ?? Number(userProfile?.commissionWalletBalanceFCFA || 0);

  const handleCourierWithdraw = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isWithdrawing) return;
    const numericAmount = Number(withdrawAmount.trim());
    if (!Number.isInteger(numericAmount) || numericAmount < 1000) {
      showToast('Montant invalide : minimum 1 000 FCFA (entier).', 'error');
      return;
    }
    if (withdrawPhone.trim().length < 8) {
      showToast('Renseignez un numéro Mobile Money valide.', 'error');
      return;
    }
    const currentUser = auth.currentUser;
    if (!currentUser) {
      showToast('Authentification requise.', 'error');
      return;
    }
    setIsWithdrawing(true);
    try {
      const idToken = await currentUser.getIdToken();
      const idempotencyKey = `crwd_${activeUid}_${Date.now()}`;
      const verifyRes = await fetch('/api/wallet/verify-idempotency', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({
          idempotencyKey,
          amount: numericAmount,
          walletType: 'courier',
        }),
      });
      const verifyData = await verifyRes.json().catch(() => null);
      if (!verifyRes.ok || !verifyData?.allowed) {
        showToast(verifyData?.error || 'Retrait refusé (fonds non rapprochés, solde insuffisant ou dette ouverte).', 'error');
        return;
      }

      const commitRes = await fetch('/api/wallet/commit-payout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({
          idempotencyKey,
          amount: numericAmount,
          operator: withdrawOperator,
          payoutPhone: withdrawPhone.trim(),
        }),
      });
      const commitData = await commitRes.json().catch(() => null);
      if (!commitRes.ok || !commitData?.success) {
        showToast(commitData?.error || 'Échec du retrait livreur.', 'error');
        return;
      }
      showToast(`Retrait enregistré (${commitData.providerReference || idempotencyKey}).`, 'success');
      setWithdrawAmount('');
    } catch {
      showToast('Erreur réseau lors de la demande de retrait.', 'error');
    } finally {
      setIsWithdrawing(false);
    }
  };

  const handleInitiateTopup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isInitiatingTopup) return;

    const rawTrimmed = topupAmount.trim();
    if (!/^\d+$/.test(rawTrimmed)) {
      showToast('Veuillez saisir un montant entier positif en FCFA.', 'error');
      return;
    }
    const numericAmount = parseInt(rawTrimmed, 10);
    if (!Number.isInteger(numericAmount) || numericAmount < topupMin || numericAmount > topupMax) {
      showToast(
        `Le montant de recharge doit être compris entre ${topupMin.toLocaleString('fr-FR')} et ${topupMax.toLocaleString('fr-FR')} FCFA.`,
        'error'
      );
      return;
    }

    const currentUser = auth.currentUser;
    const authenticatedUid = userProfile?.uid || currentUser?.uid || '';
    if (!currentUser || !authenticatedUid) {
      showToast('Authentification requise pour recharger votre portefeuille.', 'error');
      return;
    }

    setIsInitiatingTopup(true);
    try {
      const idToken = await currentUser.getIdToken();
      const idempotencyKey = generateClientIdempotencyKey(authenticatedUid, numericAmount);
      const res = await fetch('/api/courier/commission-wallet/topup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          amountFCFA: numericAmount,
          idempotencyKey,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(json.error || 'Impossible d’initialiser la recharge SasPay.', 'error');
        return;
      }

      const checkoutUrl = typeof json.topup?.checkoutUrl === 'string' ? json.topup.checkoutUrl : '';
      await fetchCommissionWallet();
      if (checkoutUrl && /^https:\/\//i.test(checkoutUrl)) {
        showToast('Redirection vers la page sécurisée SasPay...', 'info');
        window.location.href = checkoutUrl;
        return;
      }
      showToast(
        'Recharge enregistrée en attente. Utilisez « Vérifier le paiement » après règlement sur SasPay.',
        'info'
      );
    } catch {
      showToast('Erreur réseau lors de la création de la recharge.', 'error');
    } finally {
      setIsInitiatingTopup(false);
    }
  };

  const handleVerifyTopup = async (topupId: string) => {
    const currentUser = auth.currentUser;
    if (!currentUser || verifyingTopupId) return;
    setVerifyingTopupId(topupId);
    try {
      const idToken = await currentUser.getIdToken();
      const res = await fetch(`/api/courier/commission-wallet/topup/${encodeURIComponent(topupId)}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({}),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(json.error || 'Le paiement n’est pas encore confirmé par SasPay.', 'info');
        await fetchCommissionWallet();
        return;
      }
      if (json.topupStatus === 'approved') {
        showToast(
          json.duplicate
            ? 'Cette recharge a déjà été confirmée et créditée.'
            : 'Paiement confirmé par SasPay ! Votre portefeuille de commissions est à jour.',
          'success'
        );
      } else {
        showToast('Vérification effectuée : paiement encore en cours de traitement.', 'info');
      }
      await fetchCommissionWallet();
    } catch {
      showToast('Erreur réseau lors de la vérification auprès de SasPay.', 'error');
    } finally {
      setVerifyingTopupId(null);
    }
  };

  const quickTopupValues = [1000, 2000, 5000, 10000].filter((v) => v >= topupMin && v <= topupMax);

  return (
    <div className="flex h-full min-h-[100dvh] md:h-screen overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-['Plus_Jakarta_Sans']">
      <Sidebar />

      <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#faf8ff] dark:bg-slate-950">
        <Header
          title="Portefeuille & Commissions"
          subtitle="Portefeuille prépayé des commissions LivraLink et suivi de vos revenus"
        />

        <main className="flex-1 overflow-y-auto custom-scrollbar p-4 md:p-8 space-y-6 pb-28 md:pb-8">
          {/* Debt blocking alert banner (always visible regardless of tab) */}
          {isBlocked && (
            <div
              role="alert"
              className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="text-sm font-bold text-red-900 dark:text-red-200">
                    Nouvelles missions temporairement suspendues
                    {currentDebtFCFA > 0
                      ? ` · Solde dû : ${currentDebtFCFA.toLocaleString('fr-FR')} FCFA`
                      : ''}
                  </p>
                  <p className="text-xs text-red-800 dark:text-red-300 leading-relaxed">
                    {COMMISSION_DEBT_BLOCK_MESSAGE}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('commissions');
                  if (currentDebtFCFA > 0) {
                    const suggested = Math.max(topupMin, currentDebtFCFA);
                    setTopupAmount(String(Math.min(topupMax, suggested)));
                  }
                }}
                className="shrink-0 min-h-[44px] px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition-colors cursor-pointer"
              >
                Recharger maintenant
              </button>
            </div>
          )}

          {isRegularizationBlocked && (
            <div
              role="alert"
              className="bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-2xl p-4 flex items-start gap-3"
            >
              <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="text-sm font-bold text-amber-900 dark:text-amber-200">
                  Dette de régularisation ouverte : {regularizationDebtFCFA.toLocaleString('fr-FR')} FCFA
                </p>
                <p className="text-xs text-amber-800 dark:text-amber-300 leading-relaxed">
                  Les retraits et nouvelles missions sont bloqués jusqu’à apurement de cette régularisation.
                </p>
              </div>
            </div>
          )}

          {/* Tab selector */}
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
            <button
              type="button"
              onClick={() => setActiveTab('commissions')}
              className={`min-h-[44px] px-4 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-2 transition-colors cursor-pointer ${
                activeTab === 'commissions'
                  ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 shadow-xs'
                  : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-800 hover:border-slate-300'
              }`}
            >
              <Wallet className="w-4 h-4" />
              <span>Portefeuille commissions</span>
              {isBlocked && (
                <span className="w-2 h-2 rounded-full bg-red-500" aria-label="Dette impayée" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('gains')}
              className={`min-h-[44px] px-4 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-2 transition-colors cursor-pointer ${
                activeTab === 'gains'
                  ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 shadow-xs'
                  : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-800 hover:border-slate-300'
              }`}
            >
              <TrendingUp className="w-4 h-4" />
              <span>Gains &amp; Revenus courses</span>
            </button>
          </div>

          {activeTab === 'commissions' ? (
            <div className="space-y-6">
              {/* Prepaid Commission Wallet Banner */}
              <div className="bg-gradient-to-br from-slate-900 via-indigo-950 to-slate-900 rounded-3xl p-6 sm:p-8 text-white shadow-xl relative overflow-hidden">
                <div className="relative z-10 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
                  <div className="space-y-2.5 max-w-xl">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-xs font-bold border ${
                          isCommissionEnabled
                            ? 'bg-amber-500/20 text-amber-300 border-amber-400/30'
                            : 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30'
                        }`}
                      >
                        {isCommissionEnabled
                          ? `Commissions actives : ${configuredCommissionPercent}% des frais de livraison (après POD)`
                          : 'Commissions actuellement désactivées (0%)'}
                      </span>
                      <span className="text-xs text-slate-300 font-mono">
                        Distinct de vos gains et des fonds COD
                      </span>
                    </div>

                    <div className="text-xs text-slate-300 font-semibold uppercase tracking-wider">
                      Solde prépayé commissions disponible
                    </div>
                    <div className="text-3xl sm:text-4xl font-black tracking-tight text-white flex items-baseline gap-2">
                      <span>{prepaidBalanceFCFA.toLocaleString('fr-FR')}</span>
                      <span className="text-sm font-bold text-indigo-300">FCFA</span>
                    </div>
                    <p className="text-xs text-slate-300 leading-relaxed">
                      Ce solde est exclusivement réservé aux commissions LivraLink prélevées après la
                      validation de chaque preuve de livraison (POD). Il ne mélange jamais vos gains
                      de courses ni les montants marchands (COD).
                    </p>
                  </div>

                  {/* Top-up form */}
                  <form
                    onSubmit={handleInitiateTopup}
                    className="bg-white/10 backdrop-blur-md p-5 rounded-2xl border border-white/15 w-full lg:max-w-sm space-y-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-bold text-white flex items-center gap-2">
                        <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                        Recharger mon portefeuille
                      </span>
                      <span className="text-[10px] font-bold text-indigo-200 uppercase">
                        SasPay · BJ
                      </span>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="commission-topup-amount"
                        className="text-[11px] font-semibold text-slate-200 block"
                      >
                        Montant en FCFA (min. {topupMin.toLocaleString('fr-FR')} — max.{' '}
                        {topupMax.toLocaleString('fr-FR')})
                      </label>
                      <input
                        id="commission-topup-amount"
                        type="text"
                        inputMode="numeric"
                        value={topupAmount}
                        onChange={(e) => setTopupAmount(e.target.value.replace(/[^\d]/g, ''))}
                        placeholder="Ex. 2000"
                        className="w-full min-h-[44px] px-3.5 rounded-xl bg-slate-950/60 border border-white/20 text-white placeholder:text-slate-400 text-sm font-bold font-mono focus:outline-none focus:ring-2 focus:ring-indigo-400"
                      />
                    </div>

                    {quickTopupValues.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {quickTopupValues.map((v) => (
                          <button
                            key={v}
                            type="button"
                            onClick={() => setTopupAmount(String(v))}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors cursor-pointer ${
                              topupAmount === String(v)
                                ? 'bg-indigo-500 text-white border-indigo-400'
                                : 'bg-white/10 text-slate-200 border-white/15 hover:bg-white/20'
                            }`}
                          >
                            {v.toLocaleString('fr-FR')} F
                          </button>
                        ))}
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={isInitiatingTopup || commissionData?.saspayReady === false}
                      className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 disabled:bg-slate-600 disabled:cursor-not-allowed text-white text-xs sm:text-sm font-bold transition-colors flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {isInitiatingTopup ? (
                        <>
                          <RefreshCw className="w-4 h-4 animate-spin" />
                          <span>Création du paiement...</span>
                        </>
                      ) : (
                        <>
                          <ExternalLink className="w-4 h-4" />
                          <span>Recharger mon portefeuille</span>
                        </>
                      )}
                    </button>

                    {commissionData?.saspayReady === false ? (
                      <p className="text-[11px] text-amber-200 leading-snug">
                        La recharge en ligne SasPay est en cours de configuration. Elle sera
                        disponible dès l’activation du prestataire par l’administration.
                      </p>
                    ) : (
                      <p className="text-[11px] text-slate-300 leading-snug">
                        Le solde n’est crédité qu’après confirmation vérifiée du serveur auprès de
                        SasPay ({(commissionData?.enabledNetworks || ['mtn_bj']).join(', ')} · XOF).
                      </p>
                    )}
                  </form>
                </div>
              </div>

              {commissionError && (
                <div className="bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 rounded-2xl p-4 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3">
                  <span>{commissionError}</span>
                  <button
                    type="button"
                    onClick={() => void fetchCommissionWallet()}
                    className="min-h-[36px] px-3 py-1.5 rounded-lg bg-red-600 text-white font-bold cursor-pointer shrink-0"
                  >
                    Réessayer
                  </button>
                </div>
              )}

              {/* 4 Commission KPI Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-1">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase">
                    Solde prépayé disponible
                  </div>
                  <div className="text-2xl font-black text-slate-900 dark:text-white font-mono">
                    {prepaidBalanceFCFA.toLocaleString('fr-FR')}{' '}
                    <span className="text-xs font-sans text-slate-400">FCFA</span>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Réservé aux commissions
                  </p>
                </div>

                <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-1">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase">
                    Total recharges confirmées
                  </div>
                  <div className="text-2xl font-black text-emerald-700 dark:text-emerald-400 font-mono">
                    {(commissionData?.totalTopupsFCFA ?? 0).toLocaleString('fr-FR')}{' '}
                    <span className="text-xs font-sans text-slate-400">FCFA</span>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Confirmées par SasPay
                  </p>
                </div>

                <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-1">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase">
                    Commissions payées
                  </div>
                  <div className="text-2xl font-black text-indigo-700 dark:text-indigo-400 font-mono">
                    {(commissionData?.totalPaidFCFA ?? 0).toLocaleString('fr-FR')}{' '}
                    <span className="text-xs font-sans text-slate-400">FCFA</span>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Prélevées après POD
                  </p>
                </div>

                <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-1">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase">
                    Commissions dues / impayées
                  </div>
                  <div
                    className={`text-2xl font-black font-mono ${
                      currentDebtFCFA > 0
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-slate-900 dark:text-white'
                    }`}
                  >
                    {currentDebtFCFA.toLocaleString('fr-FR')}{' '}
                    <span className="text-xs font-sans text-slate-400">FCFA</span>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {currentDebtFCFA > 0
                      ? 'À régulariser pour nouvelles missions'
                      : 'Aucune dette en cours'}
                  </p>
                </div>
              </div>

              {/* Open Debts Section */}
              {(commissionData?.openDebts?.length ?? 0) > 0 && (
                <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-red-200 dark:border-red-900/60 shadow-xs space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="font-bold text-slate-900 dark:text-white text-sm">
                        Dettes de commissions en attente de régularisation
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Les recharges confirmées soldent automatiquement ces dettes de la plus
                        ancienne à la plus récente.
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    {commissionData!.openDebts.map((debt) => (
                      <div
                        key={debt.id}
                        className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-2xl bg-red-50/70 dark:bg-red-950/30 border border-red-100 dark:border-red-900/50"
                      >
                        <div>
                          <div className="text-xs font-bold text-slate-900 dark:text-white">
                            Course #{debt.orderId}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                            {formatDateFR(debt.createdAt)} · Commission initiale{' '}
                            {Number(debt.commissionAmountFCFA || 0).toLocaleString('fr-FR')} FCFA
                          </div>
                        </div>
                        <div className="text-right">
                          <div className="text-sm font-black font-mono text-red-700 dark:text-red-400">
                            {Number(debt.remainingAmountFCFA || 0).toLocaleString('fr-FR')} FCFA
                          </div>
                          <span className="text-[10px] font-bold text-red-600 dark:text-red-400">
                            Reste à payer
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Top-ups history */}
              <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="font-bold text-slate-900 dark:text-white text-sm">
                      Mes recharges SasPay
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Statuts confirmés uniquement par vérification serveur auprès de SasPay
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void fetchCommissionWallet()}
                    disabled={commissionLoading}
                    className="min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-bold flex items-center gap-1.5 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-700"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${commissionLoading ? 'animate-spin' : ''}`} />
                    <span>Actualiser</span>
                  </button>
                </div>

                {(commissionData?.topups?.length ?? 0) === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-400 dark:text-slate-500">
                    Aucune recharge enregistrée pour le moment.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {commissionData!.topups.map((t) => {
                      const meta = TOPUP_STATUS_META[t.status] || {
                        label: t.status,
                        badgeClass: 'bg-slate-100 text-slate-700',
                        icon: 'clock' as const,
                      };
                      const isLegacyFedaPay = t.provider === 'fedapay' || t.legacyHistorical === true;
                      const canVerify = !isLegacyFedaPay && (t.status === 'pending' || t.status === 'verifying');
                      const needsManualReconciliation =
                        isLegacyFedaPay && (t.requiresManualReconciliation || t.status === 'pending' || t.status === 'verifying');
                      return (
                        <div
                          key={t.id}
                          className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-800"
                        >
                          <div className="space-y-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-black font-mono text-slate-900 dark:text-white">
                                {Number(t.amountFCFA || 0).toLocaleString('fr-FR')} FCFA
                              </span>
                              <span
                                className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg text-[11px] font-bold ${meta.badgeClass}`}
                              >
                                {meta.icon === 'ok' && <CheckCircle2 className="w-3 h-3" />}
                                {meta.icon === 'clock' && <Clock className="w-3 h-3" />}
                                {meta.icon === 'spin' && (
                                  <RefreshCw className="w-3 h-3 animate-spin" />
                                )}
                                {meta.icon === 'err' && <XCircle className="w-3 h-3" />}
                                {meta.label}
                              </span>
                              {isLegacyFedaPay && (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-lg text-[11px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                  Archive historique
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate">
                              Réf : {t.internalReference || t.id} · {formatDateFR(t.createdAt)}
                            </div>
                            {needsManualReconciliation && (
                              <div className="text-[11px] font-semibold text-amber-700 dark:text-amber-400">
                                Ancien prestataire retiré : vérification manuelle par l’administration requise.
                              </div>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            {canVerify && t.checkoutUrl && /^https:\/\//i.test(t.checkoutUrl) && (
                              <a
                                href={t.checkoutUrl}
                                className="min-h-[38px] px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold inline-flex items-center gap-1.5"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                                <span>Payer</span>
                              </a>
                            )}
                            {canVerify && (
                              <button
                                type="button"
                                disabled={verifyingTopupId === t.id}
                                onClick={() => void handleVerifyTopup(t.id)}
                                className="min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                              >
                                <RefreshCw
                                  className={`w-3.5 h-3.5 ${
                                    verifyingTopupId === t.id ? 'animate-spin' : ''
                                  }`}
                                />
                                <span>Vérifier le paiement</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Commission wallet ledger */}
              <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="font-bold text-slate-900 dark:text-white text-sm">
                      Historique détaillé du portefeuille commissions
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Journal immuable des recharges, prélèvements après POD et régularisations
                    </p>
                  </div>
                  <span className="px-3 py-1 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-xl text-xs font-bold">
                    {commissionData?.transactions?.length ?? 0} mouvement
                    {(commissionData?.transactions?.length ?? 0) > 1 ? 's' : ''}
                  </span>
                </div>

                {(commissionData?.transactions?.length ?? 0) === 0 ? (
                  <div className="py-8 text-center text-xs text-slate-400 dark:text-slate-500 space-y-1">
                    <p className="font-semibold text-slate-700 dark:text-slate-300">
                      Aucun mouvement sur votre portefeuille de commissions
                    </p>
                    <p>
                      Les recharges confirmées et commissions éventuelles après POD apparaîtront
                      ici.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {commissionData!.transactions.map((tx) => {
                      const baseInfo = LEDGER_TYPE_LABELS[tx.type] || {
                        label: tx.note || tx.type,
                        positive: tx.amountFCFA >= 0,
                      };
                      const info =
                        tx.type === 'topup_credit' && typeof tx.note === 'string' && /fedapay/i.test(tx.note)
                          ? { label: 'Recharge confirmée (archive FedaPay)', positive: true }
                          : baseInfo;
                      const isPositive = info.positive;
                      return (
                        <div
                          key={tx.id}
                          className="flex items-center justify-between gap-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-800"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <span
                              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                                isPositive
                                  ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400'
                                  : 'bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400'
                              }`}
                            >
                              {isPositive ? (
                                <ArrowDown className="w-4 h-4" />
                              ) : (
                                <ArrowUp className="w-4 h-4" />
                              )}
                            </span>
                            <div className="min-w-0">
                              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                                {info.label}
                              </div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono mt-0.5 truncate">
                                {formatDateFR(tx.createdAt)}
                                {tx.orderId ? ` · Course #${tx.orderId}` : ''}
                                {tx.topupId ? ` · Recharge ${tx.topupId}` : ''}
                              </div>
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div
                              className={`text-xs sm:text-sm font-black font-mono ${
                                isPositive
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-amber-700 dark:text-amber-400'
                              }`}
                            >
                              {isPositive ? '+' : '-'}
                              {Math.abs(Number(tx.amountFCFA || 0)).toLocaleString('fr-FR')} FCFA
                            </div>
                            <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 block font-mono">
                              Solde : {Number(tx.balanceAfter ?? 0).toLocaleString('fr-FR')} F
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              {/* Header Balance Banner */}
              <div className="bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 rounded-3xl p-6 sm:p-8 text-white shadow-xl relative overflow-hidden">
                <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-xs font-bold">
                        {isCommissionEnabled
                          ? `Commission ${configuredCommissionPercent}% après POD • Prélevée sur le portefeuille commissions`
                          : '0% Commission (Désactivée) • 100% Revenus'}
                      </span>
                      <span className="text-xs text-slate-400 font-mono">Cotonou Hub</span>
                    </div>
                    <div className="text-xs text-slate-300 font-semibold uppercase tracking-wider">
                      Solde électronique livreur (Options 2 &amp; 3 · retirable)
                    </div>
                    <div className="text-3xl sm:text-4xl font-black tracking-tight text-white flex items-baseline gap-2">
                      <span>{availableBalance.toLocaleString('fr-FR')}</span>
                      <span className="text-sm font-bold text-blue-300">FCFA</span>
                    </div>
                    <p className="text-xs text-slate-300">
                      Gains électroniques (Options 2 &amp; 3) :{' '}
                      <strong className="text-white">
                        {totalElectronicEarnings.toLocaleString('fr-FR')} FCFA
                      </strong>{' '}
                      · Frais Option 1 déjà encaissés main à main (non retirables) :{' '}
                      <strong className="text-amber-200">
                        {totalCashDeliveryFees.toLocaleString('fr-FR')} FCFA
                      </strong>
                    </p>
                    {legacyFrozenBalance > 0 && (
                      <p className="text-[11px] text-amber-200 bg-amber-500/15 border border-amber-400/30 rounded-xl px-3 py-1.5 inline-block">
                        Ancien solde historique gelé / en cours de réconciliation :{' '}
                        <strong className="font-mono">{legacyFrozenBalance.toLocaleString('fr-FR')} FCFA</strong>{' '}
                        (non retirable automatiquement).
                      </p>
                    )}
                    <p className="text-[11px] text-slate-400">
                      Total des rémunérations nettes cumulées (tous modes) :{' '}
                      <strong className="text-slate-200">
                        {totalConfirmedNetEarnings.toLocaleString('fr-FR')} FCFA
                      </strong>
                      {cashCollectedFromProfile > 0
                        ? ` · Encaissements physiques enregistrés : ${cashCollectedFromProfile.toLocaleString('fr-FR')} FCFA`
                        : ''}
                    </p>
                  </div>

                  {/* Courier Electronic Withdrawal Form (explicit walletType: 'courier') */}
                  <form
                    onSubmit={handleCourierWithdraw}
                    className="bg-white/10 backdrop-blur-md p-4 rounded-2xl border border-white/15 max-w-sm w-full space-y-2.5"
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-white flex items-center gap-1.5">
                        <Handshake className="w-4 h-4 text-emerald-400 shrink-0" />
                        <span>Retrait Mobile Money (fonds rapprochés)</span>
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-300 leading-snug">
                      Seuls les gains électroniques (Options 2 &amp; 3) rapprochés par l’administration sont retirables. Les espèces Option 1 ne sont jamais retirables.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="number"
                        min={1000}
                        step={100}
                        placeholder="Montant FCFA"
                        value={withdrawAmount}
                        onChange={(e) => setWithdrawAmount(e.target.value)}
                        className="px-3 py-2 rounded-xl bg-slate-900/70 border border-white/20 text-white text-xs placeholder:text-slate-400"
                      />
                      <select
                        value={withdrawOperator}
                        onChange={(e) => setWithdrawOperator(e.target.value as 'mtn' | 'moov' | 'celtiis')}
                        className="px-2.5 py-2 rounded-xl bg-slate-900/70 border border-white/20 text-white text-xs font-bold"
                      >
                        <option value="mtn">MTN MoMo</option>
                        <option value="moov">Moov Money</option>
                        <option value="celtiis">Celtiis Cash</option>
                      </select>
                    </div>
                    <input
                      type="tel"
                      placeholder="Numéro bénéficiaire (ex: 0197...)"
                      value={withdrawPhone}
                      onChange={(e) => setWithdrawPhone(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-slate-900/70 border border-white/20 text-white text-xs placeholder:text-slate-400"
                    />
                    <button
                      type="submit"
                      disabled={isWithdrawing || availableBalance < 1000 || isBlocked || isRegularizationBlocked}
                      className="w-full min-h-[40px] py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold text-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      {isWithdrawing
                        ? 'Vérification...'
                        : isBlocked || isRegularizationBlocked
                          ? 'Retrait bloqué (dette ouverte)'
                          : availableBalance < 1000
                            ? 'Minimum 1 000 FCFA requis'
                            : 'Demander un retrait'}
                    </button>
                  </form>
                </div>
              </div>

              {/* 3 Metric Cards */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-1">
                  <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-semibold">
                    <span>REVENUS NETS CONFIRMÉS</span>
                    <span className="p-1.5 bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 rounded-lg inline-flex items-center justify-center">
                      <Bike className="w-4 h-4" />
                    </span>
                  </div>
                  <div className="text-2xl font-black text-slate-900 dark:text-white">
                    {totalConfirmedNetEarnings.toLocaleString('fr-FR')}{' '}
                    <span className="text-xs text-slate-400 dark:text-slate-500">FCFA</span>
                  </div>
                  <p className="text-[11px] text-emerald-600 dark:text-emerald-400 font-bold">
                    {myCompletedDeliveries.length > 0
                      ? `${myCompletedDeliveries.length} course(s) créditée(s) · Brut ${totalGrossCompletedFees.toLocaleString('fr-FR')} F`
                      : '0 FCFA crédité pour le moment'}
                  </p>
                </div>

                <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-1">
                  <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-semibold">
                    <span>ESPÈCES PRODUIT (OPTION 1 UNIQUEMENT)</span>
                    <span className="p-1.5 bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 rounded-lg inline-flex items-center justify-center">
                      <CreditCard className="w-4 h-4" />
                    </span>
                  </div>
                  <div className="text-2xl font-black text-amber-700 dark:text-amber-400">
                    {pendingCODToReturn.toLocaleString('fr-FR')}{' '}
                    <span className="text-xs text-slate-400 dark:text-slate-500">FCFA</span>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                    {myOption1CompletedDeliveries.length} course(s) espèces · À reverser aux vendeurs (non retirable)
                  </p>
                </div>

                <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-1">
                  <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-semibold">
                    <span>COMMISSION PLATEFORME</span>
                    <span className="p-1.5 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 rounded-lg inline-flex items-center justify-center">
                      <PiggyBank className="w-4 h-4" />
                    </span>
                  </div>
                  <div className="text-2xl font-black text-emerald-700 dark:text-emerald-400">
                    {isCommissionEnabled ? `${configuredCommissionPercent}%` : '0%'}{' '}
                    <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400">
                      ({totalConfirmedCommission.toLocaleString('fr-FR')} FCFA)
                    </span>
                  </div>
                  <p className="text-[11px] text-emerald-700 dark:text-emerald-400 font-bold">
                    {isCommissionEnabled
                      ? 'Active : prélevée uniquement après confirmation POD'
                      : `Commission désactivée (taux ${configuredCommissionPercent}% en veille)`}
                  </p>
                </div>
              </div>

              {/* Transactions History */}
              <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
                  <div>
                    <h3 className="font-bold text-slate-900 dark:text-white text-sm">
                      Historique des Transactions &amp; Courses
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Revenus de courses et règlements
                    </p>
                  </div>
                  <span className="px-3 py-1 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-xl text-xs font-bold shrink-0">
                    {myDeliveries.length} transaction{myDeliveries.length > 1 ? 's' : ''}
                  </span>
                </div>

                <div className="space-y-3">
                  {myDeliveries.length === 0 ? (
                    <div className="py-8 text-center text-xs text-slate-400 dark:text-slate-500 space-y-1">
                      <p className="font-semibold text-slate-700 dark:text-slate-300">
                        Aucune transaction pour ce livreur
                      </p>
                      <p>Vos revenus de courses réelles apparaîtront ici au fur et à mesure.</p>
                    </div>
                  ) : (
                    myDeliveries.map((d) => {
                      const txId = `TR-${d.id.replace('LL-', '')}`;
                      const isDelivered = d.status === 'livree';
                      const isFailed = d.status === 'echec' || d.status === 'retourne_vendeur';
                      const confirmedNet = getConfirmedOrderNetFCFA(d);
                      const confirmedComm = getConfirmedOrderCommissionFCFA(d);
                      const estimatedNet =
                        typeof d.remunerationSnapshot?.netCourierEarningFCFA === 'number'
                          ? d.remunerationSnapshot.netCourierEarningFCFA
                          : calculatePostDeliveryCommission({
                              deliveryFeeFCFA: d.deliveryFee || 0,
                              commissionsConfig: platformConfig?.commissions,
                            }).netCourierFCFA;

                      const amountText = isDelivered
                        ? `+${confirmedNet.toLocaleString('fr-FR')} FCFA`
                        : isFailed
                        ? '0 FCFA'
                        : `~+${estimatedNet.toLocaleString('fr-FR')} FCFA`;

                      const statusLabel = isDelivered
                        ? confirmedComm > 0
                          ? `Crédité (POD) • Comm. -${confirmedComm.toLocaleString('fr-FR')} F`
                          : 'Crédité (POD)'
                        : isFailed
                        ? d.status === 'retourne_vendeur'
                          ? 'Retourné vendeur • Non créditée'
                          : 'Échec • Non créditée'
                        : 'Estimé (avant POD)';

                      return (
                        <div
                          key={d.id}
                          className="flex items-center justify-between gap-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-800 hover:border-slate-200 dark:hover:border-slate-700 transition-colors"
                        >
                          <div className="flex items-center gap-3 min-w-0 flex-1">
                            <span
                              className={`w-9 h-9 rounded-xl flex items-center justify-center text-base shrink-0 ${
                                isDelivered
                                  ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400'
                                  : isFailed
                                  ? 'bg-slate-200 dark:bg-slate-800 text-slate-500'
                                  : 'bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-400'
                              }`}
                            >
                              {isDelivered ? (
                                <ArrowDown className="w-4 h-4" />
                              ) : (
                                <ArrowUp className="w-4 h-4" />
                              )}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                                Course #{d.id} - {d.pickupLocation?.commune || 'Cotonou'}
                              </div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono mt-0.5">
                                {d.createdAt || 'Récemment'} • Réf : {txId}
                                {isDelivered && confirmedComm > 0
                                  ? ` • Brut ${(d.deliveryFee ?? 0).toLocaleString('fr-FR')} F`
                                  : ''}
                              </div>
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div
                              className={`text-xs sm:text-sm font-black font-mono ${
                                isDelivered
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : isFailed
                                  ? 'text-slate-400'
                                  : 'text-blue-700 dark:text-blue-300'
                              }`}
                            >
                              {amountText}
                            </div>
                            <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 block">
                              {statusLabel}
                            </span>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      <MobileBottomNav />
    </div>
  );
};
