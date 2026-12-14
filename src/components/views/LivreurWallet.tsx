import React, { useState } from 'react';
import { useApp } from '../../context/AppContext';
import { Header } from '../common/Header';
import { Sidebar } from '../common/Sidebar';
import { MobileBottomNav } from '../common/MobileBottomNav';
import { BackButton } from '../common/BackButton';
import { auth } from '../../firebase/config';
import { calculatePostDeliveryCommission } from '../../utils/pricingCalculator';
import {
  ArrowDown,
  ArrowUp,
  Bike,
  CreditCard,
  Handshake,
  PiggyBank,
  TrendingUp,
} from 'lucide-react';

export const LivreurWallet: React.FC = () => {
  const {
    courierSettings,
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
  const [payoutAmount, setPayoutAmount] = useState('5000');
  const [payoutOperator, setPayoutOperator] = useState<'wave' | 'orange' | 'mtn' | 'moov'>('wave');
  const [isRequesting, setIsRequesting] = useState(false);

  const activeUid = userProfile?.uid || firebaseUser?.uid || '';
  const isSupervisory = isAdminAuthenticated && isUserMasterAdmin;

  // Trouver le livreur connecté pour isoler strictement son solde par UID
  const matchingCourier =
    (activeUid ? couriers.find((c) => c.id === activeUid) : undefined) ||
    (isSupervisory ? selectedCourier : undefined);

  // Pour un nouveau livreur fraîchement inscrit : solde initial = 0 FCFA (aucune fuite de données d'un autre utilisateur)
  const availableBalance = matchingCourier?.walletBalanceFCFA ?? 0;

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

  const pendingCODToReturn = myCompletedDeliveries.reduce(
    (sum, d) => sum + (d.itemValueCOD || 0),
    0
  );

  const totalConfirmedNetEarnings = myCompletedDeliveries.reduce(
    (sum, d) => sum + getConfirmedOrderNetFCFA(d),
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

  const isCommissionEnabled = platformConfig?.commissions?.commissionEnabled === true;
  const configuredCommissionPercent = platformConfig?.commissions?.platformCommissionPercent ?? 5;

  const handleRequestPayout = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isRequesting) return; // Prevent double click

    const numericAmount = parseInt(payoutAmount, 10);
    if (isNaN(numericAmount) || numericAmount < 1000 || numericAmount > availableBalance) {
      showToast('Veuillez spécifier un montant valide entre 1 000 et ' + availableBalance.toLocaleString('fr-FR') + ' FCFA.', 'error');
      return;
    }

    const currentUser = auth.currentUser;
    const authenticatedUid = userProfile?.uid || currentUser?.uid || '';
    if (!currentUser || !authenticatedUid) {
      showToast('Authentification Firebase requise pour effectuer un retrait.', 'error');
      return;
    }

    setIsRequesting(true);
    let randomSuffix: string;
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      randomSuffix = crypto.randomUUID();
    } else {
      const bytes = new Uint8Array(8);
      if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        crypto.getRandomValues(bytes);
      }
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      randomSuffix = `${Date.now()}_${hex}`;
    }
    const idempotencyKey = `payout_${authenticatedUid}_${numericAmount}_${randomSuffix}`;

    try {
      const idToken = await currentUser.getIdToken();
      const authHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      };

      // Step 1: Verify & Lock Idempotency Key (Point 10 - Transaction Firestore atomique)
      const res = await fetch('/api/wallet/verify-idempotency', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          idempotencyKey,
          userId: authenticatedUid,
          amount: numericAmount,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.allowed) {
        showToast(data.error || 'Opération refusée pour éviter un double débit.', 'error');
        setIsRequesting(false);
        return;
      }

      // Step 2: Commit payout safely inside atomic transaction
      const commitRes = await fetch('/api/wallet/commit-payout', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          idempotencyKey,
          userId: authenticatedUid,
          amount: numericAmount,
          operator: payoutOperator,
          payoutPhone: courierSettings.payoutPhone || courierSettings.phone,
        }),
      });
      const commitData = await commitRes.json();
      if (!commitRes.ok || !commitData.success) {
        const toastType = commitData.requiresReconciliation ? 'info' : 'error';
        showToast(commitData.error || 'Échec de validation du retrait côté serveur.', toastType);
        setIsRequesting(false);
        return;
      }

      showToast(`Demande de virement de ${numericAmount.toLocaleString('fr-FR')} FCFA envoyée avec succès vers ${payoutOperator.toUpperCase()} (${courierSettings.payoutPhone || courierSettings.phone}) ! Double débit strictement verrouillé.`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Impossible de joindre le serveur de paiement pour valider le retrait.', 'error');
    } finally {
      setTimeout(() => setIsRequesting(false), 2000);
    }
  };

  return (
    <div className="flex h-full min-h-[100dvh] md:h-screen overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-['Plus_Jakarta_Sans']">
      {/* Sidebar Desktop */}
      <Sidebar />

      {/* Main Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#faf8ff] dark:bg-slate-950">
        {/* Header */}
        <Header
          title="Portefeuille & Revenus"
          subtitle="Suivi de vos gains de courses et règlements"
        />

        {/* Scrollable Canvas */}
        <main className="flex-1 overflow-y-auto custom-scrollbar p-4 md:p-8 space-y-6 pb-28 md:pb-8">
          {/* Header Balance Banner */}
          <div className="bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 rounded-3xl p-6 sm:p-8 text-white shadow-xl relative overflow-hidden">
            <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-xs font-bold">
                    {isCommissionEnabled
                      ? `Commission ${configuredCommissionPercent}% après POD • Gains nets calculés`
                      : '0% Commission (Désactivée) • 100% Revenus'}
                  </span>
                  <span className="text-xs text-slate-400 font-mono">Cotonou Hub</span>
                </div>
                <div className="text-xs text-slate-300 font-semibold uppercase tracking-wider">
                  Solde Disponible au Retrait
                </div>
                <div className="text-3xl sm:text-4xl font-black tracking-tight text-white flex items-baseline gap-2">
                  <span>{availableBalance.toLocaleString('fr-FR')}</span>
                  <span className="text-sm font-bold text-blue-300">FCFA</span>
                </div>
                <p className="text-xs text-slate-300">
                  Total des gains nets confirmés : <strong className="text-white">{totalConfirmedNetEarnings.toLocaleString('fr-FR')} FCFA</strong>
                </p>
              </div>

              {/* Fast Payout Trigger - Direct Settlement */}
              <div className="bg-white/10 backdrop-blur-md p-4 rounded-2xl border border-white/15 max-w-sm w-full space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-white flex items-center gap-1.5">
                    <Handshake className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>Règlement Direct (Main à main / MoMo)</span>
                  </span>
                  <span className="px-2 py-0.5 rounded bg-emerald-500/30 text-emerald-300 font-bold text-[10px]">
                    Direct
                  </span>
                </div>
                
                <p className="text-xs text-slate-200 leading-relaxed">
                  Les encaissements et règlements s&apos;effectuent directement entre vendeurs, livreurs et clients. Ce portefeuille centralise votre comptabilité et vos statistiques.
                </p>

                <div className="pt-1 flex items-center justify-between text-[11px] text-slate-300 border-t border-white/15">
                  <span className="flex items-center gap-1">
                    <TrendingUp className="w-3.5 h-3.5 text-blue-300" />
                    <span>Suivi analytique 100% actif</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => showToast("Les règlements sont effectués en direct entre les parties. Ce portefeuille comptabilise vos statistiques et revenus.", "info")}
                    className="min-h-[44px] text-blue-300 hover:text-white font-bold underline cursor-pointer inline-flex items-center"
                  >
                    En savoir plus
                  </button>
                </div>
              </div>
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
                {totalConfirmedNetEarnings.toLocaleString('fr-FR')} <span className="text-xs text-slate-400 dark:text-slate-500">FCFA</span>
              </div>
              <p className="text-[11px] text-emerald-600 dark:text-emerald-400 font-bold">
                {myCompletedDeliveries.length > 0
                  ? `${myCompletedDeliveries.length} course(s) créditée(s) · Brut ${totalGrossCompletedFees.toLocaleString('fr-FR')} F`
                  : '0 FCFA crédité pour le moment'}
              </p>
            </div>

            <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-1">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-semibold">
                <span>ENCAISSEMENTS MARCHAND (COD)</span>
                <span className="p-1.5 bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 rounded-lg inline-flex items-center justify-center">
                  <CreditCard className="w-4 h-4" />
                </span>
              </div>
              <div className="text-2xl font-black text-amber-700 dark:text-amber-400">
                {pendingCODToReturn.toLocaleString('fr-FR')} <span className="text-xs text-slate-400 dark:text-slate-500">FCFA</span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">À reverser aux commerçants partenaires</p>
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
                  ({totalConfirmedCommission.toLocaleString('fr-FR')} FCFA prélevés)
                </span>
              </div>
              <p className="text-[11px] text-emerald-700 dark:text-emerald-400 font-bold">
                {isCommissionEnabled
                  ? `Active : prélevée uniquement après confirmation POD`
                  : `Commission désactivée (taux ${configuredCommissionPercent}% en veille)`}
              </p>
            </div>
          </div>

          {/* Transactions History */}
          <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
              <div>
                <h3 className="font-bold text-slate-900 dark:text-white text-sm">Historique des Transactions &amp; Règlements</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">Revenus de courses et virements Mobile Money</p>
              </div>
              <span className="px-3 py-1 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-xl text-xs font-bold shrink-0">
                {myDeliveries.length} transaction{myDeliveries.length > 1 ? 's' : ''}
              </span>
            </div>

            <div className="space-y-3">
              {myDeliveries.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400 dark:text-slate-500 space-y-1">
                  <p className="font-semibold text-slate-700 dark:text-slate-300">Aucune transaction pour ce livreur</p>
                  <p>Vos revenus de courses réelles apparaîtront ici au fur et à mesure.</p>
                </div>
              ) : (
                myDeliveries.map((d) => {
                  const txId = `TR-${d.id.replace('LL-', '')}`;
                  const isDelivered = d.status === 'livree';
                  const isFailed = d.status === 'echec';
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
                    ? 'Échec • Non créditée'
                    : 'Estimé (avant POD)';

                  return (
                    <div key={d.id} className="flex items-center justify-between gap-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-800 hover:border-slate-200 dark:hover:border-slate-700 transition-colors">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <span className={`w-9 h-9 rounded-xl flex items-center justify-center text-base shrink-0 ${isDelivered ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400' : isFailed ? 'bg-slate-200 dark:bg-slate-800 text-slate-500' : 'bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-400'}`}>
                          {isDelivered ? <ArrowDown className="w-4 h-4" /> : <ArrowUp className="w-4 h-4" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-bold text-slate-900 dark:text-white truncate">Course #{d.id} - {d.pickupLocation?.commune || 'Cotonou'}</div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono mt-0.5">
                            {d.createdAt || 'Récemment'} • Réf : {txId}
                            {isDelivered && confirmedComm > 0 ? ` • Brut ${(d.deliveryFee ?? 0).toLocaleString('fr-FR')} F` : ''}
                          </div>
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className={`text-xs sm:text-sm font-black font-mono ${isDelivered ? 'text-emerald-700 dark:text-emerald-400' : isFailed ? 'text-slate-400' : 'text-blue-700 dark:text-blue-300'}`}>
                          {amountText}
                        </div>
                        <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 block">{statusLabel}</span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <MobileBottomNav />
    </div>
  );
};
