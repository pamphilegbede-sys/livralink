import crypto from 'crypto';
import type {
  PayoutProviderAdapter,
  PayoutProviderRequest,
  PayoutProviderResult,
  PayoutStatusVerificationRequest,
  PayoutStatusVerificationResult,
} from './p0Security';
import {
  buildMtnMomoDisbursementPlan,
  buildProviderVerifyRequestPlan,
  deriveDeterministicUuidV4,
  buildSasPayCancelCheckoutSessionPlan,
  buildSasPayCheckoutSessionPlan,
  buildSasPayCheckoutSessionStatusPlan,
  buildSasPayGetCheckoutSessionPlan,
  buildSasPayListCheckoutSessionsPlan,
  buildSasPayPricingRatesPlan,
  buildSasPayVerifyPaymentPlan,
  buildWavePayoutPlan,
  extractProviderTransactionPayload,
  getSasPayEnabledNetworks,
  isBeninPhoneNumber,
  MOBILE_MONEY_PROVIDER_CAPABILITIES,
  resolveSasPayBaseUrl,
  validateSasPayEnvironmentAndUrl,
  type SasPayDeclaredEnvironment,
} from './mobileMoneyAdapters';

export type PayoutProviderMode = 'simulator' | 'saspay' | 'kkiapay' | 'mtn_momo' | 'wave';
export { MOBILE_MONEY_PROVIDER_CAPABILITIES } from './mobileMoneyAdapters';

export const LIVE_MOBILE_MONEY_MODES: readonly PayoutProviderMode[] = [
  'saspay',
  'kkiapay',
  'mtn_momo',
  'wave',
];

const SUPPORTED_MODES = new Set<PayoutProviderMode>([
  'simulator',
  'saspay',
  'kkiapay',
  'mtn_momo',
  'wave',
]);

export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

export function isSimulatedProviderReference(ref: unknown): boolean {
  return typeof ref === 'string' && /^SIM_LLP_/i.test(ref.trim());
}

export interface PayoutProviderReadiness {
  mode: PayoutProviderMode;
  rawMode: string;
  isSimulated: boolean;
  liveConfigured: boolean;
  ready: boolean;
  simulatorForbiddenInProduction: boolean;
  missingEnvVars: string[];
  invalidReason?: string;
}

export function evaluatePayoutProviderConfig(
  env: NodeJS.ProcessEnv = process.env
): PayoutProviderReadiness {
  const isProduction = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const rawMode = (env.PAYOUT_PROVIDER_MODE || 'simulator').trim().toLowerCase();
  if (!SUPPORTED_MODES.has(rawMode as PayoutProviderMode)) {
    return {
      mode: 'simulator',
      rawMode,
      isSimulated: false,
      liveConfigured: false,
      ready: false,
      simulatorForbiddenInProduction: isProduction,
      missingEnvVars: [],
      invalidReason: `PAYOUT_PROVIDER_MODE non reconnu ("${rawMode}"). Valeurs autorisées : saspay, kkiapay, mtn_momo, wave (ou simulator hors production).`,
    };
  }

  const mode = rawMode as PayoutProviderMode;
  if (mode === 'simulator') {
    if (isProduction) {
      return {
        mode: 'simulator',
        rawMode,
        isSimulated: true,
        liveConfigured: false,
        ready: false,
        simulatorForbiddenInProduction: true,
        missingEnvVars: [
          'PAYOUT_PROVIDER_MODE (saspay | kkiapay | mtn_momo | wave)',
          'MOBILE_MONEY_API_BASE_URL',
          'MOBILE_MONEY_API_KEY',
          'MOBILE_MONEY_WEBHOOK_SECRET',
        ],
        invalidReason:
          'Mode simulateur strictement interdit en production (NODE_ENV=production). Configurez un agrégateur Mobile Money réel.',
      };
    }

    return {
      mode: 'simulator',
      rawMode,
      isSimulated: true,
      liveConfigured: false,
      ready: true,
      simulatorForbiddenInProduction: false,
      missingEnvVars: [],
    };
  }

  const missingEnvVars: string[] = [];
  const baseUrl = (env.MOBILE_MONEY_API_BASE_URL || '').trim();
  const apiKey = (env.MOBILE_MONEY_API_KEY || '').trim();
  const webhookSecret = (env.MOBILE_MONEY_WEBHOOK_SECRET || '').trim();

  if (!baseUrl) {
    missingEnvVars.push('MOBILE_MONEY_API_BASE_URL');
  } else {
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== 'https:') {
        missingEnvVars.push('MOBILE_MONEY_API_BASE_URL (HTTPS requis)');
      }
    } catch {
      missingEnvVars.push('MOBILE_MONEY_API_BASE_URL (URL invalide)');
    }
  }
  if (!apiKey) {
    missingEnvVars.push('MOBILE_MONEY_API_KEY');
  }
  if (!webhookSecret || webhookSecret.length < 16) {
    missingEnvVars.push('MOBILE_MONEY_WEBHOOK_SECRET (>= 16 caractères)');
  }

  const liveConfigured = missingEnvVars.length === 0;
  return {
    mode,
    rawMode,
    isSimulated: false,
    liveConfigured,
    ready: liveConfigured,
    simulatorForbiddenInProduction: isProduction,
    missingEnvVars,
    ...(liveConfigured
      ? {}
      : {
          invalidReason: `Configuration PSP ${mode} incomplète (${missingEnvVars.join(', ')}). Aucun repli silencieux vers la simulation.`,
        }),
  };
}

export type MobileMoneyHttpPoster = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  }
) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

export type MobileMoneyHttpGetter = (
  url: string,
  init: {
    method: 'GET';
    headers: Record<string, string>;
    signal?: AbortSignal;
  }
) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

/**
 * Résout l'adaptateur Mobile Money à utiliser pour les retraits portefeuille.
 * - `simulator` : uniquement autorisé hors production (`test` / `development`). En production, échoue toujours (`outcome: 'failed'`).
 * - Mode PSP réel (`saspay`, `kkiapay`, `mtn_momo`, `wave`) : échoue de manière fermée (`outcome: 'failed'`)
 *   si les variables serveur HTTPS + clé API + secret webhook manquent ; ne simule JAMAIS un paiement réel.
 */
