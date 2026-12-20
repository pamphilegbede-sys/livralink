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
    webhookHeader: 'X-Webhook-Signature',
    signatureScheme: 'hmac_timestamp_dot_body',
    requiresS2sVerification: true,
    defaultProductionBaseUrl: 'https://api.saspay.me/api/v1',
    defaultSandboxBaseUrl: 'https://sandbox-api.saspay.me/api/v1',
    requiredEnvVars: [
      'SASPAY_ENVIRONMENT',
      'SASPAY_API_BASE_URL',
      'SASPAY_API_KEY',
      'SASPAY_WEBHOOK_SECRET',
    ],
    notes:
      'Prestataire principal PAYIN Bénin (BJ / XOF). Réseau actif confirmé : mtn_bj (configurable via SASPAY_ENABLED_NETWORKS). Les tarifs réels doivent être consultés via GET /api/v1/pricing/my-rates/. Les retraits sortants (PAYOUT) nécessitent une liste blanche IP marchand et restent isolés/désactivés par défaut.',
  },
  /** @deprecated Conservé uniquement pour compatibilité historique et tests existants. Utiliser saspay. */
  fedapay: {
    mode: 'fedapay',
    displayName: 'FedaPay (Legacy)',
    availableInBenin: true,
    currency: 'XOF',
    supportsCollection: true,
    supportsDirectPayout: true,
    webhookHeader: 'X-FEDAPAY-SIGNATURE',
    signatureScheme: 'hmac_timestamp_dot_body',
    requiresS2sVerification: false,
    defaultProductionBaseUrl: 'https://api.fedapay.com/v1',
    defaultSandboxBaseUrl: 'https://sandbox-api.fedapay.com/v1',
    requiredEnvVars: [
      'MOBILE_MONEY_API_BASE_URL',
      'MOBILE_MONEY_API_KEY',
      'MOBILE_MONEY_WEBHOOK_SECRET',
    ],
    notes:
      'Legacy (remplacé par SasPay). Conservé temporairement pour ne pas casser les tests historiques.',
  },
  kkiapay: {
    mode: 'kkiapay',
    displayName: 'Kkiapay',
    availableInBenin: true,
    currency: 'XOF',
    supportsCollection: true,
    supportsDirectPayout: false,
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

export type FedaPayBeninMode = 'mtn_open' | 'moov' | 'sbin';

export function mapOperatorToFedaPayMode(operator?: string): FedaPayBeninMode {
  const norm = String(operator || '').trim().toLowerCase();
  if (norm.includes('moov') || norm.includes('flooz')) return 'moov';
  if (norm.includes('celtiis') || norm.includes('sbin')) return 'sbin';
  return 'mtn_open';
}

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

export const SASPAY_DOCUMENTED_WEBHOOK_EVENTS = [
  'transaction.created',
  'transaction.success',
  'transaction.failed',
  'transaction.cancelled',
] as const;

export type SasPayWebhookEvent = (typeof SASPAY_DOCUMENTED_WEBHOOK_EVENTS)[number];

/**
 * Retourne les réseaux Mobile Money Bénin activés pour SasPay.
 * Par défaut seul `mtn_bj` est confirmé actif ; ne pas supposer Moov Money ou Celtiis
 * sans confirmation effective sur le compte marchand SasPay.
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

export function resolveSasPayBaseUrl(env: NodeJS.ProcessEnv = process.env): {
  baseUrl: string;
  environment: 'sandbox' | 'live';
} {
  const explicitUrl = (env.SASPAY_API_BASE_URL || '').trim().replace(/\/+$/, '');
  const rawEnv = String(env.SASPAY_ENVIRONMENT || '').trim().toLowerCase();
  if (explicitUrl) {
    const isSandbox = explicitUrl.includes('sandbox');
    return {
      baseUrl: explicitUrl,
      environment: rawEnv === 'live' || rawEnv === 'production' ? 'live' : isSandbox ? 'sandbox' : 'live',
    };
  }
  if (rawEnv === 'live' || rawEnv === 'production') {
    return {
      baseUrl: MOBILE_MONEY_PROVIDER_CAPABILITIES.saspay.defaultProductionBaseUrl,
      environment: 'live',
    };
  }
  return {
    baseUrl:
      MOBILE_MONEY_PROVIDER_CAPABILITIES.saspay.defaultSandboxBaseUrl ||
      'https://sandbox-api.saspay.me/api/v1',
    environment: 'sandbox',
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

/** @deprecated Remplacé par resolveSasPayBaseUrl. */
export function resolveFedaPayBaseUrl(env: NodeJS.ProcessEnv = process.env): {
  baseUrl: string;
  environment: 'sandbox' | 'live';
} {
  const explicitUrl = (env.FEDAPAY_API_BASE_URL || '').trim().replace(/\/+$/, '');
  const rawEnv = String(env.FEDAPAY_ENVIRONMENT || '').trim().toLowerCase();
  const legacyUrl = (env.MOBILE_MONEY_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (explicitUrl) {
    const isSandbox = explicitUrl.includes('sandbox');
    return { baseUrl: explicitUrl, environment: isSandbox ? 'sandbox' : 'live' };
  }
  if (rawEnv === 'live' || rawEnv === 'production') {
    return {
      baseUrl: MOBILE_MONEY_PROVIDER_CAPABILITIES.fedapay.defaultProductionBaseUrl,
      environment: 'live',
    };
  }
  if (rawEnv === 'sandbox' || rawEnv === 'test') {
    return {
      baseUrl: MOBILE_MONEY_PROVIDER_CAPABILITIES.fedapay.defaultSandboxBaseUrl || 'https://sandbox-api.fedapay.com/v1',
      environment: 'sandbox',
    };
  }
  if (legacyUrl && legacyUrl.includes('fedapay.com')) {
    return { baseUrl: legacyUrl, environment: legacyUrl.includes('sandbox') ? 'sandbox' : 'live' };
  }
  return {
    baseUrl: MOBILE_MONEY_PROVIDER_CAPABILITIES.fedapay.defaultSandboxBaseUrl || 'https://sandbox-api.fedapay.com/v1',
    environment: 'sandbox',
  };
}

export function buildFedaPayTransactionCreatePlan(params: {
  baseUrl: string;
  apiKey: string;
  amountFCFA: number;
  description: string;
  callbackUrl?: string;
  customerEmail?: string;
  customerName?: string;
  customerPhone?: string;
  customMetadata: Record<string, string | number | boolean>;
  idempotencyKey?: string;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const amountInt = Math.round(params.amountFCFA);
  const nameParts = String(params.customerName || 'Livreur LivraLink')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const firstname = nameParts[0] || 'Livreur';
  const lastname = nameParts.slice(1).join(' ') || 'LivraLink';
  const phoneE164 = normalizeBeninE164Phone(params.customerPhone);

  const payload: Record<string, any> = {
    description: String(params.description || 'Recharge portefeuille commissions LivraLink').slice(0, 200),
    amount: amountInt,
    currency: { iso: 'XOF' },
    ...(params.callbackUrl && /^https?:\/\//i.test(params.callbackUrl.trim())
      ? { callback_url: params.callbackUrl.trim() }
      : {}),
    customer: {
      firstname,
      lastname,
      ...(params.customerEmail ? { email: params.customerEmail.trim().toLowerCase() } : {}),
      ...(phoneE164
        ? {
            phone_number: {
              number: phoneE164,
              country: 'bj',
            },
          }
        : {}),
    },
    custom_metadata: params.customMetadata,
  };

  return {
    url: `${cleanBase}/transactions`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      ...(params.idempotencyKey ? { 'X-Idempotency-Key': params.idempotencyKey } : {}),
      'X-LivraLink-Provider': 'fedapay',
    },
    body: JSON.stringify(payload),
  };
}

export function buildFedaPayTransactionTokenPlan(params: {
  baseUrl: string;
  apiKey: string;
  transactionId: string | number;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const cleanId = encodeURIComponent(String(params.transactionId).trim());
  return {
    url: `${cleanBase}/transactions/${cleanId}/token`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'X-LivraLink-Provider': 'fedapay',
    },
    body: JSON.stringify({}),
  };
}

export function buildFedaPayPayoutStartPlan(params: {
  baseUrl: string;
  apiKey: string;
  payoutId: string | number;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const parsedNum = Number(params.payoutId);
  const payoutRef = Number.isFinite(parsedNum) && /^\d+$/.test(String(params.payoutId).trim())
    ? parsedNum
    : String(params.payoutId).trim();
  return {
    url: `${cleanBase}/payouts/start`,
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'X-LivraLink-Provider': 'fedapay',
    },
    body: JSON.stringify({ payouts: [{ id: payoutRef }] }),
  };
}

export function buildFedaPayPayoutPlan(params: {
  baseUrl: string;
  apiKey: string;
  uid: string;
  amount: number;
  idempotencyKey: string;
  operator?: string;
  payoutPhone?: string;
  recipientName?: string;
  recipientEmail?: string;
}): AdapterHttpRequestPlan {
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const amountInt = Math.round(params.amount);
  const mode = mapOperatorToFedaPayMode(params.operator);
  const phoneE164 = normalizeBeninE164Phone(params.payoutPhone);
  const nameParts = String(params.recipientName || 'Livreur LivraLink')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const firstname = nameParts[0] || 'Livreur';
  const lastname = nameParts.slice(1).join(' ') || 'LivraLink';

  const payload: Record<string, any> = {
    amount: amountInt,
    currency: { iso: 'XOF' },
    mode,
    description: `Retrait LivraLink (${params.idempotencyKey.slice(0, 24)})`,
    customer: {
      firstname,
      lastname,
      ...(params.recipientEmail ? { email: params.recipientEmail } : {}),
      ...(phoneE164
        ? {
            phone_number: {
              number: phoneE164,
              country: 'bj',
            },
          }
        : {}),
    },
  };

  return {
    url: `${cleanBase}/payouts`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey.trim()}`,
      'X-Idempotency-Key': params.idempotencyKey,
      'X-LivraLink-Provider': 'fedapay',
    },
    body: JSON.stringify(payload),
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
    return buildSasPayVerifyPaymentPlan({
      baseUrl: cleanBase,
      apiKey: params.apiKey,
      paymentId: params.providerReference,
    });
  }

  if (normalizedMode === 'fedapay') {
    const pathSegment = isPayout ? 'payouts' : 'transactions';
    return {
      url: `${cleanBase}/${pathSegment}/${cleanRef}`,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${params.apiKey.trim()}`,
        Accept: 'application/json',
        'X-LivraLink-Provider': 'fedapay',
      },
    };
  }

  if (normalizedMode === 'kkiapay') {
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
  status: 'paid' | 'pending' | 'failed';
  rawStatus?: string;
  eventName?: string;
  amountFCFA?: number;
  currency?: string;
  orderDocId?: string;
  providerReference?: string;
  providerTransactionId?: string;
  internalReference?: string;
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

  const isFedaPayShape =
    !isSasPayShape &&
    (normalizedMode === 'fedapay' ||
      Boolean(body?.['v1/transaction'] || body?.['v1/payout'] || (body?.entity && typeof body?.entity === 'object' && typeof body?.name === 'string')));

  const inner = isFedaPayShape
    ? body?.entity || body?.['v1/transaction'] || body?.['v1/payout'] || body?.transaction || body?.payout || body
    : body?.data && typeof body.data === 'object'
      ? body.data
      : body;

  const eventName =
    typeof body?.name === 'string' && body.name.trim()
      ? body.name.trim().toLowerCase()
      : typeof body?.event === 'string' && body.event.trim()
        ? body.event.trim().toLowerCase()
        : undefined;

  const rawStatus = String(
    inner?.status || inner?.payout_status || inner?.payment_status || inner?.state || ''
  )
    .trim()
    .toLowerCase();

  const status: 'paid' | 'pending' | 'failed' = [
    'paid',
    'succeeded',
    'successful',
    'success',
    'approved',
    'sent',
    'complete',
    'completed',
    'transferred',
  ].includes(rawStatus)
    ? 'paid'
    : [
          'failed',
          'declined',
          'rejected',
          'canceled',
          'cancelled',
          'expired',
          'reversed',
          'error',
        ].includes(rawStatus)
      ? 'failed'
      : 'pending';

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

  return {
    status,
    rawStatus: rawStatus || undefined,
    eventName,
    amountFCFA: Number.isFinite(amountRaw) ? Math.round(amountRaw) : undefined,
    currency,
    orderDocId,
    providerReference,
    providerTransactionId,
    internalReference,
    customMetadata,
    topupId,
    courierUid,
  };
}
