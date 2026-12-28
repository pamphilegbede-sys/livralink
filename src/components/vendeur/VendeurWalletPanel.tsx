import React, { useCallback, useEffect, useState } from 'react';
import { auth } from '../../firebase/config';
import { useApp } from '../../context/AppContext';
import { formatSasPayChannelsLabel, getCustomerPaymentModeLabel } from '../../utils/paymentModes';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Clock,
  CreditCard,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Wallet,
} from 'lucide-react';

export interface VendorWalletData {
  vendorWalletBalanceFCFA?: number;
  walletBalanceFCFA?: number;
  pendingEscrowFCFA?: number;
  pendingOnlineProductFCFA?: number;
  settledAvailableFCFA?: number;
  unsettledBalanceFCFA?: number;
  legacyWalletBalanceFCFA?: number;
  legacyWalletFrozen?: boolean;
  regularizationDebtFCFA?: number;
  totalVendorEarnedFCFA?: number;
  payoutPhone?: string;
  payoutOperator?: string;
  saspayReady?: boolean;
  enabledNetworks?: string[];
  transactions?: Array<{
    id: string;
    type?: string;
    direction?: string;
    amountFCFA?: number;
    note?: string;
    status?: string;
    orderId?: string;
    createdAt?: number;
  }>;
  onlineOrders?: Array<{
    id: string;
    firestoreDocId: string;
    clientName: string;
    status: string;
    customerPaymentMode: string;
    paymentStatus: string;
    itemValueCOD: number;
    deliveryFee: number;
    onlinePayableFCFA: number;
    vendorCreditApplied: boolean;
    vendorCreditAmountFCFA: number;
    createdAt: number;
  }>;
}

export interface VendorWalletDisplayState {
  vendorBalanceFCFA: number;
  settledAvailableFCFA: number;
  isSettledStatusAvailable: boolean;
  unsettledBalanceFCFA: number;
  pendingEscrowFCFA: number;
  regularizationDebtFCFA: number;
  canWithdraw: boolean;
  settlementUnavailableMessage: string | null;
}

/**
 * Résout l'état affichable et retirable du portefeuille vendeur de façon fail-closed (NEW-10) :
 * - Ne retombe jamais sur `walletBalanceFCFA` (legacy) ;
 * - Si `settledAvailableFCFA` est absent ou invalide, le retirable vaut strictement 0 FCFA
 *   avec un message d'indisponibilité explicite (jamais substitué par le solde comptable non réglé).
 */
export function resolveVendorWalletDisplayState(
  data: Partial<VendorWalletData> | null | undefined
): VendorWalletDisplayState {
  const vendorBalanceFCFA =
    typeof data?.vendorWalletBalanceFCFA === 'number' &&
    Number.isFinite(data.vendorWalletBalanceFCFA) &&
    data.vendorWalletBalanceFCFA >= 0
      ? Math.round(data.vendorWalletBalanceFCFA)
      : 0;

  const isSettledStatusAvailable =
    typeof data?.settledAvailableFCFA === 'number' &&
    Number.isFinite(data.settledAvailableFCFA) &&
    data.settledAvailableFCFA >= 0;

  const settledAvailableFCFA = isSettledStatusAvailable
    ? Math.round(data!.settledAvailableFCFA!)
    : 0;

  const unsettledBalanceFCFA =
    typeof data?.unsettledBalanceFCFA === 'number' &&
    Number.isFinite(data.unsettledBalanceFCFA) &&
    data.unsettledBalanceFCFA >= 0
      ? Math.round(data.unsettledBalanceFCFA)
      : 0;

  const pendingEscrowFCFA =
    typeof data?.pendingEscrowFCFA === 'number' &&
    Number.isFinite(data.pendingEscrowFCFA) &&
    data.pendingEscrowFCFA >= 0
      ? Math.round(data.pendingEscrowFCFA)
      : typeof data?.pendingOnlineProductFCFA === 'number' &&
          Number.isFinite(data.pendingOnlineProductFCFA) &&
          data.pendingOnlineProductFCFA >= 0
        ? Math.round(data.pendingOnlineProductFCFA)
        : 0;

  const regularizationDebtFCFA =
    typeof data?.regularizationDebtFCFA === 'number' &&
    Number.isFinite(data.regularizationDebtFCFA) &&
    data.regularizationDebtFCFA >= 0
      ? Math.round(data.regularizationDebtFCFA)
      : 0;

  const settlementUnavailableMessage =
    data && !isSettledStatusAvailable
      ? 'Statut règlement SasPay indisponible — 0 FCFA retirable par sécurité tant que le rapprochement bancaire PSP n’est pas confirmé.'
      : null;

  const canWithdraw = Boolean(
    data &&
      isSettledStatusAvailable &&
      settledAvailableFCFA > 0 &&
      regularizationDebtFCFA <= 0
  );

  return {
    vendorBalanceFCFA,
    settledAvailableFCFA,
    isSettledStatusAvailable,
    unsettledBalanceFCFA,
    pendingEscrowFCFA,
    regularizationDebtFCFA,
    canWithdraw,
    settlementUnavailableMessage,
  };
}

