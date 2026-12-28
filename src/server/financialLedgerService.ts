import crypto from 'crypto';
import type { P0FirestoreLike, P0Transaction } from './p0Security';
import { resolveOrderPaymentBreakdown } from '../utils/paymentModes';

export const FINANCIAL_COLLECTIONS = {
  VENDOR_WALLET_TRANSACTIONS: 'vendor_wallet_transactions',
  COURIER_WALLET_TRANSACTIONS: 'courier_wallet_transactions',
  COURIER_CASH_EVENTS: 'courier_cash_events',
  PLATFORM_LEDGER: 'platform_ledger',
  ORDER_ESCROW_LEDGER: 'order_escrow_ledger',
  PSP_SETTLEMENT_TRACKING: 'psp_settlement_tracking',
  REFUNDS: 'refunds',
  REFUND_EXTERNAL_REFS: 'refund_external_refs',
  REGULARIZATION_DEBTS: 'regularization_debts',
  LEGACY_WALLET_TRANSACTIONS: 'wallet_transactions',
} as const;

export type RefundWorkflowStatus =
  | 'requested'
  | 'reversing_internal'
  | 'manual_payout_pending'
  | 'completed'
  | 'refunded'
  | 'partially_refunded'
  | 'failed'
  | 'cancelled';

export type SettlementBatchStatus =
  | 'unsettled'
  | 'pending_review'
  | 'settled'
  | 'disputed';

export function assertExactIntegerFCFA(value: unknown, fieldName = 'amountFCFA'): number {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    throw new Error(`${fieldName} doit être un entier XOF positif ou nul.`);
  }
  return n;
}

export function normalizeExternalRefKey(ref: string): string {
  const clean = String(ref || '').trim().toLowerCase();
  return crypto.createHash('sha256').update(`refund_ext:${clean}`, 'utf8').digest('hex').slice(0, 44);
}

export const OFFICIAL_FIREBASE_STORAGE_BUCKET = 'gen-lang-client-0654978401.firebasestorage.app';

export function getAllowedStorageBuckets(): string[] {
  const buckets = new Set<string>([OFFICIAL_FIREBASE_STORAGE_BUCKET.toLowerCase()]);
  const envCandidates = [
    process.env.FIREBASE_STORAGE_BUCKET,
    process.env.VITE_FIREBASE_STORAGE_BUCKET,
    process.env.GCLOUD_STORAGE_BUCKET,
  ];
  for (const candidate of envCandidates) {
    const clean = String(candidate || '').trim().toLowerCase();
    if (clean && /^[a-z0-9][a-z0-9._-]{2,120}$/.test(clean)) {
      buckets.add(clean);
    }
  }
  return Array.from(buckets);
}

/**
 * Date charnière d'isolation stricte des portefeuilles (P0) :
 * toute opération postérieure à cette coupure ne peut plus utiliser walletBalanceFCFA.
 * En production (NODE_ENV === 'production'), toute variable d'environnement LEGACY_PAYOUT_CUTOFF_MS
 * ou surcharge tentant de repousser la coupure au-delà de DEFAULT_LEGACY_PAYOUT_CUTOFF_MS
 * ou dans le futur est explicitement rejetée.
 */
export const DEFAULT_LEGACY_PAYOUT_CUTOFF_MS = Date.UTC(2026, 6, 1, 0, 0, 0); // 2026-07-01T00:00:00.000Z

export function resolveLegacyPayoutCutoffMs(
  overrideMs?: number,
  options?: { isProduction?: boolean; nowMs?: number }
): number {
  const isProd = options?.isProduction ?? process.env.NODE_ENV === 'production';
  const nowMs = options?.nowMs ?? Date.now();
  const rawEnv = process.env.LEGACY_PAYOUT_CUTOFF_MS;
  const hasEnv = rawEnv !== undefined && String(rawEnv).trim() !== '';

  if (hasEnv) {
    const envVal = Number(String(rawEnv).trim());
    if (!Number.isFinite(envVal) || envVal <= 0) {
      if (isProd) {
        throw new Error(
          'CONFIGURATION_ERROR: LEGACY_PAYOUT_CUTOFF_MS invalide en production (timestamp positif en ms requis).'
        );
      }
    } else if (isProd && (envVal > DEFAULT_LEGACY_PAYOUT_CUTOFF_MS || envVal > nowMs)) {
      throw new Error(
        'CONFIGURATION_ERROR: LEGACY_PAYOUT_CUTOFF_MS ne peut pas dépasser le cutoff validé (2026-07-01) ni être poussé dans le futur en production.'
      );
    } else {
      if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
        if (isProd && (overrideMs > DEFAULT_LEGACY_PAYOUT_CUTOFF_MS || overrideMs > nowMs)) {
          throw new Error(
            'CONFIGURATION_ERROR: surcharge du cutoff legacy au-delà du cutoff validé interdite en production.'
          );
        }
        return overrideMs;
      }
      return envVal;
    }
  }

  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    if (isProd && (overrideMs > DEFAULT_LEGACY_PAYOUT_CUTOFF_MS || overrideMs > nowMs)) {
      throw new Error(
        'CONFIGURATION_ERROR: surcharge du cutoff legacy au-delà du cutoff validé interdite en production.'
      );
    }
    return overrideMs;
  }
  return DEFAULT_LEGACY_PAYOUT_CUTOFF_MS;
}

export function extractLegacyPayoutTimestampMs(
  idemData: Record<string, any> | undefined | null,
  legacyWtxData?: Record<string, any> | undefined | null
): number | null {
  const numericCandidates = [
    idemData?.createdAt,
    idemData?.processingStartedAt,
    idemData?.verifiedAt,
    idemData?.reservedAt,
    legacyWtxData?.createdAt,
    legacyWtxData?.reservedAt,
  ].filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0) as number[];

  for (const isoCandidate of [idemData?.createdAtIso, legacyWtxData?.createdAtIso]) {
    if (typeof isoCandidate === 'string' && isoCandidate.trim()) {
      const parsed = Date.parse(isoCandidate.trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        numericCandidates.push(parsed);
      }
    }
  }

  if (numericCandidates.length === 0) return null;
  return Math.min(...numericCandidates);
}

export type LegacyPayoutFallbackDecision =
  | {
      allowed: true;
      walletType: 'vendor' | 'courier' | 'legacy';
      isLegacy: boolean;
      legacyReason?: string;
      txTimestampMs: number | null;
    }
  | {
      allowed: false;
      code:
        | 'INVALID_PAYOUT_WALLET_TYPE'
        | 'RECENT_PAYOUT_MISSING_WALLET_TYPE'
        | 'AMBIGUOUS_LEGACY_PAYOUT';
      anomalyType: string;
      error: string;
      requiresAdminRegularization: true;
      regularizationProcedure: string;
      isRecent: boolean;
      hasLegacyLedgerEvidence: boolean;
      txTimestampMs: number | null;
    };

export const LEGACY_PAYOUT_REGULARIZATION_PROCEDURE =
  'Utilisez POST /api/admin/wallet/reconcile-payout avec manualRegularization: { targetCompartment: "courier" | "vendor" | "legacy_historical", justification: "<motif >= 12 car.>" } après vérification des justificatifs PSP.';

