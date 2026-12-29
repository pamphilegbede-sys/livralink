import crypto from 'crypto';
import {
  applyCommissionToCourierBase,
  calculateCommissionBreakdown,
  calculateCourierRemuneration,
  DEFAULT_COMMISSIONS_CONFIG,
  DEFAULT_COURIER_REMUNERATION_CONFIG,
  enforceLockedCommissionPolicy,
  resolveEffectiveCourierCommissionRate,
} from '../utils/pricingCalculator';
import {
  applyPostPodPrepaidCommissionWrites,
  COMMISSION_COLLECTIONS,
  getCommissionDebitTxId,
  getDebtDocId,
} from './commissionWalletService';
import { reconcileDeliveryTimeline } from '../utils/deliveryStatusSync';
import { resolveOrderPaymentBreakdown } from '../utils/paymentModes';
import {
  checkSettledFundsForPayout,
  evaluateLegacyPayoutFallback,
  FINANCIAL_COLLECTIONS,
  getAllowedStorageBuckets,
  isRefundLockActive,
  LEGACY_PAYOUT_REGULARIZATION_PROCEDURE,
} from './financialLedgerService';

export interface P0DocumentSnapshot {
  exists: boolean;
  id: string;
  data(): Record<string, any> | undefined;
}

export interface P0DocumentRef {
  id: string;
  path: string;
  collection(name: string): P0CollectionRef;
  get(): Promise<P0DocumentSnapshot>;
  set(data: Record<string, any>, options?: { merge?: boolean }): Promise<any>;
  update(data: Record<string, any>): Promise<any>;
  delete(): Promise<any>;
}

export interface P0QuerySnapshot {
  empty: boolean;
  docs: P0DocumentSnapshot[];
}

export interface P0Query {
  where(field: string, op: string, value: any): P0Query;
  limit(n: number): P0Query;
  get(): Promise<P0QuerySnapshot>;
}

export interface P0CollectionRef {
  doc(id: string): P0DocumentRef;
  where(field: string, op: string, value: any): P0Query;
  limit(n: number): P0Query;
}

export interface P0Transaction {
  get(ref: P0DocumentRef): Promise<P0DocumentSnapshot>;
  set(ref: P0DocumentRef, data: Record<string, any>, options?: { merge?: boolean }): any;
  update(ref: P0DocumentRef, data: Record<string, any>): any;
  delete(ref: P0DocumentRef): any;
}

export interface P0WriteBatch {
  set(ref: P0DocumentRef, data: Record<string, any>, options?: { merge?: boolean }): any;
  update(ref: P0DocumentRef, data: Record<string, any>): any;
  delete(ref: P0DocumentRef): any;
  commit(): Promise<any>;
}

export interface P0FirestoreLike {
  collection(name: string): P0CollectionRef;
  runTransaction<T>(updateFunction: (tx: P0Transaction) => Promise<T>): Promise<T>;
  batch(): P0WriteBatch;
}

export interface PayoutProviderRequest {
  uid: string;
  amount: number;
  idempotencyKey: string;
  operator?: string;
  payoutPhone?: string;
}

export type PayoutProviderResult =
  | {
      outcome: 'succeeded';
      providerReference: string;
      isSimulatedProvider?: boolean;
      providerMode?: string;
      providerRequestReference?: string;
      providerStatus?: 'succeeded';
    }
  | {
      outcome: 'failed';
      error: string;
      providerReference?: string;
      isSimulatedProvider?: boolean;
      providerMode?: string;
      providerRequestReference?: string;
      providerStatus?: 'failed';
    }
  | {
      outcome: 'uncertain';
      error: string;
      providerReference?: string;
      isSimulatedProvider?: boolean;
      providerMode?: string;
      providerRequestReference?: string;
      providerStatus?: 'pending' | 'unknown';
    };

export type PayoutProviderAdapter = (req: PayoutProviderRequest) => Promise<PayoutProviderResult>;

export interface PayoutStatusVerificationRequest {
  uid: string;
  idempotencyKey: string;
  payoutDocId: string;
  providerMode: string;
  providerReference: string;
  expectedAmountFCFA: number;
  expectedCurrency: 'XOF';
  expectedBeneficiaryPhone?: string;
}

export interface PayoutStatusVerificationResult {
  verified: boolean;
  providerMode: string;
  providerReference?: string;
  status: 'succeeded' | 'failed' | 'pending' | 'unknown';
  rawStatus?: string;
  definitiveFailure?: boolean;
  amountFCFA?: number;
  currency?: string;
  beneficiaryPhone?: string;
  checkedAt: number;
  statusSource: string;
  httpStatus?: number;
  code?: string;
  error?: string;
}

export type PayoutStatusVerifier = (
  req: PayoutStatusVerificationRequest
) => Promise<PayoutStatusVerificationResult>;

export interface P0SecurityOptions {
  getSecretSalt: () => string | null;
  now?: () => number;
  payoutProvider?: PayoutProviderAdapter;
  payoutProviderMode?: string;
  payoutRequestReferenceFactory?: (req: PayoutProviderRequest) => string | undefined;
  verifyPayoutStatus?: PayoutStatusVerifier;
  onAnomaly?: (type: string, details: string) => void;
}

export const MIN_HMAC_SECRET_LENGTH = 32;

export const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
export const OTP_MAX_ATTEMPTS = 3;
export const RESET_TOKEN_TTL_MS = 10 * 60 * 1000; // 10 minutes

export const POD_ATTEMPT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const POD_MAX_FAILURES = 5;
export const POD_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes

export const PAYOUT_LOCK_TTL_MS = 30 * 1000; // 30 seconds
export const PAYOUT_PROCESSING_LOCK_TTL_MS = 60 * 1000; // 60 seconds exclusive execution lease
export const PAYOUT_UNCERTAIN_LOCK_TTL_MS = 5 * 60 * 1000; // 5 minutes

export const COLLECTIONS = {
  AUTH_RESET_OTPS: 'auth_reset_otps',
  AUTH_RESET_TOKENS: 'auth_reset_tokens',
  POD_OTP_ATTEMPTS: 'pod_otp_attempts',
  POD_OTP_TOKENS: 'pod_otp_tokens',
  PAYOUT_IDEMPOTENCY: 'payout_idempotency',
  PAYOUT_USER_LOCKS: 'payout_user_locks',
  WALLET_TRANSACTIONS: 'wallet_transactions',
  PAYMENTS: 'payments',
  WEBHOOK_EVENTS: 'webhook_events',
  USERS: 'users',
  DELIVERIES: 'deliveries',
  PRIORITY_MISSIONS: 'priority_missions',
  NOTIFICATIONS: 'notifications',
  SYSTEM_CONFIG: 'system_config',
  FINANCIAL_ANOMALIES: 'financial_anomalies',
} as const;

export function hashEmailKey(email: string): string {
  return crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

export function hashOtpCode(email: string, code: string, secretSalt: string): string {
  return crypto
    .createHmac('sha256', secretSalt)
    .update(`${email.trim().toLowerCase()}:${code.trim()}`)
    .digest('hex');
}

export function hashResetToken(token: string, secretSalt: string): string {
  return crypto
    .createHmac('sha256', secretSalt)
    .update(token.trim())
    .digest('hex');
}

export function hashPodTokenDocId(token: string): string {
  return crypto.createHash('sha256').update(token.trim()).digest('hex').slice(0, 48);
}

export function getPodAttemptDocId(orderDocId: string, uid: string): string {
  return crypto.createHash('sha256').update(`${orderDocId}:${uid}`).digest('hex').slice(0, 40);
}

export function getPayoutIdempotencyDocId(uid: string, idempotencyKey: string): string {
  return crypto.createHash('sha256').update(`${uid}:${idempotencyKey}`).digest('hex').slice(0, 40);
}

export function getAssignedCourierIdFromOrder(data: Record<string, any> | undefined): string {
  if (!data) return '';
  if (typeof data.courierId === 'string' && data.courierId.trim().length > 0) {
    return data.courierId.trim();
  }
  if (data.courier && typeof data.courier.id === 'string' && data.courier.id.trim().length > 0) {
    return data.courier.id.trim();
  }
  return '';
}

export function isTrustedFirebaseStorageUrl(url: unknown, expectedOrderId?: string): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2000) return false;
  if (/[\u0000-\u001f]/.test(trimmed)) return false;

  const normalizedExpectedOrderId =
    typeof expectedOrderId === 'string' && expectedOrderId.trim().length > 0
      ? expectedOrderId.trim().replace(/^#/, '')
      : undefined;

  const isValidPodObjectPath = (rawObjectPath: string): boolean => {
    if (!rawObjectPath || rawObjectPath.includes('..') || rawObjectPath.includes('\\') || /[\u0000-\u001f]/.test(rawObjectPath)) {
      return false;
    }
    const cleanPath = rawObjectPath.replace(/^\/+/, '');
    const match = cleanPath.match(/^pod\/([a-zA-Z0-9_-]{1,120})\/([a-zA-Z0-9_.-]{1,160})$/);
    if (!match) return false;
    const [, pathOrderId, fileName] = match;
    if (!fileName || fileName === '.' || fileName === '..' || fileName.startsWith('.')) {
      return false;
    }
    if (normalizedExpectedOrderId && pathOrderId !== normalizedExpectedOrderId) {
      return false;
    }
    return true;
  };

  if (trimmed.startsWith('/api/pod/media?')) {
    try {
      const parsed = new URL(trimmed, 'https://livralink.local');
      if (parsed.pathname !== '/api/pod/media') return false;
      const rawPath = (parsed.searchParams.get('path') || '').trim();
      return isValidPodObjectPath(rawPath);
    } catch {
      return false;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return false;
    }
    const allowedBuckets = getAllowedStorageBuckets();

    if (parsed.hostname === 'firebasestorage.googleapis.com') {
      const match = parsed.pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
      if (!match) return false;
      const bucket = decodeURIComponent(match[1] || '').toLowerCase();
      if (!allowedBuckets.includes(bucket)) return false;
      const decodedObjectPath = decodeURIComponent(match[2] || '');
      return isValidPodObjectPath(decodedObjectPath);
    }

    if (parsed.hostname === 'storage.googleapis.com') {
      const match = parsed.pathname.match(/^\/([^/]+)\/(.+)$/);
      if (!match) return false;
      const bucket = decodeURIComponent(match[1] || '').toLowerCase();
      if (!allowedBuckets.includes(bucket)) return false;
      const decodedObjectPath = decodeURIComponent(match[2] || '');
      return isValidPodObjectPath(decodedObjectPath);
    }

    return false;
  } catch {
    return false;
  }
}

export function signPodOtpToken(
  orderDocId: string,
  courierUid: string,
  expiresAt: number,
  jti: string,
  secretSalt: string
): string {
  const payload = `${orderDocId}:${courierUid}:${expiresAt}:${jti}`;
  const sig = crypto.createHmac('sha256', secretSalt).update(payload).digest('hex');
  return `${expiresAt}.${jti}.${sig}`;
}

export function verifyPodOtpTokenSignature(
  token: string,
  orderDocId: string,
  courierUid: string,
  secretSalt: string,
  nowMs: number
): { valid: boolean; expiresAt?: number; jti?: string; tokenHash?: string } {
  if (typeof token !== 'string') return { valid: false };
  const parts = token.split('.');
  if (parts.length !== 3) return { valid: false };

  const [expiresStr, jti, providedSig] = parts;
  const expiresAt = parseInt(expiresStr, 10);
  if (!Number.isFinite(expiresAt) || nowMs > expiresAt) return { valid: false };
  if (!/^[a-f0-9]{16,64}$/i.test(jti || '')) return { valid: false };
  if (!/^[a-f0-9]{64}$/i.test(providedSig || '')) return { valid: false };

  const expectedSig = crypto
    .createHmac('sha256', secretSalt)
    .update(`${orderDocId}:${courierUid}:${expiresAt}:${jti}`)
    .digest('hex');

  const a = Buffer.from(providedSig, 'hex');
  const b = Buffer.from(expectedSig, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false };
  }

  return {
    valid: true,
    expiresAt,
    jti,
    tokenHash: hashPodTokenDocId(token),
  };
}

/**
 * Explicit MVP Simulator for Mobile Money payouts when no live Mobile Money
 * aggregator adapter is configured. Strictly forbidden in NODE_ENV=production.
 */
export const defaultPayoutProvider: PayoutProviderAdapter = async ({ idempotencyKey }) => {
  if (String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production') {
    return {
      outcome: 'failed',
      isSimulatedProvider: false,
      error: 'Simulateur Mobile Money strictement interdit en production (NODE_ENV=production).',
    };
  }
  const ref = `SIM_LLP_${crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 14).toUpperCase()}`;
  return { outcome: 'succeeded', providerReference: ref, isSimulatedProvider: true };
};

