import React, { useMemo, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { AuthorizedMediaImage } from '../common/AuthorizedMediaImage';
import { Header } from '../common/Header';
import { Sidebar } from '../common/Sidebar';
import { MobileBottomNav } from '../common/MobileBottomNav';
import { DeliveryOrder } from '../../types';
import { GoogleMapDelivery } from '../maps/GoogleMapDelivery';
import { GoogleMapsGroundingAssistant } from '../maps/GoogleMapsGroundingAssistant';
import { getLocationForCommune } from '../../config/maps';
import { filterVendorDeliveries } from '../../utils/deliveryIsolation';
import {
  getLiveOrderCourierPosition,
  getLiveOrderCourierTrackingStatus,
  isNonTerminalOrderStatus,
} from '../../utils/dispatchEngine';
import { notifyClientDeliveryOtp } from '../../services/emailService';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { OrderSasPayCard } from '../vendeur/OrderSasPayCard';
import {
  BadgeCheck,
  Bike,
  Check,
  Copy,
  Crosshair,
  Info,
  KeyRound,
  Lock,
  Mail,
  Map as MapIcon,
  MapPin,
  MessageCircle,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  SearchX,
  Send,
  Share2,
  Star,
  Truck,
  UserSearch,
  X,
} from 'lucide-react';

export const VendeurTracking: React.FC = () => {
  const {
    deliveries,
    selectedDelivery,
    setSelectedDelivery,
    openWhatsAppModal,
    setIsPODModalOpen,
    showToast,
    setCurrentView,
    updateDeliveryStatus,
    duplicateDeliveryOrder,
    generateNewOTP,
    privateOtps,
    fetchOrderPrivateOtp,
    firebaseUser,
    userProfile,
    isAdminAuthenticated,
    isUserMasterAdmin,
    isDirectorModeActive,
    directorTargetId,
    directorTargetName,
    openLivreurSearchModal,
    openRateLivreurModal,
    relaunchDeliveryDispatch,
    platformConfig,
  } = useApp();

  // Isolation stricte des livraisons pour le suivi vendeur (par UID uniquement)
  const merchantDeliveries = useMemo(
    () =>
      filterVendorDeliveries(deliveries, {
        userProfile,
        firebaseUserUid: firebaseUser?.uid,
        isAdminAuthenticated,
        isUserMasterAdmin,
        isDirectorModeActive,
        directorTargetId,
        directorTargetName,
      }),
    [
      deliveries,
      userProfile,
      firebaseUser?.uid,
      isAdminAuthenticated,
      isUserMasterAdmin,
      isDirectorModeActive,
      directorTargetId,
      directorTargetName,
    ]
  );

  const [activeCourseId, setActiveCourseId] = useState(
    merchantDeliveries.find((d) => d.id === selectedDelivery?.id)?.id || merchantDeliveries[0]?.id || ''
  );
  const [activeFilter, setActiveFilter] = useState<'all' | 'en_attente' | 'en_cours' | 'terminees'>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearchTerm = useDebouncedValue(searchTerm, 200);
  const [showEmailOtpBox, setShowEmailOtpBox] = useState(false);
  const [otpClientEmail, setOtpClientEmail] = useState('');
  const [sendingEmailOtp, setSendingEmailOtp] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Sync active course strictly within merchantDeliveries
  React.useEffect(() => {
    if (selectedDelivery?.id && merchantDeliveries.some((d) => d.id === selectedDelivery.id)) {
      setActiveCourseId(selectedDelivery.id);
    } else if (!merchantDeliveries.some((d) => d.id === activeCourseId)) {
      setActiveCourseId(merchantDeliveries[0]?.id || '');
    }
  }, [selectedDelivery, merchantDeliveries, activeCourseId]);

  const currentOrder = useMemo(
    () => merchantDeliveries.find((d) => d.id === activeCourseId) || merchantDeliveries[0],
    [merchantDeliveries, activeCourseId]
  );

  React.useEffect(() => {
    if (currentOrder?.id) {
      void fetchOrderPrivateOtp(currentOrder.id);
    }
  }, [currentOrder?.id, fetchOrderPrivateOtp]);

  React.useEffect(() => {
    const needsCountdown = currentOrder?.status === 'en_attente' && Boolean(currentOrder?.offerExpiresAt);
    const needsGpsClock = isNonTerminalOrderStatus(currentOrder?.status);
    if (!needsCountdown && !needsGpsClock) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), needsCountdown ? 1000 : 30000);
    return () => clearInterval(id);
  }, [currentOrder?.status, currentOrder?.offerExpiresAt]);

  const liveCourierPosition = useMemo(
    () => getLiveOrderCourierPosition(currentOrder, nowMs),
    [currentOrder, nowMs]
  );
  const liveGpsState = useMemo(
    () => getLiveOrderCourierTrackingStatus(currentOrder, nowMs),
    [currentOrder, nowMs]
  );

  // Single-pass status counters
  const { countAll, countPending, countOngoing, countCompleted } = useMemo(() => {
    let pending = 0;
    let ongoing = 0;
    let completed = 0;
    for (const d of merchantDeliveries) {
      if (d.status === 'en_attente' || d.status === 'assignee') pending += 1;
      else if (d.status === 'en_cours' || d.status === 'acceptee' || d.status === 'colis_recupere') ongoing += 1;
      else if (d.status === 'livree') completed += 1;
    }
    return {
      countAll: merchantDeliveries.length,
      countPending: pending,
      countOngoing: ongoing,
      countCompleted: completed,
    };
  }, [merchantDeliveries]);

  const filteredDeliveries = useMemo(() => {
    const q = debouncedSearchTerm.toLowerCase().trim();
    return merchantDeliveries.filter((order) => {
      if (activeFilter === 'en_attente' && !(order.status === 'en_attente' || order.status === 'assignee')) return false;
      if (activeFilter === 'en_cours' && !(order.status === 'en_cours' || order.status === 'acceptee' || order.status === 'colis_recupere')) return false;
      if (activeFilter === 'terminees' && order.status !== 'livree') return false;

      if (q) {
        return (
          order.id.toLowerCase().includes(q) ||
          order.clientName.toLowerCase().includes(q) ||
          order.clientPhone.toLowerCase().includes(q) ||
          order.dropoffLocation.commune.toLowerCase().includes(q) ||
          order.dropoffLocation.address.toLowerCase().includes(q) ||
          order.pickupLocation.commune.toLowerCase().includes(q) ||
          order.itemDescription.toLowerCase().includes(q) ||
          (order.courier && order.courier.name.toLowerCase().includes(q))
        );
      }
      return true;
    });
  }, [merchantDeliveries, activeFilter, debouncedSearchTerm]);

  const handleSelectOrder = (order: DeliveryOrder) => {
    setActiveCourseId(order.id);
    setSelectedDelivery(order);
  };

  const handleShareTrackingLink = () => {
    const cleanCode = currentOrder.id.replace('#', '');
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://livralink.oxy-dev.cc';
    const trackingUrl = `${origin}/?track=${encodeURIComponent(cleanCode)}`;
    navigator.clipboard.writeText(trackingUrl);
    showToast(`Référence de suivi copiée : ${trackingUrl}`, 'success');
  };

  const handleDirectWhatsApp = () => {
    const cleanCode = currentOrder.id.replace('#', '');
    const msg = `Bonjour ${currentOrder.clientName}, votre colis LivraLink (${currentOrder.id}) est en cours de livraison par ${currentOrder.courier?.name || 'votre coursier'}. Référence commande : ${cleanCode}.`;
    openWhatsAppModal(currentOrder.clientPhone, currentOrder.clientName, msg);
  };

  const handleRelaunch = (orderId: string) => {
    void relaunchDeliveryDispatch(orderId);
  };

  const currentOtp = (currentOrder?.id && privateOtps[currentOrder.id]) || currentOrder?.otpCode || '••••';

  const handleCopyOtp = () => {
    if (!currentOtp || currentOtp === '••••') {
      showToast('Code OTP indisponible. Cliquez sur Régénérer OTP.', 'error');
      return;
    }
    navigator.clipboard.writeText(currentOtp);
    showToast(`Code secret OTP #${currentOtp} copié !`, 'success');
  };

  const handleSendOtpWhatsApp = () => {
    if (!currentOtp || currentOtp === '••••') {
      showToast('Code OTP indisponible. Cliquez sur Régénérer OTP.', 'error');
      return;
    }
    const msg = `Bonjour *${currentOrder.clientName}*, votre colis LivraLink (${currentOrder.id}) est prêt pour la livraison. Voici votre *code secret OTP de livraison : ${currentOtp}*.\n\nImportant : veuillez communiquer ou taper ce code à 4 chiffres sur le smartphone de votre coursier à son arrivée pour valider la réception.`;
    openWhatsAppModal(currentOrder.clientPhone, currentOrder.clientName, msg);
  };

  const handleRegenerateOtp = async () => {
    if (!currentOrder) return;
    const newOtp = await generateNewOTP(currentOrder.id);
    if (newOtp) {
      showToast(`Nouveau code secret #${newOtp} généré avec succès !`, 'success');
    }
  };

  const handleSendOtpByEmail = async () => {
    if (!currentOrder) return;
    const trimmed = otpClientEmail.trim();
    if (!trimmed || !trimmed.includes('@')) {
      showToast('Veuillez saisir une adresse e-mail client valide.', 'error');
      return;
    }
    setSendingEmailOtp(true);
    try {
      const res = await notifyClientDeliveryOtp({
        orderId: currentOrder.id,
        clientEmail: trimmed,
        clientName: currentOrder.clientName,
      });
      if (res.success) {
        showToast(res.message || `Code OTP envoyé par e-mail à ${trimmed}`, 'success');
        setOtpClientEmail('');
        setShowEmailOtpBox(false);
      } else {
        showToast(res.message || 'Échec de l’envoi du code OTP par e-mail.', 'error');
      }
    } finally {
      setSendingEmailOtp(false);
    }
  };

  return (
    <div className="flex h-full min-h-[100dvh] md:h-screen overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-['Plus_Jakarta_Sans']">
      {/* Sidebar Desktop */}
      <Sidebar />

      {/* Main Content Wrapper */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#faf8ff] dark:bg-slate-950">
        {/* Top Header */}
        <Header
          title="Mes Livraisons"
          subtitle="Suivi en direct et gestion des colis"
          showReturn
        />

        {/* Scrollable Canvas */}
        <main className="flex-1 overflow-y-auto custom-scrollbar p-3.5 sm:p-5 md:p-8 space-y-6 pb-28 md:pb-12 max-w-7xl mx-auto w-full">
          {/* Header Action Bar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs">
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-2">
                <span className="p-2 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 inline-flex">
                  <Truck className="w-5 h-5" />
                </span>
                <div>
                  <h1 className="text-lg font-bold text-slate-900 dark:text-white">Suivi des Livraisons</h1>
                  <p className="text-xs text-slate-500 dark:text-slate-400">État d&apos;acheminement et preuves POD</p>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCurrentView('vendeur_new_delivery')}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-xl shadow-md transition-all flex items-center gap-1.5 active:scale-95"
              >
                <Plus className="w-4 h-4" />
                <span>Nouvelle livraison</span>
              </button>
            </div>
          </div>

          {/* Active Order Focus Banner */}
          {currentOrder && (
            <section className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-6">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-slate-100 dark:border-slate-800">
                <div className="flex items-center gap-3.5">
                  <div className="w-12 h-12 rounded-2xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                    <Bike className="w-6 h-6" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-lg font-extrabold text-slate-900 dark:text-white">Colis {currentOrder.id}</h3>
                      <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${
                        currentOrder.status === 'livree' ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' :
                        currentOrder.status === 'en_cours' ? 'bg-blue-100 dark:bg-blue-900/60 text-blue-800 dark:text-blue-300 animate-pulse' :
                        currentOrder.status === 'retourne_vendeur' ? 'bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200' :
                        currentOrder.status === 'echec' ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300' : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                      }`}>
                        {currentOrder.status === 'livree' ? 'Livrée avec succès' :
                         currentOrder.status === 'en_cours' ? 'En cours d\'acheminement' :
                         currentOrder.status === 'colis_recupere' ? 'Colis récupéré' :
                         currentOrder.status === 'acceptee' ? 'Acceptée par coursier' :
                         currentOrder.status === 'retourne_vendeur' ? 'Retourné au vendeur' :
                         currentOrder.status === 'echec' ? 'Incident / Échec' : 'En attente coursier'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Client : <strong className="text-slate-900 dark:text-white">{currentOrder.clientName}</strong> • Tél : {currentOrder.clientPhone} • Montant COD :{' '}
                      <strong className="text-emerald-700 dark:text-emerald-400 font-bold">{currentOrder.itemValueCOD.toLocaleString('fr-FR')} FCFA</strong> ({currentOrder.itemDescription})
                    </p>
                    {currentOrder.status === 'retourne_vendeur' && currentOrder.returnProof && (
                      <div className="mt-2 p-2.5 rounded-xl bg-purple-50 dark:bg-purple-950/40 border border-purple-200 dark:border-purple-800/60 text-[11px] text-purple-900 dark:text-purple-100">
                        <span className="font-extrabold">Preuve de retour vendeur : </span>
                        remis à <strong>{currentOrder.returnProof.receivedByName}</strong> par{' '}
                        <strong>{currentOrder.returnProof.returnedByCourierName}</strong> le{' '}
                        {new Date(currentOrder.returnProof.returnedAt).toLocaleString('fr-FR')}
                        {currentOrder.returnProof.returnReason ? ` • Motif : ${currentOrder.returnProof.returnReason}` : ''}
                        {currentOrder.returnProof.note ? ` • Note : ${currentOrder.returnProof.note}` : ''}
                      </div>
                    )}
                    <OrderSasPayCard order={currentOrder} />
                  </div>
                </div>

                {/* Actions for current order (Mobile Touch Friendly) */}
                <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
                  <button
                    type="button"
                    onClick={handleShareTrackingLink}
                    className="min-h-[44px] flex-1 sm:flex-initial px-3.5 py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors active:scale-95"
                  >
                    <Share2 className="w-4 h-4" />
                    <span>Lien suivi</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDirectWhatsApp}
                    className="min-h-[44px] flex-1 sm:flex-initial px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 shadow-xs transition-all active:scale-95"
                  >
                    <MessageCircle className="w-4 h-4" />
                    <span>WhatsApp</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => duplicateDeliveryOrder(currentOrder.id)}
                    className="min-h-[44px] flex-1 sm:flex-initial px-3.5 py-2 bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors active:scale-95 cursor-pointer"
                    title="Créer une nouvelle course à partir de celle-ci"
                  >
                    <Copy className="w-4 h-4" />
                    <span>Dupliquer</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedDelivery(currentOrder);
                      setIsPODModalOpen(true);
                    }}
                    className="min-h-[44px] w-full sm:w-auto px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 shadow-xs transition-all active:scale-95"
                  >
                    <BadgeCheck className="w-4 h-4" />
                    <span>Preuve POD</span>
                  </button>
                </div>
              </div>

              {/* Seller Read-Only Tracking Status Info Banner */}
              <div className="p-3.5 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2.5 text-xs">
                <div className="flex items-center gap-2 text-slate-700 dark:text-slate-200 font-bold">
                  <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                  <span>Suivi en lecture seule — les étapes sont validées par le livreur assigné.</span>
                </div>
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="px-2.5 py-1 rounded-lg bg-blue-100/70 dark:bg-blue-900/40 text-blue-800 dark:text-blue-300 font-semibold flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping"></span>
                    Mises à jour en direct
                  </span>
                </div>
              </div>

              {/* Carte Gestion Code OTP Vendeur -> Client (Sécurité POD Obligatoire) */}
              <div className="p-4 sm:p-5 rounded-2xl bg-gradient-to-r from-blue-900 via-indigo-900 to-slate-900 text-white shadow-lg space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-white/10">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-xl bg-blue-500/20 text-blue-400 flex items-center justify-center shrink-0 border border-blue-400/30">
                      <KeyRound className="w-5 h-5" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h4 className="font-extrabold text-sm text-white">Code Secret OTP Client</h4>
                        <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-[10px] font-bold border border-emerald-400/30">
                          Preuve Obligatoire n°1
                        </span>
                      </div>
                      <p className="text-xs text-slate-300 mt-0.5">
                        Transmettez ce code à <strong>{currentOrder.clientName}</strong> pour valider la remise.
                      </p>
                    </div>
                  </div>

                  {/* Secret OTP Display */}
                  <div className="flex items-center gap-2 bg-black/40 px-4 py-2 rounded-2xl border border-white/15 self-start sm:self-auto">
                    <span className="text-xs text-slate-400 font-medium">Code secret :</span>
                    <span className="font-mono text-2xl font-black text-amber-400 tracking-widest">
                      {currentOtp}
                    </span>
                  </div>
                </div>

                {/* OTP Actions for Seller */}
                <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
                  <div className="text-[11px] text-slate-300 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>Code requis pour valider la remise du colis.</span>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={handleCopyOtp}
                      className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-all flex items-center gap-1 active:scale-95 cursor-pointer border border-white/10"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copier code</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleRegenerateOtp}
                      className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-amber-300 text-xs font-bold transition-all flex items-center gap-1 active:scale-95 cursor-pointer border border-amber-400/20"
                      title="Générer un nouveau code secret 4 chiffres"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Régénérer OTP</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setShowEmailOtpBox((prev) => !prev)}
                      className="px-3 py-1.5 rounded-xl bg-blue-600/80 hover:bg-blue-500 text-white text-xs font-bold transition-all flex items-center gap-1 active:scale-95 cursor-pointer border border-blue-400/30"
                    >
                      <Mail className="w-3.5 h-3.5" />
                      <span>Envoyer OTP par E-mail</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleSendOtpWhatsApp}
                      className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-md shadow-emerald-600/30 transition-all flex items-center gap-1.5 active:scale-95 cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>Envoyer au client via WhatsApp</span>
                    </button>
                  </div>
                </div>

                {showEmailOtpBox && (
                  <div className="pt-3 mt-1 border-t border-white/10 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                    <input
                      type="email"
                      value={otpClientEmail}
                      onChange={(e) => setOtpClientEmail(e.target.value)}
                      placeholder="Adresse e-mail du destinataire (ex: client@exemple.com)"
                      className="flex-1 px-3 py-2 rounded-xl bg-black/30 border border-white/20 text-white placeholder-slate-400 text-xs outline-none focus:border-blue-400"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={sendingEmailOtp}
                        onClick={() => void handleSendOtpByEmail()}
                        className="px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-bold transition-all cursor-pointer"
                      >
                        {sendingEmailOtp ? 'Envoi...' : 'Confirmer envoi'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowEmailOtpBox(false)}
                        className="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-slate-200 text-xs font-bold transition-all cursor-pointer"
                      >
                        Annuler
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Certificat de Livraison POD (affiché si la course est livrée) */}
              {currentOrder.status === 'livree' && currentOrder.podData && (
                <div className="p-5 rounded-3xl bg-gradient-to-r from-emerald-50 via-teal-50 to-blue-50 dark:from-emerald-950/40 dark:via-teal-950/30 dark:to-blue-950/30 border-2 border-emerald-300 dark:border-emerald-800/70 shadow-sm space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-emerald-200 dark:border-emerald-800/60">
                    <div className="flex items-center gap-2.5">
                      <span className="w-9 h-9 rounded-2xl bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-xs">
                        <BadgeCheck className="w-5 h-5" />
                      </span>
                      <div>
                        <h4 className="font-black text-slate-900 dark:text-white text-sm flex items-center gap-2 flex-wrap">
                          <span>Certificat de Livraison POD Validé</span>
                          <span className="px-2 py-0.5 rounded-full bg-emerald-200 dark:bg-emerald-900/70 text-emerald-900 dark:text-emerald-200 text-[10px] font-extrabold">
                            2/2 Preuves Conformes
                          </span>
                        </h4>
                        <p className="text-xs text-slate-600 dark:text-slate-300">
                          Horodatage de remise certifiée : <strong>{currentOrder.podData.validatedAt || '12:04'}</strong>
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* The 2 proofs displayed side by side */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {/* Proof 1: OTP */}
                    <div className="p-3.5 rounded-2xl bg-white dark:bg-slate-900 border border-emerald-200 dark:border-emerald-800/60 shadow-2xs space-y-2">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-100">
                        <span className="w-5 h-5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 flex items-center justify-center">
                          <Check className="w-3 h-3" />
                        </span>
                        <span>1. Code Secret OTP</span>
                      </div>
                      <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-150 dark:border-slate-700 text-center">
                        <span className="text-[10px] text-slate-400 dark:text-slate-500 block font-medium">Code tapé par le client</span>
                        <span className="font-mono text-xl font-black text-emerald-700 dark:text-emerald-400">
                          #{currentOrder.podData.otpCode || currentOrder.podData.code || currentOtp}
                        </span>
                      </div>
                      <p className="text-[10px] text-emerald-800 dark:text-emerald-300 font-semibold text-center">
                        Code client validé avec succès
                      </p>
                    </div>

                    {/* Proof 2: Tactile signature & Signer Name */}
                    <div className="p-3.5 rounded-2xl bg-white dark:bg-slate-900 border border-emerald-200 dark:border-emerald-800/60 shadow-2xs space-y-2">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-100">
                        <span className="w-5 h-5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 flex items-center justify-center">
                          <Check className="w-3 h-3" />
                        </span>
                        <span>2. Signature &amp; Nom</span>
                      </div>
                      <div className="h-24 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex flex-col items-center justify-center p-2">
                        {currentOrder.podData.signatureDataUrl ? (
                          <AuthorizedMediaImage
                            src={currentOrder.podData.signatureDataUrl}
                            alt="Signature tactile"
                            className="max-h-14 object-contain bg-white rounded px-1"
                          />
                        ) : (
                          <span className="text-xs text-blue-700 dark:text-blue-400 font-serif italic font-bold">
                            Signature certifiée
                          </span>
                        )}
                        <span className="text-[11px] font-bold text-slate-800 dark:text-slate-100 mt-1 truncate max-w-full">
                          {currentOrder.podData.signedByName || currentOrder.clientName}
                        </span>
                      </div>
                      <p className="text-[10px] text-slate-500 dark:text-slate-400 text-center">
                        Signé sur écran tactile du livreur
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {/* Tracé Google Maps Bénin en direct */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-700 dark:text-slate-200">
                  <span className="flex items-center gap-1.5 text-blue-700 dark:text-blue-400">
                    <span>
                      Trajet Google Maps &amp; Tarification ({currentOrder.pricingSnapshot?.pricePerKmFCFA ?? platformConfig.pricing.pricePerKmFCFA} {platformConfig.general.currency}/km)
                    </span>
                  </span>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${
                        liveGpsState === 'live'
                          ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                          : liveGpsState === 'stale'
                          ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                          : liveGpsState === 'awaiting_signal'
                          ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {liveGpsState === 'live'
                        ? 'GPS livreur en direct'
                        : liveGpsState === 'stale'
                        ? 'Signal GPS ancien'
                        : liveGpsState === 'awaiting_signal'
                        ? 'Signal GPS en attente'
                        : liveGpsState === 'terminal'
                        ? 'Suivi terminé'
                        : 'En attente d’attribution'}
                    </span>
                    <span className="text-slate-500 dark:text-slate-400">
                      {currentOrder.pickupLocation.commune} → {currentOrder.dropoffLocation.commune}
                    </span>
                  </div>
                </div>
                <GoogleMapDelivery
                  origin={
                    currentOrder.pickupLocation?.coordinates
                      ? { lat: currentOrder.pickupLocation.coordinates[0], lng: currentOrder.pickupLocation.coordinates[1] }
                      : getLocationForCommune(currentOrder.pickupLocation?.commune || 'Cotonou - Haie Vive')
                  }
                  destination={
                    currentOrder.dropoffLocation?.coordinates
                      ? { lat: currentOrder.dropoffLocation.coordinates[0], lng: currentOrder.dropoffLocation.coordinates[1] }
                      : getLocationForCommune(currentOrder.dropoffLocation?.commune || 'Cotonou - Cadjehoun')
                  }
                  originLabel={`Boutique: ${currentOrder.pickupLocation.name}`}
                  destinationLabel={`Client: ${currentOrder.clientName}`}
                  courierPosition={liveCourierPosition}
                  courierName={currentOrder.courier?.name || 'Livreur Partenaire'}
                  heightClass="h-[280px]"
                />
                <GoogleMapsGroundingAssistant
                  title="Vérifier les repères de destination (Google Maps IA)"
                  initialQuery={`${currentOrder.dropoffLocation.address || currentOrder.dropoffLocation.name}, ${currentOrder.dropoffLocation.commune}`}
                  commune={currentOrder.dropoffLocation.commune}
                  coordinates={
                    currentOrder.dropoffLocation?.coordinates
                      ? {
                          lat: currentOrder.dropoffLocation.coordinates[0],
                          lng: currentOrder.dropoffLocation.coordinates[1],
                        }
                      : getLocationForCommune(currentOrder.dropoffLocation?.commune || 'Cotonou - Cadjehoun')
                  }
                  context="dropoff"
                  defaultCollapsed={true}
                  compact={true}
                  quickSuggestions={[
                    {
                      label: 'Repères destination',
                      query: `${currentOrder.dropoffLocation.address || currentOrder.dropoffLocation.name}, ${currentOrder.dropoffLocation.commune}`,
                      context: 'dropoff',
                      commune: currentOrder.dropoffLocation.commune,
                    },
                    {
                      label: 'Repères collecte',
                      query: `${currentOrder.pickupLocation.name}, ${currentOrder.pickupLocation.address || currentOrder.pickupLocation.commune}`,
                      context: 'pickup',
                      commune: currentOrder.pickupLocation.commune,
                    },
                  ]}
                />
              </div>

              {/* Steps and Courier Details */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* 6 Steps Timeline (7 cols) */}
                <div className="lg:col-span-7 space-y-4">
                  <h4 className="font-bold text-xs uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    Étapes d&apos;acheminement certifiées
                  </h4>
                  <div className="relative pl-6 space-y-5 border-l-2 border-slate-200 dark:border-slate-700 ml-2 text-xs">
                    {currentOrder.timeline.map((step) => (
                      <div key={step.id} className="relative">
                        {step.status === 'completed' && (
                          <span className="absolute -left-[31px] top-0 w-5 h-5 rounded-full bg-emerald-500 text-white flex items-center justify-center text-[11px] shadow-xs">
                            <Check className="w-3 h-3 stroke-[3]" />
                          </span>
                        )}
                        {step.status === 'failed' && (
                          <span className="absolute -left-[31px] top-0 w-5 h-5 rounded-full bg-red-600 text-white flex items-center justify-center text-[11px] shadow-xs ring-4 ring-red-100 dark:ring-red-900/50">
                            <X className="w-3 h-3 stroke-[3]" />
                          </span>
                        )}
                        {step.status === 'active' && (
                          <span className="absolute -left-[31px] top-0 w-5 h-5 rounded-full bg-blue-600 text-white flex items-center justify-center text-[11px] ring-4 ring-blue-100 dark:ring-blue-900/50 animate-pulse">
                            {step.stepNumber}
                          </span>
                        )}
                        {step.status === 'pending' && (
                          <span className="absolute -left-[31px] top-0 w-5 h-5 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400 flex items-center justify-center text-[11px] font-bold">
                            {step.stepNumber}
                          </span>
                        )}
                        <div className="flex items-baseline justify-between">
                          <span className={`font-bold ${step.status === 'failed' ? 'text-red-700 dark:text-red-400 text-sm' : step.status === 'active' ? 'text-blue-700 dark:text-blue-400 text-sm' : step.status === 'completed' ? 'text-slate-900 dark:text-white font-semibold' : 'text-slate-400 dark:text-slate-500'}`}>
                            {step.title}
                          </span>
                          {step.timestamp && (
                            <span className="text-[10px] text-slate-400 dark:text-slate-500 font-mono">{step.timestamp}</span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{step.description}</p>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Courier & Location (5 cols) */}
                <div className="lg:col-span-5 space-y-4">
                  {currentOrder.courier ? (
                    <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] uppercase font-bold text-slate-400 dark:text-slate-500 tracking-wider">Coursier assigné</span>
                        <span className="px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 text-[10px] font-bold">
                          {currentOrder.courier.status === 'en_course' ? 'En livraison' : 'Disponible'}
                        </span>
                      </div>

                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-full bg-blue-600 text-white font-bold flex items-center justify-center text-sm shadow-xs">
                          {currentOrder.courier.avatarInitials}
                        </div>
                        <div>
                          <div className="font-bold text-slate-900 dark:text-white text-xs">{currentOrder.courier.name}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">{currentOrder.courier.vehicle} • {currentOrder.courier.phone}</div>
                        </div>
                      </div>

                      <div className="pt-2 border-t border-slate-200/60 dark:border-slate-700/60 grid grid-cols-2 gap-2 text-center text-xs">
                        <div className="p-2 bg-white dark:bg-slate-900 rounded-xl border border-slate-100 dark:border-slate-700">
                          <span className="text-[10px] text-slate-400 dark:text-slate-500 block">Note globale</span>
                          <strong className="text-amber-600 dark:text-amber-400 inline-flex items-center justify-center gap-0.5">
                            <Star className="w-3.5 h-3.5 fill-amber-500 text-amber-500" />
                            <span>{currentOrder.courier.rating?.toFixed(1) || '5.0'}</span>
                          </strong>
                        </div>
                        <div className="p-2 bg-white dark:bg-slate-900 rounded-xl border border-slate-100 dark:border-slate-700">
                          <span className="text-[10px] text-slate-400 dark:text-slate-500 block">Courses réussies</span>
                          <strong className="text-slate-900 dark:text-white">{currentOrder.courier.totalDeliveries}+</strong>
                        </div>
                      </div>

                      {/* Évaluation / Notation du livreur pour cette course */}
                      {currentOrder.status === 'livree' && (
                        <div className="pt-2 border-t border-slate-200/60 dark:border-slate-700/60 space-y-2">
                          {currentOrder.courierRating ? (
                            <div className="p-3 bg-amber-50 dark:bg-amber-950/40 rounded-xl border border-amber-200 dark:border-amber-800/60 text-xs space-y-1">
                              <div className="flex items-center justify-between">
                                <span className="font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1">
                                  <Star className="w-3.5 h-3.5 fill-amber-500 text-amber-500" />
                                  <span>Votre avis enregistré :</span>
                                  <strong className="text-amber-700 dark:text-amber-300">{currentOrder.courierRating.rating}/5</strong>
                                </span>
                                <button
                                  type="button"
                                  onClick={() => openRateLivreurModal(currentOrder)}
                                  className="text-[11px] font-bold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                                >
                                  Modifier
                                </button>
                              </div>
                              {currentOrder.courierRating.comment && (
                                <p className="text-[11px] text-slate-600 dark:text-slate-300 italic">
                                  « {currentOrder.courierRating.comment} »
                                </p>
                              )}
                              {currentOrder.courierRating.tags && currentOrder.courierRating.tags.length > 0 && (
                                <div className="flex flex-wrap gap-1 pt-1">
                                  {currentOrder.courierRating.tags.map((tag) => (
                                    <span key={tag} className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/60 text-amber-900 dark:text-amber-200 font-medium">
                                      {tag}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => openRateLivreurModal(currentOrder)}
                              className="w-full py-2.5 px-3 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-white font-bold text-xs rounded-xl shadow-xs transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                            >
                              <Star className="w-4 h-4" />
                              <span>Noter le livreur</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ) : (
                    (() => {
                      const isOpenBroadcast =
                        currentOrder.dispatchState === 'open' ||
                        (currentOrder.dispatchMode === 'open' && !currentOrder.targetCourierId);
                      const isExhausted =
                        !isOpenBroadcast &&
                        (currentOrder.dispatchState === 'exhausted' ||
                          (!currentOrder.targetCourierId && currentOrder.dispatchState !== 'searching'));
                      const isSearching =
                        !isOpenBroadcast && currentOrder.dispatchState === 'searching' && !currentOrder.targetCourierId;
                      const expMs = typeof currentOrder.offerExpiresAt === 'number'
                        ? currentOrder.offerExpiresAt
                        : currentOrder.offerExpiresAt
                        ? Date.parse(String(currentOrder.offerExpiresAt))
                        : NaN;
                      const remainingSeconds = Number.isFinite(expMs) ? Math.max(0, Math.ceil((expMs - nowMs) / 1000)) : null;

                      if (isOpenBroadcast) {
                        return (
                          <div className="p-4 rounded-2xl bg-emerald-50/80 dark:bg-emerald-950/30 border-2 border-emerald-300 dark:border-emerald-800 space-y-3 shadow-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[10px] uppercase font-bold text-emerald-900 dark:text-emerald-300 tracking-wider flex items-center gap-1.5">
                                <Radio className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 animate-pulse" />
                                <span>Diffusion ouverte à tous</span>
                              </span>
                              <span className="px-2 py-0.5 rounded-full bg-emerald-200 dark:bg-emerald-900/70 text-emerald-950 dark:text-emerald-100 text-[10px] font-black">
                                En attente
                              </span>
                            </div>

                            <p className="text-xs font-bold text-slate-900 dark:text-white">
                              Diffusion ouverte à tous les livreurs vérifiés en ligne.
                            </p>
                            <p className="text-[11px] text-slate-600 dark:text-slate-300 bg-white/80 dark:bg-slate-900/70 p-2.5 rounded-xl border border-emerald-200 dark:border-emerald-900 leading-relaxed">
                              Le premier livreur vérifié qui accepte prend immédiatement la course en charge.
                            </p>

                            <div className="pt-1 flex flex-col gap-2">
                              <button
                                type="button"
                                onClick={() => handleRelaunch(currentOrder.id)}
                                className="w-full py-2.5 px-3 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl shadow-xs transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                              >
                                <RefreshCw className="w-3.5 h-3.5" />
                                <span>Relancer la notification</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => openLivreurSearchModal(currentOrder.id)}
                                className="w-full py-2 px-3 bg-white dark:bg-slate-900 hover:bg-slate-50 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 font-bold text-xs rounded-xl transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                              >
                                <UserSearch className="w-3.5 h-3.5" />
                                <span>Assigner manuellement</span>
                              </button>
                            </div>
                          </div>
                        );
                      }

                      if (isExhausted) {
                        return (
                          <div className="p-4 rounded-2xl bg-red-50/80 dark:bg-red-950/30 border-2 border-red-300 dark:border-red-800 space-y-3 shadow-xs">
                            <div className="flex items-center justify-between">
                              <span className="text-[10px] uppercase font-bold text-red-900 dark:text-red-300 tracking-wider flex items-center gap-1.5">
                                <span className="w-2 h-2 rounded-full bg-red-500"></span>
                                <span>Recherche épuisée</span>
                              </span>
                              <span className="px-2 py-0.5 rounded-full bg-red-200 dark:bg-red-900/70 text-red-950 dark:text-red-100 text-[10px] font-black">
                                Aucun livreur disponible
                              </span>
                            </div>

                            <p className="text-xs font-bold text-slate-900 dark:text-white">
                              Aucun livreur actif et disponible trouvé pour le moment.
                            </p>
                            <p className="text-[11px] text-slate-600 dark:text-slate-300 bg-white/80 dark:bg-slate-900/70 p-2.5 rounded-xl border border-red-200 dark:border-red-900 leading-relaxed">
                              Commande conservée en attente. Relancez la recherche ou assignez un livreur.
                            </p>

                            <div className="pt-1 flex flex-col gap-2">
                              <button
                                type="button"
                                onClick={() => handleRelaunch(currentOrder.id)}
                                className="w-full py-2.5 px-3 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-xl shadow-xs transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                              >
                                <RefreshCw className="w-3.5 h-3.5" />
                                <span>Relancer la recherche</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => openLivreurSearchModal(currentOrder.id)}
                                className="w-full py-2 px-3 bg-white dark:bg-slate-900 hover:bg-slate-50 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 font-bold text-xs rounded-xl transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                              >
                                <UserSearch className="w-3.5 h-3.5" />
                                <span>Assigner manuellement</span>
                              </button>
                            </div>
                          </div>
                        );
                      }

                      if (isSearching) {
                        return (
                          <div className="p-4 rounded-2xl bg-blue-50/80 dark:bg-blue-950/30 border-2 border-blue-300 dark:border-blue-800 space-y-3 shadow-xs">
                            <div className="flex items-center justify-between">
                              <span className="text-[10px] uppercase font-bold text-blue-900 dark:text-blue-300 tracking-wider flex items-center gap-1.5">
                                <span className="w-2 h-2 rounded-full bg-blue-500 animate-ping"></span>
                                <span>Analyse GPS en cours</span>
                              </span>
                            </div>
                            <p className="text-xs font-bold text-slate-900 dark:text-white">
                              Recherche du livreur le plus proche...
                            </p>
                          </div>
                        );
                      }

                      return (
                        <div className="p-4 rounded-2xl bg-amber-50/90 dark:bg-amber-950/30 border-2 border-amber-300 dark:border-amber-800 space-y-3 shadow-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[10px] uppercase font-bold text-amber-900 dark:text-amber-300 tracking-wider flex items-center gap-1.5">
                              <span className="w-2 h-2 rounded-full bg-amber-500 animate-ping"></span>
                              <span>Proposition en cours (Tour #{currentOrder.offerAttempt || 1})</span>
                            </span>
                            <span className="px-2 py-0.5 rounded-full bg-amber-200 dark:bg-amber-900/70 text-amber-950 dark:text-amber-100 text-[10px] font-black">
                              {remainingSeconds !== null ? `${remainingSeconds}s restantes` : 'Ciblée GPS'}
                            </span>
                          </div>

                          <div className="flex items-center gap-3">
                            <div className="w-10 h-10 rounded-full bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200 font-black flex items-center justify-center text-sm shadow-xs border border-amber-200 dark:border-amber-700">
                              <Crosshair className="w-5 h-5" />
                            </div>
                            <div>
                              <div className="font-bold text-slate-900 dark:text-white text-xs flex items-center gap-1.5 flex-wrap">
                                <span>Proposé à : {currentOrder.targetCourierName || 'Coursier le plus proche'}</span>
                                {currentOrder.targetIsPreferred && (
                                  <span className="px-1.5 py-0.5 rounded bg-amber-200 dark:bg-amber-900/70 text-amber-950 dark:text-amber-100 text-[10px] font-bold inline-flex items-center gap-0.5">
                                    <Star className="w-2.5 h-2.5 fill-amber-700 text-amber-700 dark:fill-amber-300 dark:text-amber-300" />
                                    <span>Préféré</span>
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-amber-800 dark:text-amber-300 font-medium">
                                {typeof currentOrder.targetCourierDistanceKm === 'number'
                                  ? `À ${currentOrder.targetCourierDistanceKm} km du point de collecte`
                                  : 'Sélectionné par proximité GPS'}
                              </div>
                            </div>
                          </div>

                          <p className="text-[11px] text-slate-600 dark:text-slate-300 bg-white/80 dark:bg-slate-900/70 p-2.5 rounded-xl border border-amber-200 dark:border-amber-900 leading-relaxed">
                            Bascule automatique au livreur suivant en cas de refus ou d&apos;expiration.
                          </p>

                          <div className="pt-1 flex flex-col gap-2">
                            <button
                              type="button"
                              onClick={() => handleRelaunch(currentOrder.id)}
                              className="w-full py-2 px-3 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-xl shadow-xs transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                            >
                              <RefreshCw className="w-3.5 h-3.5" />
                              <span>Relancer la recherche</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => openLivreurSearchModal(currentOrder.id)}
                              className="w-full py-2 px-3 bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs rounded-xl shadow-xs transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                            >
                              <UserSearch className="w-3.5 h-3.5" />
                              <span>Rechercher &amp; Assigner un livreur</span>
                            </button>
                          </div>
                        </div>
                      );
                    })()
                  )}

                  {/* Destination Info */}
                  <div className="p-4 rounded-2xl bg-blue-50/60 dark:bg-blue-950/30 border border-blue-100 dark:border-blue-900/60 space-y-2 text-xs">
                    <div className="flex items-center gap-1.5 text-blue-900 dark:text-blue-200 font-bold">
                      <MapPin className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                      <span>Lieu de livraison : {currentOrder.dropoffLocation.name}</span>
                    </div>
                    <p className="text-[11px] text-slate-600 dark:text-slate-300">
                      {currentOrder.dropoffLocation.address}, {currentOrder.dropoffLocation.commune}
                    </p>
                    {currentOrder.dropoffLocation.details && (
                      <p className="text-[10px] text-blue-800 dark:text-blue-200 bg-white/70 dark:bg-slate-900/60 p-2 rounded-lg border border-blue-100 dark:border-blue-900/60">
                        Repère : {currentOrder.dropoffLocation.details}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* All Deliveries Table with Filter & Search */}
          <section className="bg-white dark:bg-slate-900 p-5 sm:p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-5">
            {/* Header: Title and Status Filter Buttons */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div>
                <h3 className="font-extrabold text-slate-900 dark:text-white text-base sm:text-lg flex items-center gap-2">
                  <span>Toutes vos expéditions</span>
                  <span className="px-2.5 py-0.5 rounded-full bg-blue-100 dark:bg-blue-900/60 text-blue-800 dark:text-blue-200 text-xs font-bold font-mono">
                    {filteredDeliveries.length} / {merchantDeliveries.length}
                  </span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Filtrez et suivez vos livraisons en direct.
                </p>
              </div>

              {/* Status Filter Tabs (Demandés : En attente, En cours, Terminées) */}
              <div className="flex items-center gap-1.5 p-1 bg-slate-100 dark:bg-slate-800/80 rounded-2xl text-xs font-semibold overflow-x-auto no-scrollbar border border-slate-200/60 dark:border-slate-700/60">
                <button
                  type="button"
                  onClick={() => setActiveFilter('all')}
                  className={`px-3 py-1.5 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shrink-0 ${
                    activeFilter === 'all'
                      ? 'bg-white dark:bg-slate-900 text-blue-700 dark:text-blue-400 shadow-xs font-bold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <span>Toutes</span>
                  <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-slate-200 dark:bg-slate-700 font-mono">
                    {countAll}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveFilter('en_attente')}
                  className={`px-3 py-1.5 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shrink-0 ${
                    activeFilter === 'en_attente'
                      ? 'bg-amber-500 text-white shadow-xs font-bold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <span className="w-2 h-2 rounded-full bg-amber-400"></span>
                  <span>En attente</span>
                  <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                    activeFilter === 'en_attente' ? 'bg-amber-600 text-white' : 'bg-slate-200 dark:bg-slate-700'
                  }`}>
                    {countPending}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveFilter('en_cours')}
                  className={`px-3 py-1.5 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shrink-0 ${
                    activeFilter === 'en_cours'
                      ? 'bg-blue-600 text-white shadow-xs font-bold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <span className="w-2 h-2 rounded-full bg-blue-300 animate-pulse"></span>
                  <span>En cours</span>
                  <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                    activeFilter === 'en_cours' ? 'bg-blue-700 text-white' : 'bg-slate-200 dark:bg-slate-700'
                  }`}>
                    {countOngoing}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveFilter('terminees')}
                  className={`px-3 py-1.5 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shrink-0 ${
                    activeFilter === 'terminees'
                      ? 'bg-emerald-600 text-white shadow-xs font-bold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <span className="w-2 h-2 rounded-full bg-emerald-400"></span>
                  <span>Terminées</span>
                  <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                    activeFilter === 'terminees' ? 'bg-emerald-700 text-white' : 'bg-slate-200 dark:bg-slate-700'
                  }`}>
                    {countCompleted}
                  </span>
                </button>
              </div>
            </div>

            {/* Dedicated Search Bar Input with Quick Clear and Stats */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <div className="relative flex-1">
                <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Rechercher par N° commande (#LL-...), client, téléphone, commune, livreur..."
                  className="w-full pl-10 pr-10 py-2.5 bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-2xl text-xs sm:text-sm text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition-all shadow-2xs"
                />
                {searchTerm && (
                  <button
                    type="button"
                    onClick={() => setSearchTerm('')}
                    className="absolute right-3 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full bg-slate-200 hover:bg-slate-300 dark:bg-slate-700 text-slate-600 dark:text-slate-300 flex items-center justify-center text-xs transition-colors cursor-pointer"
                    title="Effacer la recherche"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>

              {(searchTerm || activeFilter !== 'all') && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchTerm('');
                    setActiveFilter('all');
                  }}
                  className="px-3.5 py-2.5 rounded-2xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 text-xs font-bold flex items-center justify-center gap-1.5 transition-all shrink-0 cursor-pointer border border-slate-200/80 dark:border-slate-700"
                  title="Réinitialiser tous les filtres"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Réinitialiser</span>
                </button>
              )}
            </div>

            {/* Empty State when no orders match filter or search */}
            {filteredDeliveries.length === 0 && (
              <div className="py-12 px-4 text-center bg-slate-50/80 dark:bg-slate-800/40 rounded-2xl border border-dashed border-slate-200 dark:border-slate-700 space-y-3">
                <div className="w-12 h-12 mx-auto rounded-2xl bg-blue-50 dark:bg-blue-900/40 text-blue-600 dark:text-blue-400 flex items-center justify-center">
                  <SearchX className="w-6 h-6" />
                </div>
                <h4 className="font-bold text-slate-800 dark:text-slate-200 text-sm">
                  Aucune commande ne correspond à vos critères
                </h4>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                  {searchTerm
                    ? `Aucun résultat pour "${searchTerm}" dans le filtre sélectionné (${
                        activeFilter === 'all'
                          ? 'Toutes'
                          : activeFilter === 'en_attente'
                          ? 'En attente'
                          : activeFilter === 'en_cours'
                          ? 'En cours'
                          : 'Terminées'
                      }).`
                    : `Aucune expédition n'est actuellement dans le statut sélectionné.`}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setSearchTerm('');
                    setActiveFilter('all');
                  }}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold transition-all shadow-xs cursor-pointer inline-flex items-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Voir toutes les expéditions</span>
                </button>
              </div>
            )}

            {/* Mobile Cards View (Smartphones) */}
            <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800 p-3 space-y-3">
              {filteredDeliveries.map((order) => {
                const isSelected = order.id === activeCourseId;
                return (
                  <article
                    key={order.id}
                    onClick={() => handleSelectOrder(order)}
                    className={`p-4 rounded-2xl border transition-all cursor-pointer space-y-3 ${
                      isSelected
                        ? 'bg-blue-50/90 dark:bg-blue-950/40 border-blue-400 dark:border-blue-700 shadow-sm ring-1 ring-blue-300 dark:ring-blue-800'
                        : 'bg-white dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600 shadow-2xs'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono font-bold text-blue-700 dark:text-blue-300 text-xs px-2 py-0.5 bg-blue-100/70 dark:bg-blue-950/60 rounded-md shrink-0">
                          {order.id}
                        </span>
                        {isSelected && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-blue-600 text-white shrink-0">
                            Actif
                          </span>
                        )}
                      </div>
                      <span className={`px-2.5 py-1 rounded-full text-[10px] font-bold shrink-0 ${
                        order.status === 'livree' ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' :
                        order.status === 'en_cours' ? 'bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 animate-pulse' :
                        order.status === 'retourne_vendeur' ? 'bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200' :
                        order.status === 'echec' ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300' : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                      }`}>
                        {order.status === 'livree' ? 'Livrée' :
                         order.status === 'en_cours' ? 'En cours' :
                         order.status === 'retourne_vendeur' ? 'Retourné' :
                         order.status === 'echec' ? 'Échec' : 'En attente'}
                      </span>
                    </div>

                    <div className="space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-extrabold text-slate-900 dark:text-white truncate min-w-0 flex-1">{order.clientName}</span>
                        <span className="text-emerald-700 dark:text-emerald-400 font-black font-mono shrink-0 pl-1">{order.itemValueCOD.toLocaleString('fr-FR')} FCFA</span>
                      </div>
                      
                      <div className="text-[11px] text-slate-600 dark:text-slate-300 flex items-start gap-1.5 bg-slate-50 dark:bg-slate-900/70 p-2 rounded-xl border border-slate-100 dark:border-slate-700/70">
                        <MapPin className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
                        <div className="min-w-0 flex-1">
                          <p className="font-bold text-slate-800 dark:text-slate-100 truncate">{order.dropoffLocation.commune}</p>
                          <p className="text-slate-500 dark:text-slate-400 text-[10px] truncate">{order.dropoffLocation.address}</p>
                        </div>
                      </div>

                      <div className="text-[11px] text-slate-600 dark:text-slate-300 flex flex-wrap items-center justify-between gap-y-1 gap-x-2 pt-1 border-t border-slate-100 dark:border-slate-700/70">
                        <span className="truncate max-w-[180px]">Colis : <strong className="text-slate-800 dark:text-slate-100">{order.itemDescription}</strong></span>
                        <span className="font-semibold text-slate-700 dark:text-slate-200 shrink-0 flex items-center gap-1">
                          <Bike className="w-3.5 h-3.5 text-slate-400" />
                          <span>{order.courier?.name || 'Non assigné'}</span>
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-700/70">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openWhatsAppModal(
                            order.clientPhone,
                            order.clientName,
                            `Bonjour ${order.clientName}, votre commande ${order.id} (${order.itemDescription}) est en cours de traitement par LivraLink.`
                          );
                        }}
                        className="min-h-[44px] px-3.5 py-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 border border-emerald-200 dark:border-emerald-800 text-xs font-bold flex items-center gap-1.5 active:scale-95 transition-all"
                      >
                        <MessageCircle className="w-3.5 h-3.5" />
                        <span>WhatsApp</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSelectOrder(order);
                        }}
                        className="min-h-[44px] px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs active:scale-95 flex items-center gap-1.5 transition-all"
                      >
                        <MapIcon className="w-3.5 h-3.5" />
                        <span>Voir sur carte</span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>

            {/* Orders Table for Tablets and Desktops */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-xs min-w-[650px]">
                <thead>
                  <tr className="border-b border-slate-100 dark:border-slate-800 text-slate-400 dark:text-slate-500 font-bold uppercase text-[10px] tracking-wider bg-slate-50/60 dark:bg-slate-800/50">
                    <th className="py-3 px-3">Réf</th>
                    <th className="py-3 px-3">Client</th>
                    <th className="py-3 px-3">Destination</th>
                    <th className="py-3 px-3">Articles &amp; COD</th>
                    <th className="py-3 px-3">Statut</th>
                    <th className="py-3 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredDeliveries.map((order) => {
                    const isSelected = order.id === activeCourseId;
                    return (
                      <tr
                        key={order.id}
                        onClick={() => handleSelectOrder(order)}
                        className={`cursor-pointer transition-colors ${isSelected ? 'bg-blue-50/70 dark:bg-blue-950/40 font-semibold' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'}`}
                      >
                        <td className="py-3 px-3 font-mono font-bold text-blue-700 dark:text-blue-400">
                          {order.id}
                        </td>
                        <td className="py-3 px-3">
                          <div className="text-slate-900 dark:text-white font-bold">{order.clientName}</div>
                          <div className="text-[10px] text-slate-400 dark:text-slate-500">{order.clientPhone}</div>
                        </td>
                        <td className="py-3 px-3">
                          <div className="text-slate-800 dark:text-slate-200 font-medium">{order.dropoffLocation.commune}</div>
                          <div className="text-[10px] text-slate-400 dark:text-slate-500 truncate max-w-[150px]">{order.dropoffLocation.address}</div>
                        </td>
                        <td className="py-3 px-3">
                          <div className="text-emerald-700 dark:text-emerald-400 font-black">{order.itemValueCOD.toLocaleString('fr-FR')} FCFA</div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate max-w-[140px]">{order.itemDescription}</div>
                        </td>
                        <td className="py-3 px-3">
                          <span className={`px-2.5 py-1 rounded-full text-[10px] font-bold ${
                            order.status === 'livree' ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' :
                            order.status === 'en_cours' ? 'bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300' :
                            order.status === 'retourne_vendeur' ? 'bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200' :
                            order.status === 'echec' ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300' : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                          }`}>
                            {order.status === 'livree' ? 'Livrée' :
                             order.status === 'en_cours' ? 'En cours' :
                             order.status === 'retourne_vendeur' ? 'Retourné' :
                             order.status === 'echec' ? 'Échec' : 'En attente'}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-right">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleSelectOrder(order);
                            }}
                            className="px-2.5 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg text-[10px] font-bold text-slate-700 dark:text-slate-200 shadow-2xs transition-all active:scale-95"
                          >
                            Détails ›
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </main>

        {/* Mobile Bottom Navigation */}
        <MobileBottomNav />
      </div>
    </div>
  );
};