const PAYOUT_OPERATORS = ['MTN MoMo', 'Moov Money', 'Celtiis Cash'] as const;

export const VendeurWalletPanel: React.FC = () => {
  const { showToast, firebaseUser } = useApp();
  const [data, setData] = useState<VendorWalletData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawOperator, setWithdrawOperator] = useState<string>('MTN MoMo');
  const [withdrawPhone, setWithdrawPhone] = useState('');
  const [withdrawing, setWithdrawing] = useState(false);

  const loadWallet = useCallback(async () => {
    if (!auth.currentUser) return;
    setLoading(true);
    setError(null);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/vendor/wallet', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setError(json.error || 'Portefeuille vendeur temporairement indisponible.');
        return;
      }
      setData(json as VendorWalletData);
      if (json.payoutPhone && !withdrawPhone) {
        setWithdrawPhone(String(json.payoutPhone));
      }
      if (json.payoutOperator) {
        setWithdrawOperator(String(json.payoutOperator));
      }
    } catch {
      setError('Erreur réseau lors du chargement du portefeuille vendeur.');
    } finally {
      setLoading(false);
    }
  }, [withdrawPhone]);

  useEffect(() => {
    void loadWallet();
  }, [firebaseUser?.uid]); // eslint-disable-line react-hooks/exhaustive-deps

  const displayState = resolveVendorWalletDisplayState(data);

  const handleWithdraw = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!auth.currentUser) return;
    const amount = Math.round(Number(withdrawAmount));
    if (!Number.isInteger(amount) || amount < 1000) {
      showToast('Montant minimum de retrait : 1 000 FCFA.', 'error');
      return;
    }
    if (data && !displayState.isSettledStatusAvailable) {
      showToast(
        displayState.settlementUnavailableMessage ||
          'Statut règlement SasPay indisponible : retrait bloqué par sécurité.',
        'error'
      );
      return;
    }
    if (data && displayState.regularizationDebtFCFA > 0) {
      showToast('Retrait bloqué : une dette de régularisation est en cours sur votre compte.', 'error');
      return;
    }
    if (data && amount > displayState.vendorBalanceFCFA) {
      showToast('Solde vendeur insuffisant pour ce retrait.', 'error');
      return;
    }
    if (data && amount > displayState.settledAvailableFCFA) {
      showToast(
        `Fonds non encore réglés par SasPay. Disponible immédiatement : ${displayState.settledAvailableFCFA.toLocaleString('fr-FR')} FCFA.`,
        'error'
      );
      return;
    }
    const cleanPhone = withdrawPhone.trim();
    if (cleanPhone.replace(/\D/g, '').length < 8) {
      showToast('Veuillez saisir un numéro Mobile Money valide.', 'error');
      return;
    }

    setWithdrawing(true);
    try {
      const token = await auth.currentUser.getIdToken();
      const idempotencyKey = `vwdr_${firebaseUser?.uid?.slice(0, 8) || 'v'}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      // Étape 1 : verrouillage transactionnel & contrôle solde / fonds réglés
      const lockRes = await fetch('/api/wallet/verify-idempotency', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ idempotencyKey, amount, walletType: 'vendor' }),
      });
      const lockJson = await lockRes.json().catch(() => ({}));
      if (!lockRes.ok || !lockJson.allowed) {
        showToast(lockJson.error || 'Demande de retrait refusée.', 'error');
        return;
      }

      // Étape 2 : exécution idempotente du retrait
      const commitRes = await fetch('/api/wallet/commit-payout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          idempotencyKey,
          amount,
          walletType: 'vendor',
          operator: withdrawOperator,
          payoutPhone: cleanPhone,
        }),
      });
      const commitJson = await commitRes.json().catch(() => ({}));
      if (!commitRes.ok || !commitJson.success) {
        showToast(commitJson.error || 'Échec du retrait vendeur.', 'error');
        return;
      }

      showToast(
        `Retrait de ${amount.toLocaleString('fr-FR')} FCFA enregistré (Réf : ${commitJson.providerReference || 'OK'}).`,
        'success'
      );
      setWithdrawAmount('');
      setWithdrawOpen(false);
      await loadWallet();
    } catch {
      showToast('Erreur réseau lors de la demande de retrait.', 'error');
    } finally {
      setWithdrawing(false);
    }
  };

  return (
    <section
      aria-label="Portefeuille vendeur"
      className="p-5 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Wallet className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <h2 className="text-sm font-extrabold text-slate-900 dark:text-white">
              Portefeuille vendeur (Option 3 — Paiements en ligne)
            </h2>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Récupérez le montant de vos produits payés en ligne via SasPay ({formatSasPayChannelsLabel(data?.enabledNetworks)} · Carte bancaire) après validation POD.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadWallet()}
            className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Actualiser</span>
          </button>
          <button
            type="button"
            onClick={() => setWithdrawOpen((prev) => !prev)}
            className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer shadow-2xs"
          >
            <ArrowUpRight className="w-3.5 h-3.5" />
            <span>Retirer mes fonds</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {(data?.regularizationDebtFCFA ?? 0) > 0 && (
        <div className="p-3 rounded-2xl bg-red-50 dark:bg-red-950/35 border border-red-200 dark:border-red-900 text-xs text-red-800 dark:text-red-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>
            Retraits temporairement bloqués : dette de régularisation de{' '}
            <strong className="font-mono">{(data?.regularizationDebtFCFA ?? 0).toLocaleString('fr-FR')} FCFA</strong>{' '}
            suite à un remboursement post-versement.
          </span>
        </div>
      )}

      {(data?.legacyWalletBalanceFCFA ?? 0) > 0 && (
        <div className="p-3 rounded-2xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-300 flex items-center gap-2">
          <Clock className="w-4 h-4 shrink-0 text-amber-600" />
          <span>
            Ancien solde historique gelé / en réconciliation :{' '}
            <strong className="font-mono">{(data?.legacyWalletBalanceFCFA ?? 0).toLocaleString('fr-FR')} FCFA</strong>{' '}
            (distinct du solde vendeur électronique retirable).
          </span>
        </div>
      )}

      {displayState.settlementUnavailableMessage && (
        <div className="p-3 rounded-2xl bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{displayState.settlementUnavailableMessage}</span>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="p-4 rounded-2xl bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200/80 dark:border-emerald-900/60">
          <div className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-300 flex items-center justify-between">
            <span>Réglé · Retirable</span>
            <ShieldCheck className="w-3.5 h-3.5" />
          </div>
          <div className="text-xl font-black font-mono text-emerald-900 dark:text-emerald-200 mt-1">
            {displayState.settledAvailableFCFA.toLocaleString('fr-FR')} FCFA
          </div>
          {data && !displayState.isSettledStatusAvailable && (
            <div className="text-[10px] text-amber-700 dark:text-amber-300 mt-0.5 font-semibold">
              Statut règlement indisponible
            </div>
          )}
        </div>
        <div className="p-4 rounded-2xl bg-blue-50/70 dark:bg-blue-950/25 border border-blue-200/80 dark:border-blue-900/60">
          <div className="text-[11px] font-semibold text-blue-800 dark:text-blue-300 flex items-center justify-between">
            <span>En attente règlement SasPay</span>
            <Clock className="w-3.5 h-3.5" />
          </div>
          <div className="text-xl font-black font-mono text-blue-900 dark:text-blue-200 mt-1">
            {displayState.unsettledBalanceFCFA.toLocaleString('fr-FR')} FCFA
          </div>
        </div>
        <div className="p-4 rounded-2xl bg-amber-50/70 dark:bg-amber-950/25 border border-amber-200/80 dark:border-amber-900/60">
          <div className="text-[11px] font-semibold text-amber-800 dark:text-amber-300 flex items-center justify-between">
            <span>Séquestre (attente POD)</span>
            <Clock className="w-3.5 h-3.5" />
          </div>
          <div className="text-xl font-black font-mono text-amber-900 dark:text-amber-200 mt-1">
            {displayState.pendingEscrowFCFA.toLocaleString('fr-FR')} FCFA
          </div>
        </div>
        <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
          <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 flex items-center justify-between">
            <span>Solde comptable vendeur</span>
            <CreditCard className="w-3.5 h-3.5" />
          </div>
          <div className="text-xl font-black font-mono text-slate-900 dark:text-white mt-1">
            {displayState.vendorBalanceFCFA.toLocaleString('fr-FR')} FCFA
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Total cumulé : {(data?.totalVendorEarnedFCFA ?? 0).toLocaleString('fr-FR')} F
          </div>
        </div>
      </div>

      {withdrawOpen && (
        <form
          onSubmit={handleWithdraw}
          className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 grid grid-cols-1 sm:grid-cols-4 gap-3 items-end"
        >
          <div className="space-y-1">
            <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300 block">
              Montant (min. 1 000 FCFA)
            </label>
            <input
              type="number"
              min={1000}
              step={100}
              required
              value={withdrawAmount}
              onChange={(e) => setWithdrawAmount(e.target.value)}
              placeholder="Ex: 15000"
              className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono font-bold text-slate-900 dark:text-white outline-none focus:border-emerald-600"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300 block">
              Opérateur Mobile Money
            </label>
            <select
              value={withdrawOperator}
              onChange={(e) => setWithdrawOperator(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-bold text-slate-900 dark:text-white outline-none focus:border-emerald-600"
            >
              {PAYOUT_OPERATORS.map((op) => (
                <option key={op} value={op}>
                  {op}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300 block">
              Numéro de réception (+229)
            </label>
            <input
              type="tel"
              required
              value={withdrawPhone}
              onChange={(e) => setWithdrawPhone(e.target.value)}
              placeholder="Ex: +2290197000000"
              className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-white outline-none focus:border-emerald-600"
            />
          </div>
          <button
            type="submit"
            disabled={withdrawing}
            className="min-h-[38px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            {withdrawing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowUpRight className="w-3.5 h-3.5" />}
            <span>Confirmer le retrait</span>
          </button>
        </form>
      )}

      {data && ((data.transactions?.length ?? 0) > 0 || (data.onlineOrders?.length ?? 0) > 0) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
          <div className="space-y-2">
            <h3 className="text-xs font-bold text-slate-700 dark:text-slate-300">
              Derniers mouvements portefeuille
            </h3>
            {(data.transactions?.length ?? 0) === 0 ? (
              <p className="text-[11px] text-slate-400">Aucun mouvement enregistré pour le moment.</p>
            ) : (
              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                {(data.transactions ?? []).slice(0, 8).map((tx) => {
                  const isCredit = tx.direction === 'credit';
                  return (
                    <div
                      key={tx.id}
                      className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-700/70 flex items-center justify-between gap-2 text-[11px]"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {isCredit ? (
                          <ArrowDownLeft className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        ) : (
                          <ArrowUpRight className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-800 dark:text-slate-200 truncate">
                            {tx.note || tx.type || 'Opération'}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            {tx.createdAt ? new Date(tx.createdAt).toLocaleString('fr-FR') : '—'}
                          </div>
                        </div>
                      </div>
                      <span
                        className={`font-mono font-black whitespace-nowrap ${
                          isCredit ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'
                        }`}
                      >
                        {isCredit ? '+' : '-'}
                        {Math.abs(Number(tx.amountFCFA || 0)).toLocaleString('fr-FR')} F
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="space-y-2">
            <h3 className="text-xs font-bold text-slate-700 dark:text-slate-300">
              Commandes payées en ligne (Options 2 &amp; 3)
            </h3>
            {(data.onlineOrders?.length ?? 0) === 0 ? (
              <p className="text-[11px] text-slate-400">Aucune commande en ligne créée pour le moment.</p>
            ) : (
              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                {(data.onlineOrders ?? []).slice(0, 8).map((o) => {
                  const meta = getCustomerPaymentModeLabel(o.customerPaymentMode);
                  const isPaid = o.paymentStatus === 'paid';
                  return (
                    <div
                      key={o.firestoreDocId}
                      className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-700/70 flex items-center justify-between gap-2 text-[11px]"
                    >
                      <div className="min-w-0">
                        <div className="font-bold text-slate-800 dark:text-slate-200 truncate">
                          <span className="font-mono">{o.id}</span> · {o.clientName}
                        </div>
                        <div className="text-[10px] text-slate-500">{meta.shortLabel}</div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-mono font-bold text-slate-900 dark:text-white">
                          {o.onlinePayableFCFA.toLocaleString('fr-FR')} F
                        </div>
                        <div
                          className={`text-[10px] font-bold ${
                            o.vendorCreditApplied
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : isPaid
                                ? 'text-blue-600 dark:text-blue-400'
                                : 'text-amber-600 dark:text-amber-400'
                          }`}
                        >
                          {o.vendorCreditApplied
                            ? 'Crédité vendeur'
                            : isPaid
                              ? 'Payé SasPay'
                              : 'En attente'}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