export function resolvePayoutProviderAdapter(
  env: NodeJS.ProcessEnv = process.env,
  httpPost?: MobileMoneyHttpPoster
): PayoutProviderAdapter {
  const readiness = evaluatePayoutProviderConfig(env);

  if (readiness.isSimulated && readiness.ready) {
    return async (req: PayoutProviderRequest): Promise<PayoutProviderResult> => {
      const shortKey = crypto
        .createHash('sha256')
        .update(`${req.uid}:${req.idempotencyKey}`)
        .digest('hex')
        .slice(0, 12)
        .toUpperCase();
      return {
        outcome: 'succeeded',
        providerReference: `SIM_LLP_${shortKey}`,
        isSimulatedProvider: true,
      };
    };
  }

  if (!readiness.liveConfigured) {
    const errMsg =
      readiness.invalidReason ||
      `Prestataire Mobile Money (${readiness.mode}) non configuré côté serveur.`;
    return async (): Promise<PayoutProviderResult> => ({
      outcome: 'failed',
      isSimulatedProvider: false,
      error: errMsg,
    });
  }

  const baseUrl = (env.MOBILE_MONEY_API_BASE_URL || '').trim().replace(/\/+$/, '');
  const apiKey = (env.MOBILE_MONEY_API_KEY || '').trim();
  const poster: MobileMoneyHttpPoster =
    httpPost ||
    ((url, init) => fetch(url, init));

  return async (req: PayoutProviderRequest): Promise<PayoutProviderResult> => {
    const mode = readiness.mode;

    // SasPay : PAYOUT isolé du PAYIN (liste blanche IP marchand obligatoire -> fail-closed)
    if (mode === 'saspay') {
      return {
        outcome: 'failed',
        providerMode: mode,
        providerStatus: 'failed',
        isSimulatedProvider: false,
        error:
          'PAYOUT_REQUIRES_IP_WHITELIST: Les paiements sortants (PAYOUT) SasPay nécessitent une liste blanche IP marchand et ne sont pas activés automatiquement avec l’intégration PAYIN.',
      };
    }

    // Kkiapay : retrait direct non exposé dans le contrat REST public vérifié -> fail-closed
    if (mode === 'kkiapay') {
      return {
        outcome: 'failed',
        providerMode: mode,
        providerStatus: 'failed',
        isSimulatedProvider: false,
        error:
          'PAYOUT_UNSUPPORTED_KKIAPAY: Les retraits directs automatisés Kkiapay ne sont pas activés (contrat public non confirmé).',
      };
    }

    // Wave : pas de wallets locaux grand public au Bénin (+229) sauf corridor transfrontalier explicite
    if (
      mode === 'wave' &&
      isBeninPhoneNumber(req.payoutPhone) &&
      String(env.WAVE_ALLOW_BENIN_CORRIDOR || '').trim().toLowerCase() !== 'true'
    ) {
      return {
        outcome: 'failed',
        providerMode: mode,
        providerStatus: 'failed',
        isSimulatedProvider: false,
        error:
          'WAVE_BENIN_UNSUPPORTED: Wave n’opère pas de portefeuilles locaux grand public au Bénin (+229).',
      };
    }

    let plan;
    if (mode === 'mtn_momo') {
      const subKey = (env.MTN_MOMO_SUBSCRIPTION_KEY || '').trim();
      const targetEnv = (env.MTN_MOMO_TARGET_ENVIRONMENT || (String(env.NODE_ENV || '').toLowerCase() === 'production' ? 'mtnbenin' : 'sandbox')).trim();
      if (!subKey) {
        return {
          outcome: 'failed',
          isSimulatedProvider: false,
          error: 'MTN_MOMO_SUBSCRIPTION_KEY manquant pour initier le transfert Disbursement.',
        };
      }
      plan = buildMtnMomoDisbursementPlan({
        baseUrl,
        accessToken: apiKey,
        subscriptionKey: subKey,
        targetEnvironment: targetEnv,
        callbackUrl: (env.MTN_MOMO_CALLBACK_URL || '').trim() || undefined,
        uid: req.uid,
        amount: req.amount,
        idempotencyKey: req.idempotencyKey,
        payoutPhone: req.payoutPhone,
      });
    } else {
      plan = buildWavePayoutPlan({
        baseUrl,
        apiKey,
        amount: req.amount,
        idempotencyKey: req.idempotencyKey,
        payoutPhone: req.payoutPhone,
      });
    }

    try {
      const response = await poster(plan.url, {
        method: 'POST',
        headers: plan.headers,
        body: plan.body || '{}',
        signal: AbortSignal.timeout(15_000),
      });

      const body = await response.json().catch(() => ({}));
      if (response.ok) {
        // MTN MoMo répond HTTP 202 Accepted : le transfert est en file asynchrone, JAMAIS encore confirmé payé.
        if (plan.asyncAcceptedIsUncertain && response.status === 202) {
          return {
            outcome: 'uncertain',
            providerMode: mode,
            ...(plan.referenceId
              ? {
                  providerReference: plan.referenceId,
                  providerRequestReference: plan.referenceId,
                }
              : {}),
            providerStatus: 'pending',
            isSimulatedProvider: false,
            error: `Transfert ${mode} accepté en file asynchrone (HTTP 202, ref=${plan.referenceId}). Confirmation attendue via callback ou polling S2S.`,
          };
        }

        const parsed = extractProviderTransactionPayload(mode, body);
        const providerRef = parsed.providerReference || plan.referenceId || '';
        if (!providerRef || isSimulatedProviderReference(providerRef)) {
          return {
            outcome: 'uncertain',
            providerMode: mode,
            ...(plan.referenceId ? { providerRequestReference: plan.referenceId } : {}),
            providerStatus: parsed.payoutStatus === 'pending' ? 'pending' : 'unknown',
            isSimulatedProvider: false,
            error: `Réponse HTTP ${response.status} du PSP ${mode} sans référence transactionnelle réelle valide.`,
          };
        }
        if (parsed.status === 'failed') {
          return {
            outcome: 'failed',
            providerMode: mode,
            providerReference: providerRef,
            ...(plan.referenceId ? { providerRequestReference: plan.referenceId } : {}),
            providerStatus: 'failed',
            isSimulatedProvider: false,
            error: `Le PSP ${mode} a renvoyé un statut d'échec (${parsed.rawStatus || 'failed'}).`,
          };
        }
        if (parsed.status !== 'paid') {
          return {
            outcome: 'uncertain',
            providerMode: mode,
            providerReference: providerRef,
            ...(plan.referenceId ? { providerRequestReference: plan.referenceId } : {}),
            providerStatus: parsed.payoutStatus === 'pending' ? 'pending' : 'unknown',
            isSimulatedProvider: false,
            error: `Paiement/retrait ${mode} non confirmé (${parsed.rawStatus || parsed.payoutStatus}). Confirmation attendue via webhook ou vérification S2S.`,
          };
        }
        return {
          outcome: 'succeeded',
          providerMode: mode,
          providerReference: providerRef,
          ...(plan.referenceId ? { providerRequestReference: plan.referenceId } : {}),
          providerStatus: 'succeeded',
          isSimulatedProvider: false,
        };
      }

      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        return {
          outcome: 'failed',
          providerMode: mode,
          ...(plan.referenceId ? { providerRequestReference: plan.referenceId } : {}),
          providerStatus: 'failed',
          isSimulatedProvider: false,
          error:
            typeof body?.error === 'string' && body.error.trim()
              ? body.error.trim().slice(0, 200)
              : typeof body?.message === 'string' && body.message.trim()
                ? body.message.trim().slice(0, 200)
                : `Refus PSP ${mode} (HTTP ${response.status}).`,
        };
      }

      return {
        outcome: 'uncertain',
        providerMode: mode,
        ...(plan.referenceId
          ? {
              providerReference: plan.referenceId,
              providerRequestReference: plan.referenceId,
            }
          : {}),
        providerStatus: 'unknown',
        isSimulatedProvider: false,
        error: `Réponse transitoire PSP ${mode} (HTTP ${response.status}).`,
      };
    } catch (err: any) {
      return {
        outcome: 'uncertain',
        providerMode: mode,
        ...(plan.referenceId
          ? {
              providerReference: plan.referenceId,
              providerRequestReference: plan.referenceId,
            }
          : {}),
        providerStatus: 'unknown',
        isSimulatedProvider: false,
        error: err?.message || `Délai dépassé ou erreur réseau vers le PSP ${mode}.`,
      };
    }
  };
}

function timingSafeHexEqual(receivedHex: string, expectedHex: string): boolean {
  const cleanReceived = receivedHex.trim().toLowerCase();
  const cleanExpected = expectedHex.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanReceived) || !/^[a-f0-9]{64}$/.test(cleanExpected)) {
    return false;
  }
  const a = Buffer.from(cleanReceived, 'hex');
  const b = Buffer.from(cleanExpected, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function timingSafeStringEqual(received: string, expected: string): boolean {
  const a = Buffer.from(received, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseKvSignatureHeader(headerValue: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of headerValue.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim().toLowerCase();
    const val = part.slice(eqIdx + 1).trim();
    if (key && val) {
      out[key] = val;
    }
  }
  return out;
}

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return String(v[0] || '').trim();
      return typeof v === 'string' ? v.trim() : '';
    }
  }
  return '';
}

function isTimestampWithinTolerance(
  timestampRaw: string,
  nowSeconds: number,
  toleranceSeconds: number
): boolean {
  if (!/^\d{9,13}$/.test(timestampRaw.trim())) return false;
  let ts = Number(timestampRaw.trim());
  if (!Number.isFinite(ts)) return false;
  if (ts > 1e12) {
    ts = Math.floor(ts / 1000);
  }
  return Math.abs(nowSeconds - ts) <= toleranceSeconds;
}

/**
 * Vérification HMAC-SHA256 temps constant pour les webhooks entrants d'agrégateurs Mobile Money.
 */
export function verifyMobileMoneyWebhookSignature(params: {
  rawBody: string | Buffer;
  signatureHeader: string;
  secret: string;
}): boolean {
  const { rawBody, signatureHeader, secret } = params;
  if (!secret || secret.length < 16 || !signatureHeader) {
    return false;
  }
  const cleanHeader = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanHeader)) {
    return false;
  }
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
  return timingSafeHexEqual(cleanHeader, expectedHex);
}

export interface OfficialWebhookVerificationResult {
  valid: boolean;
  provider: string;
  reason?: string;
  timestampSeconds?: number;
  requiresServerLookup?: boolean;
}

/**
 * Vérifie de manière cryptographique (temps constant) et anti-rejeu temporel les webhooks
 * officiels des agrégateurs Mobile Money supportés :
 * - SasPay (`X-Webhook-Signature` + `X-Webhook-Timestamp` + `X-Webhook-Event`, payload signé `${t}.${rawBody}`)
 * - Wave (`Wave-Signature: t=...,v1=...`, payload signé `${t}.${rawBody}`)
 * - Kkiapay (`x-kkiapay-secret` + cross-check S2S API recommandé)
 * - MTN MoMo (`x-callback-token` / `x-momo-callback-token` + cross-check S2S API obligatoire)
 * - Signature générique HMAC (`x-webhook-signature` / `x-signature` avec `t=...,v1=...` ou `sha256=...`)
 */
