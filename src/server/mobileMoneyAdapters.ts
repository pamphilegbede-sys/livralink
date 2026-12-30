/**
 * Adaptateurs officiels par prestataire Mobile Money pour LivraLink (Bénin — XOF).
 *
 * Chaque prestataire possède son propre contrat HTTP, ses en-têtes d'authentification,
 * ses règles de devise/pays et son mécanisme de vérification serveur-à-serveur (S2S).
 * Aucun endpoint n'est fabriqué : chaque contrat reflète la documentation officielle vérifiée.
 */

import crypto from 'crypto';
import type { PayoutProviderMode } from './mobileMoneyProvider';

export interface ProviderCapabilitySpec {
  mode: Exclude<PayoutProviderMode, 'simulator'>;
  displayName: string;
  availableInBenin: boolean;
  currency: 'XOF';
  supportsCollection: boolean;
  supportsDirectPayout: boolean;
  supportsPayoutStatusLookup: boolean;
  webhookHeader: string;
  signatureScheme: 'hmac_timestamp_dot_body' | 'static_secret_plus_s2s' | 'callback_token_plus_s2s';
  requiresS2sVerification: boolean;
  defaultProductionBaseUrl: string;
  defaultSandboxBaseUrl?: string;
  requiredEnvVars: string[];
  notes: string;
}

export const MOBILE_MONEY_PROVIDER_CAPABILITIES: Record<
  Exclude<PayoutProviderMode, 'simulator'>,
  ProviderCapabilitySpec
> = {
  saspay: {
    mode: 'saspay',
    displayName: 'SasPay',
    availableInBenin: true,
    currency: 'XOF',
    supportsCollection: true,
    supportsDirectPayout: false, // PAYOUT exige une liste blanche IP marchand ; isolé et bloqué par défaut
    supportsPayoutStatusLookup: false, // Aucun endpoint officiel de consultation payout vérifié
    webhookHeader: 'X-Webhook-Signature',
    signatureScheme: 'hmac_timestamp_dot_body',
    requiresS2sVerification: true,
    defaultProductionBaseUrl: 'https://api.saspay.me/api/v1',
    defaultSandboxBaseUrl: 'https://sandbox-api.saspay.me/api/v1',
    requiredEnvVars: [
      'SASPAY_ENVIRONMENT',
      'SASPAY_API_BASE_URL',
      'SASPAY_SANDBOX_API_KEY / SASPAY_LIVE_API_KEY',
      'SASPAY_SANDBOX_WEBHOOK_SECRET / SASPAY_LIVE_WEBHOOK_SECRET',
    ],
    notes:
      'Prestataire principal PAYIN Bénin (BJ / XOF). Réseau actif confirmé : mtn_bj (configurable via SASPAY_ENABLED_NETWORKS). Séparation stricte Sandbox/Live : SASPAY_SANDBOX_* en sandbox, SASPAY_LIVE_* en live. Les tarifs réels doivent être consultés via GET /api/v1/pricing/my-rates/. Les retraits sortants (PAYOUT) nécessitent une liste blanche IP marchand et restent isolés/désactivés par défaut.',
  },
  kkiapay: {
    mode: 'kkiapay',
    displayName: 'Kkiapay',
    availableInBenin: true,
    currency: 'XOF',
    supportsCollection: true,
    supportsDirectPayout: false,
    supportsPayoutStatusLookup: false, // Aucun endpoint officiel de consultation payout vérifié
    webhookHeader: 'x-kkiapay-secret',
    signatureScheme: 'static_secret_plus_s2s',
    requiresS2sVerification: true,
    defaultProductionBaseUrl: 'https://api.kkiapay.me',
    defaultSandboxBaseUrl: 'https://api.kkiapay.me',
    requiredEnvVars: [
      'MOBILE_MONEY_API_BASE_URL',
      'MOBILE_MONEY_API_KEY',
      'MOBILE_MONEY_WEBHOOK_SECRET',
      'KKIAPAY_PRIVATE_KEY',
      'KKIAPAY_SECRET_KEY',
    ],
    notes:
      'Collectes Bénin XOF vérifiées via POST /api/v1/transactions/status. Les retraits directs automatisés ne sont pas exposés dans le contrat REST public vérifié et restent bloqués (fail-closed) jusqu’à confirmation SDK/contrat marchand.',
  },
  mtn_momo: {
    mode: 'mtn_momo',
    displayName: 'MTN Mobile Money (Bénin)',
    availableInBenin: true,
    currency: 'XOF',
    supportsCollection: true,
    supportsDirectPayout: true,
    supportsPayoutStatusLookup: true, // GET /disbursement/v1_0/transfer/{X-Reference-Id}
    webhookHeader: 'x-callback-token',
    signatureScheme: 'callback_token_plus_s2s',
    requiresS2sVerification: true,
    defaultProductionBaseUrl: 'https://momoapi.momo.africa',
    defaultSandboxBaseUrl: 'https://sandbox.momodeveloper.mtn.com',
    requiredEnvVars: [
      'MOBILE_MONEY_API_BASE_URL',
      'MOBILE_MONEY_API_KEY',
      'MOBILE_MONEY_WEBHOOK_SECRET',
      'MTN_MOMO_SUBSCRIPTION_KEY',
      'MTN_MOMO_TARGET_ENVIRONMENT',
    ],
    notes:
      'Transferts asynchrones POST /disbursement/v1_0/transfer (HTTP 202 Accepted) suivis d’un callback ou polling GET /disbursement/v1_0/transfer/{X-Reference-Id}. Cible production Bénin : mtnbenin.',
  },
  wave: {
    mode: 'wave',
    displayName: 'Wave Business API',
    availableInBenin: false,
    currency: 'XOF',
    supportsCollection: true,
    supportsDirectPayout: true,
    supportsPayoutStatusLookup: true, // GET /v1/payout/{id}
    webhookHeader: 'Wave-Signature',
    signatureScheme: 'hmac_timestamp_dot_body',
    requiresS2sVerification: false,
    defaultProductionBaseUrl: 'https://api.wave.com',
    requiredEnvVars: [
      'MOBILE_MONEY_API_BASE_URL',
      'MOBILE_MONEY_API_KEY',
      'MOBILE_MONEY_WEBHOOK_SECRET',
    ],
    notes:
      'Wave n’opère pas de portefeuilles grand public locaux natifs au Bénin (+229). Les retraits vers +229 sont bloqués par défaut sauf WAVE_ALLOW_BENIN_CORRIDOR=true (accord transfrontalier spécifique).',
  },
};

