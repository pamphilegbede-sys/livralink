import {
  CommissionsConfig,
  CourierIndividualRemunerationConfig,
  CourierRemunerationGeneralConfig,
  ExtendedPricingConfig,
} from '../types';
import {
  DEFAULT_EXTENDED_PRICING_CONFIG,
  calculateCourierRemuneration,
  calculateDynamicDeliveryQuote,
  normalizePricingConfig,
} from './pricingCalculator';

export const URGENT_PREVIEW_ORDER_ID = 'LL-4195';
export const URGENT_PREVIEW_DISTANCE_KM = 7.5;
export const URGENT_PREVIEW_WEIGHT_KG = 0.4;

export function formatCourierDirectoryTariffLabel(params: {
  pricingConfig?: Partial<ExtendedPricingConfig> | null;
  courierRemunerationConfig?: CourierIndividualRemunerationConfig | null;
  isAdminViewer?: boolean;
}): string {
  const { pricingConfig, courierRemunerationConfig, isAdminViewer } = params;

  if (isAdminViewer && courierRemunerationConfig?.useGeneralTariff === false) {
    if (
      typeof courierRemunerationConfig.customPricePerKmFCFA === 'number' &&
      Number.isFinite(courierRemunerationConfig.customPricePerKmFCFA) &&
      courierRemunerationConfig.customPricePerKmFCFA > 0
    ) {
      const customRate = Math.round(courierRemunerationConfig.customPricePerKmFCFA);
      return `Barème individuel : ${customRate.toLocaleString('fr-FR')} F/km (est.)`;
    }
    return 'Barème individuel (est.)';
  }

  const rawRate = pricingConfig?.pricePerKmFCFA;
  const configuredRate =
    typeof rawRate === 'number' && Number.isFinite(rawRate)
      ? Math.max(0, Math.round(rawRate))
      : Math.max(0, Math.round(DEFAULT_EXTENDED_PRICING_CONFIG.pricePerKmFCFA));

  if (configuredRate <= 0) {
    return 'Tarif indicatif selon grille (avant POD)';
  }

  return `Tarif indicatif : ${configuredRate.toLocaleString('fr-FR')} F/km`;
}

export interface UrgentOfferEstimate {
  distanceKm: number;
  deliveryType: 'standard' | 'express' | 'urgent';
  usesExistingOrder: boolean;
  effectiveRatePerKmFCFA: number;
  deliveryFeeFCFA: number;
  pickupFixedFeeFCFA: number;
  deliveryTypeSurchargeFCFA: number;
  minApplied: boolean;
  maxApplied: boolean;
  usedGeneralTariff: boolean;
  courierGrossEarningFCFA: number;
  commissionEnabled: boolean;
  commissionRatePercent: number;
  commissionFCFA: number;
  fixedBonusFCFA: number;
  bonusFCFA: number;
  malusFCFA: number;
  netCourierEarningFCFA: number;
  isEstimated: true;
}

export function buildUrgentOfferEstimate(params: {
  distanceKm?: number;
  weightKg?: number;
  deliveryType?: 'standard' | 'express' | 'urgent';
  existingOrderDeliveryFeeFCFA?: number | null;
  existingOrderPricePerKmFCFA?: number | null;
  pricingConfig?: Partial<ExtendedPricingConfig> | null;
  courierRemunerationConfig?: Partial<CourierRemunerationGeneralConfig> | null;
  individualRemunerationConfig?: CourierIndividualRemunerationConfig | null;
  commissionsConfig?: Partial<CommissionsConfig> | null;
  courierId?: string;
}): UrgentOfferEstimate {
  const safeDistanceKm = Math.max(
    0.5,
    Math.round((Number(params.distanceKm ?? URGENT_PREVIEW_DISTANCE_KM) || URGENT_PREVIEW_DISTANCE_KM) * 10) / 10
  );
  const safeWeightKg = Math.max(0, Number(params.weightKg ?? URGENT_PREVIEW_WEIGHT_KG) || URGENT_PREVIEW_WEIGHT_KG);
  const deliveryType = params.deliveryType || 'express';
  const normalizedPricing = normalizePricingConfig(params.pricingConfig);

  const quote = calculateDynamicDeliveryQuote(
    {
      distanceKm: safeDistanceKm,
      itemWeightKg: safeWeightKg,
      deliveryType,
      vehicleCategory: 'moto',
      source: 'client_preview',
    },
    normalizedPricing
  );

  const usesExistingOrder =
    typeof params.existingOrderDeliveryFeeFCFA === 'number' &&
    Number.isFinite(params.existingOrderDeliveryFeeFCFA) &&
    params.existingOrderDeliveryFeeFCFA > 0;

  const deliveryFeeFCFA = usesExistingOrder
    ? Math.round(params.existingOrderDeliveryFeeFCFA!)
    : quote.finalDeliveryFeeFCFA;

  const effectiveRatePerKmFCFA =
    usesExistingOrder &&
    typeof params.existingOrderPricePerKmFCFA === 'number' &&
    Number.isFinite(params.existingOrderPricePerKmFCFA) &&
    params.existingOrderPricePerKmFCFA > 0
      ? Math.round(params.existingOrderPricePerKmFCFA)
      : quote.pricePerKmFCFA;

  const remuneration = calculateCourierRemuneration({
    deliveryFeeFCFA,
    distanceKm: safeDistanceKm,
    courierId: params.courierId,
    individualConfig: params.individualRemunerationConfig ?? null,
    generalConfig: params.courierRemunerationConfig ?? null,
    commissionsConfig: params.commissionsConfig ?? null,
    pricingConfig: normalizedPricing,
  });

  return {
    distanceKm: safeDistanceKm,
    deliveryType,
    usesExistingOrder,
    effectiveRatePerKmFCFA,
    deliveryFeeFCFA,
    pickupFixedFeeFCFA: usesExistingOrder ? 0 : quote.pickupFixedFeeFCFA,
    deliveryTypeSurchargeFCFA: usesExistingOrder ? 0 : quote.deliveryTypeSurchargeFCFA,
    minApplied: usesExistingOrder ? false : quote.minApplied,
    maxApplied: usesExistingOrder ? false : quote.maxApplied,
    usedGeneralTariff: remuneration.usedGeneralTariff,
    courierGrossEarningFCFA: remuneration.courierGrossEarningFCFA,
    commissionEnabled: remuneration.commissionEnabled === true,
    commissionRatePercent: remuneration.platformCommissionRatePercent,
    commissionFCFA: remuneration.platformCommissionFCFA,
    fixedBonusFCFA: remuneration.fixedBonusFCFA,
    bonusFCFA: remuneration.bonusFCFA,
    malusFCFA: remuneration.malusFCFA,
    netCourierEarningFCFA: remuneration.netCourierEarningFCFA,
    isEstimated: true,
  };
}