export function verifyOfficialMobileMoneyWebhook(params: {
  configuredMode: PayoutProviderMode | string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string | Buffer;
  secret: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): OfficialWebhookVerificationResult {
  const {
    configuredMode,
    headers,
    rawBody,
    secret,
    nowSeconds = Math.floor(Date.now() / 1000),
    toleranceSeconds = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  } = params;

  if (!secret || secret.trim().length < 16) {
    return { valid: false, provider: String(configuredMode || 'unknown'), reason: 'Secret webhook serveur absent ou trop court.' };
  }

  const rawStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const waveHeader = readHeader(headers, 'wave-signature') || readHeader(headers, 'x-wave-signature');
  const kkiaHeader = readHeader(headers, 'x-kkiapay-secret');
  const momoHeader = readHeader(headers, 'x-momo-callback-token') || readHeader(headers, 'x-callback-token');
  const genericHeader =
    readHeader(headers, 'x-webhook-signature') ||
    readHeader(headers, 'x-signature') ||
    readHeader(headers, 'x-hub-signature-256');
  const genericTimestampHeader = readHeader(headers, 'x-webhook-timestamp') || readHeader(headers, 'x-timestamp');

  const verifyTimestampedHmac = (
    providerName: string,
    headerVal: string,
    sigKey: string
  ): OfficialWebhookVerificationResult => {
    if (!headerVal) {
      return { valid: false, provider: providerName, reason: `En-tête de signature ${providerName} manquant.` };
    }
    const kv = parseKvSignatureHeader(headerVal);
    const t = kv.t;
    const sig = kv[sigKey];
    if (!t || !sig) {
      return { valid: false, provider: providerName, reason: `Format d'en-tête ${providerName} invalide.` };
    }
    if (!isTimestampWithinTolerance(t, nowSeconds, toleranceSeconds)) {
      return { valid: false, provider: providerName, reason: `Horodatage webhook ${providerName} expiré ou hors fenêtre anti-rejeu.` };
    }
    const expectedHex = crypto
      .createHmac('sha256', secret)
      .update(`${t}.${rawStr}`, 'utf8')
      .digest('hex');
    if (!timingSafeHexEqual(sig, expectedHex)) {
      return { valid: false, provider: providerName, reason: `Signature cryptographique ${providerName} invalide.` };
    }
    return {
      valid: true,
      provider: providerName,
      timestampSeconds: Number(t),
    };
  };

  const saspayEventHeader = readHeader(headers, 'x-webhook-event');
  const saspaySigHeader = readHeader(headers, 'x-webhook-signature');
  const saspayTimestampHeader = readHeader(headers, 'x-webhook-timestamp');

  const verifySasPayHmac = (): OfficialWebhookVerificationResult => {
    if (!saspaySigHeader) {
      return { valid: false, provider: 'saspay', reason: 'En-tête X-Webhook-Signature manquant.' };
    }
    if (!saspayTimestampHeader) {
      return { valid: false, provider: 'saspay', reason: 'En-tête X-Webhook-Timestamp manquant.' };
    }
    if (!isTimestampWithinTolerance(saspayTimestampHeader, nowSeconds, toleranceSeconds)) {
      return {
        valid: false,
        provider: 'saspay',
        reason: 'Horodatage webhook SasPay expiré ou hors fenêtre anti-rejeu (5 minutes).',
      };
    }
    const cleanSig = saspaySigHeader.trim().replace(/^sha256=/i, '').toLowerCase();
    const expectedHex = crypto
      .createHmac('sha256', secret)
      .update(`${saspayTimestampHeader.trim()}.${rawStr}`, 'utf8')
      .digest('hex');
    if (!timingSafeHexEqual(cleanSig, expectedHex)) {
      return {
        valid: false,
        provider: 'saspay',
        reason: 'Signature cryptographique SasPay invalide.',
      };
    }
    return {
      valid: true,
      provider: 'saspay',
      timestampSeconds: Number(saspayTimestampHeader),
      requiresServerLookup: true,
    };
  };

  const normalizedMode = String(configuredMode || '').trim().toLowerCase();

  if (normalizedMode === 'saspay') {
    return verifySasPayHmac();
  }
  if (normalizedMode === 'wave') {
    return verifyTimestampedHmac('wave', waveHeader, 'v1');
  }
  if (normalizedMode === 'kkiapay') {
    if (!kkiaHeader) {
      return { valid: false, provider: 'kkiapay', reason: 'En-tête x-kkiapay-secret manquant.' };
    }
    if (genericTimestampHeader && !isTimestampWithinTolerance(genericTimestampHeader, nowSeconds, toleranceSeconds)) {
      return { valid: false, provider: 'kkiapay', reason: 'Horodatage webhook Kkiapay hors fenêtre anti-rejeu.' };
    }
    if (!timingSafeStringEqual(kkiaHeader, secret)) {
      return { valid: false, provider: 'kkiapay', reason: 'Secret webhook Kkiapay invalide.' };
    }
    return { valid: true, provider: 'kkiapay', requiresServerLookup: true };
  }
  if (normalizedMode === 'mtn_momo') {
    if (!momoHeader) {
      return { valid: false, provider: 'mtn_momo', reason: 'Jeton callback MTN MoMo manquant.' };
    }
    if (genericTimestampHeader && !isTimestampWithinTolerance(genericTimestampHeader, nowSeconds, toleranceSeconds)) {
      return { valid: false, provider: 'mtn_momo', reason: 'Horodatage webhook MTN MoMo hors fenêtre anti-rejeu.' };
    }
    if (!timingSafeStringEqual(momoHeader, secret)) {
      return { valid: false, provider: 'mtn_momo', reason: 'Jeton callback MTN MoMo invalide.' };
    }
    return { valid: true, provider: 'mtn_momo', requiresServerLookup: true };
  }

  // Hors mode spécifique (test/dev uniquement), détecte l'en-tête officiel présent tout en exigeant une signature stricte
  if (saspayEventHeader || (saspaySigHeader && saspayTimestampHeader)) {
    return verifySasPayHmac();
  }
  if (waveHeader) return verifyTimestampedHmac('wave', waveHeader, 'v1');
  if (kkiaHeader) {
    if (genericTimestampHeader && !isTimestampWithinTolerance(genericTimestampHeader, nowSeconds, toleranceSeconds)) {
      return { valid: false, provider: 'kkiapay', reason: 'Horodatage webhook Kkiapay hors fenêtre anti-rejeu.' };
    }
    return timingSafeStringEqual(kkiaHeader, secret)
      ? { valid: true, provider: 'kkiapay', requiresServerLookup: true }
      : { valid: false, provider: 'kkiapay', reason: 'Secret webhook Kkiapay invalide.' };
  }
  if (momoHeader) {
    if (genericTimestampHeader && !isTimestampWithinTolerance(genericTimestampHeader, nowSeconds, toleranceSeconds)) {
      return { valid: false, provider: 'mtn_momo', reason: 'Horodatage webhook MTN MoMo hors fenêtre anti-rejeu.' };
    }
    return timingSafeStringEqual(momoHeader, secret)
      ? { valid: true, provider: 'mtn_momo', requiresServerLookup: true }
      : { valid: false, provider: 'mtn_momo', reason: 'Jeton callback MTN MoMo invalide.' };
  }
  if (genericHeader) {
    if (genericHeader.includes('t=') && genericHeader.includes('v1=')) {
      return verifyTimestampedHmac('mobile_money', genericHeader, 'v1');
    }
    if (genericTimestampHeader && !isTimestampWithinTolerance(genericTimestampHeader, nowSeconds, toleranceSeconds)) {
      return { valid: false, provider: 'mobile_money', reason: 'Horodatage webhook hors fenêtre anti-rejeu.' };
    }
    const ok = verifyMobileMoneyWebhookSignature({
      rawBody: rawStr,
      signatureHeader: genericHeader,
      secret,
    });
    return ok
      ? { valid: true, provider: 'mobile_money' }
      : { valid: false, provider: 'mobile_money', reason: 'Signature HMAC-SHA256 webhook invalide.' };
  }

  return {
    valid: false,
    provider: normalizedMode || 'unknown',
    reason: 'Aucun en-tête de signature Mobile Money valide fourni.',
  };
}

export interface ServerTransactionVerificationResult {
  verified: boolean;
  status?: 'paid' | 'pending' | 'failed' | 'unknown';
  payoutStatus?: 'succeeded' | 'failed' | 'pending' | 'unknown';
  definitiveFailure?: boolean;
  rawStatus?: string;
  amountFCFA?: number;
  currency?: string;
  orderDocId?: string;
  providerReference?: string;
  beneficiaryPhone?: string;
  providerMode?: string;
  checkedAt?: number;
  statusSource?: string;
  httpStatus?: number;
  code?: string;
  error?: string;
}

export function resolvePayoutRequestReference(
  mode: string | undefined,
  req: PayoutProviderRequest
): string | undefined {
  const normalized = String(mode || '').trim().toLowerCase();
  if (normalized === 'mtn_momo') {
    return deriveDeterministicUuidV4(`mtn_momo:${req.uid}:${req.idempotencyKey}`);
  }
  return undefined;
}

/**
 * Interroge directement l'API serveur du prestataire Mobile Money (S2S) pour vérifier
 * l'état réel, la devise et le montant exact d'une transaction ou d'un payout.
 */
export async function verifyTransactionWithMobileMoneyApi(params: {
  mode: PayoutProviderMode | string;
  baseUrl: string;
  apiKey: string;
  providerReference: string;
  resourceType?: 'transaction' | 'payout';
  env?: NodeJS.ProcessEnv;
  httpGet?: MobileMoneyHttpGetter;
  httpPost?: MobileMoneyHttpPoster;
}): Promise<ServerTransactionVerificationResult> {
  const {
    mode,
    baseUrl,
    apiKey,
    providerReference,
    resourceType = 'transaction',
    env,
    httpGet,
    httpPost,
  } = params;
  const checkedAt = Date.now();
  const normalizedMode = String(mode || '').trim().toLowerCase();
  const cleanRef = providerReference.trim();

  if (resourceType === 'payout') {
    const cap =
      normalizedMode in MOBILE_MONEY_PROVIDER_CAPABILITIES
        ? MOBILE_MONEY_PROVIDER_CAPABILITIES[
            normalizedMode as Exclude<PayoutProviderMode, 'simulator'>
          ]
        : undefined;
    if (!cap || !cap.supportsPayoutStatusLookup) {
      return {
        verified: false,
        status: 'unknown',
        payoutStatus: 'unknown',
        definitiveFailure: false,
        providerMode: normalizedMode,
        checkedAt,
        statusSource: 'psp_capability_guard',
        code: 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED',
        error: `Le prestataire "${normalizedMode || 'inconnu'}" ne prend pas en charge la vérification S2S des payouts.`,
      };
    }
  }

  if (!cleanRef || isSimulatedProviderReference(cleanRef)) {
    return {
      verified: false,
      status: 'unknown',
      payoutStatus: 'unknown',
      definitiveFailure: false,
      providerMode: normalizedMode,
      checkedAt,
      statusSource: 'psp_input_guard',
      code: 'INVALID_PROVIDER_REFERENCE',
      error: 'Référence transactionnelle simulée ou invalide interdite.',
    };
  }
  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  if (!cleanBase || !apiKey.trim()) {
    return {
      verified: false,
      status: 'unknown',
      payoutStatus: 'unknown',
      definitiveFailure: false,
      providerMode: normalizedMode,
      checkedAt,
      statusSource: 'psp_config_guard',
      code: 'PSP_CONFIG_MISSING',
      error: 'Configuration API PSP serveur manquante pour la vérification directe.',
    };
  }

  try {
    const parsedUrl = new URL(cleanBase);
    if (parsedUrl.protocol !== 'https:') {
      return {
        verified: false,
        status: 'unknown',
        payoutStatus: 'unknown',
        definitiveFailure: false,
        providerMode: normalizedMode,
        checkedAt,
        statusSource: 'psp_config_guard',
        error: 'URL PSP HTTPS requise.',
      };
    }
  } catch {
    return {
      verified: false,
      status: 'unknown',
      payoutStatus: 'unknown',
      definitiveFailure: false,
      providerMode: normalizedMode,
      checkedAt,
      statusSource: 'psp_config_guard',
      error: 'URL PSP invalide.',
    };
  }

  let plan;
  try {
    plan = buildProviderVerifyRequestPlan({
      mode: normalizedMode,
      baseUrl: cleanBase,
      apiKey,
      providerReference: cleanRef,
      resourceType,
      env,
    });
  } catch (err: any) {
    return {
      verified: false,
      status: 'unknown',
      payoutStatus: 'unknown',
      definitiveFailure: false,
      providerMode: normalizedMode,
      checkedAt,
      statusSource: 'psp_plan_guard',
      code: err?.code || 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED',
      error: err?.message || 'Endpoint de vérification non pris en charge.',
    };
  }

  try {
    let response: { ok: boolean; status: number; json: () => Promise<any> };
    if (plan.method === 'POST') {
      const poster: MobileMoneyHttpPoster = httpPost || ((url, init) => fetch(url, init));
      response = await poster(plan.url, {
        method: 'POST',
        headers: plan.headers,
        body: plan.body || '{}',
        signal: AbortSignal.timeout(12_000),
      });
    } else {
      const getter: MobileMoneyHttpGetter = httpGet || ((url, init) => fetch(url, init));
      response = await getter(plan.url, {
        method: 'GET',
        headers: plan.headers,
        signal: AbortSignal.timeout(12_000),
      });
    }

    if (!response.ok) {
      return {
        verified: false,
        status: 'unknown',
        payoutStatus: 'unknown',
        definitiveFailure: false,
        providerMode: normalizedMode,
        httpStatus: response.status,
        checkedAt,
        statusSource: 'psp_s2s_http_error',
        code: response.status >= 500 ? 'PSP_HTTP_5XX' : 'PSP_HTTP_ERROR',
        error: `Vérification PSP directe refusée (HTTP ${response.status}).`,
      };
    }

    const body = await response.json().catch(() => ({}));
    const parsed = extractProviderTransactionPayload(normalizedMode, body);

    return {
      verified: true,
      status: parsed.status,
      payoutStatus: parsed.payoutStatus,
      definitiveFailure: parsed.isDefinitiveFailure,
      rawStatus: parsed.rawStatus,
      amountFCFA: parsed.amountFCFA,
      currency: parsed.currency,
      orderDocId: parsed.orderDocId,
      providerReference: parsed.providerReference || cleanRef,
      beneficiaryPhone: parsed.beneficiaryPhone,
      providerMode: normalizedMode,
      httpStatus: response.status,
      checkedAt,
      statusSource: 'psp_s2s_api',
    };
  } catch (err: any) {
    return {
      verified: false,
      status: 'unknown',
      payoutStatus: 'unknown',
      definitiveFailure: false,
      providerMode: normalizedMode,
      checkedAt,
      statusSource: 'psp_s2s_network_error',
      code: 'PSP_TIMEOUT_OR_NETWORK',
      error: err?.message || 'Erreur réseau lors de la vérification serveur auprès du PSP.',
    };
  }
}

export async function verifyPayoutStatusS2S(
  req: PayoutStatusVerificationRequest,
  options: {
    env?: NodeJS.ProcessEnv;
    httpGet?: MobileMoneyHttpGetter;
    httpPost?: MobileMoneyHttpPoster;
  } = {}
): Promise<PayoutStatusVerificationResult> {
  const env = options.env || process.env;
  const baseUrl = (env.MOBILE_MONEY_API_BASE_URL || '').trim();
  const apiKey = (env.MOBILE_MONEY_API_KEY || '').trim();
  const s2s = await verifyTransactionWithMobileMoneyApi({
    mode: req.providerMode,
    baseUrl,
    apiKey,
    providerReference: req.providerReference,
    resourceType: 'payout',
    env,
    httpGet: options.httpGet,
    httpPost: options.httpPost,
  });

  return {
    verified: s2s.verified,
    providerMode: s2s.providerMode || req.providerMode,
    providerReference: s2s.providerReference,
    status: s2s.payoutStatus || 'unknown',
    rawStatus: s2s.rawStatus,
    definitiveFailure: s2s.definitiveFailure === true,
    amountFCFA: s2s.amountFCFA,
    currency: s2s.currency,
    beneficiaryPhone: s2s.beneficiaryPhone,
    checkedAt: s2s.checkedAt || Date.now(),
    statusSource: s2s.statusSource || 'psp_s2s_api',
    httpStatus: s2s.httpStatus,
    code: s2s.code,
    error: s2s.error,
  };
}

// =========================================================================
// SASPAY — INTÉGRATION OFFICIELLE PAYIN / VERIFY / MY-RATES (Bénin BJ / XOF)
// Documentation : https://docs.saspay.me/
// PAYOUT volontairement isolé (liste blanche IP marchand requise).
// =========================================================================

export type SasPayCredentialSource =
  | 'sandbox_dedicated'
  | 'live_dedicated'
  | 'sandbox_legacy_temp'
  | 'none';

export interface SasPayConfig {
  ready: boolean;
  environment: 'sandbox' | 'live';
  declaredEnvironment: SasPayDeclaredEnvironment;
  baseUrl: string;
  apiKey: string;
  webhookSecret: string;
  apiKeyEnvVar?: string;
  webhookSecretEnvVar?: string;
  credentialSource: SasPayCredentialSource;
  legacySandboxFallbackActive: boolean;
  warnings: string[];
  enabledNetworks: string[];
  payoutSupported: false;
  missingEnvVars: string[];
  invalidReason?: string;
}

export function evaluateSasPayConfig(
  env: NodeJS.ProcessEnv = process.env
): SasPayConfig {
  const envCheck = validateSasPayEnvironmentAndUrl(env);
  const enabledNetworks = getSasPayEnabledNetworks(env);
  const warnings: string[] = [];
  const missingEnvVars: string[] = [];

  if (!envCheck.urlValid) {
    if (envCheck.declaredEnvironment === 'missing' || envCheck.declaredEnvironment === 'invalid') {
      missingEnvVars.push('SASPAY_ENVIRONMENT (sandbox | live)');
    } else {
      missingEnvVars.push('SASPAY_API_BASE_URL');
    }
    return {
      ready: false,
      environment: envCheck.environment === 'live' ? 'live' : 'sandbox',
      declaredEnvironment: envCheck.declaredEnvironment,
      baseUrl: '',
      apiKey: '',
      webhookSecret: '',
      credentialSource: 'none',
      legacySandboxFallbackActive: false,
      warnings,
      enabledNetworks,
      payoutSupported: false,
      missingEnvVars,
      invalidReason:
        envCheck.error ||
        'Incohérence SasPay : configuration SASPAY_ENVIRONMENT / SASPAY_API_BASE_URL invalide.',
    };
  }

  const sandboxKey = (env.SASPAY_SANDBOX_API_KEY || '').trim();
  const sandboxSecret = (env.SASPAY_SANDBOX_WEBHOOK_SECRET || '').trim();
  const liveKey = (env.SASPAY_LIVE_API_KEY || '').trim();
  const liveSecret = (env.SASPAY_LIVE_WEBHOOK_SECRET || '').trim();
  const legacyKey = (env.SASPAY_API_KEY || '').trim();
  const legacySecret = (env.SASPAY_WEBHOOK_SECRET || '').trim();

  const crossEnvCollisionError =
    (sandboxKey && liveKey && sandboxKey === liveKey) ||
    (sandboxSecret && liveSecret && sandboxSecret === liveSecret)
      ? 'Incohérence SasPay : les identifiants Sandbox et Live ne doivent jamais être identiques.'
      : undefined;

  if (envCheck.declaredEnvironment === 'live') {
    if (sandboxKey || sandboxSecret) {
      warnings.push(
        'Variables SASPAY_SANDBOX_* détectées et ignorées en mode live. Conservez une isolation stricte par environnement.'
      );
    }
    if (legacyKey || legacySecret) {
      warnings.push(
        'Variables génériques SASPAY_API_KEY / SASPAY_WEBHOOK_SECRET ignorées en mode live. Utilisez exclusivement SASPAY_LIVE_API_KEY et SASPAY_LIVE_WEBHOOK_SECRET.'
      );
    }

    if (!liveKey) {
      missingEnvVars.push('SASPAY_LIVE_API_KEY');
    }
    if (!liveSecret || liveSecret.length < 16) {
      missingEnvVars.push('SASPAY_LIVE_WEBHOOK_SECRET (>= 16 caractères)');
    }

    const ready = missingEnvVars.length === 0 && !crossEnvCollisionError;
    return {
      ready,
      environment: 'live',
      declaredEnvironment: 'live',
      baseUrl: envCheck.baseUrl,
      apiKey: ready ? liveKey : '',
      webhookSecret: ready ? liveSecret : '',
      apiKeyEnvVar: 'SASPAY_LIVE_API_KEY',
      webhookSecretEnvVar: 'SASPAY_LIVE_WEBHOOK_SECRET',
      credentialSource: ready ? 'live_dedicated' : 'none',
      legacySandboxFallbackActive: false,
      warnings,
      enabledNetworks,
      payoutSupported: false,
      missingEnvVars,
      ...(ready
        ? {}
        : {
            invalidReason:
              crossEnvCollisionError ||
              `Intégration SasPay Live non configurée (${missingEnvVars.join(', ')}).`,
          }),
    };
  }

  // Mode sandbox strictement déclaré et URL validée sur sandbox-api.saspay.me
  if (liveKey || liveSecret) {
    warnings.push(
      'Variables SASPAY_LIVE_* détectées et ignorées en mode sandbox. Conservez une isolation stricte par environnement.'
    );
  }

  const hasAnyDedicatedSandbox = Boolean(sandboxKey || sandboxSecret);
  const hasAnyLegacy = Boolean(legacyKey || legacySecret);

  if (hasAnyDedicatedSandbox) {
    if (hasAnyLegacy) {
      warnings.push(
        'Variables génériques SASPAY_API_KEY / SASPAY_WEBHOOK_SECRET ignorées car les variables dédiées SASPAY_SANDBOX_* sont présentes.'
      );
    }
    if (!sandboxKey) {
      missingEnvVars.push('SASPAY_SANDBOX_API_KEY');
    }
    if (!sandboxSecret || sandboxSecret.length < 16) {
      missingEnvVars.push('SASPAY_SANDBOX_WEBHOOK_SECRET (>= 16 caractères)');
    }

    const ready = missingEnvVars.length === 0 && !crossEnvCollisionError;
    return {
      ready,
      environment: 'sandbox',
      declaredEnvironment: 'sandbox',
      baseUrl: envCheck.baseUrl,
      apiKey: ready ? sandboxKey : '',
      webhookSecret: ready ? sandboxSecret : '',
      apiKeyEnvVar: 'SASPAY_SANDBOX_API_KEY',
      webhookSecretEnvVar: 'SASPAY_SANDBOX_WEBHOOK_SECRET',
      credentialSource: ready ? 'sandbox_dedicated' : 'none',
      legacySandboxFallbackActive: false,
      warnings,
      enabledNetworks,
      payoutSupported: false,
      missingEnvVars,
      ...(ready
        ? {}
        : {
            invalidReason:
              crossEnvCollisionError ||
              `Intégration SasPay Sandbox non configurée (${missingEnvVars.join(', ')}).`,
          }),
    };
  }

  // Compatibilité temporaire Sandbox uniquement :
  // autorisée seulement si SASPAY_ENVIRONMENT=sandbox, URL explicite vérifiée
  // https://sandbox-api.saspay.me/api/v1, et aucune variable SASPAY_SANDBOX_* présente.
  if (hasAnyLegacy) {
    const legacyCollisionError =
      (legacyKey && liveKey && legacyKey === liveKey) ||
      (legacySecret && liveSecret && legacySecret === liveSecret)
        ? 'Incohérence SasPay : les identifiants Sandbox (compatibilité temporaire) ne doivent jamais être identiques aux identifiants Live.'
        : undefined;

    if (!envCheck.explicitUrlVerifiedSandbox) {
      missingEnvVars.push('SASPAY_SANDBOX_API_KEY');
      missingEnvVars.push('SASPAY_SANDBOX_WEBHOOK_SECRET (>= 16 caractères)');
      return {
        ready: false,
        environment: 'sandbox',
        declaredEnvironment: 'sandbox',
        baseUrl: envCheck.baseUrl,
        apiKey: '',
        webhookSecret: '',
        apiKeyEnvVar: 'SASPAY_SANDBOX_API_KEY',
        webhookSecretEnvVar: 'SASPAY_SANDBOX_WEBHOOK_SECRET',
        credentialSource: 'none',
        legacySandboxFallbackActive: false,
        warnings,
        enabledNetworks,
        payoutSupported: false,
        missingEnvVars,
        invalidReason:
          'Compatibilité temporaire SASPAY_API_KEY / SASPAY_WEBHOOK_SECRET refusée : définissez explicitement SASPAY_API_BASE_URL=https://sandbox-api.saspay.me/api/v1 ou migrez vers SASPAY_SANDBOX_API_KEY et SASPAY_SANDBOX_WEBHOOK_SECRET.',
      };
    }

    if (!legacyKey) {
      missingEnvVars.push('SASPAY_SANDBOX_API_KEY (ou compatibilité temporaire SASPAY_API_KEY)');
    }
    if (!legacySecret || legacySecret.length < 16) {
      missingEnvVars.push(
        'SASPAY_SANDBOX_WEBHOOK_SECRET (>= 16 caractères, ou compatibilité temporaire SASPAY_WEBHOOK_SECRET)'
      );
    }

    const ready = missingEnvVars.length === 0 && !legacyCollisionError;
    if (ready) {
      warnings.push(
        'Compatibilité temporaire Sandbox active (SASPAY_API_KEY / SASPAY_WEBHOOK_SECRET) : migrez vers SASPAY_SANDBOX_API_KEY et SASPAY_SANDBOX_WEBHOOK_SECRET puis retirez les variables génériques.'
      );
    }
    return {
      ready,
      environment: 'sandbox',
      declaredEnvironment: 'sandbox',
      baseUrl: envCheck.baseUrl,
      apiKey: ready ? legacyKey : '',
      webhookSecret: ready ? legacySecret : '',
      apiKeyEnvVar: 'SASPAY_API_KEY',
      webhookSecretEnvVar: 'SASPAY_WEBHOOK_SECRET',
      credentialSource: ready ? 'sandbox_legacy_temp' : 'none',
      legacySandboxFallbackActive: ready,
      warnings,
      enabledNetworks,
      payoutSupported: false,
      missingEnvVars,
      ...(ready
        ? {}
        : {
            invalidReason:
              legacyCollisionError ||
              `Intégration SasPay Sandbox non configurée (${missingEnvVars.join(', ')}).`,
          }),
    };
  }

  missingEnvVars.push('SASPAY_SANDBOX_API_KEY');
  missingEnvVars.push('SASPAY_SANDBOX_WEBHOOK_SECRET (>= 16 caractères)');
  return {
    ready: false,
    environment: 'sandbox',
    declaredEnvironment: 'sandbox',
    baseUrl: envCheck.baseUrl,
    apiKey: '',
    webhookSecret: '',
    apiKeyEnvVar: 'SASPAY_SANDBOX_API_KEY',
    webhookSecretEnvVar: 'SASPAY_SANDBOX_WEBHOOK_SECRET',
    credentialSource: 'none',
    legacySandboxFallbackActive: false,
    warnings,
    enabledNetworks,
    payoutSupported: false,
    missingEnvVars,
    invalidReason: `Intégration SasPay Sandbox non configurée (${missingEnvVars.join(', ')}).`,
  };
}

export interface SasPayCheckoutCreateResult {
  ok: boolean;
  status: number;
  code?: string;
  sessionId?: string;
  slug?: string;
  sessionStatus?: string;
  expiresAt?: string | null;
  providerTransactionId?: string;
  providerReference?: string;
  checkoutUrl?: string;
  environment?: 'sandbox' | 'live';
  error?: string;
}

export async function createSasPayCheckoutSessionOnServer(params: {
  amountFCFA: number;
  description: string;
  returnUrl?: string;
  customerEmail?: string;
  customerName?: string;
  customerPhone?: string;
  country?: string;
  metadata: Record<string, string | number | boolean>;
  env?: NodeJS.ProcessEnv;
  httpPost?: MobileMoneyHttpPoster;
}): Promise<SasPayCheckoutCreateResult> {
  const env = params.env || process.env;
  const cfg = evaluateSasPayConfig(env);
  if (!cfg.ready) {
    return {
      ok: false,
      status: 503,
      code: 'SASPAY_NOT_CONFIGURED',
      error: cfg.invalidReason || 'SasPay n’est pas encore configuré côté serveur.',
    };
  }

  const amountInt = Math.round(Number(params.amountFCFA) || 0);
  if (!Number.isFinite(amountInt) || amountInt <= 0) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AMOUNT',
      error: 'Montant XOF invalide pour SasPay.',
    };
  }

  const poster: MobileMoneyHttpPoster = params.httpPost || ((url, init) => fetch(url, init));
  const plan = buildSasPayCheckoutSessionPlan({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    amountFCFA: amountInt,
    description: params.description,
    country: params.country || 'BJ',
    customerEmail: params.customerEmail,
    customerName: params.customerName,
    customerPhone: params.customerPhone,
    returnUrl: params.returnUrl,
    metadata: params.metadata,
  });

  try {
    const res = await poster(plan.url, {
      method: 'POST',
      headers: plan.headers,
      body: plan.body || '{}',
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          status: 502,
          code: 'SASPAY_AUTH_FAILED',
          error: `Authentification SasPay refusée. Vérifiez ${cfg.apiKeyEnvVar || (cfg.environment === 'live' ? 'SASPAY_LIVE_API_KEY' : 'SASPAY_SANDBOX_API_KEY')} côté serveur.`,
        };
      }
      return {
        ok: false,
        status: res.status >= 400 && res.status < 500 ? 400 : 502,
        code: 'SASPAY_CREATE_FAILED',
        error:
          typeof body?.message === 'string' && body.message.trim()
            ? body.message.trim().slice(0, 200)
            : typeof body?.error === 'string' && body.error.trim()
              ? body.error.trim().slice(0, 200)
              : `Création de session SasPay refusée (HTTP ${res.status}).`,
      };
    }

    const data = body?.data && typeof body.data === 'object' ? body.data : body;
    const sessionId =
      typeof data?.id === 'string' && data.id.trim()
        ? data.id.trim().slice(0, 128)
        : undefined;
    const slug =
      typeof data?.slug === 'string' && data.slug.trim()
        ? data.slug.trim().slice(0, 128)
        : undefined;
    const sessionStatus =
      typeof data?.status === 'string' && data.status.trim()
        ? data.status.trim().toUpperCase().slice(0, 32)
        : 'PENDING';
    const expiresAt =
      typeof data?.expires_at === 'string' && data.expires_at.trim()
        ? data.expires_at.trim().slice(0, 64)
        : null;
    const txId =
      typeof data?.transaction === 'string' && data.transaction.trim()
        ? data.transaction.trim().slice(0, 128)
        : undefined;
    const checkoutUrl =
      typeof data?.checkout_url === 'string' && /^https:\/\//i.test(data.checkout_url.trim())
        ? data.checkout_url.trim()
        : undefined;

    if (!sessionId || isSimulatedProviderReference(sessionId)) {
      return {
        ok: false,
        status: 502,
        code: 'SASPAY_MISSING_SESSION_ID',
        error: 'SasPay n’a pas retourné d’identifiant de session valide.',
      };
    }
    if (!checkoutUrl) {
      return {
        ok: false,
        status: 502,
        code: 'SASPAY_MISSING_CHECKOUT_URL',
        providerTransactionId: txId,
        error: 'URL de paiement hébergée SasPay (checkout_url) absente ou non HTTPS.',
      };
    }

    return {
      ok: true,
      status: 201,
      sessionId,
      slug,
      sessionStatus,
      expiresAt,
      providerTransactionId: txId,
      providerReference: sessionId,
      checkoutUrl,
      environment: cfg.environment,
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 502,
      code: 'SASPAY_NETWORK_ERROR',
      error: err?.message || 'Erreur réseau lors de la communication avec SasPay.',
    };
  }
}