export function normalizeBeninPhoneDigits(rawPhone?: string): string {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('229') && digits.length >= 11) {
    return digits;
  }
  if (digits.length === 8 || digits.length === 10) {
    return `229${digits}`;
  }
  return digits;
}

export function normalizeBeninE164Phone(rawPhone?: string): string {
  const digits = normalizeBeninPhoneDigits(rawPhone);
  return digits ? `+${digits}` : '';
}

export function isBeninPhoneNumber(rawPhone?: string): boolean {
  const digits = normalizeBeninPhoneDigits(rawPhone);
  return digits.startsWith('229');
}

/**
 * Génère un UUID v4 déterministe à partir d'une clé d'idempotence afin que
 * chaque retry d'un même retrait MTN MoMo réutilise le même `X-Reference-Id`.
 */
export function deriveDeterministicUuidV4(seed: string): string {
  const hash = crypto.createHash('sha256').update(seed, 'utf8').digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant RFC 4122
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface AdapterHttpRequestPlan {
  url: string;
  method: 'POST' | 'GET' | 'PUT';
  headers: Record<string, string>;
  body?: string;
  /** Pour MTN MoMo, identifiant UUID v4 transmis dans X-Reference-Id */
  referenceId?: string;
  /** Indique que HTTP 202 signifie « accepté en file asynchrone » et non « payé » */
  asyncAcceptedIsUncertain?: boolean;
}

export const SASPAY_DEFAULT_ENABLED_NETWORKS = ['mtn_bj'] as const;

export const SASPAY_SUPPORTED_PAYMENT_CHANNELS = [
  'mtn_bj',
  'moov_bj',
  'celtiis_bj',
  'card',
] as const;

export const SASPAY_DOCUMENTED_WEBHOOK_EVENTS = [
  'transaction.created',
  'transaction.success',
  'transaction.failed',
  'transaction.cancelled',
  'settlement.requested',
  'settlement.approved',
  'settlement.success',
  'settlement.failed',
  'settlement.cancelled',
  'wallet_transfer.requested',
  'wallet_transfer.completed',
  'wallet_transfer.rejected',
  'webhook.test',
] as const;

export type SasPayWebhookEvent = (typeof SASPAY_DOCUMENTED_WEBHOOK_EVENTS)[number];

/**
 * Retourne les canaux de paiement SasPay Bénin activés (`mtn_bj`, `moov_bj`, `celtiis_bj`, `card`).
 * Par défaut seul `mtn_bj` est supposé actif ; configurez
 * `SASPAY_ENABLED_NETWORKS="mtn_bj,moov_bj,celtiis_bj,card"` une fois les canaux activés sur SasPay.
 */
export function getSasPayEnabledNetworks(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = String(env.SASPAY_ENABLED_NETWORKS || '').trim();
  if (!raw) return [...SASPAY_DEFAULT_ENABLED_NETWORKS];
  const parsed = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[a-z0-9_]{2,32}$/.test(s));
  return parsed.length > 0 ? Array.from(new Set(parsed)) : [...SASPAY_DEFAULT_ENABLED_NETWORKS];
}

