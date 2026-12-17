import React from 'react';
import { ArrowRight, CheckCircle2, Clock, MapPin, Zap } from 'lucide-react';
import { useApp } from '../../context/AppContext';

import {
  URGENT_PREVIEW_DISTANCE_KM,
  URGENT_PREVIEW_ORDER_ID,
  URGENT_PREVIEW_WEIGHT_KG,
  buildUrgentOfferEstimate,
} from '../../utils/urgentOfferEstimate';

export const UrgentMissionModal: React.FC = () => {
  const { 
    isUrgentOfferOpen, 
    urgentOfferTimer, 
    acceptUrgentOffer, 
    dismissUrgentOffer,
    currentRole,
    currentView,
    firebaseUser,
    userProfile,
    platformConfig,
    deliveries,
    couriers,
  } = useApp();

  const existingUrgentOrder = deliveries.find(
    (d) => d.id.replace('#', '') === URGENT_PREVIEW_ORDER_ID && d.status === 'en_attente'
  );
  const activeCourierUid = userProfile?.uid || firebaseUser?.uid;
  const matchedCourier = activeCourierUid
    ? couriers.find((c) => c.id === activeCourierUid)
    : undefined;
  const individualRemunerationConfig =
    matchedCourier?.remunerationConfig ?? (userProfile as any)?.remunerationConfig ?? null;

  const urgentEstimate = buildUrgentOfferEstimate({
    distanceKm: existingUrgentOrder?.distanceKm ?? URGENT_PREVIEW_DISTANCE_KM,
    weightKg: existingUrgentOrder?.itemWeightKg ?? URGENT_PREVIEW_WEIGHT_KG,
    deliveryType: existingUrgentOrder?.deliveryType ?? 'express',
    existingOrderDeliveryFeeFCFA: existingUrgentOrder?.deliveryFee ?? null,
    existingOrderPricePerKmFCFA: existingUrgentOrder?.pricingSnapshot?.pricePerKmFCFA ?? null,
    pricingConfig: platformConfig?.pricing,
    courierRemunerationConfig: platformConfig?.courierRemuneration,
    individualRemunerationConfig,
    commissionsConfig: platformConfig?.commissions,
    courierId: activeCourierUid,
  });

  const isCourierActive = (currentRole === 'livreur' || currentView.startsWith('livreur_')) && (firebaseUser != null || userProfile != null);

  if (!isUrgentOfferOpen || !isCourierActive) return null;

  const totalBonusesFCFA = urgentEstimate.fixedBonusFCFA + urgentEstimate.bonusFCFA;
  const formattedRate = urgentEstimate.effectiveRatePerKmFCFA.toLocaleString('fr-FR');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in">
      <div className="bg-gradient-to-br from-amber-500 via-amber-600 to-orange-600 text-white rounded-3xl p-6 max-w-md w-full shadow-2xl border-2 border-amber-300 space-y-4 relative overflow-hidden">
        {/* Top Header */}
        <div className="flex items-center justify-between pb-2 border-b border-white/20">
          <div className="flex items-center gap-2">
            <span className="bg-white/20 px-2.5 py-0.5 rounded-full text-[11px] font-black uppercase tracking-wider flex items-center gap-1">
              <Zap className="w-3.5 h-3.5 text-yellow-200" />
              Course Express 45 min
            </span>
            <span className="text-xs font-semibold text-amber-100">
              {existingUrgentOrder?.id || `#${URGENT_PREVIEW_ORDER_ID}`}
            </span>
          </div>
          <div className="flex items-center gap-1.5 bg-black/30 px-3 py-1 rounded-full text-xs font-black text-amber-200">
            <Clock className="w-3.5 h-3.5 animate-spin" />
            <span>{urgentOfferTimer}s</span>
          </div>
        </div>

        {/* Course Details */}
        <div className="space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <p className="font-extrabold text-sm flex items-center gap-1.5 text-white flex-wrap">
                <span className="w-2 h-2 rounded-full bg-emerald-300 shrink-0"></span>
                <span>{existingUrgentOrder?.pickupLocation?.commune || 'Cotonou Haie Vive'}</span>
                <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                <span>{existingUrgentOrder?.dropoffLocation?.commune || 'Abomey-Calavi Centre'}</span>
              </p>
              <p className="text-xs text-amber-100 font-medium pl-3.5">
                {existingUrgentOrder?.itemDescription || 'Docs juridiques'} ({existingUrgentOrder?.itemWeightKg ?? URGENT_PREVIEW_WEIGHT_KG} kg) • {urgentEstimate.distanceKm} km (Tarif indicatif : {formattedRate} F/km)
              </p>
              <p className="text-[11px] text-emerald-200 pl-3.5 font-bold flex items-center gap-1">
                <MapPin className="w-3.5 h-3.5 shrink-0" />
                <span>Collecte à proximité ({existingUrgentOrder?.pickupLocation?.commune || 'Haie Vive'})</span>
              </p>
            </div>
            <div className="text-right shrink-0">
              <div className="text-2xl font-black tracking-tight text-white leading-none">
                {urgentEstimate.netCourierEarningFCFA.toLocaleString('fr-FR')} F
              </div>
              <span className="text-[11px] text-amber-100 font-medium">
                Gain net estimé (avant POD)
              </span>
            </div>
          </div>

          {/* Breakdown notice */}
          <div className="p-3 bg-black/20 rounded-xl text-xs space-y-1 text-amber-100">
            <div className="flex justify-between gap-2">
              <span>Frais de livraison estimés ({urgentEstimate.distanceKm} km · {formattedRate} F/km) :</span>
              <span className="font-bold text-white shrink-0">
                {urgentEstimate.deliveryFeeFCFA.toLocaleString('fr-FR')} FCFA
              </span>
            </div>
            {urgentEstimate.deliveryTypeSurchargeFCFA > 0 && (
              <div className="flex justify-between gap-2 text-[11px] text-amber-100/90">
                <span>Dont majoration {urgentEstimate.deliveryType} incluse :</span>
                <span>+{urgentEstimate.deliveryTypeSurchargeFCFA.toLocaleString('fr-FR')} FCFA</span>
              </div>
            )}
            {!urgentEstimate.usedGeneralTariff && (
              <div className="flex justify-between gap-2 text-[11px] text-amber-100/90">
                <span>Base barème individuel estimée :</span>
                <span className="font-semibold text-white">
                  {urgentEstimate.courierGrossEarningFCFA.toLocaleString('fr-FR')} FCFA
                </span>
              </div>
            )}
            {totalBonusesFCFA > 0 && (
              <div className="flex justify-between gap-2 text-[11px] text-emerald-200">
                <span>Bonus / primes estimés :</span>
                <span>+{totalBonusesFCFA.toLocaleString('fr-FR')} FCFA</span>
              </div>
            )}
            {urgentEstimate.malusFCFA > 0 && (
              <div className="flex justify-between gap-2 text-[11px] text-rose-200">
                <span>Malus applicable estimé :</span>
                <span>-{urgentEstimate.malusFCFA.toLocaleString('fr-FR')} FCFA</span>
              </div>
            )}
            <div className="flex justify-between gap-2">
              <span>Commission LivraLink estimée :</span>
              <span className="font-bold text-emerald-300 shrink-0">
                {urgentEstimate.commissionEnabled
                  ? `-${urgentEstimate.commissionFCFA.toLocaleString('fr-FR')} FCFA (${urgentEstimate.commissionRatePercent}% au POD)`
                  : '0 FCFA (Désactivée)'}
              </span>
            </div>
            <div className="flex justify-between border-t border-white/10 pt-1 font-bold text-white">
              <span>Votre gain net estimé :</span>
              <span className="text-emerald-300 font-black">
                {urgentEstimate.netCourierEarningFCFA.toLocaleString('fr-FR')} FCFA
              </span>
            </div>
            <p className="text-[10px] text-amber-100/85 pt-1 leading-snug">
              Montants indicatifs selon la configuration actuelle : le gain définitif et la commission éventuelle sont calculés et confirmés uniquement après validation POD.
            </p>
          </div>
        </div>

        {/* Actions */}
        <div className="grid grid-cols-3 gap-2.5 pt-2">
          <button
            type="button"
            onClick={dismissUrgentOffer}
            className="col-span-1 py-3 px-3 bg-black/30 hover:bg-black/40 rounded-xl font-bold text-xs text-white transition active:scale-95"
          >
            Ignorer
          </button>
          <button
            type="button"
            onClick={acceptUrgentOffer}
            className="col-span-2 py-3 px-4 bg-white hover:bg-slate-100 text-slate-950 rounded-xl font-black text-xs shadow-lg transition active:scale-95 flex items-center justify-center gap-1.5"
          >
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            <span>Accepter la mission ({urgentOfferTimer}s)</span>
          </button>
        </div>
      </div>
    </div>
  );
};
