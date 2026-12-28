import React, { useEffect, useState } from 'react';
import { auth } from '../../firebase/config';
import { useApp } from '../../context/AppContext';
import type { DeliveryOrder } from '../../types';
import {
  getCustomerPaymentModeLabel,
  resolveOrderPaymentBreakdown,
} from '../../utils/paymentModes';
import {
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';

interface OrderSasPayCardProps {
  order: DeliveryOrder;
}

function isSafeHttpsUrl(url?: string | null): url is string {
  return typeof url === 'string' && /^https:\/\//i.test(url.trim());
}

export const OrderSasPayCard: React.FC<OrderSasPayCardProps> = ({ order }) => {
  const { showToast } = useApp();
  const breakdown = resolveOrderPaymentBreakdown(order);
  const modeMeta = getCustomerPaymentModeLabel(order.customerPaymentMode);
  const orderDocId = String(order.firestoreDocId || order.id || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setSessionId(null);
    setCheckoutUrl(null);
    if (!breakdown.requiresOnlinePayment || order.paymentStatus === 'paid' || !orderDocId || !auth.currentUser) {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const token = await auth.currentUser!.getIdToken();
        const res = await fetch(`/api/payments/saspay/order/${encodeURIComponent(orderDocId)}/latest`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const json = await res.json().catch(() => ({}));
        if (!cancelled && res.ok && json?.session) {
          if (json.session.sessionId) setSessionId(String(json.session.sessionId));
          if (isSafeHttpsUrl(json.session.checkoutUrl)) setCheckoutUrl(json.session.checkoutUrl);
        }
      } catch {
        // Non-blocking lookup
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [orderDocId, order.paymentStatus, breakdown.requiresOnlinePayment]);

  const handleGenerateCheckout = async () => {
    if (!auth.currentUser || !orderDocId) return;
    setCreating(true);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/payments/saspay/checkout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          orderDocId,
          customerName: order.clientName,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success || !isSafeHttpsUrl(json.checkoutUrl)) {
        showToast(json.error || 'Impossible de générer le lien de paiement SasPay.', 'error');
        return;
      }
      setSessionId(String(json.sessionId || ''));
      setCheckoutUrl(json.checkoutUrl);
      showToast(
        json.duplicate
          ? 'Lien SasPay existant récupéré.'
          : 'Lien sécurisé SasPay prêt à être partagé au client !',
        'success'
      );
    } catch {
      showToast('Erreur réseau lors de la création du lien SasPay.', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleVerifyPayment = async () => {
    if (!auth.currentUser || !sessionId) return;
    setVerifying(true);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch(`/api/payments/saspay/${encodeURIComponent(sessionId)}/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(json.error || 'Vérification SasPay impossible pour le moment.', 'error');
        return;
      }
      if (json.paymentStatus === 'paid') {
        showToast('Paiement confirmé par SasPay !', 'success');
      } else if (json.paymentStatus === 'pending') {
        showToast('Paiement toujours en attente de règlement par le client.', 'info');
      } else {
        showToast('Paiement non abouti ou annulé sur SasPay.', 'error');
      }
    } catch {
      showToast('Erreur réseau lors de la vérification du paiement.', 'error');
    } finally {
      setVerifying(false);
    }
  };

  const handleCopy = async () => {
    if (!checkoutUrl) return;
    try {
      await navigator.clipboard.writeText(checkoutUrl);
      setCopied(true);
      showToast('Lien SasPay copié dans le presse-papiers.', 'success');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      showToast('Impossible de copier automatiquement.', 'error');
    }
  };

  const isPaid = order.paymentStatus === 'paid';

  return (
    <div
      className={`mt-2.5 p-3 rounded-2xl border text-xs space-y-2 ${
        !breakdown.requiresOnlinePayment
          ? 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-700'
          : isPaid
            ? 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/70'
            : 'bg-blue-50/70 dark:bg-blue-950/30 border-blue-200 dark:border-blue-800/70'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-extrabold text-slate-900 dark:text-white">
          {isPaid ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <CreditCard className="w-4 h-4 text-blue-600 dark:text-blue-400" />
          )}
          <span>{modeMeta.optionLabel}</span>
        </div>
        {breakdown.requiresOnlinePayment && (
          <span
            className={`px-2 py-0.5 rounded-lg text-[10px] font-black uppercase tracking-wider border ${
              isPaid
                ? 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-900/50 dark:text-emerald-300 dark:border-emerald-700'
                : 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/50 dark:text-amber-300 dark:border-amber-700'
            }`}
          >
            {isPaid ? 'Payé via SasPay' : 'En attente de paiement'}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-600 dark:text-slate-300">
        {breakdown.requiresOnlinePayment ? (
          <>
            <span>
              Montant en ligne SasPay :{' '}
              <strong className="font-mono text-slate-900 dark:text-white">
                {breakdown.onlinePayableFCFA.toLocaleString('fr-FR')} FCFA
              </strong>
            </span>
            <span>
              À encaisser par le livreur : <strong className="font-mono">0 FCFA</strong>
            </span>
            {breakdown.normalizedMode === 'full_online' && breakdown.itemValueCOD > 0 && (
              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-semibold">
                <ShieldCheck className="w-3.5 h-3.5" />
                {order.vendorCreditApplied
                  ? `${Number(order.vendorCreditAmountFCFA || breakdown.itemValueCOD).toLocaleString('fr-FR')} F crédités au portefeuille vendeur`
                  : `${breakdown.itemValueCOD.toLocaleString('fr-FR')} F reversés au vendeur après POD`}
              </span>
            )}
            {breakdown.normalizedMode === 'delivery_fee_online' && (
              <span>Produit réglé hors LivraLink ({breakdown.itemValueCOD.toLocaleString('fr-FR')} F)</span>
            )}
          </>
        ) : (
          <>
            <span>
              À encaisser main à main par le livreur :{' '}
              <strong className="font-mono text-slate-900 dark:text-white">
                {breakdown.cashToCollectByCourierFCFA.toLocaleString('fr-FR')} FCFA
              </strong>{' '}
              (Produit {breakdown.itemValueCOD.toLocaleString('fr-FR')} F + Livraison {breakdown.deliveryFeeFCFA.toLocaleString('fr-FR')} F)
            </span>
          </>
        )}
      </div>

      {breakdown.requiresOnlinePayment && !isPaid && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {!checkoutUrl ? (
            <button
              type="button"
              disabled={creating}
              onClick={() => void handleGenerateCheckout()}
              className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-[11px] font-bold inline-flex items-center gap-1.5 cursor-pointer"
            >
              {creating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CreditCard className="w-3.5 h-3.5" />}
              <span>Générer le lien SasPay (MoMo / Celtiis / Carte)</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="px-3 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-blue-200 dark:border-blue-700 text-blue-700 dark:text-blue-300 text-[11px] font-bold inline-flex items-center gap-1.5 cursor-pointer"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                <span>Copier le lien client</span>
              </button>
              <a
                href={checkoutUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold inline-flex items-center gap-1.5"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Ouvrir page SasPay</span>
              </a>
              {sessionId && (
                <button
                  type="button"
                  disabled={verifying}
                  onClick={() => void handleVerifyPayment()}
                  className="px-3 py-1.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-[11px] font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {verifying ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                  <span>Vérifier le paiement</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
