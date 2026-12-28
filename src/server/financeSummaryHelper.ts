import {
  CourierIndividualRemunerationConfig,
  PlatformConfigBundle,
  VendorCommercialConfig,
} from '../types';
import {
  calculateCommissionBreakdown,
  calculateCourierRemuneration,
  resolveConfirmedCourierCommissionFCFA,
} from '../utils/pricingCalculator';

export interface CourierDetailStatsResult {
  totalMissions: number;
  completedDeliveries: number;
  cancelledOrFailedDeliveries: number;
  totalEarningsFCFA: number;
  totalCommissionPaid: number;
}

function getOrderAssignedCourierId(order: Record<string, any>): string {
  if (typeof order?.courierId === 'string' && order.courierId.trim()) {
    return order.courierId.trim();
  }
  if (typeof order?.courier?.id === 'string' && order.courier.id.trim()) {
    return order.courier.id.trim();
  }
  return '';
}

function isLedgerPlatformCommissionActive(tx: Record<string, any>): boolean {
  return (
    tx?.type === 'platform_commission' &&
    tx?.status !== 'failed' &&
    tx?.status !== 'reversed' &&
    tx?.status !== 'compensated'
  );
}

/**
 * Calcule les statistiques détaillées d'un livreur sans aucun double comptage ni calcul rétroactif :
 * - Les commissions non confirmées (snapshots avec confirmationStatus: 'estimated' ou calculatedOnConfirmation !== true)
 *   ne sont jamais comptabilisées dans totalCommissionPaid ni déduites de totalEarningsFCFA.
 * - Une course présente à la fois dans le grand livre (wallet_transactions) et dans les snapshots n'est comptée qu'une seule fois.
 */
