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
  const { deliveries, transactions, refunds, bundle, usersById } = input;

  let payoutsSucceeded = 0;
  let payoutsPending = 0;
  let payoutsFailed = 0;
  const ledgerCommissionsByOrderDocId = new Map<string, number>();
  let unlinkedLedgerCommissions = 0;

  for (const tx of transactions) {
    const amt = Math.max(0, Number(tx.amountFCFA || 0));
    if (tx.type === 'payout' || tx.type === 'withdrawal' || tx.type === 'payout_debit') {
      if (tx.status === 'succeeded' || tx.status === 'completed' || tx.status === 'committed') {
        payoutsSucceeded += amt;
      } else if (tx.status === 'failed' || tx.status === 'compensated' || tx.status === 'reversed') {
        payoutsFailed += amt;
      } else {
        payoutsPending += amt;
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

      const vComm =
        o.commissionSnapshot?.calculatedOnConfirmation === true &&
        o.commissionSnapshot.vendorCommissionEnabled !== false
          ? Math.max(0, Math.round(Number(o.commissionSnapshot.vendorCommissionFCFA || 0)))
          : 0;
      const sFee =
        o.commissionSnapshot?.calculatedOnConfirmation === true &&
        o.commissionSnapshot.serviceFeeEnabled !== false
          ? Math.max(0, Math.round(Number(o.commissionSnapshot.serviceFeeFCFA || 0)))
          : 0;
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

      if (bundle.commissions.vendorCommissionEnabled === true) {
        if (
          o.commissionSnapshot?.confirmationStatus === 'estimated' &&
          o.commissionSnapshot?.vendorCommissionEnabled === true
        ) {
          estimatedVendorCommissions += Math.max(
            0,
            Number(o.commissionSnapshot.vendorCommissionFCFA || 0)
          );
        } else if (fee > 0 || (vendorConfig?.fixedOrderFeeFCFA || 0) > 0) {
          estimatedVendorCommissions += getFallbackBreakdown().vendorCommissionFCFA;
        }
      }

      if (bundle.commissions.serviceFeeEnabled === true) {
        if (
          o.commissionSnapshot?.confirmationStatus === 'estimated' &&
          o.commissionSnapshot?.serviceFeeEnabled === true
        ) {
          estimatedServiceFees += Math.max(
            0,
            Number(o.commissionSnapshot.serviceFeeFCFA || 0)
          );
        } else if (fee > 0) {
          estimatedServiceFees += getFallbackBreakdown().serviceFeeFCFA;
        }
      }
    }
  }

  for (const [orderDocKey, amt] of ledgerCommissionsByOrderDocId.entries()) {
    if (!deliveryStatusByDocId.has(orderDocKey)) {
      totalPlatformCommissions += amt;
    }
  }

  let totalRefundsFCFA = 0;
  for (const ref of refunds) {
    if (ref.status === 'valide') totalRefundsFCFA += Number(ref.amountFCFA || 0);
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
  };
}