export function evaluateLegacyPayoutFallback(params: {
  rawWalletType: unknown;
  idemData: Record<string, any>;
  legacyWtxExists: boolean;
  legacyWtxData?: Record<string, any> | null;
  cutoffMs?: number;
}): LegacyPayoutFallbackDecision {
  const { rawWalletType, idemData, legacyWtxExists, legacyWtxData, cutoffMs } = params;

  if (rawWalletType === 'vendor') {
    return { allowed: true, walletType: 'vendor', isLegacy: false, txTimestampMs: null };
  }
  if (rawWalletType === 'courier') {
    return { allowed: true, walletType: 'courier', isLegacy: false, txTimestampMs: null };
  }

  const effectiveCutoffMs = resolveLegacyPayoutCutoffMs(cutoffMs);
  const txTimestampMs = extractLegacyPayoutTimestampMs(idemData, legacyWtxData);
  const hasExplicitLegacyMarker = rawWalletType === 'legacy' || idemData.isLegacyHistorical === true;
  const hasLegacyLedgerEvidence = Boolean(legacyWtxExists);

  // Unknown non-empty walletType other than vendor/courier/legacy
  if (
    rawWalletType !== undefined &&
    rawWalletType !== null &&
    rawWalletType !== '' &&
    rawWalletType !== 'legacy'
  ) {
    return {
      allowed: false,
      code: 'INVALID_PAYOUT_WALLET_TYPE',
      anomalyType: 'PAYOUT_WEBHOOK_INVALID_WALLET_TYPE',
      error: `Compartiment portefeuille du retrait invalide ("${String(rawWalletType)}") : réconciliation automatique refusée, intervention administrative contrôlée requise.`,
      requiresAdminRegularization: true,
      regularizationProcedure: LEGACY_PAYOUT_REGULARIZATION_PROCEDURE,
      isRecent: txTimestampMs !== null && txTimestampMs >= effectiveCutoffMs,
      hasLegacyLedgerEvidence,
      txTimestampMs,
    };
  }

  // Missing walletType AND no legacy evidence at all -> reject immediately
  if (!hasLegacyLedgerEvidence && !hasExplicitLegacyMarker) {
    return {
      allowed: false,
      code: 'INVALID_PAYOUT_WALLET_TYPE',
      anomalyType: 'PAYOUT_WEBHOOK_INVALID_WALLET_TYPE',
      error: 'Compartiment portefeuille du retrait invalide ou manquant : aucune écriture legacy historique vérifiable.',
      requiresAdminRegularization: true,
      regularizationProcedure: LEGACY_PAYOUT_REGULARIZATION_PROCEDURE,
      isRecent: txTimestampMs !== null && txTimestampMs >= effectiveCutoffMs,
      hasLegacyLedgerEvidence: false,
      txTimestampMs,
    };
  }

  // Recent transaction (>= cutoff) MUST NEVER touch or reactivate legacy walletBalanceFCFA
  if (txTimestampMs !== null && txTimestampMs >= effectiveCutoffMs) {
    return {
      allowed: false,
      code: 'RECENT_PAYOUT_MISSING_WALLET_TYPE',
      anomalyType: 'PAYOUT_RECENT_LEGACY_BLOCKED',
      error:
        'Transaction récente (postérieure à la coupure P0) sans compartiment isolé : réactivation de walletBalanceFCFA interdite. Régularisation administrative vers vendor ou courier requise.',
      requiresAdminRegularization: true,
      regularizationProcedure: LEGACY_PAYOUT_REGULARIZATION_PROCEDURE,
      isRecent: true,
      hasLegacyLedgerEvidence,
      txTimestampMs,
    };
  }

  // Ambiguous legacy transaction: missing verifiable timestamp OR missing legacy ledger entry
  if (txTimestampMs === null || !hasLegacyLedgerEvidence) {
    return {
      allowed: false,
      code: 'AMBIGUOUS_LEGACY_PAYOUT',
      anomalyType: 'PAYOUT_AMBIGUOUS_LEGACY',
      error:
        !hasLegacyLedgerEvidence
          ? 'Retrait legacy sans écriture vérifiable dans wallet_transactions : réconciliation automatique refusée, intervention administrative contrôlée requise.'
          : 'Ancienneté du retrait legacy non vérifiable (horodatage manquant) : réconciliation automatique refusée, intervention administrative contrôlée requise.',
      requiresAdminRegularization: true,
      regularizationProcedure: LEGACY_PAYOUT_REGULARIZATION_PROCEDURE,
      isRecent: false,
      hasLegacyLedgerEvidence,
      txTimestampMs,
    };
  }

  const legacyReason =
    rawWalletType === 'legacy'
      ? 'explicit_legacy_wallet_type'
      : idemData.isLegacyHistorical === true
        ? 'flagged_historical_payout'
        : 'verified_legacy_wtx_exists';

  return {
    allowed: true,
    walletType: 'legacy',
    isLegacy: true,
    legacyReason,
    txTimestampMs,
  };
}

function isSafeRefundProofObjectPath(decodedPath: string): boolean {
  if (!decodedPath || decodedPath.includes('..') || decodedPath.includes('\\') || /[\u0000-\u001f]/.test(decodedPath)) {
    return false;
  }
  const normalized = decodedPath.replace(/^\/+/, '');
  return /^refund_proofs\/[a-zA-Z0-9_-]{2,120}\/[a-zA-Z0-9_.-]{3,160}$/.test(normalized);
}

export function isTrustedRefundProofUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (/[\u0000-\u001f]/.test(trimmed)) return false;

  // Reject phantom relative proxy routes (no /api/refunds/proof route exists)
  if (trimmed.startsWith('/')) return false;

  // Raw canonical Storage object path: refund_proofs/{refundId}/{fileName}
  if (/^refund_proofs\//.test(trimmed)) {
    return isSafeRefundProofObjectPath(trimmed);
  }

  const allowedBuckets = getAllowedStorageBuckets();

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;

    if (parsed.hostname === 'firebasestorage.googleapis.com') {
      // Expected: /v0/b/<bucket>/o/<encodedObjectPath>
      const m = parsed.pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
      if (!m) return false;
      const bucket = decodeURIComponent(m[1] || '').toLowerCase();
      if (!allowedBuckets.includes(bucket)) return false;
      const objectPath = decodeURIComponent(m[2] || '');
      return isSafeRefundProofObjectPath(objectPath);
    }

    if (parsed.hostname === 'storage.googleapis.com') {
      // Expected: /<bucket>/<objectPath>
      const m = parsed.pathname.match(/^\/([^/]+)\/(.+)$/);
      if (!m) return false;
      const bucket = decodeURIComponent(m[1] || '').toLowerCase();
      if (!allowedBuckets.includes(bucket)) return false;
      const objectPath = decodeURIComponent(m[2] || '');
      return isSafeRefundProofObjectPath(objectPath);
    }

    return false;
  } catch {
    return false;
  }
}

export const BLOCKING_REFUND_STATUSES = new Set([
  'requested',
  'reversing_internal',
  'manual_payout_pending',
  'pending_manual',
  'partial',
  'partially_refunded',
  'refunded',
  'completed',
]);

export function isRefundLockActive(orderData: Record<string, any> | undefined | null): boolean {
  if (!orderData) return false;
  if (orderData.refundLock === true) return true;
  const refundStatus = String(orderData.refundStatus || '').trim().toLowerCase();
  if (BLOCKING_REFUND_STATUSES.has(refundStatus)) {
    return true;
  }
  const paymentStatus = String(orderData.paymentStatus || '').trim().toLowerCase();
  if (paymentStatus === 'refunded' || paymentStatus === 'partially_refunded') {
    return true;
  }
  return false;
}

export function getOrderSettlementEligibilityFailure(
  orderData: Record<string, any> | undefined | null,
  orderDocId = ''
): { code: string; error: string } | null {
  if (!orderData) {
    return {
      code: 'ORDER_NOT_FOUND',
      error: `Commande introuvable${orderDocId ? ` : ${orderDocId}` : ''}.`,
    };
  }
  const breakdown = resolveOrderPaymentBreakdown(orderData);
  const paymentStatus = String(orderData.paymentStatus || '').trim().toLowerCase();
  const orderStatus = String(orderData.status || '').trim().toLowerCase();
  const refundStatus = String(orderData.refundStatus || '').trim().toLowerCase();

  if (
    orderStatus === 'annulee' ||
    orderStatus === 'cancelled' ||
    orderData.refundLock === true ||
    isRefundLockActive(orderData) ||
    BLOCKING_REFUND_STATUSES.has(refundStatus) ||
    paymentStatus === 'refunded' ||
    paymentStatus === 'partially_refunded' ||
    Number(orderData.refundedAmountFCFA || 0) > 0
  ) {
    return {
      code: 'ORDER_REFUND_LOCKED_OR_CANCELLED',
      error: `Règlement refusé pour ${orderDocId || 'la commande'} : commande annulée, sous verrou de remboursement ou déjà remboursée.`,
    };
  }

  if (!breakdown.requiresOnlinePayment || paymentStatus !== 'paid') {
    return {
      code: 'ORDER_NOT_ONLINE_PAID',
      error: `La commande ${orderDocId || ''} n'est pas payée en ligne (statut: ${paymentStatus || 'inconnu'}).`,
    };
  }

  return null;
}

export function isOrderEligibleForSettlement(orderData: Record<string, any>): boolean {
  return getOrderSettlementEligibilityFailure(orderData) === null;
}

