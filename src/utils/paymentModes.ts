import type { CustomerPaymentMode } from '../types';

export type NormalizedCustomerPaymentMode =
  | 'cash_on_delivery'
  | 'delivery_fee_online'
  | 'full_online';

export interface OrderPaymentBreakdown {
  normalizedMode: NormalizedCustomerPaymentMode;
  itemValueCOD: number;
  deliveryFeeFCFA: number;
  totalCustomerPayableFCFA: number;
  onlinePayableFCFA: number;
  cashToCollectByCourierFCFA: number;
  productPaidExternally: boolean;
  requiresOnlinePayment: boolean;
  vendorPayoutEligible: boolean;
}

/**
 * Normalise le mode de paiement client LivraLink :
 * - Option 1 : `cash_on_delivery` (main à main complet : produit + livraison au livreur)
 * - Option 2 : `delivery_fee_online` (produit réglé hors LivraLink, livraison payée via SasPay)
 * - Option 3 : `full_online` (alias rétrocompatible `online` : produit + livraison payés via SasPay)
 */
export function normalizeCustomerPaymentMode(
  rawMode?: CustomerPaymentMode | string | null
): NormalizedCustomerPaymentMode {
  const mode = String(rawMode || '').trim().toLowerCase();
  if (mode === 'delivery_fee_online') return 'delivery_fee_online';
  if (mode === 'full_online' || mode === 'online') return 'full_online';
  return 'cash_on_delivery';
}

export function isOnlineCustomerPaymentMode(
  rawMode?: CustomerPaymentMode | string | null
): boolean {
  const mode = normalizeCustomerPaymentMode(rawMode);
  return mode === 'delivery_fee_online' || mode === 'full_online';
}

/**
 * Calcule la répartition exacte des montants pour les 3 options de paiement LivraLink.
 * Utilisé côté serveur (source de vérité) et côté interface (affichage transparent).
 */
export function resolveOrderPaymentBreakdown(params: {
  customerPaymentMode?: CustomerPaymentMode | string | null;
  itemValueCOD?: number | null;
  deliveryFee?: number | null;
  totalCustomerPayable?: number | null;
}): OrderPaymentBreakdown {
  const normalizedMode = normalizeCustomerPaymentMode(params.customerPaymentMode);
  const itemValueCOD = Math.max(0, Math.round(Number(params.itemValueCOD || 0) || 0));
  const deliveryFeeFCFA = Math.max(0, Math.round(Number(params.deliveryFee || 0) || 0));
  const computedTotal = itemValueCOD + deliveryFeeFCFA;
  const totalCustomerPayableFCFA =
    typeof params.totalCustomerPayable === 'number' &&
    Number.isFinite(params.totalCustomerPayable) &&
    params.totalCustomerPayable > 0 &&
    normalizedMode !== 'delivery_fee_online'
      ? Math.round(params.totalCustomerPayable)
      : computedTotal;

  if (normalizedMode === 'delivery_fee_online') {
    return {
      normalizedMode,
      itemValueCOD,
      deliveryFeeFCFA,
      totalCustomerPayableFCFA: deliveryFeeFCFA,
      onlinePayableFCFA: deliveryFeeFCFA,
      cashToCollectByCourierFCFA: 0,
      productPaidExternally: true,
      requiresOnlinePayment: true,
      vendorPayoutEligible: false,
    };
  }

  if (normalizedMode === 'full_online') {
    return {
      normalizedMode,
      itemValueCOD,
      deliveryFeeFCFA,
      totalCustomerPayableFCFA,
      onlinePayableFCFA: totalCustomerPayableFCFA,
      cashToCollectByCourierFCFA: 0,
      productPaidExternally: false,
      requiresOnlinePayment: true,
      vendorPayoutEligible: itemValueCOD > 0,
    };
  }

  // Option 1 : cash_on_delivery
  return {
    normalizedMode: 'cash_on_delivery',
    itemValueCOD,
    deliveryFeeFCFA,
    totalCustomerPayableFCFA,
    onlinePayableFCFA: 0,
    cashToCollectByCourierFCFA: totalCustomerPayableFCFA,
    productPaidExternally: false,
    requiresOnlinePayment: false,
    vendorPayoutEligible: false,
  };
}

export function getCustomerPaymentModeLabel(
  rawMode?: CustomerPaymentMode | string | null
): {
  shortLabel: string;
  optionLabel: string;
  description: string;
} {
  const mode = normalizeCustomerPaymentMode(rawMode);
  if (mode === 'delivery_fee_online') {
    return {
      optionLabel: 'Option 2 — Livraison seule via LivraLink (SasPay)',
      shortLabel: 'Livraison en ligne',
      description: 'Produit réglé hors LivraLink • Livraison payée via SasPay (commission déduite automatiquement).',
    };
  }
  if (mode === 'full_online') {
    return {
      optionLabel: 'Option 3 — Paiement intégral via LivraLink (SasPay)',
      shortLabel: 'Tout payé en ligne',
      description: 'Produit + livraison payés via SasPay • Fonds vendeur crédités après confirmation POD.',
    };
  }
  return {
    optionLabel: 'Option 1 — Main à main complet (COD)',
    shortLabel: 'Main à main (COD)',
    description: 'Le client paie produit + livraison au livreur • Commission due par le livreur.',
  };
}

export const SASPAY_PAYMENT_CHANNEL_LABELS: Record<string, string> = {
  mtn_bj: 'MTN MoMo',
  moov_bj: 'Moov Money',
  celtiis_bj: 'Celtiis Cash',
  card: 'Carte bancaire',
};

export function formatSasPayChannelsLabel(channels?: string[] | null): string {
  const list = Array.isArray(channels) && channels.length > 0 ? channels : ['mtn_bj'];
  return list
    .map((c) => SASPAY_PAYMENT_CHANNEL_LABELS[String(c || '').trim().toLowerCase()] || String(c))
    .join(' · ');
}
