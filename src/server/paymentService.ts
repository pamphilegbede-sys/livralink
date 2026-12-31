import crypto from 'crypto';
import {
  cancelSasPayCheckoutSessionOnServer,
  createSasPayCheckoutSessionOnServer,
  evaluatePayoutProviderConfig,
  evaluateSasPayConfig,
  getSasPayCheckoutSessionStatusOnServer,
  isSimulatedProviderReference,
  MobileMoneyHttpGetter,
  MobileMoneyHttpPoster,
  SASPAY_WEBHOOK_S2S_TIMEOUT_MS,
  verifyOfficialMobileMoneyWebhook,
  verifySasPayPaymentS2S,
  verifyTransactionWithMobileMoneyApi,
} from './mobileMoneyProvider';
import {
  COLLECTIONS,
  getPayoutIdempotencyDocId,
  P0FirestoreLike,
} from './p0Security';
import {
  extractProviderTransactionPayload,
  SASPAY_DOCUMENTED_WEBHOOK_EVENTS,
} from './mobileMoneyAdapters';
import { verifyAndCreditCommissionTopup } from './commissionWalletService';
import {
  isOnlineCustomerPaymentMode,
  resolveOrderPaymentBreakdown,
} from '../utils/paymentModes';
import {
  computeNetSettledFromLedger,
  evaluateLegacyPayoutFallback,
  fetchAllCompartmentLedgerEntries,
  FINANCIAL_COLLECTIONS,
  LEGACY_PAYOUT_REGULARIZATION_PROCEDURE,
  stageOrderEscrowAndSettlementPending,
} from './financialLedgerService';

export interface MobileMoneyWebhookHandleResult {
  ok: boolean;
  status: number;
  code?: string;
  duplicate?: boolean;
  alreadyTerminal?: boolean;
  type?: 'order_payment' | 'payout' | 'commission_topup' | 'admin_checkout' | 'settlement' | 'wallet_transfer' | 'webhook_test';
  eventType?: string;
  orderDocId?: string;
  sessionId?: string;
  requiresAdminRegularization?: boolean;
  regularizationProcedure?: string;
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
  paymentStatus?: 'paid' | 'failed' | 'pending' | 'unknown';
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

function readWebhookHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined>,
  headerName: string
): string {
  const target = headerName.toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) return String(value[0] || '').trim();
      return String(value || '').trim();
    }
  }
  return '';
}

/**
 * Traite de manière atomique et idempotente les webhooks Mobile Money entrants :
 * - Rejet du simulateur et des références SIM_LLP_* en production (et sur webhooks)
 * - Vérification cryptographique des signatures + fenêtre anti-rejeu temporelle
 * - Vérification S2S auprès du PSP si configuré ou requis (MTN MoMo / Kkiapay)
 * - Vérification stricte de la devise (XOF uniquement) et du montant exact certifié serveur
 * - Protection contre le rejeu d'événement (/webhook_events) et la réutilisation d'une transaction sur une autre commande (/payments)
 */
export interface PayoutWebhookS2SVerifierForTests {
  (params: {
    mode: string;
    baseUrl: string;
    apiKey: string;
    providerReference: string;
  }): Promise<{
    verified: boolean;
    status?: 'paid' | 'pending' | 'failed' | 'unknown';
    payoutStatus?: 'succeeded' | 'failed' | 'pending' | 'unknown';
    definitiveFailure?: boolean;
    rawStatus?: string;
    amountFCFA?: number;
    currency?: string;
    providerReference?: string;
    beneficiaryPhone?: string;
    providerMode?: string;
    code?: string;
    error?: string;
  }>;
}

