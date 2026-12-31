import crypto from 'crypto';
import type {
  CommissionDebtRecord,
  CommissionTopupRecord,
  CommissionTopupStatus,
  CommissionWalletTransaction,
} from '../types';
import {
  COMMISSION_DEBT_BLOCK_MESSAGE,
  DEFAULT_COMMISSIONS_CONFIG,
  isCourierBlockedByCommissionDebt,
} from '../utils/pricingCalculator';
import {
  createSasPayCheckoutSessionOnServer,
  evaluateSasPayConfig,
  MobileMoneyHttpGetter,
  MobileMoneyHttpPoster,
  SASPAY_WEBHOOK_S2S_TIMEOUT_MS,
  verifySasPayPaymentS2S,
} from './mobileMoneyProvider';
import type { P0FirestoreLike } from './p0Security';
import { loadPlatformConfigBundle } from './platformConfigService';

export const COMMISSION_COLLECTIONS = {
  WALLET_TRANSACTIONS: 'commission_wallet_transactions',
  DEBTS: 'commission_debts',
  TOPUPS: 'commission_topups',
  PAYMENT_REFS: 'commission_payment_refs',
} as const;

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function getTopupDocId(uid: string, idempotencyKey: string): string {
  return `ctop_${sha256Hex(`${uid}:${idempotencyKey}`).slice(0, 28)}`;
}

export function getDebtDocId(orderDocId: string): string {
  const clean = String(orderDocId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `debt_${clean}`;
}

export function getCommissionDebitTxId(orderDocId: string): string {
  const clean = String(orderDocId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `cwt_comm_${clean}`;
}

export function getCommissionDebtTxId(orderDocId: string): string {
  const clean = String(orderDocId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `cwt_debt_${clean}`;
}

export function getTopupCreditTxId(topupId: string): string {
  const clean = String(topupId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `cwt_topup_${clean}`;
}

export function getPaymentRefDocId(provider: string, providerTxId: string): string {
  return `cpay_${sha256Hex(`${provider.toLowerCase()}:${providerTxId.trim()}`).slice(0, 40)}`;
}

function toSafeIntFCFA(val: unknown): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.round(n));
}

function toSignedSafeInt(val: unknown): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n);
}

/**
 * Queries open/partially paid commission debts for a courier inside or outside a transaction.
 * Sorted deterministically FIFO (oldest createdAt first, then document ID).
 */
export async function queryOpenCourierDebts(
  db: P0FirestoreLike,
  courierUid: string,
  tx?: any
): Promise<Array<{ ref: any; id: string; data: CommissionDebtRecord }>> {
  const col = db.collection(COMMISSION_COLLECTIONS.DEBTS);
  const docs: any[] = [];
  if (typeof col.where === 'function') {
    const q = col.where('courierId', '==', courierUid);
    const snap =
      tx && typeof tx.get === 'function'
        ? await tx.get(q)
        : await q.get();
    for (const d of snap?.docs || []) {
      docs.push(d);
    }
  } else if (typeof (col as any).get === 'function') {
    const snap = await (col as any).get();
    for (const d of snap?.docs || []) {
      const dd = typeof d.data === 'function' ? d.data() || {} : {};
      if (dd.courierId === courierUid) docs.push(d);
    }
  }

  const open: Array<{ ref: any; id: string; data: CommissionDebtRecord }> = [];
  for (const d of docs) {
    const data = (typeof d.data === 'function' ? d.data() : d.data) || {};
    if (
      (data.status === 'open' || data.status === 'partially_paid') &&
      toSafeIntFCFA(data.remainingAmountFCFA) > 0
    ) {
      open.push({
        ref: d.ref || col.doc(d.id),
        id: d.id,
        data: data as CommissionDebtRecord,
      });
    }
  }

  open.sort((a, b) => {
    const diff = Number(a.data.createdAt || 0) - Number(b.data.createdAt || 0);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });

  return open;
}

export interface PostPodPrepaidCommissionResult {
  settlementStatus: 'not_applicable' | 'paid_from_wallet' | 'debt_created' | 'already_settled';
  debitedFromWalletFCFA: number;
  debtCreatedFCFA: number;
  debtId?: string;
  courierPatchDelta: Record<string, any>;
}

/**
 * Computes and stages Firestore writes for post-POD commission settlement against
 * the courier's dedicated prepaid commission wallet (`commissionWalletBalanceFCFA`).
 *
 * Strictly idempotent: caller MUST pass pre-read `commDebitTxSnap` and `commDebtDocSnap`.
 * NEVER touches `walletBalanceFCFA` (earnings) or `itemValueCOD`.
 * NEVER throws or blocks POD completion.
 */
