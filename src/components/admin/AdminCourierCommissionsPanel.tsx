import React, { useCallback, useEffect, useState } from 'react';
import { auth } from '../../firebase/config';
import { useApp } from '../../context/AppContext';
import type { CommissionTopupRecord, CommissionTopupStatus, CommissionWalletTransaction } from '../../types';
import {
  AlertTriangle,
  CheckCircle2,
  CreditCard,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Wallet,
} from 'lucide-react';

interface AdminCommissionOverviewResponse {
  config: {
    commissionEnabled: boolean;
    commissionCollectionMode: 'prepaid_wallet' | 'earnings_deduction';
    platformCommissionPercent: number;
    commissionTopupMinFCFA: number;
    commissionTopupMaxFCFA: number;
    commissionsActivatedAt: string | null;
  };
  saspay: {
    ready: boolean;
    environment: 'sandbox' | 'live';
    enabledNetworks: string[];
    payoutSupported: boolean;
    missingEnvVars: string[];
  };
  kpis: {
    totalCollectedFCFA: number;
    totalDueFCFA: number;
    totalTopupsConfirmedFCFA: number;
    indebtedCouriersCount: number;
    affectedCouriersCount: number;
    paymentStatusCounts: Record<CommissionTopupStatus, number>;
  };
  indebtedCouriers: Array<{
    uid: string;
    name: string;
    email: string;
    phone: string;
    commissionWalletBalanceFCFA: number;
    commissionDebtFCFA: number;
    commissionTotalPaidFCFA: number;
    commissionTotalDueFCFA: number;
    commissionBlocked: boolean;
  }>;
  recentTopups: CommissionTopupRecord[];
  recentTransactions: CommissionWalletTransaction[];
}