export function computeCourierDetailStats(
  orders: Array<Record<string, any>>,
  ledger: Array<Record<string, any>>
): CourierDetailStatsResult {
  const ledgerCommissionsByOrderDocId = new Map<string, number>();
  let unlinkedLedgerCommissions = 0;

  for (const tx of ledger) {
    if (!isLedgerPlatformCommissionActive(tx)) continue;
    const amt = Math.max(0, Math.round(Number(tx.amountFCFA || 0)));
    const orderDocKey =
      typeof tx.orderDocId === 'string' && tx.orderDocId.trim()
        ? tx.orderDocId.trim()
        : '';
    if (orderDocKey) {
      ledgerCommissionsByOrderDocId.set(
        orderDocKey,
        (ledgerCommissionsByOrderDocId.get(orderDocKey) || 0) + amt
      );
    } else {
      unlinkedLedgerCommissions += amt;
    }
  }

  const seenOrderDocKeys = new Set<string>();
  let completedDeliveries = 0;
  let cancelledOrFailedDeliveries = 0;
  let totalCommissionPaid = unlinkedLedgerCommissions;
  let totalEarningsFCFA = 0;

  for (const o of orders) {
    const docKey =
      typeof o._docId === 'string' && o._docId.trim()
        ? o._docId.trim()
        : typeof o.id === 'string'
        ? o.id.replace(/^#/, '').trim()
        : '';
    if (docKey) {
      seenOrderDocKeys.add(docKey);
    }

    if (o.status === 'echec') {
      cancelledOrFailedDeliveries += 1;
      continue;
    }
    if (o.status !== 'livree') {
      continue;
    }

    completedDeliveries += 1;
    const fee = Math.max(0, Math.round(Number(o.deliveryFee || 0)));

    let confirmedComm = 0;
    if (docKey && ledgerCommissionsByOrderDocId.has(docKey)) {
      confirmedComm = ledgerCommissionsByOrderDocId.get(docKey)!;
    } else {
      confirmedComm = resolveConfirmedCourierCommissionFCFA(o);
    }
    totalCommissionPaid += confirmedComm;

    const hasConfirmedWalletCredit =
      o.walletCreditApplied === true &&
      typeof o.walletCreditAmountFCFA === 'number' &&
      Number.isFinite(o.walletCreditAmountFCFA);

    const isRemunerationConfirmed = Boolean(
      o.remunerationSnapshot &&
        typeof o.remunerationSnapshot.netCourierEarningFCFA === 'number' &&
        Number.isFinite(o.remunerationSnapshot.netCourierEarningFCFA) &&
        (o.remunerationSnapshot.calculatedOnConfirmation === true ||
          Boolean(o.remunerationSnapshot.confirmedAt) ||
          o.commissionSnapshot?.calculatedOnConfirmation === true)
    );

    if (hasConfirmedWalletCredit) {
      totalEarningsFCFA += Math.max(0, Math.round(Number(o.walletCreditAmountFCFA)));
    } else if (isRemunerationConfirmed) {
      totalEarningsFCFA += Math.max(
        0,
        Math.round(Number(o.remunerationSnapshot.netCourierEarningFCFA))
      );
    } else {
      totalEarningsFCFA += Math.max(0, fee - confirmedComm);
    }
  }

  for (const [orderDocKey, amt] of ledgerCommissionsByOrderDocId.entries()) {
    if (!seenOrderDocKeys.has(orderDocKey)) {
      totalCommissionPaid += amt;
    }
  }

  return {
    totalMissions: orders.length,
    completedDeliveries,
    cancelledOrFailedDeliveries,
    totalEarningsFCFA,
    totalCommissionPaid,
  };
}

export interface FinanceSummaryCalculationInput {
  deliveries: Array<{ docId: string; data: Record<string, any> }>;
  transactions: Array<Record<string, any>>;
  refunds: Array<Record<string, any>>;
  bundle: PlatformConfigBundle;
  usersById?: Map<string, Record<string, any>>;
  cashEvents?: Array<Record<string, any>>;
  escrowEntries?: Array<Record<string, any>>;
  settlementEntries?: Array<Record<string, any>>;
  commissionDebts?: Array<Record<string, any>>;
  regularizationDebts?: Array<Record<string, any>>;
  platformLedger?: Array<Record<string, any>>;
}

export interface FinanceSummaryKpis {
  totalTurnoverCOD: number;
  totalDeliveryFees: number;
  totalAllOrdersCOD: number;
  totalAllDeliveryFees: number;
  totalPlatformCommissions: number;
  estimatedPlatformCommissions: number;
  totalVendorCommissions: number;
  estimatedVendorCommissions: number;
  totalServiceFees: number;
  estimatedServiceFees: number;
  totalVendorRevenue: number;
  totalCourierEarnings: number;
  totalRefundsFCFA: number;
  payoutsSucceeded: number;
  payoutsPending: number;
  payoutsFailed: number;
  deliveredCount: number;
  totalOrdersCount: number;
  refundsCount: number;
  transactionsCount: number;
  // Segregated 8-compartment accounting KPIs (ANOM-09)
  onlinePaymentsCollectedFCFA: number;
  cashCollectedOption1FCFA: number;
  pendingEscrowFCFA: number;
  settledFundsFCFA: number;
  unsettledFundsFCFA: number;
  openCommissionDebtsFCFA: number;
  openRegularizationDebtsFCFA: number;
  legacyFrozenTotalFCFA: number;
  vendorWalletsTotalFCFA: number;
  courierWalletsTotalFCFA: number;
  commissionWalletsTotalFCFA: number;
  pendingRefundsCount: number;
}

const ACTIVE_NON_TERMINAL_STATUSES = new Set([
  'en_attente',
  'assignee',
  'acceptee',
  'colis_recupere',
  'en_cours',
]);

export function computeFinanceSummaryMetrics(
  input: FinanceSummaryCalculationInput
): FinanceSummaryKpis {
  const {
    deliveries,
    transactions,
    refunds,
    bundle,
    usersById,
    cashEvents = [],
    escrowEntries = [],
    settlementEntries = [],
    commissionDebts = [],
    regularizationDebts = [],
    platformLedger = [],
  } = input;

  let payoutsSucceeded = 0;
  let payoutsPending = 0;
  let payoutsFailed = 0;
  const ledgerCommissionsByOrderDocId = new Map<string, number>();
  let unlinkedLedgerCommissions = 0;
  const seenPayoutIds = new Set<string>();

  const reversedPayoutKeys = new Set<string>();
  for (const tx of transactions) {
    if (
      tx.type === 'payout_reversal_credit' &&
      tx.status !== 'failed' &&
      tx.status !== 'cancelled' &&
      tx.status !== 'reversed'
    ) {
      const relKey = String(tx.relatedPayoutDocId || tx.idempotencyDocId || '').trim();
      if (relKey) reversedPayoutKeys.add(relKey);
    }
  }

  for (const tx of transactions) {
    const amt = Math.max(0, Number(tx.amountFCFA || 0));
    if (tx.type === 'payout' || tx.type === 'withdrawal' || tx.type === 'payout_debit') {
      const pKey = String(tx.idempotencyDocId || tx.id || '');
      if (pKey && seenPayoutIds.has(pKey)) {
        // Prevent double counting if an entry appears in both legacy and isolated ledgers
      } else {
        if (pKey) seenPayoutIds.add(pKey);
        if (tx.status === 'succeeded' || tx.status === 'completed' || tx.status === 'committed') {
          payoutsSucceeded += amt;
        } else if (
          tx.status === 'failed' ||
          tx.status === 'compensated' ||
          tx.status === 'reversed' ||
          (pKey && reversedPayoutKeys.has(pKey))
        ) {
          payoutsFailed += amt;
        } else {
          payoutsPending += amt;
        }
      }
    }
    if (isLedgerPlatformCommissionActive(tx)) {
      const orderDocKey =
        typeof tx.orderDocId === 'string' && tx.orderDocId.trim()
          ? tx.orderDocId.trim()
          : '';
      if (orderDocKey) {
        ledgerCommissionsByOrderDocId.set(
          orderDocKey,
          (ledgerCommissionsByOrderDocId.get(orderDocKey) || 0) + amt
        );
      } else {
        unlinkedLedgerCommissions += amt;
      }
    }
  }

  // Deduplicate platform_ledger entries and accumulate net commission reversals (NEW-06).
  // `totalPlatformCommissions` is reported as a signed net amount (gross credited commissions
  // minus valid `commission_reversal` debits), never clamped artificially to a positive value.
  const seenPlatformLedgerIds = new Set<string>();
  const seenCommissionReversalKeys = new Set<string>();
  let totalCommissionReversalsFCFA = 0;

  for (const ptx of platformLedger) {
    const amt = Math.max(0, Number(ptx.amountFCFA || 0));
    const st = String(ptx.status || 'committed').toLowerCase();
    if (st === 'failed' || st === 'cancelled' || st === 'reversed') continue;
    const ptxId = typeof ptx.id === 'string' && ptx.id.trim() ? ptx.id.trim() : '';
    if (ptxId) {
      if (seenPlatformLedgerIds.has(ptxId)) continue;
      seenPlatformLedgerIds.add(ptxId);
    }

    if (ptx.type === 'platform_commission' && ptx.direction === 'credit') {
      const orderDocKey = typeof ptx.orderDocId === 'string' && ptx.orderDocId.trim() ? ptx.orderDocId.trim() : '';
      if (orderDocKey) {
        if (!ledgerCommissionsByOrderDocId.has(orderDocKey)) {
          ledgerCommissionsByOrderDocId.set(orderDocKey, amt);
        }
      } else {
        unlinkedLedgerCommissions += amt;
      }
    } else if (ptx.type === 'commission_reversal' && ptx.direction === 'debit') {
      const reversalDedupKey =
        ptxId ||
        (typeof ptx.refundId === 'string' && ptx.refundId.trim()
          ? `rev_refund_${ptx.refundId.trim()}_${String(ptx.orderDocId || '').trim()}`
          : '');
      if (reversalDedupKey) {
        if (seenCommissionReversalKeys.has(reversalDedupKey)) continue;
        seenCommissionReversalKeys.add(reversalDedupKey);
      }
      totalCommissionReversalsFCFA += Math.round(amt);
    }
  }

  let totalTurnoverCOD = 0;
  let totalDeliveryFees = 0;
  let totalAllOrdersCOD = 0;
  let totalAllDeliveryFees = 0;
  let totalPlatformCommissions = unlinkedLedgerCommissions;
  let estimatedPlatformCommissions = 0;
  let totalVendorCommissions = 0;
  let estimatedVendorCommissions = 0;
  let totalServiceFees = 0;
  let estimatedServiceFees = 0;
  let totalCourierEarnings = 0;
  let deliveredCount = 0;
  const deliveryStatusByDocId = new Map<string, string>();

  for (const { docId, data: o } of deliveries) {
    const fee = Math.max(0, Number(o.deliveryFee || 0));
    const cod = Math.max(0, Number(o.itemValueCOD || 0));
    const st = String(o.status || '');
    deliveryStatusByDocId.set(docId, st);
    totalAllDeliveryFees += fee;
    totalAllOrdersCOD += cod;

    if (st === 'livree') {
      deliveredCount += 1;
      totalTurnoverCOD += cod;
      totalDeliveryFees += fee;

      let confirmedComm = 0;
      if (ledgerCommissionsByOrderDocId.has(docId)) {
        confirmedComm = ledgerCommissionsByOrderDocId.get(docId)!;
      } else if (o.commissionSnapshot?.calculatedOnConfirmation === true) {
        confirmedComm =
          o.commissionSnapshot.commissionEnabled === false
            ? 0
            : Math.max(0, Number(o.commissionSnapshot.platformCommissionFCFA || 0));
      } else if (o.commissionApplied === true && typeof o.commissionAmountFCFA === 'number') {
        confirmedComm = Math.max(0, Number(o.commissionAmountFCFA || 0));
      }

      const vComm = 0; // Verrouillé à 0 % (Lot P0-B)
      const sFee = 0; // Verrouillé à 0 % (Lot P0-B)
      const hasConfirmedRemuneration = Boolean(
        o.remunerationSnapshot &&
          typeof o.remunerationSnapshot.netCourierEarningFCFA === 'number' &&
          Number.isFinite(o.remunerationSnapshot.netCourierEarningFCFA) &&
          (o.remunerationSnapshot.calculatedOnConfirmation === true ||
            Boolean(o.remunerationSnapshot.confirmedAt) ||
            o.commissionSnapshot?.calculatedOnConfirmation === true)
      );
      const cNet = hasConfirmedRemuneration
        ? Math.max(0, Number(o.remunerationSnapshot.netCourierEarningFCFA))
        : o.walletCreditApplied === true && typeof o.walletCreditAmountFCFA === 'number'
        ? Math.max(0, Number(o.walletCreditAmountFCFA))
        : Math.max(0, fee - confirmedComm);

      totalPlatformCommissions += confirmedComm;
      totalVendorCommissions += vComm;
      totalServiceFees += sFee;
      totalCourierEarnings += cNet;
    } else if (ACTIVE_NON_TERMINAL_STATUSES.has(st)) {
      const merchantId = typeof o.merchantId === 'string' ? o.merchantId.trim() : '';
      const courierId = getOrderAssignedCourierId(o);
      const vendorData = merchantId && usersById ? usersById.get(merchantId) : undefined;
      const courierData = courierId && usersById ? usersById.get(courierId) : undefined;
      const vendorConfig =
        vendorData?.commercialConfig && typeof vendorData.commercialConfig === 'object'
          ? (vendorData.commercialConfig as VendorCommercialConfig)
          : null;
      const courierConfig =
        courierData?.remunerationConfig && typeof courierData.remunerationConfig === 'object'
          ? (courierData.remunerationConfig as CourierIndividualRemunerationConfig)
          : null;

      let fallbackBreakdown: ReturnType<typeof calculateCommissionBreakdown> | null = null;
      const getFallbackBreakdown = () => {
        if (fallbackBreakdown) return fallbackBreakdown;
        const distanceKm = Math.max(
          0.5,
          Number(o.distanceKm ?? o.pricingSnapshot?.distanceKm ?? 1) || 1
        );
        const rem = calculateCourierRemuneration({
          deliveryFeeFCFA: fee,
          distanceKm,
          courierId: courierId || undefined,
          individualConfig: courierConfig,
          generalConfig: bundle.courierRemuneration,
          commissionsConfig: bundle.commissions,
          pricingConfig: bundle.pricing,
        });
        fallbackBreakdown = calculateCommissionBreakdown({
          deliveryFeeFCFA: fee,
          vendorConfig,
          courierConfig,
          commissionsConfig: bundle.commissions,
          pricingConfig: bundle.pricing,
          vendorDiscountFCFA: Number(o.pricingSnapshot?.promoDiscountFCFA || 0),
          courierCommissionFCFAOverride: rem.platformCommissionFCFA,
          platformCommissionRateOverridePercent: rem.platformCommissionRatePercent,
        });
        return fallbackBreakdown;
      };

      if (bundle.commissions.commissionEnabled === true) {
        if (
          o.commissionSnapshot?.confirmationStatus === 'estimated' &&
          o.commissionSnapshot?.commissionEnabled === true
        ) {
          estimatedPlatformCommissions += Math.max(
            0,
            Number(o.commissionSnapshot.platformCommissionFCFA || 0)
          );
        } else if (fee > 0 || courierConfig?.useGeneralTariff === false) {
          estimatedPlatformCommissions += getFallbackBreakdown().platformCommissionFCFA;
        }
      }

      // Commission vendeur et frais de service verrouillés à 0 % (Lot P0-B)
    }
  }

  for (const [orderDocKey, amt] of ledgerCommissionsByOrderDocId.entries()) {
    if (!deliveryStatusByDocId.has(orderDocKey)) {
      totalPlatformCommissions += amt;
    }
  }
  // Net signed platform commission after valid post-POD commission_reversal debits (NEW-06)
  totalPlatformCommissions = Math.round(totalPlatformCommissions - totalCommissionReversalsFCFA);

  let totalRefundsFCFA = 0;
  let pendingRefundsCount = 0;
  for (const ref of refunds) {
    if (
      ref.status === 'valide' ||
      ref.status === 'completed' ||
      ref.status === 'refunded' ||
      ref.status === 'partially_refunded'
    ) {
      totalRefundsFCFA += Number(ref.amountFCFA || 0);
    } else if (
      ref.status === 'requested' ||
      ref.status === 'reversing_internal' ||
      ref.status === 'manual_payout_pending'
    ) {
      pendingRefundsCount += 1;
    }
  }

  let onlinePaymentsCollectedFCFA = 0;
  for (const { data: o } of deliveries) {
    const ps = String(o.paymentStatus || '').toLowerCase();
    if (ps === 'paid' || ps === 'partially_refunded' || ps === 'refunded') {
      onlinePaymentsCollectedFCFA += Math.max(0, Math.round(Number(o.paidAmountFCFA || 0)));
    }
  }

  // Option 1 physical cash collected (NEW-02): prioritize `totalCollectedFCFA` written by p0Security.ts,
  // fallback to historical field names only when absent, deduplicate events, and exclude online credits.
  let cashCollectedOption1FCFA = 0;
  const seenCashEventKeys = new Set<string>();
  for (const ce of cashEvents) {
    if (ce.isWithdrawableWalletCredit === true) continue;
    const pm = String(ce.paymentMode || '').toLowerCase();
    if (pm === 'delivery_fee_online' || pm === 'full_online') continue;
    const ceKey =
      (typeof ce.id === 'string' && ce.id.trim()) ||
      (typeof ce.orderDocId === 'string' && ce.orderDocId.trim() ? `ord_${ce.orderDocId.trim()}` : '');
    if (ceKey) {
      if (seenCashEventKeys.has(ceKey)) continue;
      seenCashEventKeys.add(ceKey);
    }
    const rawCash =
      ce.totalCollectedFCFA ??
      ce.totalCashCollectedFCFA ??
      ce.amountFCFA ??
      0;
    cashCollectedOption1FCFA += Math.max(0, Math.round(Number(rawCash || 0)));
  }

  let pendingEscrowFCFA = 0;
  for (const esc of escrowEntries) {
    if (String(esc.status || '') === 'pending_pod') {
      pendingEscrowFCFA += Math.max(0, Math.round(Number(esc.paidAmountFCFA || 0)));
    }
  }

  let settledFundsFCFA = 0;
  let unsettledFundsFCFA = 0;
  for (const s of settlementEntries) {
    if (s.recordType === 'settlement_batch') continue;
    const gross = Math.max(0, Math.round(Number(s.grossAmountFCFA || 0)));
    if (s.settlementStatus === 'settled' && s.withdrawableEligible === true) {
      settledFundsFCFA += gross;
    } else {
      unsettledFundsFCFA += gross;
    }
  }

  // Open commission debts (NEW-03): commissionWalletService writes 'open' or 'partially_paid'.
  // Always sum remainingAmountFCFA (never original amountFCFA when partially paid).
  const OPEN_COMMISSION_DEBT_STATUSES = new Set(['open', 'unpaid', 'partial', 'partially_paid']);
  let openCommissionDebtsFCFA = 0;
  for (const d of commissionDebts) {
    const st = String(d.status || 'open').toLowerCase();
    if (OPEN_COMMISSION_DEBT_STATUSES.has(st)) {
      const remaining = Number(d.remainingAmountFCFA ?? d.amountFCFA ?? 0);
      if (Number.isFinite(remaining) && remaining > 0) {
        openCommissionDebtsFCFA += Math.round(remaining);
      }
    }
  }

  // Open regularization debts (NEW-03): align status handling explicitly for remaining balances.
  const OPEN_REGULARIZATION_DEBT_STATUSES = new Set(['open', 'unpaid', 'partial', 'partially_paid']);
  let openRegularizationDebtsFCFA = 0;
  for (const d of regularizationDebts) {
    const st = String(d.status || 'open').toLowerCase();
    if (OPEN_REGULARIZATION_DEBT_STATUSES.has(st)) {
      const remaining = Number(d.remainingAmountFCFA ?? d.amountFCFA ?? 0);
      if (Number.isFinite(remaining) && remaining > 0) {
        openRegularizationDebtsFCFA += Math.round(remaining);
      }
    }
  }

  let legacyFrozenTotalFCFA = 0;
  let vendorWalletsTotalFCFA = 0;
  let courierWalletsTotalFCFA = 0;
  let commissionWalletsTotalFCFA = 0;
  if (usersById) {
    for (const u of usersById.values()) {
      vendorWalletsTotalFCFA += Math.max(0, Math.round(Number(u.vendorWalletBalanceFCFA || 0)));
      courierWalletsTotalFCFA += Math.max(0, Math.round(Number(u.courierWalletBalanceFCFA || 0)));
      commissionWalletsTotalFCFA += Math.max(0, Math.round(Number(u.commissionWalletBalanceFCFA || 0)));
      if (u.legacyWalletFrozen === true || typeof u.legacyWalletBalanceFCFA === 'number') {
        legacyFrozenTotalFCFA += Math.max(0, Math.round(Number(u.legacyWalletBalanceFCFA ?? u.walletBalanceFCFA ?? 0)));
      } else {
        legacyFrozenTotalFCFA += Math.max(0, Math.round(Number(u.walletBalanceFCFA || 0)));
      }
    }
  }

  return {
    totalTurnoverCOD,
    totalDeliveryFees,
    totalAllOrdersCOD,
    totalAllDeliveryFees,
    totalPlatformCommissions,
    estimatedPlatformCommissions,
    totalVendorCommissions,
    estimatedVendorCommissions,
    totalServiceFees,
    estimatedServiceFees,
    totalVendorRevenue: Math.max(0, totalTurnoverCOD - totalVendorCommissions - totalServiceFees),
    totalCourierEarnings,
    totalRefundsFCFA,
    payoutsSucceeded,
    payoutsPending,
    payoutsFailed,
    deliveredCount,
    totalOrdersCount: deliveries.length,
    refundsCount: refunds.length,
    transactionsCount: transactions.length,
    onlinePaymentsCollectedFCFA,
    cashCollectedOption1FCFA,
    pendingEscrowFCFA,
    settledFundsFCFA,
    unsettledFundsFCFA,
    openCommissionDebtsFCFA,
    openRegularizationDebtsFCFA,
    legacyFrozenTotalFCFA,
    vendorWalletsTotalFCFA,
    courierWalletsTotalFCFA,
    commissionWalletsTotalFCFA,
    pendingRefundsCount,
  };
}