export function computeLedgerBalanceFromEntries(
  entries: Array<Record<string, any>>
): { creditsFCFA: number; debitsFCFA: number; reversalsFCFA: number; computedBalanceFCFA: number } {
  let creditsFCFA = 0;
  let debitsFCFA = 0;
  let reversalsFCFA = 0;

  for (const e of entries) {
    const status = String(e.status || 'committed').toLowerCase();
    if (status === 'failed' || status === 'ignored' || status === 'cancelled') continue;
    const amt = Math.max(0, Math.round(Number(e.amountFCFA || 0)));
    const dir = String(e.direction || '').toLowerCase();
    const type = String(e.type || '').toLowerCase();
    if (type.includes('reversal') || type.includes('clawback')) {
      if (dir === 'debit') reversalsFCFA += amt;
      else creditsFCFA += amt;
    } else if (dir === 'credit') {
      creditsFCFA += amt;
    } else if (dir === 'debit') {
      debitsFCFA += amt;
    }
  }

  return {
    creditsFCFA,
    debitsFCFA,
    reversalsFCFA,
    computedBalanceFCFA: creditsFCFA - debitsFCFA - reversalsFCFA,
  };
}

/**
 * Records or updates pending internal accounting escrow for an online-paid order (Option 2 or 3).
 * Note: `order_escrow_ledger` is strictly an internal accounting register, NOT a bank escrow account.
 */
export function stageOrderEscrowAndSettlementPending(params: {
  tx: P0Transaction;
  db: P0FirestoreLike;
  orderDocId: string;
  orderDisplayId: string;
  merchantId: string;
  customerPaymentMode: 'delivery_fee_online' | 'full_online';
  paidAmountFCFA: number;
  productAmountFCFA: number;
  deliveryFeeFCFA: number;
  paymentId: string;
  provider: string;
  providerReference: string;
  nowMs: number;
  nowIso: string;
  escrowExists?: boolean;
  settlementExists?: boolean;
}) {
  const {
    tx,
    db,
    orderDocId,
    orderDisplayId,
    merchantId,
    customerPaymentMode,
    paidAmountFCFA,
    productAmountFCFA,
    deliveryFeeFCFA,
    paymentId,
    provider,
    providerReference,
    nowMs,
    nowIso,
    escrowExists = false,
    settlementExists = false,
  } = params;

  const escrowRef = db.collection(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER).doc(`esc_${orderDocId}`);
  const settlementRef = db
    .collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING)
    .doc(`stl_ord_${orderDocId}`);

  if (!escrowExists) {
    tx.set(escrowRef, {
      id: `esc_${orderDocId}`,
      orderDocId,
      orderId: orderDisplayId,
      merchantId,
      customerPaymentMode,
      provider,
      providerReference,
      paymentId,
      paidAmountFCFA: Math.round(paidAmountFCFA),
      vendorPendingAmountFCFA: customerPaymentMode === 'full_online' ? Math.round(productAmountFCFA) : 0,
      deliveryFeeAmountFCFA: Math.round(deliveryFeeFCFA),
      currency: 'XOF',
      status: 'pending_pod',
      accountingNote: 'Registre comptable interne uniquement (ne constitue pas un séquestre bancaire).',
      createdAt: nowMs,
      createdAtIso: nowIso,
      updatedAt: nowMs,
    });
  }

  if (!settlementExists) {
    tx.set(settlementRef, {
      id: `stl_ord_${orderDocId}`,
      recordType: 'order_payment_tracking',
      orderDocId,
      orderId: orderDisplayId,
      merchantId,
      customerPaymentMode,
      provider,
      providerReference,
      paymentId,
      grossAmountFCFA: Math.round(paidAmountFCFA),
      netSettledAmountFCFA: 0,
      currency: 'XOF',
      settlementStatus: 'unsettled',
      withdrawableEligible: false,
      reconciliationMode: 'manual_admin_verified',
      createdAt: nowMs,
      createdAtIso: nowIso,
      updatedAt: nowMs,
    });
  }
}

/**
 * Pure reusable ledger settlement calculator shared between payout guards
 * (`checkSettledFundsForPayout`) and wallet overview UIs (`getVendorWalletOverview`).
 * Fails closed: unknown credit types or credits missing a verified `orderDocId` are NEVER
 * counted as settled/withdrawable.
 */
export function computeNetSettledFromLedger(params: {
  entries: Array<Record<string, any>>;
  trackingByOrder: Map<string, Record<string, any>>;
}): {
  settledTotalFCFA: number;
  alreadyPaidOutFCFA: number;
  availableSettledFCFA: number;
  unsettledTotalFCFA: number;
  unreconciledCreditsFCFA: number;
  orderDocIds: string[];
} {
  const { entries, trackingByOrder } = params;
  const orderCredits = new Map<string, number>();
  let explicitSettledCredits = 0;
  let unreconciledCreditsFCFA = 0;
  let totalDebitsOrReversals = 0;

  for (const e of entries) {
    const status = String(e.status || 'committed').toLowerCase();
    if (status === 'failed' || status === 'cancelled' || status === 'ignored') continue;
    const amt = Math.max(0, Math.round(Number(e.amountFCFA || 0)));
    if (amt <= 0) continue;
    const dir = String(e.direction || '').toLowerCase();
    const type = String(e.type || '').toLowerCase();

    if (dir === 'debit') {
      totalDebitsOrReversals += amt;
    } else if (dir === 'credit') {
      const orderKey = typeof e.orderDocId === 'string' && e.orderDocId.trim() ? e.orderDocId.trim() : '';
      if (orderKey && (type === 'vendor_order_earning' || type === 'delivery_earning')) {
        orderCredits.set(orderKey, (orderCredits.get(orderKey) || 0) + amt);
      } else if (type === 'payout_reversal_credit') {
        // Reversal of a failed payout returns previously reserved funds (never inflates settled credits)
        totalDebitsOrReversals = Math.max(0, totalDebitsOrReversals - amt);
      } else if (
        (type === 'admin_adjustment_credit' || type === 'manual_settled_credit') &&
        e.settlementStatus === 'settled' &&
        e.withdrawableEligible === true
      ) {
        explicitSettledCredits += amt;
      } else {
        // Fail closed: any unknown credit type or credit without verified orderDocId is NOT withdrawable
        unreconciledCreditsFCFA += amt;
      }
    }
  }

  let settledTotalFCFA = explicitSettledCredits;
  let unsettledTotalFCFA = unreconciledCreditsFCFA;

  for (const [orderDocId, creditAmt] of orderCredits.entries()) {
    const track = trackingByOrder.get(orderDocId) || null;
    if (track && track.settlementStatus === 'settled' && track.withdrawableEligible === true) {
      settledTotalFCFA += creditAmt;
    } else {
      unsettledTotalFCFA += creditAmt;
    }
  }

  const availableSettledFCFA = Math.max(0, settledTotalFCFA - totalDebitsOrReversals);
  return {
    settledTotalFCFA,
    alreadyPaidOutFCFA: totalDebitsOrReversals,
    availableSettledFCFA,
    unsettledTotalFCFA,
    unreconciledCreditsFCFA,
    orderDocIds: Array.from(orderCredits.keys()),
  };
}

/**
 * Fetches ALL ledger docs for a user in a compartment without silent `.limit(250)` truncation.
 * Uses cursor pagination (`orderBy`/`startAfter`) when supported by the Firestore instance.
 */
export async function fetchAllCompartmentLedgerEntries(
  db: P0FirestoreLike,
  colName: string,
  uid: string,
  tx?: P0Transaction
): Promise<Array<Record<string, any>>> {
  const col: any = db.collection(colName);
  const pageSize = 500;
  const maxPages = 100; // safety guard (50,000 docs)

  const readQuery = async (q: any) => {
    if (tx && typeof (tx as any).get === 'function') {
      // Only pass Query to tx.get on real Firestore Admin SDK (check constructor/name or fallback safely)
      try {
        return await (tx as any).get(q);
      } catch {
        return await q.get();
      }
    }
    return await q.get();
  };

  if (typeof col.where === 'function') {
    const baseQuery = col.where('uid', '==', uid);
    if (typeof baseQuery.orderBy === 'function' && typeof baseQuery.startAfter === 'function') {
      const results: Array<Record<string, any>> = [];
      let lastSnap: any = null;
      for (let page = 0; page < maxPages; page++) {
        let q = baseQuery.orderBy('createdAt', 'asc').limit(pageSize);
        if (lastSnap) q = q.startAfter(lastSnap);
        const snap = await readQuery(q);
        const docs = snap?.docs || [];
        for (const d of docs) results.push({ id: d.id, ...(d.data() || {}) });
        if (docs.length < pageSize) break;
        lastSnap = docs[docs.length - 1];
      }
      return results;
    }

    // Fallback when in-memory mock does not support orderBy/startAfter (NO silent limit truncation!)
    const snap = await readQuery(baseQuery);
    return (snap?.docs || []).map((d: any) => ({ id: d.id, ...(d.data() || {}) }));
  }

  if (typeof col.get === 'function') {
    const snap = await col.get();
    return (snap?.docs || [])
      .map((d: any) => ({ id: d.id, ...(d.data() || {}) }))
      .filter((d: any) => d.uid === uid);
  }

  return [];
}