const TOPUP_STATUS_META: Record<CommissionTopupStatus, { label: string; cls: string }> = {
  pending: { label: 'En attente', cls: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800' },
  verifying: { label: 'Vérification en cours', cls: 'bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800' },
  approved: { label: 'Paiement confirmé', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800' },
  failed: { label: 'Échec', cls: 'bg-red-50 text-red-800 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800' },
  cancelled: { label: 'Annulé', cls: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700' },
};

const TX_TYPE_LABELS: Record<string, string> = {
  topup_credit: 'Recharge confirmée',
  commission_debit: 'Commission prélevée',
  debt_recorded: 'Dette enregistrée',
  debt_settlement: 'Régularisation dette',
  adjustment: 'Ajustement',
};

export const AdminCourierCommissionsPanel: React.FC = () => {
  const { showToast, setPlatformConfig } = useApp();
  const [data, setData] = useState<AdminCommissionOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [ratesLoading, setRatesLoading] = useState(false);
  const [ratesError, setRatesError] = useState<string | null>(null);
  const [ratesData, setRatesData] = useState<Array<Record<string, any>> | null>(null);

  const [rateDraft, setRateDraft] = useState('5');
  const [minDraft, setMinDraft] = useState('500');
  const [maxDraft, setMaxDraft] = useState('500000');
  const [pendingToggleTarget, setPendingToggleTarget] = useState<boolean | null>(null);
  const [activeSubTab, setActiveSubTab] = useState<'indebted' | 'topups' | 'ledger'>('indebted');

  const fetchOverview = useCallback(async () => {
    if (!auth.currentUser) return;
    setLoading(true);
    setError(null);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/admin/commissions/overview', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setError(json.error || 'Impossible de charger les paramètres des commissions livreurs.');
        return;
      }
      setData(json as AdminCommissionOverviewResponse);
      setRateDraft(String(json.config?.platformCommissionPercent ?? 5));
      setMinDraft(String(json.config?.commissionTopupMinFCFA ?? 500));
      setMaxDraft(String(json.config?.commissionTopupMaxFCFA ?? 500000));
    } catch {
      setError('Erreur réseau lors du chargement des commissions livreurs.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchOverview();
  }, [fetchOverview]);

  const updateSettings = async (patch: Record<string, any>, successMsg: string) => {
    if (!auth.currentUser) return;
    setSaving(true);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/admin/commissions/settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(patch),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(json.error || 'Échec de mise à jour des commissions.', 'error');
        return;
      }
      showToast(successMsg, 'success');
      setPendingToggleTarget(null);
      if (json.commissions) {
        setPlatformConfig((prev) => ({
          ...prev,
          commissions: { ...prev.commissions, ...json.commissions },
        }));
      }
      await fetchOverview();
    } catch {
      showToast('Erreur réseau lors de la sauvegarde.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRates = async (e: React.FormEvent) => {
    e.preventDefault();
    const rate = Number(rateDraft);
    const minV = parseInt(minDraft, 10);
    const maxV = parseInt(maxDraft, 10);
    if (!Number.isFinite(rate) || rate < 0 || rate > 50) {
      showToast('Le taux doit être compris entre 0 et 50%.', 'error');
      return;
    }
    if (!Number.isInteger(minV) || !Number.isInteger(maxV) || minV < 100 || minV > maxV) {
      showToast('Bornes de recharge invalides (minimum <= maximum, min >= 100 FCFA).', 'error');
      return;
    }
    await updateSettings(
      {
        platformCommissionPercent: rate,
        commissionTopupMinFCFA: minV,
        commissionTopupMaxFCFA: maxV,
      },
      'Paramètres de commission enregistrés.'
    );
  };

  const handleReconcile = async () => {
    if (!auth.currentUser || reconciling) return;
    setReconciling(true);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/admin/commissions/reconcile-topups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ limit: 50 }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(json.error || 'Échec de la réconciliation SasPay.', 'error');
        return;
      }
      showToast(
        `Réconciliation terminée : ${json.checked} vérifiée(s), ${json.approved} confirmée(s), ${json.failed + json.cancelled} échec/annulée(s), ${json.stillPending} en attente.`,
        'success'
      );
      await fetchOverview();
    } catch {
      showToast('Erreur réseau lors de la réconciliation SasPay.', 'error');
    } finally {
      setReconciling(false);
    }
  };

  const handleLoadSasPayRates = async () => {
    if (!auth.currentUser || ratesLoading) return;
    setRatesLoading(true);
    setRatesError(null);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/admin/saspay/rates', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setRatesError(json.error || 'Impossible de charger les tarifs marchands SasPay.');
        setRatesData(null);
        return;
      }
      setRatesData(Array.isArray(json.rates) ? json.rates : []);
    } catch {
      setRatesError('Erreur réseau lors de la lecture des tarifs SasPay.');
      setRatesData(null);
    } finally {
      setRatesLoading(false);
    }
  };

  const isEnabled = data?.config?.commissionEnabled === true;

  return (
    <section className="p-5 sm:p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Wallet className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <h3 className="font-extrabold text-sm text-slate-900 dark:text-white">
              Paramètres des commissions livreurs
            </h3>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Prélèvement exclusivement après confirmation POD sur les frais de livraison via le portefeuille prépayé (non rétroactif).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loading || ratesLoading}
            onClick={() => void handleLoadSasPayRates()}
            className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {ratesLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wallet className="w-3.5 h-3.5" />}
            <span>Consulter mes tarifs SasPay</span>
          </button>
          <button
            type="button"
            disabled={loading || reconciling}
            onClick={() => void handleReconcile()}
            className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
          >
            {reconciling ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CreditCard className="w-3.5 h-3.5" />}
            <span>Réconcilier SasPay</span>
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchOverview()}
            className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Actualiser</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-2xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 text-xs text-red-800 dark:text-red-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Status + Toggle + Config Form */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-bold text-slate-900 dark:text-white">
                Statut des commissions livreurs
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                {isEnabled
                  ? `Actives (${data?.config.platformCommissionPercent ?? 5}% des frais de livraison)`
                  : 'Désactivées par défaut (mode gratuit)'}
              </div>
            </div>
            <button
              type="button"
              disabled={saving || loading || !data}
              onClick={() => setPendingToggleTarget(!isEnabled)}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                isEnabled
                  ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 hover:bg-slate-800'
                  : 'bg-blue-600 text-white hover:bg-blue-700'
              }`}
            >
              {isEnabled ? 'Désactiver' : 'Activer'}
            </button>
          </div>

          {data?.config.commissionsActivatedAt && (
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Dernière activation : {new Date(data.config.commissionsActivatedAt).toLocaleString('fr-FR')}
            </p>
          )}

          <div className="pt-2 border-t border-slate-200 dark:border-slate-700 text-[11px] flex flex-wrap items-center justify-between gap-2">
            <span className="text-slate-600 dark:text-slate-300 font-semibold">
              Passerelle SasPay ({data?.saspay.environment || 'sandbox'}) :
            </span>
            <span className={`font-bold ${data?.saspay.ready ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}`}>
              {data?.saspay.ready ? 'Prête (PAYIN)' : 'Clés serveur à configurer'}
            </span>
          </div>
          <p className="text-[10px] text-slate-500 dark:text-slate-400">
            Réseaux Bénin actifs : <span className="font-mono font-bold">{(data?.saspay.enabledNetworks || ['mtn_bj']).join(', ')}</span> (XOF) · Retraits sortants (PAYOUT) isolés (liste blanche IP marchand requise).
          </p>
          {!data?.saspay.ready && data?.saspay.missingEnvVars?.length ? (
            <p className="text-[10px] text-slate-500 dark:text-slate-400 font-mono">
              Manquant : {data.saspay.missingEnvVars.join(', ')}
            </p>
          ) : null}
          {ratesError && (
            <p className="text-[10px] text-amber-700 dark:text-amber-300 font-medium">
              {ratesError}
            </p>
          )}
          {ratesData && (
            <div className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 space-y-1.5">
              <div className="text-[10px] font-bold text-slate-700 dark:text-slate-300">
                Tarifs réels du compte marchand SasPay
              </div>
              {ratesData.length === 0 ? (
                <div className="text-[10px] text-slate-500">Aucun tarif retourné pour ce compte.</div>
              ) : (
                <div className="space-y-1">
                  {ratesData.map((r, idx) => (
                    <div key={String(r.network || idx)} className="text-[10px] text-slate-600 dark:text-slate-300 font-mono flex flex-wrap justify-between gap-2">
                      <span>{String(r.network || r.country || 'BJ')}</span>
                      <span>
                        Mode : {String(r.fee_charge_mode || '—')} · Payin : {r.payin_fee_percent ?? '—'}%
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <form onSubmit={handleSaveRates} className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="space-y-1">
              <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">Taux (%)</span>
              <input
                type="number"
                step="0.5"
                min="0"
                max="50"
                value={rateDraft}
                onChange={(e) => setRateDraft(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-bold text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-blue-500"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">Recharge min (F)</span>
              <input
                type="number"
                min="100"
                max="50000"
                step="100"
                value={minDraft}
                onChange={(e) => setMinDraft(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-bold text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-blue-500"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">Recharge max (F)</span>
              <input
                type="number"
                min="1000"
                max="2000000"
                step="1000"
                value={maxDraft}
                onChange={(e) => setMaxDraft(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-bold text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-blue-500"
              />
            </label>
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-bold hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {saving ? 'Enregistrement...' : 'Enregistrer les paramètres'}
            </button>
          </div>
        </form>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
          <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Commissions perçues</div>
          <div className="text-lg font-black text-slate-900 dark:text-white mt-1 font-mono">
            {(data?.kpis.totalCollectedFCFA ?? 0).toLocaleString('fr-FR')} F
          </div>
        </div>
        <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
          <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Commissions dues</div>
          <div className="text-lg font-black text-amber-700 dark:text-amber-400 mt-1 font-mono">
            {(data?.kpis.totalDueFCFA ?? 0).toLocaleString('fr-FR')} F
          </div>
        </div>
        <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
          <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Recharges confirmées</div>
          <div className="text-lg font-black text-blue-700 dark:text-blue-400 mt-1 font-mono">
            {(data?.kpis.totalTopupsConfirmedFCFA ?? 0).toLocaleString('fr-FR')} F
          </div>
        </div>
        <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
          <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Livreurs bloqués / Total</div>
          <div className="text-lg font-black text-slate-900 dark:text-white mt-1 font-mono">
            {data?.kpis.indebtedCouriersCount ?? 0} / {data?.kpis.affectedCouriersCount ?? 0}
          </div>
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-2">
        <button
          type="button"
          onClick={() => setActiveSubTab('indebted')}
          className={`px-3 py-1.5 rounded-xl text-xs font-bold cursor-pointer ${
            activeSubTab === 'indebted'
              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
              : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          Livreurs avec dette ({data?.indebtedCouriers.length ?? 0})
        </button>
        <button
          type="button"
          onClick={() => setActiveSubTab('topups')}
          className={`px-3 py-1.5 rounded-xl text-xs font-bold cursor-pointer ${
            activeSubTab === 'topups'
              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
              : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          Recharges SasPay ({data?.recentTopups.length ?? 0})
        </button>
        <button
          type="button"
          onClick={() => setActiveSubTab('ledger')}
          className={`px-3 py-1.5 rounded-xl text-xs font-bold cursor-pointer ${
            activeSubTab === 'ledger'
              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
              : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          Historique opérations ({data?.recentTransactions.length ?? 0})
        </button>
      </div>

      {/* Tab Content */}
      {activeSubTab === 'indebted' && (
        <div className="space-y-2">
          {!data?.indebtedCouriers.length ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-4 text-center flex items-center justify-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <span>Aucun livreur ne possède de commission impayée.</span>
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead>
                  <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <th className="py-2 pr-3 font-semibold">Livreur</th>
                    <th className="py-2 pr-3 font-semibold">Solde prépayé</th>
                    <th className="py-2 pr-3 font-semibold">Dette due</th>
                    <th className="py-2 pr-3 font-semibold">Total payé</th>
                    <th className="py-2 font-semibold">Statut</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {data.indebtedCouriers.map((c) => (
                    <tr key={c.uid}>
                      <td className="py-2.5 pr-3">
                        <div className="font-bold text-slate-900 dark:text-white">{c.name}</div>
                        <div className="text-[11px] text-slate-500">{c.phone || c.email}</div>
                      </td>
                      <td className="py-2.5 pr-3 font-mono">{c.commissionWalletBalanceFCFA.toLocaleString('fr-FR')} F</td>
                      <td className="py-2.5 pr-3 font-mono font-bold text-amber-700 dark:text-amber-400">{c.commissionDebtFCFA.toLocaleString('fr-FR')} F</td>
                      <td className="py-2.5 pr-3 font-mono">{c.commissionTotalPaidFCFA.toLocaleString('fr-FR')} F</td>
                      <td className="py-2.5">
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 font-bold text-[11px]">
                          <ShieldAlert className="w-3 h-3" />
                          <span>Nouvelles missions bloquées</span>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeSubTab === 'topups' && (
        <div className="space-y-3">
          {data && (
            <div className="flex flex-wrap gap-2 text-[11px] text-slate-600 dark:text-slate-300">
              <span>En attente : <strong>{data.kpis.paymentStatusCounts.pending}</strong></span>
              <span>• Vérification : <strong>{data.kpis.paymentStatusCounts.verifying}</strong></span>
              <span>• Confirmés : <strong>{data.kpis.paymentStatusCounts.approved}</strong></span>
              <span>• Échecs : <strong>{data.kpis.paymentStatusCounts.failed}</strong></span>
              <span>• Annulés : <strong>{data.kpis.paymentStatusCounts.cancelled}</strong></span>
            </div>
          )}
          {!data?.recentTopups.length ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-4 text-center">
              Aucune recharge de portefeuille de commissions enregistrée.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead>
                  <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <th className="py-2 pr-3 font-semibold">Référence</th>
                    <th className="py-2 pr-3 font-semibold">Livreur (UID)</th>
                    <th className="py-2 pr-3 font-semibold">Montant</th>
                    <th className="py-2 pr-3 font-semibold">Statut</th>
                    <th className="py-2 font-semibold">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {data.recentTopups.map((t) => {
                    const meta = TOPUP_STATUS_META[t.status] || TOPUP_STATUS_META.pending;
                    const isLegacyFedaPay = t.provider === 'fedapay' || t.legacyHistorical === true;
                    const needsManualReconciliation =
                      isLegacyFedaPay && (t.requiresManualReconciliation || t.status === 'pending' || t.status === 'verifying');
                    return (
                      <tr key={t.id}>
                        <td className="py-2.5 pr-3 font-mono text-[11px]">
                          <div>{t.internalReference}</div>
                          {t.providerTransactionId && (
                            <div className="text-slate-400">
                              {isLegacyFedaPay
                                ? `Archive FedaPay (historique) #${t.providerTransactionId}`
                                : `SasPay #${t.providerTransactionId}`}
                            </div>
                          )}
                          {needsManualReconciliation && (
                            <div className="text-[11px] font-sans font-semibold text-amber-700 dark:text-amber-400 mt-0.5">
                              Réconciliation administrative manuelle requise
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[11px]">{t.uid}</td>
                        <td className="py-2.5 pr-3 font-mono font-bold">{t.amountFCFA.toLocaleString('fr-FR')} F</td>
                        <td className="py-2.5 pr-3">
                          <span className={`px-2 py-0.5 rounded-lg border text-[11px] font-bold ${meta.cls}`}>
                            {meta.label}
                          </span>
                        </td>
                        <td className="py-2.5 text-[11px] text-slate-500">
                          {new Date(t.createdAt).toLocaleString('fr-FR')}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeSubTab === 'ledger' && (
        <div className="space-y-2">
          {!data?.recentTransactions.length ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-4 text-center">
              Aucune opération enregistrée sur les portefeuilles de commissions.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead>
                  <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <th className="py-2 pr-3 font-semibold">Opération</th>
                    <th className="py-2 pr-3 font-semibold">Livreur</th>
                    <th className="py-2 pr-3 font-semibold">Montant</th>
                    <th className="py-2 pr-3 font-semibold">Solde après</th>
                    <th className="py-2 font-semibold">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {data.recentTransactions.map((tx) => (
                    <tr key={tx.id}>
                      <td className="py-2.5 pr-3">
                        <div className="font-bold text-slate-900 dark:text-white">{TX_TYPE_LABELS[tx.type] || tx.type}</div>
                        <div className="text-[11px] text-slate-500">{tx.note}</div>
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px]">{tx.uid}</td>
                      <td className={`py-2.5 pr-3 font-mono font-bold ${
                        tx.direction === 'credit'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : tx.direction === 'debit'
                            ? 'text-slate-900 dark:text-white'
                            : 'text-amber-700 dark:text-amber-400'
                      }`}>
                        {tx.direction === 'credit' ? '+' : tx.direction === 'debit' ? '-' : ''}
                        {tx.amountFCFA.toLocaleString('fr-FR')} F
                      </td>
                      <td className="py-2.5 pr-3 font-mono">{tx.balanceAfter.toLocaleString('fr-FR')} F</td>
                      <td className="py-2.5 text-[11px] text-slate-500">{new Date(tx.createdAt).toLocaleString('fr-FR')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Confirmation modal for enabling/disabling commissions */}
      {pendingToggleTarget !== null && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-3xl max-w-md w-full p-6 space-y-4 shadow-xl">
            <h4 className="font-extrabold text-sm text-slate-900 dark:text-white">
              {pendingToggleTarget
                ? 'Activer les commissions livreurs ?'
                : 'Désactiver les commissions livreurs ?'}
            </h4>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {pendingToggleTarget
                ? `Les commissions de ${rateDraft}% s’appliqueront uniquement aux futures livraisons confirmées (POD), sur les frais de livraison uniquement, via le portefeuille prépayé dédié. Aucune livraison déjà terminée ne sera facturée rétroactivement.`
                : 'Aucune commission ne sera calculée ni prélevée sur les nouvelles livraisons tant que l’option restera désactivée. Les dettes déjà enregistrées restent consultables.'}
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => setPendingToggleTarget(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                Annuler
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  void updateSettings(
                    { commissionEnabled: pendingToggleTarget },
                    pendingToggleTarget
                      ? 'Commissions livreurs activées (non rétroactif).'
                      : 'Commissions livreurs désactivées.'
                  )
                }
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {saving ? 'Validation...' : 'Confirmer'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
