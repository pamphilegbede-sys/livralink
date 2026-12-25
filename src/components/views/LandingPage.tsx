import React, { useState } from 'react';
import { useApp } from '../../context/AppContext';
import { BackButton } from '../common/BackButton';
import { LivraLinkLogo } from '../common/LivraLinkLogo';
import { PrivacyPolicyModal } from '../modals/PrivacyPolicyModal';
import { MobileAppDownloadSection } from '../common/AndroidInstallSection';
import { preloadView } from '../../utils/viewPreloader';
import {
  ArrowRight,
  Bike,
  Camera,
  CheckCircle2,
  Download,
  MessageCircle,
  Music2,
  Phone,
  Rocket,
  ShieldCheck,
  Star,
  Store,
  Truck,
  Zap,
} from 'lucide-react';

export const LandingPage: React.FC = () => {
  const { setCurrentView, setCurrentRole, viewHistory, platformConfig } = useApp();
  const [isPrivacyModalOpen, setIsPrivacyModalOpen] = useState(false);

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900 font-['Plus_Jakarta_Sans'] selection:bg-blue-600 selection:text-white">
      {/* 1. Top Navigation Bar */}
      <header className="w-full bg-white/95 backdrop-blur-md border-b border-slate-200 sticky top-0 z-40 shadow-xs">
        <div className="max-w-7xl mx-auto px-3 sm:px-6 h-16 sm:h-[72px] flex items-center justify-between">
          {/* Brand Logo & Back Button (PC & Mobile) */}
          <div className="flex items-center gap-2 sm:gap-3">
            {viewHistory.length > 0 && (
              <BackButton
                label="Retour"
                className="bg-white border-slate-300"
              />
            )}
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                setCurrentView('landing');
              }}
              aria-label="Accueil LivraLink"
              className="group min-h-[44px] flex items-center focus:outline-none transition-transform active:scale-95"
            >
              <LivraLinkLogo size="md" subtitle="CONNECT & DELIVER" />
            </a>
          </div>

          {/* Center Navigation Links */}
          <nav aria-label="Navigation principale" className="hidden md:flex items-center gap-6 text-sm font-semibold text-slate-600">
            <a href="#comment-ca-marche" className="hover:text-blue-600 transition-colors">
              Comment ça marche
            </a>
            <a href="#vendeurs" className="hover:text-blue-600 transition-colors">
              Vendeurs
            </a>
            <a href="#livreurs" className="hover:text-blue-600 transition-colors">
              Livreurs
            </a>
            <a href="#avantages" className="hover:text-blue-600 transition-colors">
              Avantages
            </a>
            <a href="#statuts" className="hover:text-blue-600 transition-colors">
              Statuts
            </a>
            <a href="#application-mobile" className="hover:text-blue-600 transition-colors text-emerald-700 font-bold flex items-center gap-1">
              <Download className="w-3.5 h-3.5" />
              <span>App Mobile</span>
            </a>
          </nav>

          {/* Right Actions */}
          <div className="flex items-center gap-1.5 sm:gap-3">

            <button
              onMouseEnter={() => void preloadView('login_vendeur')}
              onFocus={() => void preloadView('login_vendeur')}
              onTouchStart={() => void preloadView('login_vendeur')}
              onClick={() => {
                setCurrentRole('vendeur');
                setCurrentView('login_vendeur');
              }}
              className="px-2.5 sm:px-3.5 py-1.5 sm:py-2 text-[11px] sm:text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl transition-all active:scale-95"
            >
              Connexion
            </button>
            <button
              onMouseEnter={() => void preloadView('register')}
              onFocus={() => void preloadView('register')}
              onTouchStart={() => void preloadView('register')}
              onClick={() => {
                setCurrentRole('vendeur');
                setCurrentView('register');
              }}
              className="px-2.5 sm:px-3.5 py-1.5 sm:py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-[11px] sm:text-xs font-bold shadow-md shadow-blue-600/20 active:scale-95 transition-all flex items-center gap-1"
            >
              <span className="hidden xs:inline">Créer un </span>
              <span>Compte</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* 2. Main Content */}
      <main id="main-content" className="flex-1">
      {/* Hero Section */}
      <section className="py-12 md:py-20 px-4 sm:px-6 max-w-7xl mx-auto w-full">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
          {/* Left Hero Content */}
          <div className="lg:col-span-7 space-y-6">
            <div className="inline-flex items-center gap-2 bg-blue-50 border border-blue-200 px-3.5 py-1.5 rounded-full shadow-xs">
              <Rocket className="w-3.5 h-3.5 text-blue-600 shrink-0" />
              <span className="text-xs font-bold uppercase tracking-wider text-blue-800">
                Livraison structurée pour e-commerce &amp; social
              </span>
            </div>

            <h1 className="text-3xl sm:text-5xl lg:text-6xl font-extrabold text-slate-900 tracking-tight leading-tight">
              Fini le chaos des livraisons sur <span className="text-blue-600">WhatsApp</span>.
            </h1>

            <p className="text-lg sm:text-xl text-blue-700 font-bold">
              La livraison connectée, suivie et sécurisée.
            </p>

            <p className="text-base text-slate-600 leading-relaxed max-w-2xl">
              Reliez vos ventes WhatsApp, Instagram et TikTok aux livreurs disponibles avec suivi en direct et preuve de livraison.
            </p>

            {/* CTA Buttons */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3.5 pt-2">
              <button
                onMouseEnter={() => void preloadView('login_vendeur')}
                onFocus={() => void preloadView('login_vendeur')}
                onTouchStart={() => void preloadView('login_vendeur')}
                onClick={() => {
                  setCurrentRole('vendeur');
                  setCurrentView('login_vendeur');
                }}
                className="py-3.5 px-6 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-sm shadow-lg shadow-blue-600/25 active:scale-95 transition-all flex items-center justify-center gap-2 cursor-pointer"
              >
                <Store className="w-4 h-4" />
                <span>Espace Vendeur</span>
              </button>
              <button
                onMouseEnter={() => void preloadView('login_livreur')}
                onFocus={() => void preloadView('login_livreur')}
                onTouchStart={() => void preloadView('login_livreur')}
                onClick={() => {
                  setCurrentRole('livreur');
                  setCurrentView('login_livreur');
                }}
                className="py-3.5 px-6 bg-white hover:bg-slate-50 text-slate-800 border-2 border-slate-300 rounded-xl font-bold text-sm shadow-xs active:scale-95 transition-all flex items-center justify-center gap-2 cursor-pointer"
              >
                <Bike className="w-4 h-4 text-emerald-600" />
                <span>Espace Livreur</span>
              </button>
              <a
                href="#application-mobile"
                className="py-3.5 px-5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-xl font-bold text-sm active:scale-95 transition-all flex items-center justify-center gap-2"
              >
                <Download className="w-4 h-4 text-emerald-600" />
                <span>App Android</span>
              </a>
            </div>

            {/* Trust Markers */}
            <div className="pt-3 flex flex-wrap items-center gap-5 text-xs text-slate-500 font-medium">
              <div className="flex items-center gap-1.5 text-emerald-700 font-semibold">
                <CheckCircle2 className="w-4 h-4" />
                <span>Sans engagement</span>
              </div>
              <span>•</span>
              <div className="flex items-center gap-1.5 text-emerald-700 font-semibold">
                <Zap className="w-4 h-4" />
                <span>Démarrage en 2 minutes</span>
              </div>
              <span>•</span>
              <div className="flex items-center gap-1.5 text-emerald-700 font-semibold">
                <ShieldCheck className="w-4 h-4" />
                <span>Traçabilité 100% garantie</span>
              </div>
            </div>

            {/* Social channels strip */}
            <div className="pt-5 border-t border-slate-200 flex flex-wrap items-center gap-3 text-xs text-slate-500">
              <span className="font-bold text-slate-700">Connecté à vos canaux de vente directs :</span>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-white border border-slate-200 rounded-lg font-semibold text-slate-800 shadow-2xs">
                <MessageCircle className="w-3.5 h-3.5 text-emerald-600" />
                <span>WhatsApp Business</span>
              </span>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-white border border-slate-200 rounded-lg font-semibold text-slate-800 shadow-2xs">
                <Camera className="w-3.5 h-3.5 text-pink-600" />
                <span>Instagram DM</span>
              </span>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-white border border-slate-200 rounded-lg font-semibold text-slate-800 shadow-2xs">
                <Music2 className="w-3.5 h-3.5 text-slate-800" />
                <span>TikTok Shop</span>
              </span>
            </div>
          </div>

          {/* Right Hero Live Tracking Preview Card */}
          <div className="lg:col-span-5 relative">
            <div className="bg-white rounded-3xl border border-slate-200/90 shadow-xl p-6 space-y-5 relative">
              <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                <div className="flex items-center gap-2">
                  <span className="font-bold text-slate-900 text-base">#LL-2048</span>
                  <span className="text-[10px] uppercase font-bold bg-slate-100 px-2 py-0.5 rounded text-slate-600">Express</span>
                </div>
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200">
                  <Truck className="w-3.5 h-3.5 text-blue-600" />
                  <span>En cours de livraison</span>
                </span>
              </div>

              {/* Itinerary */}
              <div className="space-y-3 pl-6 border-l-2 border-dashed border-slate-200 ml-2 relative text-xs">
                <div className="relative">
                  <span className="absolute -left-[31px] top-0.5 w-3.5 h-3.5 rounded-full bg-blue-600 ring-4 ring-blue-100"></span>
                  <p className="text-[10px] uppercase font-bold text-slate-400">EXPÉDITEUR (INSTAGRAM DM)</p>
                  <p className="font-bold text-slate-900">Boutique Glamour Chic • Cotonou Haie Vive</p>
                </div>
                <div className="relative pt-1">
                  <span className="absolute -left-[31px] top-1.5 w-3.5 h-3.5 rounded-full bg-emerald-600 ring-4 ring-emerald-100"></span>
                  <p className="text-[10px] uppercase font-bold text-slate-400">DESTINATION CLIENT</p>
                  <p className="font-bold text-slate-900">Amina K. • Cotonou Fidjrossè</p>
                </div>
              </div>

              {/* Courier badge */}
              <div className="p-3.5 bg-slate-50 rounded-2xl border border-slate-200 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-slate-900 text-white font-bold flex items-center justify-center text-xs">
                    MD
                  </div>
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="font-bold text-xs text-slate-900">Mamadou D.</span>
                      <span className="inline-flex items-center gap-0.5 text-amber-500 font-bold text-xs">
                        <Star className="w-3 h-3 fill-amber-400 text-amber-500" />
                        <span>4.9</span>
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500">Yamaha Scooter • ID #CO-449</p>
                  </div>
                </div>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    aria-label="Appeler le coursier depuis votre espace vendeur"
                    onClick={() => {
                      setCurrentRole('vendeur');
                      setCurrentView('login_vendeur');
                    }}
                    className="p-2 bg-white border border-slate-200 rounded-xl text-blue-600 hover:bg-slate-50"
                  >
                    <Phone className="w-4 h-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="Contacter le coursier par messagerie"
                    onClick={() => {
                      setCurrentRole('vendeur');
                      setCurrentView('login_vendeur');
                    }}
                    className="p-2 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-xl hover:bg-emerald-100"
                  >
                    <MessageCircle className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {/* POD Badge */}
              <div className="p-3 rounded-2xl bg-emerald-50/70 border border-emerald-200 flex items-center justify-between text-xs">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-600" />
                  <span className="font-bold text-slate-800">Preuve de Livraison (POD)</span>
                </div>
                <span className="px-2 py-0.5 rounded-full bg-emerald-200 text-emerald-900 font-bold text-[10px]">
                  Activée
                </span>
              </div>

              {/* Progress bar */}
              <div className="space-y-1.5">
                <div className="flex justify-between text-xs text-slate-600 font-medium">
                  <span>Estimation d'arrivée</span>
                  <span className="font-bold text-blue-700">14 min (Arrivée 15:42)</span>
                </div>
                <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                  <div className="bg-blue-600 h-full rounded-full w-3/4"></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 3. Section « Comment ça marche ? » */}
      <section className="py-16 bg-white border-y border-slate-200" id="comment-ca-marche">
        <div className="max-w-7xl mx-auto px-6 space-y-12">
          <div className="text-center max-w-3xl mx-auto space-y-3">
            <span className="text-xs font-bold uppercase tracking-wider text-blue-700 bg-blue-50 px-3 py-1 rounded-full">
              Flux opérationnel sans friction
            </span>
            <h2 className="text-3xl font-extrabold text-slate-900">Comment ça marche ?</h2>
            <p className="text-slate-600 text-sm">
              Passez de la commande à la livraison certifiée en quelques minutes.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
            <div className="p-6 rounded-2xl bg-slate-50 border border-slate-200 space-y-3 hover:border-blue-500 transition-colors">
              <div className="w-10 h-10 rounded-full bg-blue-600 text-white flex items-center justify-center font-bold text-base shadow-sm">
                1
              </div>
              <h3 className="font-bold text-slate-900 text-base">Créez en 30 secondes</h3>
              <p className="text-xs text-slate-600 leading-relaxed">
                Saisie rapide des infos client et des adresses de livraison.
              </p>
            </div>

            <div className="p-6 rounded-2xl bg-slate-50 border border-slate-200 space-y-3 hover:border-blue-500 transition-colors">
              <div className="w-10 h-10 rounded-full bg-blue-600 text-white flex items-center justify-center font-bold text-base shadow-sm">
                2
              </div>
              <h3 className="font-bold text-slate-900 text-base">Attribution instantanée</h3>
              <p className="text-xs text-slate-600 leading-relaxed">
                Coursier le plus proche sélectionné avec tarif kilométrique transparent.
              </p>
            </div>

            <div className="p-6 rounded-2xl bg-slate-50 border border-slate-200 space-y-3 hover:border-blue-500 transition-colors">
              <div className="w-10 h-10 rounded-full bg-blue-600 text-white flex items-center justify-center font-bold text-base shadow-sm">
                3
              </div>
              <h3 className="font-bold text-slate-900 text-base">Suivi en direct</h3>
              <p className="text-xs text-slate-600 leading-relaxed">
                Chaque étape mise à jour en temps réel avec lien de suivi partageable.
              </p>
            </div>

            <div className="p-6 rounded-2xl bg-slate-50 border border-emerald-300 bg-emerald-50/40 space-y-3 hover:border-emerald-500 transition-colors">
              <div className="w-10 h-10 rounded-full bg-emerald-600 text-white flex items-center justify-center font-bold text-base shadow-sm">
                4
              </div>
              <h3 className="font-bold text-slate-900 text-base">Preuve sécurisée (POD)</h3>
              <p className="text-xs text-slate-600 leading-relaxed">
                Validation par code secret OTP et signature tactile du client.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* 4. Section « Les 8 statuts normalisés LivraLink » */}
      <section className="py-16 max-w-7xl mx-auto px-6 space-y-10" id="statuts">
        <div className="text-center max-w-3xl mx-auto space-y-3">
          <span className="text-xs font-bold uppercase tracking-wider text-emerald-700 bg-emerald-50 px-3 py-1 rounded-full">
            Traçabilité sans équivoque
          </span>
          <h2 className="text-3xl font-extrabold text-slate-900">Les 8 statuts normalisés LivraLink</h2>
          <p className="text-slate-600 text-sm">
            Un statut clair en temps réel pour vendeur, livreur et client — jusqu’au retour prouvé au vendeur en cas d’échec.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="p-4 bg-white border border-slate-200 rounded-2xl space-y-1.5 shadow-xs">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-amber-400"></span>
              <h3 className="font-bold text-slate-900 text-sm">1. En attente</h3>
            </div>
            <p className="text-xs text-slate-500">Course créée, recherche de livreur en cours.</p>
          </div>

          <div className="p-4 bg-white border border-slate-200 rounded-2xl space-y-1.5 shadow-xs">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-blue-500"></span>
              <h3 className="font-bold text-slate-900 text-sm">2. Assignée</h3>
            </div>
            <p className="text-xs text-slate-500">Attribuée au livreur disponible le plus proche.</p>
          </div>

          <div className="p-4 bg-white border border-slate-200 rounded-2xl space-y-1.5 shadow-xs">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-purple-600"></span>
              <h3 className="font-bold text-slate-900 text-sm">3. Acceptée</h3>
            </div>
            <p className="text-xs text-slate-500">Le coursier est en route vers le point de retrait.</p>
          </div>

          <div className="p-4 bg-white border border-slate-200 rounded-2xl space-y-1.5 shadow-xs">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-amber-600"></span>
              <h3 className="font-bold text-slate-900 text-sm">4. Colis récupéré</h3>
            </div>
            <p className="text-xs text-slate-500">Colis pris en charge chez le vendeur.</p>
          </div>

          <div className="p-4 bg-blue-50/60 border-2 border-blue-300 rounded-2xl space-y-1.5 shadow-xs">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-blue-600 animate-pulse"></span>
              <h3 className="font-bold text-blue-900 text-sm">5. En cours de livraison</h3>
            </div>
            <p className="text-xs text-blue-800">Acheminement vers le client avec GPS actif.</p>
          </div>

          <div className="p-4 bg-emerald-50/60 border-2 border-emerald-300 rounded-2xl space-y-1.5 shadow-xs">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-emerald-600"></span>
              <h3 className="font-bold text-emerald-900 text-sm">6. Livrée (POD validée)</h3>
            </div>
            <p className="text-xs text-emerald-800">Remise validée par code OTP et signature client.</p>
          </div>

          <div className="p-4 bg-red-50/60 border border-red-200 rounded-2xl space-y-1.5 shadow-xs">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-red-600"></span>
              <h3 className="font-bold text-red-900 text-sm">7. Échec documenté</h3>
            </div>
            <p className="text-xs text-red-700">Client absent, injoignable ou incident signalé avec motif.</p>
          </div>

          <div className="p-4 bg-purple-50/70 border-2 border-purple-300 rounded-2xl space-y-1.5 shadow-xs">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-purple-700"></span>
              <h3 className="font-bold text-purple-950 text-sm">8. Retourné au vendeur</h3>
            </div>
            <p className="text-xs text-purple-800">Restitution du colis au vendeur horodatée avec nom du réceptionnaire.</p>
          </div>
        </div>

        <p className="text-center text-xs font-semibold text-slate-500">
          100 % vérifiable — chaque changement de statut est horodaté et associé à son acteur.
        </p>
      </section>

      {/* 5. Split Comparison: Vendeurs vs Livreurs */}
      <section className="py-16 bg-slate-100/70 border-t border-slate-200" id="vendeurs">
        <div className="max-w-7xl mx-auto px-6 space-y-8">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
            {/* Vendeurs Card */}
            <div className="bg-white rounded-3xl p-8 border border-slate-200 shadow-sm space-y-6">
              <div className="flex items-center justify-between">
                <span className="px-3 py-1 rounded-full text-xs font-bold uppercase bg-blue-50 text-blue-700 border border-blue-200">
                  Espace Vendeurs
                </span>
                <Store className="w-7 h-7 text-blue-600" />
              </div>
              <div>
                <h3 className="text-2xl font-bold text-slate-900">Dédié aux commerçants</h3>
                <p className="text-sm text-slate-600 mt-1">
                  Convertissez vos interactions sociales en livraisons régulières et sans stress.
                </p>
              </div>
              <ul className="space-y-3 text-xs text-slate-700">
                <li className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  <span><strong>Zéro appel perdu :</strong> Vos clients suivent leur coursier sans vous harceler au téléphone.</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  <span><strong>Preuve irréfutable (POD) :</strong> Code OTP, signature tactile client et géolocalisation certifiée.</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  <span><strong>Dashboard centralisé :</strong> Suivez 10 ou 50 courses simultanément sur un seul écran.</span>
                </li>
              </ul>
              <button
                onMouseEnter={() => void preloadView('login_vendeur')}
                onFocus={() => void preloadView('login_vendeur')}
                onTouchStart={() => void preloadView('login_vendeur')}
                onClick={() => {
                  setCurrentRole('vendeur');
                  setCurrentView('login_vendeur');
                }}
                className="w-full py-3 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs shadow-md transition-all active:scale-95"
              >
                Démarrer en tant que Vendeur
              </button>
            </div>

            {/* Livreurs Card */}
            <div className="bg-slate-900 text-white rounded-3xl p-8 border border-slate-800 shadow-sm space-y-6" id="livreurs">
              <div className="flex items-center justify-between">
                <span className="px-3 py-1 rounded-full text-xs font-bold uppercase bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                  Espace Livreurs
                </span>
                <Bike className="w-7 h-7 text-emerald-400" />
              </div>
              <div>
                <h3 className="text-2xl font-bold text-white">Développé pour les livreurs</h3>
                <p className="text-sm text-slate-300 mt-1">
                  Maximisez vos courses urbaines avec des informations précises sans perte de temps.
                </p>
              </div>
              <ul className="space-y-3 text-xs text-slate-300">
                <li className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span><strong>Infos complètes d'un coup :</strong> Adresses exactes, nom du contact et consignes dès l'acceptation.</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span>
                    {platformConfig?.commissions?.commissionEnabled ? (
                      <>
                        <strong>Commission transparente ({platformConfig.commissions.platformCommissionPercent}%) :</strong>{' '}
                        calculée uniquement après confirmation finale de livraison (POD).
                      </>
                    ) : (
                      <>
                        <strong>0% commission actuellement :</strong> 100% du prix de la livraison vous revient directement.
                      </>
                    )}
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span><strong>Fini les litiges non payés :</strong> Le code secret OTP et la signature client vous protègent immédiatement en cas de contestation.</span>
                </li>
              </ul>
              <button
                onMouseEnter={() => void preloadView('login_livreur')}
                onFocus={() => void preloadView('login_livreur')}
                onTouchStart={() => void preloadView('login_livreur')}
                onClick={() => {
                  setCurrentRole('livreur');
                  setCurrentView('login_livreur');
                }}
                className="w-full py-3 px-4 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-slate-950 font-bold text-xs shadow-md transition-all active:scale-95"
              >
                Rejoindre la flotte LivraLink
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* 6. Section Avantages & Métriques d'impact */}
      <section className="py-16 max-w-7xl mx-auto px-6" id="avantages">
        <div className="bg-white border border-slate-200 rounded-3xl p-8 lg:p-12 shadow-sm">
          <div className="text-center max-w-2xl mx-auto mb-10 space-y-2">
            <span className="text-xs font-bold uppercase tracking-wider text-blue-700">L'impact LivraLink en chiffres</span>
            <h2 className="text-3xl font-extrabold text-slate-900">Une efficacité opérationnelle mesurable</h2>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-8 text-center divide-y md:divide-y-0 md:divide-x divide-slate-200">
            <div className="space-y-2 pt-4 md:pt-0 px-4">
              <div className="text-5xl font-extrabold text-blue-600 tracking-tight">-85%</div>
              <h3 className="font-bold text-slate-900 text-base">De temps passé au téléphone</h3>
              <p className="text-xs text-slate-500">Plus besoin d'appeler les coursiers : tout est visible en direct.</p>
            </div>
            <div className="space-y-2 pt-4 md:pt-0 px-4">
              <div className="text-5xl font-extrabold text-emerald-600 tracking-tight">99.2%</div>
              <h3 className="font-bold text-slate-900 text-base">De litiges résolus sur-le-champ</h3>
              <p className="text-xs text-slate-500">Grâce à l'historique d'audit horodaté, au code OTP et à la signature client.</p>
            </div>
            <div className="space-y-2 pt-4 md:pt-0 px-4">
              <div className="text-5xl font-extrabold text-blue-700 tracking-tight">+40%</div>
              <h3 className="font-bold text-slate-900 text-base">De livraisons réussies au 1er passage</h3>
              <p className="text-xs text-slate-500">Les coordonnées WhatsApp et les repères éliminent les adresses introuvables.</p>
            </div>
          </div>
        </div>
      </section>

      {/* 7. Section Témoignages */}
      <section className="py-16 bg-white border-t border-slate-200">
        <div className="max-w-7xl mx-auto px-6 space-y-10">
          <div className="text-center max-w-3xl mx-auto space-y-2">
            <span className="text-xs font-bold uppercase tracking-wider text-emerald-700">Témoignages vérifiés</span>
            <h2 className="text-3xl font-extrabold text-slate-900">Ils font confiance à LivraLink</h2>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
            <div className="p-6 rounded-2xl bg-slate-50 border border-slate-200 space-y-4">
              <div className="flex items-center gap-0.5 text-amber-500">
                {[...Array(5)].map((_, idx) => (
                  <Star key={idx} className="w-3.5 h-3.5 fill-amber-400 text-amber-500" />
                ))}
              </div>
              <p className="text-sm text-slate-700 italic leading-relaxed">
                « Avant LivraLink, je passais mes journées à répondre "Le livreur arrive" sur WhatsApp. Maintenant le lien fait tout le travail, et les clientes sont rassurées ! Mon business a doublé ! »
              </p>
              <div className="flex items-center gap-3 pt-2 border-t border-slate-200">
                <div className="w-10 h-10 rounded-full bg-blue-100 text-blue-700 font-bold flex items-center justify-center text-xs">
                  SK
                </div>
                <div>
                  <h3 className="font-bold text-xs text-slate-900">Sarah Kouamé</h3>
                  <p className="text-[11px] text-slate-500">Fondatrice de @KouameFashion (35k abonnés)</p>
                </div>
              </div>
            </div>

            <div className="p-6 rounded-2xl bg-slate-50 border border-slate-200 space-y-4">
              <div className="flex items-center gap-0.5 text-amber-500">
                {[...Array(5)].map((_, idx) => (
                  <Star key={idx} className="w-3.5 h-3.5 fill-amber-400 text-amber-500" />
                ))}
              </div>
              <p className="text-sm text-slate-700 italic leading-relaxed">
                « Avec le code secret OTP et la signature du client, aucun destinataire ne peut dire qu'il n'a pas reçu son colis. Les adresses sont claires, je fais plus de livraisons par jour sans stress. »
              </p>
              <div className="flex items-center gap-3 pt-2 border-t border-slate-200">
                <div className="w-10 h-10 rounded-full bg-emerald-100 text-emerald-700 font-bold flex items-center justify-center text-xs">
                  IT
                </div>
                <div>
                  <h3 className="font-bold text-xs text-slate-900">Ibrahim Touré</h3>
                  <p className="text-[11px] text-slate-500">Coursier urbain indépendant (450+ courses)</p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 7.5. Application Mobile Android (APK) & Installation Rapide */}
      <MobileAppDownloadSection />

      {/* 8. Grand CTA Final */}
      <section className="py-16 max-w-7xl mx-auto px-6 w-full">
        <div className="bg-gradient-to-r from-blue-700 to-blue-600 rounded-3xl p-8 md:p-14 text-center text-white shadow-xl space-y-6">
          <span className="inline-block bg-white/10 px-3.5 py-1 rounded-full text-xs font-bold uppercase tracking-wider">
            Passez à la vitesse supérieure
          </span>
          <h2 className="text-3xl sm:text-4xl font-extrabold tracking-tight">
            Prêt à professionnaliser vos livraisons dès aujourd'hui ?
          </h2>
          <p className="text-blue-100 text-sm max-w-2xl mx-auto">
            Rejoignez la communauté LivraLink et dites adieu aux pertes de colis et aux malentendus.
          </p>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
            <button
              onClick={() => {
                setCurrentRole('vendeur');
                setCurrentView('register');
              }}
              className="py-3.5 px-6 bg-white hover:bg-slate-50 text-blue-700 font-bold text-xs rounded-xl shadow-md transition-all active:scale-95"
            >
              Créer un compte gratuitement
            </button>
            <button
              onClick={() => {
                setCurrentRole('vendeur');
                setCurrentView('login_vendeur');
              }}
              className="py-3.5 px-6 border border-white/40 hover:bg-white/10 text-white font-bold text-xs rounded-xl transition-all active:scale-95"
            >
              Se connecter
            </button>
          </div>
        </div>
      </section>
      </main>

      {/* 9. Footer */}
      <footer className="bg-white border-t border-slate-200 py-12 px-6">
        <div className="max-w-7xl mx-auto space-y-6">
          <div className="flex flex-col md:flex-row items-center justify-between gap-6 text-xs text-slate-500">
            <div className="flex items-center gap-2">
              <span className="font-bold text-slate-900">LivraLink</span>
              <span>•</span>
              <span>© 2026 LivraLink Technologies. Tous droits réservés. Données sécurisées et chiffrées.</span>
            </div>
            <nav aria-label="Liens légaux et assistance" className="flex flex-wrap items-center gap-4">
              <a
                href="#confidentialite"
                onClick={() => setIsPrivacyModalOpen(true)}
                className="hover:text-blue-600 transition-colors"
              >
                Politique de confidentialité
              </a>
              <a
                href="#cgu"
                onClick={() => setIsPrivacyModalOpen(true)}
                className="hover:text-blue-600 transition-colors"
              >
                Conditions d'utilisation
              </a>
              <a href="#support" className="hover:text-blue-600 transition-colors">
                Support technique
              </a>
              <a href="#mentions" className="hover:text-blue-600 transition-colors">
                Mentions légales
              </a>
            </nav>
          </div>

          <div className="pt-5 border-t border-slate-100 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-[11px] text-slate-500">
            <div id="confidentialite">
              <strong className="text-slate-700 block mb-0.5">Confidentialité des données</strong>
              <span>Protection conforme au Code du Numérique en République du Bénin (Loi n° 2017-20).</span>
            </div>
            <div id="cgu">
              <strong className="text-slate-700 block mb-0.5">Conditions d'utilisation</strong>
              <button
                type="button"
                onClick={() => setIsPrivacyModalOpen(true)}
                className="text-blue-700 hover:underline font-semibold text-left"
              >
                Consulter les CGU et la politique de confidentialité
              </button>
            </div>
            <div id="support">
              <strong className="text-slate-700 block mb-0.5">Support technique</strong>
              <span>
                Assistance vendeurs et coursiers disponible via {platformConfig.emails.supportEmail} · {platformConfig.contacts.mainPhone}
              </span>
            </div>
            <div id="mentions">
              <strong className="text-slate-700 block mb-0.5">Mentions légales</strong>
              <span>{platformConfig.general.appName} – {platformConfig.general.tagline} ({platformConfig.general.country}).</span>
            </div>
          </div>
        </div>
      </footer>

      <PrivacyPolicyModal
        isOpen={isPrivacyModalOpen}
        onClose={() => setIsPrivacyModalOpen(false)}
      />
    </div>
  );
};