export interface SasPayS2sVerifyResult {
  verified: boolean;
  status?: 'approved' | 'pending' | 'failed' | 'cancelled' | 'unknown';
  rawStatus?: string;
  providerTransactionId?: string;
  providerReference?: string;
  amountFCFA?: number;
  currency?: string;
  internalReference?: string;
  topupId?: string;
  orderDocId?: string;
  courierUid?: string;
  customMetadata?: Record<string, any>;
  error?: string;
}

export const SASPAY_S2S_DEFAULT_TIMEOUT_MS = 12_000;
export const SASPAY_WEBHOOK_S2S_TIMEOUT_MS = 8_000;

export async function verifySasPayPaymentS2S(params: {
  paymentId: string;
  env?: NodeJS.ProcessEnv;
  httpGet?: MobileMoneyHttpGetter;
  timeoutMs?: number;
}): Promise<SasPayS2sVerifyResult> {
  const env = params.env || process.env;
  const cfg = evaluateSasPayConfig(env);
  if (!cfg.ready) {
    return {
      verified: false,
      error:
        cfg.invalidReason ||
        'Configuration API SasPay manquante ou incohérente pour la vérification serveur.',
    };
  }
  const cleanId = String(params.paymentId || '').trim();
  if (!cleanId || isSimulatedProviderReference(cleanId)) {
    return {
      verified: false,
      error: 'Identifiant de paiement SasPay invalide ou simulé.',
    };
  }

  const plan = buildSasPayVerifyPaymentPlan({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    paymentId: cleanId,
  });

  const effectiveTimeoutMs =
    typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? Math.min(SASPAY_S2S_DEFAULT_TIMEOUT_MS, Math.max(100, Math.round(params.timeoutMs)))
      : SASPAY_S2S_DEFAULT_TIMEOUT_MS;

  try {
    const getter: MobileMoneyHttpGetter = params.httpGet || ((url, init) => fetch(url, init));
    const res = await getter(plan.url, {
      method: 'GET',
      headers: plan.headers,
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    });
    if (!res.ok) {
      return {
        verified: false,
        error:
          res.status === 401 || res.status === 403
            ? 'Authentification SasPay refusée lors de la vérification serveur.'
            : `Vérification serveur SasPay refusée (HTTP ${res.status}).`,
      };
    }
    const body = await res.json().catch(() => ({}));
    const parsed = extractProviderTransactionPayload('saspay', body);
    const raw = (parsed.rawStatus || '').toLowerCase();
    const mappedStatus: 'approved' | 'pending' | 'failed' | 'cancelled' | 'unknown' =
      raw === 'success' || raw === 'successful' || raw === 'paid' || raw === 'completed' || raw === 'approved'
        ? 'approved'
        : raw === 'cancelled' || raw === 'canceled'
          ? 'cancelled'
          : raw === 'failed' || raw === 'declined' || raw === 'expired' || raw === 'reversed' || raw === 'rejected'
            ? 'failed'
            : raw === 'pending' || raw === 'processing' || raw === 'initiated' || raw === 'created' || raw === 'open'
              ? 'pending'
              : 'unknown';

    return {
      verified: true,
      status: mappedStatus,
      rawStatus: raw || undefined,
      providerTransactionId: parsed.providerTransactionId || cleanId,
      providerReference: parsed.providerReference || cleanId,
      amountFCFA: parsed.amountFCFA,
      currency: parsed.currency,
      internalReference: parsed.internalReference,
      topupId: parsed.topupId,
      orderDocId: parsed.orderDocId,
      courierUid: parsed.courierUid,
      customMetadata: parsed.customMetadata,
    };
  } catch (err: any) {
    return {
      verified: false,
      error: err?.message || 'Erreur réseau lors de la vérification serveur SasPay.',
    };
  }
}

