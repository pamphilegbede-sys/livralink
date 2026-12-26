import crypto from 'crypto';
import {
  applyCommissionToCourierBase,
  calculateCommissionBreakdown,
  calculateCourierRemuneration,
  DEFAULT_COMMISSIONS_CONFIG,
  DEFAULT_COURIER_REMUNERATION_CONFIG,
  resolveEffectiveCourierCommissionRate,
} from '../utils/pricingCalculator';
import {
  applyPostPodPrepaidCommissionWrites,
  COMMISSION_COLLECTIONS,
  getCommissionDebitTxId,
  getDebtDocId,
} from './commissionWalletService';
import { reconcileDeliveryTimeline } from '../utils/deliveryStatusSync';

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
  | { outcome: 'succeeded'; providerReference: string; isSimulatedProvider?: boolean }
  | { outcome: 'failed'; error: string; providerReference?: string; isSimulatedProvider?: boolean }
  | { outcome: 'uncertain'; error: string; providerReference?: string; isSimulatedProvider?: boolean };

export type PayoutProviderAdapter = (req: PayoutProviderRequest) => Promise<PayoutProviderResult>;

export interface P0SecurityOptions {
  getSecretSalt: () => string | null;
  now?: () => number;
  payoutProvider?: PayoutProviderAdapter;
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
  if (trimmed.startsWith('/api/pod/media?')) {
    try {
      const parsed = new URL(trimmed, 'https://livralink.local');
      if (parsed.pathname !== '/api/pod/media') return false;
      const rawPath = (parsed.searchParams.get('path') || '').trim();
      if (!rawPath || rawPath.includes('..')) return false;
      const match = rawPath.match(/^pod\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
      if (!match) return false;
      if (expectedOrderId && match[1] !== expectedOrderId) return false;
      return true;
    } catch {
      return false;
    }
  }
  if (
    trimmed.startsWith('https://firebasestorage.googleapis.com/') ||
    trimmed.startsWith('https://storage.googleapis.com/')
  ) {
    try {
      const parsed = new URL(trimmed);
      const decodedPath = decodeURIComponent(parsed.pathname || '');
      if (decodedPath.includes('..') || decodedPath.includes('\\')) {
        return false;
      }
      // Legacy tokenized URLs are only accepted if they point explicitly to /pod/ objects
      return /(?:^|\/)pod\/[^/]+/.test(decodedPath);
    } catch {
      return false;
    }
  }
  return false;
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
        commissionApplied: boolean;
        commissionAmountFCFA: number;
        commissionRatePercent: number;
        commissionEnabled: boolean;
        commissionSnapshot?: Record<string, any>;
        remunerationSnapshot?: Record<string, any>;
        walletBalanceAfterFCFA?: number;
        walletCreditTxId?: string;
        commissionTxId?: string;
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
    const creditTxId = `wtx_pod_${cleanDocId}`;
    const creditTxRef = db.collection(COLLECTIONS.WALLET_TRANSACTIONS).doc(creditTxId);
    const commTxId = `wtx_comm_${cleanDocId}`;
    const commTxRef = db.collection(COLLECTIONS.WALLET_TRANSACTIONS).doc(commTxId);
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
        tx.get(commTxRef),
        tx.get(configRef),
        tx.get(commDebitTxRef),
        tx.get(commDebtDocRef),
      ];
      if (tokenRef) {
        reads.push(tx.get(tokenRef));
      }
      const [deliverySnap, missionSnap, otpSnap, attemptSnap, creditTxSnap, commTxSnap, configSnap, commDebitTxSnap, commDebtDocSnap, tokenSnap] = await Promise.all(reads);

      if (!deliverySnap.exists) {
        return { ok: false as const, status: 404, error: 'Livraison introuvable dans Firestore.' };
      }