export function applyPostPodPrepaidCommissionWrites(params: {
  tx: any;
  db: P0FirestoreLike;
  courierData: Record<string, any>;
  courierUid: string;
  orderDocId: string;
  orderDisplayId: string;
  grossDeliveryFeeFCFA: number;
  commissionRatePercent: number;
  commissionAmountFCFA: number;
  commDebitTxSnapExists: boolean;
  commDebtDocSnapExists: boolean;
  now: number;
  nowIso: string;
}): PostPodPrepaidCommissionResult {
  const {
    tx,
    db,
    courierData,
    courierUid,
    orderDocId,
    orderDisplayId,
    grossDeliveryFeeFCFA,
    commissionRatePercent,
    commissionAmountFCFA,
    commDebitTxSnapExists,
    commDebtDocSnapExists,
    now,
    nowIso,
  } = params;

  const commInt = toSafeIntFCFA(commissionAmountFCFA);
  if (commInt <= 0) {
    return {
      settlementStatus: 'not_applicable',
      debitedFromWalletFCFA: 0,
      debtCreatedFCFA: 0,
      courierPatchDelta: {},
    };
  }

  if (commDebitTxSnapExists || commDebtDocSnapExists) {
    return {
      settlementStatus: 'already_settled',
      debitedFromWalletFCFA: 0,
      debtCreatedFCFA: 0,
      debtId: commDebtDocSnapExists ? getDebtDocId(orderDocId) : undefined,
      courierPatchDelta: {},
    };
  }

  const walletBefore = toSafeIntFCFA(courierData.commissionWalletBalanceFCFA);
  const debtBefore = toSafeIntFCFA(courierData.commissionDebtFCFA);
  const totalPaidBefore = toSafeIntFCFA(courierData.commissionTotalPaidFCFA);
  const totalDueBefore = toSafeIntFCFA(courierData.commissionTotalDueFCFA);

  const txCol = db.collection(COMMISSION_COLLECTIONS.WALLET_TRANSACTIONS);
  const debtCol = db.collection(COMMISSION_COLLECTIONS.DEBTS);

  if (walletBefore >= commInt) {
    const walletAfter = walletBefore - commInt;
    const debitTxId = getCommissionDebitTxId(orderDocId);
    const debitTx: CommissionWalletTransaction = {
      id: debitTxId,
      uid: courierUid,
      type: 'commission_debit',
      direction: 'debit',
      amountFCFA: commInt,
      balanceBefore: walletBefore,
      balanceAfter: walletAfter,
      debtBefore,
      debtAfter: debtBefore,
      orderId: orderDisplayId,
      orderDocId,
      grossDeliveryFeeFCFA: toSafeIntFCFA(grossDeliveryFeeFCFA),
      commissionRatePercent,
      idempotencyKey: `comm_wallet_debit_${orderDocId}`,
      status: 'committed',
      note: `Commission LivraLink ${commissionRatePercent}% sur frais de livraison (${orderDisplayId})`,
      createdAt: now,
      createdAtIso: nowIso,
    };
    tx.set(txCol.doc(debitTxId), debitTx);

    return {
      settlementStatus: 'paid_from_wallet',
      debitedFromWalletFCFA: commInt,
      debtCreatedFCFA: 0,
      courierPatchDelta: {
        commissionWalletBalanceFCFA: walletAfter,
        commissionTotalPaidFCFA: totalPaidBefore + commInt,
        commissionTotalDueFCFA: totalDueBefore + commInt,
        commissionDebtFCFA: debtBefore,
        commissionBlocked: debtBefore > 0,
        commissionWalletUpdatedAt: nowIso,
      },
    };
  }

  // Insufficient balance: debit available balance down to 0, record remaining debt & block new missions.
  const debited = Math.min(walletBefore, commInt);
  const remainingDebt = commInt - debited;
  const walletAfter = walletBefore - debited;
  const debtAfter = debtBefore + remainingDebt;
  const debtId = getDebtDocId(orderDocId);

  if (debited > 0) {
    const debitTxId = getCommissionDebitTxId(orderDocId);
    const debitTx: CommissionWalletTransaction = {
      id: debitTxId,
      uid: courierUid,
      type: 'commission_debit',
      direction: 'debit',
      amountFCFA: debited,
      balanceBefore: walletBefore,
      balanceAfter: walletAfter,
      debtBefore,
      debtAfter: debtBefore,
      orderId: orderDisplayId,
      orderDocId,
      debtId,
      grossDeliveryFeeFCFA: toSafeIntFCFA(grossDeliveryFeeFCFA),
      commissionRatePercent,
      idempotencyKey: `comm_wallet_debit_${orderDocId}`,
      status: 'committed',
      note: `Prélèvement partiel commission ${commissionRatePercent}% (${orderDisplayId}) — solde restant enregistré en dette`,
      createdAt: now,
      createdAtIso: nowIso,
    };
    tx.set(txCol.doc(debitTxId), debitTx);
  }

  const debtRecord: CommissionDebtRecord = {
    id: debtId,
    courierId: courierUid,
    orderDocId,
    orderId: orderDisplayId,
    grossDeliveryFeeFCFA: toSafeIntFCFA(grossDeliveryFeeFCFA),
    commissionRatePercent,
    commissionAmountFCFA: commInt,
    paidAmountFCFA: debited,
    remainingAmountFCFA: remainingDebt,
    status: debited > 0 ? 'partially_paid' : 'open',
    settlementRefs: debited > 0 ? [getCommissionDebitTxId(orderDocId)] : [],
    createdAt: now,
    createdAtIso: nowIso,
    updatedAt: now,
  };
  tx.set(debtCol.doc(debtId), debtRecord);

  const debtTxId = getCommissionDebtTxId(orderDocId);
  const debtTx: CommissionWalletTransaction = {
    id: debtTxId,
    uid: courierUid,
    type: 'debt_recorded',
    direction: 'info',
    amountFCFA: remainingDebt,
    balanceBefore: walletAfter,
    balanceAfter: walletAfter,
    debtBefore,
    debtAfter,
    orderId: orderDisplayId,
    orderDocId,
    debtId,
    grossDeliveryFeeFCFA: toSafeIntFCFA(grossDeliveryFeeFCFA),
    commissionRatePercent,
    idempotencyKey: `comm_wallet_debt_${orderDocId}`,
    status: 'committed',
    note: `Dette de commission enregistrée (${orderDisplayId}) : ${remainingDebt} FCFA restants dus`,
    createdAt: now,
    createdAtIso: nowIso,
  };
  tx.set(txCol.doc(debtTxId), debtTx);

  return {
    settlementStatus: 'debt_created',
    debitedFromWalletFCFA: debited,
    debtCreatedFCFA: remainingDebt,
    debtId,
    courierPatchDelta: {
      commissionWalletBalanceFCFA: walletAfter,
      commissionTotalPaidFCFA: totalPaidBefore + debited,
      commissionTotalDueFCFA: totalDueBefore + commInt,
      commissionDebtFCFA: debtAfter,
      commissionBlocked: debtAfter > 0,
      commissionWalletUpdatedAt: nowIso,
    },
  };
}

export interface InitiateCommissionTopupResult {
  ok: boolean;
  status: number;
  code?: string;
  duplicate?: boolean;
  topup?: CommissionTopupRecord;
  error?: string;
}