export interface SasPayMerchantRatesResult {
  ok: boolean;
  status: number;
  code?: string;
  environment?: 'sandbox' | 'live';
  rates?: Array<Record<string, any>>;
  error?: string;
}

/**
 * Récupère dynamiquement les tarifs personnalisés du compte marchand réel via
 * GET /api/v1/pricing/my-rates/ (ne fixe jamais de tarif arbitraire).
 */
export async function fetchSasPayMerchantRates(params?: {
  env?: NodeJS.ProcessEnv;
  httpGet?: MobileMoneyHttpGetter;
}): Promise<SasPayMerchantRatesResult> {
  const env = params?.env || process.env;
  const cfg = evaluateSasPayConfig(env);
  if (!cfg.ready) {
    return {
      ok: false,
      status: 503,
      code: 'SASPAY_NOT_CONFIGURED',
      error: cfg.invalidReason || 'SasPay n’est pas encore configuré côté serveur.',
    };
  }

  const plan = buildSasPayPricingRatesPlan({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
  });

  try {
    const getter: MobileMoneyHttpGetter = params?.httpGet || ((url, init) => fetch(url, init));
    const res = await getter(plan.url, {
      method: 'GET',
      headers: plan.headers,
      signal: AbortSignal.timeout(12_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status === 401 || res.status === 403 ? 502 : res.status,
        code: res.status === 401 || res.status === 403 ? 'SASPAY_AUTH_FAILED' : 'SASPAY_RATES_FAILED',
        error:
          res.status === 401 || res.status === 403
            ? 'Authentification SasPay refusée lors de la lecture des tarifs.'
            : `Impossible de récupérer les tarifs SasPay (HTTP ${res.status}).`,
      };
    }

    const rawData = body?.data !== undefined ? body.data : body;
    const list: Array<Record<string, any>> = Array.isArray(rawData)
      ? rawData
      : rawData && typeof rawData === 'object'
        ? [rawData]
        : [];

    return {
      ok: true,
      status: 200,
      environment: cfg.environment,
      rates: list,
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 502,
      code: 'SASPAY_NETWORK_ERROR',
      error: err?.message || 'Erreur réseau lors de la lecture des tarifs SasPay.',
    };
  }
}

export interface SasPayRemoteCheckoutSession {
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

function sanitizeSasPayCheckoutSession(raw: any): SasPayRemoteCheckoutSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 128) : '';
  if (!id) return null;
  const checkoutUrlRaw = typeof raw.checkout_url === 'string' ? raw.checkout_url.trim() : '';
  const returnUrlRaw = typeof raw.return_url === 'string' ? raw.return_url.trim() : '';
  const amtNum = Number(raw.amount ?? 0);
  return {
    id,
    slug: typeof raw.slug === 'string' ? raw.slug.trim().slice(0, 128) : null,
    checkoutUrl: checkoutUrlRaw && /^https:\/\//i.test(checkoutUrlRaw) ? checkoutUrlRaw : null,
    amount: raw.amount !== undefined && raw.amount !== null ? String(raw.amount) : '0.00',
    amountFCFA: Number.isFinite(amtNum) ? Math.round(amtNum) : 0,
    currency: typeof raw.currency === 'string' && raw.currency.trim() ? raw.currency.trim().toUpperCase() : 'XOF',
    description: typeof raw.description === 'string' ? raw.description.slice(0, 200) : '',
    country: typeof raw.country === 'string' ? raw.country.trim().toUpperCase().slice(0, 8) : undefined,
    customerEmail: typeof raw.customer_email === 'string' && raw.customer_email.trim() ? raw.customer_email.trim().slice(0, 160) : null,
    customerName: typeof raw.customer_name === 'string' && raw.customer_name.trim() ? raw.customer_name.trim().slice(0, 120) : null,
    customerPhone: typeof raw.customer_phone === 'string' && raw.customer_phone.trim() ? raw.customer_phone.trim().slice(0, 32) : null,
    returnUrl: returnUrlRaw && /^https:\/\//i.test(returnUrlRaw) ? returnUrlRaw : null,
    status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim().toUpperCase().slice(0, 32) : 'PENDING',
    transaction: typeof raw.transaction === 'string' && raw.transaction.trim() ? raw.transaction.trim().slice(0, 128) : null,
    expiresAt: typeof raw.expires_at === 'string' && raw.expires_at.trim() ? raw.expires_at.trim().slice(0, 64) : null,
    paidAt: typeof raw.paid_at === 'string' && raw.paid_at.trim() ? raw.paid_at.trim().slice(0, 64) : null,
    createdAt: typeof raw.created_at === 'string' && raw.created_at.trim() ? raw.created_at.trim().slice(0, 64) : null,
    updatedAt: typeof raw.updated_at === 'string' && raw.updated_at.trim() ? raw.updated_at.trim().slice(0, 64) : null,
    metadata:
      raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
        ? (raw.metadata as Record<string, any>)
        : null,
  };
}