/**
 * Checks whether an online-paid user's compartment has enough reconciled/settled funds
 * before allowing a real payout withdrawal.
 */
export async function checkSettledFundsForPayout(
  db: P0FirestoreLike,
  params: {
    uid: string;
    walletType: 'vendor' | 'courier';
    requestedAmountFCFA: number;
    tx?: P0Transaction;
  }
): Promise<{
  eligible: boolean;
  settledTotalFCFA: number;
  alreadyPaidOutFCFA: number;
  availableSettledFCFA: number;
  unsettledTotalFCFA: number;
  unreconciledCreditsFCFA: number;
  reason?: string;
}> {
  const { uid, walletType, requestedAmountFCFA, tx } = params;
  const txColName =
    walletType === 'vendor'
      ? FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS
      : FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS;

  const entries = await fetchAllCompartmentLedgerEntries(db, txColName, uid, tx);

  // Gather unique orderDocIds referenced by earning credits
  const orderIds = Array.from(
    new Set(
      entries
        .filter((e) => {
          const st = String(e.status || 'committed').toLowerCase();
          if (st === 'failed' || st === 'cancelled' || st === 'ignored') return false;
          const dir = String(e.direction || '').toLowerCase();
          const type = String(e.type || '').toLowerCase();
          return (
            dir === 'credit' &&
            (type === 'vendor_order_earning' || type === 'delivery_earning') &&
            typeof e.orderDocId === 'string' &&
            e.orderDocId.trim().length > 0
          );
        })
        .map((e) => String(e.orderDocId).trim())
    )
  );

  // Read settlement tracking status for each order (via tx when available to prevent TOCTOU)
  const trackingCol = db.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING);
  const trackingByOrder = new Map<string, Record<string, any>>();
  await Promise.all(
    orderIds.map(async (orderDocId) => {
      const ref = trackingCol.doc(`stl_ord_${orderDocId}`);
      const trackSnap = tx ? await tx.get(ref) : await ref.get();
      if (trackSnap?.exists) {
        trackingByOrder.set(orderDocId, trackSnap.data() || {});
      }
    })
  );

  const calc = computeNetSettledFromLedger({ entries, trackingByOrder });
  if (calc.availableSettledFCFA < requestedAmountFCFA) {
    return {
      eligible: false,
      settledTotalFCFA: calc.settledTotalFCFA,
      alreadyPaidOutFCFA: calc.alreadyPaidOutFCFA,
      availableSettledFCFA: calc.availableSettledFCFA,
      unsettledTotalFCFA: calc.unsettledTotalFCFA,
      unreconciledCreditsFCFA: calc.unreconciledCreditsFCFA,
      reason:
        calc.unsettledTotalFCFA > 0
          ? `Fonds non encore rapprochés auprès de SasPay : ${calc.availableSettledFCFA.toLocaleString('fr-FR')} FCFA disponibles au retrait (${calc.unsettledTotalFCFA.toLocaleString('fr-FR')} FCFA en attente de rapprochement).`
          : `Solde rapproché insuffisant (${calc.availableSettledFCFA.toLocaleString('fr-FR')} FCFA disponibles au retrait).`,
    };
  }

  return {
    eligible: true,
    settledTotalFCFA: calc.settledTotalFCFA,
    alreadyPaidOutFCFA: calc.alreadyPaidOutFCFA,
    availableSettledFCFA: calc.availableSettledFCFA,
    unsettledTotalFCFA: calc.unsettledTotalFCFA,
    unreconciledCreditsFCFA: calc.unreconciledCreditsFCFA,
  };
}

/**
 * Manual admin reconciliation of a SasPay bank/settlement batch.
 * Never invents an undocumented SasPay Settlement API: records verifiable proof and marks
 * linked order payments as `settled` and withdrawable-eligible.
 */
export const MAX_SETTLEMENT_BATCH_FCFA = 500_000_000;