export async function initiateCommissionTopup(
  db: P0FirestoreLike,
  params: {
    courierUid: string;
    amountFCFA: unknown;
    idempotencyKey: string;
    callbackUrl?: string;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpPost?: MobileMoneyHttpPoster;
  }
): Promise<InitiateCommissionTopupResult> {
  const {
    courierUid,
    idempotencyKey,
    callbackUrl,
    env = process.env,
    nowMs = Date.now(),
    httpPost,
  } = params;

  const cleanUid = String(courierUid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanIdem = String(idempotencyKey || '').trim().slice(0, 128);
  if (!cleanUid || !cleanIdem || cleanIdem.length < 8) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REQUEST',
      error: 'Identifiant de livreur ou clé d’idempotence invalide.',
    };
  }

  const rawAmount = Number(params.amountFCFA);
  if (!Number.isFinite(rawAmount) || !Number.isInteger(rawAmount) || rawAmount <= 0) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AMOUNT',
      error: 'Veuillez saisir un montant entier positif en FCFA (XOF).',
    };
  }

  const { bundle } = await loadPlatformConfigBundle(db);
  const minFCFA = toSafeIntFCFA(
    bundle.commissions.commissionTopupMinFCFA ?? DEFAULT_COMMISSIONS_CONFIG.commissionTopupMinFCFA ?? 500
  );
  const maxFCFA = toSafeIntFCFA(
    bundle.commissions.commissionTopupMaxFCFA ?? DEFAULT_COMMISSIONS_CONFIG.commissionTopupMaxFCFA ?? 500000
  );

  if (rawAmount < minFCFA || rawAmount > maxFCFA) {
    return {
      ok: false,
      status: 400,
      code: 'AMOUNT_OUT_OF_RANGE',
      error: `Le montant de recharge doit être compris entre ${minFCFA.toLocaleString('fr-FR')} et ${maxFCFA.toLocaleString('fr-FR')} FCFA.`,
    };
  }

  const saspayCfg = evaluateSasPayConfig(env);
  if (!saspayCfg.ready) {
    return {
      ok: false,
      status: 503,
      code: 'SASPAY_NOT_CONFIGURED',
      error: saspayCfg.invalidReason || 'Le service de recharge en ligne SasPay n’est pas encore configuré.',
    };
  }

  const courierSnap = await db.collection('users').doc(cleanUid).get();
  if (!courierSnap?.exists) {
    return { ok: false, status: 404, code: 'COURIER_NOT_FOUND', error: 'Compte livreur introuvable.' };
  }
  const courierData = courierSnap.data() || {};
  if (courierData.role !== 'livreur') {
    return {
      ok: false,
      status: 403,
      code: 'ROLE_NOT_COURIER',
      error: 'Seuls les comptes livreurs peuvent recharger un portefeuille de commissions.',
    };
  }
  if (courierData.status === 'suspendu' || courierData.accountStatus === 'suspendu' || courierData.accountStatus === 'bloque') {
    return {
      ok: false,
      status: 403,
      code: 'COURIER_SUSPENDED',
      error: 'Votre compte livreur est suspendu.',
    };
  }

  const topupId = getTopupDocId(cleanUid, cleanIdem);
  const topupRef = db.collection(COMMISSION_COLLECTIONS.TOPUPS).doc(topupId);
  const nowIso = new Date(nowMs).toISOString();
  const internalReference = `LLCW-${cleanUid.slice(0, 6).toUpperCase()}-${nowMs.toString(36).toUpperCase()}-${crypto
    .randomBytes(3)
    .toString('hex')
    .toUpperCase()}`;

  // Atomic check-and-reserve pending record to prevent duplicate provider calls
  const reservation = await db.runTransaction(async (tx: any) => {
    const existingSnap = await tx.get(topupRef);
    if (existingSnap?.exists) {
      return { existed: true as const, record: existingSnap.data() as CommissionTopupRecord };
    }
    const newRecord: CommissionTopupRecord = {
      id: topupId,
      uid: cleanUid,
      idempotencyKey: cleanIdem,
      provider: 'saspay',
      country: 'BJ',
      internalReference,
      amountFCFA: rawAmount,
      currency: 'XOF',
      status: 'pending',
      customerEmail: typeof courierData.email === 'string' ? courierData.email.trim().toLowerCase() : undefined,
      customerPhone: typeof courierData.phone === 'string' ? courierData.phone.trim() : undefined,
      createdAt: nowMs,
      createdAtIso: nowIso,
      updatedAt: nowMs,
    };
    tx.set(topupRef, newRecord);
    return { existed: false as const, record: newRecord };
  });

  if (reservation.existed) {
    if (reservation.record.amountFCFA !== rawAmount) {
      return {
        ok: false,
        status: 409,
        code: 'IDEMPOTENCY_CONFLICT',
        error: 'Cette clé d’idempotence a déjà été utilisée pour un montant différent.',
      };
    }
    if (reservation.record.status === 'failed') {
      await topupRef.update({
        status: 'pending',
        failureReason: null,
        updatedAt: nowMs,
      });
    } else {
      return {
        ok: true,
        status: 200,
        duplicate: true,
        topup: reservation.record,
      };
    }
  }

  // Call SasPay API server-side (outside Firestore transaction; duplicate session creation is prevented by the Firestore transaction lock above)
  const createRes = await createSasPayCheckoutSessionOnServer({
    amountFCFA: rawAmount,
    description: `Recharge portefeuille commissions LivraLink (${internalReference})`,
    returnUrl: callbackUrl,
    customerEmail: reservation.record.customerEmail,
    customerName: String(courierData.fullName || courierData.name || 'Livreur LivraLink'),
    metadata: {
      operationType: 'commission_topup',
      topupId,
      internalReference,
      courierUid: cleanUid,
    },
    env,
    httpPost,
  });

  if (!createRes.ok) {
    const failedPatch: Partial<CommissionTopupRecord> = {
      status: 'failed',
      failureReason: createRes.error || 'Échec d’initialisation SasPay.',
      ...(createRes.providerTransactionId ? { providerTransactionId: createRes.providerTransactionId } : {}),
      updatedAt: Date.now(),
    };
    await topupRef.update(failedPatch);
    return {
      ok: false,
      status: createRes.status || 502,
      code: createRes.code || 'SASPAY_CREATE_FAILED',
      topup: { ...reservation.record, ...failedPatch },
      error: createRes.error || 'Impossible d’initier la recharge SasPay.',
    };
  }

  const readyPatch: Partial<CommissionTopupRecord> = {
    providerTransactionId: createRes.providerTransactionId || createRes.sessionId,
    checkoutUrl: createRes.checkoutUrl,
    checkoutToken: createRes.sessionId,
    updatedAt: Date.now(),
  };
  await topupRef.update(readyPatch);

  return {
    ok: true,
    status: 201,
    topup: { ...reservation.record, ...readyPatch },
  };
}

