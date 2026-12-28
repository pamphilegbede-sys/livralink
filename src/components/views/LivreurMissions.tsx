import React, { useMemo, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { Header } from '../common/Header';
import { Sidebar } from '../common/Sidebar';
import { MobileBottomNav } from '../common/MobileBottomNav';
import { DeliveryOrder } from '../../types';
import { EmptyState } from '../common/EmptyState';
import { PaginationControls } from '../common/PaginationControls';
import { GoogleMapDelivery } from '../maps/GoogleMapDelivery';
import { GoogleMapsGroundingAssistant } from '../maps/GoogleMapsGroundingAssistant';
import { getLiveOrderCourierPosition, isValidGpsCoordinate } from '../../utils/dispatchEngine';
import { buildOrderedTourStops, evaluateParcelCorridorCompatibility, extractOrderCorridorGeometry, type CorridorOrderGeometry } from '../../utils/corridorBatchEngine';
import {
  calculatePostDeliveryCommission,
  COMMISSION_DEBT_BLOCK_MESSAGE,
  isCourierBlockedByCommissionDebt,
} from '../../utils/pricingCalculator';
import { resolveOrderPaymentBreakdown } from '../../utils/paymentModes';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import {
  calculateDistanceKm,
  estimateFallbackDurationMinutes,
  formatTravelDuration,
  getLocationForCommune,
  RouteEstimationResult,
} from '../../config/maps';
import {
  AlertTriangle,
  Bike,
  CheckCircle2,
  Clock,
  Crosshair,
  Map as MapIcon,
  MapPin,
  MessageCircle,
  MessagesSquare,
  Package,
  RotateCcw,
  Route,
  Search,
  ShieldCheck,
  Star,
  Store,
} from 'lucide-react';
import { ReturnToVendorModal } from '../modals/ReturnToVendorModal';

export const LivreurMissions: React.FC = () => {
  const {
    deliveries,
    courierSettings,
    toggleCourierAvailability,
    setIsPODModalOpen,
    setSelectedDelivery,
    openWhatsAppModal,
    updateDeliveryStatus,
    acceptDelivery,
    refuseDelivery,
    compatibleParcels,
    activeTourMeta,
    fetchCompatibleParcels,
    acceptBatchTour,
    setCurrentView,
    showToast,
    selectedCourier,
    userProfile,
    kycRequests,
    openKYCModal,
    openChatModal,
    courierMissionsFilter,
    setCourierMissionsFilter,
    firebaseUser,
    isAdminAuthenticated,
    isUserMasterAdmin,
    gpsTrackingStatus,
    syncCourierGpsPosition,
    platformConfig,
  } = useApp();

  const activeUid = userProfile?.uid || firebaseUser?.uid || '';
  const isSupervisory = isAdminAuthenticated && isUserMasterAdmin;

  const isolatedDeliveries = useMemo(
    () =>
      deliveries.filter((d) => {
        if (isSupervisory) return true;
        if (d.status === 'en_attente' && !d.courier && !d.courierId) {
          if (Array.isArray(d.rejectedCourierIds) && activeUid && d.rejectedCourierIds.includes(activeUid)) {
            return false;
          }
          const isOpenOffer = !d.targetCourierId;
          const isTargetedOffer = Boolean(activeUid && d.targetCourierId === activeUid);
          if (isOpenOffer || isTargetedOffer) return true;
        }
        return Boolean(activeUid && (d.courier?.id === activeUid || d.courierId === activeUid));
      }),
    [deliveries, isSupervisory, activeUid]
  );

  const [activeTab, setActiveTab] = useState<'all' | 'en_cours' | 'en_attente' | 'livree'>(courierMissionsFilter || 'all');
  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearchTerm = useDebouncedValue(searchTerm, 200);
  const [currentPage, setCurrentPage] = useState(1);
  const [processingIds, setProcessingIds] = useState<Record<string, boolean>>({});
  const [expandedMapOrderId, setExpandedMapOrderId] = useState<string | null>(null);
  const [hasAutoExpanded, setHasAutoExpanded] = useState(false);
  const [routeEstimates, setRouteEstimates] = useState<Record<string, RouteEstimationResult>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showBatchPanel, setShowBatchPanel] = useState(false);
  const [isLoadingBatch, setIsLoadingBatch] = useState(false);
  const [isSubmittingBatch, setIsSubmittingBatch] = useState(false);
  const [selectedBatchDocIds, setSelectedBatchDocIds] = useState<string[]>([]);
  const [showActiveTourMap, setShowActiveTourMap] = useState(false);
  const [returnModalState, setReturnModalState] = useState<{
    isOpen: boolean;
    mode: 'echec' | 'retourne_vendeur';
    order: DeliveryOrder | null;
  }>({ isOpen: false, mode: 'echec', order: null });
  const itemsPerPage = 5;

  const activeCourierOrders = useMemo(
    () =>
      isolatedDeliveries.filter(
        (d) =>
          (d.status === 'assignee' || d.status === 'acceptee' || d.status === 'colis_recupere' || d.status === 'en_cours') &&
          Boolean(activeUid && (d.courier?.id === activeUid || d.courierId === activeUid))
      ),
    [isolatedDeliveries, activeUid]
  );

  const activeTourStops = useMemo(() => {
    if (activeCourierOrders.length <= 1) return null;
    return buildOrderedTourStops(
      activeCourierOrders.map((o) => extractOrderCorridorGeometry(o.id.replace(/[^a-zA-Z0-9_-]/g, ''), o)),
      isValidGpsCoordinate(userProfile?.locationLat, userProfile?.locationLng)
        ? { lat: Number(userProfile!.locationLat), lng: Number(userProfile!.locationLng) }
        : undefined
    );
  }, [activeCourierOrders, userProfile?.locationLat, userProfile?.locationLng]);

  const handleLoadCompatibleParcels = async () => {
    setIsLoadingBatch(true);
    try {
      await fetchCompatibleParcels();
    } finally {
      setIsLoadingBatch(false);
    }
  };

  const toggleBatchSelection = (docId: string) => {
    setSelectedBatchDocIds((prev) =>
      prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]
    );
  };

  const selectedBatchObjects = useMemo(
    () => compatibleParcels.filter((p) => selectedBatchDocIds.includes(p.orderDocId)),
    [compatibleParcels, selectedBatchDocIds]
  );

  const selectedBatchVendorCount = useMemo(
    () => new Set(selectedBatchObjects.map((p) => p.merchantId || p.vendorName)).size,
    [selectedBatchObjects]
  );

  const selectedBatchEstimatedNet = useMemo(
    () => selectedBatchObjects.reduce((sum, p) => sum + p.estimatedNetEarningFCFA, 0),
    [selectedBatchObjects]
  );

  const parcelToGeometry = (p: (typeof compatibleParcels)[number]): CorridorOrderGeometry => ({
    orderDocId: p.orderDocId,
    orderId: p.orderId,
    merchantId: p.merchantId || undefined,
    vendorName: p.vendorName,
    pickupCommune: p.pickupCommune,
    pickupLabel: p.pickupLabel,
    pickup: { lat: p.pickupLat, lng: p.pickupLng },
    dropoffCommune: p.dropoffCommune,
    dropoffLabel: p.dropoffCommune,
    dropoff: { lat: p.dropoffLat, lng: p.dropoffLng },
    bearingDegrees: p.bearingDegrees,
    distanceKm: p.distanceKm,
    itemWeightKg: p.itemWeightKg,
    vehicleCategory: p.vehicleCategory,
    estimatedNetEarningFCFA: p.estimatedNetEarningFCFA,
  });

  const activeAnchorGeometries = useMemo(
    () => activeCourierOrders.map((o) => extractOrderCorridorGeometry(o.id.replace(/[^a-zA-Z0-9_-]/g, ''), o)),
    [activeCourierOrders]
  );

  const selectedBatchCompatibilityById = useMemo(() => {
    const map: Record<string, { compatible: boolean; reason: string }> = {};
    const selectedGeoms = selectedBatchObjects.map(parcelToGeometry);
    const courierCoords = isValidGpsCoordinate(userProfile?.locationLat, userProfile?.locationLng)
      ? { lat: Number(userProfile!.locationLat), lng: Number(userProfile!.locationLng) }
      : null;
    for (const p of compatibleParcels) {
      if (selectedBatchDocIds.includes(p.orderDocId)) {
        map[p.orderDocId] = { compatible: true, reason: p.compatibilityReason };
        continue;
      }
      if (!p.compatibleWithActiveTour) {
        map[p.orderDocId] = { compatible: false, reason: p.compatibilityReason };
        continue;
      }
      const anchors = [...activeAnchorGeometries, ...selectedGeoms];
      if (anchors.length === 0) {
        map[p.orderDocId] = { compatible: true, reason: p.compatibilityReason };
        continue;
      }
      const res = evaluateParcelCorridorCompatibility({
        candidate: parcelToGeometry(p),
        anchorOrders: anchors,
        courierCoords,
        courierVehicle: userProfile?.vehicleType || courierSettings.vehicleType,
        maxActiveParcels: activeTourMeta?.maxActiveParcels,
        maxWeightKg: activeTourMeta?.maxWeightKg,
      });
      map[p.orderDocId] = { compatible: res.compatible, reason: res.reason };
    }
    return map;
  }, [
    compatibleParcels,
    selectedBatchObjects,
    selectedBatchDocIds,
    activeAnchorGeometries,
    userProfile?.locationLat,
    userProfile?.locationLng,
    userProfile?.vehicleType,
    courierSettings.vehicleType,
    activeTourMeta?.maxActiveParcels,
    activeTourMeta?.maxWeightKg,
  ]);

  const handleConfirmBatchAccept = async () => {
    if (selectedBatchDocIds.length === 0 || isSubmittingBatch) return;
    setIsSubmittingBatch(true);
    try {
      const res = await acceptBatchTour(selectedBatchDocIds);
      if (res.success) {
        setSelectedBatchDocIds([]);
        setShowBatchPanel(false);
        setActiveTab('en_cours');
      } else if (
        res.code === 'ALREADY_ASSIGNED' ||
        res.code === 'OFFER_RESERVED' ||
        res.code === 'CORRIDOR_INCOMPATIBLE' ||
        res.code === 'BATCH_NOT_ALLOWED'
      ) {
        if (Array.isArray(res.offendingOrderDocIds) && res.offendingOrderDocIds.length > 0) {
          const badSet = new Set(res.offendingOrderDocIds);
          setSelectedBatchDocIds((prev) => prev.filter((id) => !badSet.has(id)));
        }
        void fetchCompatibleParcels();
      }
    } finally {
      setIsSubmittingBatch(false);
    }
  };

  const hasTimedOffer = useMemo(
    () => isolatedDeliveries.some((d) => d.status === 'en_attente' && !d.courier && Boolean(d.offerExpiresAt)),
    [isolatedDeliveries]
  );
  React.useEffect(() => {
    if (!hasTimedOffer) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasTimedOffer]);

  React.useEffect(() => {
    setActiveTab(courierMissionsFilter || 'all');
    setCurrentPage(1);
  }, [courierMissionsFilter]);

  const filteredOrders = useMemo(() => {
    const q = debouncedSearchTerm.trim().toLowerCase();
    return isolatedDeliveries.filter((d) => {
      if (activeTab === 'en_cours' && !(d.status === 'assignee' || d.status === 'en_cours' || d.status === 'acceptee' || d.status === 'colis_recupere')) return false;
      if (activeTab === 'en_attente' && !(d.status === 'en_attente' && !d.courier && !d.courierId)) return false;
      if (activeTab === 'livree' && d.status !== 'livree') return false;

      if (q) {
        return (
          d.id.toLowerCase().includes(q) ||
          d.clientName.toLowerCase().includes(q) ||
          d.dropoffLocation.commune.toLowerCase().includes(q) ||
          d.itemDescription.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [isolatedDeliveries, activeTab, debouncedSearchTerm]);

  const paginatedOrders = useMemo(
    () => filteredOrders.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage),
    [filteredOrders, currentPage, itemsPerPage]
  );

  React.useEffect(() => {
    if (hasAutoExpanded || expandedMapOrderId) return;
    const firstPending = paginatedOrders.find(
      (d) => d.status === 'en_attente' || d.status === 'assignee' || !d.courier
    );
    if (firstPending) {
      setExpandedMapOrderId(firstPending.id);
      setHasAutoExpanded(true);
    }
  }, [paginatedOrders, hasAutoExpanded, expandedMapOrderId]);

  const handleTabChange = (tab: 'all' | 'en_cours' | 'en_attente' | 'livree') => {
    setActiveTab(tab);
    setCourierMissionsFilter(tab);
    setCurrentPage(1);
  };

  const handleSearchChange = (val: string) => {
    setSearchTerm(val);
    setCurrentPage(1);
  };

  const markOrderProcessing = (orderId: string) => {
    setProcessingIds((prev) => ({ ...prev, [orderId]: true }));
    setTimeout(() => {
      setProcessingIds((prev) => {
        const next = { ...prev };
        delete next[orderId];
        return next;
      });
    }, 1200);
  };

  const handleAcceptOrder = (orderId: string) => {
    if (isSupervisory && userProfile?.role !== 'livreur') {
      showToast('Mode supervision administrateur : connectez-vous avec un compte livreur vérifié pour accepter cette course.', 'info');
      return;
    }
    if (processingIds[orderId]) return;
    markOrderProcessing(orderId);
    acceptDelivery(orderId);
  };

  const handleRefuseOrder = (orderId: string) => {
    if (processingIds[orderId]) return;
    markOrderProcessing(orderId);
    refuseDelivery(orderId);
  };

  const handlePickup = (orderId: string) => {
    if (processingIds[orderId]) return;
    markOrderProcessing(orderId);
    updateDeliveryStatus(orderId, 'colis_recupere', 'Colis récupéré chez le marchand');
  };

  const handleOpenPOD = (order: DeliveryOrder) => {
    setSelectedDelivery(order);
    setIsPODModalOpen(true);
  };

  const handleWhatsApp = (order: DeliveryOrder) => {
    const msg = `Bonjour ${order.clientName}, je suis votre livreur LivraLink pour le colis ${order.id}. Je suis en route pour la livraison.`;
    openWhatsAppModal(order.clientPhone, order.clientName, msg);
  };

  return (
    <div className="flex h-full min-h-[100dvh] md:h-screen overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-['Plus_Jakarta_Sans']">
      {/* Sidebar Desktop */}
      <Sidebar />

      {/* Main Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#faf8ff] dark:bg-slate-950">
        {/* Header */}
        <Header
          title="Mes Courses & Missions"
          subtitle="Suivi des courses et validation POD"
        />

        {/* Scrollable Canvas */}
        <main className="flex-1 overflow-y-auto custom-scrollbar p-4 md:p-8 space-y-6 pb-28 md:pb-8">
          {/* Header Bar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs">
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-2">
                <span className="p-2 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400">
                  <Bike className="w-5 h-5" />
                </span>
                <div>
                  <h1 className="text-lg font-bold text-slate-900 dark:text-white">Mes Courses du Jour</h1>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Validation par code OTP et signature</p>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => {
                  const next = !showBatchPanel;
                  setShowBatchPanel(next);
                  if (next) void handleLoadCompatibleParcels();
                }}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                  showBatchPanel
                    ? 'bg-emerald-600 text-white border-emerald-700'
                    : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                }`}
              >
                <Package className="w-3.5 h-3.5" />
                <span>Tournée / Regrouper</span>
              </button>
              <button
                type="button"
                onClick={() => void syncCourierGpsPosition()}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                  gpsTrackingStatus === 'active'
                    ? 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                }`}
              >
                <Crosshair className="w-3.5 h-3.5" />
                <span>{gpsTrackingStatus === 'active' ? 'GPS Actif' : 'Actualiser GPS'}</span>
              </button>
              <button
                type="button"
                onClick={toggleCourierAvailability}
                className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all shadow-2xs ${
                  courierSettings.isAvailable
                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800'
                    : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700'
                }`}
              >
                <span className={`w-2 h-2 rounded-full ${courierSettings.isAvailable ? 'bg-emerald-600 animate-ping' : 'bg-slate-500'}`}></span>
                <span>{courierSettings.isAvailable ? 'En Ligne' : 'En Pause'}</span>
              </button>
            </div>
          </div>

          {/* GPS Denied Warning */}
          {gpsTrackingStatus === 'denied' && (
            <div className="p-3.5 rounded-2xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-red-900 dark:text-red-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <span>
                GPS bloqué par le navigateur. Activez la position pour recevoir les courses.
              </span>
              <button
                type="button"
                onClick={() => void syncCourierGpsPosition()}
                className="px-3.5 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs shrink-0 cursor-pointer"
              >
                Réessayer GPS
              </button>
            </div>
          )}

          {/* KYC Status Warning Banner */}
          {(() => {
            const kycTargetId = activeUid || (isSupervisory ? selectedCourier?.id || '' : '');
            const isApproved =
              (isSupervisory && selectedCourier?.isKycVerified) ||
              userProfile?.isKycVerified ||
              userProfile?.kycStatus === 'valide' ||
              courierSettings.isKycVerified ||
              courierSettings.kycStatus === 'valide' ||
              (kycTargetId
                ? kycRequests.some((k) => k.courierId === kycTargetId && k.status === 'valide')
                : false);

            if (isApproved) return null;

            return (
              <div className="p-4 sm:p-5 rounded-3xl bg-amber-500/10 border-2 border-amber-500/40 text-amber-950 dark:text-amber-100 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm animate-in fade-in">
                <div className="flex items-start gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-2xl bg-amber-500 text-white flex items-center justify-center shrink-0 shadow-md">
                    <ShieldCheck className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="font-extrabold text-sm text-amber-950 dark:text-amber-100">
                      Vérification KYC requise
                    </h3>
                    <p className="text-xs text-amber-900/90 dark:text-amber-200/90 mt-0.5">
                      Faites valider vos pièces d&apos;identité pour accepter des courses.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={openKYCModal}
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-xl font-bold text-xs shadow-md transition-all shrink-0 cursor-pointer"
                >
                  Vérifier mon KYC
                </button>
              </div>
            );
          })()}

          {/* Prepaid Commission Debt Block Banner (new missions blocked, active ones remain workable) */}
          {isCourierBlockedByCommissionDebt(userProfile) && (
            <div className="p-4 sm:p-5 rounded-3xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-950 dark:text-red-100 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <h3 className="font-extrabold text-sm">Solde de commissions insuffisant</h3>
                <p className="text-xs leading-relaxed text-red-900 dark:text-red-200">
                  {COMMISSION_DEBT_BLOCK_MESSAGE}
                </p>
                <p className="text-[11px] font-bold font-mono text-red-700 dark:text-red-300">
                  Commissions dues : {(userProfile?.commissionDebtFCFA ?? 0).toLocaleString('fr-FR')} FCFA
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCurrentView('livreur_wallet')}
                className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-xs shrink-0 cursor-pointer"
              >
                Recharger mon portefeuille
              </button>
            </div>
          )}

          {/* Active Multi-Parcel Tour Summary Bar */}
          {activeCourierOrders.length > 1 && activeTourStops && (
            <div className="p-4 sm:p-5 rounded-3xl bg-white dark:bg-slate-900 border border-blue-200 dark:border-blue-800 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-bold text-blue-600 dark:text-blue-400">
                    Tournée active ({activeCourierOrders.length} colis)
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {activeTourStops.totalDistanceKm} km estimés • Ordre : collectes puis livraisons
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowActiveTourMap((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 text-xs font-bold border border-blue-200 dark:border-blue-800 cursor-pointer"
                >
                  <MapIcon className="w-3.5 h-3.5" />
                  <span>{showActiveTourMap ? 'Masquer carte tournée' : 'Carte tournée'}</span>
                </button>
              </div>
              {showActiveTourMap && (
                <GoogleMapDelivery
                  waypoints={activeTourStops.stops.map((s) => ({
                    orderId: s.orderId,
                    sequence: s.sequence,
                    kind: s.kind,
                    label: s.label,
                    position: { lat: s.lat, lng: s.lng },
                  }))}
                  courierPosition={
                    isValidGpsCoordinate(userProfile?.locationLat, userProfile?.locationLng)
                      ? { lat: Number(userProfile!.locationLat), lng: Number(userProfile!.locationLng) }
                      : undefined
                  }
                  courierName="Votre position"
                  heightClass="h-[260px]"
                />
              )}
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                {activeTourStops.stops.map((stop) => (
                  <span
                    key={`${stop.orderDocId}-${stop.kind}-${stop.sequence}`}
                    className={`px-2.5 py-1 rounded-full font-semibold ${
                      stop.kind === 'pickup'
                        ? 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                        : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                    }`}
                  >
                    {stop.sequence}. {stop.kind === 'pickup' ? 'Retrait' : 'Livraison'} {stop.orderId} ({stop.commune})
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Collapsible Corridor Batch Builder Panel */}
          {showBatchPanel && (
            <section className="p-4 sm:p-5 rounded-3xl bg-white dark:bg-slate-900 border border-emerald-200 dark:border-emerald-800 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-extrabold text-slate-900 dark:text-white">
                    Colis compatibles sur votre tronçon
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Capacité : {activeTourMeta ? `${activeTourMeta.activeParcelCount}/${activeTourMeta.maxActiveParcels} colis actifs` : 'en attente de chargement'} • Multi-vendeurs autorisé • Gains estimatifs avant POD
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleLoadCompatibleParcels()}
                  disabled={isLoadingBatch}
                  className="px-3 py-1.5 rounded-xl text-xs font-bold border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                >
                  {isLoadingBatch ? 'Recherche...' : 'Actualiser'}
                </button>
              </div>

              {!courierSettings.acceptsBatchTours && activeTourMeta?.acceptsBatchTours === false && (
                <div className="p-3 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs flex flex-wrap items-center justify-between gap-2">
                  <span className="text-amber-900 dark:text-amber-200">
                    Activez l’option « Tournées multi-colis » dans vos paramètres pour regrouper plusieurs colis.
                  </span>
                  <button
                    type="button"
                    onClick={() => setCurrentView('livreur_settings')}
                    className="px-3 py-1 rounded-lg bg-amber-600 text-white font-bold text-xs cursor-pointer"
                  >
                    Ouvrir les paramètres
                  </button>
                </div>
              )}

              {compatibleParcels.length === 0 && !isLoadingBatch ? (
                <div className="py-6 text-center text-xs text-slate-500">
                  Aucun autre colis ouvert compatible trouvé pour le moment.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {compatibleParcels.map((parcel) => {
                    const isSelected = selectedBatchDocIds.includes(parcel.orderDocId);
                    const liveCompat = selectedBatchCompatibilityById[parcel.orderDocId] ?? {
                      compatible: parcel.compatibleWithActiveTour,
                      reason: parcel.compatibilityReason,
                    };
                    const disabled = !isSelected && !liveCompat.compatible;
                    return (
                      <label
                        key={parcel.orderDocId}
                        className={`p-3.5 rounded-2xl border text-xs flex items-start gap-3 transition-colors ${
                          isSelected
                            ? 'border-emerald-500 bg-emerald-50/50 dark:bg-emerald-950/20'
                            : disabled
                            ? 'border-slate-200 dark:border-slate-800 opacity-60 bg-slate-50 dark:bg-slate-900/40'
                            : 'border-slate-200 dark:border-slate-700 hover:border-blue-400 cursor-pointer'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={isSelected}
                          disabled={disabled}
                          onChange={() => toggleBatchSelection(parcel.orderDocId)}
                          className="mt-1 h-4 w-4 rounded accent-emerald-600"
                        />
                        <div className="flex-1 min-w-0 space-y-1">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="font-mono font-bold text-blue-600 dark:text-blue-400">{parcel.orderId}</span>
                            <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">
                              ~{parcel.estimatedNetEarningFCFA.toLocaleString('fr-FR')} F est.
                            </span>
                          </div>
                          <div className="font-semibold text-slate-900 dark:text-white truncate">
                            {parcel.vendorName} • {parcel.pickupCommune} → {parcel.dropoffCommune}
                          </div>
                          <div className="flex items-center gap-2 flex-wrap text-[11px] text-slate-500 dark:text-slate-400">
                            <span>{parcel.distanceKm} km</span>
                            <span>• {parcel.itemWeightKg} kg ({parcel.itemFormat})</span>
                            {parcel.hasCOD && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold">COD</span>
                            )}
                            {liveCompat.compatible ? (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold">
                                Compatible
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.5 rounded bg-slate-200 text-slate-700 font-semibold">
                                Non compatible
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {liveCompat.reason}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}

              {selectedBatchDocIds.length > 0 && (
                <div className="sticky bottom-16 md:bottom-2 z-20 p-3.5 rounded-2xl bg-slate-900 text-white shadow-xl flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div>
                    <div className="font-bold">
                      {selectedBatchDocIds.length} colis sélectionné{selectedBatchDocIds.length > 1 ? 's' : ''} • {selectedBatchVendorCount} vendeur{selectedBatchVendorCount > 1 ? 's' : ''}
                    </div>
                    <div className="text-[11px] text-slate-300">
                      Cumul estimatif avant POD : {selectedBatchEstimatedNet.toLocaleString('fr-FR')} FCFA
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedBatchDocIds([])}
                      className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold cursor-pointer"
                    >
                      Effacer
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleConfirmBatchAccept()}
                      disabled={isSubmittingBatch}
                      className="px-4 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white font-bold cursor-pointer disabled:opacity-60"
                    >
                      {isSubmittingBatch ? 'Validation...' : `Accepter la tournée (${selectedBatchDocIds.length})`}
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Search & Tabs */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            {/* Filter Tabs */}
            <div className="flex items-center gap-1.5 p-1 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs text-xs font-semibold overflow-x-auto">
              <button
                type="button"
                onClick={() => handleTabChange('all')}
                className={`px-3.5 py-1.5 rounded-xl transition-all cursor-pointer ${
                  activeTab === 'all' ? 'bg-blue-600 text-white font-bold shadow-xs' : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Toutes ({isolatedDeliveries.length})
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('en_cours')}
                className={`px-3.5 py-1.5 rounded-xl transition-all cursor-pointer ${
                  activeTab === 'en_cours' ? 'bg-blue-600 text-white font-bold shadow-xs' : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                En cours ({isolatedDeliveries.filter((d) => d.status === 'assignee' || d.status === 'en_cours' || d.status === 'acceptee' || d.status === 'colis_recupere').length})
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('en_attente')}
                className={`px-3.5 py-1.5 rounded-xl transition-all cursor-pointer ${
                  activeTab === 'en_attente' ? 'bg-blue-600 text-white font-bold shadow-xs' : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Propositions ({isolatedDeliveries.filter((d) => d.status === 'en_attente' && !d.courier && !d.courierId).length})
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('livree')}
                className={`px-3.5 py-1.5 rounded-xl transition-all cursor-pointer ${
                  activeTab === 'livree' ? 'bg-blue-600 text-white font-bold shadow-xs' : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Livrées ({isolatedDeliveries.filter((d) => d.status === 'livree').length})
              </button>
            </div>

            {/* Search Input */}
            <div className="relative w-full sm:w-64">
              <span className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
                <Search className="w-4 h-4" />
              </span>
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => handleSearchChange(e.target.value)}
                placeholder="Rechercher une course..."
                className="w-full pl-9 pr-3 py-2 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 text-xs border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none shadow-2xs"
              />
            </div>
          </div>

          {/* Missions List */}
          <div className="space-y-4">
            {filteredOrders.length === 0 ? (
              <EmptyState
                icon="two_wheeler"
                title="Aucune mission trouvée"
                description={
                  searchTerm
                    ? `Aucune course disponible ne correspond à "${searchTerm}".`
                    : activeTab !== 'all'
                    ? `Aucune course avec le filtre sélectionné (${activeTab}).`
                    : "Aucune course pour le moment. Restez en ligne pour recevoir les propositions."
                }
                actionLabel={courierSettings.isAvailable ? undefined : "Passer en ligne"}
                onAction={courierSettings.isAvailable ? undefined : toggleCourierAvailability}
                secondaryActionLabel={searchTerm ? "Effacer recherche" : activeTab !== 'all' ? "Toutes les courses" : undefined}
                onSecondaryAction={
                  searchTerm
                    ? () => handleSearchChange('')
                    : activeTab !== 'all'
                    ? () => handleTabChange('all')
                    : undefined
                }
              />
            ) : (
              <>
                {paginatedOrders.map((order) => {
                  const pickupCoords =
                    order.pickupLocation?.coordinates && order.pickupLocation.coordinates.length === 2
                      ? { lat: order.pickupLocation.coordinates[0], lng: order.pickupLocation.coordinates[1] }
                      : getLocationForCommune(order.pickupLocation?.commune || 'Cotonou - Haie Vive');
                  const dropoffCoords =
                    order.dropoffLocation?.coordinates && order.dropoffLocation.coordinates.length === 2
                      ? { lat: order.dropoffLocation.coordinates[0], lng: order.dropoffLocation.coordinates[1] }
                      : getLocationForCommune(order.dropoffLocation?.commune || 'Cotonou - Cadjehoun');
                  const fallbackKm = calculateDistanceKm(pickupCoords, dropoffCoords);
                  const fallbackDurationText = formatTravelDuration(
                    estimateFallbackDurationMinutes(fallbackKm, 'DRIVING')
                  );
                  const cachedRoute = routeEstimates[order.id];
                  const displayKm = cachedRoute?.distanceKm ?? fallbackKm;
                  const displayDuration = cachedRoute?.durationText ?? fallbackDurationText;
                  const isMapExpanded = expandedMapOrderId === order.id;
                  const offerExpMs = typeof order.offerExpiresAt === 'number'
                    ? order.offerExpiresAt
                    : order.offerExpiresAt
                    ? Date.parse(String(order.offerExpiresAt))
                    : NaN;
                  const offerRemainingSec =
                    order.status === 'en_attente' && !order.courier && Number.isFinite(offerExpMs)
                      ? Math.max(0, Math.ceil((offerExpMs - nowMs) / 1000))
                      : null;

                  return (
                  <div
                    key={order.id}
                    className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4 transition-all hover:border-slate-300 dark:hover:border-slate-700"
                  >
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    <div className="space-y-2 flex-1">
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <span className="font-mono font-extrabold text-sm text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/60 px-2.5 py-0.5 rounded-lg border border-blue-100 dark:border-blue-800/60">
                          {order.id}
                        </span>
                        <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${
                          order.status === 'livree' ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' :
                          order.status === 'en_cours' || order.status === 'colis_recupere' ? 'bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 animate-pulse' :
                          order.status === 'retourne_vendeur' ? 'bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-300' :
                          order.status === 'echec' ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300' : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                        }`}>
                          {order.status === 'livree' ? 'Livrée (Certifiée)' :
                           order.status === 'en_cours' ? 'En transit' :
                           order.status === 'colis_recupere' ? 'Colis récupéré' :
                           order.status === 'assignee' ? 'Assignée' :
                           order.status === 'acceptee' ? 'Acceptée' :
                           order.status === 'retourne_vendeur' ? 'Retourné au vendeur' :
                           order.status === 'echec' ? 'Échec documenté' : !order.targetCourierId ? 'Disponible (Tous livreurs)' : 'Proposition exclusive'}
                        </span>
                        {order.tourId && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-800/60 text-[11px] font-bold">
                            <Route className="w-3 h-3" />
                            <span>Tournée{typeof order.tourOrderIndex === 'number' ? ` #${order.tourOrderIndex}` : ''}</span>
                          </span>
                        )}
                        {order.status === 'en_attente' && !order.courier && order.targetIsPreferred && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-300 text-[11px] font-bold">
                            <Star className="w-3 h-3 fill-amber-500 text-amber-600 dark:text-amber-400" />
                            <span>Livreur préféré</span>
                          </span>
                        )}
                        {order.status === 'en_attente' && !order.courier && typeof order.targetCourierDistanceKm === 'number' && (
                          <span className="px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 text-[11px] font-bold">
                            À {order.targetCourierDistanceKm} km du retrait
                          </span>
                        )}
                        {offerRemainingSec !== null && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 text-[11px] font-black font-mono">
                            <Clock className="w-3 h-3" />
                            <span>{offerRemainingSec}s restantes</span>
                          </span>
                        )}
                        <span className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                          Créée à {order.createdAt?.length <= 8 ? order.createdAt : isNaN(new Date(order.createdAt).getTime()) ? order.createdAt : new Date(order.createdAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs pt-1">
                        <div className="flex items-start gap-2 min-w-0 bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-xl border border-slate-100 dark:border-slate-700/70">
                          <Store className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
                          <div className="min-w-0 flex-1">
                            <span className="text-slate-400 dark:text-slate-500 font-medium block text-[10px] uppercase tracking-wider">Point de ramassage</span>
                            <p className="text-slate-900 dark:text-white font-bold truncate">{order.pickupLocation.name}</p>
                            <p className="text-slate-500 dark:text-slate-400 text-[11px] truncate">{order.pickupLocation.commune}</p>
                          </div>
                        </div>

                        <div className="flex items-start gap-2 min-w-0 bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-xl border border-slate-100 dark:border-slate-700/70">
                          <MapPin className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                          <div className="min-w-0 flex-1">
                            <span className="text-slate-400 dark:text-slate-500 font-medium block text-[10px] uppercase tracking-wider">Point de livraison</span>
                            <p className="text-slate-900 dark:text-white font-bold truncate">{order.clientName}</p>
                            <p className="text-slate-500 dark:text-slate-400 text-[11px] truncate">{order.dropoffLocation.commune}</p>
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300 pt-1">
                        <span className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 px-2.5 py-1 rounded-lg text-[11px]">
                          Colis : <strong className="text-slate-900 dark:text-white">{order.itemDescription}</strong>
                        </span>
                        <span className="bg-indigo-50 dark:bg-indigo-950/60 text-indigo-800 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60 px-2.5 py-1 rounded-lg text-[11px] inline-flex items-center gap-1">
                          <Clock className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
                          <span>
                            Trajet : <strong className="text-indigo-900 dark:text-indigo-200">{displayKm} km • ~{displayDuration}</strong>
                          </span>
                        </span>
                        {(() => {
                          const payBreakdown = resolveOrderPaymentBreakdown({
                            customerPaymentMode: order.customerPaymentMode,
                            itemValueCOD: order.itemValueCOD,
                            deliveryFee: order.deliveryFee,
                          });
                          if (payBreakdown.normalizedMode === 'cash_on_delivery') {
                            return (
                              <span className="bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 px-2.5 py-1 rounded-lg text-[11px]">
                                À encaisser (COD) :{' '}
                                <strong className="text-emerald-700 dark:text-emerald-300">
                                  {payBreakdown.cashToCollectByCourierFCFA.toLocaleString('fr-FR')} FCFA
                                </strong>
                              </span>
                            );
                          }
                          if (payBreakdown.normalizedMode === 'delivery_fee_online') {
                            return (
                              <span className="bg-teal-50 dark:bg-teal-950/60 text-teal-800 dark:text-teal-300 border border-teal-200 dark:border-teal-800/60 px-2.5 py-1 rounded-lg text-[11px]">
                                <strong>0 FCFA à encaisser</strong> — Livraison payée en ligne
                              </span>
                            );
                          }
                          return (
                            <span className="bg-indigo-50 dark:bg-indigo-950/60 text-indigo-800 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60 px-2.5 py-1 rounded-lg text-[11px]">
                              <strong>0 FCFA à encaisser</strong> — Tout payé en ligne
                            </span>
                          );
                        })()}
                        <span className="bg-blue-50 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 border border-blue-200 dark:border-blue-800/60 px-2.5 py-1 rounded-lg text-[11px]">
                          {order.status === 'livree' ? (
                            (() => {
                              const confirmedComm =
                                order.commissionSnapshot?.calculatedOnConfirmation === true
                                  ? order.commissionSnapshot.commissionEnabled === false
                                    ? 0
                                    : Number(order.commissionSnapshot.platformCommissionFCFA || 0)
                                  : order.commissionApplied === true
                                  ? Number(order.commissionAmountFCFA || 0)
                                  : 0;
                              const confirmedNet =
                                order.remunerationSnapshot?.netCourierEarningFCFA ??
                                order.walletCreditAmountFCFA ??
                                Math.max(0, (order.deliveryFee || 0) - confirmedComm);
                              return (
                                <>
                                  Gain net crédité :{' '}
                                  <strong className="text-blue-700 dark:text-blue-300">
                                    +{confirmedNet.toLocaleString('fr-FR')} FCFA
                                  </strong>
                                  {confirmedComm > 0 ? (
                                    <span className="opacity-75">
                                      {' '}
                                      (brut {(order.deliveryFee || 0).toLocaleString('fr-FR')} F · -{confirmedComm.toLocaleString('fr-FR')} F)
                                    </span>
                                  ) : null}
                                </>
                              );
                            })()
                          ) : order.status === 'echec' || order.status === 'retourne_vendeur' ? (
                            <>
                              {order.status === 'retourne_vendeur' ? 'Colis retourné' : 'Course échouée'} :{' '}
                              <strong className="text-slate-600 dark:text-slate-300">0 FCFA crédité</strong>
                            </>
                          ) : platformConfig?.commissions?.commissionEnabled ? (
                            <>
                              Gain net estimé :{' '}
                              <strong className="text-blue-700 dark:text-blue-300">
                                +
                                {(
                                  order.remunerationSnapshot?.netCourierEarningFCFA ??
                                  calculatePostDeliveryCommission({
                                    deliveryFeeFCFA: order.deliveryFee,
                                    commissionsConfig: platformConfig.commissions,
                                  }).netCourierFCFA
                                ).toLocaleString('fr-FR')}{' '}
                                FCFA
                              </strong>{' '}
                              <span className="opacity-75">
                                (brut {order.deliveryFee.toLocaleString('fr-FR')} F · -{order.remunerationSnapshot?.platformCommissionRatePercent ?? platformConfig.commissions.platformCommissionPercent}% après POD)
                              </span>
                            </>
                          ) : (
                            <>
                              Gain estimé :{' '}
                              <strong className="text-blue-700 dark:text-blue-300">
                                +{(order.remunerationSnapshot?.netCourierEarningFCFA ?? order.deliveryFee).toLocaleString('fr-FR')} FCFA
                              </strong>{' '}
                              <span className="opacity-75">(0% commission)</span>
                            </>
                          )}
                        </span>
                      </div>
                    </div>

                    {/* Actions - Mobile Optimized (Min 44px Touch Targets) */}
                    <div className="flex items-center gap-2 flex-wrap pt-2 lg:pt-0 border-t lg:border-t-0 border-slate-100 dark:border-slate-800 w-full lg:w-auto">
                      <button
                        type="button"
                        onClick={() => setExpandedMapOrderId(isMapExpanded ? null : order.id)}
                        className={`min-h-[44px] px-3 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors active:scale-95 cursor-pointer ${
                          isMapExpanded
                            ? 'bg-indigo-600 text-white shadow-xs'
                            : 'bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                        }`}
                        title="Visualiser le trajet et le temps estimé sur Google Maps"
                      >
                        <MapIcon className="w-4 h-4" />
                        <span>{isMapExpanded ? 'Masquer carte' : 'Trajet & Durée'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleWhatsApp(order)}
                        className="min-h-[44px] px-3 bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors active:scale-95 cursor-pointer"
                        title="Contacter le client sur WhatsApp"
                      >
                        <MessageCircle className="w-4 h-4" />
                        <span>WhatsApp</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => openChatModal(order)}
                        className="min-h-[44px] px-3 bg-blue-50 hover:bg-blue-100 text-blue-700 dark:bg-blue-950 dark:hover:bg-blue-900/70 dark:text-blue-300 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors active:scale-95 cursor-pointer"
                        title="Discuter directement avec le vendeur"
                      >
                        <MessagesSquare className="w-4 h-4" />
                        <span>Chat Vendeur</span>
                      </button>

                      {order.status === 'en_attente' && !order.courier && (
                        <div className="flex items-center gap-2 flex-1 sm:flex-initial">
                          <button
                            type="button"
                            disabled={Boolean(processingIds[order.id])}
                            onClick={() => handleRefuseOrder(order.id)}
                            className="min-h-[44px] px-3.5 py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold transition-all active:scale-95 disabled:opacity-50 flex-1 sm:flex-initial cursor-pointer"
                          >
                            Refuser
                          </button>
                          <button
                            type="button"
                            disabled={Boolean(processingIds[order.id])}
                            onClick={() => handleAcceptOrder(order.id)}
                            className="min-h-[44px] px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-black shadow-xs active:scale-95 transition-all disabled:opacity-50 flex items-center justify-center gap-1.5 flex-1 sm:flex-initial cursor-pointer"
                          >
                            {Boolean(processingIds[order.id]) ? (
                              <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></span>
                            ) : (
                              <>
                                <CheckCircle2 className="w-4 h-4" />
                                <span>Accepter</span>
                              </>
                            )}
                          </button>
                        </div>
                      )}

                      {(order.status === 'acceptee' || order.status === 'assignee') && (
                        <button
                          type="button"
                          disabled={Boolean(processingIds[order.id])}
                          onClick={() => handlePickup(order.id)}
                          className="min-h-[44px] flex-1 sm:flex-initial px-4 py-2.5 bg-amber-500 hover:bg-amber-600 text-white rounded-xl text-xs font-bold shadow-xs active:scale-95 transition-all disabled:opacity-50 flex items-center justify-center gap-1.5 cursor-pointer"
                        >
                          {Boolean(processingIds[order.id]) ? (
                            <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></span>
                          ) : (
                            <>
                              <Package className="w-4 h-4" />
                              <span>Colis récupéré</span>
                            </>
                          )}
                        </button>
                      )}

                      {(order.status === 'colis_recupere' || order.status === 'en_cours') && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleOpenPOD(order)}
                            className="min-h-[44px] flex-1 sm:flex-initial px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-sm active:scale-95 transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <ShieldCheck className="w-4 h-4" />
                            <span>Valider la livraison (POD)</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setReturnModalState({ isOpen: true, mode: 'echec', order })
                            }
                            className="min-h-[44px] px-3.5 py-2.5 bg-red-50 dark:bg-red-950/60 hover:bg-red-100 dark:hover:bg-red-900/60 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800/60 rounded-xl text-xs font-bold active:scale-95 transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <AlertTriangle className="w-4 h-4" />
                            <span>Signaler échec</span>
                          </button>
                        </>
                      )}

                      {(order.status === 'acceptee' || order.status === 'assignee') && (
                        <button
                          type="button"
                          onClick={() =>
                            setReturnModalState({ isOpen: true, mode: 'echec', order })
                          }
                          className="min-h-[44px] px-3.5 py-2.5 bg-red-50 dark:bg-red-950/60 hover:bg-red-100 dark:hover:bg-red-900/60 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800/60 rounded-xl text-xs font-bold active:scale-95 transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                        >
                          <AlertTriangle className="w-4 h-4" />
                          <span>Échec</span>
                        </button>
                      )}

                      {order.status === 'echec' && (
                        <button
                          type="button"
                          onClick={() =>
                            setReturnModalState({ isOpen: true, mode: 'retourne_vendeur', order })
                          }
                          className="min-h-[44px] flex-1 sm:flex-initial px-4 py-2.5 bg-purple-600 hover:bg-purple-700 text-white rounded-xl text-xs font-bold shadow-sm active:scale-95 transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                        >
                          <RotateCcw className="w-4 h-4" />
                          <span>Confirmer retour vendeur</span>
                        </button>
                      )}

                      {order.status === 'retourne_vendeur' && (
                        <span className="min-h-[44px] px-3.5 py-2 bg-purple-50 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200 border border-purple-200/70 dark:border-purple-800/60 rounded-xl text-xs font-bold flex items-center gap-1.5">
                          <RotateCcw className="w-4 h-4" />
                          <span>
                            Retourné{order.returnProof?.receivedByName ? ` à ${order.returnProof.receivedByName}` : ' au vendeur'}
                          </span>
                        </span>
                      )}

                      {order.status === 'livree' && (
                        <span className="min-h-[44px] px-3.5 py-2 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200/70 dark:border-emerald-800/60 rounded-xl text-xs font-bold flex items-center gap-1.5">
                          <CheckCircle2 className="w-4 h-4" />
                          <span>Livrée &amp; Certifiée</span>
                        </span>
                      )}
                    </div>
                    </div>

                    {isMapExpanded && (
                      <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
                          <span className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                            <Route className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                            <span>Itinéraire Retrait → Livraison ({order.pickupLocation.commune} → {order.dropoffLocation.commune})</span>
                          </span>
                          <span className="text-[11px] font-bold text-indigo-700 dark:text-indigo-300">
                            Estimation : ~{displayDuration} ({displayKm} km)
                          </span>
                        </div>
                        <GoogleMapDelivery
                          origin={pickupCoords}
                          destination={dropoffCoords}
                          originLabel={`Retrait : ${order.pickupLocation.name}`}
                          destinationLabel={`Livraison : ${order.clientName}`}
                          courierPosition={getLiveOrderCourierPosition(order, nowMs)}
                          courierName={order.courier?.name || 'Vous (Livreur)'}
                          heightClass="h-[260px]"
                          onRouteCalculated={(result) =>
                            setRouteEstimates((prev) => ({
                              ...prev,
                              [order.id]: result,
                            }))
                          }
                        />
                        <GoogleMapsGroundingAssistant
                          title="Assistant repères & accès Google Maps IA"
                          initialQuery={`${order.dropoffLocation.address || order.clientName}, ${order.dropoffLocation.commune}`}
                          commune={order.dropoffLocation.commune}
                          coordinates={dropoffCoords}
                          context="mission_brief"
                          defaultCollapsed={true}
                          compact={true}
                          quickSuggestions={[
                            {
                              label: 'Repères point de livraison',
                              query: `Repères, accès et stationnement près de ${order.dropoffLocation.address || order.dropoffLocation.commune} (${order.dropoffLocation.commune})`,
                              context: 'mission_brief',
                              commune: order.dropoffLocation.commune,
                              coordinates: dropoffCoords,
                            },
                            {
                              label: 'Repères point de retrait',
                              query: `${order.pickupLocation.name}, ${order.pickupLocation.address || order.pickupLocation.commune}`,
                              context: 'pickup',
                              commune: order.pickupLocation.commune,
                              coordinates: pickupCoords,
                            },
                          ]}
                        />
                      </div>
                    )}
                  </div>
                  );
                })}

                {/* Pagination Controls */}
                <PaginationControls
                  currentPage={currentPage}
                  totalItems={filteredOrders.length}
                  itemsPerPage={itemsPerPage}
                  onPageChange={setCurrentPage}
                />
              </>
            )}
          </div>
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <MobileBottomNav />

      <ReturnToVendorModal
        isOpen={returnModalState.isOpen}
        mode={returnModalState.mode}
        order={returnModalState.order}
        onClose={() => setReturnModalState({ isOpen: false, mode: 'echec', order: null })}
        onConfirmFailure={(orderId, reason, note) => {
          const fullNote = note ? `${reason} — ${note}` : reason;
          updateDeliveryStatus(orderId, 'echec', fullNote);
        }}
        onConfirmReturn={(orderId, payload) => {
          const summary = `Colis retourné au vendeur • Remis à ${payload.receivedByName}${payload.returnReason ? ` (${payload.returnReason})` : ''}${payload.note ? ` — ${payload.note}` : ''}`;
          updateDeliveryStatus(orderId, 'retourne_vendeur', summary, undefined, payload);
        }}
      />
    </div>
  );
};