export const SASPAY_SANDBOX_HOST = 'sandbox-api.saspay.me';
export const SASPAY_LIVE_HOST = 'api.saspay.me';
export const SASPAY_SANDBOX_DEFAULT_BASE_URL = 'https://sandbox-api.saspay.me/api/v1';
export const SASPAY_LIVE_DEFAULT_BASE_URL = 'https://api.saspay.me/api/v1';

export type SasPayDeclaredEnvironment = 'sandbox' | 'live' | 'missing' | 'invalid';

export interface SasPayEnvironmentValidation {
  declaredEnvironment: SasPayDeclaredEnvironment;
  environment: 'sandbox' | 'live' | 'unconfigured';
  baseUrl: string;
  explicitUrl: string;
  explicitUrlVerifiedSandbox: boolean;
  explicitUrlVerifiedLive: boolean;
  urlValid: boolean;
  error?: string;
}

/**
 * Valide de manière strictement fail-closed SASPAY_ENVIRONMENT et SASPAY_API_BASE_URL.
 * - Aucune déduction silencieuse vers `live` à partir d'une URL arbitraire.
 * - Aucun repli silencieux d'un environnement manquant/invalide vers `sandbox`.
 * - HTTPS obligatoire, aucun identifiant/query/fragment, chemin exact `/api/v1`,
 *   et correspondance exacte d'hôte (`sandbox-api.saspay.me` vs `api.saspay.me`).
 */