export interface VerifyCommissionTopupResult {
  ok: boolean;
  status: number;
  code?: string;
  duplicate?: boolean;
  topupStatus?: CommissionTopupStatus;
  topup?: CommissionTopupRecord;
  creditedWalletAmountFCFA?: number;
  settledDebtAmountFCFA?: number;
  settledDebtIds?: string[];
  balanceAfterFCFA?: number;
  debtAfterFCFA?: number;
  blockedAfter?: boolean;
  error?: string;
}

/**
 * Verifies a commission top-up strictly server-to-server (GET /v1/transactions/{id})
 * and atomically credits the courier's prepaid commission wallet + settles open debts FIFO.
 *
 * NEVER trusts frontend redirects, query parameters, or raw webhook payloads without S2S verification.
 */
export async function verifyAndCreditCommissionTopup(
  db: P0FirestoreLike,
  params: {
    topupId: string;
    callerUid?: string;
    isAdmin?: boolean;
    source?: 'courier_verify' | 'webhook' | 'reconciliation';
    providerTransactionIdOverride?: string;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpGet?: MobileMoneyHttpGetter;
    onAnomaly?: (type: string, details: string) => void;
  }
): Promise<VerifyCommissionTopupResult> {
  const {
    topupId,
    callerUid,
    isAdmin = false,
    source = 'courier_verify',
    providerTransactionIdOverride,
    env = process.env,
    nowMs = Date.now(),
    httpGet,
    onAnomaly,
  } = params;

  const cleanTopupId = String(topupId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanTopupId) {
    return { ok: false, status: 400, code: 'INVALID_TOPUP_ID', error: 'Identifiant de recharge invalide.' };
  }

  const topupRef = db.collection(COMMISSION_COLLECTIONS.TOPUPS).doc(cleanTopupId);
  const topupSnap = await topupRef.get();
  if (!topupSnap?.exists) {
    return { ok: false, status: 404, code: 'TOPUP_NOT_FOUND', error: 'Recharge introuvable.' };
  }
  const topup = topupSnap.data() as CommissionTopupRecord;

  if (callerUid && !isAdmin && topup.uid !== callerUid) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Vous ne pouvez pas vérifier la recharge d’un autre compte.',
    };
  }

  if (topup.status === 'approved') {
    return {
      ok: true,
      status: 200,
      duplicate: true,
      topupStatus: 'approved',
      topup,
      creditedWalletAmountFCFA: topup.creditedWalletAmountFCFA ?? topup.amountFCFA,
      settledDebtAmountFCFA: topup.settledDebtAmountFCFA ?? 0,
      settledDebtIds: topup.settledDebtIds ?? [],
    };
  }

  // Historical legacy provider records (e.g., retired FedaPay) are strictly read-only:
  // never call the retired provider API and never auto-credit the wallet.
  if (topup.provider && topup.provider !== 'saspay') {
    onAnomaly?.(
      'LEGACY_PROVIDER_RECONCILIATION_REQUIRED',
      `Recharge historique ${cleanTopupId} (prestataire retiré: ${topup.provider}) bloquée — réconciliation administrative manuelle requise.`
    );
    return {
      ok: false,
      status: 409,
      code: 'LEGACY_PROVIDER_RECONCILIATION_REQUIRED',
      topupStatus: topup.status,
      topup,
      error:
        topup.provider === 'fedapay'
          ? 'Transaction historique FedaPay (prestataire définitivement retiré) : aucune vérification automatique ni crédit automatique possible. Réconciliation administrative manuelle requise.'
          : `Prestataire historique non actif (${topup.provider}) : réconciliation administrative manuelle requise.`,
    };
  }

  const topupProvider = 'saspay' as const;
  const providerLabel = 'SasPay';

  const txIdToVerify = String(
    topup.providerTransactionId || providerTransactionIdOverride || ''
  ).trim();
  if (!txIdToVerify) {
    return {
      ok: false,
      status: 409,
      code: 'MISSING_PROVIDER_TX_ID',
      topupStatus: topup.status,
      error: 'Aucune transaction SasPay associée à cette recharge.',
    };
  }

  if (
    topup.providerTransactionId &&
    providerTransactionIdOverride &&
    String(topup.providerTransactionId).trim() !== String(providerTransactionIdOverride).trim()
  ) {
    onAnomaly?.(
      'TOPUP_TX_ID_MISMATCH',
      `Recharge ${cleanTopupId}: txId attendu=${topup.providerTransactionId}, reçu=${providerTransactionIdOverride}`
    );
    return {
      ok: false,
      status: 400,
      code: 'PROVIDER_TX_ID_MISMATCH',
      error: 'L’identifiant de transaction SasPay ne correspond pas à cette recharge.',
    };
  }

  // Mandatory S2S verification against SasPay API (sole active provider)
  const s2s = await verifySasPayPaymentS2S({
    paymentId: txIdToVerify,
    env,
    httpGet,
    ...(source === 'webhook' ? { timeoutMs: SASPAY_WEBHOOK_S2S_TIMEOUT_MS } : {}),
  });

  if (!s2s.verified) {
    return {
      ok: false,
      status: 502,
      code: 'S2S_VERIFICATION_FAILED',
      topupStatus: topup.status,
      error: s2s.error || 'Impossible de vérifier la transaction auprès de SasPay.',
    };
  }

  // Strict fail-closed currency, amount, reference & owner verification
  const verifiedCurrency = String(s2s.currency || '').trim().toUpperCase();
  if (verifiedCurrency !== 'XOF') {
    onAnomaly?.(
      'TOPUP_CURRENCY_MISMATCH',
      `Recharge ${cleanTopupId}: devise attendue=XOF, reçue=${verifiedCurrency || 'absente'}`
    );
    return {
      ok: false,
      status: 400,
      code: 'CURRENCY_MISMATCH',
      error: `Devise invalide (${verifiedCurrency || 'absente'}). Seul le franc CFA (XOF) est accepté.`,
    };
  }

  if (s2s.amountFCFA === undefined || s2s.amountFCFA !== toSafeIntFCFA(topup.amountFCFA)) {
    onAnomaly?.(
      'TOPUP_AMOUNT_MISMATCH',
      `Recharge ${cleanTopupId}: montant attendu=${topup.amountFCFA}, ${providerLabel}=${s2s.amountFCFA}`
    );
    return {
      ok: false,
      status: 400,
      code: 'AMOUNT_MISMATCH',
      error: `Le montant confirmé par ${providerLabel} ne correspond pas au montant de la recharge.`,
    };
  }

  if (s2s.internalReference && s2s.internalReference !== topup.internalReference) {
    onAnomaly?.(
      'TOPUP_REFERENCE_MISMATCH',
      `Recharge ${cleanTopupId}: ref attendue=${topup.internalReference}, reçue=${s2s.internalReference}`
    );
    return {
      ok: false,
      status: 400,
      code: 'REFERENCE_MISMATCH',
      error: `La référence interne ${providerLabel} ne correspond pas à cette recharge.`,
    };
  }

  if (s2s.courierUid && s2s.courierUid !== topup.uid) {
    onAnomaly?.(
      'TOPUP_COURIER_MISMATCH',
      `Recharge ${cleanTopupId}: livreur attendu=${topup.uid}, reçu=${s2s.courierUid}`
    );
    return {
      ok: false,
      status: 400,
      code: 'COURIER_MISMATCH',
      error: `La transaction ${providerLabel} appartient à un autre compte livreur.`,
    };
  }

  const nowIso = new Date(nowMs).toISOString();

  if (s2s.status === 'failed' || s2s.status === 'cancelled') {
    const newStatus: CommissionTopupStatus = s2s.status === 'cancelled' ? 'cancelled' : 'failed';
    await db.runTransaction(async (tx: any) => {
      const freshSnap = await tx.get(topupRef);
      if (!freshSnap?.exists) return;
      const fresh = freshSnap.data() as CommissionTopupRecord;
      if (fresh.status === 'approved') return;
      tx.update(topupRef, {
        status: newStatus,
        failureReason: `Statut ${providerLabel} : ${s2s.rawStatus || newStatus}`,
        providerTransactionId: txIdToVerify,
        updatedAt: nowMs,
        ...(source === 'webhook' ? { webhookReceivedAt: nowMs } : {}),
        ...(source === 'reconciliation' ? { reconciledAt: nowMs } : {}),
      });
    });
    return {
      ok: true,
      status: 200,
      topupStatus: newStatus,
      topup: { ...topup, status: newStatus, providerTransactionId: txIdToVerify },
    };
  }

  if (s2s.status !== 'approved') {
    await topupRef.update({
      status: 'verifying',
      providerTransactionId: txIdToVerify,
      updatedAt: nowMs,
      ...(source === 'webhook' ? { webhookReceivedAt: nowMs } : {}),
      ...(source === 'reconciliation' ? { reconciledAt: nowMs } : {}),
    });
    return {
      ok: true,
      status: 200,
      topupStatus: 'verifying',
      topup: { ...topup, status: 'verifying', providerTransactionId: txIdToVerify },
    };
  }

  // Atomic approval + wallet credit + FIFO debt settlement!
  const paymentRefDocId = getPaymentRefDocId(topupProvider, txIdToVerify);
  const paymentRefRef = db.collection(COMMISSION_COLLECTIONS.PAYMENT_REFS).doc(paymentRefDocId);
  const creditTxId = getTopupCreditTxId(cleanTopupId);
  const creditTxRef = db.collection(COMMISSION_COLLECTIONS.WALLET_TRANSACTIONS).doc(creditTxId);
  const courierRef = db.collection('users').doc(topup.uid);

  const txResult = await db.runTransaction(async (tx: any) => {
    // 1. ALL READS FIRST
    const [freshTopupSnap, payRefSnap, creditTxSnap, courierSnap, openDebts] = await Promise.all([
      tx.get(topupRef),
      tx.get(paymentRefRef),
      tx.get(creditTxRef),
      tx.get(courierRef),
      queryOpenCourierDebts(db, topup.uid, tx),
    ]);

    if (!freshTopupSnap?.exists) {
      return { ok: false as const, status: 404, code: 'TOPUP_NOT_FOUND', error: 'Recharge introuvable.' };
    }
    const freshTopup = freshTopupSnap.data() as CommissionTopupRecord;

    if (payRefSnap?.exists) {
      const existingRefData = payRefSnap.data() || {};
      if (existingRefData.topupId && existingRefData.topupId !== cleanTopupId) {
        return {
          ok: false as const,
          status: 409,
          code: 'TRANSACTION_ALREADY_USED',
          error: `Cette transaction ${providerLabel} a déjà été utilisée pour une autre recharge.`,
        };
      }
    }

    if (freshTopup.status === 'approved' || creditTxSnap?.exists) {
      return {
        ok: true as const,
        duplicate: true,
        topup: freshTopup,
        creditedWalletAmountFCFA: freshTopup.creditedWalletAmountFCFA ?? freshTopup.amountFCFA,
        settledDebtAmountFCFA: freshTopup.settledDebtAmountFCFA ?? 0,
        settledDebtIds: freshTopup.settledDebtIds ?? [],
      };
    }

    if (!courierSnap?.exists) {
      return { ok: false as const, status: 404, code: 'COURIER_NOT_FOUND', error: 'Livreur introuvable.' };
    }

    const courierData = courierSnap.data() || {};
    const walletBefore = toSafeIntFCFA(courierData.commissionWalletBalanceFCFA);
    const totalTopupsBefore = toSafeIntFCFA(courierData.commissionTotalTopupsFCFA);
    const totalPaidBefore = toSafeIntFCFA(courierData.commissionTotalPaidFCFA);
    const debtBefore = toSafeIntFCFA(courierData.commissionDebtFCFA);

    const topupAmount = toSafeIntFCFA(freshTopup.amountFCFA);
    let availablePool = walletBefore + topupAmount;
    let totalSettled = 0;
    const settledDebtIds: string[] = [];

    // Record top-up credit first
    const topupTx: CommissionWalletTransaction = {
      id: creditTxId,
      uid: topup.uid,
      type: 'topup_credit',
      direction: 'credit',
      amountFCFA: topupAmount,
      balanceBefore: walletBefore,
      balanceAfter: walletBefore + topupAmount,
      debtBefore,
      debtAfter: debtBefore,
      topupId: cleanTopupId,
      provider: topupProvider,
      providerReference: txIdToVerify,
      idempotencyKey: `topup_credit_${cleanTopupId}`,
      status: 'committed',
      note: `Recharge portefeuille commissions via ${providerLabel} (${freshTopup.internalReference})`,
      createdAt: nowMs,
      createdAtIso: nowIso,
    };

    // 2. ALL WRITES AFTER READS
    tx.set(paymentRefRef, {
      id: paymentRefDocId,
      provider: topupProvider,
      providerTransactionId: txIdToVerify,
      topupId: cleanTopupId,
      uid: topup.uid,
      amountFCFA: topupAmount,
      currency: 'XOF',
      createdAt: nowMs,
      createdAtIso: nowIso,
    });
    tx.set(creditTxRef, topupTx);

    let remainingOpenDebtSum = 0;
    for (const debtItem of openDebts) {
      const rem = toSafeIntFCFA(debtItem.data.remainingAmountFCFA);
      if (rem <= 0) continue;
      if (availablePool <= 0) {
        remainingOpenDebtSum += rem;
        continue;
      }

      const payNow = Math.min(availablePool, rem);
      const nextRem = rem - payNow;
      const nextPaid = toSafeIntFCFA(debtItem.data.paidAmountFCFA) + payNow;
      const nextStatus: CommissionDebtRecord['status'] = nextRem === 0 ? 'settled' : 'partially_paid';
      const settleTxId = `cwt_settle_${cleanTopupId}_${debtItem.id}`;

      const prevRefs = Array.isArray(debtItem.data.settlementRefs) ? debtItem.data.settlementRefs : [];
      tx.update(debtItem.ref, {
        paidAmountFCFA: nextPaid,
        remainingAmountFCFA: nextRem,
        status: nextStatus,
        settlementRefs: [...prevRefs, settleTxId],
        ...(nextRem === 0 ? { settledAt: nowMs, settledAtIso: nowIso } : {}),
        updatedAt: nowMs,
      });

      const settleTx: CommissionWalletTransaction = {
        id: settleTxId,
        uid: topup.uid,
        type: 'debt_settlement',
        direction: 'debit',
        amountFCFA: payNow,
        balanceBefore: availablePool,
        balanceAfter: availablePool - payNow,
        debtBefore: Math.max(0, debtBefore - totalSettled),
        debtAfter: Math.max(0, debtBefore - totalSettled - payNow),
        orderId: debtItem.data.orderId,
        orderDocId: debtItem.data.orderDocId,
        topupId: cleanTopupId,
        debtId: debtItem.id,
        idempotencyKey: settleTxId,
        status: 'committed',
        note: `Régularisation automatique commission due (${debtItem.data.orderId})`,
        createdAt: nowMs + 1,
        createdAtIso: nowIso,
      };
      tx.set(db.collection(COMMISSION_COLLECTIONS.WALLET_TRANSACTIONS).doc(settleTxId), settleTx);

      availablePool -= payNow;
      totalSettled += payNow;
      remainingOpenDebtSum += nextRem;
      settledDebtIds.push(debtItem.id);
    }

    const finalDebtAfter = remainingOpenDebtSum;
    const finalBlocked = finalDebtAfter > 0;

    tx.update(courierRef, {
      commissionWalletBalanceFCFA: availablePool,
      commissionTotalTopupsFCFA: totalTopupsBefore + topupAmount,
      commissionTotalPaidFCFA: totalPaidBefore + totalSettled,
      commissionDebtFCFA: finalDebtAfter,
      commissionBlocked: finalBlocked,
      commissionWalletUpdatedAt: nowIso,
      updatedAt: nowIso,
    });

    const approvedPatch: Partial<CommissionTopupRecord> = {
      status: 'approved',
      providerTransactionId: txIdToVerify,
      creditedWalletAmountFCFA: topupAmount,
      settledDebtAmountFCFA: totalSettled,
      settledDebtIds,
      verifiedAt: nowMs,
      verifiedAtIso: nowIso,
      updatedAt: nowMs,
      failureReason: undefined,
      ...(source === 'webhook' ? { webhookReceivedAt: nowMs } : {}),
      ...(source === 'reconciliation' ? { reconciledAt: nowMs } : {}),
    };
    const cleanedPatch: Record<string, any> = {};
    for (const [k, v] of Object.entries(approvedPatch)) {
      if (v !== undefined) cleanedPatch[k] = v;
    }
    tx.update(topupRef, cleanedPatch);

    return {
      ok: true as const,
      duplicate: false,
      topup: { ...freshTopup, ...cleanedPatch } as CommissionTopupRecord,
      creditedWalletAmountFCFA: topupAmount,
      settledDebtAmountFCFA: totalSettled,
      settledDebtIds,
      balanceAfterFCFA: availablePool,
      debtAfterFCFA: finalDebtAfter,
      blockedAfter: finalBlocked,
    };
  });

  if (!txResult.ok) {
    if (txResult.code === 'TRANSACTION_ALREADY_USED') {
      onAnomaly?.(
        'TOPUP_TX_REUSE_BLOCKED',
        `Tentative de réutilisation de la transaction ${providerLabel} ${txIdToVerify} sur la recharge ${cleanTopupId}`
      );
    }
    return {
      ok: false,
      status: txResult.status,
      code: txResult.code,
      error: txResult.error,
    };
  }

  return {
    ok: true,
    status: 200,
    duplicate: txResult.duplicate,
    topupStatus: 'approved',
    topup: txResult.topup,
    creditedWalletAmountFCFA: txResult.creditedWalletAmountFCFA,
    settledDebtAmountFCFA: txResult.settledDebtAmountFCFA,
    settledDebtIds: txResult.settledDebtIds,
    balanceAfterFCFA: txResult.balanceAfterFCFA,
    debtAfterFCFA: txResult.debtAfterFCFA,
    blockedAfter: txResult.blockedAfter,
  };
}

