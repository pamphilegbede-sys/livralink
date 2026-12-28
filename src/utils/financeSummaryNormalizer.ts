export interface NormalizedFinanceKpis {
  totalTurnoverCOD: number;
  totalDeliveryFees: number;
  totalPlatformCommissions: number;
  estimatedPlatformCommissions?: number;
  totalVendorCommissions: number;
  estimatedVendorCommissions?: number;
  totalServiceFees: number;
  estimatedServiceFees?: number;
  totalCourierEarnings: number;
  totalRefundsFCFA: number;
  deliveredCount: number;
  payoutsSucceeded: number;
  payoutsPending: number;
  payoutsFailed: number;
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

export interface NormalizedFinanceTransaction {
  id: string;
  uid: string;
  type: string;
  direction: 'credit' | 'debit';
  amountFCFA: number;
  note: string;
  createdAtIso: string;
  status?: string;
  ledgerSource?: string;
  isLegacyFrozen?: boolean;
}

export interface NormalizedFinanceSummary {
  kpis: NormalizedFinanceKpis;
  transactions: NormalizedFinanceTransaction[];
}

export function safeFiniteNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function formatFCFA(value: unknown): string {
  return Math.round(safeFiniteNumber(value)).toLocaleString('fr-FR');
}

export function normalizeFinanceSummary(raw: any): NormalizedFinanceSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const rawKpis = raw.kpis && typeof raw.kpis === 'object' ? raw.kpis : {};
  const rawList = Array.isArray(raw.transactions)
    ? raw.transactions
    : Array.isArray(raw.recentTransactions)
    ? raw.recentTransactions
    : [];

  const transactions: NormalizedFinanceTransaction[] = rawList
    .filter((t: any) => t && typeof t === 'object')
    .map((tx: any) => {
      const type = String(tx.type || 'transaction');
      const direction: 'credit' | 'debit' =
        tx.direction === 'credit' || tx.direction === 'debit'
          ? tx.direction
          : type === 'payout_debit' ||
              type === 'payout' ||
              type === 'withdrawal' ||
              type === 'admin_debit' ||
              type === 'admin_adjustment_debit' ||
              type === 'refund_reversal'
          ? 'debit'
          : 'credit';
      const createdAtIso =
        typeof tx.createdAtIso === 'string' && tx.createdAtIso
          ? tx.createdAtIso
          : typeof tx.createdAt === 'number' && Number.isFinite(tx.createdAt)
          ? new Date(tx.createdAt).toISOString()
          : '';
      const defaultNote =
        type === 'payout_debit'
          ? `Retrait Mobile Money (${String(tx.operator || 'Mobile Money').toUpperCase()})`
          : type;

      return {
        id: String(tx.id || ''),
        uid: String(tx.uid || tx.userId || '—'),
        type,
        direction,
        amountFCFA: safeFiniteNumber(tx.amountFCFA),
        note: String(tx.note || defaultNote),
        createdAtIso,
        status: typeof tx.status === 'string' ? tx.status : undefined,
        ledgerSource: typeof tx.ledgerSource === 'string' ? tx.ledgerSource : undefined,
        isLegacyFrozen: Boolean(tx.isLegacyFrozen),
      };
    });

  return {
    kpis: {
      totalTurnoverCOD: safeFiniteNumber(rawKpis.totalTurnoverCOD ?? rawKpis.turnoverCODFCFA),
      totalDeliveryFees: safeFiniteNumber(rawKpis.totalDeliveryFees ?? rawKpis.deliveryFeesFCFA),
      totalPlatformCommissions: safeFiniteNumber(rawKpis.totalPlatformCommissions ?? rawKpis.platformCommissionsFCFA),
      estimatedPlatformCommissions: safeFiniteNumber(rawKpis.estimatedPlatformCommissions),
      totalVendorCommissions: safeFiniteNumber(rawKpis.totalVendorCommissions ?? rawKpis.vendorCommissionsFCFA),
      estimatedVendorCommissions: safeFiniteNumber(rawKpis.estimatedVendorCommissions),
      totalServiceFees: safeFiniteNumber(rawKpis.totalServiceFees ?? rawKpis.serviceFeesFCFA),
      estimatedServiceFees: safeFiniteNumber(rawKpis.estimatedServiceFees),
      totalCourierEarnings: safeFiniteNumber(rawKpis.totalCourierEarnings ?? rawKpis.courierEarningsFCFA),
      totalRefundsFCFA: safeFiniteNumber(rawKpis.totalRefundsFCFA),
      deliveredCount: safeFiniteNumber(rawKpis.deliveredCount),
      payoutsSucceeded: safeFiniteNumber(rawKpis.payoutsSucceeded),
      payoutsPending: safeFiniteNumber(rawKpis.payoutsPending),
      payoutsFailed: safeFiniteNumber(rawKpis.payoutsFailed),
      onlinePaymentsCollectedFCFA: safeFiniteNumber(rawKpis.onlinePaymentsCollectedFCFA),
      cashCollectedOption1FCFA: safeFiniteNumber(rawKpis.cashCollectedOption1FCFA),
      pendingEscrowFCFA: safeFiniteNumber(rawKpis.pendingEscrowFCFA),
      settledFundsFCFA: safeFiniteNumber(rawKpis.settledFundsFCFA),
      unsettledFundsFCFA: safeFiniteNumber(rawKpis.unsettledFundsFCFA),
      openCommissionDebtsFCFA: safeFiniteNumber(rawKpis.openCommissionDebtsFCFA),
      openRegularizationDebtsFCFA: safeFiniteNumber(rawKpis.openRegularizationDebtsFCFA),
      legacyFrozenTotalFCFA: safeFiniteNumber(rawKpis.legacyFrozenTotalFCFA),
      vendorWalletsTotalFCFA: safeFiniteNumber(rawKpis.vendorWalletsTotalFCFA),
      courierWalletsTotalFCFA: safeFiniteNumber(rawKpis.courierWalletsTotalFCFA),
      commissionWalletsTotalFCFA: safeFiniteNumber(rawKpis.commissionWalletsTotalFCFA),
      pendingRefundsCount: safeFiniteNumber(rawKpis.pendingRefundsCount),
    },
    transactions,
  };
}
