import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { auth } from '../../firebase/config';
import { useApp } from '../../context/AppContext';
import {
  AlertTriangle,
  Ban,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  ExternalLink,
  Eye,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Webhook,
  X,
  Zap,
} from 'lucide-react';

interface SasPayOverviewResponse {
  config: {
    ready: boolean;
    environment: 'sandbox' | 'live';
    baseUrl: string;
    enabledNetworks: string[];
    payoutSupported: false;
    hasApiKey: boolean;
    hasWebhookSecret: boolean;
    missingEnvVars: string[];
    country: 'BJ';
    currency: 'XOF';
  };
  webhooks: {
    primaryUrl: string;
    legacyAliasUrl: string;
    requiredHeaders: string[];
    replayToleranceSeconds: number;
    documentedEvents: string[];
  };
  kpis: {
    totalSessions: number;
    pendingSessions: number;
    paidSessions: number;
    failedOrCancelledSessions: number;
    confirmedVolumeFCFA: number;
    webhooksReceived: number;
    testWebhooksReceived: number;
  };
  storageStatus?: 'ok' | 'iam_permission_denied' | 'firestore_unavailable';
  storageWarning?: string;
  sessions: LocalCheckoutSession[];
  recentWebhooks: WebhookJournalItem[];
}

interface LocalCheckoutSession {
  id: string;
  sessionId: string;
  slug?: string;
  providerTransactionId?: string;
  checkoutUrl?: string;
  orderDocId?: string;
  operationType?: string;
  description?: string;
  customerEmail?: string;
  customerName?: string;
  customerPhone?: string;
  amountFCFA: number;
  currency: string;
  status: string;
  environment?: string;
  expiresAt?: string | null;
  createdAt?: number;
  updatedAt?: number;
  paidAt?: number;
}

interface RemoteCheckoutSession {
  id: string;
  slug?: string | null;
  checkoutUrl?: string | null;
  amount: string;
  amountFCFA: number;
  currency: string;
  description: string;
  country?: string;
  customerEmail?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  returnUrl?: string | null;
  status: string;
  transaction?: string | null;
  expiresAt?: string | null;
  paidAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  metadata?: Record<string, any> | null;
}

interface WebhookJournalItem {
  id: string;
  provider?: string;
  type?: string;
  eventType?: string;
  eventId?: string;
  providerReference?: string;
  orderDocId?: string;
  sessionId?: string;
  topupId?: string;
  amountFCFA?: number;
  currency?: string;
  status?: string;
  processed?: boolean;
  signatureVerified?: boolean;
  processedAt?: number;
  createdAt?: number;
}

interface WebhookTestChecks {
  validSignatureAccepted: boolean;
  tamperedSignatureRejected: boolean;
  expiredTimestampRejected: boolean;
  loggedInFirestore: boolean;
}

const SESSION_STATUS_META: Record<string, { label: string; cls: string }> = {
  pending: {
    label: 'En attente',
    cls: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
  },
  creating: {
    label: 'Création',
    cls: 'bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800',
  },
  paid: {
    label: 'Payée',
    cls: 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
  },
  approved: {
    label: 'Payée',
    cls: 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
  },
  failed: {
    label: 'Échec',
    cls: 'bg-red-50 text-red-800 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800',
  },
  cancelled: {
    label: 'Annulée',
    cls: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  },
  expired: {
    label: 'Expirée',
    cls: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700',
  },
};

const WEBHOOK_STATUS_META: Record<string, { label: string; cls: string }> = {
  processed: {
    label: 'Traité',
    cls: 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
  },
  test_received: {
    label: 'Test validé',
    cls: 'bg-indigo-50 text-indigo-800 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-800',
  },
  acknowledged: {
    label: 'Acquitté',
    cls: 'bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800',
  },
  acknowledged_no_credit: {
    label: 'Reçu (sans crédit)',
    cls: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
  },
  duplicate_terminal: {
    label: 'Doublon ignoré',
    cls: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  },
};

const WEBHOOK_EVENT_GROUPS: Array<{ title: string; events: Array<{ name: string; desc: string }> }> = [
  {
    title: 'Transactions (Checkout & Payin)',
    events: [
      { name: 'transaction.created', desc: 'Transaction initiée (journalisée sans crédit).' },
      { name: 'transaction.success', desc: 'Confirmée uniquement après vérification S2S.' },
      { name: 'transaction.failed', desc: 'Transaction échouée.' },
      { name: 'transaction.cancelled', desc: 'Transaction annulée.' },
    ],
  },
  {
    title: 'Retraits & Settlements',
    events: [
      { name: 'settlement.requested', desc: 'Demande de retrait initiée.' },
      { name: 'settlement.approved', desc: 'Retrait approuvé côté SasPay.' },
      { name: 'settlement.success', desc: 'Retrait exécuté avec succès.' },
      { name: 'settlement.failed', desc: 'Échec du retrait.' },
      { name: 'settlement.cancelled', desc: 'Retrait annulé ou refusé.' },
    ],
  },
  {
    title: 'Transferts Inter-Wallet & Test',
    events: [
      { name: 'wallet_transfer.requested', desc: 'Transfert interwallet demandé.' },
      { name: 'wallet_transfer.completed', desc: 'Transfert interwallet complété.' },
      { name: 'wallet_transfer.rejected', desc: 'Transfert interwallet rejeté.' },
      { name: 'webhook.test', desc: 'Événement de diagnostic signé.' },
    ],
  },
];