export async function reconcilePendingCommissionTopups(
  db: P0FirestoreLike,
  params?: {
    limit?: number;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    httpGet?: MobileMoneyHttpGetter;
    onAnomaly?: (type: string, details: string) => void;
  }
): Promise<{
  checked: number;
  approved: number;
  failed: number;
  cancelled: number;
  stillPending: number;
  errors: Array<{ topupId: string; error: string }>;
  legacySkipped: Array<{ topupId: string; provider: string; reason: string }>;
}> {
  const maxItems = Math.min(100, Math.max(1, Number(params?.limit || 50)));
  const col = db.collection(COMMISSION_COLLECTIONS.TOPUPS);
  const candidates: CommissionTopupRecord[] = [];

  if (typeof col.where === 'function') {
    for (const status of ['pending', 'verifying'] as const) {
      const snap = await col.where('status', '==', status).limit(maxItems).get();
      for (const d of snap?.docs || []) {
        candidates.push(d.data() as CommissionTopupRecord);
      }
    }
  } else if (typeof (col as any).get === 'function') {
    const snap = await (col as any).get();
    for (const d of snap?.docs || []) {
      const data = d.data() as CommissionTopupRecord;
      if (data.status === 'pending' || data.status === 'verifying') {
        candidates.push(data);
      }
    }
  }

  let checked = 0;
  let approved = 0;
  let failed = 0;
  let cancelled = 0;
  let stillPending = 0;
  const errors: Array<{ topupId: string; error: string }> = [];
  const legacySkipped: Array<{ topupId: string; provider: string; reason: string }> = [];

  for (const item of candidates.slice(0, maxItems)) {
    if (item.provider && item.provider !== 'saspay') {
      stillPending += 1;
      legacySkipped.push({
        topupId: item.id,
        provider: item.provider,
        reason:
          item.provider === 'fedapay'
            ? 'Archive historique FedaPay (prestataire retiré) : réconciliation administrative manuelle requise.'
            : `Prestataire historique non actif (${item.provider}) : réconciliation manuelle requise.`,
      });
      continue;
    }
    if (!item.providerTransactionId) {
      stillPending += 1;
      continue;
    }
    checked += 1;
    const res = await verifyAndCreditCommissionTopup(db, {
      topupId: item.id,
      isAdmin: true,
      source: 'reconciliation',
      env: params?.env,
      nowMs: params?.nowMs,
      httpGet: params?.httpGet,
      onAnomaly: params?.onAnomaly,
    });
    if (!res.ok) {
      errors.push({ topupId: item.id, error: res.error || res.code || 'Erreur inconnue' });
    } else if (res.topupStatus === 'approved') {
      approved += 1;
    } else if (res.topupStatus === 'failed') {
      failed += 1;
    } else if (res.topupStatus === 'cancelled') {
      cancelled += 1;
    } else {
      stillPending += 1;
    }
  }

  return { checked, approved, failed, cancelled, stillPending, errors, legacySkipped };
}