export async function listSasPayCheckoutSessionsOnServer(params?: {
  status?: string;
  pageSize?: number;
  page?: number;
  env?: NodeJS.ProcessEnv;
  httpGet?: MobileMoneyHttpGetter;
}): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  environment?: 'sandbox' | 'live';
  sessions?: SasPayRemoteCheckoutSession[];
  count?: number;
  error?: string;
}> {
  const env = params?.env || process.env;
  const cfg = evaluateSasPayConfig(env);
  if (!cfg.ready) {
    return {
      ok: false,
      status: 503,
      code: 'SASPAY_NOT_CONFIGURED',
      error: cfg.invalidReason || 'SasPay n’est pas encore configuré côté serveur.',
    };
  }

  const plan = buildSasPayListCheckoutSessionsPlan({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    status: params?.status,
    pageSize: params?.pageSize ?? 50,
    page: params?.page,
  });

  try {
    const getter: MobileMoneyHttpGetter = params?.httpGet || ((url, init) => fetch(url, init));
    const res = await getter(plan.url, {
      method: 'GET',
      headers: plan.headers,
      signal: AbortSignal.timeout(12_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status === 401 || res.status === 403 ? 502 : res.status,
        code: res.status === 401 || res.status === 403 ? 'SASPAY_AUTH_FAILED' : 'SASPAY_LIST_FAILED',
        error:
          res.status === 401 || res.status === 403
            ? 'Authentification SasPay refusée lors de la liste des sessions checkout.'
            : `Impossible de lister les sessions checkout SasPay (HTTP ${res.status}).`,
      };
    }

    const rawList = Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.results)
        ? body.results
        : Array.isArray(body?.data?.results)
          ? body.data.results
          : Array.isArray(body)
            ? body
            : [];
    const sessions = rawList
      .map((item: any) => sanitizeSasPayCheckoutSession(item))
      .filter((item: SasPayRemoteCheckoutSession | null): item is SasPayRemoteCheckoutSession => Boolean(item));
    const count =
      typeof body?.count === 'number'
        ? body.count
        : typeof body?.data?.count === 'number'
          ? body.data.count
          : sessions.length;

    return {
      ok: true,
      status: 200,
      environment: cfg.environment,
      sessions,
      count,
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 502,
      code: 'SASPAY_NETWORK_ERROR',
      error: err?.message || 'Erreur réseau lors de la récupération des sessions SasPay.',
    };
  }
}