export function parseStrictSettlementDateIso(
  rawSettledDateIso: unknown,
  nowMs: number = Date.now()
): { ok: true; iso: string; timestampMs: number } | { ok: false; code: string; error: string } {
  if (typeof rawSettledDateIso !== 'string') {
    return {
      ok: false,
      code: 'INVALID_SETTLED_DATE',
      error: 'Date de règlement SasPay requise au format ISO valide (YYYY-MM-DD ou ISO-8601).',
    };
  }
  const trimmed = rawSettledDateIso.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'INVALID_SETTLED_DATE',
      error: 'Date de règlement SasPay obligatoire (champ vide refusé).',
    };
  }
  const isoMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2}))?$/
  );
  if (!isoMatch) {
    return {
      ok: false,
      code: 'INVALID_SETTLED_DATE',
      error: 'Date de règlement SasPay invalide (format strict YYYY-MM-DD ou ISO-8601 avec fuseau requis).',
    };
  }
  const year = Number(isoMatch[1]);
  const month = Number(isoMatch[2]);
  const day = Number(isoMatch[3]);
  const hasTime = Boolean(isoMatch[4] !== undefined);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return {
      ok: false,
      code: 'INVALID_SETTLED_DATE',
      error: 'Date de règlement SasPay invalide (mois ou jour hors limites).',
    };
  }
  const calCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calCheck.getUTCFullYear() !== year ||
    calCheck.getUTCMonth() !== month - 1 ||
    calCheck.getUTCDate() !== day
  ) {
    return {
      ok: false,
      code: 'INVALID_SETTLED_DATE',
      error: 'Date de règlement SasPay inexistante dans le calendrier.',
    };
  }
  if (hasTime) {
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = Number(isoMatch[6] || 0);
    if (hour > 23 || minute > 59 || second > 59) {
      return {
        ok: false,
        code: 'INVALID_SETTLED_DATE',
        error: 'Heure de règlement SasPay invalide.',
      };
    }
  }
  const parsedMs = Date.parse(hasTime ? trimmed : `${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(parsedMs)) {
    return {
      ok: false,
      code: 'INVALID_SETTLED_DATE',
      error: 'Date de règlement SasPay non reconnue.',
    };
  }

  // Reject future settlement dates (allow 15 min clock skew on full timestamps, or up to current max global UTC+14 calendar day on date-only strings)
  const maxAllowedMs = hasTime
    ? nowMs + 15 * 60 * 1000
    : (() => {
        const furthestToday = new Date(nowMs + 14 * 60 * 60 * 1000);
        return Date.UTC(
          furthestToday.getUTCFullYear(),
          furthestToday.getUTCMonth(),
          furthestToday.getUTCDate(),
          23,
          59,
          59,
          999
        );
      })();

  if (parsedMs > maxAllowedMs) {
    return {
      ok: false,
      code: 'INVALID_SETTLED_DATE',
      error: 'La date de règlement SasPay ne peut pas être située dans le futur.',
    };
  }

  return {
    ok: true,
    iso: new Date(parsedMs).toISOString(),
    timestampMs: parsedMs,
  };
}

export async function recordManualSettlementBatch(
  db: P0FirestoreLike,
  params: {
    adminUid: string;
    adminEmail: string;
    adminRole?: string;
    canOverrideNetExceedingGross?: boolean;
    batchReference: string;
    settledDateIso: string;
    grossAmountFCFA: number;
    netReceivedAmountFCFA: number;
    proofUrl: string;
    orderDocIds: string[];
    notes?: string;
    allowNetExceedingGross?: boolean;
    netExceedingGrossReason?: string;
    nowMs?: number;
  }
): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  batchId?: string;
  settledDateIso?: string;
  settledOrders?: string[];
  error?: string;
}> {
  const {
    adminUid,
    adminEmail,
    adminRole,
    canOverrideNetExceedingGross,
    batchReference,
    settledDateIso,
    grossAmountFCFA,
    netReceivedAmountFCFA,
    proofUrl,
    orderDocIds,
    notes,
    allowNetExceedingGross = false,
    netExceedingGrossReason,
    nowMs = Date.now(),
  } = params;

  const cleanRef = String(batchReference || '').trim().slice(0, 128);
  if (cleanRef.length < 4) {
    return { ok: false, status: 400, code: 'INVALID_BATCH_REF', error: 'Référence de règlement SasPay requise (min 4 caractères).' };
  }
  if (
    typeof grossAmountFCFA !== 'number' ||
    !Number.isFinite(grossAmountFCFA) ||
    !Number.isInteger(grossAmountFCFA) ||
    grossAmountFCFA <= 0 ||
    grossAmountFCFA > MAX_SETTLEMENT_BATCH_FCFA ||
    typeof netReceivedAmountFCFA !== 'number' ||
    !Number.isFinite(netReceivedAmountFCFA) ||
    !Number.isInteger(netReceivedAmountFCFA) ||
    netReceivedAmountFCFA <= 0 ||
    netReceivedAmountFCFA > MAX_SETTLEMENT_BATCH_FCFA
  ) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AMOUNT',
      error: `Les montants brut et net doivent être des entiers FCFA finis entre 1 et ${MAX_SETTLEMENT_BATCH_FCFA.toLocaleString('fr-FR')} FCFA.`,
    };
  }
  const hasSuperOverridePrivilege =
    canOverrideNetExceedingGross === true ||
    (canOverrideNetExceedingGross === undefined &&
      (adminRole === 'super_admin' ||
        String(adminEmail || '').trim().toLowerCase() === 'pamphile.gbede@gmail.com'));
  const cleanOverrideReason = String(netExceedingGrossReason || '').trim().slice(0, 300);
  if (allowNetExceedingGross && !hasSuperOverridePrivilege) {
    return {
      ok: false,
      status: 403,
      code: 'SETTLEMENT_OVERRIDE_FORBIDDEN',
      error:
        'Seul le Super-Administrateur disposant de la permission finance.settlement_override peut autoriser un net reçu supérieur au brut.',
    };
  }
  if (netReceivedAmountFCFA > grossAmountFCFA) {
    if (!allowNetExceedingGross) {
      return {
        ok: false,
        status: 422,
        code: 'NET_EXCEEDS_GROSS',
        error: 'Le montant net reçu ne peut pas dépasser le montant brut déclaré sans justification explicite.',
      };
    }
    if (cleanOverrideReason.length < 12) {
      return {
        ok: false,
        status: 400,
        code: 'NET_EXCEEDS_GROSS_REASON_REQUIRED',
        error: 'Une justification explicite d’au moins 12 caractères est requise lorsque le montant net reçu dépasse le montant brut.',
      };
    }
  }
  const parsedSettledDate = parseStrictSettlementDateIso(settledDateIso, nowMs);
  if (!parsedSettledDate.ok) {
    return {
      ok: false,
      status: 400,
      code: parsedSettledDate.code,
      error: parsedSettledDate.error,
    };
  }
  if (!isTrustedRefundProofUrl(proofUrl)) {
    return { ok: false, status: 400, code: 'PROOF_REQUIRED', error: 'Preuve de règlement valide (Storage sécurisé) requise.' };
  }
  const uniqueOrderIds = Array.from(
    new Set(
      (Array.isArray(orderDocIds) ? orderDocIds : [])
        .map((id) => String(id || '').trim().replace(/[^a-zA-Z0-9_-]/g, ''))
        .filter(Boolean)
    )
  ).slice(0, 100);
  if (uniqueOrderIds.length === 0) {
    return { ok: false, status: 400, code: 'ORDERS_REQUIRED', error: 'Au moins une commande payée en ligne doit être liée au lot.' };
  }

  const batchHash = crypto.createHash('sha256').update(`stl_batch:${cleanRef.toLowerCase()}`, 'utf8').digest('hex').slice(0, 24);
  const batchId = `stl_batch_${batchHash}`;
  const batchRef = db.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING).doc(batchId);
  const nowIso = new Date(nowMs).toISOString();

  return db.runTransaction(async (tx) => {
    const existingBatch = await tx.get(batchRef);
    if (existingBatch.exists) {
      return {
        ok: false as const,
        status: 409,
        code: 'DUPLICATE_SETTLEMENT_BATCH',
        error: 'Cette référence de lot de règlement SasPay a déjà été rapprochée.',
      };
    }

    const orderSnaps = await Promise.all(
      uniqueOrderIds.map((id) => tx.get(db.collection('deliveries').doc(id)))
    );
    const trackSnaps = await Promise.all(
      uniqueOrderIds.map((id) =>
        tx.get(db.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING).doc(`stl_ord_${id}`))
      )
    );

    let sumExpectedGross = 0;
    for (let i = 0; i < uniqueOrderIds.length; i++) {
      const ordId = uniqueOrderIds[i];
      const oSnap = orderSnaps[i];
      const tSnap = trackSnaps[i];
      if (!oSnap.exists) {
        return { ok: false as const, status: 404, code: 'ORDER_NOT_FOUND', error: `Commande introuvable : ${ordId}.` };
      }
      const oData = oSnap.data() || {};
      const eligibilityFailure = getOrderSettlementEligibilityFailure(oData, ordId);
      if (eligibilityFailure) {
        return {
          ok: false as const,
          status: 409,
          code: eligibilityFailure.code,
          error: eligibilityFailure.error,
        };
      }
      if (tSnap.exists && tSnap.data()?.settlementStatus === 'settled') {
        return {
          ok: false as const,
          status: 409,
          code: 'ORDER_ALREADY_SETTLED',
          error: `La commande ${ordId} est déjà rapprochée dans un autre lot.`,
        };
      }
      sumExpectedGross += Math.round(Number(oData.paidAmountFCFA || 0));
    }

    if (sumExpectedGross !== grossAmountFCFA) {
      return {
        ok: false as const,
        status: 422,
        code: 'SETTLEMENT_GROSS_MISMATCH',
        error: `Somme brute des commandes (${sumExpectedGross} FCFA) différente du montant brut déclaré (${grossAmountFCFA} FCFA).`,
      };
    }

    tx.set(batchRef, {
      id: batchId,
      recordType: 'settlement_batch',
      batchReference: cleanRef,
      provider: 'saspay',
      currency: 'XOF',
      settledDateIso: parsedSettledDate.iso,
      grossAmountFCFA,
      netReceivedAmountFCFA,
      observedFeeDeltaFCFA: grossAmountFCFA - netReceivedAmountFCFA,
      netExceedingGrossJustified: netReceivedAmountFCFA > grossAmountFCFA,
      ...(netReceivedAmountFCFA > grossAmountFCFA
        ? { netExceedingGrossReason: cleanOverrideReason }
        : {}),
      proofUrl: proofUrl.trim(),
      orderDocIds: uniqueOrderIds,
      settlementStatus: 'settled',
      verifiedByUid: adminUid,
      verifiedByEmail: adminEmail,
      verifiedByRole: adminRole || 'admin',
      verifiedAt: nowMs,
      verifiedAtIso: nowIso,
      notes: String(notes || '').trim().slice(0, 300),
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    for (let i = 0; i < uniqueOrderIds.length; i++) {
      const ordId = uniqueOrderIds[i];
      const oData = orderSnaps[i].data() || {};
      const tRef = db.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING).doc(`stl_ord_${ordId}`);
      tx.set(
        tRef,
        {
          id: `stl_ord_${ordId}`,
          recordType: 'order_payment_tracking',
          orderDocId: ordId,
          orderId: String(oData.id || `#${ordId}`),
          merchantId: String(oData.merchantId || ''),
          provider: String(oData.paymentProvider || 'saspay'),
          providerReference: String(oData.paymentProviderRef || ''),
          grossAmountFCFA: Math.round(Number(oData.paidAmountFCFA || 0)),
          currency: 'XOF',
          settlementStatus: 'settled',
          withdrawableEligible: true,
          settlementBatchId: batchId,
          settlementBatchReference: cleanRef,
          verifiedByUid: adminUid,
          verifiedByEmail: adminEmail,
          settledAt: nowMs,
          settledAtIso: nowIso,
          updatedAt: nowMs,
        },
        { merge: true }
      );
      tx.update(db.collection('deliveries').doc(ordId), {
        settlementStatus: 'settled',
        settlementBatchId: batchId,
        settledAt: nowMs,
        updatedAt: nowMs,
      });
    }

    return {
      ok: true as const,
      status: 201,
      batchId,
      settledDateIso: parsedSettledDate.iso,
      settledOrders: uniqueOrderIds,
    };
  });
}

/**
 * Initiates a verified manual refund request (`requested`) or directly marks an order as
 * requiring manual refund when an admin cancels a paid online order.
 * NEVER claims funds have left SasPay until an external ref + Storage proof are verified.
 */
