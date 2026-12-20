import crypto from 'crypto';
import {
  createSasPayCheckoutSessionOnServer,
  evaluatePayoutProviderConfig,
  evaluateSasPayConfig,
  isSimulatedProviderReference,
  MobileMoneyHttpGetter,
  MobileMoneyHttpPoster,
  verifyOfficialMobileMoneyWebhook,
  verifySasPayPaymentS2S,
  verifyTransactionWithMobileMoneyApi,
} from './mobileMoneyProvider';
import {
  COLLECTIONS,
  getPayoutIdempotencyDocId,
  P0FirestoreLike,
} from './p0Security';
import { extractProviderTransactionPayload } from './mobileMoneyAdapters';
import { verifyAndCreditCommissionTopup } from './commissionWalletService';

export interface MobileMoneyWebhookHandleResult {
  ok: boolean;
  status: number;
  code?: string;
  duplicate?: boolean;
  alreadyTerminal?: boolean;
  type?: 'order_payment' | 'payout' | 'commission_topup';
  orderDocId?: string;
  topupId?: string;
  topupStatus?: string;
  paymentId?: string;
  paymentStatus?: 'paid' | 'failed';
  payoutStatus?: 'committed' | 'failed';
  provider?: string;
  providerReference?: string;
  error?: string;
}