export async function getSasPayCheckoutSessionOnServer(params: {
  sessionId: string;
  env?: NodeJS.ProcessEnv;
  httpGet?: MobileMoneyHttpGetter;
}): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  environment?: 'sandbox' | 'live';
  session?: SasPayRemoteCheckoutSession;
  error?: string;
}> {
  const env = params.env || process.env;
  const cfg = evaluateSasPayConfig(env);
  if (!cfg.ready) {
    return {
      ok: false,
      status: 503,
      code: 'SASPAY_NOT_CONFIGURED',
      error: cfg.invalidReason || 'SasPay n’est pas encore configuré côté serveur.',
    };
  }
  const cleanId = String(params.sessionId || '').trim();
  if (!cleanId || isSimulatedProviderReference(cleanId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SESSION_ID',
      error: 'Identifiant de session checkout SasPay invalide.',
    };
  }

  const plan = buildSasPayGetCheckoutSessionPlan({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    sessionId: cleanId,
  });

  try {
    const getter: MobileMoneyHttpGetter = params.httpGet || ((url, init) => fetch(url, init));
    const res = await getter(plan.url, {
      method: 'GET',
      headers: plan.headers,
      signal: AbortSignal.timeout(12_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status === 404 ? 404 : res.status === 401 || res.status === 403 ? 502 : res.status,
        code: res.status === 404 ? 'SASPAY_SESSION_NOT_FOUND' : res.status === 401 || res.status === 403 ? 'SASPAY_AUTH_FAILED' : 'SASPAY_DETAIL_FAILED',
        error:
          res.status === 404
            ? 'Session checkout introuvable chez SasPay.'
            : `Impossible de lire la session SasPay (HTTP ${res.status}).`,
      };
    }

    const raw = body?.data && typeof body.data === 'object' ? body.data : body;
    const session = sanitizeSasPayCheckoutSession(raw);
    if (!session) {
      return {
        ok: false,
        status: 502,
        code: 'SASPAY_INVALID_RESPONSE',
        error: 'Réponse invalide reçue depuis SasPay.',
      };
    }

    return {
      ok: true,
      status: 200,
      environment: cfg.environment,
      session,
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 502,
      code: 'SASPAY_NETWORK_ERROR',
      error: err?.message || 'Erreur réseau lors de la lecture de la session SasPay.',
    };
  }
}

export async function getSasPayCheckoutSessionStatusOnServer(params: {
  sessionId: string;
  env?: NodeJS.ProcessEnv;
  httpGet?: MobileMoneyHttpGetter;
}): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  environment?: 'sandbox' | 'live';
  sessionId?: string;
  sessionStatus?: string;
  transaction?: string | null;
  paidAt?: string | null;
  expiresAt?: string | null;
  error?: string;
}> {
  const env = params.env || process.env;
  const cfg = evaluateSasPayConfig(env);
  if (!cfg.ready) {
    return {
      ok: false,
      status: 503,
      code: 'SASPAY_NOT_CONFIGURED',
      error: cfg.invalidReason || 'SasPay n’est pas encore configuré côté serveur.',
    };
  }
  const cleanId = String(params.sessionId || '').trim();
  if (!cleanId || isSimulatedProviderReference(cleanId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SESSION_ID',
      error: 'Identifiant de session checkout SasPay invalide.',
    };
  }

  const plan = buildSasPayCheckoutSessionStatusPlan({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    sessionId: cleanId,
  });

  try {
    const getter: MobileMoneyHttpGetter = params.httpGet || ((url, init) => fetch(url, init));
    const res = await getter(plan.url, {
      method: 'GET',
      headers: plan.headers,
      signal: AbortSignal.timeout(12_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status === 404 ? 404 : res.status === 401 || res.status === 403 ? 502 : res.status,
        code: res.status === 404 ? 'SASPAY_SESSION_NOT_FOUND' : 'SASPAY_STATUS_FAILED',
        error:
          res.status === 404
            ? 'Session checkout introuvable chez SasPay.'
            : `Impossible de vérifier le statut de la session SasPay (HTTP ${res.status}).`,
      };
    }

    const raw = body?.data && typeof body.data === 'object' ? body.data : body;
    return {
      ok: true,
      status: 200,
      environment: cfg.environment,
      sessionId: typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 128) : cleanId,
      sessionStatus:
        typeof raw?.status === 'string' && raw.status.trim()
          ? raw.status.trim().toUpperCase().slice(0, 32)
          : 'PENDING',
      transaction: typeof raw?.transaction === 'string' && raw.transaction.trim() ? raw.transaction.trim().slice(0, 128) : null,
      paidAt: typeof raw?.paid_at === 'string' && raw.paid_at.trim() ? raw.paid_at.trim().slice(0, 64) : null,
      expiresAt: typeof raw?.expires_at === 'string' && raw.expires_at.trim() ? raw.expires_at.trim().slice(0, 64) : null,
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 502,
      code: 'SASPAY_NETWORK_ERROR',
      error: err?.message || 'Erreur réseau lors du contrôle de statut SasPay.',
    };
  }
}