function isSafeHttpsUrl(url?: string | null): url is string {
  return typeof url === 'string' && /^https:\/\//i.test(url.trim());
}

function getSessionStatusBadge(raw?: string | null) {
  const key = String(raw || 'pending').toLowerCase();
  return SESSION_STATUS_META[key] || { label: raw || 'Inconnu', cls: SESSION_STATUS_META.pending.cls };
}

export const AdminSasPayPanel: React.FC = () => {
  const { showToast, hasAdminPermission } = useApp();
  const canManage = hasAdminPermission('finance.manage');

  const [overview, setOverview] = useState<SasPayOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<'sessions' | 'webhooks' | 'rates'>('sessions');
  const [sessionSource, setSessionSource] = useState<'local' | 'remote'>('local');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'PENDING' | 'PAID' | 'CANCELLED' | 'EXPIRED'>('ALL');
  const [remoteSessions, setRemoteSessions] = useState<RemoteCheckoutSession[]>([]);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);

  const [webhookEventFilter, setWebhookEventFilter] = useState<string>('ALL');
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [webhookTestChecks, setWebhookTestChecks] = useState<WebhookTestChecks | null>(null);

  const [ratesLoading, setRatesLoading] = useState(false);
  const [ratesError, setRatesError] = useState<string | null>(null);
  const [ratesData, setRatesData] = useState<Array<Record<string, any>> | null>(null);

  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Create Checkout Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formAmount, setFormAmount] = useState('5000');
  const [formDescription, setFormDescription] = useState('');
  const [formCustomerName, setFormCustomerName] = useState('');
  const [formCustomerEmail, setFormCustomerEmail] = useState('');
  const [formCustomerPhone, setFormCustomerPhone] = useState('');
  const [formOrderDocId, setFormOrderDocId] = useState('');
  const [createdSessionResult, setCreatedSessionResult] = useState<{
    sessionId: string;
    checkoutUrl: string;
    amountFCFA: number;
    duplicate?: boolean;
  } | null>(null);

  // Detail Modal
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState<{
    source: string;
    warning?: string;
    remote: RemoteCheckoutSession | null;
    local: LocalCheckoutSession | null;
  } | null>(null);

  const copyText = async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      showToast('Copié dans le presse-papiers.', 'success');
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      showToast('Impossible de copier automatiquement.', 'error');
    }
  };

  const getToken = async (): Promise<string | null> => {
    if (!auth.currentUser) return null;
    return auth.currentUser.getIdToken();
  };

  const fetchOverview = useCallback(async () => {
    const token = await getToken();
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/saspay/overview', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setError(json.error || 'Impossible de charger la configuration SasPay.');
        return;
      }
      setOverview(json as SasPayOverviewResponse);
    } catch {
      setError('Erreur réseau lors du chargement du tableau SasPay.');
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchRemoteSessions = useCallback(async (status: string) => {
    const token = await getToken();
    if (!token) return;
    setRemoteLoading(true);
    setRemoteError(null);
    try {
      const qs = status !== 'ALL' ? `?status=${encodeURIComponent(status)}` : '';
      const res = await fetch(`/api/admin/saspay/checkout-sessions${qs}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setRemoteError(json.error || 'Impossible de lire les sessions distantes sur l’API SasPay.');
        setRemoteSessions([]);
        return;
      }
      setRemoteSessions(Array.isArray(json.sessions) ? json.sessions : []);
    } catch {
      setRemoteError('Erreur réseau lors de la communication avec l’API SasPay.');
      setRemoteSessions([]);
    } finally {
      setRemoteLoading(false);
    }
  }, []);

  const fetchRates = useCallback(async () => {
    const token = await getToken();
    if (!token) return;
    setRatesLoading(true);
    setRatesError(null);
    try {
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
  }, []);

  useEffect(() => {
    void fetchOverview();
  }, [fetchOverview]);

  useEffect(() => {
    if (sessionSource === 'remote') {
      void fetchRemoteSessions(statusFilter);
    }
  }, [sessionSource, statusFilter, fetchRemoteSessions]);

  const handleCreateSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage) {
      showToast('Permission finance.manage requise.', 'error');
      return;
    }
    const token = await getToken();
    if (!token) return;

    const amount = Math.round(Number(formAmount));
    if (!formOrderDocId.trim() && (!Number.isFinite(amount) || amount < 100 || amount > 50_000_000)) {
      showToast('Montant invalide (entre 100 et 50 000 000 FCFA).', 'error');
      return;
    }
    if (!formOrderDocId.trim() && !formDescription.trim()) {
      showToast('Veuillez saisir une description de paiement.', 'error');
      return;
    }

    setCreating(true);
    setCreatedSessionResult(null);
    try {
      const res = await fetch('/api/admin/saspay/checkout-sessions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          amountFCFA: amount,
          description: formDescription.trim() || `Paiement commande ${formOrderDocId.trim()}`,
          customerName: formCustomerName.trim() || undefined,
          customerEmail: formCustomerEmail.trim() || undefined,
          customerPhone: formCustomerPhone.trim() || undefined,
          orderDocId: formOrderDocId.trim() || undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success || !json.session?.checkoutUrl) {
        showToast(json.error || 'Échec de création de la session Checkout SasPay.', 'error');
        return;
      }
      setCreatedSessionResult({
        sessionId: String(json.session.sessionId || ''),
        checkoutUrl: String(json.session.checkoutUrl),
        amountFCFA: Number(json.session.amountFCFA || amount),
        duplicate: Boolean(json.duplicate),
      });
      showToast(
        json.duplicate
          ? 'Session Checkout existante réutilisée (anti-doublon).'
          : 'Session Checkout SasPay créée avec succès !',
        'success'
      );
      await fetchOverview();
      if (sessionSource === 'remote') {
        await fetchRemoteSessions(statusFilter);
      }
    } catch {
      showToast('Erreur réseau lors de la création du checkout SasPay.', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleOpenDetail = async (sessionId: string) => {
    const token = await getToken();
    if (!token) return;
    setDetailOpen(true);
    setDetailLoading(true);
    setDetailData(null);
    try {
      const res = await fetch(`/api/admin/saspay/checkout-sessions/${encodeURIComponent(sessionId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(json.error || 'Impossible de charger les détails de cette session.', 'error');
        setDetailOpen(false);
        return;
      }
      setDetailData({
        source: String(json.source || 'saspay_api'),
        warning: json.warning,
        remote: json.remote || null,
        local: json.local || json.session || null,
      });
    } catch {
      showToast('Erreur réseau lors de la lecture de la session.', 'error');
      setDetailOpen(false);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleCheckStatus = async (sessionId: string) => {
    const token = await getToken();
    if (!token) return;
    setActionBusyId(`status:${sessionId}`);
    try {
      const res = await fetch(`/api/admin/saspay/checkout-sessions/${encodeURIComponent(sessionId)}/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(json.error || 'Impossible de vérifier le statut sur SasPay.', 'error');
        return;
      }
      showToast(`Statut SasPay (${sessionId.slice(0, 10)}…) : ${json.sessionStatus}`, 'info');
      await fetchOverview();
      if (sessionSource === 'remote') {
        await fetchRemoteSessions(statusFilter);
      }
    } catch {
      showToast('Erreur réseau lors du contrôle de statut.', 'error');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleVerifyS2S = async (sessionId: string) => {
    const token = await getToken();
    if (!token) return;
    setActionBusyId(`verify:${sessionId}`);
    try {
      const res = await fetch(`/api/admin/saspay/checkout-sessions/${encodeURIComponent(sessionId)}/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(json.error || 'Vérification S2S refusée par SasPay.', 'error');
        return;
      }
      showToast(
        `Vérification S2S terminée : ${json.sessionStatus || json.paymentStatus || 'OK'}.`,
        json.paymentStatus === 'paid' ? 'success' : 'info'
      );
      await fetchOverview();
      if (sessionSource === 'remote') {
        await fetchRemoteSessions(statusFilter);
      }
    } catch {
      showToast('Erreur réseau lors de la vérification S2S.', 'error');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleCancelSession = async (sessionId: string) => {
    const token = await getToken();
    if (!token) return;
    setActionBusyId(`cancel:${sessionId}`);
    try {
      const res = await fetch(`/api/admin/saspay/checkout-sessions/${encodeURIComponent(sessionId)}/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(json.error || 'Annulation refusée par SasPay.', 'error');
        return;
      }
      showToast('Session Checkout SasPay annulée.', 'success');
      await fetchOverview();
      if (sessionSource === 'remote') {
        await fetchRemoteSessions(statusFilter);
      }
    } catch {
      showToast('Erreur réseau lors de l’annulation.', 'error');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleRunWebhookTest = async () => {
    if (!canManage) {
      showToast('Permission finance.manage requise.', 'error');
      return;
    }
    const token = await getToken();
    if (!token) return;
    setTestingWebhook(true);
    setWebhookTestChecks(null);
    try {
      const res = await fetch('/api/admin/saspay/webhooks/test', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(json.error || 'Échec du test webhook SasPay.', 'error');
        return;
      }
      setWebhookTestChecks(json.checks || null);
      showToast('Test webhook.test signé HMAC-SHA256 validé et journalisé.', 'success');
      await fetchOverview();
    } catch {
      showToast('Erreur réseau lors du test webhook.', 'error');
    } finally {
      setTestingWebhook(false);
    }
  };

  const filteredLocalSessions = useMemo(() => {
    const list = overview?.sessions || [];
    if (statusFilter === 'ALL') return list;
    return list.filter((s) => {
      const st = String(s.status || '').toUpperCase();
      if (statusFilter === 'PAID') return st === 'PAID' || st === 'APPROVED';
      return st === statusFilter;
    });
  }, [overview?.sessions, statusFilter]);

  const filteredWebhooks = useMemo(() => {
    const list = overview?.recentWebhooks || [];
    if (webhookEventFilter === 'ALL') return list;
    return list.filter((w) => String(w.eventType || '').toLowerCase() === webhookEventFilter.toLowerCase());
  }, [overview?.recentWebhooks, webhookEventFilter]);

  const cfg = overview?.config;

  return (
    <div className="space-y-5">
      {/* Header & Readiness Banner */}
      <section className="p-5 sm:p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <CreditCard className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
              <h2 className="text-base font-extrabold text-slate-900 dark:text-white">
                SasPay — API Checkout &amp; Webhooks
              </h2>
              <span
                className={`px-2 py-0.5 rounded-lg text-[10px] font-black uppercase tracking-wider border ${
                  cfg?.environment === 'live'
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                    : 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
                }`}
              >
                {cfg?.environment === 'live' ? 'PRODUCTION' : 'SANDBOX'}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Gestion centralisée des sessions de paiement hébergées (<span className="font-mono">/api/v1/checkout-sessions/</span>), vérification S2S et suivi cryptographique des webhooks (Bénin · XOF).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canManage && (
              <button
                type="button"
                onClick={() => {
                  setCreatedSessionResult(null);
                  setCreateOpen(true);
                }}
                className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer shadow-xs"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Créer un Checkout</span>
              </button>
            )}
            {canManage && (
              <button
                type="button"
                disabled={testingWebhook}
                onClick={() => void handleRunWebhookTest()}
                className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
              >
                {testingWebhook ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5" />}
                <span>Tester Webhook</span>
              </button>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={() => void fetchOverview()}
              className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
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

        {overview?.storageStatus && overview.storageStatus !== 'ok' && (
          <div className="p-3 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              {overview.storageWarning ||
                'Historique local temporairement indisponible faute de droits Firestore serveur. La configuration, l’API Live SasPay et les tarifs marchands restent utilisables.'}
            </span>
          </div>
        )}

        {/* Server readiness summary — never displays secret values */}
        <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <div className="space-y-1">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Clé API serveur (PAYIN)
            </div>
            <div className={`font-bold flex items-center gap-1.5 ${cfg?.hasApiKey ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}`}>
              {cfg?.hasApiKey ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
              <span>{cfg?.hasApiKey ? 'Configurée (côté serveur uniquement)' : 'Non configurée'}</span>
            </div>
          </div>
          <div className="space-y-1">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Secret Webhook HMAC-SHA256
            </div>
            <div className={`font-bold flex items-center gap-1.5 ${cfg?.hasWebhookSecret ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}`}>
              {cfg?.hasWebhookSecret ? <ShieldCheck className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
              <span>{cfg?.hasWebhookSecret ? 'Actif (fenêtre anti-rejeu 300s)' : 'À renseigner dans .env'}</span>
            </div>
          </div>
          <div className="space-y-1">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Réseaux &amp; Périmètre
            </div>
            <div className="font-semibold text-slate-800 dark:text-slate-200">
              <span className="font-mono font-bold">{(cfg?.enabledNetworks || ['mtn_bj']).join(', ')}</span> · XOF · <span className="text-slate-500 dark:text-slate-400">PAYOUT isolé</span>
            </div>
          </div>
          {!cfg?.ready && cfg?.missingEnvVars?.length ? (
            <div className="md:col-span-3 pt-2 border-t border-slate-200 dark:border-slate-700 text-[11px] font-mono text-amber-800 dark:text-amber-300">
              Variables serveur à définir : {cfg.missingEnvVars.join(', ')}
            </div>
          ) : null}
        </div>

        {/* KPIs */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
            <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Sessions Checkout</div>
            <div className="text-lg font-black text-slate-900 dark:text-white mt-1 font-mono">
              {overview?.kpis.totalSessions ?? 0}
            </div>
          </div>
          <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
            <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Volume confirmé (S2S)</div>
            <div className="text-lg font-black text-emerald-700 dark:text-emerald-400 mt-1 font-mono">
              {(overview?.kpis.confirmedVolumeFCFA ?? 0).toLocaleString('fr-FR')} F
            </div>
          </div>
          <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
            <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">En attente</div>
            <div className="text-lg font-black text-amber-700 dark:text-amber-400 mt-1 font-mono">
              {overview?.kpis.pendingSessions ?? 0}
            </div>
          </div>
          <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
            <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Webhooks reçus</div>
            <div className="text-lg font-black text-indigo-700 dark:text-indigo-400 mt-1 font-mono">
              {overview?.kpis.webhooksReceived ?? 0}
            </div>
          </div>
        </div>
      </section>

      {/* Main Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setActiveTab('sessions')}
          className={`px-4 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
            activeTab === 'sessions'
              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
              : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
          }`}
        >
          <CreditCard className="w-3.5 h-3.5" />
          <span>Sessions Checkout ({overview?.sessions.length ?? 0})</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('webhooks')}
          className={`px-4 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
            activeTab === 'webhooks'
              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
              : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
          }`}
        >
          <Webhook className="w-3.5 h-3.5" />
          <span>Webhooks &amp; Signatures ({overview?.recentWebhooks.length ?? 0})</span>
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveTab('rates');
            if (!ratesData && !ratesLoading) {
              void fetchRates();
            }
          }}
          className={`px-4 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
            activeTab === 'rates'
              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
              : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
          }`}
        >
          <ShieldCheck className="w-3.5 h-3.5" />
          <span>Tarifs Marchands</span>
        </button>
      </div>

      {/* TAB: SESSIONS CHECKOUT */}
      {activeTab === 'sessions' && (
        <section className="p-5 sm:p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setSessionSource('local')}
                className={`px-3 py-1.5 rounded-xl text-[11px] font-bold cursor-pointer ${
                  sessionSource === 'local'
                    ? 'bg-emerald-600 text-white'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                Base LivraLink ({filteredLocalSessions.length})
              </button>
              <button
                type="button"
                onClick={() => setSessionSource('remote')}
                className={`px-3 py-1.5 rounded-xl text-[11px] font-bold cursor-pointer ${
                  sessionSource === 'remote'
                    ? 'bg-emerald-600 text-white'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                API Live SasPay {remoteLoading ? '...' : `(${remoteSessions.length})`}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(['ALL', 'PENDING', 'PAID', 'CANCELLED', 'EXPIRED'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStatusFilter(st)}
                  className={`px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase cursor-pointer border ${
                    statusFilter === st
                      ? 'bg-slate-900 text-white border-slate-900 dark:bg-white dark:text-slate-900 dark:border-white'
                      : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                  }`}
                >
                  {st === 'ALL' ? 'Tous' : st}
                </button>
              ))}
            </div>
          </div>

          {sessionSource === 'remote' && remoteError && (
            <div className="p-3 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{remoteError}</span>
            </div>
          )}

          {sessionSource === 'local' ? (
            filteredLocalSessions.length === 0 ? (
              <div className="py-8 text-center space-y-2">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {overview?.storageStatus && overview.storageStatus !== 'ok'
                    ? 'L’historique local Firestore est temporairement inaccessible côté serveur.'
                    : 'Aucune session Checkout trouvée pour ce filtre. Utilisez « Créer un Checkout » pour générer un lien sécurisé.'}
                </p>
                {overview?.storageStatus && overview.storageStatus !== 'ok' && (
                  <button
                    type="button"
                    onClick={() => setSessionSource('remote')}
                    className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold cursor-pointer"
                  >
                    Consulter l’API Live SasPay
                  </button>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead>
                    <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                      <th className="py-2 pr-3 font-semibold">Session / Commande</th>
                      <th className="py-2 pr-3 font-semibold">Client / Libellé</th>
                      <th className="py-2 pr-3 font-semibold">Montant</th>
                      <th className="py-2 pr-3 font-semibold">Statut</th>
                      <th className="py-2 pr-3 font-semibold">Date</th>
                      <th className="py-2 font-semibold text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {filteredLocalSessions.map((s) => {
                      const badge = getSessionStatusBadge(s.status);
                      const isPending = ['pending', 'creating'].includes(String(s.status || '').toLowerCase());
                      return (
                        <tr key={s.id}>
                          <td className="py-2.5 pr-3 font-mono text-[11px]">
                            <div className="font-bold text-slate-900 dark:text-white truncate max-w-[180px]">{s.sessionId}</div>
                            {s.orderDocId ? (
                              <div className="text-blue-600 dark:text-blue-400">Cmd : {s.orderDocId}</div>
                            ) : (
                              <div className="text-slate-400">Checkout Admin</div>
                            )}
                          </td>
                          <td className="py-2.5 pr-3">
                            <div className="font-semibold text-slate-800 dark:text-slate-200 truncate max-w-[200px]">
                              {s.description || 'Paiement LivraLink'}
                            </div>
                            <div className="text-[11px] text-slate-500 truncate max-w-[200px]">
                              {s.customerName || s.customerEmail || s.customerPhone || '—'}
                            </div>
                          </td>
                          <td className="py-2.5 pr-3 font-mono font-bold whitespace-nowrap">
                            {Number(s.amountFCFA || 0).toLocaleString('fr-FR')} F
                          </td>
                          <td className="py-2.5 pr-3">
                            <span className={`px-2 py-0.5 rounded-lg border text-[11px] font-bold whitespace-nowrap ${badge.cls}`}>
                              {badge.label}
                            </span>
                          </td>
                          <td className="py-2.5 pr-3 text-[11px] text-slate-500 whitespace-nowrap">
                            {s.createdAt ? new Date(s.createdAt).toLocaleString('fr-FR') : '—'}
                          </td>
                          <td className="py-2.5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              {isSafeHttpsUrl(s.checkoutUrl) && (
                                <>
                                  <button
                                    type="button"
                                    title="Copier le lien checkout_url"
                                    onClick={() => void copyText(s.checkoutUrl!, `url:${s.sessionId}`)}
                                    className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 cursor-pointer"
                                  >
                                    {copiedKey === `url:${s.sessionId}` ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                                  </button>
                                  <a
                                    href={s.checkoutUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title="Ouvrir la page de paiement SasPay"
                                    className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-emerald-600 dark:text-emerald-400"
                                  >
                                    <ExternalLink className="w-3.5 h-3.5" />
                                  </a>
                                </>
                              )}
                              <button
                                type="button"
                                title="Détail complet (API SasPay)"
                                onClick={() => void handleOpenDetail(s.sessionId)}
                                className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 cursor-pointer"
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                title="Contrôler le statut"
                                disabled={actionBusyId === `status:${s.sessionId}`}
                                onClick={() => void handleCheckStatus(s.sessionId)}
                                className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-blue-600 dark:text-blue-400 cursor-pointer disabled:opacity-50"
                              >
                                {actionBusyId === `status:${s.sessionId}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                              </button>
                              {canManage && (
                                <button
                                  type="button"
                                  title="Vérifier paiement S2S"
                                  disabled={actionBusyId === `verify:${s.sessionId}`}
                                  onClick={() => void handleVerifyS2S(s.sessionId)}
                                  className="p-1.5 rounded-lg border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 cursor-pointer disabled:opacity-50"
                                >
                                  {actionBusyId === `verify:${s.sessionId}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
                                </button>
                              )}
                              {canManage && isPending && (
                                <button
                                  type="button"
                                  title="Annuler la session"
                                  disabled={actionBusyId === `cancel:${s.sessionId}`}
                                  onClick={() => void handleCancelSession(s.sessionId)}
                                  className="p-1.5 rounded-lg border border-red-200 dark:border-red-800 hover:bg-red-50 dark:hover:bg-red-950/40 text-red-600 dark:text-red-400 cursor-pointer disabled:opacity-50"
                                >
                                  {actionBusyId === `cancel:${s.sessionId}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Ban className="w-3.5 h-3.5" />}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : remoteLoading ? (
            <div className="py-10 flex items-center justify-center gap-2 text-xs text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Chargement depuis l’API SasPay…</span>
            </div>
          ) : remoteSessions.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-8 text-center">
              Aucune session distante retournée par l’API SasPay.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead>
                  <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <th className="py-2 pr-3 font-semibold">ID / Slug</th>
                    <th className="py-2 pr-3 font-semibold">Description</th>
                    <th className="py-2 pr-3 font-semibold">Montant</th>
                    <th className="py-2 pr-3 font-semibold">Statut</th>
                    <th className="py-2 pr-3 font-semibold">Expiration</th>
                    <th className="py-2 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {remoteSessions.map((rs) => {
                    const badge = getSessionStatusBadge(rs.status);
                    const isPending = rs.status.toUpperCase() === 'PENDING';
                    return (
                      <tr key={rs.id}>
                        <td className="py-2.5 pr-3 font-mono text-[11px]">
                          <div className="font-bold text-slate-900 dark:text-white truncate max-w-[180px]">{rs.id}</div>
                          {rs.slug && <div className="text-slate-400 truncate max-w-[180px]">{rs.slug}</div>}
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="font-semibold text-slate-800 dark:text-slate-200 truncate max-w-[200px]">
                            {rs.description || '—'}
                          </div>
                          <div className="text-[11px] text-slate-500">{rs.customerEmail || rs.customerPhone || '—'}</div>
                        </td>
                        <td className="py-2.5 pr-3 font-mono font-bold whitespace-nowrap">
                          {rs.amountFCFA.toLocaleString('fr-FR')} {rs.currency}
                        </td>
                        <td className="py-2.5 pr-3">
                          <span className={`px-2 py-0.5 rounded-lg border text-[11px] font-bold ${badge.cls}`}>
                            {badge.label}
                          </span>
                        </td>
                        <td className="py-2.5 pr-3 text-[11px] text-slate-500 whitespace-nowrap">
                          {rs.expiresAt ? new Date(rs.expiresAt).toLocaleString('fr-FR') : '—'}
                        </td>
                        <td className="py-2.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            {isSafeHttpsUrl(rs.checkoutUrl) && (
                              <a
                                href={rs.checkoutUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-emerald-600 dark:text-emerald-400"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </a>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleOpenDetail(rs.id)}
                              className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                            {canManage && isPending && (
                              <button
                                type="button"
                                disabled={actionBusyId === `cancel:${rs.id}`}
                                onClick={() => void handleCancelSession(rs.id)}
                                className="p-1.5 rounded-lg border border-red-200 dark:border-red-800 hover:bg-red-50 dark:hover:bg-red-950/40 text-red-600 dark:text-red-400 cursor-pointer disabled:opacity-50"
                              >
                                <Ban className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* TAB: WEBHOOKS & SIGNATURES */}
      {activeTab === 'webhooks' && (
        <div className="space-y-4">
          <section className="p-5 sm:p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
                  <Webhook className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  <span>Configuration des Webhooks SasPay</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Renseignez l’URL ci-dessous dans votre tableau de bord SasPay (<span className="font-mono">app.saspay.me</span>). La création/modification d’endpoints webhook s’effectue exclusivement sur SasPay.
                </p>
              </div>
              {canManage && (
                <button
                  type="button"
                  disabled={testingWebhook}
                  onClick={() => void handleRunWebhookTest()}
                  className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {testingWebhook ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5" />}
                  <span>Exécuter webhook.test</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              {[
                { label: 'URL Webhook principale (recommandée)', value: overview?.webhooks.primaryUrl || '', key: 'primary' },
                { label: 'URL compatible (alias existant)', value: overview?.webhooks.legacyAliasUrl || '', key: 'alias' },
              ].map((item) => (
                <div key={item.key} className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-1.5">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    {item.label}
                  </div>
                  <div className="flex items-center gap-2">
                    <code className="text-[11px] font-mono font-bold text-slate-900 dark:text-white truncate flex-1">
                      {item.value || '—'}
                    </code>
                    {item.value && (
                      <button
                        type="button"
                        onClick={() => void copyText(item.value, item.key)}
                        className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1 cursor-pointer hover:bg-slate-100"
                      >
                        {copiedKey === item.key ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                        <span>Copier</span>
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-600 dark:text-slate-300 flex flex-wrap gap-x-6 gap-y-2">
              <span>
                <strong>En-têtes vérifiés :</strong>{' '}
                <span className="font-mono">{(overview?.webhooks.requiredHeaders || ['X-Webhook-Signature', 'X-Webhook-Timestamp', 'X-Webhook-Event']).join(', ')}</span>
              </span>
              <span>
                <strong>Signature :</strong> <span className="font-mono">HMAC-SHA256(timestamp + "." + rawBody)</span>
              </span>
              <span>
                <strong>Fenêtre anti-rejeu :</strong> <span className="font-mono">{overview?.webhooks.replayToleranceSeconds ?? 300}s (5 min)</span>
              </span>
            </div>

            {webhookTestChecks && (
              <div className="p-4 rounded-2xl bg-indigo-50 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
                {[
                  { ok: webhookTestChecks.validSignatureAccepted, label: 'Signature valide acceptée' },
                  { ok: webhookTestChecks.tamperedSignatureRejected, label: 'Signature altérée rejetée' },
                  { ok: webhookTestChecks.expiredTimestampRejected, label: 'Horodatage > 300s rejeté' },
                  { ok: webhookTestChecks.loggedInFirestore, label: 'Journalisé dans Firestore' },
                ].map((check) => (
                  <div key={check.label} className="flex items-center gap-2 font-semibold text-slate-800 dark:text-slate-200">
                    {check.ok ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                    )}
                    <span>{check.label}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Catalog of 13 Official Events */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
              {WEBHOOK_EVENT_GROUPS.map((group) => (
                <div key={group.title} className="p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-2">
                  <div className="text-[11px] font-extrabold text-slate-900 dark:text-white">{group.title}</div>
                  <div className="space-y-1.5">
                    {group.events.map((evt) => (
                      <div key={evt.name} className="text-[11px]">
                        <div className="font-mono font-bold text-indigo-700 dark:text-indigo-400">{evt.name}</div>
                        <div className="text-slate-500 dark:text-slate-400">{evt.desc}</div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Webhook Journal */}
          <section className="p-5 sm:p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                Journal des Webhooks reçus ({filteredWebhooks.length})
              </h3>
              <select
                value={webhookEventFilter}
                onChange={(e) => setWebhookEventFilter(e.target.value)}
                className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-800 dark:text-slate-200 outline-none"
              >
                <option value="ALL">Tous les événements</option>
                {(overview?.webhooks.documentedEvents || []).map((evt) => (
                  <option key={evt} value={evt}>{evt}</option>
                ))}
              </select>
            </div>

            {filteredWebhooks.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center">
                Aucun webhook enregistré pour ce filtre. Cliquez sur « Exécuter webhook.test » pour valider la réception signée.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead>
                    <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                      <th className="py-2 pr-3 font-semibold">Événement</th>
                      <th className="py-2 pr-3 font-semibold">Fournisseur / Type</th>
                      <th className="py-2 pr-3 font-semibold">Référence</th>
                      <th className="py-2 pr-3 font-semibold">Statut</th>
                      <th className="py-2 font-semibold">Horodatage</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {filteredWebhooks.map((w) => {
                      const stMeta = WEBHOOK_STATUS_META[String(w.status || 'processed')] || WEBHOOK_STATUS_META.processed;
                      return (
                        <tr key={w.id}>
                          <td className="py-2.5 pr-3 font-mono text-[11px] font-bold text-slate-900 dark:text-white">
                            {w.eventType || '—'}
                          </td>
                          <td className="py-2.5 pr-3 text-[11px]">
                            <span className="font-semibold uppercase text-slate-700 dark:text-slate-300">{w.provider || 'saspay'}</span>
                            <span className="text-slate-400"> · {w.type || 'payment'}</span>
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-600 dark:text-slate-300 truncate max-w-[180px]">
                            {w.providerReference || w.sessionId || w.orderDocId || w.topupId || w.eventId || '—'}
                          </td>
                          <td className="py-2.5 pr-3">
                            <span className={`px-2 py-0.5 rounded-lg border text-[11px] font-bold whitespace-nowrap ${stMeta.cls}`}>
                              {stMeta.label}
                            </span>
                          </td>
                          <td className="py-2.5 text-[11px] text-slate-500 whitespace-nowrap">
                            {w.processedAt || w.createdAt
                              ? new Date(Number(w.processedAt || w.createdAt)).toLocaleString('fr-FR')
                              : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB: MERCHANT RATES */}
      {activeTab === 'rates' && (
        <section className="p-5 sm:p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                Tarifs réels du compte marchand SasPay
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Lecture en direct via <span className="font-mono">GET /api/v1/pricing/my-rates/</span>.
              </p>
            </div>
            <button
              type="button"
              disabled={ratesLoading}
              onClick={() => void fetchRates()}
              className="px-3 py-1.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${ratesLoading ? 'animate-spin' : ''}`} />
              <span>Actualiser les tarifs</span>
            </button>
          </div>

          {ratesError && (
            <div className="p-3 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{ratesError}</span>
            </div>
          )}

          {ratesLoading ? (
            <div className="py-8 flex items-center justify-center gap-2 text-xs text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Chargement des tarifs SasPay…</span>
            </div>
          ) : !ratesData || ratesData.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center">
              Aucun tarif marchand retourné pour le moment.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead>
                  <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <th className="py-2 pr-3 font-semibold">Réseau / Pays</th>
                    <th className="py-2 pr-3 font-semibold">Mode de frais</th>
                    <th className="py-2 pr-3 font-semibold">Payin (%)</th>
                    <th className="py-2 font-semibold">Frais fixes / Payout</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {ratesData.map((r, idx) => (
                    <tr key={String(r.network || idx)}>
                      <td className="py-2.5 pr-3 font-mono font-bold text-slate-900 dark:text-white">
                        {String(r.network || r.country || 'BJ')}
                      </td>
                      <td className="py-2.5 pr-3 font-mono">{String(r.fee_charge_mode || '—')}</td>
                      <td className="py-2.5 pr-3 font-mono font-bold text-emerald-700 dark:text-emerald-400">
                        {r.payin_fee_percent !== undefined ? `${r.payin_fee_percent}%` : '—'}
                      </td>
                      <td className="py-2.5 font-mono text-slate-600 dark:text-slate-300">
                        {r.payin_fixed_fee !== undefined ? `${r.payin_fixed_fee} F` : '—'} · Payout : {r.payout_fee_percent !== undefined ? `${r.payout_fee_percent}%` : 'isolé'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* MODAL: CREATE CHECKOUT SESSION */}
      {createOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-3xl max-w-lg w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-extrabold text-sm text-slate-900 dark:text-white">
                Créer une session Checkout SasPay
              </h3>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateSession} className="space-y-3">
              <label className="block space-y-1">
                <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                  ID de commande LivraLink (optionnel)
                </span>
                <input
                  type="text"
                  value={formOrderDocId}
                  onChange={(e) => setFormOrderDocId(e.target.value)}
                  placeholder="Ex: LL-89421 (laisse vide pour un paiement libre)"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                    Montant (FCFA / XOF) *
                  </span>
                  <input
                    type="number"
                    min={100}
                    max={50000000}
                    step={1}
                    required={!formOrderDocId.trim()}
                    disabled={Boolean(formOrderDocId.trim())}
                    value={formAmount}
                    onChange={(e) => setFormAmount(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-950 text-xs font-bold font-mono text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-emerald-500 disabled:opacity-50"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                    Téléphone client (optionnel)
                  </span>
                  <input
                    type="tel"
                    value={formCustomerPhone}
                    onChange={(e) => setFormCustomerPhone(e.target.value)}
                    placeholder="+229 01XXXXXXXX"
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                  Description / Facture *
                </span>
                <input
                  type="text"
                  maxLength={180}
                  required={!formOrderDocId.trim()}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="Ex: Facture livraison express #1042"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                    Nom client (optionnel)
                  </span>
                  <input
                    type="text"
                    maxLength={120}
                    value={formCustomerName}
                    onChange={(e) => setFormCustomerName(e.target.value)}
                    placeholder="Jean Dupont"
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                    E-mail client (optionnel)
                  </span>
                  <input
                    type="email"
                    value={formCustomerEmail}
                    onChange={(e) => setFormCustomerEmail(e.target.value)}
                    placeholder="client@exemple.com"
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </label>
              </div>

              {createdSessionResult && isSafeHttpsUrl(createdSessionResult.checkoutUrl) && (
                <div className="p-3.5 rounded-2xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 space-y-2 text-xs">
                  <div className="font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>
                      Lien de paiement généré ({createdSessionResult.amountFCFA.toLocaleString('fr-FR')} F)
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-slate-700 dark:text-slate-200 break-all">
                    {createdSessionResult.checkoutUrl}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void copyText(createdSessionResult.checkoutUrl, 'created')}
                      className="px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-300 font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Copy className="w-3 h-3" />
                      <span>Copier le lien</span>
                    </button>
                    <a
                      href={createdSessionResult.checkoutUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white font-bold text-[11px] inline-flex items-center gap-1 hover:bg-emerald-700"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>Ouvrir le checkout</span>
                    </a>
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  Fermer
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {creating && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Générer la session</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: SESSION DETAIL */}
      {detailOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-3xl max-w-lg w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-extrabold text-sm text-slate-900 dark:text-white">
                Détail de la session Checkout
              </h3>
              <button
                type="button"
                onClick={() => setDetailOpen(false)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {detailLoading ? (
              <div className="py-8 flex items-center justify-center gap-2 text-xs text-slate-500">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Récupération auprès de SasPay…</span>
              </div>
            ) : detailData ? (
              <div className="space-y-3 text-xs">
                {detailData.warning && (
                  <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-800 dark:text-amber-200">
                    {detailData.warning}
                  </div>
                )}
                {(() => {
                  const id = detailData.remote?.id || detailData.local?.sessionId || '—';
                  const status = detailData.remote?.status || detailData.local?.status || 'pending';
                  const badge = getSessionStatusBadge(status);
                  const amount = detailData.remote?.amountFCFA ?? detailData.local?.amountFCFA ?? 0;
                  const checkoutUrl = detailData.remote?.checkoutUrl || detailData.local?.checkoutUrl;
                  return (
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-bold text-slate-900 dark:text-white break-all">{id}</span>
                        <span className={`px-2 py-0.5 rounded-lg border text-[11px] font-bold ${badge.cls}`}>
                          {badge.label}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-2 p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
                        <div>
                          <div className="text-[10px] text-slate-500">Montant</div>
                          <div className="font-mono font-bold text-slate-900 dark:text-white">
                            {Number(amount).toLocaleString('fr-FR')} {detailData.remote?.currency || 'XOF'}
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-slate-500">Transaction liée</div>
                          <div className="font-mono text-slate-700 dark:text-slate-200 truncate">
                            {detailData.remote?.transaction || detailData.local?.providerTransactionId || '—'}
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-slate-500">Client</div>
                          <div className="text-slate-700 dark:text-slate-200 truncate">
                            {detailData.remote?.customerName || detailData.local?.customerName || detailData.remote?.customerEmail || detailData.local?.customerEmail || '—'}
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-slate-500">Expiration</div>
                          <div className="text-slate-700 dark:text-slate-200">
                            {detailData.remote?.expiresAt || detailData.local?.expiresAt
                              ? new Date(String(detailData.remote?.expiresAt || detailData.local?.expiresAt)).toLocaleString('fr-FR')
                              : '—'}
                          </div>
                        </div>
                      </div>
                      {isSafeHttpsUrl(checkoutUrl) && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => void copyText(checkoutUrl, 'detail_url')}
                            className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-bold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Copy className="w-3.5 h-3.5" />
                            <span>Copier URL</span>
                          </button>
                          <a
                            href={checkoutUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-bold inline-flex items-center gap-1 hover:bg-emerald-700"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                            <span>Ouvrir le checkout</span>
                          </a>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
};