export function stageRefundRequestOnCancel(params: {
  tx: P0Transaction;
  db: P0FirestoreLike;
  orderDocId: string;
  orderDisplayId: string;
  orderData: Record<string, any>;
  adminUid: string;
  adminEmail: string;
  reason: string;
  nowMs: number;
  nowIso: string;
}): string | null {
  const { tx, db, orderDocId, orderDisplayId, orderData, adminUid, adminEmail, reason, nowMs, nowIso } = params;
  const breakdown = resolveOrderPaymentBreakdown(orderData);
  const paidAmountFCFA = Math.round(Number(orderData.paidAmountFCFA || 0));
  if (!breakdown.requiresOnlinePayment || orderData.paymentStatus !== 'paid' || paidAmountFCFA <= 0) {
    return null;
  }
  const alreadyRefunded = Math.round(Number(orderData.refundedAmountFCFA || 0));
  const remaining = Math.max(0, paidAmountFCFA - alreadyRefunded);
  if (remaining <= 0) return null;

  const refundId = `ref_cancel_${orderDocId}`;
  const refundRef = db.collection(FINANCIAL_COLLECTIONS.REFUNDS).doc(refundId);
  tx.set(
    refundRef,
    {
      id: refundId,
      orderId: orderDisplayId,
      orderDocId,
      paymentId: orderData.paymentId || null,
      provider: orderData.paymentProvider || 'saspay',
      providerReference: orderData.paymentProviderRef || '',
      targetUid: String(orderData.clientId || orderData.merchantId || ''),
      amountFCFA: remaining,
      paidAmountFCFA,
      remainingRefundableBeforeFCFA: remaining,
      isPostPod: false,
      refundType: 'full',
      status: 'requested' as RefundWorkflowStatus,
      workflowSource: 'admin_cancel_paid_order',
      reason: String(reason || 'Annulation administrative d’une commande payée en ligne').slice(0, 300),
      externalRefundRef: null,
      proofUrl: null,
      createdByUid: adminUid,
      createdByEmail: adminEmail,
      createdAt: nowMs,
      createdAtIso: nowIso,
      updatedAt: nowMs,
    },
    { merge: true }
  );

  tx.set(
    db.collection(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER).doc(`esc_${orderDocId}`),
    {
      status: 'cancelled',
      cancelledAt: nowMs,
      updatedAt: nowMs,
    },
    { merge: true }
  );

  return refundId;
}

/**
 * Completes a manual verified refund atomically with:
 * - mandatory unique `externalRefundRef` locked in `refund_external_refs`
 * - mandatory trusted Storage `proofUrl`
 * - `refundLock` concurrency guard on the delivery document
 * - explicit split validation for partial post-POD refunds (`vendorReversalFCFA + courierReversalFCFA + commissionReversalFCFA === amountFCFA`)
 * - strictly append-only reversal entries (NEVER mutates historical ledger rows, NEVER creates silent negative balances)
 * - blocking `regularization_debts` when post-payout compartment balance is insufficient.
 */