export function createP0SecurityService(db: P0FirestoreLike, options: P0SecurityOptions) {
  const nowFn = options.now || (() => Date.now());
  const provider = options.payoutProvider || defaultPayoutProvider;

  function resolveValidSecretSalt(): string | null {
    const raw = options.getSecretSalt();
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed.length < MIN_HMAC_SECRET_LENGTH) {
      return null;
    }
    return trimmed;
  }

  // =========================================================================
  // A. PASSWORD RESET OTP & SINGLE-USE RESET TOKENS
  // =========================================================================
  async function issuePasswordResetOtp(cleanEmail: string): Promise<
    | { ok: true; rawCode: string; expiresAt: number }
    | { ok: false; status: number; error: string; cooldownSeconds?: number }
  > {
    const secretSalt = resolveValidSecretSalt();
    if (!secretSalt) {
      return {
        ok: false as const,
        status: 503,
        error: 'Service de sécurité OTP temporairement indisponible (clé HMAC serveur non configurée).',
      };
    }

    const now = nowFn();
    const emailHash = hashEmailKey(cleanEmail);
    const otpRef = db.collection(COLLECTIONS.AUTH_RESET_OTPS).doc(emailHash);

    return db.runTransaction(async (tx) => {
      const snap = await tx.get(otpRef);
      if (snap.exists) {
        const existing = snap.data() || {};
        const lastReq = Number(existing.lastRequestedAt || 0);
        if (now - lastReq < OTP_RESEND_COOLDOWN_MS) {
          const waitSeconds = Math.max(1, Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - lastReq)) / 1000));
          return {
            ok: false as const,
            status: 429,
            cooldownSeconds: waitSeconds,
            error: `Veuillez patienter encore ${waitSeconds} seconde(s) avant de demander un nouveau code.`,
          };
        }
      }

      const rawCode = crypto.randomInt(100000, 1000000).toString();
      const hashedCode = hashOtpCode(cleanEmail, rawCode, secretSalt);
      const expiresAt = now + OTP_TTL_MS;

      tx.set(otpRef, {
        emailHash,
        hashedCode,
        expiresAt,
        attemptsLeft: OTP_MAX_ATTEMPTS,
        lastRequestedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      return { ok: true as const, rawCode, expiresAt };
    });
  }

  async function clearPasswordResetOtp(cleanEmail: string): Promise<void> {
    const emailHash = hashEmailKey(cleanEmail);
    await db.collection(COLLECTIONS.AUTH_RESET_OTPS).doc(emailHash).delete().catch(() => {});
  }

  async function verifyPasswordResetOtp(
    cleanEmail: string,
    cleanCode: string
  ): Promise<
    | { ok: true; resetToken: string; expiresAt: number }
    | { ok: false; status: number; error: string; attemptsLeft?: number }
  > {
    const secretSalt = resolveValidSecretSalt();
    if (!secretSalt) {
      return {
        ok: false as const,
        status: 503,
        error: 'Service de sécurité OTP temporairement indisponible (clé HMAC serveur non configurée).',
      };
    }

    const now = nowFn();
    const emailHash = hashEmailKey(cleanEmail);
    const otpRef = db.collection(COLLECTIONS.AUTH_RESET_OTPS).doc(emailHash);

    return db.runTransaction(async (tx) => {
      const snap = await tx.get(otpRef);
      if (!snap.exists) {
        return {
          ok: false as const,
          status: 400,
          error: 'Aucun code actif trouvé pour cet e-mail ou le code a expiré. Veuillez demander un nouveau code.',
        };
      }

      const stored = snap.data() || {};
      const expiresAt = Number(stored.expiresAt || 0);
      const attemptsLeft = Number(stored.attemptsLeft ?? 0);

      if (now > expiresAt) {
        tx.delete(otpRef);
        return {
          ok: false as const,
          status: 400,
          error: 'Ce code de sécurité a expiré. Veuillez demander un nouveau code.',
        };
      }

      if (attemptsLeft <= 0) {
        tx.delete(otpRef);
        return {
          ok: false as const,
          status: 429,
          error: 'Nombre maximal de tentatives dépassé. Par sécurité, ce code a été invalidé. Veuillez en demander un nouveau.',
        };
      }

      const inputHash = hashOtpCode(cleanEmail, cleanCode, secretSalt);
      const inputBuf = Buffer.from(inputHash, 'utf8');
      const storedBuf = Buffer.from(String(stored.hashedCode || ''), 'utf8');
      const isMatch = inputBuf.length === storedBuf.length && crypto.timingSafeEqual(inputBuf, storedBuf);

      if (!isMatch) {
        const nextAttempts = attemptsLeft - 1;
        if (nextAttempts <= 0) {
          tx.delete(otpRef);
          return {
            ok: false as const,
            status: 400,
            attemptsLeft: 0,
            error: 'Code incorrect. Nombre maximal de tentatives atteint. Ce code est désormais invalidé.',
          };
        }
        tx.update(otpRef, {
          attemptsLeft: nextAttempts,
          updatedAt: now,
        });
        return {
          ok: false as const,
          status: 400,
          attemptsLeft: nextAttempts,
          error: `Code de sécurité incorrect. Il vous reste ${nextAttempts} tentative(s).`,
        };
      }

      const rawResetToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashResetToken(rawResetToken, secretSalt);
      const tokenExpiresAt = now + RESET_TOKEN_TTL_MS;
      const tokenRef = db.collection(COLLECTIONS.AUTH_RESET_TOKENS).doc(tokenHash);

      tx.delete(otpRef);
      tx.set(tokenRef, {
        tokenHash,
        emailHash,
        expiresAt: tokenExpiresAt,
        used: false,
        usedAt: null,
        createdAt: now,
      });

      return { ok: true as const, resetToken: rawResetToken, expiresAt: tokenExpiresAt };
    });
  }

  async function consumePasswordResetToken(
    cleanEmail: string,
    rawResetToken: string
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    const secretSalt = resolveValidSecretSalt();
    if (!secretSalt) {
      return {
        ok: false as const,
        status: 503,
        error: 'Service de réinitialisation temporairement indisponible (clé HMAC serveur non configurée).',
      };
    }

    const now = nowFn();
    const emailHash = hashEmailKey(cleanEmail);
    const tokenHash = hashResetToken(rawResetToken, secretSalt);
    const tokenRef = db.collection(COLLECTIONS.AUTH_RESET_TOKENS).doc(tokenHash);

    return db.runTransaction(async (tx) => {
      const snap = await tx.get(tokenRef);
      if (!snap.exists) {
        return {
          ok: false as const,
          status: 403,
          error: 'Jeton de réinitialisation invalide ou déjà utilisé. Veuillez recommencer la procédure.',
        };
      }

      const tokenData = snap.data() || {};
      if (tokenData.emailHash !== emailHash || tokenData.used === true) {
        return {
          ok: false as const,
          status: 403,
          error: 'Jeton de réinitialisation invalide ou déjà utilisé. Veuillez recommencer la procédure.',
        };
      }

      if (now > Number(tokenData.expiresAt || 0)) {
        tx.delete(tokenRef);
        return {
          ok: false as const,
          status: 403,
          error: 'La session de réinitialisation a expiré. Veuillez demander un nouveau code.',
        };
      }

      tx.update(tokenRef, {
        used: true,
        usedAt: now,
      });

      return { ok: true as const };
    });
  }

  // =========================================================================
  // B. DELIVERY POD OTP VERIFICATION & SINGLE-USE COMPLETION
  // =========================================================================
  async function verifyDeliveryPodOtp(params: {
    cleanDocId: string;
    callerUid: string;
    isAdmin: boolean;
    rawCode: string;
  }): Promise<
    | { ok: true; podOtpToken: string; expiresAt: number }
    | { ok: false; status: number; error: string; verified?: false; attemptsLeft?: number }
  > {
    const secretSalt = resolveValidSecretSalt();
    if (!secretSalt) {
      return {
        ok: false as const,
        status: 503,
        error: 'Service de vérification POD temporairement indisponible (clé HMAC serveur non configurée).',
      };
    }

    const { cleanDocId, callerUid, isAdmin, rawCode } = params;
    const now = nowFn();
    const attemptDocId = getPodAttemptDocId(cleanDocId, callerUid);

    const deliveryRef = db.collection(COLLECTIONS.DELIVERIES).doc(cleanDocId);
    const otpRef = deliveryRef.collection('private').doc('otp');
    const attemptRef = db.collection(COLLECTIONS.POD_OTP_ATTEMPTS).doc(attemptDocId);

    return db.runTransaction(async (tx) => {
      const [deliverySnap, otpSnap, attemptSnap] = await Promise.all([
        tx.get(deliveryRef),
        tx.get(otpRef),
        tx.get(attemptRef),
      ]);

      const attemptData = attemptSnap.exists ? attemptSnap.data() || {} : null;
      if (
        attemptData &&
        now < Number(attemptData.resetAt || 0) &&
        Number(attemptData.failures || 0) >= POD_MAX_FAILURES
      ) {
        return {
          ok: false as const,
          status: 429,
          error: 'Trop de tentatives de vérification OTP pour cette course. Veuillez patienter 10 minutes.',
        };
      }

      if (!deliverySnap.exists) {
        return { ok: false as const, status: 404, error: 'Livraison introuvable.' };
      }

      const deliveryData = deliverySnap.data() || {};
      if (deliveryData.status === 'livree' || deliveryData.status === 'echec' || deliveryData.status === 'retourne_vendeur') {
        return { ok: false as const, status: 409, error: 'Cette livraison est déjà clôturée.' };
      }

      const assignedCourierId = getAssignedCourierIdFromOrder(deliveryData);
      if (!isAdmin) {
        if (!assignedCourierId || assignedCourierId !== callerUid) {
          options.onAnomaly?.('UNAUTHORIZED_OTP_VERIFY', `Tentative OTP sur ${cleanDocId} par non-assigné ${callerUid}`);
          return {
            ok: false as const,
            status: 403,
            error: 'Seul le livreur assigné à cette course peut vérifier le code OTP.',
          };
        }
        if (!['colis_recupere', 'en_cours'].includes(deliveryData.status)) {
          return {
            ok: false as const,
            status: 400,
            error: 'Le colis doit être récupéré ou en cours de livraison avant de vérifier le code OTP.',
          };
        }
      }

      const storedOtp = String(otpSnap.exists ? otpSnap.data()?.otpCode || '' : '').trim();
      if (!/^\d{4}$/.test(storedOtp)) {
        return {
          ok: false as const,
          status: 400,
          error: 'Aucun code OTP actif enregistré pour cette livraison.',
        };
      }

      const a = Buffer.from(rawCode, 'utf8');
      const b = Buffer.from(storedOtp, 'utf8');
      const isMatch = a.length === b.length && crypto.timingSafeEqual(a, b);

      if (!isMatch) {
        const windowActive = Boolean(attemptData && now < Number(attemptData.resetAt || 0));
        const nextFailures = windowActive ? Number(attemptData?.failures || 0) + 1 : 1;
        const resetAt = windowActive ? Number(attemptData?.resetAt) : now + POD_ATTEMPT_WINDOW_MS;

        tx.set(attemptRef, {
          id: attemptDocId,
          orderDocId: cleanDocId,
          uid: callerUid,
          failures: nextFailures,
          resetAt,
          expiresAt: resetAt,
          updatedAt: now,
        });

        return {
          ok: false as const,
          status: 400,
          verified: false as const,
          attemptsLeft: Math.max(0, POD_MAX_FAILURES - nextFailures),
          error: `Code OTP incorrect (#${rawCode}). Demandez au client le code à 4 chiffres transmis par le vendeur.`,
        };
      }

      if (attemptSnap.exists) {
        tx.delete(attemptRef);
      }

      const jti = crypto.randomBytes(16).toString('hex');
      const expiresAt = now + POD_TOKEN_TTL_MS;
      const podOtpToken = signPodOtpToken(cleanDocId, callerUid, expiresAt, jti, secretSalt);
      const tokenHash = hashPodTokenDocId(podOtpToken);
      const tokenRef = db.collection(COLLECTIONS.POD_OTP_TOKENS).doc(tokenHash);

      tx.set(tokenRef, {
        id: tokenHash,
        jti,
        orderDocId: cleanDocId,
        courierUid: callerUid,
        expiresAt,
        used: false,
        usedAt: null,
        createdAt: now,
      });

      return {
        ok: true as const,
        podOtpToken,
        expiresAt,
      };
    });
  }

  async function completeDeliveryPod(params: {
    cleanDocId: string;
    callerUid: string;
    callerEmail?: string;
    isAdmin: boolean;
    otpCode?: unknown;
    podOtpToken?: unknown;
    photoUrl?: unknown;
    signatureDataUrl?: unknown;
    signedByName?: unknown;
  }): Promise<
    | {
        ok: true;
        orderId: string;
        podData: Record<string, any>;
        deliveredAt: number;
        statusNote: string;
        walletCreditApplied: boolean;
        walletCreditAmountFCFA: number;
        vendorCreditApplied?: boolean;
        vendorCreditAmountFCFA?: number;
        vendorWalletBalanceAfterFCFA?: number;
        vendorCreditTxId?: string;
        commissionApplied: boolean;
        commissionAmountFCFA: number;
        commissionRatePercent: number;
        commissionEnabled: boolean;
        commissionSnapshot?: Record<string, any>;
        remunerationSnapshot?: Record<string, any>;
        walletBalanceAfterFCFA?: number;
        walletCreditTxId?: string;
        commissionTxId?: string;
        commissionCollectionMode?: 'online_deduction' | 'prepaid_wallet';
        commissionSettlementStatus?: string;
        commissionDebtId?: string;
        commissionDebitedFromWalletFCFA?: number;
        commissionDebtCreatedFCFA?: number;
        cashEventRecorded?: boolean;
        cashEventId?: string;
        courierWalletBalanceAfterFCFA?: number;
        courierReleasedOnline?: boolean;
      }
    | { ok: false; status: number; error: string }
  > {
    const secretSalt = resolveValidSecretSalt();
    if (!secretSalt) {
      return {
        ok: false as const,
        status: 503,
        error: 'Service de certification POD temporairement indisponible (clé HMAC serveur non configurée).',
      };
    }

    const {
      cleanDocId,
      callerUid,
      callerEmail,
      isAdmin,
      otpCode,
      podOtpToken,
      photoUrl,
      signatureDataUrl,
      signedByName,
    } = params;
    const now = nowFn();
    const attemptDocId = getPodAttemptDocId(cleanDocId, callerUid);

    const hasTokenInput = typeof podOtpToken === 'string' && podOtpToken.trim().length > 0;
    const rawToken = hasTokenInput ? String(podOtpToken).trim() : '';
    const sigCheck = hasTokenInput
      ? verifyPodOtpTokenSignature(rawToken, cleanDocId, callerUid, secretSalt, now)
      : null;

    if (hasTokenInput && !sigCheck?.valid) {
      return {
        ok: false as const,
        status: 403,
        error: 'Jeton de vérification POD invalide ou expiré. Veuillez vérifier à nouveau le code OTP.',
      };
    }

    const deliveryRef = db.collection(COLLECTIONS.DELIVERIES).doc(cleanDocId);
    const missionRef = db.collection(COLLECTIONS.PRIORITY_MISSIONS).doc(cleanDocId);
    const otpRef = deliveryRef.collection('private').doc('otp');
    const attemptRef = db.collection(COLLECTIONS.POD_OTP_ATTEMPTS).doc(attemptDocId);
    const creditTxId = `crwt_pod_${cleanDocId}`;
    const creditTxRef = db.collection(FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS).doc(creditTxId);
    const vendorCreditTxId = `vwt_pod_${cleanDocId}`;
    const vendorCreditTxRef = db.collection(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS).doc(vendorCreditTxId);
    const commTxId = `pl_comm_${cleanDocId}`;
    const commTxRef = db.collection(FINANCIAL_COLLECTIONS.PLATFORM_LEDGER).doc(commTxId);
    const cashEventId = `cash_${cleanDocId}`;
    const cashEventRef = db.collection(FINANCIAL_COLLECTIONS.COURIER_CASH_EVENTS).doc(cashEventId);
    const escrowRef = db.collection(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER).doc(`esc_${cleanDocId}`);
    const commDebitTxId = getCommissionDebitTxId(cleanDocId);
    const commDebitTxRef = db.collection(COMMISSION_COLLECTIONS.WALLET_TRANSACTIONS).doc(commDebitTxId);
    const commDebtDocId = getDebtDocId(cleanDocId);
    const commDebtDocRef = db.collection(COMMISSION_COLLECTIONS.DEBTS).doc(commDebtDocId);
    const configRef = db.collection(COLLECTIONS.SYSTEM_CONFIG).doc('platform_settings');
    const tokenRef = sigCheck?.tokenHash
      ? db.collection(COLLECTIONS.POD_OTP_TOKENS).doc(sigCheck.tokenHash)
      : null;

    return db.runTransaction(async (tx) => {
      const reads: Promise<P0DocumentSnapshot>[] = [
        tx.get(deliveryRef),
        tx.get(missionRef),
        tx.get(otpRef),
        tx.get(attemptRef),
        tx.get(creditTxRef),
        tx.get(vendorCreditTxRef),
        tx.get(commTxRef),
        tx.get(configRef),
        tx.get(commDebitTxRef),
        tx.get(commDebtDocRef),
        tx.get(cashEventRef),
        tx.get(escrowRef),
      ];
      if (tokenRef) {
        reads.push(tx.get(tokenRef));
      }
      const [deliverySnap, missionSnap, otpSnap, attemptSnap, creditTxSnap, vendorCreditTxSnap, commTxSnap, configSnap, commDebitTxSnap, commDebtDocSnap, cashEventSnap, escrowSnap, tokenSnap] = await Promise.all(reads);

      if (!deliverySnap.exists) {
        return { ok: false as const, status: 404, error: 'Livraison introuvable dans Firestore.' };
      }

      const deliveryData = deliverySnap.data() || {};
      if (deliveryData.status === 'livree' || deliveryData.status === 'echec' || deliveryData.status === 'retourne_vendeur') {
        return { ok: false as const, status: 409, error: 'Cette livraison est déjà clôturée.' };
      }

      if (isRefundLockActive(deliveryData)) {
        const isRefunded =
          String(deliveryData.paymentStatus || '').toLowerCase() === 'refunded' ||
          String(deliveryData.refundStatus || '').toLowerCase() === 'refunded';
        return {
          ok: false as const,
          status: 409,
          code: isRefunded ? 'ORDER_REFUNDED' : 'REFUND_IN_PROGRESS',
          error: isRefunded
            ? 'Validation POD impossible : cette commande a été intégralement remboursée.'
            : 'Validation POD bloquée : une procédure de remboursement est en cours sur cette commande.',
        };
      }

      const paymentBreakdown = resolveOrderPaymentBreakdown(deliveryData);
      const isOnlineOrder = paymentBreakdown.requiresOnlinePayment;
      const isOnlineOrderPaid = isOnlineOrder && deliveryData.paymentStatus === 'paid';
      if (isOnlineOrder && !isOnlineOrderPaid && !isAdmin) {
        return {
          ok: false as const,
          status: 409,
          error:
            paymentBreakdown.normalizedMode === 'delivery_fee_online'
              ? 'Le paiement en ligne des frais de livraison (SasPay) n’est pas encore confirmé pour cette commande.'
              : 'Le paiement intégral en ligne (SasPay) n’est pas encore confirmé pour cette commande.',
        };
      }

      const assignedCourierId = getAssignedCourierIdFromOrder(deliveryData);
      if (!isAdmin) {
        if (!assignedCourierId || assignedCourierId !== callerUid) {
          options.onAnomaly?.('UNAUTHORIZED_POD_COMPLETION', `Tentative POD sur ${cleanDocId} par non-assigné ${callerUid}`);
          return {
            ok: false as const,
            status: 403,
            error: 'Seul le livreur assigné peut certifier la livraison.',
          };
        }
        if (!['colis_recupere', 'en_cours'].includes(deliveryData.status)) {
          return {
            ok: false as const,
            status: 400,
            error: 'Statut invalide : le colis doit être récupéré ou en transit avant certification POD.',
          };
        }
      }

      const hasProvidedSignature =
        signatureDataUrl !== undefined &&
        signatureDataUrl !== null &&
        (typeof signatureDataUrl !== 'string' || signatureDataUrl.length > 0);
      const hasProvidedPhoto =
        photoUrl !== undefined &&
        photoUrl !== null &&
        (typeof photoUrl !== 'string' || photoUrl.length > 0);

      if (!isAdmin) {
        if (!isTrustedFirebaseStorageUrl(signatureDataUrl, cleanDocId)) {
          return {
            ok: false as const,
            status: 400,
            error: 'La signature tactile du client doit être téléchargée dans Firebase Storage avant validation finale.',
          };
        }
        if (hasProvidedPhoto && !isTrustedFirebaseStorageUrl(photoUrl, cleanDocId)) {
          return {
            ok: false as const,
            status: 400,
            error: 'URL de preuve photo POD invalide ou inter-commandes (Firebase Storage LivraLink requis).',
          };
        }
      } else {
        if (hasProvidedSignature && !isTrustedFirebaseStorageUrl(signatureDataUrl, cleanDocId)) {
          return {
            ok: false as const,
            status: 400,
            error: 'URL de signature POD fournie invalide ou inter-commandes (Firebase Storage LivraLink requis).',
          };
        }
        if (hasProvidedPhoto && !isTrustedFirebaseStorageUrl(photoUrl, cleanDocId)) {
          return {
            ok: false as const,
            status: 400,
            error: 'URL de preuve photo POD fournie invalide ou inter-commandes (Firebase Storage LivraLink requis).',
          };
        }
      }

      // Server-side verification of remunerationSnapshot (NEVER accept client amount, NEVER use itemValueCOD, NEVER blindly use deliveryFee)
      let hasValidRemunerationSnapshot = false;
      let verifiedEarningFCFA = 0;
      if (deliveryData.remunerationSnapshot !== undefined && deliveryData.remunerationSnapshot !== null) {
        if (
          typeof deliveryData.remunerationSnapshot !== 'object' ||
          Array.isArray(deliveryData.remunerationSnapshot)
        ) {
          return {
            ok: false as const,
            status: 409,
            error: 'Instantané de rémunération serveur invalide. Recalculez la tarification avant certification.',
          };
        }
        const rawNetEarning = (deliveryData.remunerationSnapshot as Record<string, any>).netCourierEarningFCFA;
        const roundedNet = Math.round(Number(rawNetEarning));
        if (
          typeof rawNetEarning !== 'number' ||
          !Number.isFinite(rawNetEarning) ||
          rawNetEarning < 0 ||
          rawNetEarning > 5_000_000 ||
          Math.abs(rawNetEarning - roundedNet) > 0.001
        ) {
          return {
            ok: false as const,
            status: 409,
            error: 'Montant netCourierEarningFCFA invalide dans remunerationSnapshot. Certification refusée.',
          };
        }
        hasValidRemunerationSnapshot = true;
        verifiedEarningFCFA = roundedNet;
      }

      // Read courier and merchant profiles BEFORE any transaction writes (Firestore transaction invariant)
      const courierUserRef = assignedCourierId
        ? db.collection(COLLECTIONS.USERS).doc(assignedCourierId)
        : null;
      const merchantIdForConfig =
        typeof deliveryData.merchantId === 'string' && deliveryData.merchantId.trim()
          ? deliveryData.merchantId.trim()
          : '';
      const merchantUserRef = merchantIdForConfig
        ? db.collection(COLLECTIONS.USERS).doc(merchantIdForConfig)
        : null;
      const [courierSnap, merchantSnap] = await Promise.all([
        courierUserRef ? tx.get(courierUserRef) : Promise.resolve(null),
        merchantUserRef ? tx.get(merchantUserRef) : Promise.resolve(null),
      ]);

      if (hasValidRemunerationSnapshot && assignedCourierId) {
        if (!courierSnap || !courierSnap.exists) {
          return {
            ok: false as const,
            status: 404,
            error: 'Compte livreur assigné introuvable pour le crédit de rémunération.',
          };
        }
        const courierRole = String(courierSnap.data()?.role || '');
        if (courierRole && courierRole !== 'livreur') {
          return {
            ok: false as const,
            status: 403,
            error: 'Le compte assigné à la livraison n\'est pas un compte livreur valide.',
          };
        }
      }

      // Post-delivery commission calculation (authoritative config read inside transaction)
      const hasPersistedConfig = Boolean(configSnap?.exists);
      const rawConfigData = hasPersistedConfig ? configSnap.data() || {} : {};
      const rawCommConfig = rawConfigData.commissions && typeof rawConfigData.commissions === 'object' ? rawConfigData.commissions : {};
      const rawRemunConfig =
        rawConfigData.courierRemuneration && typeof rawConfigData.courierRemuneration === 'object'
          ? rawConfigData.courierRemuneration
          : {};
      const grossFeeFCFA = Math.max(
        0,
        Math.round(
          Number(
            deliveryData.deliveryFee ??
              deliveryData.remunerationSnapshot?.grossDeliveryFeeFCFA ??
              0
          ) || 0
        )
      );

      let confirmedCommissionEnabled = false;
      let confirmedCommissionRatePercent = 0;
      let confirmedCommissionFCFA = 0;
      let confirmedRemunerationSnapshot =
        hasValidRemunerationSnapshot && deliveryData.remunerationSnapshot
          ? { ...(deliveryData.remunerationSnapshot as Record<string, any>) }
          : undefined;
      let confirmedCommissionSnapshot =
        deliveryData.commissionSnapshot && typeof deliveryData.commissionSnapshot === 'object'
          ? { ...(deliveryData.commissionSnapshot as Record<string, any>) }
          : undefined;

      if (hasValidRemunerationSnapshot && hasPersistedConfig) {
        const configCommEnabled = rawCommConfig.commissionEnabled === true;
        const configRate =
          typeof rawCommConfig.platformCommissionPercent === 'number' &&
          Number.isFinite(rawCommConfig.platformCommissionPercent)
            ? Math.min(50, Math.max(0, rawCommConfig.platformCommissionPercent))
            : typeof rawCommConfig.courierCommissionPercent === 'number' &&
              Number.isFinite(rawCommConfig.courierCommissionPercent) &&
              rawCommConfig.courierCommissionPercent > 0
            ? Math.min(50, Math.max(0, rawCommConfig.courierCommissionPercent))
            : DEFAULT_COMMISSIONS_CONFIG.platformCommissionPercent;

        const existingRemun = deliveryData.remunerationSnapshot as Record<string, any>;
        const courierDataForRemun = courierSnap?.exists ? courierSnap.data() || {} : {};
        const indivConfig =
          courierDataForRemun.remunerationConfig &&
          typeof courierDataForRemun.remunerationConfig === 'object'
            ? (courierDataForRemun.remunerationConfig as Record<string, any>)
            : null;
        const snapshotCourierId =
          typeof existingRemun.courierId === 'string' && existingRemun.courierId.trim()
            ? existingRemun.courierId.trim()
            : '';
        const courierChangedSinceSnapshot =
          Boolean(snapshotCourierId) && snapshotCourierId !== assignedCourierId;
        const usesIndividual = indivConfig
          ? indivConfig.useGeneralTariff === false
          : !courierChangedSinceSnapshot && existingRemun.usedGeneralTariff === false;
        const shouldRecomputeFromCourierProfile =
          Boolean(indivConfig && usesIndividual) ||
          courierChangedSinceSnapshot ||
          (existingRemun.usedGeneralTariff === false && !usesIndividual);

        const effectiveRate = resolveEffectiveCourierCommissionRate({
          commissionsConfig: {
            ...DEFAULT_COMMISSIONS_CONFIG,
            ...rawCommConfig,
            commissionEnabled: configCommEnabled,
            platformCommissionPercent: configRate,
          },
          pricingConfig: rawConfigData.pricing,
          individualConfig: usesIndividual
            ? ({
                useGeneralTariff: false,
                ...(indivConfig || {}),
              } as any)
            : null,
        });

        const rawDistanceKm = Number(
          deliveryData.distanceKm ?? deliveryData.pricingSnapshot?.distanceKm
        );
        const hasDistanceKm = Number.isFinite(rawDistanceKm) && rawDistanceKm > 0;

        const bonusFCFA = Math.max(
          0,
          Math.round(
            Number(
              (usesIndividual && indivConfig
                ? indivConfig.bonusFCFA
                : shouldRecomputeFromCourierProfile
                ? grossFeeFCFA > 0
                  ? rawRemunConfig.peakBonusFCFA
                  : 0
                : existingRemun.bonusFCFA ??
                  (usesIndividual
                    ? indivConfig?.bonusFCFA
                    : grossFeeFCFA > 0
                    ? rawRemunConfig.peakBonusFCFA
                    : 0)) ?? 0
            ) || 0
          )
        );
        const fixedBonusFCFA = Math.max(
          0,
          Math.round(
            Number(
              (usesIndividual && indivConfig
                ? indivConfig.customFixedBonusFCFA
                : shouldRecomputeFromCourierProfile
                ? 0
                : existingRemun.fixedBonusFCFA ??
                  (usesIndividual ? indivConfig?.customFixedBonusFCFA : 0)) ?? 0
            ) || 0
          )
        );
        const malusFCFA = Math.max(
          0,
          Math.round(
            Number(
              (usesIndividual && indivConfig
                ? indivConfig.malusFCFA
                : shouldRecomputeFromCourierProfile
                ? 0
                : existingRemun.malusFCFA ??
                  (usesIndividual ? indivConfig?.malusFCFA : 0)) ?? 0
            ) || 0
          )
        );
        const minEarningFCFA = Math.max(
          0,
          Math.round(
            Number(
              (usesIndividual && indivConfig
                ? indivConfig.customMinEarningFCFA ?? rawRemunConfig.minEarningFCFA
                : shouldRecomputeFromCourierProfile
                ? rawRemunConfig.minEarningFCFA
                : existingRemun.minEarningFCFA ??
                  (usesIndividual ? indivConfig?.customMinEarningFCFA : undefined) ??
                  rawRemunConfig.minEarningFCFA) ??
                DEFAULT_COURIER_REMUNERATION_CONFIG.minEarningFCFA
            ) || 0
          )
        );

        let eligibleBasePayFCFA = 0;
        if (
          !shouldRecomputeFromCourierProfile &&
          typeof existingRemun.eligibleBasePayFCFA === 'number' &&
          Number.isFinite(existingRemun.eligibleBasePayFCFA) &&
          existingRemun.eligibleBasePayFCFA >= 0
        ) {
          eligibleBasePayFCFA = Math.round(existingRemun.eligibleBasePayFCFA);
        } else if (usesIndividual) {
          if (indivConfig && hasDistanceKm) {
            const recomputedBase = calculateCourierRemuneration({
              deliveryFeeFCFA: grossFeeFCFA,
              distanceKm: rawDistanceKm,
              individualConfig: { ...(indivConfig as any), useGeneralTariff: false },
              generalConfig: rawRemunConfig,
              commissionsConfig: { commissionEnabled: false, platformCommissionPercent: 0 },
              pricingConfig: rawConfigData.pricing,
            });
            eligibleBasePayFCFA = recomputedBase.eligibleBasePayFCFA ?? recomputedBase.courierGrossEarningFCFA;
          } else if (indivConfig) {
            const recomputedBase = calculateCourierRemuneration({
              deliveryFeeFCFA: grossFeeFCFA,
              distanceKm: 1,
              individualConfig: { ...(indivConfig as any), useGeneralTariff: false },
              generalConfig: rawRemunConfig,
              commissionsConfig: { commissionEnabled: false, platformCommissionPercent: 0 },
              pricingConfig: rawConfigData.pricing,
            });
            eligibleBasePayFCFA =
              !courierChangedSinceSnapshot &&
              existingRemun.usedGeneralTariff === false &&
              typeof existingRemun.eligibleBasePayFCFA === 'number'
                ? Math.round(existingRemun.eligibleBasePayFCFA)
                : recomputedBase.eligibleBasePayFCFA ?? recomputedBase.courierGrossEarningFCFA;
          } else {
            eligibleBasePayFCFA = Math.max(
              0,
              Math.round(Number(existingRemun.courierGrossEarningFCFA ?? grossFeeFCFA) || 0)
            );
          }
        } else if (rawRemunConfig.mode === 'per_km_plus_base') {
          if (hasDistanceKm) {
            const recomputedBase = calculateCourierRemuneration({
              deliveryFeeFCFA: grossFeeFCFA,
              distanceKm: rawDistanceKm,
              generalConfig: rawRemunConfig,
              commissionsConfig: { commissionEnabled: false, platformCommissionPercent: 0 },
              pricingConfig: rawConfigData.pricing,
            });
            eligibleBasePayFCFA = recomputedBase.eligibleBasePayFCFA ?? recomputedBase.courierGrossEarningFCFA;
          } else {
            eligibleBasePayFCFA = Math.max(
              0,
              Math.round(
                Number(
                  shouldRecomputeFromCourierProfile
                    ? grossFeeFCFA
                    : existingRemun.courierGrossEarningFCFA ?? grossFeeFCFA
                ) || 0
              )
            );
          }
        } else {
          const sharePct = Math.min(
            100,
            Math.max(
              10,
              Number(
                rawRemunConfig.courierSharePercent ??
                  DEFAULT_COURIER_REMUNERATION_CONFIG.courierSharePercent
              ) || 100
            )
          );
          eligibleBasePayFCFA =
            grossFeeFCFA > 0 ? Math.max(minEarningFCFA, Math.round((grossFeeFCFA * sharePct) / 100)) : 0;
        }

        const isPrepaidWalletMode = rawCommConfig.commissionCollectionMode === 'prepaid_wallet';
        const deductCommissionFromOnlinePayment = isOnlineOrderPaid;
        const applied = applyCommissionToCourierBase({
          deliveryFeeFCFA: grossFeeFCFA,
          eligibleBasePayFCFA,
          minEarningFCFA,
          commissionEnabled: effectiveRate.commissionEnabled,
          commissionRatePercent: effectiveRate.ratePercent,
          fixedBonusFCFA,
          bonusFCFA,
          malusFCFA,
        });

        confirmedCommissionEnabled = effectiveRate.commissionEnabled;
        confirmedCommissionRatePercent = effectiveRate.ratePercent;
        confirmedCommissionFCFA = applied.commissionFCFA;
        // Option 2 & 3 (online paid): LivraLink deducts its commission from the online-collected delivery fee.
        // Option 1 (cash_on_delivery) + prepaid_wallet: commission is debited from prepaid wallet or recorded as debt.
        verifiedEarningFCFA =
          isPrepaidWalletMode && !deductCommissionFromOnlinePayment
            ? Math.max(0, applied.eligibleBasePayFCFA + applied.fixedBonusFCFA + applied.bonusFCFA - applied.malusFCFA)
            : applied.netCourierEarningFCFA;

        const nowIsoPreview = new Date(now).toISOString();
        confirmedRemunerationSnapshot = {
          ...existingRemun,
          courierId: assignedCourierId,
          confirmedAt: nowIsoPreview,
          usedGeneralTariff: !usesIndividual,
          grossDeliveryFeeFCFA: grossFeeFCFA,
          courierGrossEarningFCFA: applied.eligibleBasePayFCFA,
          eligibleBasePayFCFA: applied.eligibleBasePayFCFA,
          minEarningFCFA: applied.minEarningFCFA,
          platformCommissionFCFA: confirmedCommissionFCFA,
          platformCommissionRatePercent: confirmedCommissionRatePercent,
          commissionEnabled: confirmedCommissionEnabled,
          fixedBonusFCFA: applied.fixedBonusFCFA,
          bonusFCFA: applied.bonusFCFA,
          malusFCFA: applied.malusFCFA,
          malusReason:
            usesIndividual && indivConfig?.malusReason && applied.malusFCFA > 0
              ? String(indivConfig.malusReason)
              : null,
          netCourierEarningFCFA: verifiedEarningFCFA,
        };
        const existingComm = confirmedCommissionSnapshot || {};
        const merchantDataForComm = merchantSnap?.exists ? merchantSnap.data() || {} : null;
        const vendorCommercialConfig =
          merchantDataForComm?.commercialConfig && typeof merchantDataForComm.commercialConfig === 'object'
            ? (merchantDataForComm.commercialConfig as Record<string, any>)
            : null;
        const configVendorCommEnabled = false;
        const configServiceFeeEnabled = false;

        const podBreakdown = calculateCommissionBreakdown({
          deliveryFeeFCFA: grossFeeFCFA,
          vendorConfig: vendorCommercialConfig as any,
          courierConfig: usesIndividual
            ? ({
                useGeneralTariff: false,
                ...(indivConfig || {}),
              } as any)
            : null,
          commissionsConfig: enforceLockedCommissionPolicy({
            ...DEFAULT_COMMISSIONS_CONFIG,
            ...rawCommConfig,
            commissionEnabled: confirmedCommissionEnabled,
            platformCommissionPercent: confirmedCommissionRatePercent,
            vendorCommissionEnabled: false,
            vendorCommissionPercent: 0,
            serviceFeeEnabled: false,
            serviceFeePercent: 0,
          }),
          pricingConfig: rawConfigData.pricing,
          vendorDiscountFCFA: Math.max(0, Number(existingComm.vendorDiscountFCFA || 0)),
          courierCommissionFCFAOverride: confirmedCommissionFCFA,
          platformCommissionRateOverridePercent: confirmedCommissionRatePercent,
        });
        const vendorCommissionFCFA = 0;
        const serviceFeeFCFA = 0;
        const anyFeeOrCommEnabled = confirmedCommissionEnabled;
        confirmedCommissionSnapshot = {
          calculatedAt: String(existingComm.calculatedAt || nowIsoPreview),
          ...existingComm,
          confirmedAt: nowIsoPreview,
          calculatedOnConfirmation: true,
          confirmationStatus: anyFeeOrCommEnabled ? 'confirmed' : 'disabled',
          commissionEnabled: confirmedCommissionEnabled,
          vendorCommissionEnabled: false,
          serviceFeeEnabled: false,
          platformCommissionRatePercent: confirmedCommissionRatePercent,
          vendorCommissionRatePercent: 0,
          serviceFeeRatePercent: 0,
          deliveryFeeFCFA: grossFeeFCFA,
          platformCommissionFCFA: confirmedCommissionFCFA,
          courierCommissionFCFA: confirmedCommissionFCFA,
          vendorCommissionFCFA: 0,
          serviceFeeFCFA: 0,
          totalPlatformRevenueFCFA: confirmedCommissionFCFA,
          vendorDiscountFCFA: Math.max(0, Number(existingComm.vendorDiscountFCFA || 0)),
        };
      } else if (hasValidRemunerationSnapshot) {
        const nowIsoPreview = new Date(now).toISOString();
        const existingRemun = deliveryData.remunerationSnapshot as Record<string, any>;
        confirmedCommissionFCFA = Math.max(
          0,
          Math.round(
            Number(
              existingRemun.platformCommissionFCFA ??
                deliveryData.commissionSnapshot?.platformCommissionFCFA ??
                0
            ) || 0
          )
        );
        confirmedCommissionRatePercent = Math.max(
          0,
          Number(existingRemun.platformCommissionRatePercent ?? 0) || 0
        );
        confirmedCommissionEnabled =
          existingRemun.commissionEnabled === true || confirmedCommissionFCFA > 0;
        confirmedRemunerationSnapshot = {
          ...existingRemun,
          confirmedAt: nowIsoPreview,
        };
        if (confirmedCommissionSnapshot) {
          confirmedCommissionSnapshot = {
            ...confirmedCommissionSnapshot,
            confirmedAt: nowIsoPreview,
            calculatedOnConfirmation: true,
            confirmationStatus: confirmedCommissionEnabled ? 'confirmed' : 'disabled',
            commissionEnabled: confirmedCommissionEnabled,
            vendorCommissionEnabled: false,
            vendorCommissionRatePercent: 0,
            serviceFeeEnabled: false,
            serviceFeeRatePercent: 0,
            platformCommissionFCFA: confirmedCommissionFCFA,
            courierCommissionFCFA: confirmedCommissionFCFA,
            vendorCommissionFCFA: 0,
            serviceFeeFCFA: 0,
            totalPlatformRevenueFCFA: confirmedCommissionFCFA,
          };
        }
      }

      let hasOtherActiveDelivery = false;
      let hasOtherActiveInSameTour = false;
      const orderTourId =
        typeof deliveryData.tourId === 'string' && deliveryData.tourId.trim()
          ? deliveryData.tourId.trim()
          : '';
      const tourDocRef = orderTourId ? db.collection('courier_tours').doc(orderTourId) : null;
      let tourDocSnap: any = null;
      if (assignedCourierId && courierSnap?.exists) {
        try {
          const delivCol = db.collection(COLLECTIONS.DELIVERIES);
          if (typeof delivCol.where === 'function') {
            const activeStatuses = ['assignee', 'acceptee', 'colis_recupere', 'en_cours'];
            const probe = delivCol.where('courierId', '==', assignedCourierId);
            let activeDocs: any[] = [];
            if (typeof probe.where === 'function') {
              const snaps = await Promise.all(
                activeStatuses.map(async (st) => {
                  const q = delivCol.where('courierId', '==', assignedCourierId).where('status', '==', st);
                  try {
                    return typeof (tx as any).get === 'function'
                      ? await (tx as any).get(q)
                      : await q.get();
                  } catch {
                    return q.get();
                  }
                })
              );
              const seen = new Set<string>();
              for (const s of snaps) {
                for (const d of s?.docs || []) {
                  if (!seen.has(d.id)) {
                    seen.add(d.id);
                    activeDocs.push(d);
                  }
                }
              }
            } else {
              let activeSnap: any;
              try {
                activeSnap =
                  typeof (tx as any).get === 'function'
                    ? await (tx as any).get(probe)
                    : await probe.get();
              } catch {
                activeSnap = await probe.get();
              }
              activeDocs = activeSnap?.docs || [];
            }
            for (const d of activeDocs) {
              if (d.id === cleanDocId) continue;
              const dData = typeof d.data === 'function' ? d.data() || {} : {};
              const st = String(dData.status || '');
              if (activeStatuses.includes(st)) {
                hasOtherActiveDelivery = true;
                if (orderTourId && String(dData.tourId || '').trim() === orderTourId) {
                  hasOtherActiveInSameTour = true;
                }
              }
            }
          }
          if (tourDocRef && !hasOtherActiveInSameTour) {
            tourDocSnap = await tx.get(tourDocRef);
          }
        } catch {
          // Non-fatal if test mock lacks query support
        }
      }

      let otpVerified = false;
      if (tokenRef) {
        const tokenData = tokenSnap?.exists ? tokenSnap.data() || {} : null;
        if (
          !tokenData ||
          tokenData.used === true ||
          tokenData.orderDocId !== cleanDocId ||
          tokenData.courierUid !== callerUid ||
          now > Number(tokenData.expiresAt || 0)
        ) {
          return {
            ok: false as const,
            status: 403,
            error: 'Ce jeton de vérification POD est déjà utilisé ou expiré. Veuillez saisir le code OTP à nouveau.',
          };
        }
        tx.update(tokenRef, {
          used: true,
          usedAt: now,
        });
        otpVerified = true;
      } else {
        const cleanOtp = String(otpCode || '').trim();
        const attemptData = attemptSnap.exists ? attemptSnap.data() || {} : null;
        if (
          !isAdmin &&
          attemptData &&
          now < Number(attemptData.resetAt || 0) &&
          Number(attemptData.failures || 0) >= POD_MAX_FAILURES
        ) {
          return {
            ok: false as const,
            status: 429,
            error: 'Trop de tentatives de vérification OTP pour cette course. Veuillez patienter 10 minutes.',
          };
        }

        if (/^\d{4}$/.test(cleanOtp) && otpSnap.exists) {
          const storedOtp = String(otpSnap.data()?.otpCode || '').trim();
          if (/^\d{4}$/.test(storedOtp)) {
            const a = Buffer.from(cleanOtp, 'utf8');
            const b = Buffer.from(storedOtp, 'utf8');
            otpVerified = a.length === b.length && crypto.timingSafeEqual(a, b);
          }
        }

        if (!otpVerified && !isAdmin) {
          if (/^\d{4}$/.test(cleanOtp)) {
            const windowActive = Boolean(attemptData && now < Number(attemptData.resetAt || 0));
            const nextFailures = windowActive ? Number(attemptData?.failures || 0) + 1 : 1;
            const resetAt = windowActive ? Number(attemptData?.resetAt) : now + POD_ATTEMPT_WINDOW_MS;
            tx.set(attemptRef, {
              id: attemptDocId,
              orderDocId: cleanDocId,
              uid: callerUid,
              failures: nextFailures,
              resetAt,
              expiresAt: resetAt,
              updatedAt: now,
            });
          }
          return {
            ok: false as const,
            status: 403,
            error: 'Validation du code secret OTP requise avant de clôturer la livraison.',
          };
        }
      }

      if (attemptSnap.exists) {
        tx.delete(attemptRef);
      }

      const cleanSigner = String(signedByName || deliveryData.clientName || 'Destinataire').trim().slice(0, 128);
      const nowTime = new Date(now).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      const statusNote =
        isAdmin && !otpVerified
          ? `Livrée avec succès (Validation Administrative par ${callerEmail || callerUid})`
          : `Livrée avec succès (Preuve OTP & Signature certifiée • ${cleanSigner})`;

      const podData = {
        type: isAdmin && !otpVerified ? 'admin_override' : 'complete_tri_factor',
        otpVerified,
        otpCode: otpVerified ? '••••' : 'ADMIN',
        photoUrl: hasProvidedPhoto ? String(photoUrl).trim() : '',
        signatureDataUrl: hasProvidedSignature ? String(signatureDataUrl).trim() : '',
        signedByName: cleanSigner,
        validatedAt: nowTime,
        validatedTimestamp: now,
        verifiedByServer: true,
      };

      const orderDisplayId = String(deliveryData.id || `#${cleanDocId}`);
      const nowIso = new Date(now).toISOString();
      const alreadyCredited = creditTxSnap.exists || deliveryData.walletCreditApplied === true;
      const alreadyVendorCredited = vendorCreditTxSnap.exists || deliveryData.vendorCreditApplied === true;

      const alreadyCashRecorded = Boolean(cashEventSnap?.exists) || deliveryData.cashEventRecorded === true;
      let walletCreditApplied = false;
      let walletCreditAmountFCFA = 0;
      let walletBalanceAfterFCFA: number | undefined;
      let courierWalletBalanceAfterFCFA: number | undefined;
      let vendorCreditApplied = false;
      let vendorCreditAmountFCFA = 0;
      let vendorWalletBalanceAfterFCFA: number | undefined;
      let cashEventRecorded = false;
      const vendorCommissionDeductedFCFA = 0;
      let courierReleasedOnline: boolean | undefined;
      const isPrepaidWalletMode = true; // Option 1 strictly uses prepaid commission wallet / debt
      const deductCommissionFromOnlinePayment = isOnlineOrderPaid;
      let prepaidCommResult: {
        settlementStatus:
          | 'not_applicable'
          | 'paid_from_wallet'
          | 'debt_created'
          | 'already_settled'
          | 'deducted_from_online_payment';
        debitedFromWalletFCFA: number;
        debtCreatedFCFA: number;
        debtId?: string;
        courierPatchDelta: Record<string, any>;
      } = {
        settlementStatus: deductCommissionFromOnlinePayment ? 'deducted_from_online_payment' : 'not_applicable',
        debitedFromWalletFCFA: 0,
        debtCreatedFCFA: 0,
        courierPatchDelta: {},
      };

      const isSameCourierAndMerchant = Boolean(
        assignedCourierId && merchantIdForConfig && assignedCourierId === merchantIdForConfig
      );

      if (assignedCourierId && courierUserRef && courierSnap?.exists) {
        const courierData = courierSnap.data() || {};
        const prevTotalDeliveries =
          typeof courierData.totalDeliveries === 'number' && Number.isFinite(courierData.totalDeliveries)
            ? Math.max(0, Math.round(courierData.totalDeliveries))
            : 0;
        const prevCompletedDeliveries =
          typeof courierData.completedDeliveries === 'number' && Number.isFinite(courierData.completedDeliveries)
            ? Math.max(0, Math.round(courierData.completedDeliveries))
            : prevTotalDeliveries;

        const isAccountBlocked =
          courierData.status === 'suspendu' ||
          courierData.accountStatus === 'suspendu' ||
          courierData.accountStatus === 'bloque' ||
          courierData.accountStatus === 'inactif';
        const isKycOk = courierData.isKycVerified === true || courierData.kycStatus === 'valide';
        const wasExplicitlyOffline = courierData.status === 'hors_ligne';
        const canRestoreOnline = !isAccountBlocked && isKycOk && !wasExplicitlyOffline && !hasOtherActiveDelivery;
        courierReleasedOnline = canRestoreOnline;

        const courierPatch: Record<string, any> = {
          updatedAt: nowIso,
          totalDeliveries: prevTotalDeliveries + 1,
          completedDeliveries: prevCompletedDeliveries + 1,
        };

        if (canRestoreOnline) {
          courierPatch.status = 'en_ligne';
          courierPatch.isAvailable = true;
        } else if (hasOtherActiveDelivery && !isAccountBlocked && !wasExplicitlyOffline) {
          courierPatch.status = 'en_course';
          courierPatch.isAvailable = false;
        } else {
          courierPatch.isAvailable = false;
        }

        // OPTION 1 (cash_on_delivery): NEVER credit withdrawable electronic balance!
        // Record physical cash event in dedicated `courier_cash_events` collection.
        if (!isOnlineOrder && !alreadyCashRecorded) {
          const productCashFCFA = Math.max(0, Math.round(Number(paymentBreakdown.itemValueCOD || 0)));
          const deliveryCashFCFA = Math.max(0, Math.round(Number(grossFeeFCFA || paymentBreakdown.deliveryFeeFCFA || 0)));
          const totalCollectedFCFA = productCashFCFA + deliveryCashFCFA;
          const netCourierCashFCFA = Math.max(0, deliveryCashFCFA - confirmedCommissionFCFA);

          tx.set(cashEventRef, {
            id: cashEventId,
            uid: assignedCourierId,
            courierId: assignedCourierId,
            merchantId: merchantIdForConfig || '',
            orderId: orderDisplayId,
            orderDocId: cleanDocId,
            paymentMode: 'cash_on_delivery',
            productAmountFCFA: productCashFCFA,
            deliveryFeeFCFA: deliveryCashFCFA,
            totalCollectedFCFA,
            commissionDueFCFA: confirmedCommissionEnabled ? confirmedCommissionFCFA : 0,
            commissionRatePercent: confirmedCommissionEnabled ? confirmedCommissionRatePercent : 0,
            netCourierCashFCFA,
            currency: 'XOF',
            isWithdrawableWalletCredit: false,
            note: `Encaissement espèces Option 1 (${orderDisplayId}) — Produit ${productCashFCFA} F + Livraison ${deliveryCashFCFA} F (aucun crédit électronique retirable)`,
            createdAt: now,
            createdAtIso: nowIso,
          });
          cashEventRecorded = true;

          courierPatch.cashCollectedTotalFCFA =
            Math.max(0, Math.round(Number(courierData.cashCollectedTotalFCFA || 0))) + totalCollectedFCFA;
          courierPatch.cashProductToReturnTotalFCFA =
            Math.max(0, Math.round(Number(courierData.cashProductToReturnTotalFCFA || 0))) + productCashFCFA;
          courierPatch.cashDeliveryFeesCollectedTotalFCFA =
            Math.max(0, Math.round(Number(courierData.cashDeliveryFeesCollectedTotalFCFA || 0))) + deliveryCashFCFA;
        }

        // OPTIONS 2 & 3 (paid online via SasPay): credit ONLY `courierWalletBalanceFCFA`
        // + append-only `courier_wallet_transactions` (strictly isolated from vendor wallet & legacy balance).
        if (isOnlineOrderPaid && hasValidRemunerationSnapshot && !alreadyCredited) {
          const currentCourierBalance =
            typeof courierData.courierWalletBalanceFCFA === 'number' && Number.isFinite(courierData.courierWalletBalanceFCFA)
              ? Math.round(courierData.courierWalletBalanceFCFA)
              : 0;
          const nextCourierBalance = currentCourierBalance + verifiedEarningFCFA;
          courierPatch.courierWalletBalanceFCFA = nextCourierBalance;
          courierWalletBalanceAfterFCFA = nextCourierBalance;
          walletCreditApplied = true;
          walletCreditAmountFCFA = verifiedEarningFCFA;
          walletBalanceAfterFCFA = nextCourierBalance;

          tx.set(creditTxRef, {
            id: creditTxId,
            uid: assignedCourierId,
            walletType: 'courier',
            type: 'delivery_earning',
            direction: 'credit',
            amountFCFA: verifiedEarningFCFA,
            grossDeliveryFeeFCFA: grossFeeFCFA,
            platformCommissionFCFA: confirmedCommissionFCFA,
            platformCommissionRatePercent: confirmedCommissionRatePercent,
            balanceBefore: currentCourierBalance,
            balanceAfter: nextCourierBalance,
            orderId: orderDisplayId,
            orderDocId: cleanDocId,
            idempotencyKey: `pod_courier_credit_${cleanDocId}`,
            paymentMode: paymentBreakdown.normalizedMode,
            currency: 'XOF',
            status: 'committed',
            note: confirmedCommissionFCFA > 0
              ? `Gain livraison net en ligne (${orderDisplayId}) — Brut ${grossFeeFCFA} F, Commission LivraLink déduite ${confirmedCommissionRatePercent}% (-${confirmedCommissionFCFA} F)`
              : `Gain livraison en ligne certifié POD (${orderDisplayId})`,
            createdAt: now,
            createdAtIso: nowIso,
            updatedAt: now,
          });
        }

        // Option 1 (cash_on_delivery) only: debit prepaid commission wallet or create debt (0 FCFA tolerance).
        // Option 2 & Option 3 (paid online via SasPay): NEVER create courier commission debt!
        if (
          !deductCommissionFromOnlinePayment &&
          !isOnlineOrder &&
          isPrepaidWalletMode &&
          confirmedCommissionEnabled &&
          confirmedCommissionFCFA > 0 &&
          !alreadyCashRecorded
        ) {
          prepaidCommResult = applyPostPodPrepaidCommissionWrites({
            tx,
            db,
            courierData,
            courierUid: assignedCourierId,
            orderDocId: cleanDocId,
            orderDisplayId,
            grossDeliveryFeeFCFA: grossFeeFCFA,
            commissionRatePercent: confirmedCommissionRatePercent,
            commissionAmountFCFA: confirmedCommissionFCFA,
            commDebitTxSnapExists: Boolean(commDebitTxSnap?.exists),
            commDebtDocSnapExists: Boolean(commDebtDocSnap?.exists),
            now,
            nowIso,
          });
          Object.assign(courierPatch, prepaidCommResult.courierPatchDelta);
        }

        // Option 3 (full_online paid) when courier and merchant share the SAME UID:
        // Credit `vendorWalletBalanceFCFA` STRICTLY SEPARATELY from `courierWalletBalanceFCFA`!
        if (
          isSameCourierAndMerchant &&
          paymentBreakdown.vendorPayoutEligible &&
          isOnlineOrderPaid &&
          !alreadyVendorCredited
        ) {
          const computedVendorNet = Math.max(0, Math.round(Number(paymentBreakdown.itemValueCOD || 0)));
          if (computedVendorNet > 0) {
            const currentVendorBal =
              typeof courierData.vendorWalletBalanceFCFA === 'number' && Number.isFinite(courierData.vendorWalletBalanceFCFA)
                ? Math.round(courierData.vendorWalletBalanceFCFA)
                : 0;
            const nextVendorBal = currentVendorBal + computedVendorNet;
            courierPatch.vendorWalletBalanceFCFA = nextVendorBal;
            vendorCreditApplied = true;
            vendorCreditAmountFCFA = computedVendorNet;
            vendorWalletBalanceAfterFCFA = nextVendorBal;

            tx.set(vendorCreditTxRef, {
              id: vendorCreditTxId,
              uid: merchantIdForConfig,
              walletType: 'vendor',
              type: 'vendor_order_earning',
              direction: 'credit',
              amountFCFA: computedVendorNet,
              productAmountFCFA: computedVendorNet,
              vendorCommissionFCFA: 0,
              balanceBefore: currentVendorBal,
              balanceAfter: nextVendorBal,
              orderId: orderDisplayId,
              orderDocId: cleanDocId,
              idempotencyKey: `pod_vendor_credit_${cleanDocId}`,
              paymentMode: paymentBreakdown.normalizedMode,
              currency: 'XOF',
              status: 'committed',
              note: `Montant produit intégral Option 3 (${orderDisplayId}) — 0% commission vendeur (compartiment vendeur isolé)`,
              createdAt: now,
              createdAtIso: nowIso,
              updatedAt: now,
            });
          }
        }

        tx.update(courierUserRef, courierPatch);
      }

      // Option 3 (full_online paid via SasPay): credit merchant's ISOLATED `vendorWalletBalanceFCFA`
      if (
        !isSameCourierAndMerchant &&
        paymentBreakdown.vendorPayoutEligible &&
        isOnlineOrderPaid &&
        merchantIdForConfig &&
        merchantUserRef &&
        merchantSnap?.exists &&
        !alreadyVendorCredited
      ) {
        const merchantData = merchantSnap.data() || {};
        const computedVendorNet = Math.max(0, Math.round(Number(paymentBreakdown.itemValueCOD || 0)));
        if (computedVendorNet > 0) {
          const currentMerchantBalance =
            typeof merchantData.vendorWalletBalanceFCFA === 'number' && Number.isFinite(merchantData.vendorWalletBalanceFCFA)
              ? Math.round(merchantData.vendorWalletBalanceFCFA)
              : 0;
          const nextMerchantBalance = currentMerchantBalance + computedVendorNet;
          tx.update(merchantUserRef, {
            vendorWalletBalanceFCFA: nextMerchantBalance,
            updatedAt: nowIso,
          });
          vendorCreditApplied = true;
          vendorCreditAmountFCFA = computedVendorNet;
          vendorWalletBalanceAfterFCFA = nextMerchantBalance;

          tx.set(vendorCreditTxRef, {
            id: vendorCreditTxId,
            uid: merchantIdForConfig,
            walletType: 'vendor',
            type: 'vendor_order_earning',
            direction: 'credit',
            amountFCFA: computedVendorNet,
            productAmountFCFA: computedVendorNet,
            vendorCommissionFCFA: 0,
            balanceBefore: currentMerchantBalance,
            balanceAfter: nextMerchantBalance,
            orderId: orderDisplayId,
            orderDocId: cleanDocId,
            idempotencyKey: `pod_vendor_credit_${cleanDocId}`,
            paymentMode: paymentBreakdown.normalizedMode,
            currency: 'XOF',
            status: 'committed',
            note: `Montant produit intégral Option 3 (${orderDisplayId}) — 0% commission vendeur (compartiment vendeur isolé)`,
            createdAt: now,
            createdAtIso: nowIso,
            updatedAt: now,
          });
        }
      }

      // Release internal accounting escrow entry on online-paid POD completion:
      // - Option 3 (full_online): released_to_vendor_ledger
      // - Option 2 (delivery_fee_online): released_to_courier_ledger (no vendor credit)
      let escrowReleaseStatus: string | null = null;
      if (isOnlineOrderPaid && paymentBreakdown.vendorPayoutEligible && escrowSnap?.exists && vendorCreditApplied) {
        escrowReleaseStatus = 'released_to_vendor_ledger';
        tx.update(escrowRef, {
          status: 'released_to_vendor_ledger',
          escrowStatus: 'released_to_vendor_ledger',
          releasedAt: now,
          releasedAtIso: nowIso,
          releasedToUid: merchantIdForConfig,
          releasedAmountFCFA: vendorCreditAmountFCFA,
          vendorCreditTxId,
          updatedAt: now,
        });
      } else if (
        isOnlineOrderPaid &&
        paymentBreakdown.normalizedMode === 'delivery_fee_online' &&
        escrowSnap?.exists &&
        (walletCreditApplied || alreadyCredited)
      ) {
        escrowReleaseStatus = 'released_to_courier_ledger';
        tx.update(escrowRef, {
          status: 'released_to_courier_ledger',
          escrowStatus: 'released_to_courier_ledger',
          releasedAt: now,
          releasedAtIso: nowIso,
          releasedToUid: assignedCourierId || null,
          releasedAmountFCFA: walletCreditApplied ? walletCreditAmountFCFA : verifiedEarningFCFA,
          courierCreditTxId: creditTxId,
          vendorCreditAmountFCFA: 0,
          updatedAt: now,
        });
      }

      let commissionApplied = false;
      if (
        hasValidRemunerationSnapshot &&
        (!isOnlineOrder ? !alreadyCashRecorded : !alreadyCredited) &&
        (!isOnlineOrder || isOnlineOrderPaid) &&
        confirmedCommissionEnabled &&
        confirmedCommissionFCFA > 0 &&
        !commTxSnap.exists
      ) {
        commissionApplied = true;
        tx.set(commTxRef, {
          id: commTxId,
          uid: 'platform',
          walletType: 'platform',
          type: 'platform_commission',
          direction: 'credit',
          amountFCFA: confirmedCommissionFCFA,
          grossDeliveryFeeFCFA: grossFeeFCFA,
          ratePercent: confirmedCommissionRatePercent,
          courierUid: assignedCourierId || null,
          merchantUid: merchantIdForConfig || null,
          orderId: orderDisplayId,
          orderDocId: cleanDocId,
          paymentMode: paymentBreakdown.normalizedMode,
          currency: 'XOF',
          idempotencyKey: `pod_commission_${cleanDocId}`,
          collectionMode: deductCommissionFromOnlinePayment ? 'online_deduction' : 'prepaid_wallet',
          settlementStatus: prepaidCommResult.settlementStatus,
          status: 'committed',
          note: deductCommissionFromOnlinePayment
            ? `Commission plateforme ${confirmedCommissionRatePercent}% déduite du paiement livraison en ligne (${orderDisplayId})`
            : `Commission plateforme ${confirmedCommissionRatePercent}% via portefeuille prépayé / dette Option 1 (${orderDisplayId})`,
          createdAt: now,
          createdAtIso: nowIso,
          updatedAt: now,
        });
      }

      tx.update(deliveryRef, {
        status: 'livree',
        statusNote,
        podData,
        deliveredAt: now,
        updatedAt: now,
        timeline: reconcileDeliveryTimeline({
          status: 'livree',
          existingTimeline: Array.isArray(deliveryData.timeline) ? deliveryData.timeline : [],
          statusNote,
          courierName: deliveryData.courier?.name || deliveryData.courierName,
          dispatchMode: deliveryData.dispatchMode,
          dispatchState: deliveryData.dispatchState,
          createdAt: deliveryData.createdAt,
          assignedAt: deliveryData.assignedAt,
          acceptedAt: deliveryData.acceptedAt,
          pickedUpAt: deliveryData.pickedUpAt,
          inTransitAt: deliveryData.inTransitAt,
          deliveredAt: now,
          updatedAt: now,
        }),
        ...(confirmedRemunerationSnapshot ? { remunerationSnapshot: confirmedRemunerationSnapshot } : {}),
        ...(confirmedCommissionSnapshot ? { commissionSnapshot: confirmedCommissionSnapshot } : {}),
        commissionApplied,
        commissionAmountFCFA: confirmedCommissionFCFA,
        commissionRatePercent: confirmedCommissionRatePercent,
        commissionEnabled: confirmedCommissionEnabled,
        commissionCollectionMode: deductCommissionFromOnlinePayment ? 'online_deduction' : 'prepaid_wallet',
        commissionSettlementStatus: prepaidCommResult.settlementStatus,
        ...(prepaidCommResult.debtId ? { commissionDebtId: prepaidCommResult.debtId } : {}),
        ...(cashEventRecorded ? { cashEventRecorded: true, cashEventId } : {}),
        ...(vendorCreditApplied
          ? {
              vendorCreditApplied: true,
              vendorCreditTxId,
              vendorCreditAmountFCFA,
              vendorCommissionDeductedFCFA: 0,
              vendorCreditedAt: now,
              escrowStatus: 'released_to_vendor_ledger',
            }
          : alreadyVendorCredited
          ? { vendorCreditApplied: true, vendorCreditTxId }
          : {}),
        ...(escrowReleaseStatus && !vendorCreditApplied ? { escrowStatus: escrowReleaseStatus } : {}),
        ...(walletCreditApplied
          ? {
              walletCreditApplied: true,
              walletCreditTxId: creditTxId,
              walletCreditAmountFCFA,
              walletCreditedAt: now,
            }
          : alreadyCredited
          ? { walletCreditApplied: true, walletCreditTxId: creditTxId }
          : !isOnlineOrder
          ? { walletCreditApplied: false, walletCreditStatus: 'not_applicable_cash_on_delivery' }
          : !hasValidRemunerationSnapshot
          ? { walletCreditApplied: false, walletCreditStatus: 'skipped_missing_snapshot' }
          : {}),
      });

      if (missionSnap.exists) {
        tx.update(missionRef, {
          status: 'livree',
          completedAt: now,
          updatedAt: nowIso,
        });
      }

      if (tourDocRef && !hasOtherActiveInSameTour && tourDocSnap?.exists) {
        const tourData = tourDocSnap.data() || {};
        if (tourData.status === 'active') {
          tx.update(tourDocRef, {
            status: 'completed',
            completedAt: nowIso,
            updatedAt: nowIso,
          });
        }
      }

      if (deliveryData.merchantId) {
        const mNotifId = `notif_pod_m_${cleanDocId}_${now}`.replace(/[^a-zA-Z0-9_-]/g, '');
        tx.set(db.collection(COLLECTIONS.NOTIFICATIONS).doc(mNotifId), {
          id: mNotifId,
          senderId: 'system_backend',
          recipientId: deliveryData.merchantId,
          title: vendorCreditApplied
            ? `POD validé — +${vendorCreditAmountFCFA.toLocaleString('fr-FR')} FCFA crédités`
            : 'Certificat de livraison POD validé',
          message: vendorCreditApplied
            ? `La livraison ${orderDisplayId} a été remise à ${cleanSigner}. ${vendorCreditAmountFCFA.toLocaleString('fr-FR')} FCFA (montant produit) sont désormais disponibles dans votre portefeuille vendeur.`
            : `La livraison ${orderDisplayId} a été remise à ${cleanSigner} et certifiée par le serveur.`,
          type: 'pod_validated',
          orderId: orderDisplayId,
          orderDocId: cleanDocId,
          actionView: 'vendeur_tracking',
          isRead: false,
          read: false,
          createdAt: now,
          timestamp: nowTime,
        });
      }

      if (assignedCourierId && assignedCourierId !== deliveryData.merchantId) {
        const cNotifId = `notif_pod_c_${cleanDocId}_${now}`.replace(/[^a-zA-Z0-9_-]/g, '');
        tx.set(db.collection(COLLECTIONS.NOTIFICATIONS).doc(cNotifId), {
          id: cNotifId,
          senderId: 'system_backend',
          recipientId: assignedCourierId,
          title: 'Livraison certifiée',
          message: walletCreditApplied
            ? `La preuve POD de la course ${orderDisplayId} a été enregistrée (+${walletCreditAmountFCFA.toLocaleString('fr-FR')} FCFA crédités).`
            : `La preuve POD de la course ${orderDisplayId} a été enregistrée avec succès.`,
          type: 'pod_validated',
          orderId: orderDisplayId,
          orderDocId: cleanDocId,
          actionView: 'livreur_missions',
          isRead: false,
          read: false,
          createdAt: now,
          timestamp: nowTime,
        });
      }

      return {
        ok: true as const,
        orderId: orderDisplayId,
        podData,
        deliveredAt: now,
        statusNote,
        walletCreditApplied,
        walletCreditAmountFCFA,
        ...(vendorCreditApplied ? { vendorCreditApplied, vendorCreditAmountFCFA, vendorCreditTxId } : {}),
        ...(typeof vendorWalletBalanceAfterFCFA === 'number' ? { vendorWalletBalanceAfterFCFA } : {}),
        commissionApplied,
        commissionAmountFCFA: confirmedCommissionFCFA,
        commissionRatePercent: confirmedCommissionRatePercent,
        commissionEnabled: confirmedCommissionEnabled,
        ...(confirmedCommissionSnapshot ? { commissionSnapshot: confirmedCommissionSnapshot } : {}),
        ...(confirmedRemunerationSnapshot ? { remunerationSnapshot: confirmedRemunerationSnapshot } : {}),
        ...(typeof walletBalanceAfterFCFA === 'number' ? { walletBalanceAfterFCFA } : {}),
        ...(walletCreditApplied ? { walletCreditTxId: creditTxId } : {}),
        ...(commissionApplied ? { commissionTxId: commTxId } : {}),
        commissionCollectionMode: deductCommissionFromOnlinePayment ? 'online_deduction' : 'prepaid_wallet',
        commissionSettlementStatus: prepaidCommResult.settlementStatus,
        ...(prepaidCommResult.debtId ? { commissionDebtId: prepaidCommResult.debtId } : {}),
        commissionDebitedFromWalletFCFA: prepaidCommResult.debitedFromWalletFCFA,
        commissionDebtCreatedFCFA: prepaidCommResult.debtCreatedFCFA,
        cashEventRecorded,
        ...(cashEventRecorded ? { cashEventId } : {}),
        ...(typeof courierWalletBalanceAfterFCFA === 'number' ? { courierWalletBalanceAfterFCFA } : {}),
        ...(typeof courierReleasedOnline === 'boolean' ? { courierReleasedOnline } : {}),
      };
    });
  }

  // =========================================================================
  // C. WALLET PAYOUT ATOMIC LOCKS, BALANCE CHECK & IDEMPOTENCY
  // =========================================================================
  async function verifyWalletPayoutIdempotency(params: {
    callerUid: string;
    idempotencyKey: string;
    amount: number;
    walletType?: 'vendor' | 'courier' | string;
  }): Promise<
    | { ok: true; idempotencyKey: string; lockedUntil: number; availableBalance: number; walletType: 'vendor' | 'courier' }
    | {
        ok: false;
        status: number;
        code?: string;
        error: string;
        alreadyProcessed?: boolean;
        inFlight?: boolean;
        insufficientBalance?: boolean;
        availableBalance?: number;
        availableSettledFCFA?: number;
        unsettledTotalFCFA?: number;
      }
  > {
    const { callerUid, idempotencyKey, amount, walletType: requestedWalletType } = params;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1000 || amount > 10_000_000) {
      return {
        ok: false as const,
        status: 400,
        code: 'INVALID_AMOUNT',
        error: 'Montant de retrait invalide (entier entre 1 000 et 10 000 000 FCFA requis).',
      };
    }

    if (
      requestedWalletType !== undefined &&
      requestedWalletType !== 'vendor' &&
      requestedWalletType !== 'courier'
    ) {
      return {
        ok: false as const,
        status: 400,
        code: 'INVALID_WALLET_TYPE',
        error: 'Compartiment portefeuille invalide (vendor ou courier requis).',
      };
    }

    const now = nowFn();
    const docKeyId = getPayoutIdempotencyDocId(callerUid, idempotencyKey);

    const idemRef = db.collection(COLLECTIONS.PAYOUT_IDEMPOTENCY).doc(docKeyId);
    const userLockRef = db.collection(COLLECTIONS.PAYOUT_USER_LOCKS).doc(callerUid);
    const userRef = db.collection(COLLECTIONS.USERS).doc(callerUid);

    return db.runTransaction(async (tx) => {
      const [idemSnap, userLockSnap, userSnap] = await Promise.all([
        tx.get(idemRef),
        tx.get(userLockRef),
        tx.get(userRef),
      ]);

      if (!userSnap.exists) {
        return {
          ok: false as const,
          status: 404,
          code: 'USER_NOT_FOUND',
          error: 'Compte portefeuille utilisateur introuvable.',
        };
      }

      const userData = userSnap.data() || {};
      if (
        userData.accountStatus === 'suspendu' ||
        userData.accountStatus === 'bloque' ||
        userData.status === 'suspendu'
      ) {
        return {
          ok: false as const,
          status: 403,
          code: 'ACCOUNT_SUSPENDED',
          error: 'Compte suspendu ou bloqué : retrait portefeuille refusé.',
        };
      }

      if (
        userData.regularizationBlocked === true ||
        Number(userData.regularizationDebtFCFA || 0) > 0
      ) {
        return {
          ok: false as const,
          status: 409,
          code: 'REGULARIZATION_DEBT_BLOCKED',
          error: `Retrait bloqué : une dette de régularisation de ${Math.round(Number(userData.regularizationDebtFCFA || 0)).toLocaleString('fr-FR')} FCFA doit d'abord être apurée.`,
        };
      }

      // Strictly forbid any fallback to frozen legacy `walletBalanceFCFA` (ANOM-07)
      let resolvedWalletType: 'vendor' | 'courier' | null =
        requestedWalletType === 'vendor' || requestedWalletType === 'courier'
          ? requestedWalletType
          : userData.role === 'livreur' && typeof userData.courierWalletBalanceFCFA === 'number'
            ? 'courier'
            : userData.role === 'vendeur' && typeof userData.vendorWalletBalanceFCFA === 'number'
              ? 'vendor'
              : null;

      if (!resolvedWalletType) {
        return {
          ok: false as const,
          status: 409,
          code: 'LEGACY_WALLET_FROZEN',
          error: 'Ancien solde portefeuille gelé ou compartiment isolé manquant : retrait impossible sans portefeuille vendeur/livreur actif.',
        };
      }

      if (
        resolvedWalletType === 'courier' &&
        (userData.commissionBlocked === true || Number(userData.commissionDebtFCFA || 0) > 0)
      ) {
        return {
          ok: false as const,
          status: 409,
          code: 'COMMISSION_DEBT_BLOCKED',
          error: `Retrait livreur bloqué : une dette de commission de ${Math.round(Number(userData.commissionDebtFCFA || 0)).toLocaleString('fr-FR')} FCFA reste ouverte (tolérance 0 FCFA).`,
        };
      }

      const targetBalanceField =
        resolvedWalletType === 'vendor' ? 'vendorWalletBalanceFCFA' : 'courierWalletBalanceFCFA';

      const availableBalance = Number(userData[targetBalanceField] ?? 0);

      if (idemSnap.exists) {
        const existing = idemSnap.data() || {};
        if (existing.status === 'committed') {
          return {
            ok: false as const,
            status: 409,
            alreadyProcessed: true,
            error: 'Cette opération de retrait a déjà été exécutée (registre Firestore). Double débit prévenu.',
          };
        }
        if (existing.status === 'failed') {
          return {
            ok: false as const,
            status: 409,
            alreadyProcessed: true,
            error: 'Cette clé d\'idempotence correspond à un retrait déjà clôturé en échec. Veuillez initier une nouvelle opération.',
          };
        }
        if (existing.status === 'uncertain' || existing.status === 'processing') {
          return {
            ok: false as const,
            status: 409,
            inFlight: true,
            error: 'Ce retrait est en cours de finalisation ou en attente de confirmation prestataire.',
          };
        }
        if (existing.status === 'locked' && now < Number(existing.lockedUntil || 0)) {
          return {
            ok: false as const,
            status: 429,
            inFlight: true,
            error: 'Un retrait avec cette clé est déjà verrouillé et en cours de traitement.',
          };
        }
        if (existing.status === 'locked' && Number(existing.amount) !== amount) {
          return {
            ok: false as const,
            status: 409,
            error: 'Clé d\'idempotence déjà associée à un montant différent.',
          };
        }
      }

      if (userLockSnap.exists) {
        const lockData = userLockSnap.data() || {};
        if (lockData.activeDocKeyId !== docKeyId) {
          const lockStatus = String(lockData.status || '');
          const lockActive =
            lockStatus === 'processing' ||
            lockStatus === 'uncertain' ||
            (lockStatus === 'locked' && now < Number(lockData.lockedUntil || 0));
          if (lockActive) {
            return {
              ok: false as const,
              status: 429,
              inFlight: true,
              error: 'Un autre retrait pour ce compte est déjà en cours de traitement. Veuillez patienter.',
            };
          }
        }
      }

      if (!Number.isFinite(availableBalance) || availableBalance < amount) {
        return {
          ok: false as const,
          status: 400,
          insufficientBalance: true,
          availableBalance: Number.isFinite(availableBalance) ? availableBalance : 0,
          error: `Solde disponible insuffisant (${Math.max(0, Number.isFinite(availableBalance) ? availableBalance : 0).toLocaleString('fr-FR')} FCFA disponibles).`,
        };
      }

      // Check PSP-settled funds BEFORE acquiring lock so UNSETTLED_FUNDS never leaves a stuck lock (ANOM-01)
      const settledCheck = await checkSettledFundsForPayout(db, {
        uid: callerUid,
        walletType: resolvedWalletType,
        requestedAmountFCFA: amount,
        tx,
      });
      if (!settledCheck.eligible) {
        return {
          ok: false as const,
          status: 409,
          code: 'UNSETTLED_FUNDS',
          availableBalance,
          availableSettledFCFA: settledCheck.availableSettledFCFA,
          unsettledTotalFCFA: settledCheck.unsettledTotalFCFA,
          error:
            settledCheck.reason ||
            `Retrait refusé : fonds non encore réglés par SasPay (${settledCheck.availableSettledFCFA.toLocaleString('fr-FR')} FCFA réglés disponibles).`,
        };
      }

      const lockedUntil = now + PAYOUT_LOCK_TTL_MS;
      const cleanKey = String(idempotencyKey).slice(0, 128);

      tx.set(idemRef, {
        id: docKeyId,
        uid: callerUid,
        walletType: resolvedWalletType,
        idempotencyKey: cleanKey,
        amount,
        balanceBefore: availableBalance,
        status: 'locked',
        lockedUntil,
        createdAt: idemSnap.exists ? idemSnap.data()?.createdAt || now : now,
        updatedAt: now,
      });

      tx.set(userLockRef, {
        uid: callerUid,
        walletType: resolvedWalletType,
        activeDocKeyId: docKeyId,
        idempotencyKey: cleanKey,
        amount,
        status: 'locked',
        lockedUntil,
        updatedAt: now,
      });

      return {
        ok: true as const,
        idempotencyKey: cleanKey,
        lockedUntil,
        availableBalance,
        walletType: resolvedWalletType,
      };
    });
  }

  async function commitWalletPayout(params: {
    callerUid: string;
    idempotencyKey: string;
    amount?: number;
    operator?: string;
    payoutPhone?: string;
  }): Promise<
    | {
        ok: true;
        idempotencyKey: string;
        balanceBefore: number;
        balanceAfter: number;
        providerReference: string;
        isSimulatedProvider?: boolean;
        recoveredFromInterruption?: boolean;
      }
    | {
        ok: false;
        status: number;
        code?: string;
        error: string;
        alreadyProcessed?: boolean;
        inFlight?: boolean;
        insufficientBalance?: boolean;
        compensated?: boolean;
        requiresReconciliation?: boolean;
        payoutStatus?: string;
      }
  > {
    const { callerUid, idempotencyKey, amount, operator, payoutPhone } = params;
    const now = nowFn();
    const docKeyId = getPayoutIdempotencyDocId(callerUid, idempotencyKey);
    const wtxId = `wtx_${docKeyId}`;

    const idemRef = db.collection(COLLECTIONS.PAYOUT_IDEMPOTENCY).doc(docKeyId);
    const userLockRef = db.collection(COLLECTIONS.PAYOUT_USER_LOCKS).doc(callerUid);
    const userRef = db.collection(COLLECTIONS.USERS).doc(callerUid);
    const wtxRef = db.collection(COLLECTIONS.WALLET_TRANSACTIONS).doc(wtxId);

    const cleanOperator = typeof operator === 'string' ? operator.trim().slice(0, 32) : '';
    const cleanPhone = typeof payoutPhone === 'string' ? payoutPhone.trim().slice(0, 32) : '';

    // Phase 1: Atomic balance verification, reservation & exclusive execution lease (processingExpiresAt)
    const phase1 = await db.runTransaction(async (tx) => {
      const [idemSnap, userLockSnap, userSnap, wtxSnap] = await Promise.all([
        tx.get(idemRef),
        tx.get(userLockRef),
        tx.get(userRef),
        tx.get(wtxRef),
      ]);

      if (!idemSnap.exists) {
        return {
          proceed: false as const,
          status: 400,
          error: 'Verrou d\'idempotence préalable requis avant confirmation du retrait.',
        };
      }

      const idemData = idemSnap.data() || {};
      if (idemData.uid !== callerUid) {
        return {
          proceed: false as const,
          status: 403,
          error: 'Accès refusé : clé d\'idempotence associée à un autre compte.',
        };
      }

      if (idemData.status === 'committed') {
        return {
          proceed: false as const,
          status: 409,
          alreadyProcessed: true,
          error: 'Ce retrait a déjà été confirmé dans Firestore.',
        };
      }

      if (idemData.status === 'failed') {
        return {
          proceed: false as const,
          status: 409,
          alreadyProcessed: true,
          error: 'Ce retrait a déjà été clôturé en échec et son solde a été conservé.',
        };
      }

      const expectedAmount = Number(idemData.amount);
      if (typeof amount === 'number' && Number.isFinite(amount) && amount !== expectedAmount) {
        return {
          proceed: false as const,
          status: 400,
          error: 'Montant incohérent avec le verrou d\'idempotence initial.',
        };
      }

      if (!userSnap.exists) {
        return {
          proceed: false as const,
          status: 404,
          error: 'Compte portefeuille utilisateur introuvable.',
        };
      }

      const userData = userSnap.data() || {};
      if (
        userData.accountStatus === 'suspendu' ||
        userData.accountStatus === 'bloque' ||
        userData.status === 'suspendu'
      ) {
        return {
          proceed: false as const,
          status: 403,
          error: 'Compte suspendu ou bloqué : validation du retrait refusée.',
        };
      }

      // Exclusive execution lease enforcement for 'processing' and 'uncertain' recoveries
      if (idemData.status === 'uncertain') {
        return {
          proceed: false as const,
          status: 409,
          code: 'UNCERTAIN_REQUIRES_STATUS_CHECK',
          inFlight: true,
          error: 'UNCERTAIN_REQUIRES_STATUS_CHECK: Ce retrait est en attente de vérification auprès du prestataire. Aucune nouvelle exécution automatique n’est autorisée afin d’éviter un double virement.',
        };
      }
      if (idemData.status === 'processing') {
        const activeLeaseExpiry = Number(idemData.processingExpiresAt || 0);
        if (now < activeLeaseExpiry) {
          return {
            proceed: false as const,
            status: 409,
            inFlight: true,
            error: 'Ce retrait est déjà en cours d\'exécution exclusive sur une autre requête ou instance. Veuillez patienter.',
          };
        }

        // Expired lease on 'processing': require explicit reconciliation rather than risking duplicate external transfer
        return {
          proceed: false as const,
          status: 409,
          code: 'UNCERTAIN_REQUIRES_STATUS_CHECK',
          inFlight: true,
          error: 'UNCERTAIN_REQUIRES_STATUS_CHECK: Le bail d\'exécution a expiré. Vérifiez le statut chez le prestataire ou réconciliez administrativement avant toute reprise.',
        };
      }

      if (idemData.status !== 'locked') {
        return {
          proceed: false as const,
          status: 409,
          error: 'Statut de retrait invalide pour confirmation.',
        };
      }

      if (userLockSnap.exists) {
        const lockData = userLockSnap.data() || {};
        if (
          lockData.activeDocKeyId !== docKeyId &&
          (lockData.status === 'processing' ||
            lockData.status === 'uncertain' ||
            (lockData.status === 'locked' && now < Number(lockData.lockedUntil || 0)))
        ) {
          return {
            proceed: false as const,
            status: 409,
            inFlight: true,
            error: 'Un autre retrait est actuellement actif pour ce compte.',
          };
        }
      }

      const releaseLockInTx = (reasonCode: string) => {
        tx.update(idemRef, {
          status: 'failed',
          failedAt: now,
          providerError: reasonCode,
          updatedAt: now,
        });
        if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === docKeyId) {
          tx.delete(userLockRef);
        }
      };

      // Strictly forbid legacy wallet fallback inside commitWalletPayout (ANOM-07)
      if (idemData.walletType !== 'vendor' && idemData.walletType !== 'courier') {
        releaseLockInTx('LEGACY_WALLET_FROZEN');
        return {
          proceed: false as const,
          status: 409,
          code: 'LEGACY_WALLET_FROZEN',
          error: 'Ancien solde portefeuille gelé : confirmation de retrait refusée sans compartiment vendeur/livreur isolé.',
        };
      }

      const idemWalletType: 'vendor' | 'courier' = idemData.walletType;

      // Re-check regularization debt inside commit transaction (ANOM-01 / ANOM-07)
      if (
        userData.regularizationBlocked === true ||
        Number(userData.regularizationDebtFCFA || 0) > 0
      ) {
        releaseLockInTx('REGULARIZATION_DEBT_BLOCKED');
        return {
          proceed: false as const,
          status: 409,
          code: 'REGULARIZATION_DEBT_BLOCKED',
          error: `Retrait bloqué lors de la validation : une dette de régularisation de ${Math.round(Number(userData.regularizationDebtFCFA || 0)).toLocaleString('fr-FR')} FCFA doit d'abord être apurée.`,
        };
      }

      // Re-check courier commission debt inside commit transaction (tolerance 0 FCFA)
      if (
        idemWalletType === 'courier' &&
        (userData.commissionBlocked === true || Number(userData.commissionDebtFCFA || 0) > 0)
      ) {
        releaseLockInTx('COMMISSION_DEBT_BLOCKED');
        return {
          proceed: false as const,
          status: 409,
          code: 'COMMISSION_DEBT_BLOCKED',
          error: `Retrait livreur bloqué lors de la validation : une dette de commission de ${Math.round(Number(userData.commissionDebtFCFA || 0)).toLocaleString('fr-FR')} FCFA reste ouverte.`,
        };
      }

      const targetBalanceField =
        idemWalletType === 'vendor' ? 'vendorWalletBalanceFCFA' : 'courierWalletBalanceFCFA';
      const targetLedgerCol =
        idemWalletType === 'vendor'
          ? FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS
          : FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS;
      const targetWtxRef = db.collection(targetLedgerCol).doc(wtxId);

      const currentBalance = Number(userSnap.data()?.[targetBalanceField] ?? 0);
      if (!Number.isFinite(currentBalance) || currentBalance < expectedAmount) {
        releaseLockInTx('INSUFFICIENT_BALANCE_AT_COMMIT');
        return {
          proceed: false as const,
          status: 400,
          insufficientBalance: true,
          error: `Solde disponible insuffisant lors de la validation (${Math.max(0, Number.isFinite(currentBalance) ? currentBalance : 0).toLocaleString('fr-FR')} FCFA).`,
        };
      }

      // Re-check PSP-settled funds atomically inside commit transaction (ANOM-01)
      const settledCheck = await checkSettledFundsForPayout(db, {
        uid: callerUid,
        walletType: idemWalletType,
        requestedAmountFCFA: expectedAmount,
        tx,
      });
      if (!settledCheck.eligible) {
        releaseLockInTx('UNSETTLED_FUNDS_AT_COMMIT');
        return {
          proceed: false as const,
          status: 409,
          code: 'UNSETTLED_FUNDS',
          error:
            settledCheck.reason ||
            `Retrait refusé lors de la validation : fonds non rapprochés auprès de SasPay (${settledCheck.availableSettledFCFA.toLocaleString('fr-FR')} FCFA disponibles).`,
        };
      }

      const balanceAfter = currentBalance - expectedAmount;
      const leaseId = crypto.randomBytes(16).toString('hex');
      const leaseExpiresAt = now + PAYOUT_PROCESSING_LOCK_TTL_MS;

      tx.update(userRef, {
        [targetBalanceField]: balanceAfter,
        updatedAt: now,
      });

      const configuredProviderMode = String(options.payoutProviderMode || '').trim().toLowerCase() || undefined;
      let precomputedRequestRef: string | undefined;
      if (typeof options.payoutRequestReferenceFactory === 'function') {
        try {
          const refCandidate = options.payoutRequestReferenceFactory({
            uid: callerUid,
            amount: expectedAmount,
            idempotencyKey,
            operator: cleanOperator,
            payoutPhone: cleanPhone,
          });
          if (typeof refCandidate === 'string' && refCandidate.trim()) {
            precomputedRequestRef = refCandidate.trim().slice(0, 128);
          }
        } catch {
          precomputedRequestRef = undefined;
        }
      }

      tx.update(idemRef, {
        status: 'processing',
        walletType: idemWalletType,
        ...(configuredProviderMode ? { providerMode: configuredProviderMode } : {}),
        ...(precomputedRequestRef
          ? {
              providerRequestReference: precomputedRequestRef,
              providerReference: idemData.providerReference || precomputedRequestRef,
            }
          : {}),
        ...(cleanOperator ? { operator: cleanOperator } : {}),
        ...(cleanPhone ? { payoutPhone: cleanPhone } : {}),
        processingLeaseId: leaseId,
        processingStartedAt: now,
        processingExpiresAt: leaseExpiresAt,
        processingAttemptCount: 1,
        reservedAmount: expectedAmount,
        balanceBefore: currentBalance,
        balanceAfter,
        providerStatus: 'pending',
        providerStatusSource: 'payout_initiated',
        updatedAt: now,
      });

      tx.set(userLockRef, {
        uid: callerUid,
        walletType: idemWalletType,
        activeDocKeyId: docKeyId,
        idempotencyKey: String(idempotencyKey).slice(0, 128),
        amount: expectedAmount,
        status: 'processing',
        processingLeaseId: leaseId,
        lockedUntil: leaseExpiresAt,
        updatedAt: now,
      });

      tx.set(targetWtxRef, {
        id: wtxId,
        uid: callerUid,
        walletType: idemWalletType,
        idempotencyDocId: docKeyId,
        idempotencyKey: String(idempotencyKey).slice(0, 128),
        type: 'payout_debit',
        direction: 'debit',
        amountFCFA: expectedAmount,
        balanceBefore: currentBalance,
        balanceAfter,
        currency: 'XOF',
        status: 'processing',
        operator: cleanOperator,
        payoutPhone: cleanPhone,
        ...(configuredProviderMode ? { providerMode: configuredProviderMode } : {}),
        ...(precomputedRequestRef ? { providerRequestReference: precomputedRequestRef } : {}),
        note: `Retrait Mobile Money (${cleanOperator.toUpperCase()})${cleanPhone ? ` vers ${cleanPhone}` : ''}`,
        createdAt: now,
        createdAtIso: new Date(now).toISOString(),
        updatedAt: now,
      });

      return {
        proceed: true as const,
        recovered: false,
        walletType: idemWalletType,
        targetBalanceField,
        targetLedgerCol,
        leaseId,
        commitAmount: expectedAmount,
        balanceBefore: currentBalance,
        balanceAfter,
      };
    });

    if (!phase1.proceed) {
      return {
        ok: false as const,
        status: phase1.status,
        code: phase1.code,
        error: phase1.error,
        alreadyProcessed: phase1.alreadyProcessed,
        inFlight: phase1.inFlight,
        insufficientBalance: phase1.insufficientBalance,
      };
    }

    // Phase 2: Call external payment provider strictly outside Firestore transaction,
    // authorized exclusively by phase1.leaseId
    let providerRes: PayoutProviderResult;
    try {
      providerRes = await provider({
        uid: callerUid,
        amount: phase1.commitAmount,
        idempotencyKey,
        operator: cleanOperator,
        payoutPhone: cleanPhone,
      });
    } catch (providerErr: any) {
      providerRes = {
        outcome: 'uncertain',
        error: providerErr?.message || 'Réponse incertaine ou expiration du prestataire de paiement.',
      };
    }

    // Defense-in-depth: never accept simulated references or simulator provider in production
    if (
      String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production' &&
      (providerRes.isSimulatedProvider ||
        (providerRes.outcome === 'succeeded' && /^SIM_LLP_/i.test(providerRes.providerReference || '')))
    ) {
      options.onAnomaly?.(
        'SIMULATOR_IN_PRODUCTION_BLOCKED',
        `Référence simulée bloquée en production pour ${callerUid} (${idempotencyKey})`
      );
      providerRes = {
        outcome: 'failed',
        isSimulatedProvider: false,
        error: 'Référence simulée SIM_LLP_* strictement interdite en production.',
      };
    }

    const doneNow = nowFn();

    // Phase 3: Finalize or compensate atomically, verifying lease ownership (processingLeaseId)
    if (providerRes.outcome === 'succeeded') {
      const finalizeRes = await db.runTransaction(async (tx) => {
        const targetWtxRef = db.collection(phase1.targetLedgerCol).doc(wtxId);
        const [idemSnap, userLockSnap, wtxSnap] = await Promise.all([
          tx.get(idemRef),
          tx.get(userLockRef),
          tx.get(targetWtxRef),
        ]);

        const idemData = idemSnap.data() || {};
        if (!idemSnap.exists || idemData.status === 'committed') {
          return { applied: true as const, staleConflict: false as const };
        }
        if (idemData.status === 'failed' || idemData.processingLeaseId !== phase1.leaseId) {
          return { applied: false as const, staleConflict: true as const };
        }

        tx.update(idemRef, {
          status: 'committed',
          ...(providerRes.providerMode ? { providerMode: providerRes.providerMode } : {}),
          ...(providerRes.providerRequestReference ? { providerRequestReference: providerRes.providerRequestReference } : {}),
          providerReference: providerRes.providerReference,
          providerStatus: 'succeeded',
          providerStatusCheckedAt: doneNow,
          providerStatusSource: 'provider_sync_response',
          isSimulatedProvider: Boolean(providerRes.isSimulatedProvider),
          processingExpiresAt: 0,
          committedAt: doneNow,
          updatedAt: doneNow,
        });

        if (wtxSnap.exists) {
          tx.update(targetWtxRef, {
            status: 'committed',
            providerReference: providerRes.providerReference,
            isSimulatedProvider: Boolean(providerRes.isSimulatedProvider),
            updatedAt: doneNow,
          });
        }

        if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === docKeyId) {
          tx.delete(userLockRef);
        }

        return { applied: true as const, staleConflict: false as const };
      });

      if (finalizeRes.staleConflict) {
        return {
          ok: false as const,
          status: 409,
          error: 'Le bail d\'exécution a expiré ou l\'opération a déjà été réconciliée par une autre instance.',
        };
      }

      return {
        ok: true as const,
        idempotencyKey,
        balanceBefore: phase1.balanceBefore,
        balanceAfter: phase1.balanceAfter,
        providerReference: providerRes.providerReference,
        isSimulatedProvider: providerRes.isSimulatedProvider,
        recoveredFromInterruption: phase1.recovered || undefined,
      };
    }

    if (providerRes.outcome === 'failed') {
      const compensateRes = await db.runTransaction(async (tx) => {
        const targetWtxRef = db.collection(phase1.targetLedgerCol).doc(wtxId);
        const [idemSnap, userLockSnap, userSnap] = await Promise.all([
          tx.get(idemRef),
          tx.get(userLockRef),
          tx.get(userRef),
          tx.get(targetWtxRef),
        ]);

        const idemData = idemSnap.data() || {};
        if (idemData.status === 'failed' || idemData.status === 'committed') {
          return { staleConflict: false as const };
        }
        if (idemData.processingLeaseId !== phase1.leaseId) {
          return { staleConflict: true as const };
        }

        const currentBal = Number(userSnap.data()?.[phase1.targetBalanceField] ?? 0);
        const restoredBalance = currentBal + phase1.commitAmount;

        tx.update(userRef, {
          [phase1.targetBalanceField]: restoredBalance,
          updatedAt: doneNow,
        });

        tx.update(idemRef, {
          status: 'failed',
          ...(providerRes.providerMode ? { providerMode: providerRes.providerMode } : {}),
          ...(providerRes.providerRequestReference ? { providerRequestReference: providerRes.providerRequestReference } : {}),
          ...(providerRes.providerReference ? { providerReference: providerRes.providerReference } : {}),
          providerStatus: 'failed',
          providerStatusCheckedAt: doneNow,
          providerStatusSource: 'provider_sync_response',
          processingExpiresAt: 0,
          failedAt: doneNow,
          providerError: providerRes.error,
          updatedAt: doneNow,
        });

        // Strictly append-only reversal credit entry (never overwrite original debit)
        const revId = `wrev_${docKeyId}`.slice(0, 90);
        tx.set(db.collection(phase1.targetLedgerCol).doc(revId), {
          id: revId,
          uid: callerUid,
          walletType: phase1.walletType,
          idempotencyDocId: docKeyId,
          type: 'payout_reversal_credit',
          direction: 'credit',
          amountFCFA: phase1.commitAmount,
          currency: 'XOF',
          balanceBefore: currentBal,
          balanceAfter: restoredBalance,
          status: 'committed',
          note: `Échec prestataire (${providerRes.error}) — contre-passation créditée (journal append-only)`,
          createdAt: doneNow,
          createdAtIso: new Date(doneNow).toISOString(),
          updatedAt: doneNow,
        });

        if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === docKeyId) {
          tx.delete(userLockRef);
        }

        return { staleConflict: false as const };
      });

      if (compensateRes.staleConflict) {
        return {
          ok: false as const,
          status: 409,
          error: 'Le bail d\'exécution a expiré ou a été repris par une autre instance avant finalisation.',
        };
      }

      return {
        ok: false as const,
        status: 502,
        compensated: true,
        payoutStatus: 'failed',
        error: `Échec du prestataire de paiement : ${providerRes.error}. Votre solde n'a pas été débité.`,
      };
    }

    // Outcome === 'uncertain': NEVER auto-succeed; hold reserved balance and mark 'uncertain'
    await db.runTransaction(async (tx) => {
      const targetWtxRef = db.collection(phase1.targetLedgerCol).doc(wtxId);
      const [idemSnap, userLockSnap, wtxSnap] = await Promise.all([
        tx.get(idemRef),
        tx.get(userLockRef),
        tx.get(targetWtxRef),
      ]);

      const idemData = idemSnap.data() || {};
      if (
        idemData.status === 'committed' ||
        idemData.status === 'failed' ||
        idemData.processingLeaseId !== phase1.leaseId
      ) {
        return;
      }

      const uncertainProviderRef =
        typeof providerRes.providerReference === 'string' && providerRes.providerReference.trim()
          ? providerRes.providerReference.trim().slice(0, 128)
          : undefined;
      const uncertainRequestRef =
        typeof providerRes.providerRequestReference === 'string' && providerRes.providerRequestReference.trim()
          ? providerRes.providerRequestReference.trim().slice(0, 128)
          : undefined;
      const uncertainProviderMode =
        typeof providerRes.providerMode === 'string' && providerRes.providerMode.trim()
          ? providerRes.providerMode.trim().toLowerCase().slice(0, 48)
          : undefined;
      const uncertainProviderStatus =
        providerRes.providerStatus === 'pending' ? 'pending' : 'unknown';

      tx.update(idemRef, {
        status: 'uncertain',
        ...(uncertainProviderMode ? { providerMode: uncertainProviderMode } : {}),
        ...(uncertainProviderRef ? { providerReference: uncertainProviderRef } : {}),
        ...(uncertainRequestRef ? { providerRequestReference: uncertainRequestRef } : {}),
        providerStatus: uncertainProviderStatus,
        providerStatusCheckedAt: doneNow,
        providerStatusSource: 'provider_sync_response',
        processingExpiresAt: 0,
        uncertainAt: doneNow,
        providerError: providerRes.error,
        updatedAt: doneNow,
      });

      if (wtxSnap.exists) {
        tx.update(targetWtxRef, {
          status: 'uncertain_pending_reconciliation',
          ...(uncertainProviderRef ? { providerReference: uncertainProviderRef } : {}),
          ...(uncertainRequestRef ? { providerRequestReference: uncertainRequestRef } : {}),
          providerStatus: uncertainProviderStatus,
          note: `Réponse prestataire incertaine : ${providerRes.error}`,
          updatedAt: doneNow,
        });
      }

      if (!userLockSnap.exists || userLockSnap.data()?.activeDocKeyId === docKeyId) {
        tx.set(userLockRef, {
          uid: callerUid,
          activeDocKeyId: docKeyId,
          idempotencyKey: String(idempotencyKey).slice(0, 128),
          amount: phase1.commitAmount,
          status: 'uncertain',
          lockedUntil: doneNow + PAYOUT_UNCERTAIN_LOCK_TTL_MS,
          updatedAt: doneNow,
        });
      }
    });

    return {
      ok: false as const,
      status: 202,
      requiresReconciliation: true,
      payoutStatus: 'uncertain',
      error: 'Réponse incertaine du prestataire de paiement. Les fonds restent protégés en attente de vérification finale (réessayez avec la même clé d\'idempotence ou contactez l\'administration).',
    };
  }

  // =========================================================================
  // C2. SECURE ADMINISTRATIVE PAYOUT RECONCILIATION (ABANDONED / UNCERTAIN)
  // =========================================================================
  async function reconcileWalletPayout(params: {
    adminUid: string;
    adminEmail?: string;
    targetUid: string;
    idempotencyKey: string;
    resolution: 'confirm_succeeded' | 'compensate_failed';
    /** @deprecated Ignoré côté serveur : la référence S2S vérifiée du prestataire fait seule foi. */
    providerReference?: string;
    reason?: string;
    manualRegularization?: {
      targetCompartment: 'vendor' | 'courier' | 'legacy_historical';
      justification: string;
    };
  }): Promise<
    | {
        ok: true;
        statusAfter: 'committed' | 'failed';
        restoredBalance?: number;
        providerReference?: string;
        providerStatus?: 'succeeded' | 'failed' | 'pending' | 'unknown';
        providerStatusSource?: string;
        regularizedFromAnomaly?: boolean;
        regularizationTargetCompartment?: 'vendor' | 'courier' | 'legacy_historical';
      }
    | {
        ok: false;
        status: number;
        code?: string;
        requiresAdminRegularization?: boolean;
        regularizationProcedure?: string;
        error: string;
      }
  > {
    const {
      adminUid,
      adminEmail,
      targetUid,
      idempotencyKey,
      resolution,
      providerReference: _ignoredClientProviderRef,
      reason,
      manualRegularization,
    } = params;
    const now = nowFn();
    const docKeyId = getPayoutIdempotencyDocId(targetUid, idempotencyKey);
    const wtxId = `wtx_${docKeyId}`;

    const idemRef = db.collection(COLLECTIONS.PAYOUT_IDEMPOTENCY).doc(docKeyId);
    const userLockRef = db.collection(COLLECTIONS.PAYOUT_USER_LOCKS).doc(targetUid);
    const userRef = db.collection(COLLECTIONS.USERS).doc(targetUid);
    const wtxRef = db.collection(COLLECTIONS.WALLET_TRANSACTIONS).doc(wtxId);
    const vendorWtxRef = db.collection(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS).doc(wtxId);
    const courierWtxRef = db.collection(FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS).doc(wtxId);

    const cleanReason = String(reason || 'Réconciliation administrative S2S').trim().slice(0, 256);
    const cleanRegJustification = String(manualRegularization?.justification || '').trim().slice(0, 300);

    if (manualRegularization) {
      if (
        manualRegularization.targetCompartment !== 'vendor' &&
        manualRegularization.targetCompartment !== 'courier' &&
        manualRegularization.targetCompartment !== 'legacy_historical'
      ) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_REGULARIZATION_COMPARTMENT',
          error: 'targetCompartment invalide (attendu : "vendor", "courier" ou "legacy_historical").',
        };
      }
      if (cleanRegJustification.length < 12) {
        return {
          ok: false,
          status: 400,
          code: 'REGULARIZATION_JUSTIFICATION_REQUIRED',
          error: 'Une justification administrative détaillée (>= 12 caractères) est requise pour la régularisation.',
        };
      }
    }

    const normalizePhoneDigitsForCompare = (raw: unknown): string => {
      const digits = String(raw || '').replace(/\D/g, '');
      if (!digits) return '';
      if (digits.startsWith('229') && digits.length >= 11) return digits;
      if (digits.length === 8 || digits.length === 10) return `229${digits}`;
      return digits;
    };

    const isSyntheticOrSimulatedRef = (ref: unknown): boolean =>
      typeof ref === 'string' && /^(SIM_LLP_|ADMIN_RECON_)/i.test(ref.trim());

    const resolvePrePhone = (data: Record<string, any>): string | undefined => {
      const candidate = data.payoutPhone ?? data.recipientPhone ?? data.beneficiaryPhone;
      return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
    };

    const persistAnomalySafe = async (docId: string, payload: Record<string, any>) => {
      if (typeof (db as any).collection !== 'function') return;
      try {
        await db.collection(COLLECTIONS.FINANCIAL_ANOMALIES).doc(docId).set(
          {
            id: docId,
            ...payload,
            recordedAt: now,
            recordedAtIso: new Date(now).toISOString(),
          },
          { merge: true }
        );
      } catch {
        // Non-fatal persistence of anomaly record
      }
    };

    const wrevRef = db.collection(COLLECTIONS.WALLET_TRANSACTIONS).doc(`wrev_${docKeyId}`.slice(0, 90));
    const vendorRevRef = db.collection(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS).doc(`wrev_${docKeyId}`.slice(0, 90));
    const courierRevRef = db.collection(FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS).doc(`wrev_${docKeyId}`.slice(0, 90));

    let verifiedS2sEvidence: {
      expectedOutcome: 'succeeded' | 'failed';
      providerMode: string;
      providerReference: string;
      providerRequestReference?: string;
      expectedAmountFCFA: number;
      verifiedAmountFCFA: number;
      verifiedCurrency: 'XOF';
      expectedBeneficiaryPhone?: string;
      s2sBeneficiaryPhone?: string;
      walletTypeRaw: unknown;
      idempotencyKey: string;
      rawStatus?: string;
      checkedAt: number;
      statusSource: string;
      httpStatus?: number;
    } | null = null;

    const preSnap = await idemRef.get();
    if (!preSnap.exists) {
      return { ok: false as const, status: 404, error: 'Opération de retrait introuvable dans Firestore.' };
    }
    const preData = preSnap.data() || {};
    if (preData.uid !== targetUid) {
      return { ok: false as const, status: 400, error: 'Identifiant utilisateur incompatible avec cette clé.' };
    }
    if (preData.status === 'committed' || preData.status === 'failed') {
      return {
        ok: false as const,
        status: 409,
        code: 'PAYOUT_ALREADY_TERMINAL',
        error: `Opération déjà clôturée (${preData.status}). Réconciliation impossible.`,
      };
    }
    if (preData.status === 'processing' && now < Number(preData.processingExpiresAt || 0)) {
      return {
        ok: false as const,
        status: 409,
        error: 'Bail d\'exécution toujours actif : attendez l\'expiration du bail avant réconciliation administrative.',
      };
    }

    const preWasDebited = preData.status === 'processing' || preData.status === 'uncertain';
    if (resolution === 'confirm_succeeded' && !preWasDebited) {
      return {
        ok: false as const,
        status: 409,
        error: 'Seules les opérations réservées (processing expiré ou uncertain) peuvent être confirmées en succès.',
      };
    }

    if (preWasDebited) {
      const actionLabel = resolution === 'confirm_succeeded' ? 'Confirmation' : 'Compensation';
      const storedProviderMode = String(preData.providerMode || '').trim().toLowerCase();
      const storedRef = String(preData.providerReference || preData.providerRequestReference || '').trim();
      const expectedAmtRaw = Number(preData.reservedAmount ?? preData.amount ?? preData.amountFCFA ?? 0);
      const expectedAmt = Math.round(expectedAmtRaw);
      const preCurrency =
        typeof preData.currency === 'string' && preData.currency.trim()
          ? preData.currency.trim().toUpperCase()
          : 'XOF';
      const expectedPhone = resolvePrePhone(preData);

      const recordCheckAttempt = async (fields: Record<string, any>) => {
        try {
          await idemRef.update({
            ...fields,
            updatedAt: now,
          });
        } catch {
          // Best-effort check metadata persistence (never weakens fail-closed rejection)
        }
      };

      if (!storedProviderMode) {
        return {
          ok: false as const,
          status: 409,
          code: 'PAYOUT_PROVIDER_UNKNOWN',
          error: `${actionLabel} bloquée : prestataire de payout inconnu ou non enregistré. Vérification S2S impossible.`,
        };
      }
      if (storedProviderMode !== 'mtn_momo' && storedProviderMode !== 'wave') {
        return {
          ok: false as const,
          status: 409,
          code: 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED',
          error: `${actionLabel} bloquée : le prestataire "${storedProviderMode}" ne dispose pas d'une vérification S2S de payout prise en charge. Le retrait reste incertain.`,
        };
      }
      if (!storedRef || isSyntheticOrSimulatedRef(storedRef)) {
        return {
          ok: false as const,
          status: 409,
          code: 'MISSING_PROVIDER_REFERENCE',
          error: `${actionLabel} bloquée : aucune référence externe vérifiable n’est enregistrée pour ce retrait. Le verrou reste maintenu.`,
        };
      }
      if (!preData.idempotencyKey || String(preData.idempotencyKey).trim() !== idempotencyKey) {
        return {
          ok: false as const,
          status: 409,
          code: 'PAYOUT_IDEMPOTENCY_KEY_MISMATCH',
          error: `${actionLabel} bloquée : clé d’idempotence enregistrée absente ou incohérente.`,
        };
      }
      if (preCurrency !== 'XOF') {
        return {
          ok: false as const,
          status: 422,
          code: 'PAYOUT_S2S_CURRENCY_MISMATCH',
          error: `${actionLabel} bloquée : devise du retrait invalide (${preCurrency}). XOF requis.`,
        };
      }
      if (!Number.isFinite(expectedAmtRaw) || !Number.isInteger(expectedAmtRaw) || expectedAmt <= 0) {
        return {
          ok: false as const,
          status: 409,
          code: 'PAYOUT_S2S_INCOMPLETE_EVIDENCE',
          error: `${actionLabel} bloquée : montant réservé invalide pour vérification S2S.`,
        };
      }
      if (preData.walletType !== 'vendor' && preData.walletType !== 'courier' && !manualRegularization) {
        const preWtxSnap = await wtxRef.get();
        const preLegacyDecision = evaluateLegacyPayoutFallback({
          rawWalletType: preData.walletType,
          idemData: preData,
          legacyWtxExists: preWtxSnap.exists,
          legacyWtxData: preWtxSnap.exists ? preWtxSnap.data() : null,
        });
        if (!preLegacyDecision.allowed) {
          options.onAnomaly?.(preLegacyDecision.anomalyType, preLegacyDecision.error);
          return {
            ok: false as const,
            status: 409,
            code: preLegacyDecision.code,
            requiresAdminRegularization: true as const,
            regularizationProcedure: preLegacyDecision.regularizationProcedure,
            error: preLegacyDecision.error,
          };
        }
      }
      if (typeof options.verifyPayoutStatus !== 'function') {
        return {
          ok: false as const,
          status: 503,
          code: 'PAYOUT_S2S_VERIFIER_UNAVAILABLE',
          error: `${actionLabel} bloquée : service serveur de vérification S2S des payouts indisponible.`,
        };
      }

      let s2s: PayoutStatusVerificationResult;
      try {
        s2s = await options.verifyPayoutStatus({
          uid: targetUid,
          idempotencyKey,
          payoutDocId: docKeyId,
          providerMode: storedProviderMode,
          providerReference: storedRef,
          expectedAmountFCFA: expectedAmt,
          expectedCurrency: 'XOF',
          expectedBeneficiaryPhone: expectedPhone,
        });
      } catch (err: any) {
        await recordCheckAttempt({
          providerStatus: 'unknown',
          providerStatusCheckedAt: now,
          providerStatusSource: 'psp_s2s_error',
        });
        return {
          ok: false as const,
          status: 503,
          code: 'EXTERNAL_STATUS_UNKNOWN',
          error: err?.message || `${actionLabel} bloquée : erreur ou timeout lors de la consultation S2S du prestataire.`,
        };
      }

      const checkedAt = typeof s2s.checkedAt === 'number' && Number.isFinite(s2s.checkedAt) ? s2s.checkedAt : now;
      const statusSource = String(s2s.statusSource || 'psp_s2s_api').slice(0, 64);

      if (!s2s.verified) {
        await recordCheckAttempt({
          providerStatus: s2s.status || 'unknown',
          providerStatusCheckedAt: checkedAt,
          providerStatusSource: statusSource,
        });
        return {
          ok: false as const,
          status: s2s.code === 'PAYOUT_STATUS_LOOKUP_UNSUPPORTED' ? 409 : 503,
          code: s2s.code || 'EXTERNAL_STATUS_UNKNOWN',
          error: s2s.error || `${actionLabel} bloquée : impossible de vérifier le statut externe du retrait auprès du prestataire.`,
        };
      }

      if (!s2s.providerMode || s2s.providerMode.trim().toLowerCase() !== storedProviderMode) {
        await persistAnomalySafe(`anom_payout_s2s_mismatch_${docKeyId}`, {
          category: 'payout_reconciliation',
          severity: 'critical',
          code: 'PAYOUT_S2S_PROVIDER_MISMATCH',
          payoutDocId: docKeyId,
          uid: targetUid,
          providerMode: storedProviderMode,
          returnedProviderMode: s2s.providerMode || '',
          providerReference: storedRef,
        });
        return {
          ok: false as const,
          status: 422,
          code: 'PAYOUT_S2S_PROVIDER_MISMATCH',
          error: `${actionLabel} refusée : divergence de prestataire entre Firestore et la réponse S2S.`,
        };
      }

      const s2sRef = typeof s2s.providerReference === 'string' ? s2s.providerReference.trim() : '';
      if (!s2sRef || isSyntheticOrSimulatedRef(s2sRef)) {
        await persistAnomalySafe(`anom_payout_s2s_mismatch_${docKeyId}`, {
          category: 'payout_reconciliation',
          severity: 'critical',
          code: 'PAYOUT_S2S_MISSING_REFERENCE',
          payoutDocId: docKeyId,
          uid: targetUid,
          providerMode: storedProviderMode,
          expectedReference: storedRef,
          returnedReference: s2sRef,
        });
        return {
          ok: false as const,
          status: 422,
          code: 'PAYOUT_S2S_MISSING_REFERENCE',
          error: `${actionLabel} refusée : référence transactionnelle absente ou invalide dans la réponse S2S.`,
        };
      }

      if (s2sRef !== storedRef) {
        await persistAnomalySafe(`anom_payout_s2s_mismatch_${docKeyId}`, {
          category: 'payout_reconciliation',
          severity: 'critical',
          code: 'PAYOUT_S2S_REFERENCE_MISMATCH',
          payoutDocId: docKeyId,
          uid: targetUid,
          providerMode: storedProviderMode,
          expectedReference: storedRef,
          returnedReference: s2sRef,
        });
        return {
          ok: false as const,
          status: 422,
          code: 'PAYOUT_S2S_REFERENCE_MISMATCH',
          error: `${actionLabel} refusée : référence externe retournée par le PSP incohérente.`,
        };
      }

      if (s2s.currency && s2s.currency.trim().toUpperCase() !== 'XOF') {
        await persistAnomalySafe(`anom_payout_s2s_mismatch_${docKeyId}`, {
          category: 'payout_reconciliation',
          severity: 'critical',
          code: 'PAYOUT_S2S_CURRENCY_MISMATCH',
          payoutDocId: docKeyId,
          uid: targetUid,
          providerMode: storedProviderMode,
          providerReference: storedRef,
          returnedCurrency: s2s.currency,
        });
        return {
          ok: false as const,
          status: 422,
          code: 'PAYOUT_S2S_CURRENCY_MISMATCH',
          error: `${actionLabel} refusée : devise PSP divergente (${s2s.currency}). XOF requis.`,
        };
      }

      if (
        s2s.amountFCFA !== undefined &&
        s2s.amountFCFA !== null &&
        (typeof s2s.amountFCFA !== 'number' ||
          !Number.isFinite(s2s.amountFCFA) ||
          !Number.isInteger(s2s.amountFCFA) ||
          s2s.amountFCFA !== expectedAmt)
      ) {
        await persistAnomalySafe(`anom_payout_s2s_mismatch_${docKeyId}`, {
          category: 'payout_reconciliation',
          severity: 'critical',
          code: 'PAYOUT_S2S_AMOUNT_MISMATCH',
          payoutDocId: docKeyId,
          uid: targetUid,
          providerMode: storedProviderMode,
          providerReference: storedRef,
          expectedAmountFCFA: expectedAmt,
          returnedAmountFCFA: Number.isFinite(Number(s2s.amountFCFA)) ? Number(s2s.amountFCFA) : null,
        });
        return {
          ok: false as const,
          status: 422,
          code: 'PAYOUT_S2S_AMOUNT_MISMATCH',
          error: `${actionLabel} refusée : montant PSP (${s2s.amountFCFA}) divergent du montant réservé (${expectedAmt}).`,
        };
      }

      if (expectedPhone && s2s.beneficiaryPhone) {
        const expDigits = normalizePhoneDigitsForCompare(expectedPhone);
        const gotDigits = normalizePhoneDigitsForCompare(s2s.beneficiaryPhone);
        if (expDigits && gotDigits && expDigits !== gotDigits) {
          await persistAnomalySafe(`anom_payout_s2s_mismatch_${docKeyId}`, {
            category: 'payout_reconciliation',
            severity: 'critical',
            code: 'PAYOUT_S2S_BENEFICIARY_MISMATCH',
            payoutDocId: docKeyId,
            uid: targetUid,
            providerMode: storedProviderMode,
            providerReference: storedRef,
          });
          return {
            ok: false as const,
            status: 422,
            code: 'PAYOUT_S2S_BENEFICIARY_MISMATCH',
            error: `${actionLabel} refusée : bénéficiaire retourné par le PSP incohérent avec le retrait.`,
          };
        }
      }

      await recordCheckAttempt({
        providerStatus: s2s.status,
        providerStatusCheckedAt: checkedAt,
        providerStatusSource: statusSource,
        ...(s2s.rawStatus ? { providerRawStatus: s2s.rawStatus } : {}),
      });

      if (resolution === 'compensate_failed') {
        if (s2s.status === 'succeeded') {
          await persistAnomalySafe(`anom_payout_s2s_conflict_${docKeyId}`, {
            category: 'payout_reconciliation',
            severity: 'critical',
            code: 'COMPENSATION_BLOCKED_PAYOUT_SUCCEEDED',
            payoutDocId: docKeyId,
            uid: targetUid,
            providerMode: storedProviderMode,
            providerReference: storedRef,
            amountFCFA: expectedAmt,
            s2sStatus: s2s.status,
          });
          return {
            ok: false as const,
            status: 409,
            code: 'PAYOUT_ALREADY_SUCCEEDED_EXTERNAL',
            error: 'Compensation interdite : le prestataire confirme que ce retrait a réussi. Utilisez confirm_succeeded.',
          };
        }

        if (s2s.status === 'pending') {
          return {
            ok: false as const,
            status: 409,
            code: 'PAYOUT_STILL_PENDING',
            error: 'Compensation refusée : le retrait est toujours en attente chez le prestataire. Le verrou reste maintenu.',
          };
        }

        if (s2s.status !== 'failed' || s2s.definitiveFailure !== true) {
          return {
            ok: false as const,
            status: 409,
            code: 'EXTERNAL_STATUS_UNKNOWN',
            error: `Compensation refusée : le statut externe (${s2s.rawStatus || s2s.status || 'unknown'}) ne confirme pas un échec définitif selon le contrat du prestataire.`,
          };
        }
      } else {
        // resolution === 'confirm_succeeded'
        if (s2s.status === 'pending') {
          return {
            ok: false as const,
            status: 409,
            code: 'PAYOUT_STILL_PENDING',
            error: 'Confirmation refusée : le retrait est toujours en attente chez le prestataire. Aucune finalisation prématurée n’est autorisée.',
          };
        }

        if (s2s.status === 'failed' || s2s.definitiveFailure === true) {
          await persistAnomalySafe(`anom_payout_s2s_conflict_${docKeyId}`, {
            category: 'payout_reconciliation',
            severity: 'critical',
            code: 'CONFIRM_BLOCKED_PAYOUT_FAILED',
            payoutDocId: docKeyId,
            uid: targetUid,
            providerMode: storedProviderMode,
            providerReference: storedRef,
            amountFCFA: expectedAmt,
            s2sStatus: s2s.status,
          });
          return {
            ok: false as const,
            status: 409,
            code: 'PAYOUT_FAILED_EXTERNAL',
            error: 'Confirmation interdite : le prestataire signale un échec du retrait. Utilisez compensate_failed si l’échec est définitif.',
          };
        }

        if (s2s.status !== 'succeeded') {
          return {
            ok: false as const,
            status: 409,
            code: 'EXTERNAL_STATUS_UNKNOWN',
            error: `Confirmation refusée : le statut externe (${s2s.rawStatus || s2s.status || 'unknown'}) ne confirme pas le succès du virement.`,
          };
        }
      }

      // Strict completeness check: verified terminal S2S confirmation must include XOF currency and exact integer amountFCFA
      if (
        !s2s.currency ||
        s2s.currency.trim().toUpperCase() !== 'XOF' ||
        typeof s2s.amountFCFA !== 'number' ||
        !Number.isFinite(s2s.amountFCFA) ||
        !Number.isInteger(s2s.amountFCFA)
      ) {
        return {
          ok: false as const,
          status: 422,
          code: 'PAYOUT_S2S_INCOMPLETE_EVIDENCE',
          error: `${actionLabel} refusée : réponse S2S incomplète (montant exact et devise XOF requis).`,
        };
      }

      const preRequestRef =
        typeof preData.providerRequestReference === 'string' && preData.providerRequestReference.trim()
          ? preData.providerRequestReference.trim()
          : undefined;

      verifiedS2sEvidence = {
        expectedOutcome: resolution === 'confirm_succeeded' ? 'succeeded' : 'failed',
        providerMode: storedProviderMode,
        providerReference: storedRef,
        ...(preRequestRef ? { providerRequestReference: preRequestRef } : {}),
        expectedAmountFCFA: expectedAmt,
        verifiedAmountFCFA: s2s.amountFCFA,
        verifiedCurrency: 'XOF',
        ...(expectedPhone ? { expectedBeneficiaryPhone: expectedPhone } : {}),
        ...(s2s.beneficiaryPhone ? { s2sBeneficiaryPhone: s2s.beneficiaryPhone } : {}),
        walletTypeRaw: preData.walletType,
        idempotencyKey,
        rawStatus: s2s.rawStatus,
        checkedAt,
        statusSource,
        httpStatus: s2s.httpStatus,
      };
    }

    const txResult = await db.runTransaction(async (tx) => {
      const [
        idemSnap,
        userLockSnap,
        userSnap,
        wtxSnap,
        vendorWtxSnap,
        courierWtxSnap,
        wrevSnap,
        vendorRevSnap,
        courierRevSnap,
      ] = await Promise.all([
        tx.get(idemRef),
        tx.get(userLockRef),
        tx.get(userRef),
        tx.get(wtxRef),
        tx.get(vendorWtxRef),
        tx.get(courierWtxRef),
        tx.get(wrevRef),
        tx.get(vendorRevRef),
        tx.get(courierRevRef),
      ]);

      if (!idemSnap.exists) {
        return { ok: false as const, status: 404, error: 'Opération de retrait introuvable dans Firestore.' };
      }

      const idemData = idemSnap.data() || {};
      if (idemData.uid !== targetUid) {
        return { ok: false as const, status: 400, error: 'Identifiant utilisateur incompatible avec cette clé.' };
      }

      if (idemData.status === 'committed' || idemData.status === 'failed') {
        return {
          ok: false as const,
          status: 409,
          code: verifiedS2sEvidence ? 'PAYOUT_STATE_CHANGED_DURING_S2S' : 'PAYOUT_ALREADY_TERMINAL',
          error: `Opération déjà clôturée (${idemData.status}). Réconciliation impossible.`,
        };
      }

      if (idemData.status === 'processing' && now < Number(idemData.processingExpiresAt || 0)) {
        return {
          ok: false as const,
          status: 409,
          error: 'Bail d\'exécution toujours actif : attendez l\'expiration du bail avant réconciliation administrative.',
        };
      }

      const rawReconWalletType = idemData.walletType;
      const legacyDecision = evaluateLegacyPayoutFallback({
        rawWalletType: rawReconWalletType,
        idemData,
        legacyWtxExists: wtxSnap.exists,
        legacyWtxData: wtxSnap.exists ? wtxSnap.data() : null,
      });

      let reconWalletType: 'vendor' | 'courier' | 'legacy';
      let isLegacyRecon = false;
      let regularizedFromAnomaly = false;
      let regularizationArchiveOnly = false;
      let legacyDecisionReason: string | undefined;

      if (legacyDecision.allowed) {
        reconWalletType = legacyDecision.walletType;
        isLegacyRecon = legacyDecision.isLegacy;
        legacyDecisionReason = legacyDecision.legacyReason;
        if (manualRegularization) {
          regularizedFromAnomaly = true;
          if (manualRegularization.targetCompartment === 'legacy_historical') {
            regularizationArchiveOnly = true;
            legacyDecisionReason = 'admin_controlled_legacy_regularization';
          } else {
            reconWalletType = manualRegularization.targetCompartment;
            isLegacyRecon = false;
          }
        }
      } else {
        if (!manualRegularization) {
          return {
            ok: false as const,
            status: 409,
            code: legacyDecision.code,
            anomalyType: legacyDecision.anomalyType,
            requiresAdminRegularization: true as const,
            regularizationProcedure: legacyDecision.regularizationProcedure,
            error: legacyDecision.error,
          };
        }
        if (manualRegularization.targetCompartment === 'legacy_historical') {
          if (legacyDecision.isRecent) {
            return {
              ok: false as const,
              status: 409,
              code: 'RECENT_PAYOUT_LEGACY_FORBIDDEN',
              anomalyType: 'PAYOUT_RECENT_LEGACY_BLOCKED',
              requiresAdminRegularization: true as const,
              regularizationProcedure: legacyDecision.regularizationProcedure,
              error:
                'Transaction récente : la régularisation vers legacy_historical (ou walletBalanceFCFA) est strictement interdite. Choisissez "vendor" ou "courier".',
            };
          }
          if (legacyDecision.txTimestampMs === null) {
            return {
              ok: false as const,
              status: 409,
              code: 'AMBIGUOUS_LEGACY_PAYOUT',
              anomalyType: 'PAYOUT_AMBIGUOUS_LEGACY',
              requiresAdminRegularization: true as const,
              regularizationProcedure: legacyDecision.regularizationProcedure,
              error:
                'Horodatage du retrait non vérifiable (AMBIGUOUS_LEGACY_PAYOUT) : régularisation vers legacy_historical strictement refusée. Menez une enquête manuelle séparée ou réaffectez vers "vendor" ou "courier" si justifié par le PSP.',
            };
          }
          if (!legacyDecision.hasLegacyLedgerEvidence || !wtxSnap.exists) {
            return {
              ok: false as const,
              status: 409,
              code: 'AMBIGUOUS_LEGACY_PAYOUT',
              anomalyType: 'PAYOUT_AMBIGUOUS_LEGACY',
              requiresAdminRegularization: true as const,
              regularizationProcedure: legacyDecision.regularizationProcedure,
              error:
                'Preuve historique absente de wallet_transactions : régularisation vers legacy_historical strictement refusée. Menez une enquête manuelle séparée ou réaffectez vers "vendor" ou "courier".',
            };
          }
          return {
            ok: false as const,
            status: 409,
            code: 'INVALID_PAYOUT_WALLET_TYPE',
            anomalyType: 'PAYOUT_WEBHOOK_INVALID_WALLET_TYPE',
            requiresAdminRegularization: true as const,
            regularizationProcedure: legacyDecision.regularizationProcedure,
            error:
              'Compartiment initial invalide : régularisation vers legacy_historical refusée. Réaffectez vers "vendor" ou "courier".',
          };
        }
        regularizedFromAnomaly = true;
        reconWalletType = manualRegularization.targetCompartment;
        isLegacyRecon = false;
      }

      const reconBalanceField =
        reconWalletType === 'vendor'
          ? 'vendorWalletBalanceFCFA'
          : reconWalletType === 'courier'
            ? 'courierWalletBalanceFCFA'
            : 'walletBalanceFCFA';
      const reconLedgerCol =
        reconWalletType === 'vendor'
          ? FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS
          : reconWalletType === 'courier'
            ? FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS
            : COLLECTIONS.WALLET_TRANSACTIONS;
      const targetWtxRef =
        reconWalletType === 'vendor'
          ? vendorWtxRef
          : reconWalletType === 'courier'
            ? courierWtxRef
            : wtxRef;
      const targetWtxSnap =
        reconWalletType === 'vendor'
          ? vendorWtxSnap
          : reconWalletType === 'courier'
            ? courierWtxSnap
            : wtxSnap;
      const targetRevSnap =
        reconWalletType === 'vendor'
          ? vendorRevSnap
          : reconWalletType === 'courier'
            ? courierRevSnap
            : wrevSnap;
      const legacyReconAudit: Record<string, any> = isLegacyRecon
        ? {
            legacyFallbackUsed: true,
            legacyFallbackReason: legacyDecisionReason || 'verified_legacy_wtx_exists',
          }
        : {};
      if (regularizedFromAnomaly && manualRegularization) {
        legacyReconAudit.regularizedFromAnomaly = true;
        legacyReconAudit.regularizationTargetCompartment = manualRegularization.targetCompartment;
        legacyReconAudit.regularizationJustification = cleanRegJustification;
        legacyReconAudit.regularizedBy = adminUid;
        legacyReconAudit.regularizedByEmail = adminEmail || '';
        legacyReconAudit.regularizedAt = now;
      }

      const wasDebited = idemData.status === 'processing' || idemData.status === 'uncertain';
      const reservedAmount = Math.round(
        Number(idemData.reservedAmount ?? idemData.amount ?? idemData.amountFCFA ?? 0)
      );

      const validateVerifiedEvidenceInTx = () => {
        if (!verifiedS2sEvidence) {
          return {
            ok: false as const,
            status: 409,
            code: 'PAYOUT_S2S_VERIFICATION_REQUIRED',
            error:
              resolution === 'confirm_succeeded'
                ? 'Confirmation refusée : preuve S2S vérifiée de succès requise.'
                : 'Compensation refusée : preuve S2S vérifiée d’échec définitif requise.',
          };
        }

        const expectedOutcome = resolution === 'confirm_succeeded' ? 'succeeded' : 'failed';
        const txProviderMode = String(idemData.providerMode || '').trim().toLowerCase();
        const txStoredRef = String(idemData.providerReference || idemData.providerRequestReference || '').trim();
        const txRequestRef =
          typeof idemData.providerRequestReference === 'string' && idemData.providerRequestReference.trim()
            ? idemData.providerRequestReference.trim()
            : undefined;
        const txIdemKey = String(idemData.idempotencyKey || '').trim();
        const txCurrency =
          typeof idemData.currency === 'string' && idemData.currency.trim()
            ? idemData.currency.trim().toUpperCase()
            : 'XOF';
        const txPhone = resolvePrePhone(idemData);

        const phoneMismatchWithPre =
          Boolean(verifiedS2sEvidence.expectedBeneficiaryPhone) !== Boolean(txPhone) ||
          (verifiedS2sEvidence.expectedBeneficiaryPhone &&
            txPhone &&
            normalizePhoneDigitsForCompare(txPhone) !==
              normalizePhoneDigitsForCompare(verifiedS2sEvidence.expectedBeneficiaryPhone));

        const phoneMismatchWithS2s =
          Boolean(txPhone && verifiedS2sEvidence.s2sBeneficiaryPhone) &&
          normalizePhoneDigitsForCompare(txPhone) !==
            normalizePhoneDigitsForCompare(verifiedS2sEvidence.s2sBeneficiaryPhone);

        if (
          verifiedS2sEvidence.expectedOutcome !== expectedOutcome ||
          txProviderMode !== verifiedS2sEvidence.providerMode ||
          !txStoredRef ||
          isSyntheticOrSimulatedRef(txStoredRef) ||
          txStoredRef !== verifiedS2sEvidence.providerReference ||
          (verifiedS2sEvidence.providerRequestReference || txRequestRef
            ? (txRequestRef || '') !== (verifiedS2sEvidence.providerRequestReference || '')
            : false) ||
          reservedAmount !== verifiedS2sEvidence.verifiedAmountFCFA ||
          reservedAmount !== verifiedS2sEvidence.expectedAmountFCFA ||
          txCurrency !== 'XOF' ||
          verifiedS2sEvidence.verifiedCurrency !== 'XOF' ||
          idemData.walletType !== verifiedS2sEvidence.walletTypeRaw ||
          txIdemKey !== verifiedS2sEvidence.idempotencyKey ||
          phoneMismatchWithPre ||
          phoneMismatchWithS2s ||
          (targetWtxSnap.exists && targetWtxSnap.data()?.uid && targetWtxSnap.data()?.uid !== targetUid)
        ) {
          return {
            ok: false as const,
            status: 409,
            code: 'PAYOUT_STATE_CHANGED_DURING_S2S',
            anomalyType: 'PAYOUT_RECON_STATE_CHANGED_DURING_S2S',
            error:
              'Les données du retrait (référence, montant, devise, prestataire, compartiment ou bénéficiaire) ont changé pendant la vérification S2S. Réconciliation abandonnée.',
          };
        }

        if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId !== docKeyId) {
          return {
            ok: false as const,
            status: 409,
            code: 'PAYOUT_LOCK_MISMATCH',
            anomalyType: 'PAYOUT_LOCK_OWNERSHIP_MISMATCH',
            error: 'Le verrou utilisateur n’appartient plus à ce retrait. Réconciliation abandonnée.',
          };
        }

        if (targetRevSnap.exists) {
          return {
            ok: false as const,
            status: 409,
            code: 'PAYOUT_REVERSAL_ALREADY_EXISTS',
            anomalyType:
              resolution === 'confirm_succeeded'
                ? 'PAYOUT_LATE_CONFIRM_AFTER_REVERSAL_BLOCKED'
                : 'PAYOUT_DUPLICATE_REVERSAL_BLOCKED',
            error:
              resolution === 'confirm_succeeded'
                ? 'Une écriture de contre-passation wrev_* existe déjà pour ce retrait. Confirmation tardive bloquée.'
                : 'Une écriture de contre-passation wrev_* existe déjà pour ce retrait. Double compensation bloquée.',
          };
        }

        return { ok: true as const };
      };

      if (resolution === 'confirm_succeeded') {
        if (!wasDebited) {
          return {
            ok: false as const,
            status: 409,
            error: 'Seules les opérations réservées (processing expiré ou uncertain) peuvent être confirmées en succès.',
          };
        }

        const txGuard = validateVerifiedEvidenceInTx();
        if (!txGuard.ok) {
          return txGuard;
        }

        if (targetWtxSnap.exists && targetWtxSnap.data()?.status === 'failed') {
          return {
            ok: false as const,
            status: 409,
            code: 'PAYOUT_STATE_CHANGED_DURING_S2S',
            anomalyType: 'PAYOUT_LATE_CONFIRM_AFTER_REVERSAL_BLOCKED',
            error: 'L’écriture wtx_* est déjà en échec. Confirmation tardive bloquée.',
          };
        }

        const verifiedRef = verifiedS2sEvidence!.providerReference;
        tx.update(idemRef, {
          status: 'committed',
          ...(regularizedFromAnomaly ? { walletType: reconWalletType } : {}),
          providerMode: verifiedS2sEvidence!.providerMode,
          providerReference: verifiedRef,
          providerStatus: 'succeeded',
          ...(verifiedS2sEvidence!.rawStatus ? { providerRawStatus: verifiedS2sEvidence!.rawStatus } : {}),
          providerStatusCheckedAt: verifiedS2sEvidence!.checkedAt,
          providerStatusSource: verifiedS2sEvidence!.statusSource,
          reconciledLedgerCollection: reconLedgerCol,
          processingExpiresAt: 0,
          reconciledBy: adminUid,
          reconciledByEmail: adminEmail || '',
          reconciliationNote: cleanReason,
          reconciledAt: now,
          committedAt: now,
          updatedAt: now,
          ...legacyReconAudit,
        });

        if (targetWtxSnap.exists) {
          tx.update(targetWtxRef, {
            status: 'committed',
            providerMode: verifiedS2sEvidence!.providerMode,
            providerReference: verifiedRef,
            providerStatus: 'succeeded',
            providerStatusCheckedAt: verifiedS2sEvidence!.checkedAt,
            providerStatusSource: verifiedS2sEvidence!.statusSource,
            note: `Réconciliation S2S confirmée en succès : ${cleanReason}`,
            updatedAt: now,
            ...legacyReconAudit,
          });
        }

        if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === docKeyId) {
          tx.delete(userLockRef);
        }

        return {
          ok: true as const,
          statusAfter: 'committed' as const,
          providerReference: verifiedRef,
          providerStatus: 'succeeded' as const,
          providerStatusSource: verifiedS2sEvidence!.statusSource,
          ...(regularizedFromAnomaly
            ? {
                regularizedFromAnomaly: true,
                regularizationTargetCompartment: manualRegularization?.targetCompartment,
              }
            : {}),
        };
      }

      // resolution === 'compensate_failed'
      let restoredBalance: number | undefined;

      if (wasDebited) {
        const txGuard = validateVerifiedEvidenceInTx();
        if (!txGuard.ok) {
          return txGuard;
        }
      }

      if (wasDebited) {
        if (!userSnap.exists) {
          return { ok: false as const, status: 404, error: 'Compte utilisateur introuvable pour compensation.' };
        }
        const isUserLegacyFrozen = userSnap.data()?.legacyWalletFrozen === true;
        if (isLegacyRecon && isUserLegacyFrozen) {
          if (!manualRegularization) {
            return {
              ok: false as const,
              status: 409,
              code: 'LEGACY_WALLET_FROZEN',
              anomalyType: 'PAYOUT_ADMIN_LEGACY_FROZEN',
              requiresAdminRegularization: true as const,
              regularizationProcedure: LEGACY_PAYOUT_REGULARIZATION_PROCEDURE,
              error:
                'Ancien solde portefeuille gelé : compensation automatique refusée. Utilisez la procédure de régularisation contrôlée vers vendor/courier ou legacy_historical.',
            };
          }
          if (manualRegularization.targetCompartment === 'legacy_historical') {
            regularizationArchiveOnly = true;
            regularizedFromAnomaly = true;
            legacyReconAudit.regularizedFromAnomaly = true;
            legacyReconAudit.regularizationTargetCompartment = 'legacy_historical';
            legacyReconAudit.regularizationJustification = cleanRegJustification;
            legacyReconAudit.regularizedBy = adminUid;
            legacyReconAudit.regularizedByEmail = adminEmail || '';
            legacyReconAudit.regularizedAt = now;
          }
        }

        if (regularizationArchiveOnly) {
          // Restitution sur l'archive legacy sans réactiver walletBalanceFCFA ni dégeler le portefeuille legacy
          const currentArchiveBal = Number(userSnap.data()?.legacyWalletBalanceFCFA ?? 0);
          restoredBalance = currentArchiveBal + reservedAmount;
          tx.update(userRef, {
            legacyWalletBalanceFCFA: restoredBalance,
            legacyWalletFrozen: true,
            updatedAt: now,
          });
          const archiveDocId = `leg_reg_${docKeyId}`.slice(0, 90);
          tx.set(db.collection('legacy_wallet_archives').doc(archiveDocId), {
            id: archiveDocId,
            uid: targetUid,
            idempotencyDocId: docKeyId,
            type: 'legacy_payout_regularization_archive',
            amountFCFA: reservedAmount,
            archiveBalanceAfterFCFA: restoredBalance,
            justification: cleanRegJustification,
            reconciledBy: adminUid,
            reconciledByEmail: adminEmail || '',
            createdAt: now,
            createdAtIso: new Date(now).toISOString(),
          });
        } else {
          const currentBal = Number(userSnap.data()?.[reconBalanceField] ?? 0);
          restoredBalance = currentBal + reservedAmount;
          tx.update(userRef, {
            [reconBalanceField]: restoredBalance,
            updatedAt: now,
          });
        }
      }

      tx.update(idemRef, {
        status: 'failed',
        ...(regularizedFromAnomaly && manualRegularization
          ? { walletType: manualRegularization.targetCompartment === 'legacy_historical' ? 'legacy' : reconWalletType }
          : {}),
        reconciledLedgerCollection: regularizationArchiveOnly ? 'legacy_wallet_archives' : reconLedgerCol,
        processingExpiresAt: 0,
        failedAt: now,
        reconciledBy: adminUid,
        reconciledByEmail: adminEmail || '',
        reconciliationNote: cleanReason,
        reconciledAt: now,
        ...(verifiedS2sEvidence
          ? {
              providerMode: verifiedS2sEvidence.providerMode,
              providerReference: verifiedS2sEvidence.providerReference,
              providerStatus: 'failed',
              ...(verifiedS2sEvidence.rawStatus ? { providerRawStatus: verifiedS2sEvidence.rawStatus } : {}),
              providerStatusCheckedAt: verifiedS2sEvidence.checkedAt,
              providerStatusSource: verifiedS2sEvidence.statusSource,
            }
          : {}),
        providerError: `ADMIN_RECONCILED_FAILED: ${cleanReason}`,
        updatedAt: now,
        ...legacyReconAudit,
      });

      if (wasDebited) {
        const revId = `wrev_${docKeyId}`.slice(0, 90);
        tx.set(db.collection(reconLedgerCol).doc(revId), {
          id: revId,
          uid: targetUid,
          walletType: reconWalletType,
          idempotencyDocId: docKeyId,
          relatedPayoutDocId: docKeyId,
          type: 'payout_reversal_credit',
          direction: 'credit',
          amountFCFA: reservedAmount,
          currency: 'XOF',
          ...(typeof restoredBalance === 'number' ? { balanceAfter: restoredBalance } : {}),
          status: 'committed',
          ...(verifiedS2sEvidence
            ? {
                providerMode: verifiedS2sEvidence.providerMode,
                providerReference: verifiedS2sEvidence.providerReference,
                providerStatusCheckedAt: verifiedS2sEvidence.checkedAt,
                providerStatusSource: verifiedS2sEvidence.statusSource,
              }
            : {}),
          note: `Réconciliation S2S confirmée en échec définitif (${cleanReason}) — contre-passation créditée (journal append-only)`,
          createdAt: now,
          createdAtIso: new Date(now).toISOString(),
          updatedAt: now,
          ...legacyReconAudit,
        });
      }

      if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === docKeyId) {
        tx.delete(userLockRef);
      }

      return {
        ok: true as const,
        statusAfter: 'failed' as const,
        restoredBalance,
        ...(verifiedS2sEvidence
          ? {
              providerReference: verifiedS2sEvidence.providerReference,
              providerStatus: 'failed' as const,
              providerStatusSource: verifiedS2sEvidence.statusSource,
            }
          : {}),
        ...(regularizedFromAnomaly
          ? {
              regularizedFromAnomaly: true,
              regularizationTargetCompartment: manualRegularization?.targetCompartment,
            }
          : {}),
      };
    });

    if (!txResult.ok && 'anomalyType' in txResult && txResult.anomalyType) {
      options.onAnomaly?.(txResult.anomalyType, `${txResult.error} (docKeyId=${docKeyId}, targetUid=${targetUid})`);
      if (typeof (db as any).collection === 'function') {
        try {
          const anomDocId =
            txResult.code === 'PAYOUT_STATE_CHANGED_DURING_S2S' ||
            txResult.code === 'PAYOUT_LOCK_MISMATCH' ||
            txResult.code === 'PAYOUT_REVERSAL_ALREADY_EXISTS'
              ? `anom_payout_s2s_conflict_${docKeyId}`
              : `anom_payout_${docKeyId}`;
          const requiresReg = 'requiresAdminRegularization' in txResult && txResult.requiresAdminRegularization === true;
          const regProc =
            'regularizationProcedure' in txResult && txResult.regularizationProcedure
              ? txResult.regularizationProcedure
              : LEGACY_PAYOUT_REGULARIZATION_PROCEDURE;
          await db.collection('financial_anomalies').doc(anomDocId).set(
            {
              id: anomDocId,
              category: 'payout_reconciliation',
              severity: 'critical',
              code: txResult.code || 'AMBIGUOUS_LEGACY_PAYOUT',
              payoutDocId: docKeyId,
              uid: targetUid,
              idempotencyKey,
              source: 'admin_reconcile',
              error: txResult.error,
              ...(requiresReg ? { requiresAdminRegularization: true, regularizationProcedure: regProc } : {}),
              recordedAt: now,
              recordedAtIso: new Date(now).toISOString(),
            },
            { merge: true }
          );
        } catch {
          // Non-fatal anomaly audit log persistence
        }
      }
      const { anomalyType: _omit, ...publicErr } = txResult;
      return publicErr;
    }

    return txResult;
  }

  async function listPendingWalletPayouts(limit = 50): Promise<Array<Record<string, any>>> {
    const now = nowFn();
    const results: Array<Record<string, any>> = [];
    for (const status of ['processing', 'uncertain']) {
      const snap = await db
        .collection(COLLECTIONS.PAYOUT_IDEMPOTENCY)
        .where('status', '==', status)
        .limit(limit)
        .get();
      for (const docSnap of snap.docs) {
        const d = docSnap.data() || {};
        results.push({
          ...d,
          userId: d.userId || d.uid || '',
          leaseExpired: status === 'processing' ? now >= Number(d.processingExpiresAt || 0) : false,
        });
      }
    }
    return results;
  }

  // =========================================================================
  // D. SAFE CLEANUP OF EXPIRED SECURITY DOCUMENTS
  // =========================================================================
  async function cleanupExpiredSecurityDocs(limitPerCollection = 25): Promise<{ deletedCount: number }> {
    const now = nowFn();
    let deletedCount = 0;

    const ttlCollections = [
      COLLECTIONS.AUTH_RESET_OTPS,
      COLLECTIONS.AUTH_RESET_TOKENS,
      COLLECTIONS.POD_OTP_ATTEMPTS,
      COLLECTIONS.POD_OTP_TOKENS,
    ];

    for (const colName of ttlCollections) {
      try {
        const expiredSnap = await db
          .collection(colName)
          .where('expiresAt', '<', now)
          .limit(limitPerCollection)
          .get();

        if (!expiredSnap.empty) {
          const batch = db.batch();
          for (const docSnap of expiredSnap.docs) {
            batch.delete(db.collection(colName).doc(docSnap.id));
            deletedCount++;
          }
          await batch.commit();
        }
      } catch {
        // Non-fatal cleanup
      }
    }

    // Only clean stale 'locked' user locks (NEVER 'processing' or 'uncertain' locks!)
    try {
      const staleLocksSnap = await db
        .collection(COLLECTIONS.PAYOUT_USER_LOCKS)
        .where('lockedUntil', '<', now)
        .limit(limitPerCollection)
        .get();

      if (!staleLocksSnap.empty) {
        const batch = db.batch();
        let batchHasOps = false;
        for (const docSnap of staleLocksSnap.docs) {
          const data = docSnap.data() || {};
          if (data.status === 'locked') {
            batch.delete(db.collection(COLLECTIONS.PAYOUT_USER_LOCKS).doc(docSnap.id));
            deletedCount++;
            batchHasOps = true;
          }
        }
        if (batchHasOps) {
          await batch.commit();
        }
      }
    } catch {
      // Non-fatal cleanup
    }

    return { deletedCount };
  }

  return {
    issuePasswordResetOtp,
    clearPasswordResetOtp,
    verifyPasswordResetOtp,
    consumePasswordResetToken,
    verifyDeliveryPodOtp,
    completeDeliveryPod,
    verifyWalletPayoutIdempotency,
    commitWalletPayout,
    reconcileWalletPayout,
    listPendingWalletPayouts,
    cleanupExpiredSecurityDocs,
  };
}