export async function handleMobileMoneyWebhook(
  db: P0FirestoreLike,
  params: {
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpGet?: MobileMoneyHttpGetter;
    httpPost?: MobileMoneyHttpPoster;
    verifyPayoutStatusForTests?: PayoutWebhookS2SVerifierForTests;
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
    verifyPayoutStatusForTests,
    onAnomaly,
  } = params;

  const isProduction = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const readiness = evaluatePayoutProviderConfig(env);
  const saspayCfg = evaluateSasPayConfig(env);
  const hasSasPayWebhookHeaders = Boolean(
    headers['x-webhook-event'] ||
      headers['X-Webhook-Event'] ||
      ((headers['x-webhook-signature'] || headers['X-Webhook-Signature']) &&
        (headers['x-webhook-timestamp'] || headers['X-Webhook-Timestamp']))
  );
  const hasOtherProviderWebhookHeaders = Boolean(
    headers['wave-signature'] ||
      headers['Wave-Signature'] ||
      headers['x-kkiapay-secret'] ||
      headers['X-Kkiapay-Secret'] ||
      headers['x-callback-token'] ||
      headers['X-Callback-Token'] ||
      headers['x-momo-callback-token'] ||
      headers['X-Momo-Callback-Token']
  );
  const treatAsSasPayWebhook =
    hasSasPayWebhookHeaders ||
    (!hasOtherProviderWebhookHeaders &&
      (readiness.mode === 'saspay' || (saspayCfg.ready && !readiness.ready)));

  if (treatAsSasPayWebhook) {
    if (!saspayCfg.ready) {
      return {
        ok: false,
        status: isProduction ? 503 : 401,
        code: 'SASPAY_NOT_CONFIGURED',
        error:
          saspayCfg.invalidReason ||
          'Configuration SasPay invalide ou absente pour la vérification du webhook.',
      };
    }
  } else if (isProduction && readiness.isSimulated) {
    return {
      ok: false,
      status: 503,
      code: 'SIMULATOR_FORBIDDEN_IN_PRODUCTION',
      error: 'Simulateur Mobile Money interdit en production.',
    };
  }

  const webhookSecret = treatAsSasPayWebhook
    ? saspayCfg.webhookSecret
    : (env.MOBILE_MONEY_WEBHOOK_SECRET || '').trim();

  if (!webhookSecret || webhookSecret.length < 16) {
    return {
      ok: false,
      status: isProduction ? 503 : 401,
      code: 'WEBHOOK_SECRET_MISSING',
      error: 'Secret de vérification webhook Mobile Money absent côté serveur.',
    };
  }

  const sigCheck = verifyOfficialMobileMoneyWebhook({
    configuredMode: treatAsSasPayWebhook ? 'saspay' : readiness.mode,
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
    if (typeof (db as any).collection === 'function') {
      try {
        const hourBucket = Math.floor(nowMs / (60 * 60 * 1000));
        const safeProvider = String(sigCheck.provider || 'unknown').replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || 'unknown';
        const anomId = `anom_wh_sig_${safeProvider}_${hourBucket}`;
        await db.collection('financial_anomalies').doc(anomId).set(
          {
            id: anomId,
            category: 'webhook_security',
            severity: 'high',
            code: 'WEBHOOK_SIGNATURE_INVALID',
            provider: safeProvider,
            hourBucket,
            reason: String(sigCheck.reason || 'signature invalide').slice(0, 200),
            recordedAt: nowMs,
            recordedAtIso: new Date(nowMs).toISOString(),
          },
          { merge: true }
        );
      } catch {
        // Non-fatal persistence
      }
    }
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
  const effectiveWebhookProvider = sigCheck.provider || (treatAsSasPayWebhook ? 'saspay' : readiness.mode);
  const headerEvent = readWebhookHeaderCaseInsensitive(headers, 'x-webhook-event').toLowerCase();
  const bodyEvent = String(
    parsed.event || parsed.type || parsed.eventType || parsed.name || dataObj.event || extracted.eventName || ''
  )
    .trim()
    .toLowerCase();

  if (effectiveWebhookProvider === 'saspay') {
    if (headerEvent && bodyEvent && headerEvent !== bodyEvent) {
      onAnomaly?.(
        'WEBHOOK_EVENT_MISMATCH',
        `Incohérence SasPay X-Webhook-Event (${headerEvent}) != body.event (${bodyEvent})`
      );
      return {
        ok: false,
        status: 400,
        code: 'WEBHOOK_EVENT_MISMATCH',
        provider: effectiveWebhookProvider,
        error: 'Incohérence entre l’en-tête X-Webhook-Event et le champ event du corps JSON.',
      };
    }
    if (!bodyEvent) {
      return {
        ok: false,
        status: 400,
        code: 'MISSING_EVENT_TYPE',
        provider: effectiveWebhookProvider,
        error: 'Type d’événement SasPay absent du corps JSON signé.',
      };
    }
  }

  const eventType = bodyEvent;
  const eventId = String(parsed.eventId || parsed.id || parsed.event_id || '').trim().slice(0, 128);
  const providerReference = String(
    effectiveWebhookProvider === 'saspay'
      ? dataObj.providerReference ||
          extracted.providerTransactionId ||
          dataObj.id ||
          dataObj.transaction_id ||
          dataObj.transactionId ||
          dataObj.reference ||
          extracted.providerReference ||
          parsed.providerReference ||
          parsed.reference ||
          ''
      : dataObj.providerReference ||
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

  // SasPay webhook.test : validation de signature et journalisation dans webhook_events
  if (eventType === 'webhook.test') {
    const dedupKey = eventId || `test_${nowMs}_${sha256Hex(rawText).slice(0, 12)}`;
    const eventDocRef = db.collection(COLLECTIONS.WEBHOOK_EVENTS).doc(getWebhookEventDocId(provider, `test:${dedupKey}`));
    const existingTest = await eventDocRef.get();
    if (!existingTest?.exists) {
      await eventDocRef.set({
        id: eventDocRef.id,
        provider,
        type: 'webhook_test',
        eventType: 'webhook.test',
        eventId: dedupKey,
        providerReference: providerReference || 'webhook.test',
        status: 'test_received',
        processed: true,
        signatureVerified: true,
        timestampSeconds: sigCheck.timestampSeconds || Math.floor(nowMs / 1000),
        processedAt: nowMs,
        createdAt: nowMs,
      });
    }
    return {
      ok: true,
      status: 200,
      duplicate: Boolean(existingTest?.exists),
      code: 'WEBHOOK_TEST_ACKNOWLEDGED',
      type: 'webhook_test',
      eventType: 'webhook.test',
      provider,
      providerReference: providerReference || 'webhook.test',
    };
  }

  // SasPay settlement.* & wallet_transfer.* : accusé de réception idempotent + journalisation
  if (eventType.startsWith('settlement.') || eventType.startsWith('wallet_transfer.')) {
    const isSettlement = eventType.startsWith('settlement.');
    const evtCategory = isSettlement ? 'settlement' : 'wallet_transfer';
    const rawAmountNum = Number(dataObj.amount ?? dataObj.amountFCFA ?? NaN);
    const dedupKey = eventId || `${evtCategory}_${providerReference || sha256Hex(rawText).slice(0, 16)}_${eventType}`;
    const eventDocRef = db.collection(COLLECTIONS.WEBHOOK_EVENTS).doc(getWebhookEventDocId(provider, `${evtCategory}:${dedupKey}`));
    const existingEvt = await eventDocRef.get();
    if (!existingEvt?.exists) {
      await eventDocRef.set({
        id: eventDocRef.id,
        provider,
        type: evtCategory,
        eventType,
        eventId: dedupKey,
        providerReference: providerReference || '',
        ...(Number.isFinite(rawAmountNum) ? { amountFCFA: Math.round(rawAmountNum) } : {}),
        ...(typeof dataObj.currency === 'string' && dataObj.currency.trim()
          ? { currency: dataObj.currency.trim().toUpperCase().slice(0, 8) }
          : {}),
        status: 'acknowledged',
        processed: true,
        signatureVerified: true,
        processedAt: nowMs,
        createdAt: nowMs,
      });
    }
    return {
      ok: true,
      status: 200,
      duplicate: Boolean(existingEvt?.exists),
      code: 'EVENT_ACKNOWLEDGED',
      type: evtCategory,
      eventType,
      provider,
      providerReference: providerReference || undefined,
    };
  }

  // SasPay transaction.created : accusé de réception 200 + journalisation SANS créditer ni marquer payé
  if (eventType === 'transaction.created') {
    const refForLog = extracted.providerTransactionId || providerReference || '';
    const dedupKey = eventId || `tx_created_${refForLog || sha256Hex(rawText).slice(0, 16)}`;
    const eventDocRef = db.collection(COLLECTIONS.WEBHOOK_EVENTS).doc(getWebhookEventDocId(provider, `created:${dedupKey}`));
    try {
      const existingCreated = await eventDocRef.get();
      if (!existingCreated?.exists) {
        await eventDocRef.set({
          id: eventDocRef.id,
          provider,
          type: extracted.topupId ? 'commission_topup' : extracted.orderDocId ? 'order_payment' : 'admin_checkout',
          eventType: 'transaction.created',
          eventId: dedupKey,
          providerReference: refForLog,
          ...(extracted.topupId ? { topupId: extracted.topupId } : {}),
          ...(extracted.orderDocId ? { orderDocId: extracted.orderDocId } : {}),
          ...(typeof extracted.amountFCFA === 'number' ? { amountFCFA: extracted.amountFCFA } : {}),
          ...(extracted.currency ? { currency: extracted.currency } : {}),
          status: 'acknowledged_no_credit',
          processed: false,
          signatureVerified: true,
          processedAt: nowMs,
          createdAt: nowMs,
        });
      }
    } catch {
      // Ne bloque jamais l'accusé de réception transaction.created
    }
    return {
      ok: true,
      status: 200,
      code: 'EVENT_ACKNOWLEDGED_NO_CREDIT',
      eventType: 'transaction.created',
      provider,
      providerReference: refForLog || undefined,
      topupId: extracted.topupId,
    };
  }

  // =========================================================================
  // BRANCH 0: Courier Prepaid Commission Wallet Top-Up (SasPay S2S verified exclusively)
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
      eventType,
      topupId: extracted.topupId,
      topupStatus: verifyRes.topupStatus,
      provider,
      providerReference: extracted.providerTransactionId || providerReference,
      error: verifyRes.error,
    };
  }

  // =========================================================================
  // BRANCH 0B: Standalone Admin SasPay Checkout Session (no linked delivery order)
  // =========================================================================
  const isAdminCheckoutEvent =
    provider === 'saspay' &&
    eventType.startsWith('transaction.') &&
    (extracted.customMetadata?.operationType === 'admin_checkout' ||
      (!extracted.orderDocId && !extracted.topupId && Boolean(extracted.customMetadata?.sessionId || providerReference)));

  if (isAdminCheckoutEvent && providerReference) {
    const metaSessionId =
      typeof extracted.customMetadata?.sessionId === 'string'
        ? extracted.customMetadata.sessionId.trim()
        : '';
    let matchedSessionRef: any = null;
    let matchedSessionData: any = null;

    if (metaSessionId) {
      const candidateRef = db
        .collection(PAYMENT_SESSIONS_COLLECTION)
        .doc(`ps_${metaSessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)}`);
      const snap = await candidateRef.get();
      if (snap?.exists) {
        matchedSessionRef = candidateRef;
        matchedSessionData = snap.data() || {};
      }
    }

    if (!matchedSessionRef) {
      const q = await db
        .collection(PAYMENT_SESSIONS_COLLECTION)
        .where('providerTransactionId', '==', providerReference)
        .limit(1)
        .get();
      if (!q?.empty && q.docs?.[0]) {
        matchedSessionRef = db.collection(PAYMENT_SESSIONS_COLLECTION).doc(q.docs[0].id);
        matchedSessionData = q.docs[0].data() || {};
      }
    }

    if (matchedSessionRef && matchedSessionData?.operationType === 'admin_checkout') {
      const sessionIdValue = String(matchedSessionData.sessionId || '');
      const dedupKey = eventId || `admchk_${providerReference}_${eventType}`;
      const eventDocRef = db.collection(COLLECTIONS.WEBHOOK_EVENTS).doc(getWebhookEventDocId(provider, dedupKey));
      const existingEvt = await eventDocRef.get();
      if (existingEvt?.exists && existingEvt.data()?.processed === true) {
        return {
          ok: true,
          status: 200,
          duplicate: true,
          type: 'admin_checkout',
          eventType,
          sessionId: sessionIdValue,
          provider,
          providerReference,
        };
      }

      if (
        matchedSessionData.providerTransactionId &&
        String(matchedSessionData.providerTransactionId).trim() !== providerReference
      ) {
        onAnomaly?.(
          'ADMIN_CHECKOUT_TX_ID_MISMATCH',
          `Session admin ${sessionIdValue}: txId attendu=${matchedSessionData.providerTransactionId}, reçu=${providerReference}`
        );
        return {
          ok: false,
          status: 409,
          code: 'PROVIDER_TX_ID_MISMATCH',
          type: 'admin_checkout',
          eventType,
          sessionId: sessionIdValue,
          provider,
          providerReference,
          error: 'L’identifiant de transaction fournisseur ne correspond pas à cette session checkout.',
        };
      }

      const verifyRes = await verifySasPayPaymentS2S({
        paymentId: providerReference,
        env,
        httpGet,
        timeoutMs: SASPAY_WEBHOOK_S2S_TIMEOUT_MS,
      });
      if (!verifyRes.verified) {
        return {
          ok: false,
          status: 422,
          code: 'S2S_VERIFICATION_FAILED',
          type: 'admin_checkout',
          eventType,
          provider,
          providerReference,
          error: verifyRes.error || 'Vérification serveur SasPay impossible.',
        };
      }

      if (verifyRes.currency !== 'XOF') {
        return {
          ok: false,
          status: 422,
          code: 'INVALID_CURRENCY',
          type: 'admin_checkout',
          eventType,
          provider,
          providerReference,
          error: `Devise invalide (${verifyRes.currency || 'absente'}). XOF requis.`,
        };
      }

      const expectedAmt = Math.round(Number(matchedSessionData.amountFCFA || 0));
      if (expectedAmt > 0 && (typeof verifyRes.amountFCFA !== 'number' || verifyRes.amountFCFA !== expectedAmt)) {
        return {
          ok: false,
          status: 422,
          code: 'S2S_AMOUNT_MISMATCH',
          type: 'admin_checkout',
          eventType,
          provider,
          providerReference,
          error: 'Montant confirmé par SasPay incohérent avec la session checkout.',
        };
      }

      if (eventType === 'transaction.success' && verifyRes.status !== 'approved') {
        return {
          ok: false,
          status: 422,
          code: 'S2S_STATUS_MISMATCH',
          type: 'admin_checkout',
          eventType,
          sessionId: sessionIdValue,
          provider,
          providerReference,
          error: `Statut S2S SasPay incohérent avec transaction.success (${verifyRes.rawStatus || verifyRes.status || 'inconnu'}).`,
        };
      }
      if (
        (eventType === 'transaction.failed' || eventType === 'transaction.cancelled') &&
        verifyRes.status !== 'failed' &&
        verifyRes.status !== 'cancelled'
      ) {
        return {
          ok: false,
          status: 422,
          code: 'S2S_STATUS_MISMATCH',
          type: 'admin_checkout',
          eventType,
          sessionId: sessionIdValue,
          provider,
          providerReference,
          error: `Statut S2S SasPay incohérent avec ${eventType} (${verifyRes.rawStatus || verifyRes.status || 'inconnu'}).`,
        };
      }

      const newSessionStatus =
        verifyRes.status === 'approved'
          ? 'approved'
          : verifyRes.status === 'cancelled'
            ? 'cancelled'
            : verifyRes.status === 'failed'
              ? 'failed'
              : 'pending';

      return db.runTransaction(async (tx: any) => {
        const [txEventSnap, txSessionSnap] = await Promise.all([
          tx.get(eventDocRef),
          tx.get(matchedSessionRef),
        ]);

        if (txEventSnap?.exists && txEventSnap.data()?.processed === true) {
          return {
            ok: true as const,
            status: 200,
            duplicate: true,
            type: 'admin_checkout' as const,
            eventType,
            sessionId: sessionIdValue,
            provider,
            providerReference,
          };
        }

        if (!txSessionSnap?.exists) {
          return {
            ok: false as const,
            status: 404,
            code: 'SESSION_NOT_FOUND',
            type: 'admin_checkout' as const,
            eventType,
            sessionId: sessionIdValue,
            provider,
            providerReference,
            error: 'Session checkout introuvable.',
          };
        }

        const freshSession = txSessionSnap.data() || {};
        if (
          freshSession.providerTransactionId &&
          String(freshSession.providerTransactionId).trim() !== providerReference
        ) {
          onAnomaly?.(
            'ADMIN_CHECKOUT_TX_ID_MISMATCH',
            `Session admin ${sessionIdValue}: txId attendu=${freshSession.providerTransactionId}, reçu=${providerReference}`
          );
          return {
            ok: false as const,
            status: 409,
            code: 'PROVIDER_TX_ID_MISMATCH',
            type: 'admin_checkout' as const,
            eventType,
            sessionId: sessionIdValue,
            provider,
            providerReference,
            error: 'L’identifiant de transaction fournisseur ne correspond pas à cette session checkout.',
          };
        }

        if (freshSession.status === 'approved') {
          tx.set(eventDocRef, {
            id: eventDocRef.id,
            provider,
            type: 'admin_checkout',
            eventType,
            eventId: dedupKey,
            sessionId: sessionIdValue,
            providerReference,
            amountFCFA: verifyRes.amountFCFA,
            currency: 'XOF',
            status: 'duplicate_terminal',
            processed: true,
            paymentStatus: 'paid',
            signatureVerified: true,
            processedAt: nowMs,
            createdAt: nowMs,
          });
          return {
            ok: true as const,
            status: 200,
            duplicate: true,
            alreadyTerminal: true,
            type: 'admin_checkout' as const,
            eventType,
            sessionId: sessionIdValue,
            paymentStatus: 'paid' as const,
            provider,
            providerReference,
          };
        }

        tx.update(matchedSessionRef, {
          status: newSessionStatus,
          ...(newSessionStatus === 'approved' ? { paidAt: nowMs, paidAtIso: new Date(nowMs).toISOString() } : {}),
          verifiedAt: nowMs,
          webhookReceivedAt: nowMs,
          updatedAt: nowMs,
        });

        tx.set(eventDocRef, {
          id: eventDocRef.id,
          provider,
          type: 'admin_checkout',
          eventType,
          eventId: dedupKey,
          sessionId: sessionIdValue,
          providerReference,
          amountFCFA: verifyRes.amountFCFA,
          currency: 'XOF',
          status: 'processed',
          processed: true,
          paymentStatus: newSessionStatus === 'approved' ? 'paid' : newSessionStatus,
          signatureVerified: true,
          processedAt: nowMs,
          createdAt: nowMs,
        });

        return {
          ok: true as const,
          status: 200,
          duplicate: false,
          type: 'admin_checkout' as const,
          eventType,
          sessionId: sessionIdValue,
          paymentStatus: newSessionStatus === 'approved' ? ('paid' as const) : ('failed' as const),
          provider,
          providerReference,
        };
      });
    }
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

    const normalizePhoneDigitsForCompare = (raw: unknown): string => {
      const digits = String(raw || '').replace(/\D/g, '');
      if (!digits) return '';
      if (digits.startsWith('229') && digits.length >= 11) return digits;
      if (digits.length === 8 || digits.length === 10) return `229${digits}`;
      return digits;
    };

    const persistPayoutAnomalySafe = async (docId: string, payload: Record<string, any>) => {
      if (typeof (db as any).collection !== 'function') return;
      try {
        await db.collection(COLLECTIONS.FINANCIAL_ANOMALIES).doc(docId).set(
          {
            id: docId,
            category: 'payout_reconciliation',
            severity: 'critical',
            source: 'webhook',
            recordedAt: nowMs,
            recordedAtIso: new Date(nowMs).toISOString(),
            ...payload,
          },
          { merge: true }
        );
      } catch {
        // Non-fatal pre-tx anomaly audit persistence
      }
    };

    const payoutCurrency = String(dataObj.currency ?? '').trim().toUpperCase();
    if (payoutCurrency !== 'XOF') {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_CURRENCY',
        error: 'Devise webhook retrait invalide ou absente : XOF requis.',
      };
    }

    const rawWhAmount = dataObj.amountFCFA ?? dataObj.amount ?? dataObj.receive_amount;
    const numericWhAmount = Number(rawWhAmount);
    if (
      rawWhAmount === undefined ||
      rawWhAmount === null ||
      !Number.isFinite(numericWhAmount) ||
      numericWhAmount <= 0
    ) {
      return {
        ok: false,
        status: 422,
        code: 'AMOUNT_MISMATCH',
        error: 'Montant webhook retrait manquant ou invalide.',
      };
    }
    const roundedWhAmount = Math.round(numericWhAmount);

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
      } else {
        const qReq = await db
          .collection(COLLECTIONS.PAYOUT_IDEMPOTENCY)
          .where('providerRequestReference', '==', providerReference)
          .limit(1)
          .get();
        if (!qReq.empty) {
          targetIdemDocId = qReq.docs[0].id;
        }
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

    const dedupSeed = eventId || `${providerReference || targetIdemDocId}:${outcome}`;
    const eventDedupId = getWebhookEventDocId(provider, `payout:${dedupSeed}`);
    const eventRef = db.collection(COLLECTIONS.WEBHOOK_EVENTS).doc(eventDedupId);
    const idemRef = db.collection(COLLECTIONS.PAYOUT_IDEMPOTENCY).doc(targetIdemDocId);

    const idemPreSnap = await idemRef.get();
    if (!idemPreSnap.exists) {
      return {
        ok: false,
        status: 404,
        code: 'PAYOUT_NOT_FOUND',
        error: 'Opération de retrait introuvable dans Firestore.',
      };
    }

    const idemPreData = idemPreSnap.data() || {};
    const storedUid = String(idemPreData.uid || '').trim();
    const storedKey = String(idemPreData.idempotencyKey || '').trim();
    const storedProviderMode = String(idemPreData.providerMode || '').trim().toLowerCase();
    const storedPrimaryRef = String(idemPreData.providerReference || '').trim();
    const storedRequestRef = String(idemPreData.providerRequestReference || '').trim();
    const expectedStoredRef = storedPrimaryRef || storedRequestRef;
    const storedReservedAmount = Math.round(
      Number(idemPreData.reservedAmount ?? idemPreData.amount ?? idemPreData.amountFCFA ?? 0)
    );
    const storedBeneficiaryPhone =
      typeof idemPreData.payoutPhone === 'string' && idemPreData.payoutPhone.trim()
        ? idemPreData.payoutPhone.trim()
        : undefined;

    if (payoutUid && storedUid && payoutUid !== storedUid) {
      await persistPayoutAnomalySafe(`anom_payout_wh_mismatch_${targetIdemDocId}`, {
        code: 'PAYOUT_WEBHOOK_UID_MISMATCH',
        payoutDocId: targetIdemDocId,
        expectedUid: storedUid,
        webhookUid: payoutUid,
        provider,
        providerReference,
      });
      return {
        ok: false,
        status: 422,
        code: 'PAYOUT_WEBHOOK_UID_MISMATCH',
        error: 'Identifiant utilisateur webhook incohérent avec le retrait enregistré.',
      };
    }

    if (payoutKey && storedKey && payoutKey !== storedKey) {
      await persistPayoutAnomalySafe(`anom_payout_wh_mismatch_${targetIdemDocId}`, {
        code: 'PAYOUT_IDEMPOTENCY_KEY_MISMATCH',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        provider,
        providerReference,
      });
      return {
        ok: false,
        status: 422,
        code: 'PAYOUT_IDEMPOTENCY_KEY_MISMATCH',
        error: 'Clé d’idempotence webhook incohérente avec le retrait enregistré.',
      };
    }

    if (storedUid && storedKey && targetIdemDocId !== getPayoutIdempotencyDocId(storedUid, storedKey)) {
      await persistPayoutAnomalySafe(`anom_payout_wh_mismatch_${targetIdemDocId}`, {
        code: 'PAYOUT_DOC_KEY_CORRELATION_MISMATCH',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        provider,
        providerReference,
      });
      return {
        ok: false,
        status: 422,
        code: 'PAYOUT_DOC_KEY_CORRELATION_MISMATCH',
        error: 'Corrélation identifiant retrait / clé d’idempotence invalide.',
      };
    }

    if (!storedProviderMode) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_mismatch_${targetIdemDocId}`, {
        code: 'PAYOUT_PROVIDER_UNKNOWN',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        provider,
        providerReference,
      });
      return {
        ok: false,
        status: 409,
        code: 'PAYOUT_PROVIDER_UNKNOWN',
        error: 'Transition webhook bloquée : prestataire de payout inconnu ou non enregistré sur le retrait.',
      };
    }

    if (provider !== storedProviderMode) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_mismatch_${targetIdemDocId}`, {
        code: 'PAYOUT_PROVIDER_MISMATCH',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        expectedProviderMode: storedProviderMode,
        webhookProviderMode: provider,
        providerReference,
      });
      return {
        ok: false,
        status: 422,
        code: 'PAYOUT_PROVIDER_MISMATCH',
        error: `Prestataire webhook (${provider}) incohérent avec le prestataire enregistré (${storedProviderMode}).`,
      };
    }

    if (!expectedStoredRef || isSimulatedProviderReference(expectedStoredRef)) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_mismatch_${targetIdemDocId}`, {
        code: 'MISSING_PROVIDER_REFERENCE',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
      });
      return {
        ok: false,
        status: 409,
        code: 'MISSING_PROVIDER_REFERENCE',
        error: 'Transition webhook bloquée : aucune référence externe vérifiable enregistrée pour ce retrait.',
      };
    }

    if (!providerReference || isSimulatedProviderReference(providerReference)) {
      await persistPayoutAnomalySafe(`anom_payout_wh_mismatch_${targetIdemDocId}`, {
        code: 'MISSING_PROVIDER_REFERENCE',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        expectedReference: expectedStoredRef,
      });
      return {
        ok: false,
        status: 400,
        code: 'MISSING_PROVIDER_REFERENCE',
        error: 'Référence transactionnelle de retrait manquante ou invalide dans le webhook.',
      };
    }

    const whRefMatchesStored =
      providerReference === expectedStoredRef ||
      (Boolean(storedRequestRef) && providerReference === storedRequestRef) ||
      (Boolean(storedPrimaryRef) && providerReference === storedPrimaryRef);
    if (!whRefMatchesStored) {
      await persistPayoutAnomalySafe(`anom_payout_wh_mismatch_${targetIdemDocId}`, {
        code: 'WEBHOOK_REFERENCE_MISMATCH',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        expectedReference: expectedStoredRef,
        webhookReference: providerReference,
      });
      return {
        ok: false,
        status: 422,
        code: 'WEBHOOK_REFERENCE_MISMATCH',
        error: 'Référence externe du webhook incohérente avec le retrait enregistré.',
      };
    }

    if (roundedWhAmount !== storedReservedAmount) {
      await persistPayoutAnomalySafe(`anom_payout_wh_mismatch_${targetIdemDocId}`, {
        code: 'AMOUNT_MISMATCH',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        providerReference: expectedStoredRef,
        expectedAmountFCFA: storedReservedAmount,
        webhookAmountFCFA: roundedWhAmount,
      });
      return {
        ok: false,
        status: 422,
        code: 'AMOUNT_MISMATCH',
        error: 'Montant webhook retrait incohérent avec le montant réservé.',
      };
    }

    const rawWhBeneficiaryPhone =
      dataObj.payoutPhone ??
      dataObj.recipient_phone ??
      dataObj.mobile ??
      dataObj.phone ??
      dataObj.payee?.partyId;
    if (storedBeneficiaryPhone && typeof rawWhBeneficiaryPhone === 'string' && rawWhBeneficiaryPhone.trim()) {
      const expDigits = normalizePhoneDigitsForCompare(storedBeneficiaryPhone);
      const gotDigits = normalizePhoneDigitsForCompare(rawWhBeneficiaryPhone);
      if (expDigits && gotDigits && expDigits !== gotDigits) {
        await persistPayoutAnomalySafe(`anom_payout_wh_mismatch_${targetIdemDocId}`, {
          code: 'PAYOUT_BENEFICIARY_MISMATCH',
          payoutDocId: targetIdemDocId,
          uid: storedUid,
          providerMode: storedProviderMode,
          providerReference: expectedStoredRef,
        });
        return {
          ok: false,
          status: 422,
          code: 'PAYOUT_BENEFICIARY_MISMATCH',
          error: 'Bénéficiaire du webhook incohérent avec le retrait enregistré.',
        };
      }
    }

    // Phase 1B: Mandatory S2S verification for ALL payout webhooks (including Wave).
    // `requiresS2sVerification: false` must NEVER bypass S2S verification on payout events.
    const payoutBaseUrl = (env.MOBILE_MONEY_API_BASE_URL || '').trim();
    const payoutApiKey = (env.MOBILE_MONEY_API_KEY || '').trim();
    const isTestRuntime =
      String(process.env.NODE_ENV || '').trim().toLowerCase() === 'test' &&
      typeof verifyPayoutStatusForTests === 'function';

    if (!isTestRuntime && (!payoutBaseUrl || !payoutApiKey)) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_unavailable_${targetIdemDocId}`, {
        code: 'S2S_VERIFICATION_UNAVAILABLE',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        providerReference: expectedStoredRef,
        webhookOutcome: outcome,
        eventId: eventId || '',
      });
      onAnomaly?.(
        'S2S_VERIFICATION_UNAVAILABLE',
        `Webhook payout (${storedProviderMode}/${outcome}) bloqué : identifiants S2S absents sur ${targetIdemDocId}`
      );
      return {
        ok: false,
        status: 503,
        code: 'S2S_VERIFICATION_UNAVAILABLE',
        error: `Vérification serveur-à-serveur PSP obligatoire pour les retraits ${storedProviderMode} non configurée.`,
      };
    }

    const s2s = isTestRuntime
      ? await verifyPayoutStatusForTests!({
          mode: storedProviderMode,
          baseUrl: payoutBaseUrl,
          apiKey: payoutApiKey,
          providerReference: expectedStoredRef,
        })
      : await verifyTransactionWithMobileMoneyApi({
          mode: storedProviderMode,
          baseUrl: payoutBaseUrl,
          apiKey: payoutApiKey,
          providerReference: expectedStoredRef,
          resourceType: 'payout',
          env,
          httpGet,
          httpPost,
        });

    if (!s2s.verified) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_conflict_${targetIdemDocId}`, {
        code: s2s.code || 'S2S_VERIFICATION_FAILED',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        providerReference: expectedStoredRef,
        webhookOutcome: outcome,
        eventId: eventId || '',
      });
      return {
        ok: false,
        status: 422,
        code: 'S2S_VERIFICATION_FAILED',
        error: s2s.error || 'Échec de vérification S2S du retrait auprès du PSP.',
      };
    }

    if (s2s.providerMode && s2s.providerMode.trim().toLowerCase() !== storedProviderMode) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_mismatch_${targetIdemDocId}`, {
        code: 'PAYOUT_S2S_PROVIDER_MISMATCH',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        returnedProviderMode: s2s.providerMode,
        providerReference: expectedStoredRef,
      });
      return {
        ok: false,
        status: 422,
        code: 'PAYOUT_S2S_PROVIDER_MISMATCH',
        error: 'Prestataire retourné par la vérification S2S incohérent avec le retrait.',
      };
    }

    const s2sReturnedRef = typeof s2s.providerReference === 'string' ? s2s.providerReference.trim() : '';
    if (!s2sReturnedRef || isSimulatedProviderReference(s2sReturnedRef)) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_mismatch_${targetIdemDocId}`, {
        code: 'PAYOUT_S2S_MISSING_REFERENCE',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        expectedReference: expectedStoredRef,
      });
      return {
        ok: false,
        status: 422,
        code: 'PAYOUT_S2S_MISSING_REFERENCE',
        error: 'Référence transactionnelle absente ou invalide dans la réponse S2S du PSP.',
      };
    }

    const s2sRefMatchesStored =
      s2sReturnedRef === expectedStoredRef ||
      (Boolean(storedRequestRef) && s2sReturnedRef === storedRequestRef) ||
      (Boolean(storedPrimaryRef) && s2sReturnedRef === storedPrimaryRef);
    if (!s2sRefMatchesStored) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_mismatch_${targetIdemDocId}`, {
        code: 'PAYOUT_S2S_REFERENCE_MISMATCH',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        expectedReference: expectedStoredRef,
        returnedReference: s2sReturnedRef,
      });
      return {
        ok: false,
        status: 422,
        code: 'PAYOUT_S2S_REFERENCE_MISMATCH',
        error: 'Référence externe retournée par le PSP incohérente avec celle enregistrée.',
      };
    }

    if (String(s2s.currency || '').trim().toUpperCase() !== 'XOF') {
      await persistPayoutAnomalySafe(`anom_payout_s2s_mismatch_${targetIdemDocId}`, {
        code: 'S2S_CURRENCY_MISMATCH',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        providerReference: expectedStoredRef,
        returnedCurrency: s2s.currency || '',
      });
      return {
        ok: false,
        status: 422,
        code: 'S2S_CURRENCY_MISMATCH',
        error: `Devise PSP divergente (${s2s.currency || 'absente'}) : XOF requis.`,
      };
    }

    if (typeof s2s.amountFCFA !== 'number' || !Number.isFinite(s2s.amountFCFA)) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_mismatch_${targetIdemDocId}`, {
        code: 'S2S_AMOUNT_MISSING',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        providerReference: expectedStoredRef,
      });
      return {
        ok: false,
        status: 422,
        code: 'S2S_AMOUNT_MISSING',
        error: 'Montant S2S manquant ou invalide pour le retrait.',
      };
    }

    const s2sRoundedAmount = Math.round(s2s.amountFCFA);
    if (s2sRoundedAmount !== storedReservedAmount || s2sRoundedAmount !== roundedWhAmount) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_mismatch_${targetIdemDocId}`, {
        code: 'S2S_AMOUNT_MISMATCH',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        providerMode: storedProviderMode,
        providerReference: expectedStoredRef,
        expectedAmountFCFA: storedReservedAmount,
        webhookAmountFCFA: roundedWhAmount,
        s2sAmountFCFA: s2sRoundedAmount,
      });
      return {
        ok: false,
        status: 422,
        code: 'S2S_AMOUNT_MISMATCH',
        error: 'Montant confirmé par le PSP incohérent avec le retrait ou le webhook.',
      };
    }

    if (storedBeneficiaryPhone && s2s.beneficiaryPhone) {
      const expDigits = normalizePhoneDigitsForCompare(storedBeneficiaryPhone);
      const gotDigits = normalizePhoneDigitsForCompare(s2s.beneficiaryPhone);
      if (expDigits && gotDigits && expDigits !== gotDigits) {
        await persistPayoutAnomalySafe(`anom_payout_s2s_mismatch_${targetIdemDocId}`, {
          code: 'PAYOUT_S2S_BENEFICIARY_MISMATCH',
          payoutDocId: targetIdemDocId,
          uid: storedUid,
          providerMode: storedProviderMode,
          providerReference: expectedStoredRef,
        });
        return {
          ok: false,
          status: 422,
          code: 'PAYOUT_S2S_BENEFICIARY_MISMATCH',
          error: 'Bénéficiaire retourné par le PSP incohérent avec le retrait enregistré.',
        };
      }
    }

    if (s2s.status === 'pending' || s2s.status === 'unknown') {
      await persistPayoutAnomalySafe(`anom_payout_s2s_conflict_${targetIdemDocId}`, {
        code: 'WEBHOOK_S2S_STATUS_CONFLICT',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        provider: storedProviderMode,
        providerReference: expectedStoredRef,
        webhookOutcome: outcome,
        s2sStatus: s2s.status,
        ...(s2s.rawStatus ? { s2sRawStatus: s2s.rawStatus } : {}),
        eventId: eventId || '',
      });
      onAnomaly?.(
        'WEBHOOK_S2S_STATUS_CONFLICT',
        `Webhook payout (${outcome}) non confirmé par S2S (${s2s.status}) sur ${targetIdemDocId}`
      );
      return {
        ok: false,
        status: 422,
        code: 'S2S_STATUS_UNCONFIRMED',
        error: `Le PSP indique un statut de retrait non définitif (${s2s.status}).`,
      };
    }

    if (outcome === 'succeeded' && s2s.status !== 'paid') {
      await persistPayoutAnomalySafe(`anom_payout_s2s_conflict_${targetIdemDocId}`, {
        code: 'WEBHOOK_S2S_STATUS_CONFLICT',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        provider: storedProviderMode,
        providerReference: expectedStoredRef,
        webhookOutcome: outcome,
        s2sStatus: s2s.status,
        ...(s2s.rawStatus ? { s2sRawStatus: s2s.rawStatus } : {}),
        eventId: eventId || '',
      });
      onAnomaly?.(
        'WEBHOOK_S2S_STATUS_CONFLICT',
        `Contradiction webhook succeeded vs S2S ${s2s.status} sur ${targetIdemDocId}`
      );
      return {
        ok: false,
        status: 422,
        code: 'S2S_STATUS_NOT_PAID',
        error: `Le PSP indique un statut de retrait non confirmé (${s2s.status || 'inconnu'}).`,
      };
    }

    if (outcome === 'failed' && (s2s.status !== 'failed' || s2s.definitiveFailure !== true)) {
      await persistPayoutAnomalySafe(`anom_payout_s2s_conflict_${targetIdemDocId}`, {
        code: 'WEBHOOK_S2S_STATUS_CONFLICT',
        payoutDocId: targetIdemDocId,
        uid: storedUid,
        provider: storedProviderMode,
        providerReference: expectedStoredRef,
        webhookOutcome: outcome,
        s2sStatus: s2s.status,
        definitiveFailure: s2s.definitiveFailure === true,
        ...(s2s.rawStatus ? { s2sRawStatus: s2s.rawStatus } : {}),
        eventId: eventId || '',
      });
      onAnomaly?.(
        'WEBHOOK_S2S_STATUS_CONFLICT',
        `Contradiction webhook failed vs S2S ${s2s.status} (definitive=${String(s2s.definitiveFailure)}) sur ${targetIdemDocId}`
      );
      return {
        ok: false,
        status: 422,
        code: 'S2S_STATUS_NOT_FAILED',
        error: `Le PSP ne confirme pas un échec définitif de retrait (${s2s.rawStatus || s2s.status || 'inconnu'}).`,
      };
    }

    const lateSuccessAnomId = `anom_late_success_${targetIdemDocId}`;
    const lateFailureAnomId = `anom_late_failure_${targetIdemDocId}`;
    const lateSuccessAnomRef = db.collection(COLLECTIONS.FINANCIAL_ANOMALIES).doc(lateSuccessAnomId);
    const lateFailureAnomRef = db.collection(COLLECTIONS.FINANCIAL_ANOMALIES).doc(lateFailureAnomId);
    const legacyRegAnomRef = db.collection(COLLECTIONS.FINANCIAL_ANOMALIES).doc(`anom_payout_${targetIdemDocId}`);

    const txResult = await db.runTransaction(async (tx) => {
      const revId = `wrev_${targetIdemDocId}`.slice(0, 90);
      const legacyRevRef = db.collection(COLLECTIONS.WALLET_TRANSACTIONS).doc(revId);
      const vendorRevRef = db.collection(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS).doc(revId);
      const courierRevRef = db.collection(FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS).doc(revId);

      const [
        eventSnap,
        idemSnap,
        lateSuccessAnomSnap,
        lateFailureAnomSnap,
      ] = await Promise.all([
        tx.get(eventRef),
        tx.get(idemRef),
        tx.get(lateSuccessAnomRef),
        tx.get(lateFailureAnomRef),
      ]);

      if (eventSnap.exists) {
        const existingEvt = eventSnap.data() || {};
        if (existingEvt.status === 'contradiction_terminal') {
          const existingCode =
            existingEvt.anomalyCode === 'LATE_SUCCESS_AFTER_COMPENSATION' ||
            existingEvt.anomalyCode === 'LATE_FAILURE_AFTER_COMMIT'
              ? existingEvt.anomalyCode
              : idemSnap.data()?.status === 'failed'
                ? 'LATE_SUCCESS_AFTER_COMPENSATION'
                : 'LATE_FAILURE_AFTER_COMMIT';
          const isLateSucc = existingCode === 'LATE_SUCCESS_AFTER_COMPENSATION';
          const repairRef = isLateSucc ? lateSuccessAnomRef : lateFailureAnomRef;
          const repairSnap = isLateSucc ? lateSuccessAnomSnap : lateFailureAnomSnap;
          if (!repairSnap.exists) {
            const existingIdem = idemSnap.data() || {};
            tx.set(
              repairRef,
              {
                id: isLateSucc ? lateSuccessAnomId : lateFailureAnomId,
                category: 'payout_reconciliation',
                severity: 'critical',
                code: existingCode,
                source: 'webhook_replay_recovery',
                payoutDocId: targetIdemDocId,
                uid: String(existingIdem.uid || storedUid),
                walletType: String(existingIdem.walletType || ''),
                provider: storedProviderMode,
                providerReference: expectedStoredRef,
                reservedAmountFCFA: Math.round(Number(existingIdem.reservedAmount ?? existingIdem.amount ?? storedReservedAmount)),
                webhookAmountFCFA: roundedWhAmount,
                previousStatus: existingIdem.status || (isLateSucc ? 'failed' : 'committed'),
                webhookOutcome: outcome,
                eventId: dedupSeed,
                detectedAt: nowMs,
                detectedAtIso: new Date(nowMs).toISOString(),
              },
              { merge: true }
            );
          }
        }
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
      const reservedAmount = Math.round(
        Number(idemData.reservedAmount ?? idemData.amount ?? idemData.amountFCFA ?? 0)
      );

      // Re-verify all correlation invariants inside transaction against freshly read idemData
      const txProviderMode = String(idemData.providerMode || '').trim().toLowerCase();
      const txPrimaryRef = String(idemData.providerReference || '').trim();
      const txRequestRef = String(idemData.providerRequestReference || '').trim();
      const txStoredRef = txPrimaryRef || txRequestRef;
      const txKey = String(idemData.idempotencyKey || '').trim();

      if (
        targetUid !== storedUid ||
        txProviderMode !== storedProviderMode ||
        txStoredRef !== expectedStoredRef ||
        (storedKey && txKey !== storedKey) ||
        reservedAmount !== s2sRoundedAmount ||
        roundedWhAmount !== reservedAmount
      ) {
        return {
          ok: false as const,
          status: 409,
          code: 'PAYOUT_STATE_CHANGED_DURING_S2S',
          error: 'Données du retrait modifiées pendant la vérification S2S. Transition annulée.',
        };
      }

      if (idemData.status === 'committed' || idemData.status === 'failed') {
        const isLateSuccessAfterCompensation =
          idemData.status === 'failed' && outcome === 'succeeded';
        const isLateFailureAfterCommit =
          idemData.status === 'committed' && outcome === 'failed';
        const contradictionCode = isLateSuccessAfterCompensation
          ? 'LATE_SUCCESS_AFTER_COMPENSATION'
          : isLateFailureAfterCommit
            ? 'LATE_FAILURE_AFTER_COMMIT'
            : undefined;

        tx.set(eventRef, {
          id: eventDedupId,
          provider,
          type: 'payout',
          eventType,
          eventId: dedupSeed,
          providerReference: expectedStoredRef,
          payoutDocId: targetIdemDocId,
          status: contradictionCode ? 'contradiction_terminal' : 'duplicate_terminal',
          ...(contradictionCode ? { anomalyCode: contradictionCode } : {}),
          processedAt: nowMs,
        });

        if (contradictionCode) {
          const anomDocId =
            contradictionCode === 'LATE_SUCCESS_AFTER_COMPENSATION'
              ? lateSuccessAnomId
              : lateFailureAnomId;
          const anomRef =
            contradictionCode === 'LATE_SUCCESS_AFTER_COMPENSATION'
              ? lateSuccessAnomRef
              : lateFailureAnomRef;
          // Atomic write of eventRef + financial_anomalies inside the SAME transaction:
          // if writing financial_anomalies fails, eventRef is NOT marked processed!
          tx.set(
            anomRef,
            {
              id: anomDocId,
              category: 'payout_reconciliation',
              severity: 'critical',
              code: contradictionCode,
              source: 'webhook',
              payoutDocId: targetIdemDocId,
              uid: targetUid,
              walletType: String(idemData.walletType || ''),
              provider: storedProviderMode,
              providerReference: expectedStoredRef,
              reservedAmountFCFA: reservedAmount,
              webhookAmountFCFA: roundedWhAmount,
              previousStatus: idemData.status,
              webhookOutcome: outcome,
              eventId: dedupSeed,
              detectedAt: nowMs,
              detectedAtIso: new Date(nowMs).toISOString(),
            },
            { merge: true }
          );
        }

        return {
          ok: true as const,
          status: 200,
          duplicate: true,
          alreadyTerminal: true,
          payoutStatus: idemData.status,
          contradictionCode,
        };
      }

      const userRef = db.collection(COLLECTIONS.USERS).doc(targetUid);
      const userLockRef = db.collection(COLLECTIONS.PAYOUT_USER_LOCKS).doc(targetUid);
      const wtxId = `wtx_${targetIdemDocId}`;
      const legacyWtxRef = db.collection(COLLECTIONS.WALLET_TRANSACTIONS).doc(wtxId);
      const vendorWtxRef = db.collection(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS).doc(wtxId);
      const courierWtxRef = db.collection(FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS).doc(wtxId);
      const [
        userSnap,
        userLockSnap,
        legacyWtxSnap,
        vendorWtxSnap,
        courierWtxSnap,
        legacyRevSnap,
        vendorRevSnap,
        courierRevSnap,
      ] = await Promise.all([
        tx.get(userRef),
        tx.get(userLockRef),
        tx.get(legacyWtxRef),
        tx.get(vendorWtxRef),
        tx.get(courierWtxRef),
        tx.get(legacyRevRef),
        tx.get(vendorRevRef),
        tx.get(courierRevRef),
      ]);

      // Enforce valid state transition before resolving wallet compartment / ledger collection.
      if (outcome === 'succeeded' && idemData.status !== 'processing' && idemData.status !== 'uncertain') {
        return {
          ok: false as const,
          status: 409,
          code: 'INVALID_PAYOUT_STATE',
          error: `Impossible de valider un retrait dans l'état "${String(idemData.status || 'inconnu')}".`,
        };
      }

      // Resolve wallet compartment strictly (NEW-04 + NEW-09)
      const rawWalletType = idemData.walletType;
      const legacyDecision = evaluateLegacyPayoutFallback({
        rawWalletType,
        idemData,
        legacyWtxExists: legacyWtxSnap.exists,
        legacyWtxData: legacyWtxSnap.exists ? legacyWtxSnap.data() : null,
      });

      if (!legacyDecision.allowed) {
        onAnomaly?.(
          legacyDecision.anomalyType,
          `Reconciliation payout ${targetIdemDocId} refusée (${legacyDecision.code}) : ${legacyDecision.error}`
        );
        tx.set(
          legacyRegAnomRef,
          {
            id: `anom_payout_${targetIdemDocId}`,
            category: 'payout_reconciliation',
            code: legacyDecision.code || 'AMBIGUOUS_LEGACY_PAYOUT',
            payoutDocId: targetIdemDocId,
            provider: storedProviderMode,
            providerReference: expectedStoredRef,
            source: 'webhook',
            error: legacyDecision.error,
            requiresAdminRegularization: true,
            regularizationProcedure: legacyDecision.regularizationProcedure || LEGACY_PAYOUT_REGULARIZATION_PROCEDURE,
            recordedAt: nowMs,
            recordedAtIso: new Date(nowMs).toISOString(),
          },
          { merge: true }
        );
        return {
          ok: false as const,
          status: 409,
          code: legacyDecision.code,
          requiresAdminRegularization: true as const,
          regularizationProcedure: legacyDecision.regularizationProcedure,
          error: legacyDecision.error,
        };
      }

      const resolvedWalletType = legacyDecision.walletType;
      const isVerifiableLegacyFallback = legacyDecision.isLegacy;

      const targetBalanceField =
        resolvedWalletType === 'vendor'
          ? 'vendorWalletBalanceFCFA'
          : resolvedWalletType === 'courier'
            ? 'courierWalletBalanceFCFA'
            : 'walletBalanceFCFA';
      const targetLedgerCollection =
        resolvedWalletType === 'vendor'
          ? FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS
          : resolvedWalletType === 'courier'
            ? FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS
            : COLLECTIONS.WALLET_TRANSACTIONS;
      const targetWtxRef =
        resolvedWalletType === 'vendor'
          ? vendorWtxRef
          : resolvedWalletType === 'courier'
            ? courierWtxRef
            : legacyWtxRef;
      const targetWtxSnap =
        resolvedWalletType === 'vendor'
          ? vendorWtxSnap
          : resolvedWalletType === 'courier'
            ? courierWtxSnap
            : legacyWtxSnap;
      const targetRevSnap =
        resolvedWalletType === 'vendor'
          ? vendorRevSnap
          : resolvedWalletType === 'courier'
            ? courierRevSnap
            : legacyRevSnap;

      const legacyAuditMeta = isVerifiableLegacyFallback
        ? {
            legacyFallbackUsed: true,
            legacyFallbackReason: legacyDecision.legacyReason || 'verified_legacy_wtx_exists',
          }
        : {};

      if (outcome === 'succeeded') {
        const finalRef = expectedStoredRef;
        tx.update(idemRef, {
          status: 'committed',
          providerMode: storedProviderMode,
          providerReference: finalRef,
          providerStatus: 'succeeded',
          providerStatusCheckedAt: nowMs,
          providerStatusSource: 'webhook_plus_s2s',
          reconciledLedgerCollection: targetLedgerCollection,
          processingExpiresAt: 0,
          webhookReconciledAt: nowMs,
          committedAt: nowMs,
          updatedAt: nowMs,
          ...legacyAuditMeta,
        });
        if (targetWtxSnap.exists) {
          tx.update(targetWtxRef, {
            status: 'committed',
            providerReference: finalRef,
            webhookReconciledAt: nowMs,
            updatedAt: nowMs,
            ...legacyAuditMeta,
          });
        }
        if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === targetIdemDocId) {
          tx.delete(userLockRef);
        }
        tx.set(eventRef, {
          id: eventDedupId,
          provider: storedProviderMode,
          type: 'payout',
          eventType,
          eventId: dedupSeed,
          providerReference: finalRef,
          payoutDocId: targetIdemDocId,
          walletType: resolvedWalletType,
          ledgerCollection: targetLedgerCollection,
          status: 'processed',
          processedAt: nowMs,
          ...legacyAuditMeta,
        });
        return { ok: true as const, status: 200, duplicate: false, payoutStatus: 'committed' as const };
      }

      // outcome === 'failed': restore balance only if it was debited ('processing' or 'uncertain')
      const wasDebited = idemData.status === 'processing' || idemData.status === 'uncertain';
      if (wasDebited && isVerifiableLegacyFallback && userSnap.exists && userSnap.data()?.legacyWalletFrozen === true) {
        onAnomaly?.(
          'PAYOUT_WEBHOOK_LEGACY_FROZEN',
          `Échec webhook sur retrait legacy ${targetIdemDocId} alors que walletBalanceFCFA est gelé : revue manuelle requise.`
        );
        tx.set(
          legacyRegAnomRef,
          {
            id: `anom_payout_${targetIdemDocId}`,
            category: 'payout_reconciliation',
            code: 'LEGACY_WALLET_FROZEN',
            payoutDocId: targetIdemDocId,
            provider: storedProviderMode,
            providerReference: expectedStoredRef,
            source: 'webhook',
            error: 'Ancien solde portefeuille gelé : la restitution d’un retrait historique échoué nécessite une régularisation administrative contrôlée.',
            requiresAdminRegularization: true,
            regularizationProcedure: LEGACY_PAYOUT_REGULARIZATION_PROCEDURE,
            recordedAt: nowMs,
            recordedAtIso: new Date(nowMs).toISOString(),
          },
          { merge: true }
        );
        return {
          ok: false as const,
          status: 409,
          code: 'LEGACY_WALLET_FROZEN',
          requiresAdminRegularization: true as const,
          regularizationProcedure: LEGACY_PAYOUT_REGULARIZATION_PROCEDURE,
          error: 'Ancien solde portefeuille gelé : la restitution d’un retrait historique échoué nécessite une régularisation administrative contrôlée.',
        };
      }

      if (wasDebited && targetRevSnap.exists) {
        return {
          ok: false as const,
          status: 409,
          code: 'PAYOUT_REVERSAL_ALREADY_EXISTS',
          error: 'Une contre-passation existe déjà pour ce retrait. Compensation bloquée.',
        };
      }

      let restoredBalance: number | undefined;
      if (wasDebited && userSnap.exists) {
        const currentBal = Number(userSnap.data()?.[targetBalanceField] ?? 0);
        restoredBalance = currentBal + reservedAmount;
        tx.update(userRef, {
          [targetBalanceField]: restoredBalance,
          updatedAt: nowMs,
        });
      }

      tx.update(idemRef, {
        status: 'failed',
        providerMode: storedProviderMode,
        providerReference: expectedStoredRef,
        providerStatus: 'failed',
        providerStatusCheckedAt: nowMs,
        providerStatusSource: 'webhook_plus_s2s',
        reconciledLedgerCollection: targetLedgerCollection,
        processingExpiresAt: 0,
        failedAt: nowMs,
        webhookReconciledAt: nowMs,
        providerError: String(dataObj.reason || dataObj.error || 'WEBHOOK_PAYOUT_FAILED').slice(0, 200),
        updatedAt: nowMs,
        ...legacyAuditMeta,
      });
      // Append-only reversal ledger entry (never mutate original debit entry in place)
      if (wasDebited) {
        tx.set(db.collection(targetLedgerCollection).doc(revId), {
          id: revId,
          uid: String(idemData.uid || ''),
          walletType: resolvedWalletType,
          idempotencyDocId: targetIdemDocId,
          type: 'payout_reversal_credit',
          direction: 'credit',
          status: 'committed',
          amountFCFA: reservedAmount,
          currency: 'XOF',
          relatedPayoutDocId: targetIdemDocId,
          ...(typeof restoredBalance === 'number' ? { balanceAfter: restoredBalance } : {}),
          provider: storedProviderMode,
          providerReference: expectedStoredRef,
          note: 'Webhook PSP + S2S : échec définitif du virement — contre-passation créditée (journal append-only)',
          createdAt: nowMs,
          updatedAt: nowMs,
          ...legacyAuditMeta,
        });
      }
      if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === targetIdemDocId) {
        tx.delete(userLockRef);
      }
      tx.set(eventRef, {
        id: eventDedupId,
        provider: storedProviderMode,
        type: 'payout',
        eventType,
        eventId: dedupSeed,
        providerReference: expectedStoredRef,
        payoutDocId: targetIdemDocId,
        walletType: resolvedWalletType,
        ledgerCollection: targetLedgerCollection,
        status: 'processed',
        processedAt: nowMs,
        ...legacyAuditMeta,
      });
      return { ok: true as const, status: 200, duplicate: false, payoutStatus: 'failed' as const };
    });

    if (txResult.ok && 'contradictionCode' in txResult && txResult.contradictionCode) {
      onAnomaly?.(
        txResult.contradictionCode,
        `Contradiction webhook tardif (${txResult.contradictionCode}) sur retrait ${targetIdemDocId} (${storedProviderMode})`
      );
    }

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

  const currency = String(dataObj.currency || parsed.currency || '').trim().toUpperCase();
  const hasBodyCurrency = currency.length > 0;
  const allowMissingFieldsForSasPayFailure = provider === 'saspay' && outcome === 'failed';

  if (hasBodyCurrency ? currency !== 'XOF' : !allowMissingFieldsForSasPayFailure) {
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

  const rawAmountField = dataObj.amountFCFA ?? dataObj.amount ?? parsed.amountFCFA ?? parsed.amount;
  const hasBodyAmount =
    rawAmountField !== undefined && rawAmountField !== null && String(rawAmountField).trim() !== '';
  const rawAmount = hasBodyAmount ? Number(rawAmountField) : NaN;
  const bodyAmountValid =
    hasBodyAmount &&
    Number.isFinite(rawAmount) &&
    Number.isInteger(rawAmount) &&
    rawAmount > 0 &&
    rawAmount <= 50_000_000;

  if (hasBodyAmount ? !bodyAmountValid : !allowMissingFieldsForSasPayFailure) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_AMOUNT',
      error: 'Montant de transaction webhook invalide.',
    };
  }

  const dedupSeed = eventId || `${providerReference}:${outcome}:${cleanOrderDocId}`;
  const eventDedupId = getWebhookEventDocId(provider, dedupSeed);
  const paymentDocId = getPaymentDocId(provider, providerReference);

  const eventRef = db.collection(COLLECTIONS.WEBHOOK_EVENTS).doc(eventDedupId);
  const paymentRef = db.collection(COLLECTIONS.PAYMENTS).doc(paymentDocId);
  const deliveryRef = db.collection(COLLECTIONS.DELIVERIES).doc(cleanOrderDocId);
  const escrowRef = db.collection(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER).doc(`esc_${cleanOrderDocId}`);
  const settlementRef = db.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING).doc(`stl_ord_${cleanOrderDocId}`);

  // Fast-path dedup before calling external S2S API (authoritative check remains inside db.runTransaction)
  const fastEventSnap = await eventRef.get();
  if (fastEventSnap?.exists) {
    return {
      ok: true,
      status: 200,
      duplicate: true,
      orderDocId: cleanOrderDocId,
      paymentId: paymentDocId,
      paymentStatus: outcome,
      provider,
      providerReference,
    };
  }

  let certifiedAmountFCFA = rawAmount;

  if (provider === 'saspay') {
    const saspayVerify = await verifySasPayPaymentS2S({
      paymentId: providerReference,
      env,
      httpGet,
      timeoutMs: SASPAY_WEBHOOK_S2S_TIMEOUT_MS,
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
      !Number.isInteger(saspayVerify.amountFCFA) ||
      saspayVerify.amountFCFA <= 0 ||
      saspayVerify.amountFCFA > 50_000_000 ||
      (hasBodyAmount && saspayVerify.amountFCFA !== rawAmount)
    ) {
      onAnomaly?.(
        'PAYMENT_S2S_AMOUNT_MISMATCH',
        `Montant S2S SasPay (${saspayVerify.amountFCFA}) != webhook (${hasBodyAmount ? rawAmount : 'ABSENT'}) sur ${cleanOrderDocId}`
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
    if (
      outcome === 'failed' &&
      saspayVerify.status !== 'failed' &&
      saspayVerify.status !== 'cancelled'
    ) {
      onAnomaly?.(
        'PAYMENT_S2S_STATUS_MISMATCH',
        `Webhook ${eventType || rawStatus} contredit par S2S SasPay (${saspayVerify.rawStatus || saspayVerify.status || 'inconnu'}) sur ${cleanOrderDocId}`
      );
      return {
        ok: false,
        status: 422,
        code: 'S2S_STATUS_MISMATCH',
        error: `SasPay indique un statut incompatible avec un échec (${saspayVerify.rawStatus || saspayVerify.status || 'inconnu'}).`,
      };
    }
    certifiedAmountFCFA = saspayVerify.amountFCFA;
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

  const txResult = await db.runTransaction(async (tx) => {
    const [eventSnap, paymentSnap, deliverySnap, escrowSnap, settlementSnap] = await Promise.all([
      tx.get(eventRef),
      tx.get(paymentRef),
      tx.get(deliveryRef),
      tx.get(escrowRef),
      tx.get(settlementRef),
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
      if (existingPay.status === 'paid' && outcome === 'failed') {
        tx.set(eventRef, {
          id: eventDedupId,
          provider,
          type: 'order_payment',
          eventType,
          eventId: dedupSeed,
          providerReference,
          orderDocId: cleanOrderDocId,
          paymentId: paymentDocId,
          status: 'duplicate_terminal',
          processedAt: nowMs,
        });
        return {
          ok: true as const,
          status: 200,
          duplicate: true,
          alreadyTerminal: true,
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
    const paymentBreakdown = resolveOrderPaymentBreakdown(deliveryData);
    if (!paymentBreakdown.requiresOnlinePayment) {
      return {
        ok: false as const,
        status: 409,
        code: 'PAYMENT_MODE_NOT_ONLINE',
        error: 'Cette commande est réglée main à main (Option 1).',
      };
    }
    const expectedAmount = paymentBreakdown.onlinePayableFCFA;

    if (!Number.isFinite(expectedAmount) || expectedAmount <= 0 || certifiedAmountFCFA !== expectedAmount) {
      onAnomaly?.(
        'PAYMENT_AMOUNT_MISMATCH',
        `Montant certifié (${certifiedAmountFCFA} FCFA) != attendu (${expectedAmount} FCFA) sur ${cleanOrderDocId}`
      );
      return {
        ok: false as const,
        status: 422,
        code: 'AMOUNT_MISMATCH',
        error: `Montant encaissé (${certifiedAmountFCFA} FCFA) différent du montant certifié de la commande (${expectedAmount} FCFA).`,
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
      amountFCFA: certifiedAmountFCFA,
      currency: 'XOF',
      status: outcome,
      verifiedByWebhook: true,
      verifiedAt: nowMs,
      verifiedAtIso: nowIso,
      createdAt: paymentSnap.exists ? paymentSnap.data()?.createdAt || nowMs : nowMs,
      updatedAt: nowMs,
    });

    if (outcome === 'paid') {
      const stagedMode =
        paymentBreakdown.normalizedMode === 'delivery_fee_online' ? 'delivery_fee_online' : 'full_online';
      stageOrderEscrowAndSettlementPending({
        tx,
        db,
        orderDocId: cleanOrderDocId,
        orderDisplayId: String(deliveryData.id || `#${cleanOrderDocId}`),
        merchantId: String(deliveryData.merchantId || ''),
        customerPaymentMode: stagedMode,
        paidAmountFCFA: certifiedAmountFCFA,
        productAmountFCFA: stagedMode === 'full_online' ? paymentBreakdown.itemValueCOD : 0,
        deliveryFeeFCFA: paymentBreakdown.deliveryFeeFCFA,
        paymentId: paymentDocId,
        provider,
        providerReference,
        nowMs,
        nowIso,
        escrowExists: Boolean(escrowSnap?.exists),
        settlementExists: Boolean(settlementSnap?.exists),
      });
      tx.update(deliveryRef, {
        paymentStatus: 'paid',
        paidAt: nowMs,
        paidAtIso: nowIso,
        paidAmountFCFA: certifiedAmountFCFA,
        onlinePayableFCFA: expectedAmount,
        cashToCollectByCourierFCFA: 0,
        productPaidExternally: paymentBreakdown.productPaidExternally,
        paymentCurrency: 'XOF',
        paymentProvider: provider,
        paymentProviderRef: providerReference,
        paymentId: paymentDocId,
        escrowStatus: stagedMode === 'full_online' ? 'pending_pod' : 'not_applicable',
        settlementStatus: 'unsettled',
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
          message: `Encaissement certifié de ${certifiedAmountFCFA.toLocaleString('fr-FR')} FCFA via ${provider.toUpperCase()} (Réf : ${providerReference}).`,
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
  const saspayCfg = evaluateSasPayConfig(env);
  const useSasPayPayin = saspayCfg.ready && !readiness.liveConfigured;
  const activePayinProvider = useSasPayPayin ? 'saspay' : readiness.mode;

  if (!saspayCfg.ready && !readiness.liveConfigured) {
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

  const s2s = useSasPayPayin
    ? await verifySasPayPaymentS2S({ paymentId: cleanRef, env, httpGet }).then((res) => ({
        verified: res.verified,
        status:
          res.status === 'approved'
            ? ('paid' as const)
            : res.status === 'pending'
              ? ('pending' as const)
              : res.status === 'unknown'
                ? ('unknown' as const)
                : ('failed' as const),
        amountFCFA: res.amountFCFA,
        currency: res.currency,
        orderDocId: res.orderDocId,
        error: res.error,
      }))
    : await verifyTransactionWithMobileMoneyApi({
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

  const paymentDocId = getPaymentDocId(activePayinProvider, cleanRef);
  const paymentRef = db.collection(COLLECTIONS.PAYMENTS).doc(paymentDocId);
  const deliveryRef = db.collection(COLLECTIONS.DELIVERIES).doc(cleanOrderDocId);
  const escrowRef = db.collection(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER).doc(`esc_${cleanOrderDocId}`);
  const settlementRef = db.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING).doc(`stl_ord_${cleanOrderDocId}`);

  return db.runTransaction(async (tx) => {
    const [paySnap, delivSnap, escrowSnap, settlementSnap] = await Promise.all([
      tx.get(paymentRef),
      tx.get(deliveryRef),
      tx.get(escrowRef),
      tx.get(settlementRef),
    ]);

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
    const paymentBreakdown = resolveOrderPaymentBreakdown(delivData);
    if (!paymentBreakdown.requiresOnlinePayment) {
      return {
        ok: false as const,
        status: 409,
        code: 'PAYMENT_MODE_NOT_ONLINE',
        error: 'Cette commande est réglée main à main (Option 1).',
      };
    }
    const expectedAmount = paymentBreakdown.onlinePayableFCFA;

    if (
      typeof s2s.amountFCFA !== 'number' ||
      !Number.isInteger(s2s.amountFCFA) ||
      s2s.amountFCFA !== expectedAmount
    ) {
      return {
        ok: false as const,
        status: 422,
        code: 'AMOUNT_MISMATCH',
        error: `Montant PSP (${s2s.amountFCFA ?? 0} FCFA) incohérent avec le total certifié (${expectedAmount} FCFA).`,
      };
    }

    if (
      delivData.paymentStatus === 'paid' &&
      delivData.paymentProviderRef &&
      delivData.paymentProviderRef !== cleanRef
    ) {
      return {
        ok: false as const,
        status: 409,
        code: 'ORDER_ALREADY_PAID',
        error: 'Cette commande est déjà réglée par une autre transaction confirmée.',
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    const stagedMode =
      paymentBreakdown.normalizedMode === 'delivery_fee_online' ? 'delivery_fee_online' : 'full_online';
    stageOrderEscrowAndSettlementPending({
      tx,
      db,
      orderDocId: cleanOrderDocId,
      orderDisplayId: String(delivData.id || `#${cleanOrderDocId}`),
      merchantId: String(delivData.merchantId || ''),
      customerPaymentMode: stagedMode,
      paidAmountFCFA: s2s.amountFCFA,
      productAmountFCFA: stagedMode === 'full_online' ? paymentBreakdown.itemValueCOD : 0,
      deliveryFeeFCFA: paymentBreakdown.deliveryFeeFCFA,
      paymentId: paymentDocId,
      provider: activePayinProvider,
      providerReference: cleanRef,
      nowMs,
      nowIso,
      escrowExists: Boolean(escrowSnap?.exists),
      settlementExists: Boolean(settlementSnap?.exists),
    });

    tx.set(paymentRef, {
      id: paymentDocId,
      orderDocId: cleanOrderDocId,
      orderId: String(delivData.id || `#${cleanOrderDocId}`),
      merchantId: String(delivData.merchantId || ''),
      ...(delivData.clientId ? { clientId: String(delivData.clientId) } : {}),
      provider: activePayinProvider,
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
      onlinePayableFCFA: expectedAmount,
      cashToCollectByCourierFCFA: 0,
      productPaidExternally: paymentBreakdown.productPaidExternally,
      paymentCurrency: 'XOF',
      paymentProvider: activePayinProvider,
      paymentProviderRef: cleanRef,
      paymentId: paymentDocId,
      escrowStatus: stagedMode === 'full_online' ? 'pending_pod' : 'not_applicable',
      settlementStatus: 'unsettled',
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
    if (!isOnlineCustomerPaymentMode(deliv.customerPaymentMode)) {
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

    const paymentBreakdown = resolveOrderPaymentBreakdown(deliv);
    const authoritativeAmount = paymentBreakdown.onlinePayableFCFA;
    if (!Number.isFinite(authoritativeAmount) || authoritativeAmount <= 0) {
      return {
        ok: false as const,
        status: 400,
        code: 'INVALID_AMOUNT',
        error: 'Montant en ligne certifié de la commande invalide.',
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
      customerPaymentMode: paymentBreakdown.normalizedMode,
      productAmountFCFA: paymentBreakdown.productPaidExternally ? 0 : paymentBreakdown.itemValueCOD,
      deliveryFeeFCFA: paymentBreakdown.deliveryFeeFCFA,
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
    description:
      lockResult.customerPaymentMode === 'delivery_fee_online'
        ? `Frais de livraison LivraLink ${lockResult.orderIdLabel}`
        : `Paiement intégral commande LivraLink ${lockResult.orderIdLabel}`,
    returnUrl,
    customerEmail,
    customerName,
    metadata: {
      operationType: 'order_payment',
      orderDocId: cleanOrderDocId,
      payerUid: callerUid,
      customerPaymentMode: lockResult.customerPaymentMode || 'full_online',
      productAmountFCFA: Number(lockResult.productAmountFCFA || 0),
      deliveryFeeFCFA: Number(lockResult.deliveryFeeFCFA || 0),
      enabledChannels: cfg.enabledNetworks.join(','),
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
  const hasRealTxId = Boolean(createRes.providerTransactionId && createRes.providerTransactionId !== createRes.sessionId);
  const sessionRecord = {
    id: sessionDocRef.id,
    sessionId: createRes.sessionId,
    ...(hasRealTxId ? { providerTransactionId: createRes.providerTransactionId } : {}),
    hasTransactionId: hasRealTxId,
    checkoutUrl: createRes.checkoutUrl,
    orderDocId: cleanOrderDocId,
    ownerUid: callerUid,
    merchantId: String((await db.collection(COLLECTIONS.DELIVERIES).doc(cleanOrderDocId).get()).data()?.merchantId || ''),
    provider: 'saspay',
    country: 'BJ',
    currency: 'XOF',
    amountFCFA: lockResult.amountFCFA,
    customerPaymentMode: lockResult.customerPaymentMode,
    productAmountFCFA: lockResult.productAmountFCFA,
    deliveryFeeFCFA: lockResult.deliveryFeeFCFA,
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
      ...(hasRealTxId ? { providerTransactionId: createRes.providerTransactionId } : {}),
      hasTransactionId: hasRealTxId,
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

  let verifyId = typeof sessionData.providerTransactionId === 'string' && sessionData.providerTransactionId.trim()
    ? sessionData.providerTransactionId.trim()
    : '';
  const lockRef = db.collection(PAYMENT_SESSIONS_COLLECTION).doc(getOrderCheckoutLockId(orderDocId));

  // If SasPay returned transaction: null on creation, inspect official session status endpoint first
  if (!verifyId || verifyId === cleanSessionId) {
    const statusRes = await getSasPayCheckoutSessionStatusOnServer({
      sessionId: cleanSessionId,
      env,
      httpGet,
    });
    if (statusRes.ok) {
      const stUpper = String(statusRes.sessionStatus || '').toUpperCase();
      if (statusRes.transaction && statusRes.transaction.trim()) {
        verifyId = statusRes.transaction.trim();
        await sessionDocRef.update({
          providerTransactionId: verifyId,
          hasTransactionId: true,
          updatedAt: nowMs,
        });
      } else if (stUpper === 'CANCELLED' || stUpper === 'CANCELED' || stUpper === 'FAILED' || stUpper === 'EXPIRED') {
        const mappedSt = stUpper === 'CANCELLED' || stUpper === 'CANCELED' ? 'cancelled' : 'failed';
        await Promise.all([
          sessionDocRef.update({ status: mappedSt, updatedAt: nowMs }),
          lockRef.update({ status: mappedSt, updatedAt: nowMs }).catch(() => {}),
        ]);
        return {
          ok: true,
          status: 200,
          orderDocId,
          paymentStatus: 'failed',
          providerReference: cleanSessionId,
        };
      } else if (stUpper === 'PENDING' || stUpper === 'OPEN' || stUpper === 'CREATED') {
        return {
          ok: true,
          status: 200,
          orderDocId,
          paymentStatus: 'pending',
          providerReference: cleanSessionId,
        };
      }
    }
    if (!verifyId) {
      verifyId = cleanSessionId;
    }
  }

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
    await Promise.all([
      sessionDocRef.update({ status: s2s.status, updatedAt: nowMs }),
      lockRef
        .get()
        .then((ls: any) => {
          if (ls?.exists && String(ls.data()?.sessionId || '') === cleanSessionId) {
            return lockRef.update({ status: s2s.status, updatedAt: nowMs });
          }
          return undefined;
        })
        .catch(() => {}),
    ]);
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
  const escrowRef = db.collection(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER).doc(`esc_${orderDocId}`);
  const settlementRef = db.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING).doc(`stl_ord_${orderDocId}`);
  const nowIso = new Date(nowMs).toISOString();

  return db.runTransaction(async (tx: any) => {
    const [paySnap, delivSnap, escrowSnap, settlementSnap] = await Promise.all([
      tx.get(paymentRef),
      tx.get(deliveryRef),
      tx.get(escrowRef),
      tx.get(settlementRef),
    ]);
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
    if (
      delivData.paymentStatus === 'paid' &&
      delivData.paymentProviderRef &&
      delivData.paymentProviderRef !== verifyId
    ) {
      return {
        ok: false as const,
        status: 409,
        code: 'ORDER_ALREADY_PAID',
        error: 'Cette commande est déjà réglée par une autre transaction confirmée.',
      };
    }

    const paymentBreakdown = resolveOrderPaymentBreakdown(delivData);
    const expectedAmount = paymentBreakdown.onlinePayableFCFA;
    if (!paymentBreakdown.requiresOnlinePayment || expectedAmount <= 0) {
      return {
        ok: false as const,
        status: 409,
        code: 'PAYMENT_MODE_NOT_ONLINE',
        error: 'Cette commande ne relève pas d’un paiement en ligne SasPay.',
      };
    }
    if (
      typeof s2s.amountFCFA !== 'number' ||
      !Number.isInteger(s2s.amountFCFA) ||
      s2s.amountFCFA !== expectedAmount
    ) {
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

    const stagedMode =
      paymentBreakdown.normalizedMode === 'delivery_fee_online' ? 'delivery_fee_online' : 'full_online';
    stageOrderEscrowAndSettlementPending({
      tx,
      db,
      orderDocId,
      orderDisplayId: String(delivData.id || `#${orderDocId}`),
      merchantId: String(delivData.merchantId || ''),
      customerPaymentMode: stagedMode,
      paidAmountFCFA: s2s.amountFCFA,
      productAmountFCFA: stagedMode === 'full_online' ? paymentBreakdown.itemValueCOD : 0,
      deliveryFeeFCFA: paymentBreakdown.deliveryFeeFCFA,
      paymentId: paymentDocId,
      provider: 'saspay',
      providerReference: verifyId,
      nowMs,
      nowIso,
      escrowExists: Boolean(escrowSnap?.exists),
      settlementExists: Boolean(settlementSnap?.exists),
    });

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
      onlinePayableFCFA: expectedAmount,
      cashToCollectByCourierFCFA: 0,
      productPaidExternally: paymentBreakdown.productPaidExternally,
      paymentCurrency: 'XOF',
      paymentProvider: 'saspay',
      paymentProviderRef: verifyId,
      paymentId: paymentDocId,
      escrowStatus: stagedMode === 'full_online' ? 'pending_pod' : 'not_applicable',
      settlementStatus: 'unsettled',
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

// =========================================================================
// SASPAY — ADMINISTRATION CHECKOUT API & JOURNAL WEBHOOKS
// =========================================================================

export async function createAdminSasPayCheckoutSession(
  db: P0FirestoreLike,
  params: {
    adminUid: string;
    amountFCFA: number;
    description: string;
    customerEmail?: string;
    customerName?: string;
    customerPhone?: string;
    orderDocId?: string;
    returnUrl?: string;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpPost?: MobileMoneyHttpPoster;
  }
): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  duplicate?: boolean;
  session?: Record<string, any>;
  error?: string;
}> {
  const {
    adminUid,
    amountFCFA,
    description,
    customerEmail,
    customerName,
    customerPhone,
    orderDocId,
    returnUrl,
    env = process.env,
    nowMs = Date.now(),
    httpPost,
  } = params;

  // Si rattaché à une commande existante, passe par le flux verrouillé anti-doublon officiel
  if (orderDocId && orderDocId.trim()) {
    const orderRes = await createSasPayOrderCheckout(db, {
      callerUid: adminUid,
      isAdmin: true,
      orderIdInput: orderDocId.trim(),
      returnUrl,
      customerEmail,
      customerName,
      env,
      nowMs,
      httpPost,
    });
    if (!orderRes.ok) {
      return orderRes;
    }
    return {
      ok: true,
      status: orderRes.status,
      duplicate: orderRes.duplicate,
      session: {
        sessionId: orderRes.sessionId,
        checkoutUrl: orderRes.checkoutUrl,
        orderDocId: orderRes.orderDocId,
        amountFCFA: orderRes.amountFCFA,
        currency: orderRes.currency || 'XOF',
        status: 'pending',
        operationType: 'order_payment',
        description: description.trim().slice(0, 180) || `Paiement commande ${orderRes.orderDocId}`,
        createdAt: nowMs,
      },
    };
  }

  const amountInt = Math.round(Number(amountFCFA) || 0);
  if (!Number.isFinite(amountInt) || amountInt < 100 || amountInt > 50_000_000) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AMOUNT',
      error: 'Le montant doit être un entier compris entre 100 et 50 000 000 FCFA.',
    };
  }

  const cleanDesc = String(description || '').trim().slice(0, 180);
  if (!cleanDesc) {
    return {
      ok: false,
      status: 400,
      code: 'MISSING_DESCRIPTION',
      error: 'Veuillez fournir une description de paiement.',
    };
  }

  const cfg = evaluateSasPayConfig(env);
  if (!cfg.ready) {
    return {
      ok: false,
      status: 503,
      code: 'SASPAY_NOT_CONFIGURED',
      error: cfg.invalidReason || 'SasPay n’est pas encore configuré côté serveur.',
    };
  }

  const createRes = await createSasPayCheckoutSessionOnServer({
    amountFCFA: amountInt,
    description: cleanDesc,
    country: 'BJ',
    customerEmail: customerEmail?.trim() || undefined,
    customerName: customerName?.trim() || undefined,
    customerPhone: customerPhone?.trim() || undefined,
    returnUrl,
    metadata: {
      operationType: 'admin_checkout',
      createdByAdminUid: adminUid,
    },
    env,
    httpPost,
  });

  if (!createRes.ok || !createRes.sessionId || !createRes.checkoutUrl) {
    return {
      ok: false,
      status: createRes.status || 502,
      code: createRes.code || 'SASPAY_CREATE_FAILED',
      error: createRes.error || 'Impossible de créer la session checkout SasPay.',
    };
  }

  const cleanDocKey = `ps_${createRes.sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)}`;
  const nowIso = new Date(nowMs).toISOString();
  const record: Record<string, any> = {
    id: cleanDocKey,
    sessionId: createRes.sessionId,
    ...(createRes.slug ? { slug: createRes.slug } : {}),
    providerTransactionId: createRes.providerTransactionId || createRes.sessionId,
    checkoutUrl: createRes.checkoutUrl,
    operationType: 'admin_checkout',
    ownerUid: adminUid,
    createdByAdminUid: adminUid,
    description: cleanDesc,
    ...(customerEmail?.trim() ? { customerEmail: customerEmail.trim().slice(0, 160) } : {}),
    ...(customerName?.trim() ? { customerName: customerName.trim().slice(0, 120) } : {}),
    ...(customerPhone?.trim() ? { customerPhone: customerPhone.trim().slice(0, 32) } : {}),
    provider: 'saspay',
    country: 'BJ',
    currency: 'XOF',
    amountFCFA: amountInt,
    status: (createRes.sessionStatus || 'pending').toLowerCase(),
    environment: createRes.environment || cfg.environment,
    ...(createRes.expiresAt ? { expiresAt: createRes.expiresAt } : {}),
    createdAt: nowMs,
    createdAtIso: nowIso,
    updatedAt: nowMs,
  };

  await db.collection(PAYMENT_SESSIONS_COLLECTION).doc(cleanDocKey).set(record);

  return {
    ok: true,
    status: 201,
    session: record,
  };
}

export async function cancelAdminSasPayCheckoutSession(
  db: P0FirestoreLike,
  params: {
    sessionId: string;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpPost?: MobileMoneyHttpPoster;
  }
): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  sessionId?: string;
  sessionStatus?: string;
  error?: string;
}> {
  const cleanSessionId = String(params.sessionId || '').trim().slice(0, 128);
  const nowMs = params.nowMs ?? Date.now();
  const cancelRes = await cancelSasPayCheckoutSessionOnServer({
    sessionId: cleanSessionId,
    env: params.env,
    httpPost: params.httpPost,
  });

  if (!cancelRes.ok) {
    return cancelRes;
  }

  const docRef = db
    .collection(PAYMENT_SESSIONS_COLLECTION)
    .doc(`ps_${cleanSessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)}`);
  const snap = await docRef.get();
  if (snap?.exists) {
    const data = snap.data() || {};
    await docRef.update({
      status: 'cancelled',
      cancelledAt: nowMs,
      updatedAt: nowMs,
    });
    if (data.orderDocId) {
      const lockRef = db
        .collection(PAYMENT_SESSIONS_COLLECTION)
        .doc(getOrderCheckoutLockId(String(data.orderDocId)));
      const lockSnap = await lockRef.get();
      if (lockSnap?.exists && String(lockSnap.data()?.sessionId || '') === cleanSessionId) {
        await lockRef.update({ status: 'cancelled', updatedAt: nowMs });
      }
    }
  }

  return {
    ok: true,
    status: 200,
    sessionId: cancelRes.sessionId || cleanSessionId,
    sessionStatus: cancelRes.sessionStatus || 'CANCELLED',
  };
}

export async function verifyAdminSasPayCheckoutSession(
  db: P0FirestoreLike,
  params: {
    adminUid: string;
    sessionId: string;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpGet?: MobileMoneyHttpGetter;
    onAnomaly?: (type: string, details: string) => void;
  }
): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  sessionId?: string;
  sessionStatus?: string;
  paymentStatus?: 'paid' | 'pending' | 'failed' | 'unknown';
  orderDocId?: string;
  providerReference?: string;
  amountFCFA?: number;
  currency?: string;
  error?: string;
}> {
  const { adminUid, sessionId, env = process.env, nowMs = Date.now(), httpGet, onAnomaly } = params;
  const cleanSessionId = String(sessionId || '').trim().slice(0, 128);
  if (!cleanSessionId || isSimulatedProviderReference(cleanSessionId)) {
    return { ok: false, status: 400, code: 'INVALID_SESSION_ID', error: 'Identifiant de session invalide.' };
  }

  const docRef = db
    .collection(PAYMENT_SESSIONS_COLLECTION)
    .doc(`ps_${cleanSessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)}`);
  const snap = await docRef.get();
  const localData = snap?.exists ? snap.data() || {} : null;

  // Commande liée -> délègue au vérificateur transactionnel strict
  if (localData && localData.orderDocId && localData.operationType !== 'admin_checkout') {
    const res = await verifySasPayOrderPayment(db, {
      callerUid: adminUid,
      isAdmin: true,
      sessionId: cleanSessionId,
      env,
      nowMs,
      httpGet,
      onAnomaly,
    });
    return {
      ok: res.ok,
      status: res.status,
      code: res.code,
      sessionId: cleanSessionId,
      orderDocId: res.orderDocId,
      paymentStatus: res.paymentStatus,
      sessionStatus: res.paymentStatus === 'paid' ? 'PAID' : res.paymentStatus === 'failed' ? 'FAILED' : 'PENDING',
      providerReference: res.providerReference,
      error: res.error,
    };
  }

  const verifyId = String(localData?.providerTransactionId || cleanSessionId).trim();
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
      sessionId: cleanSessionId,
      error: s2s.error || 'Vérification serveur SasPay impossible.',
    };
  }

  if (s2s.currency !== 'XOF') {
    onAnomaly?.('ADMIN_CHECKOUT_INVALID_CURRENCY', `Admin SasPay session ${cleanSessionId}: devise ${s2s.currency}`);
    return {
      ok: false,
      status: 422,
      code: 'INVALID_CURRENCY',
      sessionId: cleanSessionId,
      error: `Devise invalide (${s2s.currency || 'absente'}). Seul XOF est accepté.`,
    };
  }

  if (
    localData &&
    typeof localData.amountFCFA === 'number' &&
    localData.amountFCFA > 0 &&
    (typeof s2s.amountFCFA !== 'number' || s2s.amountFCFA !== Math.round(localData.amountFCFA))
  ) {
    onAnomaly?.(
      'ADMIN_CHECKOUT_AMOUNT_MISMATCH',
      `Admin SasPay session ${cleanSessionId}: ${s2s.amountFCFA} != ${localData.amountFCFA}`
    );
    return {
      ok: false,
      status: 422,
      code: 'AMOUNT_MISMATCH',
      sessionId: cleanSessionId,
      error: `Montant SasPay (${s2s.amountFCFA ?? 0} FCFA) incohérent avec la session locale (${localData.amountFCFA} FCFA).`,
    };
  }

  let effectiveStatus =
    s2s.status === 'approved'
      ? 'approved'
      : s2s.status === 'cancelled'
        ? 'cancelled'
        : s2s.status === 'failed'
          ? 'failed'
          : s2s.status === 'pending'
            ? 'pending'
            : 'unknown';

  if (snap?.exists) {
    effectiveStatus = await db.runTransaction(async (tx: any) => {
      const freshSnap = await tx.get(docRef);
      if (!freshSnap?.exists) return effectiveStatus;
      const freshData = freshSnap.data() || {};
      // Terminal-state guard: never downgrade an already approved session
      if (freshData.status === 'approved') {
        return 'approved';
      }
      tx.update(docRef, {
        status: effectiveStatus,
        ...(effectiveStatus === 'approved' ? { paidAt: nowMs, paidAtIso: new Date(nowMs).toISOString() } : {}),
        verifiedAt: nowMs,
        updatedAt: nowMs,
      });
      return effectiveStatus;
    });
  }

  return {
    ok: true,
    status: 200,
    sessionId: cleanSessionId,
    sessionStatus:
      effectiveStatus === 'approved'
        ? 'PAID'
        : effectiveStatus === 'cancelled'
          ? 'CANCELLED'
          : effectiveStatus === 'failed'
            ? 'FAILED'
            : effectiveStatus === 'pending'
              ? 'PENDING'
              : 'UNKNOWN',
    paymentStatus:
      effectiveStatus === 'approved'
        ? 'paid'
        : effectiveStatus === 'pending'
          ? 'pending'
          : effectiveStatus === 'failed' || effectiveStatus === 'cancelled'
            ? 'failed'
            : 'unknown',
    providerReference: s2s.providerReference || verifyId,
    amountFCFA: s2s.amountFCFA,
    currency: s2s.currency,
  };
}

function isFirestoreIamPermissionDenied(err: any): boolean {
  const code = String(err?.code ?? '');
  const msg = String(err?.message || err || '');
  return code === '7' || /PERMISSION_DENIED|Missing or insufficient permissions/i.test(msg);
}

export async function getAdminSasPayOverview(
  db: P0FirestoreLike | null,
  params?: {
    env?: NodeJS.ProcessEnv;
    appOrigin?: string;
    limit?: number;
  }
): Promise<{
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
    documentedEvents: readonly string[];
  };
  storageStatus: 'ok' | 'iam_permission_denied' | 'firestore_unavailable';
  storageWarning?: string;
  kpis: {
    totalSessions: number;
    pendingSessions: number;
    paidSessions: number;
    failedOrCancelledSessions: number;
    confirmedVolumeFCFA: number;
    webhooksReceived: number;
    testWebhooksReceived: number;
  };
  sessions: Array<Record<string, any>>;
  recentWebhooks: Array<Record<string, any>>;
}> {
  const env = params?.env || process.env;
  const maxItems = Math.min(100, Math.max(10, Number(params?.limit || 50)));
  const cfg = evaluateSasPayConfig(env);
  const origin = (params?.appOrigin || env.APP_URL || env.PUBLIC_SITE_URL || 'https://livralink.oxy-dev.cc')
    .trim()
    .replace(/\/+$/, '');

  const basePayload = {
    config: {
      ready: cfg.ready,
      environment: cfg.environment,
      baseUrl: cfg.baseUrl,
      enabledNetworks: cfg.enabledNetworks,
      payoutSupported: false as const,
      hasApiKey: Boolean(cfg.apiKey),
      hasWebhookSecret: Boolean(cfg.webhookSecret && cfg.webhookSecret.length >= 16),
      credentialSource: cfg.credentialSource,
      legacySandboxFallbackActive: cfg.legacySandboxFallbackActive,
      warnings: cfg.warnings,
      ...(cfg.invalidReason ? { invalidReason: cfg.invalidReason } : {}),
      missingEnvVars: cfg.missingEnvVars,
      country: 'BJ' as const,
      currency: 'XOF' as const,
    },
    webhooks: {
      primaryUrl: `${origin}/api/webhooks/saspay`,
      legacyAliasUrl: `${origin}/api/webhooks/mobile-money`,
      requiredHeaders: ['X-Webhook-Signature', 'X-Webhook-Timestamp', 'X-Webhook-Event'],
      replayToleranceSeconds: 300,
      documentedEvents: SASPAY_DOCUMENTED_WEBHOOK_EVENTS,
    },
  };

  const emptyKpis = {
    totalSessions: 0,
    pendingSessions: 0,
    paidSessions: 0,
    failedOrCancelledSessions: 0,
    confirmedVolumeFCFA: 0,
    webhooksReceived: 0,
    testWebhooksReceived: 0,
  };

  if (!db) {
    return {
      ...basePayload,
      storageStatus: 'firestore_unavailable',
      storageWarning:
        'Historique local indisponible (base de données serveur non initialisée). La configuration, l’API Live SasPay et les tarifs marchands restent accessibles.',
      kpis: emptyKpis,
      sessions: [],
      recentWebhooks: [],
    };
  }

  let sessionsSnap: any;
  let webhooksSnap: any;
  try {
    [sessionsSnap, webhooksSnap] = await Promise.all([
      db.collection(PAYMENT_SESSIONS_COLLECTION).limit(maxItems * 2).get(),
      db.collection(COLLECTIONS.WEBHOOK_EVENTS).limit(maxItems).get(),
    ]);
  } catch (err: any) {
    if (isFirestoreIamPermissionDenied(err)) {
      return {
        ...basePayload,
        storageStatus: 'iam_permission_denied',
        storageWarning:
          'Droits IAM Firestore insuffisants pour lire l’historique local et le journal des webhooks côté serveur. La configuration, l’API Live SasPay et les tarifs marchands restent accessibles.',
        kpis: emptyKpis,
        sessions: [],
        recentWebhooks: [],
      };
    }
    throw err;
  }

  const rawSessions = (sessionsSnap?.docs || []).map((doc: any) => ({
    id: doc.id,
    ...(doc.data() || {}),
  }));
  const sessions = rawSessions
    .filter((s: any) => !String(s.id || '').startsWith('pslock_'))
    .sort((a: any, b: any) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, maxItems);

  const recentWebhooks = (webhooksSnap?.docs || [])
    .map((doc: any) => ({ id: doc.id, ...(doc.data() || {}) }))
    .sort((a: any, b: any) => Number(b.processedAt || b.createdAt || 0) - Number(a.processedAt || a.createdAt || 0))
    .slice(0, maxItems);

  let pendingSessions = 0;
  let paidSessions = 0;
  let failedOrCancelledSessions = 0;
  let confirmedVolumeFCFA = 0;

  for (const s of sessions) {
    const st = String(s.status || '').toLowerCase();
    if (st === 'approved' || st === 'paid') {
      paidSessions += 1;
      confirmedVolumeFCFA += Math.round(Number(s.amountFCFA || 0));
    } else if (st === 'failed' || st === 'cancelled' || st === 'expired') {
      failedOrCancelledSessions += 1;
    } else {
      pendingSessions += 1;
    }
  }

  const testWebhooksReceived = recentWebhooks.filter(
    (w: any) => String(w.eventType || '').toLowerCase() === 'webhook.test'
  ).length;

  return {
    ...basePayload,
    storageStatus: 'ok',
    kpis: {
      totalSessions: sessions.length,
      pendingSessions,
      paidSessions,
      failedOrCancelledSessions,
      confirmedVolumeFCFA,
      webhooksReceived: recentWebhooks.length,
      testWebhooksReceived,
    },
    sessions,
    recentWebhooks,
  };
}

/**
 * Synthèse du portefeuille vendeur (fonds issus de l'Option 3 `full_online` après POD,
 * fonds en séquestre en attente de livraison, et historique des crédits / retraits).
 */
export async function getVendorWalletOverview(
  db: P0FirestoreLike,
  params: {
    merchantUid: string;
    limit?: number;
  }
): Promise<{
  walletBalanceFCFA: number;
  vendorWalletBalanceFCFA: number;
  pendingOnlineProductFCFA: number;
  pendingEscrowFCFA: number;
  settledAvailableFCFA: number;
  unsettledBalanceFCFA: number;
  legacyWalletBalanceFCFA: number;
  legacyWalletFrozen: boolean;
  regularizationDebtFCFA: number;
  totalVendorEarnedFCFA: number;
  payoutPhone: string;
  payoutOperator: string;
  transactions: Array<Record<string, any>>;
  onlineOrders: Array<Record<string, any>>;
}> {
  const cleanUid = String(params.merchantUid || '').trim();
  const maxItems = Math.min(100, Math.max(10, Number(params.limit || 40)));
  const userRef = db.collection(COLLECTIONS.USERS).doc(cleanUid);
  const [userSnap, allVendorEntries, legacyTxSnap, delivSnap, settleSnap] = await Promise.all([
    userRef.get(),
    fetchAllCompartmentLedgerEntries(
      db as unknown as any,
      FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS,
      cleanUid
    ),
    db.collection(COLLECTIONS.WALLET_TRANSACTIONS).where('uid', '==', cleanUid).limit(maxItems).get(),
    db.collection(COLLECTIONS.DELIVERIES).where('merchantId', '==', cleanUid).limit(maxItems * 2).get(),
    db.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING).where('merchantId', '==', cleanUid).limit(500).get(),
  ]);

  const userData = userSnap?.exists ? userSnap.data() || {} : {};
  const vendorWalletBalanceFCFA = Math.max(
    0,
    Math.round(Number(userData.vendorWalletBalanceFCFA ?? 0) || 0)
  );
  const legacyWalletBalanceFCFA = Math.max(
    0,
    Math.round(Number(userData.legacyWalletBalanceFCFA ?? userData.walletBalanceFCFA ?? 0) || 0)
  );
  const legacyWalletFrozen = Boolean(userData.legacyWalletFrozen);
  const regularizationDebtFCFA = Math.max(
    0,
    Math.round(Number(userData.regularizationDebtFCFA ?? 0) || 0)
  );
  const payoutPhone = String(userData.payoutPhone || userData.phone || '').trim();
  const payoutOperator = String(userData.payoutOperator || 'MTN MoMo').trim();

  const settleByOrder = new Map<string, Record<string, any>>();
  for (const doc of settleSnap?.docs || []) {
    const s = doc.data() || {};
    if (s.orderDocId) settleByOrder.set(String(s.orderDocId), s);
  }

  // Ensure every orderDocId referenced in vendor ledger credits has its settlement tracking loaded
  const missingOrderIds = Array.from(
    new Set(
      allVendorEntries
        .filter((e: any) => String(e.direction || '').toLowerCase() === 'credit' && typeof e.orderDocId === 'string' && e.orderDocId.trim())
        .map((e: any) => String(e.orderDocId).trim())
        .filter((oid) => !settleByOrder.has(oid))
    )
  );
  if (missingOrderIds.length > 0) {
    const trackingCol = db.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING);
    await Promise.all(
      missingOrderIds.map(async (oid) => {
        const snap = await trackingCol.doc(`stl_ord_${oid}`).get().catch(() => null);
        if (snap?.exists) settleByOrder.set(oid, snap.data() || {});
      })
    );
  }

  const netSettled = computeNetSettledFromLedger({
    entries: allVendorEntries,
    trackingByOrder: settleByOrder,
  });

  const vendorTxs = allVendorEntries.map((entry: any) => ({
    ledgerSource: 'vendor_ledger',
    ...entry,
  }));
  const legacyTxs = (legacyTxSnap?.docs || []).map((doc: any) => ({
    id: doc.id,
    ledgerSource: 'legacy_archive',
    isLegacyFrozen: true,
    ...(doc.data() || {}),
  }));
  const transactions = [...vendorTxs, ...legacyTxs]
    .sort((a: any, b: any) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, maxItems);

  let pendingOnlineProductFCFA = 0;
  let totalVendorEarnedFCFA = 0;
  const onlineOrders: Array<Record<string, any>> = [];

  for (const doc of delivSnap?.docs || []) {
    const d = doc.data() || {};
    const breakdown = resolveOrderPaymentBreakdown(d);
    if (!breakdown.requiresOnlinePayment) continue;

    const st = String(d.status || '').toLowerCase();
    const isPaid = d.paymentStatus === 'paid';
    const settleDoc = settleByOrder.get(doc.id);
    if (breakdown.normalizedMode === 'full_online' && isPaid) {
      if (d.vendorCreditApplied === true) {
        const credited = Math.max(
          0,
          Math.round(Number(d.vendorCreditAmountFCFA ?? breakdown.itemValueCOD) || 0)
        );
        totalVendorEarnedFCFA += credited;
      } else if (st !== 'echec' && st !== 'retourne_vendeur' && st !== 'annulee') {
        pendingOnlineProductFCFA += breakdown.itemValueCOD;
      }
    }

    onlineOrders.push({
      id: String(d.id || `#${doc.id}`),
      firestoreDocId: doc.id,
      clientName: String(d.clientName || ''),
      status: st,
      customerPaymentMode: breakdown.normalizedMode,
      paymentStatus: String(d.paymentStatus || 'unpaid'),
      escrowStatus: String(d.escrowStatus || (breakdown.normalizedMode === 'full_online' && isPaid ? 'pending_pod' : 'not_applicable')),
      settlementStatus: String(settleDoc?.settlementStatus || d.settlementStatus || (isPaid ? 'unsettled' : 'not_applicable')),
      itemValueCOD: breakdown.itemValueCOD,
      deliveryFee: breakdown.deliveryFeeFCFA,
      onlinePayableFCFA: breakdown.onlinePayableFCFA,
      vendorCreditApplied: Boolean(d.vendorCreditApplied),
      vendorCreditAmountFCFA: Number(d.vendorCreditAmountFCFA || 0),
      createdAt: Number(d.createdAt || 0),
    });
  }

  onlineOrders.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

  const settledAvailableFCFA = Math.min(netSettled.availableSettledFCFA, vendorWalletBalanceFCFA);
  const unsettledBalanceFCFA = Math.max(0, Math.min(netSettled.unsettledTotalFCFA, vendorWalletBalanceFCFA - settledAvailableFCFA));

  return {
    walletBalanceFCFA: vendorWalletBalanceFCFA,
    vendorWalletBalanceFCFA,
    pendingOnlineProductFCFA,
    pendingEscrowFCFA: pendingOnlineProductFCFA,
    settledAvailableFCFA,
    unsettledBalanceFCFA,
    legacyWalletBalanceFCFA,
    legacyWalletFrozen,
    regularizationDebtFCFA,
    totalVendorEarnedFCFA,
    payoutPhone,
    payoutOperator,
    transactions,
    onlineOrders: onlineOrders.slice(0, maxItems),
  };
}