export async function getCourierCommissionWalletSummary(
  db: P0FirestoreLike,
  courierUid: string,
  env: NodeJS.ProcessEnv = process.env
) {
  const [{ bundle }, courierSnap, openDebts, txSnap, topupSnap] = await Promise.all([
    loadPlatformConfigBundle(db),
    db.collection('users').doc(courierUid).get(),
    queryOpenCourierDebts(db, courierUid),
    (async () => {
      const col = db.collection(COMMISSION_COLLECTIONS.WALLET_TRANSACTIONS);
      if (typeof col.where === 'function') {
        const snap = await col.where('uid', '==', courierUid).limit(100).get();
        return snap?.docs || [];
      }
      const all = await (col as any).get?.();
      return (all?.docs || []).filter((d: any) => d.data()?.uid === courierUid);
    })(),
    (async () => {
      const col = db.collection(COMMISSION_COLLECTIONS.TOPUPS);
      if (typeof col.where === 'function') {
        const snap = await col.where('uid', '==', courierUid).limit(50).get();
        return snap?.docs || [];
      }
      const all = await (col as any).get?.();
      return (all?.docs || []).filter((d: any) => d.data()?.uid === courierUid);
    })(),
  ]);

  const courierData = courierSnap?.exists ? courierSnap.data() || {} : {};
  const debtFCFA = toSafeIntFCFA(courierData.commissionDebtFCFA);
  const blocked = isCourierBlockedByCommissionDebt(courierData);
  const saspayCfg = evaluateSasPayConfig(env);

  const transactions = txSnap
    .map((d: any) => (typeof d.data === 'function' ? d.data() : d.data) as CommissionWalletTransaction)
    .sort((a: CommissionWalletTransaction, b: CommissionWalletTransaction) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

  const topups = topupSnap
    .map((d: any) => {
      const rec = (typeof d.data === 'function' ? d.data() : d.data) as CommissionTopupRecord;
      const isHistoricalLegacy = rec.provider === 'fedapay';
      return isHistoricalLegacy
        ? {
            ...rec,
            legacyHistorical: true,
            requiresManualReconciliation: rec.status === 'pending' || rec.status === 'verifying',
          }
        : rec;
    })
    .sort((a: CommissionTopupRecord, b: CommissionTopupRecord) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

  return {
    balanceFCFA: toSafeIntFCFA(courierData.commissionWalletBalanceFCFA),
    debtFCFA,
    blocked,
    blockMessage: blocked ? COMMISSION_DEBT_BLOCK_MESSAGE : null,
    totalTopupsFCFA: toSafeIntFCFA(courierData.commissionTotalTopupsFCFA),
    totalPaidFCFA: toSafeIntFCFA(courierData.commissionTotalPaidFCFA),
    totalDueFCFA: toSafeIntFCFA(courierData.commissionTotalDueFCFA),
    commissionEnabled: bundle.commissions.commissionEnabled === true,
    commissionCollectionMode: bundle.commissions.commissionCollectionMode || 'prepaid_wallet',
    commissionRatePercent: Number(bundle.commissions.platformCommissionPercent ?? 5),
    topupMinFCFA: toSafeIntFCFA(bundle.commissions.commissionTopupMinFCFA ?? 500),
    topupMaxFCFA: toSafeIntFCFA(bundle.commissions.commissionTopupMaxFCFA ?? 500000),
    saspayReady: saspayCfg.ready,
    saspayEnvironment: saspayCfg.environment,
    enabledNetworks: saspayCfg.enabledNetworks,
    payoutSupported: false as const,
    openDebts: openDebts.map((o) => o.data),
    topups,
    transactions,
  };
}

export async function getAdminCommissionOverview(
  db: P0FirestoreLike,
  env: NodeJS.ProcessEnv = process.env
) {
  const boundedGet = (col: any, lim = 250) => {
    if (col && typeof col.limit === 'function') {
      return col.limit(lim).get();
    }
    return typeof col?.get === 'function' ? col.get() : Promise.resolve({ docs: [] });
  };
  const [{ bundle }, usersSnap, txSnap, topupsSnap, debtsSnap] = await Promise.all([
    loadPlatformConfigBundle(db),
    boundedGet(db.collection('users'), 250),
    boundedGet(db.collection(COMMISSION_COLLECTIONS.WALLET_TRANSACTIONS), 250),
    boundedGet(db.collection(COMMISSION_COLLECTIONS.TOPUPS), 250),
    boundedGet(db.collection(COMMISSION_COLLECTIONS.DEBTS), 250),
  ]);

  const couriers: any[] = [];
  for (const d of usersSnap?.docs || []) {
    const data = d.data() || {};
    if (data.role === 'livreur') couriers.push({ uid: d.id, ...data });
  }

  const indebtedCouriers = couriers
    .filter((c) => isCourierBlockedByCommissionDebt(c))
    .map((c) => ({
      uid: c.uid,
      name: String(c.fullName || c.name || 'Livreur'),
      email: String(c.email || ''),
      phone: String(c.phone || ''),
      commissionWalletBalanceFCFA: toSafeIntFCFA(c.commissionWalletBalanceFCFA),
      commissionDebtFCFA: toSafeIntFCFA(c.commissionDebtFCFA),
      commissionTotalPaidFCFA: toSafeIntFCFA(c.commissionTotalPaidFCFA),
      commissionTotalDueFCFA: toSafeIntFCFA(c.commissionTotalDueFCFA),
      commissionBlocked: Boolean(c.commissionBlocked),
    }))
    .sort((a, b) => b.commissionDebtFCFA - a.commissionDebtFCFA);

  const transactions = (txSnap?.docs || [])
    .map((d: any) => d.data() as CommissionWalletTransaction)
    .sort((a: CommissionWalletTransaction, b: CommissionWalletTransaction) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

  const topups = (topupsSnap?.docs || [])
    .map((d: any) => {
      const rec = d.data() as CommissionTopupRecord;
      const isHistoricalLegacy = rec.provider === 'fedapay';
      return isHistoricalLegacy
        ? {
            ...rec,
            legacyHistorical: true,
            requiresManualReconciliation: rec.status === 'pending' || rec.status === 'verifying',
          }
        : rec;
    })
    .sort((a: CommissionTopupRecord, b: CommissionTopupRecord) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

  const debts = (debtsSnap?.docs || []).map((d: any) => d.data() as CommissionDebtRecord);

  const totalCollectedFCFA = transactions
    .filter((t: CommissionWalletTransaction) => (t.type === 'commission_debit' || t.type === 'debt_settlement') && t.status === 'committed')
    .reduce((sum: number, t: CommissionWalletTransaction) => sum + toSafeIntFCFA(t.amountFCFA), 0);

  const totalDueFCFA = debts
    .filter((d: CommissionDebtRecord) => d.status === 'open' || d.status === 'partially_paid')
    .reduce((sum: number, d: CommissionDebtRecord) => sum + toSafeIntFCFA(d.remainingAmountFCFA), 0);

  const totalTopupsConfirmedFCFA = topups
    .filter((t: CommissionTopupRecord) => t.status === 'approved')
    .reduce((sum: number, t: CommissionTopupRecord) => sum + toSafeIntFCFA(t.amountFCFA), 0);

  const paymentStatusCounts: Record<CommissionTopupStatus, number> = {
    pending: 0,
    verifying: 0,
    approved: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const t of topups) {
    const st = t.status as CommissionTopupStatus;
    if (st in paymentStatusCounts) {
      paymentStatusCounts[st] += 1;
    }
  }

  const saspayCfg = evaluateSasPayConfig(env);

  return {
    config: {
      commissionEnabled: bundle.commissions.commissionEnabled === true,
      commissionCollectionMode: bundle.commissions.commissionCollectionMode || 'prepaid_wallet',
      platformCommissionPercent: Number(bundle.commissions.platformCommissionPercent ?? 5),
      commissionTopupMinFCFA: toSafeIntFCFA(bundle.commissions.commissionTopupMinFCFA ?? 500),
      commissionTopupMaxFCFA: toSafeIntFCFA(bundle.commissions.commissionTopupMaxFCFA ?? 500000),
      commissionsActivatedAt: bundle.commissions.commissionsActivatedAt || null,
    },
    saspay: {
      ready: saspayCfg.ready,
      environment: saspayCfg.environment,
      enabledNetworks: saspayCfg.enabledNetworks,
      payoutSupported: false as const,
      missingEnvVars: saspayCfg.missingEnvVars,
    },
    kpis: {
      totalCollectedFCFA,
      totalDueFCFA,
      totalTopupsConfirmedFCFA,
      indebtedCouriersCount: indebtedCouriers.length,
      affectedCouriersCount: couriers.length,
      paymentStatusCounts,
    },
    indebtedCouriers,
    recentTopups: topups.slice(0, 100),
    recentTransactions: transactions.slice(0, 150),
  };
}

export function resolveEffectiveDeltaBalance(before: number, after: number): number {
  return toSignedSafeInt(after) - toSignedSafeInt(before);
}
