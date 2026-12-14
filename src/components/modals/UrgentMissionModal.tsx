import React from 'react';
import { ArrowRight, CheckCircle2, Clock, MapPin, Zap } from 'lucide-react';
import { useApp } from '../../context/AppContext';

import { calculatePostDeliveryCommission } from '../../utils/pricingCalculator';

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
  } = useApp();

  const urgentQuote = calculatePostDeliveryCommission({
    deliveryFeeFCFA: 750,
    commissionsConfig: platformConfig?.commissions,
  });

  const isCourierActive = (currentRole === 'livreur' || currentView.startsWith('livreur_')) && (firebaseUser != null || userProfile != null);

  if (!isUrgentOfferOpen || !isCourierActive) return null;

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
            <span className="text-xs font-semibold text-amber-100">#LL-4195</span>
          </div>
          <div className="flex items-center gap-1.5 bg-black/30 px-3 py-1 rounded-full text-xs font-black text-amber-200">
            <Clock className="w-3.5 h-3.5 animate-spin" />
            <span>{urgentOfferTimer}s</span>
          </div>
        </div>

        {/* Course Details */}
        <div className="space-y-2.5">
          <div className="flex items-start justify-between">
            <div className="space-y-1">
              <p className="font-extrabold text-sm flex items-center gap-1.5 text-white flex-wrap">
                <span className="w-2 h-2 rounded-full bg-emerald-300 shrink-0"></span>
                <span>Cotonou Haie Vive</span>
                <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                <span>Abomey-Calavi Centre</span>
              </p>
              <p className="text-xs text-amber-100 font-medium pl-3.5">
                Docs juridiques (0.4 kg) • 7.5 km (Tarif 100 F/km)
              </p>
              <p className="text-[11px] text-emerald-200 pl-3.5 font-bold flex items-center gap-1">
                <MapPin className="w-3.5 h-3.5 shrink-0" />
                <span>Collecte à 1.1 km de votre position actuelle (Haie Vive)</span>
              </p>
            </div>
            <div className="text-right shrink-0">
              <div className="text-2xl font-black tracking-tight text-white leading-none">
                {urgentQuote.netCourierFCFA} F
              </div>
              <span className="text-[11px] text-amber-100 font-medium">
                {urgentQuote.commissionEnabled ? 'Revenu net estimé' : 'Revenu net garanti'}
              </span>
            </div>
          </div>

          {/* Breakdown notice */}
          <div className="p-3 bg-black/20 rounded-xl text-xs space-y-1 text-amber-100">
            <div className="flex justify-between">
              <span>Prix de la livraison (7.5 km × 100 F/km) :</span>
              <span className="font-bold text-white">750 FCFA</span>
            </div>
            <div className="flex justify-between">
              <span>Commission LivraLink Bénin :</span>
              <span className="font-bold text-emerald-300">
                {urgentQuote.commissionEnabled
                  ? `-${urgentQuote.commissionFCFA} FCFA (${urgentQuote.ratePercent}% après POD)`
                  : '0 FCFA (Désactivée)'}
              </span>
            </div>
            <div className="flex justify-between border-t border-white/10 pt-1 font-bold text-white">
              <span>Votre gain net direct :</span>
              <span className="text-emerald-300 font-black">{urgentQuote.netCourierFCFA} FCFA</span>
            </div>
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