export function validateSasPayEnvironmentAndUrl(
  env: NodeJS.ProcessEnv = process.env
): SasPayEnvironmentValidation {
  const rawEnvOriginal = String(env.SASPAY_ENVIRONMENT || '').trim();
  const rawEnv = rawEnvOriginal.toLowerCase();
  const explicitUrlRaw = String(env.SASPAY_API_BASE_URL || '').trim().replace(/\/+$/, '');

  let declaredEnvironment: SasPayDeclaredEnvironment;
  if (!rawEnv) {
    declaredEnvironment = 'missing';
  } else if (rawEnv === 'sandbox') {
    declaredEnvironment = 'sandbox';
  } else if (rawEnv === 'live' || rawEnv === 'production') {
    declaredEnvironment = 'live';
  } else {
    declaredEnvironment = 'invalid';
  }

  if (declaredEnvironment === 'missing') {
    return {
      declaredEnvironment,
      environment: 'unconfigured',
      baseUrl: '',
      explicitUrl: explicitUrlRaw,
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: false,
      error:
        'Incohérence SasPay : SASPAY_ENVIRONMENT est requis (valeurs autorisées : "sandbox" ou "live").',
    };
  }

  if (declaredEnvironment === 'invalid') {
    return {
      declaredEnvironment,
      environment: 'unconfigured',
      baseUrl: '',
      explicitUrl: explicitUrlRaw,
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: false,
      error: `Incohérence SasPay : SASPAY_ENVIRONMENT invalide ("${rawEnvOriginal.slice(0, 32)}"). Valeurs autorisées : "sandbox" ou "live".`,
    };
  }

  const expectedHost =
    declaredEnvironment === 'sandbox' ? SASPAY_SANDBOX_HOST : SASPAY_LIVE_HOST;
  const defaultBaseUrl =
    declaredEnvironment === 'sandbox'
      ? MOBILE_MONEY_PROVIDER_CAPABILITIES.saspay.defaultSandboxBaseUrl ||
        SASPAY_SANDBOX_DEFAULT_BASE_URL
      : MOBILE_MONEY_PROVIDER_CAPABILITIES.saspay.defaultProductionBaseUrl ||
        SASPAY_LIVE_DEFAULT_BASE_URL;

  if (!explicitUrlRaw) {
    return {
      declaredEnvironment,
      environment: declaredEnvironment,
      baseUrl: defaultBaseUrl,
      explicitUrl: '',
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: true,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(explicitUrlRaw);
  } catch {
    return {
      declaredEnvironment,
      environment: declaredEnvironment,
      baseUrl: '',
      explicitUrl: explicitUrlRaw,
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: false,
      error: 'Incohérence SasPay : SASPAY_API_BASE_URL est une URL invalide.',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      declaredEnvironment,
      environment: declaredEnvironment,
      baseUrl: '',
      explicitUrl: explicitUrlRaw,
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: false,
      error: 'Incohérence SasPay : SASPAY_API_BASE_URL doit obligatoirement utiliser HTTPS.',
    };
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return {
      declaredEnvironment,
      environment: declaredEnvironment,
      baseUrl: '',
      explicitUrl: explicitUrlRaw,
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: false,
      error:
        'Incohérence SasPay : SASPAY_API_BASE_URL ne doit contenir ni identifiants, ni paramètres de requête, ni fragment.',
    };
  }

  if (parsed.port && parsed.port !== '443') {
    return {
      declaredEnvironment,
      environment: declaredEnvironment,
      baseUrl: '',
      explicitUrl: explicitUrlRaw,
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: false,
      error: 'Incohérence SasPay : port HTTPS non standard interdit pour SASPAY_API_BASE_URL.',
    };
  }

  const host = parsed.hostname.toLowerCase();
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');

  if (declaredEnvironment === 'live' && host === SASPAY_SANDBOX_HOST) {
    return {
      declaredEnvironment,
      environment: 'live',
      baseUrl: '',
      explicitUrl: explicitUrlRaw,
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: false,
      error: `Incohérence SasPay : SASPAY_ENVIRONMENT=live mais SASPAY_API_BASE_URL pointe vers l'hôte sandbox (${SASPAY_SANDBOX_HOST}).`,
    };
  }

  if (declaredEnvironment === 'sandbox' && host === SASPAY_LIVE_HOST) {
    return {
      declaredEnvironment,
      environment: 'sandbox',
      baseUrl: '',
      explicitUrl: explicitUrlRaw,
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: false,
      error: `Incohérence SasPay : SASPAY_ENVIRONMENT=sandbox mais SASPAY_API_BASE_URL pointe vers l'hôte live (${SASPAY_LIVE_HOST}).`,
    };
  }

  if (host !== expectedHost) {
    return {
      declaredEnvironment,
      environment: declaredEnvironment,
      baseUrl: '',
      explicitUrl: explicitUrlRaw,
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: false,
      error: `Incohérence SasPay : pour SASPAY_ENVIRONMENT=${declaredEnvironment}, l'hôte attendu est exactement ${expectedHost}.`,
    };
  }

  if (normalizedPath !== '/api/v1') {
    return {
      declaredEnvironment,
      environment: declaredEnvironment,
      baseUrl: '',
      explicitUrl: explicitUrlRaw,
      explicitUrlVerifiedSandbox: false,
      explicitUrlVerifiedLive: false,
      urlValid: false,
      error: 'Incohérence SasPay : SASPAY_API_BASE_URL doit se terminer exactement par /api/v1.',
    };
  }

  const canonicalUrl = `https://${host}${normalizedPath}`;
  return {
    declaredEnvironment,
    environment: declaredEnvironment,
    baseUrl: canonicalUrl,
    explicitUrl: canonicalUrl,
    explicitUrlVerifiedSandbox:
      declaredEnvironment === 'sandbox' && canonicalUrl === SASPAY_SANDBOX_DEFAULT_BASE_URL,
    explicitUrlVerifiedLive:
      declaredEnvironment === 'live' && canonicalUrl === SASPAY_LIVE_DEFAULT_BASE_URL,
    urlValid: true,
  };
}

export function resolveSasPayBaseUrl(env: NodeJS.ProcessEnv = process.env): {
  baseUrl: string;
  environment: 'sandbox' | 'live';
} {
  const validated = validateSasPayEnvironmentAndUrl(env);
  return {
    baseUrl: validated.baseUrl,
    environment: validated.environment === 'live' ? 'live' : 'sandbox',
  };
}

/**
 * Construit la requête officielle SasPay POST /api/v1/checkout-sessions/.
 * Attention : cet endpoint ne documente pas d'en-tête Idempotency-Key ;
 * la prévention des doublons doit être verrouillée côté LivraLink (Firestore).
 */
export function buildSasPayCheckoutSessionPlan(params: {
  baseUrl: string;
  apiKey: string;
  amountFCFA: number;
  description: string;
  country?: string;
  customerEmail?: string;
  customerName?: string;
  customerPhone?: string;
  returnUrl?: string;
  metadata: Record<string, string | number | boolean>;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const amountInt = Math.max(0, Math.round(Number(params.amountFCFA) || 0));
  const payload: Record<string, any> = {
    amount: amountInt.toFixed(2),
    currency: 'XOF',
    country: (params.country || 'BJ').trim().toUpperCase(),
    description: params.description.trim().slice(0, 180) || 'Paiement LivraLink',
    metadata: params.metadata,
  };
  if (params.customerEmail && params.customerEmail.trim()) {
    payload.customer_email = params.customerEmail.trim();
  }
  if (params.customerName && params.customerName.trim()) {
    payload.customer_name = params.customerName.trim().slice(0, 120);
  }
  if (params.customerPhone && params.customerPhone.trim()) {
    payload.customer_phone = normalizeBeninE164Phone(params.customerPhone.trim()) || params.customerPhone.trim().slice(0, 32);
  }
  if (params.returnUrl && /^https:\/\//i.test(params.returnUrl.trim())) {
    payload.return_url = params.returnUrl.trim();
  }
  return {
    url: `${cleanBase}/checkout-sessions/`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'X-LivraLink-Provider': 'saspay',
    },
    body: JSON.stringify(payload),
  };
}

/**
 * Construit la requête officielle SasPay GET /api/v1/checkout-sessions/.
 */
export function buildSasPayListCheckoutSessionsPlan(params: {
  baseUrl: string;
  apiKey: string;
  status?: string;
  pageSize?: number;
  page?: number;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const qs = new URLSearchParams();
  const normalizedStatus = String(params.status || '').trim().toUpperCase();
  if (['PENDING', 'PAID', 'EXPIRED', 'CANCELLED'].includes(normalizedStatus)) {
    qs.set('status', normalizedStatus);
  }
  if (typeof params.pageSize === 'number' && Number.isFinite(params.pageSize)) {
    qs.set('page_size', String(Math.min(100, Math.max(1, Math.round(params.pageSize)))));
  }
  if (typeof params.page === 'number' && Number.isFinite(params.page) && params.page >= 1) {
    qs.set('page', String(Math.round(params.page)));
  }
  const query = qs.toString();
  return {
    url: `${cleanBase}/checkout-sessions/${query ? `?${query}` : ''}`,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'X-LivraLink-Provider': 'saspay',
    },
  };
}

/**
 * Construit la requête officielle SasPay GET /api/v1/checkout-sessions/{id}/.
 */
export function buildSasPayGetCheckoutSessionPlan(params: {
  baseUrl: string;
  apiKey: string;
  sessionId: string;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const cleanId = encodeURIComponent(params.sessionId.trim());
  return {
    url: `${cleanBase}/checkout-sessions/${cleanId}/`,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'X-LivraLink-Provider': 'saspay',
    },
  };
}

/**
 * Construit la requête officielle SasPay GET /api/v1/checkout-sessions/{id}/status/.
 */
export function buildSasPayCheckoutSessionStatusPlan(params: {
  baseUrl: string;
  apiKey: string;
  sessionId: string;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const cleanId = encodeURIComponent(params.sessionId.trim());
  return {
    url: `${cleanBase}/checkout-sessions/${cleanId}/status/`,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'X-LivraLink-Provider': 'saspay',
    },
  };
}

/**
 * Construit la requête officielle SasPay POST /api/v1/checkout-sessions/{id}/cancel/.
 */
export function buildSasPayCancelCheckoutSessionPlan(params: {
  baseUrl: string;
  apiKey: string;
  sessionId: string;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const cleanId = encodeURIComponent(params.sessionId.trim());
  return {
    url: `${cleanBase}/checkout-sessions/${cleanId}/cancel/`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'X-LivraLink-Provider': 'saspay',
    },
    body: JSON.stringify({}),
  };
}

/**
 * Construit la requête officielle SasPay GET /api/v1/payments/{payment_id}/verify/.
 */
export function buildSasPayVerifyPaymentPlan(params: {
  baseUrl: string;
  apiKey: string;
  paymentId: string;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const cleanId = encodeURIComponent(params.paymentId.trim());
  return {
    url: `${cleanBase}/payments/${cleanId}/verify/`,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'X-LivraLink-Provider': 'saspay',
    },
  };
}

/**
 * Construit la requête officielle SasPay GET /api/v1/pricing/my-rates/.
 */
export function buildSasPayPricingRatesPlan(params: {
  baseUrl: string;
  apiKey: string;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  return {
    url: `${cleanBase}/pricing/my-rates/`,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'X-LivraLink-Provider': 'saspay',
    },
  };
}

export function buildMtnMomoDisbursementPlan(params: {
  baseUrl: string;
  accessToken: string;
  subscriptionKey: string;
  targetEnvironment: string;
  callbackUrl?: string;
  uid: string;
  amount: number;
  idempotencyKey: string;
  payoutPhone?: string;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const referenceId = deriveDeterministicUuidV4(`mtn_momo:${params.uid}:${params.idempotencyKey}`);
  const msisdn = normalizeBeninPhoneDigits(params.payoutPhone);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${params.accessToken.trim()}`,
    'X-Reference-Id': referenceId,
    'X-Target-Environment': params.targetEnvironment.trim() || 'sandbox',
    'Ocp-Apim-Subscription-Key': params.subscriptionKey.trim(),
  };
  if (params.callbackUrl && params.callbackUrl.trim().startsWith('https://')) {
    headers['X-Callback-Url'] = params.callbackUrl.trim();
  }

  return {
    url: `${cleanBase}/disbursement/v1_0/transfer`,
    method: 'POST',
    headers,
    body: JSON.stringify({
      amount: String(Math.round(params.amount)),
      currency: 'XOF',
      externalId: params.idempotencyKey.slice(0, 64),
      payee: {
        partyIdType: 'MSISDN',
        partyId: msisdn,
      },
      payerMessage: 'Retrait portefeuille LivraLink',
      payeeNote: `LivraLink ${params.idempotencyKey.slice(0, 24)}`,
    }),
    referenceId,
    asyncAcceptedIsUncertain: true,
  };
}

export function buildWavePayoutPlan(params: {
  baseUrl: string;
  apiKey: string;
  amount: number;
  idempotencyKey: string;
  payoutPhone?: string;
  recipientName?: string;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const phoneE164 = normalizeBeninE164Phone(params.payoutPhone);
  return {
    url: `${cleanBase}/v1/payout`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'Idempotency-Key': params.idempotencyKey,
    },
    body: JSON.stringify({
      currency: 'XOF',
      receive_amount: String(Math.round(params.amount)),
      mobile: phoneE164,
      name: String(params.recipientName || 'Livreur LivraLink').trim().slice(0, 80),
      client_reference: params.idempotencyKey.slice(0, 64),
    }),
  };
}

export function buildProviderVerifyRequestPlan(params: {
  mode: string;
  baseUrl: string;
  apiKey: string;
  providerReference: string;
  resourceType?: 'transaction' | 'payout';
  env?: NodeJS.ProcessEnv;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const cleanRef = encodeURIComponent(params.providerReference.trim());
  const normalizedMode = String(params.mode || '').trim().toLowerCase();
  const env = params.env || process.env;
  const isPayout = params.resourceType === 'payout';

  if (normalizedMode === 'saspay') {
    if (isPayout) {
      const err: any = new Error(
        'PAYOUT_STATUS_LOOKUP_UNSUPPORTED: SasPay ne dispose pas d’endpoint officiel vérifié pour la consultation des payouts. Aucun repli vers l’endpoint pay-in n’est autorisé.'
      );
      err.code = 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED';
      throw err;
    }
    return buildSasPayVerifyPaymentPlan({
      baseUrl: cleanBase,
      apiKey: params.apiKey,
      paymentId: params.providerReference,
    });
  }

  if (normalizedMode === 'kkiapay') {
    if (isPayout) {
      const err: any = new Error(
        'PAYOUT_STATUS_LOOKUP_UNSUPPORTED: Kkiapay ne dispose pas d’endpoint officiel vérifié pour la consultation des payouts. Aucun repli vers l’endpoint pay-in n’est autorisé.'
      );
      err.code = 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED';
      throw err;
    }
    return {
      url: `${cleanBase}/api/v1/transactions/status`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-api-key': params.apiKey.trim(),
        ...(env.KKIAPAY_PRIVATE_KEY ? { 'x-private-key': env.KKIAPAY_PRIVATE_KEY.trim() } : {}),
        ...(env.KKIAPAY_SECRET_KEY ? { 'x-secret': env.KKIAPAY_SECRET_KEY.trim() } : {}),
      },
      body: JSON.stringify({ transactionId: params.providerReference.trim() }),
    };
  }

  if (normalizedMode === 'mtn_momo') {
    const subKey = (env.MTN_MOMO_SUBSCRIPTION_KEY || '').trim();
    const targetEnv = (env.MTN_MOMO_TARGET_ENVIRONMENT || 'sandbox').trim();
    const endpoint = isPayout
      ? `${cleanBase}/disbursement/v1_0/transfer/${cleanRef}`
      : `${cleanBase}/collection/v1_0/requesttopay/${cleanRef}`;
    return {
      url: endpoint,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${params.apiKey.trim()}`,
        Accept: 'application/json',
        'X-Target-Environment': targetEnv,
        ...(subKey ? { 'Ocp-Apim-Subscription-Key': subKey } : {}),
      },
    };
  }

  if (normalizedMode === 'wave') {
    const endpoint = isPayout
      ? `${cleanBase}/v1/payout/${cleanRef}`
      : `${cleanBase}/v1/checkout/sessions/${cleanRef}`;
    return {
      url: endpoint,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${params.apiKey.trim()}`,
        Accept: 'application/json',
      },
    };
  }

  if (isPayout) {
    const err: any = new Error(
      `PAYOUT_STATUS_LOOKUP_UNSUPPORTED: Le prestataire "${normalizedMode || 'inconnu'}" ne dispose d'aucun contrat vérifié pour la consultation des payouts.`
    );
    err.code = 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED';
    throw err;
  }

  return {
    url: `${cleanBase}/transactions/${cleanRef}`,
    method: 'GET',
    headers: {
      Authorization: `Bearer ${params.apiKey.trim()}`,
      Accept: 'application/json',
      'X-LivraLink-Provider': normalizedMode,
    },
  };
}