      const deliveryData = deliverySnap.data() || {};
      if (deliveryData.status === 'livree' || deliveryData.status === 'echec' || deliveryData.status === 'retourne_vendeur') {
        return { ok: false as const, status: 409, error: 'Cette livraison est déjà clôturée.' };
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
        const hasOptionalPhotoUrl = typeof photoUrl === 'string' && photoUrl.trim().length > 0;
        if (
          !isTrustedFirebaseStorageUrl(signatureDataUrl, cleanDocId) ||
          (hasOptionalPhotoUrl && !isTrustedFirebaseStorageUrl(photoUrl, cleanDocId))
        ) {
          return {
            ok: false as const,
            status: 400,
            error: 'La signature tactile du client doit être téléchargée dans Firebase Storage avant validation finale.',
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
        // In prepaid_wallet mode, commission is debited from the dedicated prepaid commission wallet
        // (or recorded as debt), NEVER deducted twice from the courier's earnings wallet.
        verifiedEarningFCFA = isPrepaidWalletMode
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
        const configVendorCommEnabled = rawCommConfig.vendorCommissionEnabled === true;
        const configServiceFeeEnabled = rawCommConfig.serviceFeeEnabled === true;

        const podBreakdown = calculateCommissionBreakdown({
          deliveryFeeFCFA: grossFeeFCFA,
          vendorConfig: vendorCommercialConfig as any,
          courierConfig: usesIndividual
            ? ({
                useGeneralTariff: false,
                ...(indivConfig || {}),
              } as any)
            : null,
          commissionsConfig: {
            ...DEFAULT_COMMISSIONS_CONFIG,
            ...rawCommConfig,
            commissionEnabled: confirmedCommissionEnabled,
            platformCommissionPercent: confirmedCommissionRatePercent,
            vendorCommissionEnabled: configVendorCommEnabled,
            serviceFeeEnabled: configServiceFeeEnabled,
          },
          pricingConfig: rawConfigData.pricing,
          vendorDiscountFCFA: Math.max(0, Number(existingComm.vendorDiscountFCFA || 0)),
          courierCommissionFCFAOverride: confirmedCommissionFCFA,
          platformCommissionRateOverridePercent: confirmedCommissionRatePercent,
        });
        const vendorCommissionFCFA = podBreakdown.vendorCommissionFCFA;
        const serviceFeeFCFA = podBreakdown.serviceFeeFCFA;
        const anyFeeOrCommEnabled =
          confirmedCommissionEnabled || configVendorCommEnabled || configServiceFeeEnabled;
        confirmedCommissionSnapshot = {
          calculatedAt: String(existingComm.calculatedAt || nowIsoPreview),
          ...existingComm,
          confirmedAt: nowIsoPreview,
          calculatedOnConfirmation: true,
          confirmationStatus: anyFeeOrCommEnabled ? 'confirmed' : 'disabled',
          commissionEnabled: confirmedCommissionEnabled,
          vendorCommissionEnabled: configVendorCommEnabled,
          serviceFeeEnabled: configServiceFeeEnabled,
          platformCommissionRatePercent: confirmedCommissionRatePercent,
          vendorCommissionRatePercent: podBreakdown.vendorCommissionRatePercent ?? 0,
          serviceFeeRatePercent: podBreakdown.serviceFeeRatePercent ?? 0,
          deliveryFeeFCFA: grossFeeFCFA,
          platformCommissionFCFA: confirmedCommissionFCFA,
          courierCommissionFCFA: confirmedCommissionFCFA,
          vendorCommissionFCFA,
          serviceFeeFCFA,
          totalPlatformRevenueFCFA: vendorCommissionFCFA + confirmedCommissionFCFA + serviceFeeFCFA,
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
          const fallbackVendorCommEnabled = confirmedCommissionSnapshot.vendorCommissionEnabled === true;
          const fallbackServiceFeeEnabled = confirmedCommissionSnapshot.serviceFeeEnabled === true;
          const fallbackVendorComm = fallbackVendorCommEnabled
            ? Math.max(0, Math.round(Number(confirmedCommissionSnapshot.vendorCommissionFCFA || 0)))
            : 0;
          const fallbackServiceFee = fallbackServiceFeeEnabled
            ? Math.max(0, Math.round(Number(confirmedCommissionSnapshot.serviceFeeFCFA || 0)))
            : 0;
          const anyFallbackEnabled =
            confirmedCommissionEnabled || fallbackVendorCommEnabled || fallbackServiceFeeEnabled;
          confirmedCommissionSnapshot = {
            ...confirmedCommissionSnapshot,
            confirmedAt: nowIsoPreview,
            calculatedOnConfirmation: true,
            confirmationStatus: anyFallbackEnabled ? 'confirmed' : 'disabled',
            commissionEnabled: confirmedCommissionEnabled,
            vendorCommissionEnabled: fallbackVendorCommEnabled,
            serviceFeeEnabled: fallbackServiceFeeEnabled,
            platformCommissionFCFA: confirmedCommissionFCFA,
            courierCommissionFCFA: confirmedCommissionFCFA,
            vendorCommissionFCFA: fallbackVendorComm,
            serviceFeeFCFA: fallbackServiceFee,
            totalPlatformRevenueFCFA:
              fallbackVendorComm + confirmedCommissionFCFA + fallbackServiceFee,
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
        photoUrl: isTrustedFirebaseStorageUrl(photoUrl, cleanDocId) ? photoUrl.trim() : '',
        signatureDataUrl: isTrustedFirebaseStorageUrl(signatureDataUrl, cleanDocId) ? signatureDataUrl.trim() : '',
        signedByName: cleanSigner,
        validatedAt: nowTime,
        validatedTimestamp: now,
        verifiedByServer: true,
      };

      const orderDisplayId = String(deliveryData.id || `#${cleanDocId}`);
      const nowIso = new Date(now).toISOString();
      const alreadyCredited = creditTxSnap.exists || deliveryData.walletCreditApplied === true;

      let walletCreditApplied = false;
      let walletCreditAmountFCFA = 0;
      let walletBalanceAfterFCFA: number | undefined;
      let courierReleasedOnline: boolean | undefined;
      const isPrepaidWalletMode = rawCommConfig.commissionCollectionMode === 'prepaid_wallet';
      let prepaidCommResult: {
        settlementStatus: 'not_applicable' | 'paid_from_wallet' | 'debt_created' | 'already_settled';
        debitedFromWalletFCFA: number;
        debtCreatedFCFA: number;
        debtId?: string;
        courierPatchDelta: Record<string, any>;
      } = {
        settlementStatus: 'not_applicable',
        debitedFromWalletFCFA: 0,
        debtCreatedFCFA: 0,
        courierPatchDelta: {},
      };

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

        if (hasValidRemunerationSnapshot && !alreadyCredited) {
          const currentBalance =
            typeof courierData.walletBalanceFCFA === 'number' && Number.isFinite(courierData.walletBalanceFCFA)
              ? Math.round(courierData.walletBalanceFCFA)
              : 0;
          const nextBalance = currentBalance + verifiedEarningFCFA;
          courierPatch.walletBalanceFCFA = nextBalance;
          walletCreditApplied = true;
          walletCreditAmountFCFA = verifiedEarningFCFA;
          walletBalanceAfterFCFA = nextBalance;

          tx.set(creditTxRef, {
            id: creditTxId,
            uid: assignedCourierId,
            type: 'delivery_earning',
            direction: 'credit',
            amountFCFA: verifiedEarningFCFA,
            grossDeliveryFeeFCFA: grossFeeFCFA,
            platformCommissionFCFA: confirmedCommissionFCFA,
            platformCommissionRatePercent: confirmedCommissionRatePercent,
            balanceBefore: currentBalance,
            balanceAfter: nextBalance,
            orderId: orderDisplayId,
            orderDocId: cleanDocId,
            idempotencyKey: `pod_credit_${cleanDocId}`,
            status: 'committed',
            note:
              confirmedCommissionFCFA > 0
                ? `Rémunération nette POD (${orderDisplayId}) — Brut ${grossFeeFCFA} F, Commission ${confirmedCommissionRatePercent}% (-${confirmedCommissionFCFA} F)`
                : `Rémunération livraison certifiée POD (${orderDisplayId})`,
            createdAt: now,
            createdAtIso: nowIso,
            updatedAt: now,
          });
        }

        if (isPrepaidWalletMode && confirmedCommissionEnabled && confirmedCommissionFCFA > 0 && !alreadyCredited) {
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

        tx.update(courierUserRef, courierPatch);
      }

      let commissionApplied = false;
      if (
        hasValidRemunerationSnapshot &&
        !alreadyCredited &&
        confirmedCommissionEnabled &&
        confirmedCommissionFCFA > 0 &&
        !commTxSnap.exists
      ) {
        commissionApplied = true;
        tx.set(commTxRef, {
          id: commTxId,
          uid: 'platform',
          type: 'platform_commission',
          direction: 'credit',
          amountFCFA: confirmedCommissionFCFA,
          grossDeliveryFeeFCFA: grossFeeFCFA,
          ratePercent: confirmedCommissionRatePercent,
          courierUid: assignedCourierId || null,
          orderId: orderDisplayId,
          orderDocId: cleanDocId,
          idempotencyKey: `pod_commission_${cleanDocId}`,
          collectionMode: isPrepaidWalletMode ? 'prepaid_wallet' : 'earnings_deduction',
          settlementStatus: prepaidCommResult.settlementStatus,
          status: 'committed',
          note: isPrepaidWalletMode
            ? `Commission plateforme ${confirmedCommissionRatePercent}% via portefeuille prépayé (${orderDisplayId})`
            : `Commission plateforme ${confirmedCommissionRatePercent}% après confirmation livraison (${orderDisplayId})`,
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
        commissionCollectionMode: isPrepaidWalletMode ? 'prepaid_wallet' : 'earnings_deduction',
        commissionSettlementStatus: prepaidCommResult.settlementStatus,
        ...(prepaidCommResult.debtId ? { commissionDebtId: prepaidCommResult.debtId } : {}),
        ...(walletCreditApplied
          ? {
              walletCreditApplied: true,
              walletCreditTxId: creditTxId,
              walletCreditAmountFCFA,
              walletCreditedAt: now,
            }
          : alreadyCredited
          ? { walletCreditApplied: true, walletCreditTxId: creditTxId }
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
          title: 'Certificat de livraison POD validé',
          message: `La livraison ${orderDisplayId} a été remise à ${cleanSigner} et certifiée par le serveur.`,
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
        commissionApplied,
        commissionAmountFCFA: confirmedCommissionFCFA,
        commissionRatePercent: confirmedCommissionRatePercent,
        commissionEnabled: confirmedCommissionEnabled,
        ...(confirmedCommissionSnapshot ? { commissionSnapshot: confirmedCommissionSnapshot } : {}),
        ...(confirmedRemunerationSnapshot ? { remunerationSnapshot: confirmedRemunerationSnapshot } : {}),
        ...(typeof walletBalanceAfterFCFA === 'number' ? { walletBalanceAfterFCFA } : {}),
        ...(walletCreditApplied ? { walletCreditTxId: creditTxId } : {}),
        ...(commissionApplied ? { commissionTxId: commTxId } : {}),
        commissionCollectionMode: isPrepaidWalletMode ? 'prepaid_wallet' : 'earnings_deduction',
        commissionSettlementStatus: prepaidCommResult.settlementStatus,
        ...(prepaidCommResult.debtId ? { commissionDebtId: prepaidCommResult.debtId } : {}),
        commissionDebitedFromWalletFCFA: prepaidCommResult.debitedFromWalletFCFA,
        commissionDebtCreatedFCFA: prepaidCommResult.debtCreatedFCFA,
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
  }): Promise<
    | { ok: true; idempotencyKey: string; lockedUntil: number; availableBalance: number }
    | {
        ok: false;
        status: number;
        error: string;
        alreadyProcessed?: boolean;
        inFlight?: boolean;
        insufficientBalance?: boolean;
        availableBalance?: number;
      }
  > {
    const { callerUid, idempotencyKey, amount } = params;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1000 || amount > 10_000_000) {
      return {
        ok: false as const,
        status: 400,
        error: 'Montant de retrait invalide (entier entre 1 000 et 10 000 000 FCFA requis).',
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
          error: 'Compte suspendu ou bloqué : retrait portefeuille refusé.',
        };
      }

      const availableBalance = Number(userData.walletBalanceFCFA ?? 0);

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

      const lockedUntil = now + PAYOUT_LOCK_TTL_MS;
      const cleanKey = String(idempotencyKey).slice(0, 128);

      tx.set(idemRef, {
        id: docKeyId,
        uid: callerUid,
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
      if (idemData.status === 'processing' || idemData.status === 'uncertain') {
        const activeLeaseExpiry = Number(idemData.processingExpiresAt || 0);
        if (idemData.status === 'processing' && now < activeLeaseExpiry) {
          return {
            proceed: false as const,
            status: 409,
            inFlight: true,
            error: 'Ce retrait est déjà en cours d\'exécution exclusive sur une autre requête ou instance. Veuillez patienter.',
          };
        }

        // Lease expired (abandoned operation) or explicit retry on 'uncertain':
        // Acquire a NEW exclusive lease atomically inside this transaction WITHOUT double-debiting!
        const leaseId = crypto.randomBytes(16).toString('hex');
        const leaseExpiresAt = now + PAYOUT_PROCESSING_LOCK_TTL_MS;
        const nextAttemptCount = Number(idemData.processingAttemptCount || 1) + 1;

        tx.update(idemRef, {
          status: 'processing',
          processingLeaseId: leaseId,
          processingStartedAt: now,
          processingExpiresAt: leaseExpiresAt,
          processingAttemptCount: nextAttemptCount,
          lastLeaseRecoveredAt: now,
          updatedAt: now,
        });

        tx.set(userLockRef, {
          uid: callerUid,
          activeDocKeyId: docKeyId,
          idempotencyKey: String(idempotencyKey).slice(0, 128),
          amount: expectedAmount,
          status: 'processing',
          processingLeaseId: leaseId,
          lockedUntil: leaseExpiresAt,
          updatedAt: now,
        });

        if (wtxSnap.exists) {
          tx.update(wtxRef, {
            status: 'processing',
            note: idemData.status === 'uncertain'
              ? 'Reprise de vérification prestataire (sans double débit)'
              : 'Récupération après expiration du bail d\'exécution (sans double débit)',
            updatedAt: now,
          });
        }

        return {
          proceed: true as const,
          recovered: true,
          leaseId,
          commitAmount: expectedAmount,
          balanceBefore: Number(idemData.balanceBefore ?? 0),
          balanceAfter: Number(idemData.balanceAfter ?? 0),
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

      const currentBalance = Number(userSnap.data()?.walletBalanceFCFA ?? 0);
      if (!Number.isFinite(currentBalance) || currentBalance < expectedAmount) {
        tx.update(idemRef, {
          status: 'failed',
          failedAt: now,
          providerError: 'INSUFFICIENT_BALANCE_AT_COMMIT',
          updatedAt: now,
        });
        if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === docKeyId) {
          tx.delete(userLockRef);
        }
        return {
          proceed: false as const,
          status: 400,
          insufficientBalance: true,
          error: `Solde disponible insuffisant lors de la validation (${Math.max(0, Number.isFinite(currentBalance) ? currentBalance : 0).toLocaleString('fr-FR')} FCFA).`,
        };
      }

      const balanceAfter = currentBalance - expectedAmount;
      const leaseId = crypto.randomBytes(16).toString('hex');
      const leaseExpiresAt = now + PAYOUT_PROCESSING_LOCK_TTL_MS;

      tx.update(userRef, {
        walletBalanceFCFA: balanceAfter,
        updatedAt: now,
      });

      tx.update(idemRef, {
        status: 'processing',
        processingLeaseId: leaseId,
        processingStartedAt: now,
        processingExpiresAt: leaseExpiresAt,
        processingAttemptCount: 1,
        reservedAmount: expectedAmount,
        balanceBefore: currentBalance,
        balanceAfter,
        updatedAt: now,
      });

      tx.set(userLockRef, {
        uid: callerUid,
        activeDocKeyId: docKeyId,
        idempotencyKey: String(idempotencyKey).slice(0, 128),
        amount: expectedAmount,
        status: 'processing',
        processingLeaseId: leaseId,
        lockedUntil: leaseExpiresAt,
        updatedAt: now,
      });

      if (!wtxSnap.exists) {
        tx.set(wtxRef, {
          id: wtxId,
          uid: callerUid,
          idempotencyDocId: docKeyId,
          idempotencyKey: String(idempotencyKey).slice(0, 128),
          type: 'payout_debit',
          direction: 'debit',
          amountFCFA: expectedAmount,
          balanceBefore: currentBalance,
          balanceAfter,
          status: 'processing',
          operator: cleanOperator,
          payoutPhone: cleanPhone,
          note: `Retrait Mobile Money (${cleanOperator.toUpperCase()})${cleanPhone ? ` vers ${cleanPhone}` : ''}`,
          createdAt: now,
          createdAtIso: new Date(now).toISOString(),
          updatedAt: now,
        });
      }

      return {
        proceed: true as const,
        recovered: false,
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
        const [idemSnap, userLockSnap, wtxSnap] = await Promise.all([
          tx.get(idemRef),
          tx.get(userLockRef),
          tx.get(wtxRef),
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
          providerReference: providerRes.providerReference,
          isSimulatedProvider: Boolean(providerRes.isSimulatedProvider),
          processingExpiresAt: 0,
          committedAt: doneNow,
          updatedAt: doneNow,
        });

        if (wtxSnap.exists) {
          tx.update(wtxRef, {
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
        const [idemSnap, userLockSnap, userSnap, wtxSnap] = await Promise.all([
          tx.get(idemRef),
          tx.get(userLockRef),
          tx.get(userRef),
          tx.get(wtxRef),
        ]);

        const idemData = idemSnap.data() || {};
        if (idemData.status === 'failed' || idemData.status === 'committed') {
          return { staleConflict: false as const };
        }
        if (idemData.processingLeaseId !== phase1.leaseId) {
          return { staleConflict: true as const };
        }

        const currentBal = Number(userSnap.data()?.walletBalanceFCFA ?? 0);
        const restoredBalance = currentBal + phase1.commitAmount;

        tx.update(userRef, {
          walletBalanceFCFA: restoredBalance,
          updatedAt: doneNow,
        });

        tx.update(idemRef, {
          status: 'failed',
          processingExpiresAt: 0,
          failedAt: doneNow,
          providerError: providerRes.error,
          updatedAt: doneNow,
        });

        if (wtxSnap.exists) {
          tx.update(wtxRef, {
            status: 'reversed',
            balanceAfter: restoredBalance,
            note: `Échec prestataire (${providerRes.error}) — solde restitué`,
            updatedAt: doneNow,
          });
        }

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
      const [idemSnap, userLockSnap, wtxSnap] = await Promise.all([
        tx.get(idemRef),
        tx.get(userLockRef),
        tx.get(wtxRef),
      ]);

      const idemData = idemSnap.data() || {};
      if (
        idemData.status === 'committed' ||
        idemData.status === 'failed' ||
        idemData.processingLeaseId !== phase1.leaseId
      ) {
        return;
      }

      tx.update(idemRef, {
        status: 'uncertain',
        processingExpiresAt: 0,
        uncertainAt: doneNow,
        providerError: providerRes.error,
        updatedAt: doneNow,
      });

      if (wtxSnap.exists) {
        tx.update(wtxRef, {
          status: 'uncertain_pending_reconciliation',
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
    providerReference?: string;
    reason?: string;
  }): Promise<
    | {
        ok: true;
        statusAfter: 'committed' | 'failed';
        restoredBalance?: number;
        providerReference?: string;
      }
    | { ok: false; status: number; error: string }
  > {
    const { adminUid, adminEmail, targetUid, idempotencyKey, resolution, providerReference, reason } = params;
    const now = nowFn();
    const docKeyId = getPayoutIdempotencyDocId(targetUid, idempotencyKey);
    const wtxId = `wtx_${docKeyId}`;

    const idemRef = db.collection(COLLECTIONS.PAYOUT_IDEMPOTENCY).doc(docKeyId);
    const userLockRef = db.collection(COLLECTIONS.PAYOUT_USER_LOCKS).doc(targetUid);
    const userRef = db.collection(COLLECTIONS.USERS).doc(targetUid);
    const wtxRef = db.collection(COLLECTIONS.WALLET_TRANSACTIONS).doc(wtxId);

    const cleanReason = String(reason || 'Réconciliation administrative manuelle').trim().slice(0, 256);

    return db.runTransaction(async (tx) => {
      const [idemSnap, userLockSnap, userSnap, wtxSnap] = await Promise.all([
        tx.get(idemRef),
        tx.get(userLockRef),
        tx.get(userRef),
        tx.get(wtxRef),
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

      if (resolution === 'confirm_succeeded') {
        if (idemData.status !== 'processing' && idemData.status !== 'uncertain') {
          return {
            ok: false as const,
            status: 409,
            error: 'Seules les opérations réservées (processing expiré ou uncertain) peuvent être confirmées en succès.',
          };
        }

        const resolvedRef = String(providerReference || idemData.providerReference || `ADMIN_RECON_${docKeyId.slice(0, 12).toUpperCase()}`).trim().slice(0, 128);
        tx.update(idemRef, {
          status: 'committed',
          providerReference: resolvedRef,
          processingExpiresAt: 0,
          reconciledBy: adminUid,
          reconciledByEmail: adminEmail || '',
          reconciliationNote: cleanReason,
          reconciledAt: now,
          committedAt: now,
          updatedAt: now,
        });

        if (wtxSnap.exists) {
          tx.update(wtxRef, {
            status: 'committed',
            providerReference: resolvedRef,
            note: `Réconciliation admin confirmée : ${cleanReason}`,
            updatedAt: now,
          });
        }

        if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === docKeyId) {
          tx.delete(userLockRef);
        }

        return {
          ok: true as const,
          statusAfter: 'committed' as const,
          providerReference: resolvedRef,
        };
      }

      // resolution === 'compensate_failed'
      const wasDebited = idemData.status === 'processing' || idemData.status === 'uncertain';
      const reservedAmount = Number(idemData.reservedAmount ?? idemData.amount ?? 0);
      let restoredBalance: number | undefined;

      if (wasDebited) {
        if (!userSnap.exists) {
          return { ok: false as const, status: 404, error: 'Compte utilisateur introuvable pour compensation.' };
        }
        const currentBal = Number(userSnap.data()?.walletBalanceFCFA ?? 0);
        restoredBalance = currentBal + reservedAmount;
        tx.update(userRef, {
          walletBalanceFCFA: restoredBalance,
          updatedAt: now,
        });
      }

      tx.update(idemRef, {
        status: 'failed',
        processingExpiresAt: 0,
        failedAt: now,
        reconciledBy: adminUid,
        reconciledByEmail: adminEmail || '',
        reconciliationNote: cleanReason,
        reconciledAt: now,
        providerError: `ADMIN_RECONCILED_FAILED: ${cleanReason}`,
        updatedAt: now,
      });

      if (wtxSnap.exists) {
        tx.update(wtxRef, {
          status: 'reversed',
          ...(typeof restoredBalance === 'number' ? { balanceAfter: restoredBalance } : {}),
          note: `Réconciliation admin annulée (${cleanReason}) — solde restitué`,
          updatedAt: now,
        });
      }

      if (userLockSnap.exists && userLockSnap.data()?.activeDocKeyId === docKeyId) {
        tx.delete(userLockRef);
      }

      return {
        ok: true as const,
        statusAfter: 'failed' as const,
        restoredBalance,
      };
    });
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