export async function cancelSasPayCheckoutSessionOnServer(params: {
  sessionId: string;
  env?: NodeJS.ProcessEnv;
  httpPost?: MobileMoneyHttpPoster;
}): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  environment?: 'sandbox' | 'live';
  sessionId?: string;
  sessionStatus?: string;
  error?: string;
}> {
  const env = params.env || process.env;
  const cfg = evaluateSasPayConfig(env);
  if (!cfg.ready) {
    return {
      ok: false,
      status: 503,
      code: 'SASPAY_NOT_CONFIGURED',
      error: cfg.invalidReason || 'SasPay n’est pas encore configuré côté serveur.',
    };
  }
  const cleanId = String(params.sessionId || '').trim();
  if (!cleanId || isSimulatedProviderReference(cleanId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SESSION_ID',
      error: 'Identifiant de session checkout SasPay invalide.',
    };
  }

  const plan = buildSasPayCancelCheckoutSessionPlan({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    sessionId: cleanId,
  });

  try {
    const poster: MobileMoneyHttpPoster = params.httpPost || ((url, init) => fetch(url, init));
    const res = await poster(plan.url, {
      method: 'POST',
      headers: plan.headers,
      body: plan.body || '{}',
      signal: AbortSignal.timeout(12_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status === 404 ? 404 : res.status === 401 || res.status === 403 ? 502 : res.status >= 400 && res.status < 500 ? 409 : 502,
        code: res.status === 404 ? 'SASPAY_SESSION_NOT_FOUND' : res.status === 401 || res.status === 403 ? 'SASPAY_AUTH_FAILED' : 'SASPAY_CANCEL_FAILED',
        error:
          typeof body?.message === 'string' && body.message.trim()
            ? body.message.trim().slice(0, 200)
            : typeof body?.error === 'string' && body.error.trim()
              ? body.error.trim().slice(0, 200)
              : `Annulation refusée par SasPay (HTTP ${res.status}).`,
      };
    }

    const raw = body?.data && typeof body.data === 'object' ? body.data : body;
    return {
      ok: true,
      status: 200,
      environment: cfg.environment,
      sessionId: typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 128) : cleanId,
      sessionStatus:
        typeof raw?.status === 'string' && raw.status.trim()
          ? raw.status.trim().toUpperCase().slice(0, 32)
          : 'CANCELLED',
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 502,
      code: 'SASPAY_NETWORK_ERROR',
      error: err?.message || 'Erreur réseau lors de l’annulation de la session SasPay.',
    };
  }
}