export function extractProviderTransactionPayload(
  mode: string,
  body: any
): {
  status: 'paid' | 'pending' | 'failed' | 'unknown';
  payoutStatus: 'succeeded' | 'failed' | 'pending' | 'unknown';
  isDefinitiveFailure: boolean;
  rawStatus?: string;
  eventName?: string;
  amountFCFA?: number;
  currency?: string;
  orderDocId?: string;
  providerReference?: string;
  providerTransactionId?: string;
  internalReference?: string;
  beneficiaryPhone?: string;
  customMetadata?: Record<string, any>;
  topupId?: string;
  courierUid?: string;
} {
  const normalizedMode = String(mode || '').trim().toLowerCase();
  const isSasPayShape =
    normalizedMode === 'saspay' ||
    (typeof body?.event === 'string' &&
      ['transaction.created', 'transaction.success', 'transaction.failed', 'transaction.cancelled'].includes(
        body.event.trim().toLowerCase()
      ));

  const inner =
    body?.data && typeof body.data === 'object' ? body.data : body;

  const eventName =
    typeof body?.name === 'string' && body.name.trim()
      ? body.name.trim().toLowerCase()
      : typeof body?.event === 'string' && body.event.trim()
        ? body.event.trim().toLowerCase()
        : undefined;

  const rawStatusCandidate =
    inner?.status ?? inner?.payout_status ?? inner?.payment_status ?? inner?.state;
  const rawStatus =
    typeof rawStatusCandidate === 'string'
      ? rawStatusCandidate.trim().toLowerCase()
      : '';

  const SUCCEEDED_STATUSES = new Set([
    'paid',
    'succeeded',
    'successful',
    'success',
    'approved',
    'sent',
    'complete',
    'completed',
    'transferred',
  ]);
  const FAILED_STATUSES = new Set([
    'failed',
    'declined',
    'rejected',
    'canceled',
    'cancelled',
    'expired',
    'reversed',
    'error',
  ]);
  const PENDING_STATUSES = new Set([
    'pending',
    'processing',
    'created',
    'initiated',
    'queued',
    'accepted',
    'in_progress',
    'ongoing',
  ]);

  const status: 'paid' | 'pending' | 'failed' | 'unknown' = SUCCEEDED_STATUSES.has(rawStatus)
    ? 'paid'
    : FAILED_STATUSES.has(rawStatus)
      ? 'failed'
      : PENDING_STATUSES.has(rawStatus)
        ? 'pending'
        : 'unknown';

  const payoutStatus: 'succeeded' | 'failed' | 'pending' | 'unknown' =
    status === 'paid'
      ? 'succeeded'
      : status === 'failed'
        ? 'failed'
        : status === 'pending'
          ? 'pending'
          : 'unknown';

  // Strict contract-bound definitive failure for automatic payout compensation:
  // ambiguous labels such as rejected/cancelled/expired/reversed are NOT treated
  // as definitively compensated failures without provider-specific contract proof.
  const isDefinitiveFailure =
    (normalizedMode === 'mtn_momo' || normalizedMode === 'wave') && rawStatus === 'failed';

  const amountRaw = Number(
    inner?.amountFCFA ?? inner?.receive_amount ?? inner?.amount ?? NaN
  );
  const currencyRaw =
    typeof inner?.currency === 'string'
      ? inner.currency
      : typeof inner?.currency?.iso === 'string'
        ? inner.currency.iso
        : '';
  const currency = currencyRaw.trim().toUpperCase() || undefined;

  const customMetadata =
    inner?.custom_metadata && typeof inner.custom_metadata === 'object' && !Array.isArray(inner.custom_metadata)
      ? (inner.custom_metadata as Record<string, any>)
      : inner?.metadata && typeof inner.metadata === 'object' && !Array.isArray(inner.metadata)
        ? (inner.metadata as Record<string, any>)
        : undefined;

  const orderDocRaw =
    inner?.orderDocId ??
    inner?.orderId ??
    customMetadata?.orderDocId ??
    inner?.externalId ??
    inner?.client_reference;
  const orderDocId =
    typeof orderDocRaw === 'string'
      ? orderDocRaw.replace(/[^a-zA-Z0-9_-]/g, '') || undefined
      : undefined;

  const topupIdRaw = customMetadata?.topupId ?? customMetadata?.topup_id ?? inner?.topupId;
  const topupId =
    typeof topupIdRaw === 'string'
      ? topupIdRaw.replace(/[^a-zA-Z0-9_-]/g, '') || undefined
      : undefined;

  const internalRefRaw =
    customMetadata?.internalReference ??
    customMetadata?.internal_reference ??
    inner?.internalReference;
  const internalReference =
    typeof internalRefRaw === 'string' && internalRefRaw.trim()
      ? internalRefRaw.trim().slice(0, 128)
      : undefined;

  const courierUidRaw = customMetadata?.courierUid ?? customMetadata?.uid ?? customMetadata?.courier_uid;
  const courierUid =
    typeof courierUidRaw === 'string' && courierUidRaw.trim()
      ? courierUidRaw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128)
      : undefined;

  const txIdRaw = inner?.id ?? inner?.transactionId ?? inner?.transaction_id;
  const providerTransactionId =
    txIdRaw !== undefined && txIdRaw !== null && String(txIdRaw).trim()
      ? String(txIdRaw).trim().slice(0, 128)
      : undefined;

  const refRaw = inner?.providerReference ?? inner?.reference ?? txIdRaw;
  const providerReference =
    refRaw !== undefined && refRaw !== null && String(refRaw).trim()
      ? String(refRaw).trim().slice(0, 128)
      : undefined;

  const hasExactAmount = Number.isFinite(amountRaw);
  const amountFCFA =
    hasExactAmount && (currency && currency !== 'XOF' ? true : Number.isInteger(amountRaw))
      ? amountRaw
      : undefined;

  const rawBeneficiary =
    inner?.payee?.partyId ??
    inner?.mobile ??
    inner?.payoutPhone ??
    inner?.recipient_phone ??
    inner?.phone;
  const beneficiaryPhone =
    typeof rawBeneficiary === 'string' && rawBeneficiary.trim()
      ? normalizeBeninE164Phone(rawBeneficiary.trim()) || rawBeneficiary.trim().slice(0, 32)
      : undefined;

  return {
    status,
    payoutStatus,
    isDefinitiveFailure,
    rawStatus: rawStatus || undefined,
    eventName,
    amountFCFA,
    currency,
    orderDocId,
    providerReference,
    providerTransactionId,
    internalReference,
    beneficiaryPhone,
    customMetadata,
    topupId,
    courierUid,
  };
}