export async function executeVerifiedManualRefund(
  db: P0FirestoreLike,
  params: {
    refundId?: string;
    orderDocId: string;
    amountFCFA: number;
    targetUid: string;
    reason: string;
    externalRefundRef: string;
    proofUrl: string;
    idempotencyKey: string;
    vendorReversalFCFA?: number;
    courierReversalFCFA?: number;
    commissionReversalFCFA?: number;
    adminUid: string;
    adminEmail: string;
    isProduction?: boolean;
    allowLegacyMissingPaymentRecord?: boolean;
    legacyOverrideReason?: string;
    nowMs?: number;
  }
): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  duplicate?: boolean;
  refund?: Record<string, any>;
  regularizationDebtsCreated?: Array<Record<string, any>>;
  error?: string;
}> {
  const {
    orderDocId,
    amountFCFA,
    targetUid,
    reason,
    externalRefundRef,
    proofUrl,
    idempotencyKey,
    vendorReversalFCFA,
    courierReversalFCFA,
    commissionReversalFCFA,
    adminUid,
    adminEmail,
    isProduction = false,
    allowLegacyMissingPaymentRecord = false,
    legacyOverrideReason,
    nowMs = Date.now(),
  } = params;

  const cleanOrderDocId = String(orderDocId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanTargetUid = String(targetUid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanReason = String(reason || '').trim().slice(0, 300);
  const cleanExtRef = String(externalRefundRef || '').trim().slice(0, 128);
  const cleanIdem = String(params.refundId || idempotencyKey || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 96);

  if (!cleanOrderDocId || !cleanTargetUid || !cleanIdem || cleanReason.length < 3) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REFUND_REQUEST',
      error: 'Commande, bénéficiaire, clé d’idempotence et motif (min 3 caractères) requis.',
    };
  }
  if (!Number.isInteger(amountFCFA) || amountFCFA <= 0 || amountFCFA > 50_000_000) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AMOUNT',
      error: 'Montant de remboursement invalide (entier XOF > 0 requis).',
    };
  }
  if (cleanExtRef.length < 4) {
    return {
      ok: false,
      status: 400,
      code: 'EXTERNAL_REF_REQUIRED',
      error: 'Référence de remboursement externe unique obligatoire (min 4 caractères).',
    };
  }
  if (!isTrustedRefundProofUrl(proofUrl)) {
    return {
      ok: false,
      status: 400,
      code: 'REFUND_PROOF_REQUIRED',
      error: 'Preuve de remboursement sécurisée (Firebase Storage) obligatoire avant marquage comme remboursé.',
    };
  }

  const extRefKey = normalizeExternalRefKey(cleanExtRef);
  const extRefDoc = db.collection(FINANCIAL_COLLECTIONS.REFUND_EXTERNAL_REFS).doc(extRefKey);
  const refundRef = db.collection(FINANCIAL_COLLECTIONS.REFUNDS).doc(cleanIdem);
  const deliveryRef = db.collection('deliveries').doc(cleanOrderDocId);
  const nowIso = new Date(nowMs).toISOString();

  return db.runTransaction(async (tx) => {
    const [existingRefundSnap, extRefSnap, deliverySnap] = await Promise.all([
      tx.get(refundRef),
      tx.get(extRefDoc),
      tx.get(deliveryRef),
    ]);

    if (existingRefundSnap.exists) {
      const ex = existingRefundSnap.data() || {};
      if (ex.status === 'completed' || ex.status === 'refunded' || ex.status === 'partially_refunded') {
        return { ok: true as const, status: 200, duplicate: true, refund: ex };
      }
      if (ex.status === 'reversing_internal' || ex.status === 'manual_payout_pending') {
        // Proceed only when called explicitly to finalize pending manual payout with ref + proof
      } else if (ex.status !== 'requested') {
        return {
          ok: false as const,
          status: 409,
          code: 'INVALID_REFUND_STATE',
          error: `Impossible de finaliser un remboursement au statut "${String(ex.status || 'inconnu')}".`,
        };
      }
    }

    if (extRefSnap.exists && String(extRefSnap.data()?.refundId || '') !== cleanIdem) {
      return {
        ok: false as const,
        status: 409,
        code: 'DUPLICATE_EXTERNAL_REFUND_REF',
        error: 'Cette référence externe de remboursement a déjà été utilisée.',
      };
    }

    if (!deliverySnap.exists) {
      return { ok: false as const, status: 404, code: 'ORDER_NOT_FOUND', error: 'Commande introuvable.' };
    }
    const dData = deliverySnap.data() || {};
    if (dData.refundLock === true && String(dData.refundLockId || '') !== cleanIdem) {
      return {
        ok: false as const,
        status: 409,
        code: 'REFUND_LOCKED_CONCURRENT',
        error: 'Un autre remboursement est en cours de traitement sur cette commande.',
      };
    }

    const participants = [
      String(dData.merchantId || ''),
      String(dData.courierId || ''),
      String(dData.clientId || ''),
    ].filter(Boolean);
    if (!participants.includes(cleanTargetUid)) {
      return {
        ok: false as const,
        status: 403,
        code: 'REFUND_TARGET_MISMATCH',
        error: 'Le bénéficiaire spécifié n’est pas partie prenante à cette commande.',
      };
    }

    const paidStatus = String(dData.paymentStatus || '').toLowerCase();
    if (paidStatus !== 'paid' && paidStatus !== 'partially_refunded') {
      return {
        ok: false as const,
        status: 409,
        code: 'PAYMENT_NOT_CONFIRMED',
        error: 'Remboursement refusé : aucun paiement confirmé pour cette commande.',
      };
    }

    const paidAmountFCFA = Math.round(Number(dData.paidAmountFCFA ?? 0));
    if (!Number.isFinite(paidAmountFCFA) || paidAmountFCFA <= 0) {
      return {
        ok: false as const,
        status: 409,
        code: 'INVALID_CONFIRMED_PAYMENT',
        error: 'Montant encaissé confirmé manquant ou invalide.',
      };
    }

    if (isProduction && /^SIM_LLP_/i.test(String(dData.paymentProviderRef || ''))) {
      return {
        ok: false as const,
        status: 403,
        code: 'SIMULATED_PAYMENT_REFUND_FORBIDDEN',
        error: 'Remboursement refusé en production sur une référence simulée.',
      };
    }

    const hasPaymentId = typeof dData.paymentId === 'string' && dData.paymentId.trim().length > 0;
    const cleanLegacyOverrideReason = String(legacyOverrideReason || '').trim().slice(0, 300);
    const usedLegacyMissingPaymentOverride =
      !hasPaymentId && allowLegacyMissingPaymentRecord === true && cleanLegacyOverrideReason.length >= 10;

    if (hasPaymentId) {
      const paySnap = await tx.get(db.collection('payments').doc(dData.paymentId.trim()));
      if (!paySnap.exists) {
        return { ok: false as const, status: 409, code: 'PAYMENT_RECORD_MISSING', error: 'Preuve introuvable dans /payments.' };
      }
      const payData = paySnap.data() || {};
      if (payData.status !== 'paid' || payData.currency !== 'XOF' || payData.orderDocId !== cleanOrderDocId) {
        return { ok: false as const, status: 409, code: 'PAYMENT_RECORD_INVALID', error: 'Enregistrement /payments invalide.' };
      }
    } else if (isProduction && !usedLegacyMissingPaymentOverride) {
      return {
        ok: false as const,
        status: 409,
        code: 'PAYMENT_RECORD_REQUIRED',
        error: 'Remboursement refusé en production : identifiant paymentId manquant dans /deliveries (surcharge héritée auditée requise).',
      };
    }

    const alreadyRefunded = Math.round(Number(dData.refundedAmountFCFA || 0));
    if (dData.refundStatus === 'refunded' || alreadyRefunded >= paidAmountFCFA) {
      return {
        ok: false as const,
        status: 409,
        code: 'DOUBLE_REFUND_BLOCKED',
        error: 'Cette commande a déjà été intégralement remboursée.',
      };
    }
    const nextRefundedTotal = alreadyRefunded + amountFCFA;
    if (nextRefundedTotal > paidAmountFCFA) {
      return {
        ok: false as const,
        status: 400,
        code: 'REFUND_EXCEEDS_PAID_AMOUNT',
        error: `Le montant demandé (${amountFCFA} FCFA) dépasse le solde remboursable restant (${paidAmountFCFA - alreadyRefunded} FCFA).`,
      };
    }

    const isPostPod = dData.status === 'livree';
    const isFullRefund = nextRefundedTotal >= paidAmountFCFA;
    let vRev = 0;
    let cRev = 0;
    let pRev = 0;

    if (isPostPod) {
      if (!isFullRefund) {
        // Mandatory explicit split for partial post-POD refund (Q3 + Section 8D)
        if (
          vendorReversalFCFA === undefined ||
          courierReversalFCFA === undefined ||
          commissionReversalFCFA === undefined
        ) {
          return {
            ok: false as const,
            status: 400,
            code: 'EXPLICIT_REVERSAL_SPLIT_REQUIRED',
            error: 'Remboursement partiel post-POD : saisissez explicitement vendorReversalFCFA, courierReversalFCFA et commissionReversalFCFA.',
          };
        }
        vRev = Number(vendorReversalFCFA);
        cRev = Number(courierReversalFCFA);
        pRev = Number(commissionReversalFCFA);
        if (
          !Number.isInteger(vRev) || vRev < 0 ||
          !Number.isInteger(cRev) || cRev < 0 ||
          !Number.isInteger(pRev) || pRev < 0 ||
          vRev + cRev + pRev !== amountFCFA
        ) {
          return {
            ok: false as const,
            status: 400,
            code: 'INVALID_REVERSAL_SPLIT_SUM',
            error: `La ventilation (${vRev} + ${cRev} + ${pRev}) doit être exactement égale à ${amountFCFA} FCFA en entiers positifs.`,
          };
        }
      } else {
        // Full refund post-POD: use recorded ledger credits, allow explicit override if exact sum matches
        if (
          vendorReversalFCFA !== undefined &&
          courierReversalFCFA !== undefined &&
          commissionReversalFCFA !== undefined &&
          Number.isInteger(vendorReversalFCFA) &&
          Number.isInteger(courierReversalFCFA) &&
          Number.isInteger(commissionReversalFCFA) &&
          vendorReversalFCFA + courierReversalFCFA + commissionReversalFCFA === amountFCFA
        ) {
          vRev = vendorReversalFCFA;
          cRev = courierReversalFCFA;
          pRev = commissionReversalFCFA;
        } else {
          vRev = dData.vendorCreditApplied === true ? Math.max(0, Math.round(Number(dData.vendorCreditAmountFCFA || 0))) : 0;
          cRev = dData.walletCreditApplied === true ? Math.max(0, Math.round(Number(dData.walletCreditAmountFCFA || 0))) : 0;
          pRev = Math.max(0, amountFCFA - vRev - cRev);
        }
      }
    }

    // Read vendor & courier docs BEFORE any writes (Firestore tx invariant).
    // When merchantId === courierId, read ONCE and merge into a single tx.update so regularizationDebtFCFA
    // is strictly additive and never suffers a lost update (ANOM-02).
    const merchantId = String(dData.merchantId || '').trim();
    const courierId = String(dData.courierId || '').trim();
    const sameUidForBoth = Boolean(isPostPod && vRev > 0 && cRev > 0 && merchantId && merchantId === courierId);
    const vendorRef = isPostPod && vRev > 0 && merchantId ? db.collection('users').doc(merchantId) : null;
    const courierRef = isPostPod && cRev > 0 && courierId ? db.collection('users').doc(courierId) : null;
    const escrowRef = db.collection(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER).doc(`esc_${cleanOrderDocId}`);

    const [vendorSnap, courierSnapRaw, escrowSnap] = await Promise.all([
      vendorRef ? tx.get(vendorRef) : Promise.resolve(null),
      sameUidForBoth ? Promise.resolve(null) : courierRef ? tx.get(courierRef) : Promise.resolve(null),
      tx.get(escrowRef),
    ]);
    const courierSnap = sameUidForBoth ? vendorSnap : courierSnapRaw;

    const regularizationDebtsCreated: Array<Record<string, any>> = [];
    const reversalTxIds: string[] = [];
    const mergedSameUidPatch: Record<string, any> = { updatedAt: nowIso };
    let totalSameUidShortfall = 0;

    // Apply vendor reversal (append-only) or create blocking regularization debt
    if (isPostPod && vRev > 0 && vendorRef && vendorSnap?.exists) {
      const vData = vendorSnap.data() || {};
      const vBalBefore = Math.max(0, Math.round(Number(vData.vendorWalletBalanceFCFA ?? 0)));
      const debitNow = Math.min(vBalBefore, vRev);
      const shortfall = vRev - debitNow;
      const vBalAfter = vBalBefore - debitNow;
      const txId = `vwt_rev_${cleanIdem}`;
      reversalTxIds.push(txId);

      if (debitNow > 0) {
        tx.set(db.collection(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS).doc(txId), {
          id: txId,
          uid: merchantId,
          type: 'refund_reversal',
          direction: 'debit',
          amountFCFA: debitNow,
          balanceBefore: vBalBefore,
          balanceAfter: vBalAfter,
          orderDocId: cleanOrderDocId,
          refundId: cleanIdem,
          externalRefundRef: cleanExtRef,
          status: 'committed',
          note: `Contre-passation remboursement vendeur (${dData.id || cleanOrderDocId}) : ${cleanReason}`,
          createdAt: nowMs,
          createdAtIso: nowIso,
        });
      }

      if (sameUidForBoth) {
        mergedSameUidPatch.vendorWalletBalanceFCFA = vBalAfter;
        totalSameUidShortfall += shortfall;
      }

      const vendorPatch: Record<string, any> = {
        vendorWalletBalanceFCFA: vBalAfter,
        updatedAt: nowIso,
      };

      if (shortfall > 0) {
        const regId = `reg_v_${cleanIdem}`;
        if (!sameUidForBoth) {
          const prevReg = Math.max(0, Math.round(Number(vData.regularizationDebtFCFA ?? 0)));
          vendorPatch.regularizationDebtFCFA = prevReg + shortfall;
          vendorPatch.regularizationBlocked = true;
        }
        const regDoc = {
          id: regId,
          uid: merchantId,
          role: 'vendeur',
          orderDocId: cleanOrderDocId,
          refundId: cleanIdem,
          amountFCFA: shortfall,
          remainingAmountFCFA: shortfall,
          status: 'open',
          reason: `Solde vendeur insuffisant lors du remboursement ${cleanIdem} (fonds déjà retirés).`,
          createdByUid: adminUid,
          createdByEmail: adminEmail,
          createdAt: nowMs,
          createdAtIso: nowIso,
        };
        tx.set(db.collection(FINANCIAL_COLLECTIONS.REGULARIZATION_DEBTS).doc(regId), regDoc);
        regularizationDebtsCreated.push(regDoc);
      }

      if (!sameUidForBoth) {
        tx.update(vendorRef, vendorPatch);
      }
    }

    // Apply courier reversal (append-only) or create blocking regularization debt
    if (isPostPod && cRev > 0 && courierRef && courierSnap?.exists) {
      const cData = courierSnap.data() || {};
      const cBalBefore = Math.max(0, Math.round(Number(cData.courierWalletBalanceFCFA ?? 0)));
      const debitNow = Math.min(cBalBefore, cRev);
      const shortfall = cRev - debitNow;
      const cBalAfter = cBalBefore - debitNow;
      const txId = `crwt_rev_${cleanIdem}`;
      reversalTxIds.push(txId);

      if (debitNow > 0) {
        tx.set(db.collection(FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS).doc(txId), {
          id: txId,
          uid: courierId,
          type: 'refund_reversal',
          direction: 'debit',
          amountFCFA: debitNow,
          balanceBefore: cBalBefore,
          balanceAfter: cBalAfter,
          orderDocId: cleanOrderDocId,
          refundId: cleanIdem,
          externalRefundRef: cleanExtRef,
          status: 'committed',
          note: `Contre-passation remboursement livreur (${dData.id || cleanOrderDocId}) : ${cleanReason}`,
          createdAt: nowMs,
          createdAtIso: nowIso,
        });
      }

      if (sameUidForBoth) {
        mergedSameUidPatch.courierWalletBalanceFCFA = cBalAfter;
        totalSameUidShortfall += shortfall;
      }

      const courierPatch: Record<string, any> = {
        courierWalletBalanceFCFA: cBalAfter,
        updatedAt: nowIso,
      };

      if (shortfall > 0) {
        const regId = `reg_c_${cleanIdem}`;
        if (!sameUidForBoth) {
          const prevReg = Math.max(0, Math.round(Number(cData.regularizationDebtFCFA ?? 0)));
          courierPatch.regularizationDebtFCFA = prevReg + shortfall;
          courierPatch.regularizationBlocked = true;
        }
        const regDoc = {
          id: regId,
          uid: courierId,
          role: 'livreur',
          orderDocId: cleanOrderDocId,
          refundId: cleanIdem,
          amountFCFA: shortfall,
          remainingAmountFCFA: shortfall,
          status: 'open',
          reason: `Solde livreur insuffisant lors du remboursement ${cleanIdem} (fonds déjà retirés).`,
          createdByUid: adminUid,
          createdByEmail: adminEmail,
          createdAt: nowMs,
          createdAtIso: nowIso,
        };
        tx.set(db.collection(FINANCIAL_COLLECTIONS.REGULARIZATION_DEBTS).doc(regId), regDoc);
        regularizationDebtsCreated.push(regDoc);
      }

      if (!sameUidForBoth) {
        tx.update(courierRef, courierPatch);
      }
    }

    if (sameUidForBoth && vendorRef && vendorSnap?.exists) {
      if (totalSameUidShortfall > 0) {
        const prevReg = Math.max(0, Math.round(Number((vendorSnap.data() || {}).regularizationDebtFCFA ?? 0)));
        mergedSameUidPatch.regularizationDebtFCFA = prevReg + totalSameUidShortfall;
        mergedSameUidPatch.regularizationBlocked = true;
      }
      tx.update(vendorRef, mergedSameUidPatch);
    }

    // Platform commission reversal (append-only)
    if (isPostPod && pRev > 0) {
      const pTxId = `pl_rev_${cleanIdem}`;
      reversalTxIds.push(pTxId);
      tx.set(db.collection(FINANCIAL_COLLECTIONS.PLATFORM_LEDGER).doc(pTxId), {
        id: pTxId,
        type: 'commission_reversal',
        direction: 'debit',
        amountFCFA: pRev,
        orderDocId: cleanOrderDocId,
        orderId: String(dData.id || `#${cleanOrderDocId}`),
        refundId: cleanIdem,
        externalRefundRef: cleanExtRef,
        status: 'committed',
        note: `Contre-passation commission suite à remboursement (${dData.id || cleanOrderDocId})`,
        createdAt: nowMs,
        createdAtIso: nowIso,
      });
    }

    // Before POD: cancel pending escrow ledger on full refund
    if (!isPostPod && isFullRefund && escrowSnap.exists) {
      tx.update(escrowRef, {
        status: 'cancelled',
        cancelledAt: nowMs,
        refundId: cleanIdem,
        updatedAt: nowMs,
      });
    } else if (isPostPod && isFullRefund && escrowSnap.exists) {
      tx.update(escrowRef, {
        status: 'reversed',
        reversedAt: nowMs,
        refundId: cleanIdem,
        updatedAt: nowMs,
      });
    }

    // Lock external reference permanently against reuse
    tx.set(extRefDoc, {
      id: extRefKey,
      externalRefundRef: cleanExtRef,
      refundId: cleanIdem,
      orderDocId: cleanOrderDocId,
      amountFCFA,
      recordedByUid: adminUid,
      recordedAt: nowMs,
      recordedAtIso: nowIso,
    });

    const nextRefundStatus = isFullRefund ? 'refunded' : 'partial';
    const nextPaymentStatus = isFullRefund ? 'refunded' : 'partially_refunded';

    tx.update(deliveryRef, {
      refundedAmountFCFA: nextRefundedTotal,
      refundStatus: nextRefundStatus,
      paymentStatus: nextPaymentStatus,
      lastRefundId: cleanIdem,
      lastRefundedAt: nowMs,
      refundLock: false,
      refundLockId: null,
      ...(!isPostPod && isFullRefund ? { escrowStatus: 'cancelled' } : isPostPod && isFullRefund ? { escrowStatus: 'reversed' } : {}),
      updatedAt: nowMs,
    });

    const refundRecord: Record<string, any> = {
      id: cleanIdem,
      orderId: String(dData.id || `#${cleanOrderDocId}`),
      orderDocId: cleanOrderDocId,
      ...(dData.paymentId ? { paymentId: dData.paymentId } : {}),
      targetUid: cleanTargetUid,
      amountFCFA,
      paidAmountFCFA,
      refundedTotalAfterFCFA: nextRefundedTotal,
      isPostPod,
      refundType: isFullRefund ? 'full' : 'partial',
      vendorReversalFCFA: vRev,
      courierReversalFCFA: cRev,
      commissionReversalFCFA: pRev,
      reversalTxIds,
      regularizationDebtIds: regularizationDebtsCreated.map((r) => r.id),
      reason: cleanReason,
      externalRefundRef: cleanExtRef,
      proofUrl: proofUrl.trim(),
      ...(usedLegacyMissingPaymentOverride
        ? {
            legacyMissingPaymentOverride: true,
            legacyOverrideReason: cleanLegacyOverrideReason,
          }
        : {}),
      status: 'completed' as RefundWorkflowStatus,
      idempotencyKey: cleanIdem,
      completedByUid: adminUid,
      completedByEmail: adminEmail,
      completedAt: nowMs,
      completedAtIso: nowIso,
      createdAt: existingRefundSnap.exists ? existingRefundSnap.data()?.createdAt || nowIso : nowIso,
      updatedAt: nowMs,
    };

    tx.set(refundRef, refundRecord, { merge: true });

    return {
      ok: true as const,
      status: 201,
      duplicate: false,
      refund: refundRecord,
      regularizationDebtsCreated,
    };
  });
}