export interface ServerPaymentConfirmResult {
  ok: boolean;
  status: number;
  code?: string;
  duplicate?: boolean;
  orderDocId?: string;
  paymentId?: string;
  paymentStatus?: 'paid' | 'failed' | 'pending';
  providerReference?: string;
  error?: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function getPaymentDocId(provider: string, providerReference: string): string {
  return `pay_${sha256Hex(`${provider.toLowerCase()}:${providerReference.trim()}`).slice(0, 40)}`;
}

function getWebhookEventDocId(provider: string, dedupKey: string): string {
  return `whevt_${sha256Hex(`${provider.toLowerCase()}:${dedupKey}`).slice(0, 44)}`;
}

function cleanOrderIdToDocId(rawOrderId: unknown): string {
  if (typeof rawOrderId !== 'string') return '';
  return rawOrderId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
}

/**
 * Traite de manière atomique et idempotente les webhooks Mobile Money entrants :
 * - Rejet du simulateur et des références SIM_LLP_* en production (et sur webhooks)
 * - Vérification cryptographique des signatures + fenêtre anti-rejeu temporelle
 * - Vérification S2S auprès du PSP si configuré ou requis (MTN MoMo / Kkiapay)
 * - Vérification stricte de la devise (XOF uniquement) et du montant exact certifié serveur
 * - Protection contre le rejeu d'événement (/webhook_events) et la réutilisation d'une transaction sur une autre commande (/payments)
 */
export async function handleMobileMoneyWebhook(
  db: P0FirestoreLike,
  params: {
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpGet?: MobileMoneyHttpGetter;
    httpPost?: MobileMoneyHttpPoster;
    onAnomaly?: (type: string, details: string) => void;
  }
): Promise<MobileMoneyWebhookHandleResult> {
  const {
    rawBody,
    headers,
    env = process.env,
    nowMs = Date.now(),
    httpGet,
    httpPost,
    onAnomaly,
  } = params;

  const isProduction = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const readiness = evaluatePayoutProviderConfig(env);
  const hasSasPayWebhookHeaders = Boolean(
    headers['x-webhook-event'] ||
      headers['X-Webhook-Event'] ||
      ((headers['x-webhook-signature'] || headers['X-Webhook-Signature']) &&
        (headers['x-webhook-timestamp'] || headers['X-Webhook-Timestamp']))
  );
  const webhookSecret = (
    hasSasPayWebhookHeaders || readiness.mode === 'saspay'
      ? env.SASPAY_WEBHOOK_SECRET || env.MOBILE_MONEY_WEBHOOK_SECRET || env.FEDAPAY_WEBHOOK_SECRET || ''
      : env.FEDAPAY_WEBHOOK_SECRET || env.MOBILE_MONEY_WEBHOOK_SECRET || env.SASPAY_WEBHOOK_SECRET || ''
  ).trim();

  if (isProduction && readiness.isSimulated) {
    return {
      ok: false,
      status: 503,
      code: 'SIMULATOR_FORBIDDEN_IN_PRODUCTION',
      error: 'Simulateur Mobile Money interdit en production.',
    };
  }

  if (!webhookSecret || webhookSecret.length < 16) {
    return {
      ok: false,
      status: isProduction ? 503 : 401,
      code: 'WEBHOOK_SECRET_MISSING',
      error: 'Secret de vérification webhook Mobile Money absent côté serveur.',
    };
  }

  const sigCheck = verifyOfficialMobileMoneyWebhook({
    configuredMode: readiness.mode,
    headers,
    rawBody,
    secret: webhookSecret,
    nowSeconds: Math.floor(nowMs / 1000),
  });

  if (!sigCheck.valid) {
    onAnomaly?.(
      'WEBHOOK_SIGNATURE_INVALID',
      `Webhook rejeté (${sigCheck.provider}): ${sigCheck.reason || 'signature invalide'}`
    );
    return {
      ok: false,
      status: 401,
      code: 'INVALID_WEBHOOK_SIGNATURE',
      provider: sigCheck.provider,
      error: sigCheck.reason || 'Signature webhook Mobile Money absente ou invalide.',
    };
  }

  const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  let parsed: any;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_JSON',
      error: 'Corps JSON webhook invalide.',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PAYLOAD',
      error: 'Structure JSON webhook invalide.',
    };
  }

  const extracted = extractProviderTransactionPayload(sigCheck.provider || readiness.mode, parsed);
  const dataObj = parsed.data && typeof parsed.data === 'object'
    ? parsed.data
    : parsed.entity && typeof parsed.entity === 'object'
      ? parsed.entity
      : parsed;
  const eventType = String(
    parsed.event || parsed.type || parsed.eventType || parsed.name || dataObj.event || extracted.eventName || ''
  )
    .trim()
    .toLowerCase();
  const eventId = String(parsed.eventId || parsed.id || parsed.event_id || '').trim().slice(0, 128);
  const providerReference = String(
    dataObj.providerReference ||
      dataObj.reference ||
      dataObj.transactionId ||
      dataObj.transaction_id ||
      dataObj.externalId ||
      extracted.providerReference ||
      extracted.providerTransactionId ||
      parsed.providerReference ||
      parsed.reference ||
      ''
  )
    .trim()
    .slice(0, 128);

  if (
    isSimulatedProviderReference(providerReference) ||
    isSimulatedProviderReference(eventId) ||
    isSimulatedProviderReference(parsed.reference) ||
    isSimulatedProviderReference(dataObj.reference)
  ) {
    onAnomaly?.(
      'SIMULATED_REF_WEBHOOK_REJECTED',
      `Tentative d'utilisation d'une référence simulée SIM_LLP_* sur webhook (${providerReference || eventId})`
    );
    return {
      ok: false,
      status: 403,
      code: 'SIMULATED_REFERENCE_FORBIDDEN',
      error: 'Les références simulées SIM_LLP_* sont strictement refusées par le serveur de paiement.',
    };
  }

  const provider = sigCheck.provider || readiness.mode;

  // SasPay transaction.created : accusé de réception 200 sans créditer ni marquer payé
  if (eventType === 'transaction.created') {
    return {
      ok: true,
      status: 200,
      code: 'EVENT_ACKNOWLEDGED_NO_CREDIT',
      provider,
      providerReference: extracted.providerTransactionId || providerReference || undefined,
      topupId: extracted.topupId,
    };
  }

  // =========================================================================
  // BRANCH 0: Courier Prepaid Commission Wallet Top-Up (SasPay S2S verified; legacy FedaPay supported for historical docs)
  // =========================================================================
  const isCommissionTopupEvent =
    extracted.customMetadata?.operationType === 'commission_topup' ||
    Boolean(extracted.topupId && eventType.startsWith('transaction.'));

  if (isCommissionTopupEvent && extracted.topupId) {
    const dedupKey = eventId
      ? `cw_evt_${eventId}`
      : `cw_tx_${extracted.providerTransactionId || providerReference}_${eventType}`;
    const eventDocRef = db.collection(COLLECTIONS.WEBHOOK_EVENTS).doc(getWebhookEventDocId(provider, dedupKey));
    const existingEvt = await eventDocRef.get();
    if (existingEvt?.exists && existingEvt.data()?.processed === true) {
      return {
        ok: true,
        status: 200,
        duplicate: true,
        type: 'commission_topup',
        topupId: extracted.topupId,
        provider,
        providerReference: extracted.providerTransactionId || providerReference,
      };
    }

    const verifyRes = await verifyAndCreditCommissionTopup(db, {
      topupId: extracted.topupId,
      isAdmin: true,
      source: 'webhook',
      providerTransactionIdOverride: extracted.providerTransactionId || providerReference,
      env,
      nowMs,
      httpGet,
      onAnomaly,
    });

    if (verifyRes.ok) {
      await eventDocRef.set({
        id: eventDocRef.id,
        provider,
        eventType,
        eventId: eventId || null,
        topupId: extracted.topupId,
        providerReference: extracted.providerTransactionId || providerReference,
        processed: true,
        topupStatus: verifyRes.topupStatus,
        processedAt: nowMs,
      });
    }

    return {
      ok: verifyRes.ok,
      status: verifyRes.status,
      code: verifyRes.code,
      duplicate: verifyRes.duplicate,
      type: 'commission_topup',
      topupId: extracted.topupId,
      topupStatus: verifyRes.topupStatus,
      provider,
      providerReference: extracted.providerTransactionId || providerReference,
      error: verifyRes.error,
    };
  }

  // =========================================================================
  // BRANCH A: Outbound Payout Webhook (payout.succeeded / payout.failed)
  // =========================================================================
  const isPayoutEvent =
    eventType.startsWith('payout.') ||
    eventType.startsWith('transfer.') ||
    dataObj.operationType === 'payout' ||
    Boolean(dataObj.payoutIdempotencyKey);

  if (isPayoutEvent) {
    const rawStatus = String(dataObj.status || eventType || '').trim().toLowerCase();
    const outcome: 'succeeded' | 'failed' | null =
      ['payout.succeeded', 'transfer.completed', 'succeeded', 'paid', 'completed', 'success'].includes(rawStatus)
        ? 'succeeded'
        : ['payout.failed', 'transfer.failed', 'failed', 'declined', 'reversed', 'error'].includes(rawStatus)
          ? 'failed'
          : null;

    if (!outcome) {
      return {
        ok: false,
        status: 400,
        code: 'UNKNOWN_PAYOUT_EVENT_STATUS',
        error: 'Statut de virement webhook non reconnu.',
      };
    }

    const payoutKey = String(dataObj.payoutIdempotencyKey || dataObj.idempotencyKey || '').trim();
    const payoutUid = String(dataObj.uid || dataObj.userId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');

    let targetIdemDocId = '';
    if (payoutUid && payoutKey) {
      targetIdemDocId = getPayoutIdempotencyDocId(payoutUid, payoutKey);
    } else if (providerReference) {
      const q = await db
        .collection(COLLECTIONS.PAYOUT_IDEMPOTENCY)
        .where('providerReference', '==', providerReference)
        .limit(1)
        .get();
      if (!q.empty) {
        targetIdemDocId = q.docs[0].id;
      }
    }

    if (!targetIdemDocId) {
      return {
        ok: false,
        status: 404,
        code: 'PAYOUT_NOT_FOUND',
        error: 'Opération de retrait associée introuvable.',
      };
    }

    // P0-6: Mandatory server-to-server lookup when the webhook signature scheme requires it (e.g. Kkiapay/MTN MoMo)
    if (sigCheck.requiresServerLookup) {
      const payoutBaseUrl = (env.MOBILE_MONEY_API_BASE_URL || '').trim();
      const payoutApiKey = (env.MOBILE_MONEY_API_KEY || '').trim();
      if (!payoutBaseUrl || !payoutApiKey) {
        if (isProduction) {
          return {
            ok: false,
            status: 503,
            code: 'S2S_VERIFICATION_UNAVAILABLE',
            error: `Vérification serveur-à-serveur PSP obligatoire pour ${provider} non configurée en production.`,
          };
        }
      } else {
        if (!providerReference) {
          return {
            ok: false,
            status: 400,
            code: 'MISSING_PROVIDER_REFERENCE',
            error: 'Référence transactionnelle de retrait manquante pour la vérification S2S.',
          };
        }
        const s2s = await verifyTransactionWithMobileMoneyApi({
          mode: provider,
          baseUrl: payoutBaseUrl,
          apiKey: payoutApiKey,
          providerReference,
          resourceType: 'payout',
          env,
          httpGet,
          httpPost,
        });
        if (!s2s.verified) {
          return {
            ok: false,
            status: 422,
            code: 'S2S_VERIFICATION_FAILED',
            error: s2s.error || 'Échec de vérification S2S du retrait auprès du PSP.',
          };
        }
        if (s2s.currency !== 'XOF') {
          return {
            ok: false,
            status: 422,
            code: 'S2S_CURRENCY_MISMATCH',
            error: `Devise PSP divergente (${s2s.currency || 'absente'}) : XOF requis.`,
          };
        }
        if (typeof s2s.amountFCFA !== 'number' || !Number.isFinite(s2s.amountFCFA)) {
          return {
            ok: false,
            status: 422,
            code: 'S2S_AMOUNT_MISSING',
            error: 'Montant S2S manquant ou invalide pour le retrait.',
          };
        }
        const whAmount = Number(dataObj.amountFCFA ?? dataObj.amount);
        if (Number.isFinite(whAmount) && Math.round(whAmount) !== Math.round(s2s.amountFCFA)) {
          return {
            ok: false,
            status: 422,
            code: 'S2S_AMOUNT_MISMATCH',
            error: 'Montant confirmé par le PSP incohérent avec le webhook de retrait.',
          };
        }
        if (outcome === 'succeeded' && s2s.status !== 'paid') {
          return {
            ok: false,
            status: 422,
            code: 'S2S_STATUS_NOT_PAID',
            error: `Le PSP indique un statut de retrait non confirmé (${s2s.status || 'inconnu'}).`,
          };
        }
      }
    }

    const dedupSeed = eventId || `${providerReference || targetIdemDocId}:${outcome}`;
    const eventDedupId = getWebhookEventDocId(provider, `payout:${dedupSeed}`);
    const eventRef = db.collection(COLLECTIONS.WEBHOOK_EVENTS).doc(eventDedupId);
    const idemRef = db.collection(COLLECTIONS.PAYOUT_IDEMPOTENCY).doc(targetIdemDocId);

    const txResult = await db.runTransaction(async (tx) => {
      const [eventSnap, idemSnap] = await Promise.all([tx.get(eventRef), tx.get(idemRef)]);

      if (eventSnap.exists) {
        return {
          ok: true as const,
          status: 200,
          duplicate: true,
          payoutStatus: idemSnap.data()?.status,
        };
      }

      if (!idemSnap.exists) {
        return {
          ok: false as const,
          status: 404,
          code: 'PAYOUT_NOT_FOUND',
          error: 'Opération de retrait introuvable dans Firestore.',
        };
      }

      const idemData = idemSnap.data() || {};
      const targetUid = String(idemData.uid || '');
      const reservedAmount = Number(idemData.reservedAmount ?? idemData.amount ?? 0);

      const payoutCurrency = String(dataObj.currency ?? '').trim().toUpperCase();
      if (payoutCurrency !== 'XOF') {
        return {
          ok: false as const,
          status: 422,
          code: 'INVALID_CURRENCY',
          error: 'Devise webhook retrait invalide ou absente : XOF requis.',
        };
      }

      const rawWhAmount = dataObj.amountFCFA ?? dataObj.amount;
      const numericWhAmount = Number(rawWhAmount);
      if (
        rawWhAmount === undefined ||
        rawWhAmount === null ||
        !Number.isFinite(numericWhAmount) ||
        Math.round(numericWhAmount) !== reservedAmount
      ) {
        return {
          ok: false as const,
          status: 422,
          code: 'AMOUNT_MISMATCH',
          error: 'Montant webhook retrait manquant ou incohérent avec le montant réservé.',
        };
      }

      if (idemData.status === 'committed' || idemData.status === 'failed') {
        tx.set(eventRef, {
          id: eventDedupId,
          provider,
          type: 'payout',
          eventType,
          eventId: dedupSeed,
          providerReference: providerReference || idemData.providerReference || '',
          payoutDocId: targetIdemDocId,
          status: 'duplicate_terminal',
          processedAt: nowMs,
        });
        return {
          ok: true as const,
          status: 200,
          duplicate: true,
          alreadyTerminal: true,
          payoutStatus: idemData.status,
        };
      }

      const userRef = db.collection(COLLECTIONS.USERS).doc(targetUid);
      const userLockRef = db.collection(COLLECTIONS.PAYOUT_USER_LOCKS).doc(targetUid);
      const wtxRef = db.collection(COLLECTIONS.WALLET_TRANSACTIONS).doc(`wtx_${targetIdemDocId}`);
      const [userSnap, userLockSnap, wtxSnap] = await Promise.all([
        tx.get(userRef),
        tx.get(userLockRef),
        tx.get(wtxRef),
      ]);

      if (outcome === 'succeeded') {
        if (idemData.status !== 'processing' && idemData.status !== 'uncertain') {
          return {
            ok: false as const,
            status: 409,
            code: 'INVALID_PAYOUT_STATE',
            error: `Impossible de valider un retrait dans l'état "${String(idemData.status || 'inconnu')}".`,
          };
        }
        const finalRef = providerReference || idemData.providerReference || `WH_${targetIdemDocId.slice(0, 12)}`;
        tx.update(idemRef, {
          status: 'committed',
          providerReference: finalRef,
          processingExpiresAt: 0,
          webhookReconciledAt: nowMs,
          committedAt: nowMs,
          updatedAt: nowMs,
        });
        if (wtxSnap.exists) {
          tx.update(wtxRef, {
            status: 'committed',
            providerReference: finalRef,
            updatedAt: nowMs,
          });
        }
        if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === targetIdemDocId) {
          tx.delete(userLockRef);
        }
        tx.set(eventRef, {
          id: eventDedupId,
          provider,
          type: 'payout',
          eventType,
          eventId: dedupSeed,
          providerReference: finalRef,
          payoutDocId: targetIdemDocId,
          status: 'processed',
          processedAt: nowMs,
        });
        return { ok: true as const, status: 200, duplicate: false, payoutStatus: 'committed' as const };
      }

      // outcome === 'failed': restore balance only if it was debited ('processing' or 'uncertain')
      const wasDebited = idemData.status === 'processing' || idemData.status === 'uncertain';
      let restoredBalance: number | undefined;
      if (wasDebited && userSnap.exists) {
        const currentBal = Number(userSnap.data()?.walletBalanceFCFA ?? 0);
        restoredBalance = currentBal + reservedAmount;
        tx.update(userRef, {
          walletBalanceFCFA: restoredBalance,
          updatedAt: nowMs,
        });
      }

      tx.update(idemRef, {
        status: 'failed',
        processingExpiresAt: 0,
        failedAt: nowMs,
        webhookReconciledAt: nowMs,
        providerError: String(dataObj.reason || dataObj.error || 'WEBHOOK_PAYOUT_FAILED').slice(0, 200),
        updatedAt: nowMs,
      });
      if (wtxSnap.exists) {
        tx.update(wtxRef, {
          status: 'reversed',
          ...(typeof restoredBalance === 'number' ? { balanceAfter: restoredBalance } : {}),
          note: 'Webhook PSP : échec du virement — solde restitué',
          updatedAt: nowMs,
        });
      }
      if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === targetIdemDocId) {
        tx.delete(userLockRef);
      }
      tx.set(eventRef, {
        id: eventDedupId,
        provider,
        type: 'payout',
        eventType,
        eventId: dedupSeed,
        providerReference: providerReference || '',
        payoutDocId: targetIdemDocId,
        status: 'processed',
        processedAt: nowMs,
      });
      return { ok: true as const, status: 200, duplicate: false, payoutStatus: 'failed' as const };
    });

    return {
      ...txResult,
      type: 'payout',
      provider,
      providerReference,
    };
  }

  // =========================================================================
  // BRANCH B: Inbound Order Payment Webhook
  // =========================================================================
  const cleanOrderDocId = cleanOrderIdToDocId(
    dataObj.orderDocId ??
      dataObj.orderId ??
      dataObj.metadata?.orderDocId ??
      dataObj.metadata?.orderId ??
      parsed.orderDocId ??
      parsed.orderId
  );

  if (!providerReference) {
    return {
      ok: false,
      status: 400,
      code: 'MISSING_PROVIDER_REFERENCE',
      error: 'Référence transactionnelle Mobile Money manquante.',
    };
  }

  if (!cleanOrderDocId) {
    return {
      ok: false,
      status: 400,
      code: 'MISSING_ORDER_REFERENCE',
      error: 'Référence de commande cible manquante dans le webhook.',
    };
  }

  const currency = String(dataObj.currency || parsed.currency || '').trim().toUpperCase();
  if (currency !== 'XOF') {
    onAnomaly?.(
      'PAYMENT_INVALID_CURRENCY',
      `Devise non conforme rejetée sur webhook (${currency || 'ABSENTE'}) pour ${cleanOrderDocId}`
    );
    return {
      ok: false,
      status: 422,
      code: 'INVALID_CURRENCY',
      error: `Devise invalide (${currency || 'absente'}). Seule la devise XOF (FCFA) est acceptée.`,
    };
  }

  const rawAmount = Number(dataObj.amountFCFA ?? dataObj.amount ?? parsed.amountFCFA ?? parsed.amount);
  if (!Number.isFinite(rawAmount) || !Number.isInteger(rawAmount) || rawAmount <= 0 || rawAmount > 50_000_000) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_AMOUNT',
      error: 'Montant de transaction webhook invalide.',
    };
  }

  const rawStatus = String(dataObj.status || eventType || '').trim().toLowerCase();
  const outcome: 'paid' | 'failed' | null = [
    'payment.succeeded',
    'transaction.success',
    'transaction.approved',
    'checkout.session.completed',
    'succeeded',
    'paid',
    'approved',
    'success',
    'completed',
  ].includes(rawStatus)
    ? 'paid'
    : [
          'payment.failed',
          'transaction.failed',
          'transaction.cancelled',
          'transaction.declined',
          'transaction.canceled',
          'failed',
          'declined',
          'canceled',
          'cancelled',
          'expired',
        ].includes(rawStatus)
      ? 'failed'
      : null;

  if (!outcome) {
    return {
      ok: false,
      status: 400,
      code: 'UNKNOWN_PAYMENT_STATUS',
      error: 'Statut de paiement webhook non reconnu.',
    };
  }

  if (provider === 'saspay') {
    const saspayVerify = await verifySasPayPaymentS2S({
      paymentId: providerReference,
      env,
      httpGet,
    });
    if (!saspayVerify.verified) {
      return {
        ok: false,
        status: 422,
        code: 'S2S_VERIFICATION_FAILED',
        error: saspayVerify.error || 'Échec de vérification serveur SasPay.',
      };
    }
    if (saspayVerify.currency !== 'XOF') {
      return {
        ok: false,
        status: 422,
        code: 'S2S_CURRENCY_MISMATCH',
        error: `Devise SasPay divergente (${saspayVerify.currency || 'absente'}) : XOF requis.`,
      };
    }
    if (
      typeof saspayVerify.amountFCFA !== 'number' ||
      !Number.isFinite(saspayVerify.amountFCFA) ||
      saspayVerify.amountFCFA !== rawAmount
    ) {
      onAnomaly?.(
        'PAYMENT_S2S_AMOUNT_MISMATCH',
        `Montant S2S SasPay (${saspayVerify.amountFCFA}) != webhook (${rawAmount}) sur ${cleanOrderDocId}`
      );
      return {
        ok: false,
        status: 422,
        code: 'S2S_AMOUNT_MISMATCH',
        error: 'Montant confirmé par SasPay manquant ou incohérent avec le webhook.',
      };
    }
    if (saspayVerify.orderDocId && saspayVerify.orderDocId !== cleanOrderDocId) {
      onAnomaly?.(
        'PAYMENT_S2S_ORDER_MISMATCH',
        `Commande S2S SasPay (${saspayVerify.orderDocId}) != webhook (${cleanOrderDocId})`
      );
      return {
        ok: false,
        status: 409,
        code: 'S2S_ORDER_MISMATCH',
        error: 'Référence commande SasPay incohérente.',
      };
    }
    if (outcome === 'paid' && saspayVerify.status !== 'approved') {
      return {
        ok: false,
        status: 422,
        code: 'S2S_STATUS_NOT_PAID',
        error: `SasPay indique un statut non confirmé (${saspayVerify.rawStatus || saspayVerify.status || 'inconnu'}).`,
      };
    }
  } else {
    const baseUrl = (env.MOBILE_MONEY_API_BASE_URL || '').trim();
    const apiKey = (env.MOBILE_MONEY_API_KEY || '').trim();

    if (sigCheck.requiresServerLookup && (!baseUrl || !apiKey)) {
      if (isProduction) {
        return {
          ok: false,
          status: 503,
          code: 'S2S_VERIFICATION_UNAVAILABLE',
          error: `Vérification serveur-à-serveur PSP obligatoire pour ${provider} non configurée en production.`,
        };
      }
    }

    if (baseUrl && apiKey) {
      const s2s = await verifyTransactionWithMobileMoneyApi({
        mode: provider,
        baseUrl,
        apiKey,
        providerReference,
        resourceType: 'transaction',
        env,
        httpGet,
        httpPost,
      });

      if (!s2s.verified) {
        return {
          ok: false,
          status: 422,
          code: 'S2S_VERIFICATION_FAILED',
          error: s2s.error || 'Échec de vérification S2S auprès du PSP.',
        };
      }
      if (s2s.currency !== 'XOF') {
        return {
          ok: false,
          status: 422,
          code: 'S2S_CURRENCY_MISMATCH',
          error: `Devise PSP divergente (${s2s.currency || 'absente'}) : XOF requis.`,
        };
      }
      if (typeof s2s.amountFCFA !== 'number' || !Number.isFinite(s2s.amountFCFA) || s2s.amountFCFA !== rawAmount) {
        onAnomaly?.(
          'PAYMENT_S2S_AMOUNT_MISMATCH',
          `Montant S2S PSP (${s2s.amountFCFA}) != webhook (${rawAmount}) sur ${cleanOrderDocId}`
        );
        return {
          ok: false,
          status: 422,
          code: 'S2S_AMOUNT_MISMATCH',
          error: 'Montant confirmé par l’API PSP manquant ou incohérent avec le webhook.',
        };
      }
      if (s2s.orderDocId && s2s.orderDocId !== cleanOrderDocId) {
        onAnomaly?.(
          'PAYMENT_S2S_ORDER_MISMATCH',
          `Commande S2S PSP (${s2s.orderDocId}) != webhook (${cleanOrderDocId})`
        );
        return {
          ok: false,
          status: 409,
          code: 'S2S_ORDER_MISMATCH',
          error: 'Référence commande PSP incohérente.',
        };
      }
      if (outcome === 'paid' && s2s.status !== 'paid') {
        return {
          ok: false,
          status: 422,
          code: 'S2S_STATUS_NOT_PAID',
          error: `Le PSP indique un statut non confirmé (${s2s.status || 'inconnu'}).`,
        };
      }
    }
  }

  const dedupSeed = eventId || `${providerReference}:${outcome}:${cleanOrderDocId}`;
  const eventDedupId = getWebhookEventDocId(provider, dedupSeed);
  const paymentDocId = getPaymentDocId(provider, providerReference);

  const eventRef = db.collection(COLLECTIONS.WEBHOOK_EVENTS).doc(eventDedupId);
  const paymentRef = db.collection(COLLECTIONS.PAYMENTS).doc(paymentDocId);
  const deliveryRef = db.collection(COLLECTIONS.DELIVERIES).doc(cleanOrderDocId);

  const txResult = await db.runTransaction(async (tx) => {
    const [eventSnap, paymentSnap, deliverySnap] = await Promise.all([
      tx.get(eventRef),
      tx.get(paymentRef),
      tx.get(deliveryRef),
    ]);

    if (eventSnap.exists) {
      return {
        ok: true as const,
        status: 200,
        duplicate: true,
        orderDocId: cleanOrderDocId,
        paymentId: paymentDocId,
        paymentStatus: outcome,
      };
    }

    if (paymentSnap.exists) {
      const existingPay = paymentSnap.data() || {};
      if (existingPay.orderDocId && existingPay.orderDocId !== cleanOrderDocId) {
        onAnomaly?.(
          'PAYMENT_CROSS_ORDER_REPLAY',
          `Référence ${providerReference} déjà attribuée à ${existingPay.orderDocId}, tentative sur ${cleanOrderDocId}`
        );
        return {
          ok: false as const,
          status: 409,
          code: 'PAYMENT_CROSS_ORDER_REPLAY',
          error: 'Cette transaction Mobile Money a déjà été confirmée pour une autre commande.',
        };
      }
      if (existingPay.status === 'paid' && outcome === 'paid') {
        tx.set(eventRef, {
          id: eventDedupId,
          provider,
          type: 'order_payment',
          eventType,
          eventId: dedupSeed,
          providerReference,
          orderDocId: cleanOrderDocId,
          paymentId: paymentDocId,
          status: 'duplicate_paid',
          processedAt: nowMs,
        });
        return {
          ok: true as const,
          status: 200,
          duplicate: true,
          orderDocId: cleanOrderDocId,
          paymentId: paymentDocId,
          paymentStatus: 'paid' as const,
        };
      }
    }

    if (!deliverySnap.exists) {
      return {
        ok: false as const,
        status: 404,
        code: 'ORDER_NOT_FOUND',
        error: 'Commande associée introuvable.',
      };
    }

    const deliveryData = deliverySnap.data() || {};
    const expectedAmount = Math.round(
      Number(
        deliveryData.totalCustomerPayable ??
          Number(deliveryData.itemValueCOD || 0) + Number(deliveryData.deliveryFee || 0)
      )
    );

    if (!Number.isFinite(expectedAmount) || expectedAmount <= 0 || rawAmount !== expectedAmount) {
      onAnomaly?.(
        'PAYMENT_AMOUNT_MISMATCH',
        `Montant webhook (${rawAmount} FCFA) != attendu (${expectedAmount} FCFA) sur ${cleanOrderDocId}`
      );
      return {
        ok: false as const,
        status: 422,
        code: 'AMOUNT_MISMATCH',
        error: `Montant encaissé (${rawAmount} FCFA) différent du montant certifié de la commande (${expectedAmount} FCFA).`,
      };
    }

    if (
      outcome === 'paid' &&
      deliveryData.paymentStatus === 'paid' &&
      deliveryData.paymentProviderRef &&
      deliveryData.paymentProviderRef !== providerReference
    ) {
      return {
        ok: false as const,
        status: 409,
        code: 'ORDER_ALREADY_PAID',
        error: 'Cette commande est déjà réglée par une autre transaction confirmée.',
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    tx.set(paymentRef, {
      id: paymentDocId,
      orderDocId: cleanOrderDocId,
      orderId: String(deliveryData.id || `#${cleanOrderDocId}`),
      merchantId: String(deliveryData.merchantId || ''),
      ...(deliveryData.clientId ? { clientId: String(deliveryData.clientId) } : {}),
      provider,
      providerReference,
      amountFCFA: rawAmount,
      currency: 'XOF',
      status: outcome,
      verifiedByWebhook: true,
      verifiedAt: nowMs,
      verifiedAtIso: nowIso,
      createdAt: paymentSnap.exists ? paymentSnap.data()?.createdAt || nowMs : nowMs,
      updatedAt: nowMs,
    });

    if (outcome === 'paid') {
      tx.update(deliveryRef, {
        paymentStatus: 'paid',
        paidAt: nowMs,
        paidAtIso: nowIso,
        paidAmountFCFA: rawAmount,
        paymentCurrency: 'XOF',
        paymentProvider: provider,
        paymentProviderRef: providerReference,
        paymentId: paymentDocId,
        refundedAmountFCFA: Number(deliveryData.refundedAmountFCFA || 0),
        refundStatus: deliveryData.refundStatus || 'none',
        updatedAt: nowMs,
      });

      if (deliveryData.merchantId) {
        const notifId = `notif_pay_${cleanOrderDocId}_${nowMs}`.replace(/[^a-zA-Z0-9_-]/g, '');
        tx.set(db.collection(COLLECTIONS.NOTIFICATIONS).doc(notifId), {
          id: notifId,
          senderId: 'system_backend',
          recipientId: deliveryData.merchantId,
          type: 'payment_confirmed',
          title: `Paiement confirmé (${deliveryData.id || cleanOrderDocId})`,
          message: `Encaissement certifié de ${rawAmount.toLocaleString('fr-FR')} FCFA via ${provider.toUpperCase()} (Réf : ${providerReference}).`,
          orderId: String(deliveryData.id || `#${cleanOrderDocId}`),
          orderDocId: cleanOrderDocId,
          isRead: false,
          read: false,
          createdAt: nowMs,
          timestamp: new Date(nowMs).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
        });
      }
    } else if (deliveryData.paymentStatus !== 'paid') {
      tx.update(deliveryRef, {
        paymentStatus: 'failed',
        paymentCurrency: 'XOF',
        paymentProvider: provider,
        paymentProviderRef: providerReference,
        paymentId: paymentDocId,
        paymentFailureReason: String(dataObj.reason || dataObj.error || 'Paiement refusé par le PSP').slice(0, 200),
        updatedAt: nowMs,
      });
    }

    tx.set(eventRef, {
      id: eventDedupId,
      provider,
      type: 'order_payment',
      eventType,
      eventId: dedupSeed,
      providerReference,
      orderDocId: cleanOrderDocId,
      paymentId: paymentDocId,
      amountFCFA: rawAmount,
      currency: 'XOF',
      status: 'processed',
      processedAt: nowMs,
    });

    return {
      ok: true as const,
      status: 200,
      duplicate: false,
      orderDocId: cleanOrderDocId,
      paymentId: paymentDocId,
      paymentStatus: outcome,
    };
  });

  return {
    ...txResult,
    type: 'order_payment',
    provider,
    providerReference,
  };
}

/**
 * Empêche toute confirmation client directe de paiement :
 * - Rejette immédiatement toute tentative client de déclarer `status: 'paid'` ou d'injecter `SIM_LLP_*`.
 * - N'autorise la confirmation qu'après vérification directe serveur-à-serveur auprès du PSP réel configuré.
 */
export async function confirmOrderPaymentFromServerCheck(
  db: P0FirestoreLike,
  params: {
    callerUid: string;
    isAdmin: boolean;
    orderIdInput: string;
    providerReference?: string;
    clientClaimedStatus?: unknown;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpGet?: MobileMoneyHttpGetter;
    httpPost?: MobileMoneyHttpPoster;
    onAnomaly?: (type: string, details: string) => void;
  }
): Promise<ServerPaymentConfirmResult> {
  const {
    callerUid,
    isAdmin,
    orderIdInput,
    providerReference,
    clientClaimedStatus,
    env = process.env,
    nowMs = Date.now(),
    httpGet,
    httpPost,
    onAnomaly,
  } = params;

  const cleanOrderDocId = cleanOrderIdToDocId(orderIdInput);
  if (!cleanOrderDocId) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ORDER_ID',
      error: 'Identifiant de commande invalide.',
    };
  }

  const cleanRef = typeof providerReference === 'string' ? providerReference.trim().slice(0, 128) : '';
  if (isSimulatedProviderReference(cleanRef)) {
    onAnomaly?.(
      'CLIENT_PAYMENT_SPOOF_ATTEMPT',
      `Tentative de confirmation client avec référence simulée ${cleanRef} par ${callerUid} sur ${cleanOrderDocId}`
    );
    return {
      ok: false,
      status: 403,
      code: 'SIMULATED_PAYMENT_FORBIDDEN',
      error: 'Les références simulées SIM_LLP_* ne peuvent jamais confirmer un paiement.',
    };
  }

  const readiness = evaluatePayoutProviderConfig(env);
  if (!readiness.liveConfigured) {
    onAnomaly?.(
      'CLIENT_PAYMENT_SPOOF_ATTEMPT',
      `Tentative de confirmation paiement côté client sans PSP configuré par ${callerUid} sur ${cleanOrderDocId} (claimed=${String(clientClaimedStatus || '')})`
    );
    return {
      ok: false,
      status: 403,
      code: 'CLIENT_PAYMENT_CONFIRMATION_FORBIDDEN',
      error:
        'Confirmation de paiement depuis le navigateur interdite : un webhook signé ou une vérification serveur PSP en direct est requis.',
    };
  }

  if (!cleanRef) {
    return {
      ok: false,
      status: 400,
      code: 'MISSING_PROVIDER_REFERENCE',
      error: 'Référence transactionnelle PSP requise pour interrogation serveur.',
    };
  }

  const preSnap = await db.collection(COLLECTIONS.DELIVERIES).doc(cleanOrderDocId).get();
  if (!preSnap.exists) {
    return { ok: false, status: 404, code: 'ORDER_NOT_FOUND', error: 'Commande introuvable.' };
  }
  const preData = preSnap.data() || {};
  if (!isAdmin && preData.merchantId !== callerUid && preData.clientId !== callerUid) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Accès refusé pour vérifier le paiement de cette commande.',
    };
  }

  const s2s = await verifyTransactionWithMobileMoneyApi({
    mode: readiness.mode,
    baseUrl: (env.MOBILE_MONEY_API_BASE_URL || '').trim(),
    apiKey: (env.MOBILE_MONEY_API_KEY || '').trim(),
    providerReference: cleanRef,
    resourceType: 'transaction',
    env,
    httpGet,
    httpPost,
  });

  if (!s2s.verified) {
    return {
      ok: false,
      status: 422,
      code: 'PSP_VERIFICATION_FAILED',
      error: s2s.error || 'La vérification auprès du prestataire Mobile Money a échoué.',
    };
  }

  if (s2s.currency !== 'XOF') {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_CURRENCY',
      error: `Devise non conforme renvoyée par le PSP (${s2s.currency || 'absente'}). XOF requis.`,
    };
  }

  if (s2s.orderDocId && s2s.orderDocId !== cleanOrderDocId) {
    onAnomaly?.(
      'PAYMENT_CROSS_ORDER_REPLAY',
      `Vérification S2S : la référence ${cleanRef} appartient à ${s2s.orderDocId}, pas à ${cleanOrderDocId}`
    );
    return {
      ok: false,
      status: 409,
      code: 'PAYMENT_CROSS_ORDER_REPLAY',
      error: 'Cette transaction PSP est associée à une autre commande.',
    };
  }

  if (s2s.status !== 'paid') {
    return {
      ok: false,
      status: 402,
      code: 'PAYMENT_NOT_CONFIRMED_BY_PSP',
      paymentStatus: s2s.status,
      error: `Le paiement n'est pas encore confirmé par le prestataire (statut PSP : ${s2s.status}).`,
    };
  }

  const paymentDocId = getPaymentDocId(readiness.mode, cleanRef);
  const paymentRef = db.collection(COLLECTIONS.PAYMENTS).doc(paymentDocId);
  const deliveryRef = db.collection(COLLECTIONS.DELIVERIES).doc(cleanOrderDocId);

  return db.runTransaction(async (tx) => {
    const [paySnap, delivSnap] = await Promise.all([tx.get(paymentRef), tx.get(deliveryRef)]);

    if (paySnap.exists) {
      const existingPay = paySnap.data() || {};
      if (existingPay.orderDocId && existingPay.orderDocId !== cleanOrderDocId) {
        return {
          ok: false as const,
          status: 409,
          code: 'PAYMENT_CROSS_ORDER_REPLAY',
          error: 'Cette transaction Mobile Money a déjà été confirmée pour une autre commande.',
        };
      }
      if (existingPay.status === 'paid') {
        return {
          ok: true as const,
          status: 200,
          duplicate: true,
          orderDocId: cleanOrderDocId,
          paymentId: paymentDocId,
          paymentStatus: 'paid' as const,
          providerReference: cleanRef,
        };
      }
    }

    if (!delivSnap.exists) {
      return { ok: false as const, status: 404, code: 'ORDER_NOT_FOUND', error: 'Commande introuvable.' };
    }

    const delivData = delivSnap.data() || {};
    const expectedAmount = Math.round(
      Number(
        delivData.totalCustomerPayable ??
          Number(delivData.itemValueCOD || 0) + Number(delivData.deliveryFee || 0)
      )
    );

    if (typeof s2s.amountFCFA !== 'number' || s2s.amountFCFA !== expectedAmount) {
      return {
        ok: false as const,
        status: 422,
        code: 'AMOUNT_MISMATCH',
        error: `Montant PSP (${s2s.amountFCFA ?? 0} FCFA) incohérent avec le total certifié (${expectedAmount} FCFA).`,
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    tx.set(paymentRef, {
      id: paymentDocId,
      orderDocId: cleanOrderDocId,
      orderId: String(delivData.id || `#${cleanOrderDocId}`),
      merchantId: String(delivData.merchantId || ''),
      ...(delivData.clientId ? { clientId: String(delivData.clientId) } : {}),
      provider: readiness.mode,
      providerReference: cleanRef,
      amountFCFA: s2s.amountFCFA,
      currency: 'XOF',
      status: 'paid',
      verifiedByServerS2S: true,
      verifiedAt: nowMs,
      verifiedAtIso: nowIso,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    tx.update(deliveryRef, {
      paymentStatus: 'paid',
      paidAt: nowMs,
      paidAtIso: nowIso,
      paidAmountFCFA: s2s.amountFCFA,
      paymentCurrency: 'XOF',
      paymentProvider: readiness.mode,
      paymentProviderRef: cleanRef,
      paymentId: paymentDocId,
      refundedAmountFCFA: Number(delivData.refundedAmountFCFA || 0),
      refundStatus: delivData.refundStatus || 'none',
      updatedAt: nowMs,
    });

    return {
      ok: true as const,
      status: 200,
      duplicate: false,
      orderDocId: cleanOrderDocId,
      paymentId: paymentDocId,
      paymentStatus: 'paid' as const,
      providerReference: cleanRef,
    };
  });
}

// =========================================================================
// SASPAY — SESSIONS CHECKOUT COMMANDES EN LIGNE (BÉNIN BJ / XOF)
// Verrou transactionnel Firestore `payment_sessions` pour éviter les doublons
// (POST /api/v1/checkout-sessions/ ne documente pas d'en-tête Idempotency-Key).
// =========================================================================

export const PAYMENT_SESSIONS_COLLECTION = 'payment_sessions';

export function getOrderCheckoutLockId(orderDocId: string): string {
  const clean = cleanOrderIdToDocId(orderDocId);
  return `pslock_${clean}`;
}

export interface CreateSasPayOrderCheckoutResult {
  ok: boolean;
  status: number;
  code?: string;
  duplicate?: boolean;
  sessionId?: string;
  checkoutUrl?: string;
  amountFCFA?: number;
  currency?: 'XOF';
  orderDocId?: string;
  error?: string;
}

export async function createSasPayOrderCheckout(
  db: P0FirestoreLike,
  params: {
    callerUid: string;
    isAdmin: boolean;
    orderIdInput: string;
    returnUrl?: string;
    customerEmail?: string;
    customerName?: string;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpPost?: MobileMoneyHttpPoster;
  }
): Promise<CreateSasPayOrderCheckoutResult> {
  const {
    callerUid,
    isAdmin,
    orderIdInput,
    returnUrl,
    customerEmail,
    customerName,
    env = process.env,
    nowMs = Date.now(),
    httpPost,
  } = params;

  const cfg = evaluateSasPayConfig(env);
  if (!cfg.ready) {
    return {
      ok: false,
      status: 503,
      code: 'SASPAY_NOT_CONFIGURED',
      error: cfg.invalidReason || 'SasPay n’est pas encore configuré côté serveur.',
    };
  }

  const cleanOrderDocId = cleanOrderIdToDocId(orderIdInput);
  if (!cleanOrderDocId) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ORDER_ID',
      error: 'Identifiant de commande invalide.',
    };
  }

  const deliveryRef = db.collection(COLLECTIONS.DELIVERIES).doc(cleanOrderDocId);
  const lockRef = db.collection(PAYMENT_SESSIONS_COLLECTION).doc(getOrderCheckoutLockId(cleanOrderDocId));
  const nowIso = new Date(nowMs).toISOString();

  // Verrouillage atomique avant appel SasPay externe (anti-double-session)
  const lockResult = await db.runTransaction(async (tx: any) => {
    const [delivSnap, lockSnap] = await Promise.all([tx.get(deliveryRef), tx.get(lockRef)]);
    if (!delivSnap?.exists) {
      return { ok: false as const, status: 404, code: 'ORDER_NOT_FOUND', error: 'Commande introuvable.' };
    }
    const deliv = delivSnap.data() || {};
    if (!isAdmin && deliv.merchantId !== callerUid && deliv.clientId !== callerUid) {
      return {
        ok: false as const,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Vous ne pouvez pas initier un paiement pour cette commande.',
      };
    }
    if (deliv.customerPaymentMode && deliv.customerPaymentMode !== 'online') {
      return {
        ok: false as const,
        status: 409,
        code: 'PAYMENT_MODE_NOT_ONLINE',
        error: 'Cette commande est réglée physiquement au livreur (cash_on_delivery).',
      };
    }
    if (deliv.paymentStatus === 'paid') {
      return {
        ok: false as const,
        status: 409,
        code: 'ORDER_ALREADY_PAID',
        error: 'Cette commande est déjà payée.',
      };
    }

    const authoritativeAmount = Math.round(
      Number(
        deliv.totalCustomerPayable ??
          Number(deliv.itemValueCOD || 0) + Number(deliv.deliveryFee || 0)
      )
    );
    if (!Number.isFinite(authoritativeAmount) || authoritativeAmount <= 0) {
      return {
        ok: false as const,
        status: 400,
        code: 'INVALID_AMOUNT',
        error: 'Montant certifié de la commande invalide.',
      };
    }

    if (lockSnap?.exists) {
      const existing = lockSnap.data() || {};
      if (existing.status === 'ready' && existing.checkoutUrl && existing.sessionId) {
        return {
          ok: true as const,
          duplicate: true,
          sessionId: String(existing.sessionId),
          checkoutUrl: String(existing.checkoutUrl),
          amountFCFA: Number(existing.amountFCFA || authoritativeAmount),
          orderDocId: cleanOrderDocId,
        };
      }
      if (existing.status === 'creating' && nowMs - Number(existing.createdAt || 0) < 30_000) {
        return {
          ok: false as const,
          status: 409,
          code: 'CHECKOUT_SESSION_IN_PROGRESS',
          error: 'Une session de paiement SasPay est déjà en cours de création pour cette commande.',
        };
      }
    }

    tx.set(lockRef, {
      id: lockRef.id,
      orderDocId: cleanOrderDocId,
      orderId: String(deliv.id || `#${cleanOrderDocId}`),
      ownerUid: callerUid,
      merchantId: String(deliv.merchantId || ''),
      ...(deliv.clientId ? { clientId: String(deliv.clientId) } : {}),
      provider: 'saspay',
      country: 'BJ',
      currency: 'XOF',
      amountFCFA: authoritativeAmount,
      status: 'creating',
      createdAt: nowMs,
      createdAtIso: nowIso,
      updatedAt: nowMs,
    });

    return {
      ok: true as const,
      duplicate: false,
      amountFCFA: authoritativeAmount,
      orderIdLabel: String(deliv.id || `#${cleanOrderDocId}`),
      orderDocId: cleanOrderDocId,
    };
  });

  if (!lockResult.ok) {
    return lockResult;
  }

  if (lockResult.duplicate) {
    return {
      ok: true,
      status: 200,
      duplicate: true,
      sessionId: lockResult.sessionId,
      checkoutUrl: lockResult.checkoutUrl,
      amountFCFA: lockResult.amountFCFA,
      currency: 'XOF',
      orderDocId: lockResult.orderDocId,
    };
  }

  const createRes = await createSasPayCheckoutSessionOnServer({
    amountFCFA: lockResult.amountFCFA,
    description: `Paiement commande LivraLink ${lockResult.orderIdLabel}`,
    returnUrl,
    customerEmail,
    customerName,
    metadata: {
      operationType: 'order_payment',
      orderDocId: cleanOrderDocId,
      payerUid: callerUid,
    },
    env,
    httpPost,
  });

  if (!createRes.ok || !createRes.sessionId || !createRes.checkoutUrl) {
    await lockRef.update({
      status: 'failed',
      failureReason: createRes.error || 'Échec de création de session SasPay.',
      updatedAt: Date.now(),
    });
    return {
      ok: false,
      status: createRes.status || 502,
      code: createRes.code || 'SASPAY_CREATE_FAILED',
      orderDocId: cleanOrderDocId,
      error: createRes.error || 'Impossible de créer la session de paiement SasPay.',
    };
  }

  const sessionDocRef = db.collection(PAYMENT_SESSIONS_COLLECTION).doc(`ps_${createRes.sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)}`);
  const sessionRecord = {
    id: sessionDocRef.id,
    sessionId: createRes.sessionId,
    providerTransactionId: createRes.providerTransactionId || createRes.sessionId,
    checkoutUrl: createRes.checkoutUrl,
    orderDocId: cleanOrderDocId,
    ownerUid: callerUid,
    provider: 'saspay',
    country: 'BJ',
    currency: 'XOF',
    amountFCFA: lockResult.amountFCFA,
    status: 'pending',
    environment: createRes.environment || cfg.environment,
    createdAt: nowMs,
    createdAtIso: nowIso,
    updatedAt: nowMs,
  };

  await Promise.all([
    lockRef.update({
      status: 'ready',
      sessionId: createRes.sessionId,
      checkoutUrl: createRes.checkoutUrl,
      providerTransactionId: createRes.providerTransactionId || createRes.sessionId,
      updatedAt: Date.now(),
    }),
    sessionDocRef.set(sessionRecord),
  ]);

  return {
    ok: true,
    status: 201,
    sessionId: createRes.sessionId,
    checkoutUrl: createRes.checkoutUrl,
    amountFCFA: lockResult.amountFCFA,
    currency: 'XOF',
    orderDocId: cleanOrderDocId,
  };
}

export async function verifySasPayOrderPayment(
  db: P0FirestoreLike,
  params: {
    callerUid: string;
    isAdmin: boolean;
    sessionId: string;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpGet?: MobileMoneyHttpGetter;
    onAnomaly?: (type: string, details: string) => void;
  }
): Promise<ServerPaymentConfirmResult> {
  const { callerUid, isAdmin, sessionId, env = process.env, nowMs = Date.now(), httpGet, onAnomaly } = params;
  const cleanSessionId = String(sessionId || '').trim().slice(0, 128);
  if (!cleanSessionId || isSimulatedProviderReference(cleanSessionId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SESSION_ID',
      error: 'Identifiant de session SasPay invalide.',
    };
  }

  const sessionDocRef = db
    .collection(PAYMENT_SESSIONS_COLLECTION)
    .doc(`ps_${cleanSessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)}`);
  const sessionSnap = await sessionDocRef.get();
  if (!sessionSnap?.exists) {
    return {
      ok: false,
      status: 404,
      code: 'SESSION_NOT_FOUND',
      error: 'Session de paiement SasPay introuvable.',
    };
  }
  const sessionData = sessionSnap.data() || {};
  const orderDocId = cleanOrderIdToDocId(sessionData.orderDocId);
  const deliveryRef = db.collection(COLLECTIONS.DELIVERIES).doc(orderDocId);
  const deliveryPreSnap = await deliveryRef.get();
  const deliveryPreData = deliveryPreSnap?.exists ? deliveryPreSnap.data() || {} : {};

  if (
    !isAdmin &&
    sessionData.ownerUid !== callerUid &&
    deliveryPreData.merchantId !== callerUid &&
    deliveryPreData.clientId !== callerUid
  ) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Accès refusé à cette session de paiement.',
    };
  }

  const verifyId = String(sessionData.providerTransactionId || cleanSessionId).trim();
  const s2s = await verifySasPayPaymentS2S({
    paymentId: verifyId,
    env,
    httpGet,
  });

  if (!s2s.verified) {
    return {
      ok: false,
      status: 502,
      code: 'S2S_VERIFICATION_FAILED',
      error: s2s.error || 'Vérification serveur SasPay impossible.',
    };
  }

  if (s2s.currency !== 'XOF') {
    onAnomaly?.('PAYMENT_INVALID_CURRENCY', `SasPay session ${cleanSessionId}: devise ${s2s.currency}`);
    return {
      ok: false,
      status: 422,
      code: 'INVALID_CURRENCY',
      error: `Devise invalide (${s2s.currency || 'absente'}). Seul XOF est accepté.`,
    };
  }

  if (s2s.orderDocId && s2s.orderDocId !== orderDocId) {
    onAnomaly?.('PAYMENT_CROSS_ORDER_REPLAY', `SasPay session ${cleanSessionId}: ${s2s.orderDocId} != ${orderDocId}`);
    return {
      ok: false,
      status: 409,
      code: 'PAYMENT_CROSS_ORDER_REPLAY',
      error: 'Cette session SasPay correspond à une autre commande.',
    };
  }

  if (s2s.status === 'pending') {
    return {
      ok: true,
      status: 200,
      orderDocId,
      paymentStatus: 'pending',
      providerReference: verifyId,
    };
  }

  if (s2s.status === 'failed' || s2s.status === 'cancelled') {
    await sessionDocRef.update({ status: s2s.status, updatedAt: nowMs });
    return {
      ok: true,
      status: 200,
      orderDocId,
      paymentStatus: 'failed',
      providerReference: verifyId,
    };
  }

  const paymentDocId = getPaymentDocId('saspay', verifyId);
  const paymentRef = db.collection(COLLECTIONS.PAYMENTS).doc(paymentDocId);
  const nowIso = new Date(nowMs).toISOString();

  return db.runTransaction(async (tx: any) => {
    const [paySnap, delivSnap] = await Promise.all([tx.get(paymentRef), tx.get(deliveryRef)]);
    if (paySnap?.exists) {
      const existingPay = paySnap.data() || {};
      if (existingPay.orderDocId && existingPay.orderDocId !== orderDocId) {
        return {
          ok: false as const,
          status: 409,
          code: 'PAYMENT_CROSS_ORDER_REPLAY',
          error: 'Transaction SasPay déjà attribuée à une autre commande.',
        };
      }
      if (existingPay.status === 'paid') {
        return {
          ok: true as const,
          status: 200,
          duplicate: true,
          orderDocId,
          paymentId: paymentDocId,
          paymentStatus: 'paid' as const,
          providerReference: verifyId,
        };
      }
    }

    if (!delivSnap?.exists) {
      return { ok: false as const, status: 404, code: 'ORDER_NOT_FOUND', error: 'Commande introuvable.' };
    }
    const delivData = delivSnap.data() || {};
    const expectedAmount = Math.round(
      Number(
        delivData.totalCustomerPayable ??
          Number(delivData.itemValueCOD || 0) + Number(delivData.deliveryFee || 0)
      )
    );
    if (typeof s2s.amountFCFA !== 'number' || s2s.amountFCFA !== expectedAmount) {
      onAnomaly?.(
        'PAYMENT_AMOUNT_MISMATCH',
        `SasPay verify (${s2s.amountFCFA}) != attendu (${expectedAmount}) sur ${orderDocId}`
      );
      return {
        ok: false as const,
        status: 422,
        code: 'AMOUNT_MISMATCH',
        error: `Montant SasPay (${s2s.amountFCFA ?? 0} FCFA) incohérent avec la commande (${expectedAmount} FCFA).`,
      };
    }

    tx.set(paymentRef, {
      id: paymentDocId,
      orderDocId,
      orderId: String(delivData.id || `#${orderDocId}`),
      merchantId: String(delivData.merchantId || ''),
      ...(delivData.clientId ? { clientId: String(delivData.clientId) } : {}),
      provider: 'saspay',
      providerReference: verifyId,
      amountFCFA: s2s.amountFCFA,
      currency: 'XOF',
      status: 'paid',
      verifiedByServerS2S: true,
      verifiedAt: nowMs,
      verifiedAtIso: nowIso,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    tx.update(deliveryRef, {
      paymentStatus: 'paid',
      paidAt: nowMs,
      paidAtIso: nowIso,
      paidAmountFCFA: s2s.amountFCFA,
      paymentCurrency: 'XOF',
      paymentProvider: 'saspay',
      paymentProviderRef: verifyId,
      paymentId: paymentDocId,
      updatedAt: nowMs,
    });
    tx.update(sessionDocRef, { status: 'approved', verifiedAt: nowMs, updatedAt: nowMs });

    return {
      ok: true as const,
      status: 200,
      duplicate: false,
      orderDocId,
      paymentId: paymentDocId,
      paymentStatus: 'paid' as const,
      providerReference: verifyId,
    };
  });
}
