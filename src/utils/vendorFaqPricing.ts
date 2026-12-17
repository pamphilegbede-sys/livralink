import { CommissionsConfig } from '../types';
import { DEFAULT_COMMISSIONS_CONFIG } from './pricingCalculator';

export interface VendorFaq2Content {
  answer: string;
  keyPoints: string[];
}

/**
 * Construit le contenu dynamique de la FAQ vendeur #2 (Paiements & Tarifs)
 * uniquement à partir des paramètres vendeur & frais de service
 * (indépendamment de la commission livreur `commissionEnabled` / `platformCommissionPercent`),
 * sans jamais promettre une gratuité permanente des services.
 */
export function buildVendorFaq2Content(
  commissions?: Partial<CommissionsConfig> | null
): VendorFaq2Content {
  const isVendorCommissionOn = commissions?.vendorCommissionEnabled === true;
  const vendorCommissionPct = Math.max(
    0,
    Number(
      commissions?.vendorCommissionPercent ??
        DEFAULT_COMMISSIONS_CONFIG.vendorCommissionPercent
    ) || 0
  );

  const isServiceFeeOn = commissions?.serviceFeeEnabled === true;
  const serviceFeePct = Math.max(
    0,
    Number(
      commissions?.serviceFeePercent ?? DEFAULT_COMMISSIONS_CONFIG.serviceFeePercent
    ) || 0
  );

  const vendorCommissionLine = isVendorCommissionOn
    ? `Commission vendeur actuellement active (${vendorCommissionPct}% sur les frais applicables, hors remises commerciales éventuelles)`
    : vendorCommissionPct > 0
    ? `Commission vendeur actuellement inactive (0% appliqué — taux configuré à ${vendorCommissionPct}%, activable selon la grille tarifaire)`
    : 'Commission vendeur actuellement inactive (0% appliqué selon la configuration en vigueur, révisable selon la grille tarifaire)';

  const serviceFeeLine = isServiceFeeOn
    ? `Frais de service plateforme actuellement actifs (${serviceFeePct}% appliqués sur les commandes confirmées)`
    : serviceFeePct > 0
    ? `Frais de service plateforme actuellement inactifs (0% appliqué — taux configuré à ${serviceFeePct}%, activable selon les conditions tarifaires)`
    : 'Frais de service plateforme actuellement inactifs (0% appliqué selon les conditions tarifaires en vigueur)';

  return {
    answer:
      "Sur LivraLink, la gestion des paiements repose sur un modèle direct et transparent. Le client règle les frais de livraison et le prix de l'article au livreur ou à vous en espèces (Cash COD) ou par Mobile Money (MTN MoMo, Moov Money, Celtiis), selon les conditions tarifaires vendeur et frais de service en vigueur.",
    keyPoints: [
      vendorCommissionLine,
      serviceFeeLine,
      'Encaissement direct sans intermédiaire complexe et transparence des montants dans vos rapports',
    ],
  };
}
