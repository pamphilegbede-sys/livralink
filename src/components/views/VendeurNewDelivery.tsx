import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useApp } from '../../context/AppContext';
import { Header } from '../common/Header';
import { Sidebar } from '../common/Sidebar';
import { MobileBottomNav } from '../common/MobileBottomNav';
import { GoogleMapDelivery, LatLng, OnlineCourierPin } from '../maps/GoogleMapDelivery';
import { GoogleMapsGroundingAssistant } from '../maps/GoogleMapsGroundingAssistant';
import {
  getLocationForCommune,
  calculateDistanceKm,
  BENIN_DEPARTMENTS,
  ALL_BENIN_COMMUNES,
  RouteEstimationResult,
  estimateFallbackDurationMinutes,
  formatTravelDuration,
} from '../../config/maps';
import {
  formatCoordsLabel,
  formatMapPinLabel,
  formatSelectedLocationAddress,
  matchBeninCommuneFromLocation,
  type SelectedMapLocation,
} from '../../utils/locationSync';
import { resolveOrderPaymentBreakdown } from '../../utils/paymentModes';

import {
  rankDispatchCandidates,
  courierRecordToDispatchInput,
  evaluateCourierGpsFreshness,
  computeHaversineDistanceKm,
  DEFAULT_GPS_MAX_AGE_MS,
  DEFAULT_OFFER_TIMEOUT_SECONDS,
} from '../../utils/dispatchEngine';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  Check,
  CheckCircle2,
  Clock,
  Crosshair,
  FileEdit,
  Info,
  Loader2,
  Mail,
  Map as MapIcon,
  MapPin,
  MessageCircle,
  Navigation,
  Package,
  Pencil,
  Phone,
  PlusCircle,
  Radar,
  Radio,
  Receipt,
  RotateCcw,
  Star,
  Store,
  User,
  UserCheck,
  Users,
} from 'lucide-react';

export const VendeurNewDelivery: React.FC = () => {
  const {
    couriers,
    loadEligibleCouriers,
    selectedCourier,
    setSelectedCourier,
    createDelivery,
    setCurrentView,
    navigateBack,
    showToast,
    merchantSettings,
    userProfile,
    deliveryDraft,
    setDeliveryDraft,
    firebaseUser,
    platformConfig,
    featureFlags,
    computeQuotePreview,
  } = useApp();

  // Active Wizard Step: 1 = Client, 2 = Colis & Trajet, 3 = Attribution Coursier
  const [currentStep, setCurrentStep] = useState<1 | 2 | 3>(1);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Step 1: Destinataire (TOUS VIDES par défaut à la demande du vendeur)
  const [clientName, setClientName] = useState('');
  const [clientPhone, setClientPhone] = useState('');
  const [clientEmail, setClientEmail] = useState('');
  const [clientNote, setClientNote] = useState('');

  // Fonction pour obtenir les coordonnées Google Maps de la boutique du vendeur
  const getBoutiquePosition = (settings: typeof merchantSettings): LatLng => {
    if (settings.storeCoordinates && settings.storeCoordinates.length === 2 && !isNaN(settings.storeCoordinates[0])) {
      return { lat: settings.storeCoordinates[0], lng: settings.storeCoordinates[1] };
    }
    const targetCommune = settings.storeCommune || 'Cotonou - Haie Vive';
    const loc = getLocationForCommune(targetCommune);
    if (loc && !isNaN(loc.lat)) {
      return { lat: loc.lat, lng: loc.lng };
    }
    if (settings.defaultPickupAddress) {
      const locAddr = getLocationForCommune(settings.defaultPickupAddress);
      if (locAddr && !isNaN(locAddr.lat)) return { lat: locAddr.lat, lng: locAddr.lng };
    }
    return { lat: 6.3571, lng: 2.4175 }; // Cotonou - Haie Vive par défaut
  };

  // Mode de collecte : 'store_default' (boutique par défaut) ou 'custom' (saisie libre / ailleurs)
  const [pickupMode, setPickupMode] = useState<'custom' | 'store_default'>('store_default');

  // Coordonnées GPS dynamiques Google Maps (automatiquement initialisées avec la position de la boutique)
  const [originPos, setOriginPos] = useState<LatLng | null>(() => getBoutiquePosition(merchantSettings));
  const [destinationPos, setDestinationPos] = useState<LatLng | null>(null);
  const [mapActiveTarget, setMapActiveTarget] = useState<'origin' | 'destination'>('destination');
  const [dropoffMapMeta, setDropoffMapMeta] = useState<SelectedMapLocation | null>(null);
  const [pickupMapMeta, setPickupMapMeta] = useState<SelectedMapLocation | null>(null);
  const [isResolvingDropoff, setIsResolvingDropoff] = useState(false);
  const [isResolvingPickup, setIsResolvingPickup] = useState(false);
  const dropoffReqSeqRef = useRef(0);
  const pickupReqSeqRef = useRef(0);
  const mapSectionRef = useRef<HTMLDivElement>(null);

  // Step 2: Colis & Trajet (automatiquement pré-rempli avec les coordonnées et l'adresse de la boutique active)
  const [pickupStoreName, setPickupStoreName] = useState(
    merchantSettings.storeName || userProfile?.storeName || ''
  );
  const [pickupAddress, setPickupAddress] = useState(
    merchantSettings.defaultPickupAddress || merchantSettings.storeCommune || ''
  );
  const [pickupCommune, setPickupCommune] = useState(
    merchantSettings.storeCommune || 'Cotonou - Haie Vive'
  );
  const [dropoffCommune, setDropoffCommune] = useState('');
  const [dropoffAddress, setDropoffAddress] = useState('');
  const [itemDescription, setItemDescription] = useState('');
  const [itemWeight, setItemWeight] = useState<number | ''>('');
  const [itemFormat, setItemFormat] = useState<'S' | 'M' | 'L' | 'XL'>('M');
  const [isFragile, setIsFragile] = useState<boolean>(false);
  const [deliveryType, setDeliveryType] = useState<'standard' | 'express' | 'urgent'>('standard');
  const [vehicleCategory, setVehicleCategory] = useState<'moto' | 'tricycle' | 'voiture' | 'camionnette'>('moto');
  const [promoCode, setPromoCode] = useState('');
  const [codAmount, setCodAmount] = useState<number | ''>('');
  const [customerPaymentMode, setCustomerPaymentMode] = useState<'cash_on_delivery' | 'delivery_fee_online' | 'full_online'>('cash_on_delivery');

  // Pré-remplissage sécurisé lors d'une duplication de course existante du vendeur
  useEffect(() => {
    if (!deliveryDraft) return;
    setClientName(deliveryDraft.clientName || '');
    setClientPhone(deliveryDraft.clientPhone || '');
    setClientNote(deliveryDraft.clientNote || '');
    setDropoffCommune(deliveryDraft.dropoffCommune || '');
    setDropoffAddress(deliveryDraft.dropoffAddress || '');
    if (deliveryDraft.dropoffCoordinates && deliveryDraft.dropoffCoordinates.length === 2) {
      setDestinationPos({
        lat: deliveryDraft.dropoffCoordinates[0],
        lng: deliveryDraft.dropoffCoordinates[1],
      });
    } else if (deliveryDraft.dropoffCommune) {
      const loc = getLocationForCommune(deliveryDraft.dropoffCommune);
      setDestinationPos({ lat: loc.lat, lng: loc.lng });
    }
    setItemDescription(deliveryDraft.itemDescription || '');
    setItemWeight(typeof deliveryDraft.itemWeightKg === 'number' ? deliveryDraft.itemWeightKg : '');
    setItemFormat(deliveryDraft.itemFormat || 'M');
    setIsFragile(Boolean(deliveryDraft.isFragile));
    setCodAmount(typeof deliveryDraft.itemValueCOD === 'number' ? deliveryDraft.itemValueCOD : '');
    setCurrentStep(1);
    setDeliveryDraft(null);
  }, [deliveryDraft, setDeliveryDraft]);

  // Charger la boutique par défaut et placer automatiquement le marqueur sur Google Maps
  const handleUseDefaultStore = () => {
    setPickupMode('store_default');
    const storeName = merchantSettings.storeName || userProfile?.storeName || 'Ma Boutique';
    const defaultCommune = merchantSettings.storeCommune || 'Cotonou - Haie Vive';
    const defaultAddress = merchantSettings.defaultPickupAddress || defaultCommune;
    const pos = getBoutiquePosition(merchantSettings);

    setPickupStoreName(storeName);
    setPickupCommune(defaultCommune);
    setPickupAddress(defaultAddress);
    setOriginPos(pos);
    setStep2Errors((prev) => ({ ...prev, pickupName: undefined, pickupAddress: undefined }));
    showToast(`Position par défaut de votre boutique (${storeName}) sélectionnée sur Google Maps.`, 'success');
  };

  // Revenir en saisie libre / collecte ponctuelle ailleurs (champs réinitialisés, carte libre)
  const handleUseCustomPickup = () => {
    setPickupMode('custom');
    setPickupStoreName('');
    setPickupCommune('');
    setPickupAddress('');
    setOriginPos(null);
    showToast('Mode saisie libre activé. Choisissez librement le lieu de collecte.', 'info');
  };

  // Résolution d'adresse inversée via proxy serveur sécurisé (/api/maps/reverse-geocode)
  const resolveCoordsViaServer = useCallback(
    async (lat: number, lng: number): Promise<SelectedMapLocation> => {
      const localFallback: SelectedMapLocation = {
        lat,
        lng,
        commune: matchBeninCommuneFromLocation({ lat, lng }),
        source: 'commune_fallback',
      };

      try {
        const token = firebaseUser ? await firebaseUser.getIdToken() : '';
        if (!token) return localFallback;
        const res = await fetch('/api/maps/reverse-geocode', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ latitude: lat, longitude: lng }),
        });
        if (!res.ok) return localFallback;
        const data = await res.json();
        if (data?.success && data.location && typeof data.location.commune === 'string') {
          return data.location as SelectedMapLocation;
        }
        return localFallback;
      } catch {
        return localFallback;
      }
    },
    [firebaseUser]
  );

  const applySelectedDropoffLocation = useCallback(
    (loc: SelectedMapLocation) => {
      const formattedAddress = formatSelectedLocationAddress(loc);
      setDestinationPos({ lat: loc.lat, lng: loc.lng });
      setDropoffCommune(loc.commune);
      setDropoffAddress(formattedAddress);
      setDropoffMapMeta(loc);
      setStep2Errors((prev) => ({
        ...prev,
        dropoffCommune: undefined,
        address: undefined,
      }));
      showToast(`Lieu de livraison synchronisé : ${formattedAddress}`, 'success');
    },
    [showToast]
  );

  const applySelectedOriginLocation = useCallback(
    (loc: SelectedMapLocation) => {
      const formattedAddress = formatSelectedLocationAddress(loc);
      setPickupMode('custom');
      setOriginPos({ lat: loc.lat, lng: loc.lng });
      setPickupCommune(loc.commune);
      setPickupAddress(formattedAddress);
      setPickupMapMeta(loc);
      setStep2Errors((prev) => ({
        ...prev,
        pickupAddress: undefined,
      }));
      showToast(`Lieu de collecte synchronisé : ${formattedAddress}`, 'success');
    },
    [showToast]
  );

  const handleDestinationCoordsSelected = useCallback(
    async (pos: LatLng) => {
      const seq = ++dropoffReqSeqRef.current;
      setDestinationPos(pos);
      setIsResolvingDropoff(true);
      try {
        const resolved = await resolveCoordsViaServer(pos.lat, pos.lng);
        if (seq !== dropoffReqSeqRef.current) return;
        applySelectedDropoffLocation(resolved);
      } finally {
        if (seq === dropoffReqSeqRef.current) {
          setIsResolvingDropoff(false);
        }
      }
    },
    [resolveCoordsViaServer, applySelectedDropoffLocation]
  );

  const handleOriginCoordsSelected = useCallback(
    async (pos: LatLng) => {
      const seq = ++pickupReqSeqRef.current;
      setPickupMode('custom');
      setOriginPos(pos);
      setIsResolvingPickup(true);
      try {
        const resolved = await resolveCoordsViaServer(pos.lat, pos.lng);
        if (seq !== pickupReqSeqRef.current) return;
        applySelectedOriginLocation(resolved);
      } finally {
        if (seq === pickupReqSeqRef.current) {
          setIsResolvingPickup(false);
        }
      }
    },
    [resolveCoordsViaServer, applySelectedOriginLocation]
  );

  const focusMapForTarget = (target: 'origin' | 'destination') => {
    setMapActiveTarget(target);
    mapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  // Détection GPS en un clic (avec géocodage inversé vers commune + adresse)
  const handleDetectCurrentLocation = () => {
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const lat = pos.coords.latitude;
          const lng = pos.coords.longitude;
          void handleOriginCoordsSelected({ lat, lng });
        },
        () => {
          showToast('Impossible d\'obtenir votre position GPS. Veuillez sélectionner votre commune.', 'error');
        }
      );
    } else {
      showToast('Géolocalisation non supportée par votre navigateur.', 'error');
    }
  };

  // Synchronisation des coordonnées lorsque la commune de livraison est sélectionnée
  const handleCommuneChange = (newCommune: string) => {
    setDropoffCommune(newCommune);
    setDropoffMapMeta(null);
    if (newCommune) {
      const loc = getLocationForCommune(newCommune);
      setDestinationPos({ lat: loc.lat, lng: loc.lng });
    } else {
      setDestinationPos(null);
    }
  };

  const handlePickupCommuneChange = (newCommune: string) => {
    setPickupCommune(newCommune);
    setPickupMapMeta(null);
    // L'adresse de collecte (pickupAddress) n'est JAMAIS écrasée automatiquement !
    if (newCommune) {
      const loc = getLocationForCommune(newCommune);
      setOriginPos({ lat: loc.lat, lng: loc.lng });
    } else {
      setOriginPos(null);
    }
  };

  const [routeEstimate, setRouteEstimate] = useState<RouteEstimationResult | null>(null);

  useEffect(() => {
    if (!originPos || !destinationPos) {
      setRouteEstimate(null);
    }
  }, [originPos, destinationPos]);

  // Calcul dynamique de la distance (Google Maps Routes en priorité, repli Haversine), du temps de trajet et du tarif (100 FCFA/km)
  const distanceKm = useMemo(() => {
    if (originPos && destinationPos) {
      return routeEstimate?.distanceKm ?? calculateDistanceKm(originPos, destinationPos);
    }
    return 0;
  }, [originPos, destinationPos, routeEstimate]);

  const estimatedDurationText = useMemo(() => {
    if (originPos && destinationPos) {
      return (
        routeEstimate?.durationText ||
        formatTravelDuration(
          estimateFallbackDurationMinutes(distanceKm, routeEstimate?.travelMode || 'DRIVING')
        )
      );
    }
    return '--';
  }, [originPos, destinationPos, distanceKm, routeEstimate]);

  const deliveryFee = useMemo(() => {
    if (originPos && destinationPos) {
      return computeQuotePreview({
        distanceKm,
        deliveryType: featureFlags.allowPriorityDeliveries ? deliveryType : 'standard',
        vehicleCategory,
        itemWeightKg: typeof itemWeight === 'number' ? itemWeight : 1,
        isFragile,
        promoCode: featureFlags.allowPromotions ? promoCode : undefined,
      }).finalDeliveryFeeFCFA;
    }
    return platformConfig.pricing.minDeliveryFeeFCFA || 100;
  }, [
    originPos,
    destinationPos,
    distanceKm,
    deliveryType,
    vehicleCategory,
    itemWeight,
    isFragile,
    promoCode,
    featureFlags.allowPriorityDeliveries,
    featureFlags.allowPromotions,
    platformConfig.pricing.minDeliveryFeeFCFA,
    computeQuotePreview,
  ]);

  const numericCod = typeof codAmount === 'number' ? codAmount : 0;
  const totalClient = numericCod + deliveryFee;

  // Step 3: Diffusion ouverte (tous les livreurs vérifiés), Auto GPS séquentiel, ou Attribution directe
  const [dispatchMode, setDispatchMode] = useState<'open' | 'auto' | 'direct'>('open');
  const [preferredCourierId, setPreferredCourierId] = useState<string>(merchantSettings.preferredCourierId || '');
  const [offerTimeoutSeconds, setOfferTimeoutSeconds] = useState<number>(
    merchantSettings.dispatchOfferTimeoutSeconds || DEFAULT_OFFER_TIMEOUT_SECONDS
  );
  const [selectedDriverId, setSelectedDriverId] = useState(selectedCourier?.id || couriers[0]?.id || '');
  const [filterType, setFilterType] = useState<'all' | 'nearest' | 'top'>('all');

  useEffect(() => {
    if (!firebaseUser) return;
    void loadEligibleCouriers();
    if (currentStep !== 3) return;
    const timer = window.setInterval(() => {
      void loadEligibleCouriers();
    }, 20000);
    return () => window.clearInterval(timer);
  }, [firebaseUser, currentStep, loadEligibleCouriers]);

  useEffect(() => {
    if (merchantSettings.preferredCourierId !== undefined) {
      setPreferredCourierId(merchantSettings.preferredCourierId || '');
    }
    if (merchantSettings.dispatchOfferTimeoutSeconds) {
      setOfferTimeoutSeconds(merchantSettings.dispatchOfferTimeoutSeconds);
    }
  }, [merchantSettings.preferredCourierId, merchantSettings.dispatchOfferTimeoutSeconds]);

  // Validation errors
  const [step1Errors, setStep1Errors] = useState<{ name?: string; phone?: string }>({});
  const [step2Errors, setStep2Errors] = useState<{
    address?: string;
    desc?: string;
    pickupName?: string;
    pickupAddress?: string;
    dropoffCommune?: string;
  }>({});

  const effectivePickupPoint = useMemo(() => {
    if (originPos) return originPos;
    const loc = getLocationForCommune(pickupCommune || merchantSettings.storeCommune || 'Cotonou - Haie Vive');
    return { lat: loc.lat, lng: loc.lng };
  }, [originPos, pickupCommune, merchantSettings.storeCommune]);

  const rankedDispatchPreview = useMemo(() => {
    return rankDispatchCandidates({
      pickupCoords: effectivePickupPoint,
      couriers: couriers.map((c) => courierRecordToDispatchInput(c)),
      preferredCourierId: preferredCourierId || null,
      gpsMaxAgeMs: DEFAULT_GPS_MAX_AGE_MS,
    });
  }, [effectivePickupPoint, couriers, preferredCourierId]);

  const kycVerifiedCouriers = useMemo(
    () => couriers.filter((c) => c.isKycVerified || c.kycStatus === 'valide'),
    [couriers]
  );

  const onlineVerifiedCouriers = useMemo(
    () => kycVerifiedCouriers.filter((c) => c.status === 'en_ligne' && c.isAvailable !== false),
    [kycVerifiedCouriers]
  );

  const currentSelectedDriver =
    onlineVerifiedCouriers.find((c) => c.id === selectedDriverId) || onlineVerifiedCouriers[0];

  // Couriers filtering & distance enrichment
  const displayedDrivers = useMemo(() => {
    const candidateRankMap = new Map(
      rankedDispatchPreview.candidates.map((cand, idx) => [cand.courierId, { rank: idx + 1, cand }])
    );
    return couriers
      .map((c) => {
        const gpsCheck = evaluateCourierGpsFreshness(courierRecordToDispatchInput(c), Date.now(), DEFAULT_GPS_MAX_AGE_MS);
        const liveDist =
          gpsCheck.valid && gpsCheck.coords
            ? computeHaversineDistanceKm(effectivePickupPoint, gpsCheck.coords)
            : null;
        const rankedInfo = candidateRankMap.get(c.id);
        return {
          courier: c,
          gpsCheck,
          liveDistanceKm: rankedInfo?.cand.distanceKm ?? liveDist,
          rankOrder: rankedInfo?.rank ?? null,
          isPreferred: c.id === preferredCourierId,
        };
      })
      .filter((item) => {
        if (filterType === 'nearest') {
          return item.liveDistanceKm !== null && item.liveDistanceKm <= 4.0;
        }
        if (filterType === 'top') return item.courier.rating >= 4.9;
        return true;
      })
      .sort((a, b) => {
        if (a.rankOrder !== null && b.rankOrder !== null) return a.rankOrder - b.rankOrder;
        if (a.rankOrder !== null) return -1;
        if (b.rankOrder !== null) return 1;
        return (a.liveDistanceKm ?? 9999) - (b.liveDistanceKm ?? 9999);
      });
  }, [couriers, rankedDispatchPreview.candidates, effectivePickupPoint, preferredCourierId, filterType]);

  const onlineMapCouriers = useMemo<OnlineCourierPin[]>(() => {
    return displayedDrivers
      .filter(
        ({ courier, gpsCheck }) =>
          courier.status === 'en_ligne' &&
          courier.isAvailable !== false &&
          gpsCheck.valid &&
          gpsCheck.coords
      )
      .map(({ courier, gpsCheck, liveDistanceKm }) => ({
        id: courier.id,
        name: courier.name,
        position: gpsCheck.coords!,
        vehicle: courier.vehicle,
        zone: courier.zone,
        distanceKm: liveDistanceKm,
        isSelected: dispatchMode === 'direct' && courier.id === selectedDriverId,
        status: 'en_ligne',
      }));
  }, [displayedDrivers, dispatchMode, selectedDriverId]);

  const handleSelectCourier = (courierId: string) => {
    const driver = couriers.find((c) => c.id === courierId);
    if (!driver) return;
    if (driver.status !== 'en_ligne' || driver.isAvailable === false) {
      showToast(
        driver.status === 'en_course'
          ? `${driver.name} est déjà en course. Choisissez un livreur en ligne ou l'attribution automatique.`
          : `${driver.name} est hors-ligne. Choisissez un livreur en ligne ou l'attribution automatique.`,
        'info'
      );
      return;
    }
    setSelectedDriverId(courierId);
    setDispatchMode('direct');
    setSelectedCourier(driver);
    showToast(`${driver.name} sélectionné pour l'attribution directe.`, 'info');
  };

  const validateStep1 = (): boolean => {
    const errors: { name?: string; phone?: string } = {};
    if (!clientName.trim()) {
      errors.name = 'Veuillez saisir le nom du destinataire.';
    }
    if (!clientPhone.trim()) {
      errors.phone = 'Veuillez saisir le numéro de téléphone ou WhatsApp.';
    } else if (clientPhone.trim().length < 8) {
      errors.phone = 'Le numéro de téléphone semble trop court.';
    }

    setStep1Errors(errors);
    if (Object.keys(errors).length > 0) {
      showToast('Veuillez renseigner les champs obligatoires du destinataire.', 'error');
      return false;
    }
    return true;
  };

  const validateStep2 = (): boolean => {
    const errors: {
      address?: string;
      desc?: string;
      pickupName?: string;
      pickupAddress?: string;
      dropoffCommune?: string;
    } = {};

    if (!pickupStoreName.trim()) {
      errors.pickupName = 'Veuillez saisir le nom de votre boutique.';
    }
    if (!pickupAddress.trim()) {
      errors.pickupAddress = 'Veuillez indiquer l\'adresse ou le quartier de collecte.';
    }
    if (!dropoffCommune.trim()) {
      errors.dropoffCommune = 'Veuillez sélectionner la commune de destination.';
    }
    if (!dropoffAddress.trim()) {
      errors.address = 'Veuillez préciser l\'adresse ou les repères de livraison.';
    }
    if (!itemDescription.trim()) {
      errors.desc = 'Veuillez décrire brièvement le contenu du colis.';
    }

    setStep2Errors(errors);
    if (Object.keys(errors).length > 0) {
      showToast('Veuillez renseigner tous les champs obligatoires du trajet et du colis.', 'error');
      return false;
    }
    return true;
  };

  const goToStep2 = () => {
    if (validateStep1()) {
      if (pickupMode === 'store_default') {
        const storeName = merchantSettings.storeName || userProfile?.storeName || 'Ma Boutique';
        const defaultCommune = merchantSettings.storeCommune || 'Cotonou - Haie Vive';
        const defaultAddress = merchantSettings.defaultPickupAddress || defaultCommune;
        const pos = getBoutiquePosition(merchantSettings);

        setPickupStoreName(storeName);
        setPickupCommune(defaultCommune);
        setPickupAddress(defaultAddress);
        setOriginPos(pos);
      }
      setCurrentStep(2);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const goToStep3 = () => {
    if (validateStep2()) {
      setCurrentStep(3);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleConfirmAssignment = async (forceAuto = true) => {
    if (isSubmitting) return;
    if (!featureFlags.allowNewOrders) {
      showToast("La création de nouvelles livraisons est temporairement suspendue par l'administrateur.", 'error');
      return;
    }
    if (!validateStep1()) {
      setCurrentStep(1);
      return;
    }
    if (!validateStep2()) {
      setCurrentStep(2);
      return;
    }

    const isDirect = dispatchMode === 'direct' && !forceAuto;
    const resolvedDispatchMode: 'open' | 'auto' | 'direct' = isDirect
      ? 'direct'
      : dispatchMode === 'auto'
      ? 'auto'
      : 'open';
    const assignedDriver = isDirect ? currentSelectedDriver : undefined;
    if (isDirect && !assignedDriver) {
      showToast('Aucun livreur sélectionné pour une attribution directe. Passez en mode Tous les livreurs.', 'error');
      return;
    }

    const effectiveOrigin = originPos || (pickupCommune ? getLocationForCommune(pickupCommune) : (pickupAddress.trim() ? getLocationForCommune(pickupAddress) : getLocationForCommune('Cotonou - Haie Vive')));
    const effectiveDestination = destinationPos || (dropoffCommune ? getLocationForCommune(dropoffCommune) : (dropoffAddress.trim() ? getLocationForCommune(dropoffAddress) : getLocationForCommune('Cotonou - Cadjehoun')));

    const trimmedClientEmail = clientEmail.trim();
    const effectiveDeliveryType = featureFlags.allowPriorityDeliveries ? deliveryType : 'standard';

    setIsSubmitting(true);
    try {
      const newOrder = await createDelivery({
        clientName: clientName.trim(),
        clientPhone: clientPhone.trim(),
        clientNote: clientNote.trim(),
        channel: 'WhatsApp',
        pickupLocation: {
          name: pickupStoreName.trim() || 'Boutique Vendeur',
          address: pickupAddress.trim() || (pickupCommune || 'Haie Vive, Cotonou'),
          commune: pickupCommune || 'Cotonou - Haie Vive',
          coordinates: [effectiveOrigin.lat, effectiveOrigin.lng]
        },
        dropoffLocation: {
          name: clientName.trim() || 'Destinataire',
          address: dropoffAddress.trim() || dropoffCommune,
          commune: dropoffCommune,
          coordinates: [effectiveDestination.lat, effectiveDestination.lng]
        },
        itemDescription: itemDescription.trim() || 'Colis Marchandise',
        itemWeightKg: typeof itemWeight === 'number' ? itemWeight : undefined,
        itemFormat,
        isFragile,
        deliveryType: effectiveDeliveryType,
        vehicleCategory,
        promoCode: featureFlags.allowPromotions && promoCode.trim() ? promoCode.trim() : undefined,
        itemValueCOD: numericCod,
        customerPaymentMode,
        courier: assignedDriver,
        status: assignedDriver ? 'assignee' : 'en_attente',
        statusNote: assignedDriver
          ? `Assignée au livreur (${assignedDriver.name})`
          : resolvedDispatchMode === 'open'
          ? 'Diffusée à tous les livreurs vérifiés en ligne'
          : 'Recherche automatique du livreur le plus proche en cours...'
      }, {
        ...(trimmedClientEmail ? { clientEmail: trimmedClientEmail } : {}),
        dispatchMode: resolvedDispatchMode,
        preferredCourierId: resolvedDispatchMode === 'auto' ? (preferredCourierId || null) : null,
        offerTimeoutSeconds,
      });

      if (!newOrder) {
        return;
      }

      // Redirect to tracking page
      setCurrentView('vendeur_tracking');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="flex h-full min-h-[100dvh] md:h-screen overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-['Plus_Jakarta_Sans']">
      {/* Sidebar Desktop */}
      <Sidebar />

      {/* Main View Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#faf8ff] dark:bg-slate-950 relative">
        {/* Desktop Header */}
        <div className="hidden md:block">
          <Header
            showReturn
            breadcrumbs={[
              { label: 'Tableau de bord Vendeur', view: 'vendeur_dashboard' },
              { label: 'Expéditions', view: 'vendeur_tracking' },
              { label: 'Nouvelle livraison' }
            ]}
          />
        </div>

        {/* Mobile Header */}
        <header className="md:hidden sticky top-0 z-30 w-full bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-xs border-b border-slate-200 dark:border-slate-800">
          <div className="px-4 py-2.5 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={navigateBack}
                aria-label="Retour à la page précédente"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 transition-all text-xs font-bold shadow-2xs active:scale-95 cursor-pointer"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Retour</span>
              </button>
              <div>
                <div className="flex items-center gap-1.5">
                  <span className="font-extrabold text-blue-700 dark:text-blue-400 text-sm tracking-tight">LivraLink</span>
                  <span className="inline-flex items-center px-1.5 py-0.2 rounded-full text-[10px] bg-blue-100 dark:bg-blue-900/60 text-blue-800 dark:text-blue-300 font-bold">
                    Nouvelle Course
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Étape {currentStep} sur 3
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setClientName('');
                  setClientPhone('');
                  setClientEmail('');
                  setClientNote('');
                  setDropoffAddress('');
                  setItemDescription('');
                  setCodAmount('');
                  showToast('Formulaire réinitialisé à vide.', 'info');
                }}
                className="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 text-xs font-semibold flex items-center gap-1"
                title="Vider tous les champs"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Effacer</span>
              </button>
            </div>
          </div>
        </header>

        {/* Scrollable Container */}
        <main className="flex-1 overflow-y-auto custom-scrollbar p-4 md:p-8 space-y-6 pb-28 md:pb-8">
          {/* Top Title & Step Indicator Banner */}
          <div className="bg-white dark:bg-slate-900 rounded-3xl p-5 sm:p-6 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-xs font-bold text-blue-600 dark:text-blue-400 mb-1 uppercase tracking-wide">
                <PlusCircle className="w-4 h-4" />
                <span>Création de course Vendeur</span>
              </div>
              <h1 className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white tracking-tight">
                {currentStep === 1 && '1. Destinataire'}
                {currentStep === 2 && '2. Colis & Trajet'}
                {currentStep === 3 && '3. Attribution du livreur'}
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                {currentStep === 1 && 'Nom, numéro WhatsApp et instructions de remise.'}
                {currentStep === 2 && 'Points de collecte et de livraison, contenu et montant COD.'}
                {currentStep === 3 && 'Attribution automatique au livreur disponible le plus proche ou choix direct.'}
              </p>
            </div>

            {/* Interactive Step Navigation Pills */}
            <div className="flex items-center gap-1.5 p-1 bg-slate-100 dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 text-xs font-bold self-start md:self-auto overflow-x-auto">
              <button
                type="button"
                onClick={() => setCurrentStep(1)}
                className={`px-3.5 py-2 rounded-xl flex items-center gap-1.5 transition-all cursor-pointer ${
                  currentStep === 1
                    ? 'bg-blue-600 text-white shadow-xs'
                    : clientName && clientPhone
                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <span>1. Client</span>
                {clientName && clientPhone && currentStep !== 1 && (
                  <Check className="w-3 h-3" />
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  if (validateStep1()) setCurrentStep(2);
                }}
                className={`px-3.5 py-2 rounded-xl flex items-center gap-1.5 transition-all cursor-pointer ${
                  currentStep === 2
                    ? 'bg-blue-600 text-white shadow-xs'
                    : dropoffAddress && itemDescription
                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <span>2. Colis</span>
                {dropoffAddress && itemDescription && currentStep !== 2 && (
                  <Check className="w-3 h-3" />
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  if (validateStep1() && validateStep2()) setCurrentStep(3);
                }}
                className={`px-3.5 py-2 rounded-xl flex items-center gap-1.5 transition-all cursor-pointer ${
                  currentStep === 3
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <span>3. Attribution GPS</span>
              </button>
            </div>
          </div>

          {/* =========================================================================
              ÉTAPE 1 : DESTINATAIRE (CLIENT)
             ========================================================================= */}
          {currentStep === 1 && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              <div className="lg:col-span-8 bg-white dark:bg-slate-900 rounded-3xl p-6 sm:p-8 border border-slate-200 dark:border-slate-800 shadow-xs space-y-6">
                <div className="border-b border-slate-100 dark:border-slate-800 pb-4">
                  <h2 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <span className="p-2 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 inline-flex">
                      <User className="w-4 h-4" />
                    </span>
                    <span>Informations du Destinataire</span>
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                    Ces coordonnées permettront au livreur de contacter votre client et de confirmer la livraison par code OTP.
                  </p>
                </div>

                <div className="space-y-5">
                  {/* Nom du client */}
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">
                      Nom complet du client <span className="text-red-500">*</span>
                    </label>
                    <div className="relative">
                      <span className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                        <User className="w-4 h-4" />
                      </span>
                      <input
                        type="text"
                        value={clientName}
                        onChange={(e) => {
                          setClientName(e.target.value);
                          if (step1Errors.name) setStep1Errors({ ...step1Errors, name: undefined });
                        }}
                        placeholder="Ex: Reine Dossou, M. Bio, Mme Mensah, Jean Agossa..."
                        className={`w-full pl-10 pr-4 py-3 rounded-2xl border text-sm transition-all outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 ${
                          step1Errors.name
                            ? 'border-red-400 bg-red-50/30 dark:bg-red-950/30 focus:ring-2 focus:ring-red-400'
                            : 'border-slate-300 dark:border-slate-700 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-900/40'
                        }`}
                        autoFocus
                      />
                    </div>
                    {step1Errors.name && (
                      <p className="text-[11px] text-red-600 dark:text-red-400 font-semibold mt-1 flex items-center gap-1">
                        <AlertCircle className="w-3 h-3 shrink-0" />
                        {step1Errors.name}
                      </p>
                    )}
                  </div>

                  {/* Numéro Téléphone / WhatsApp */}
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-1.5 mb-1.5">
                      <label className="text-xs font-bold text-slate-700 dark:text-slate-300">
                        Numéro Téléphone &amp; WhatsApp <span className="text-red-500">*</span>
                      </label>
                      <span className="text-[10px] text-emerald-700 dark:text-emerald-300 font-bold bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 rounded-full flex items-center gap-1 shrink-0">
                        <MessageCircle className="w-3 h-3" />
                        WhatsApp Bénin (+229)
                      </span>
                    </div>
                    <div className="relative">
                      <span className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                        <Phone className="w-4 h-4" />
                      </span>
                      <input
                        type="tel"
                        value={clientPhone}
                        onChange={(e) => {
                          setClientPhone(e.target.value);
                          if (step1Errors.phone) setStep1Errors({ ...step1Errors, phone: undefined });
                        }}
                        placeholder="Ex: +229 97 12 34 56 ou 61 00 11 22"
                        className={`w-full pl-10 pr-4 py-3 rounded-2xl border text-sm transition-all outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 ${
                          step1Errors.phone
                            ? 'border-red-400 bg-red-50/30 dark:bg-red-950/30 focus:ring-2 focus:ring-red-400'
                            : 'border-slate-300 dark:border-slate-700 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-900/40'
                        }`}
                      />
                    </div>
                    {step1Errors.phone && (
                      <p className="text-[11px] text-red-600 dark:text-red-400 font-semibold mt-1 flex items-center gap-1">
                        <AlertCircle className="w-3 h-3 shrink-0" />
                        {step1Errors.phone}
                      </p>
                    )}
                  </div>

                  {/* Email du client (Optionnel) */}
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">
                      Adresse e-mail du client (Optionnel - pour envoi du code OTP)
                    </label>
                    <div className="relative">
                      <span className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                        <Mail className="w-4 h-4" />
                      </span>
                      <input
                        type="email"
                        value={clientEmail}
                        onChange={(e) => setClientEmail(e.target.value)}
                        placeholder="Ex: client@exemple.com"
                        className="w-full pl-10 pr-4 py-3 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-900/40 text-sm transition-all outline-none"
                      />
                    </div>
                  </div>

                  {/* Note / Consignes de livraison */}
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">
                      Consignes particulières pour le coursier (Optionnel)
                    </label>
                    <div className="relative">
                      <span className="absolute top-3 left-3.5 pointer-events-none text-slate-400">
                        <FileEdit className="w-4 h-4" />
                      </span>
                      <textarea
                        rows={3}
                        value={clientNote}
                        onChange={(e) => setClientNote(e.target.value)}
                        placeholder="Ex: Appeler avant le départ pour confirmation, sonner à la porte métallique noire, 2ème étage..."
                        className="w-full pl-10 pr-4 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-900/40 text-sm transition-all outline-none resize-none"
                      />
                    </div>
                    <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                      Cette consigne apparaîtra sur l'application du livreur lors de la prise en charge.
                    </p>
                  </div>
                </div>

                {/* Step 1 Actions */}
                <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setCurrentView('vendeur_dashboard')}
                    className="min-h-[44px] px-5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold transition-all flex items-center justify-center cursor-pointer"
                  >
                    Annuler
                  </button>

                  <button
                    type="button"
                    onClick={goToStep2}
                    className="min-h-[44px] px-6 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs shadow-md shadow-blue-600/20 active:scale-95 transition-all flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <span>Continuer vers Colis &amp; Trajet</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Side Assistance Box */}
              <div className="lg:col-span-4 space-y-4">
                <div className="bg-white dark:bg-slate-900 rounded-3xl p-5 border border-slate-200 dark:border-slate-800 shadow-xs space-y-2.5">
                  <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
                    <BadgeCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    <span>Validation Anti-Litige</span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                    Lien de suivi et code OTP transmis automatiquement au destinataire dès le départ du livreur.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* =========================================================================
              ÉTAPE 2 : COLIS & TRAJET
             ========================================================================= */}
          {currentStep === 2 && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              <div className="lg:col-span-8 bg-white dark:bg-slate-900 rounded-3xl p-6 sm:p-8 border border-slate-200 dark:border-slate-800 shadow-xs space-y-6">
                <div className="border-b border-slate-100 dark:border-slate-800 pb-4">
                  <h2 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <span className="p-2 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 inline-flex">
                      <Package className="w-4 h-4" />
                    </span>
                    <span>Détails du Colis &amp; Trajet de Livraison</span>
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                    Précisez le lieu de départ (votre boutique), la commune d'arrivée et les caractéristiques du colis.
                  </p>
                </div>

                <div className="space-y-5">
                  {/* Choix du lieu de collecte : Boutique par défaut OU Collecte ponctuelle ailleurs */}
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 p-1.5 bg-slate-100 dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700">
                      <button
                        type="button"
                        onClick={handleUseDefaultStore}
                        className={`flex-1 min-w-[220px] py-2.5 px-3.5 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-2 cursor-pointer ${
                          pickupMode === 'store_default'
                            ? 'bg-blue-600 text-white shadow-md ring-2 ring-blue-600/30'
                            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-transparent'
                        }`}
                      >
                        <Store className="w-4 h-4" />
                        <span>Ma boutique (par défaut)</span>
                        {pickupMode === 'store_default' && (
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-300" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={handleUseCustomPickup}
                        className={`flex-1 min-w-[220px] py-2.5 px-3.5 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-2 cursor-pointer ${
                          pickupMode === 'custom'
                            ? 'bg-white dark:bg-slate-900 text-blue-700 dark:text-blue-400 shadow-md border border-slate-200 dark:border-slate-700 ring-2 ring-blue-500/20'
                            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-transparent'
                        }`}
                      >
                        <MapPin className="w-4 h-4" />
                        <span>Autre point de collecte</span>
                        {pickupMode === 'custom' && (
                          <CheckCircle2 className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                        )}
                      </button>
                    </div>

                    {pickupMode === 'store_default' ? (
                      <div className="p-3.5 rounded-2xl bg-gradient-to-r from-blue-50 to-indigo-50 dark:from-blue-950/40 dark:to-indigo-950/40 border border-blue-200 dark:border-blue-800/70 text-xs text-blue-900 dark:text-blue-100 flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-xl bg-blue-600 text-white flex items-center justify-center shrink-0 shadow-xs">
                            <Store className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-bold text-slate-900 dark:text-white">
                                {pickupStoreName || 'Boutique Vendeur'}
                              </span>
                              <span className="px-2 py-0.5 rounded-full text-[10px] bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 font-extrabold flex items-center gap-1 border border-emerald-200 dark:border-emerald-800">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                                Localisé sur carte {originPos ? `(${originPos.lat.toFixed(4)}, ${originPos.lng.toFixed(4)})` : ''}
                              </span>
                            </div>
                            <p className="text-slate-600 dark:text-slate-300 text-[11px] mt-0.5">
                              {pickupCommune || 'Bénin'} • {pickupAddress || 'Adresse enregistrée'}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={handleUseCustomPickup}
                          className="text-[11px] font-bold text-blue-700 dark:text-blue-300 hover:underline shrink-0 bg-white dark:bg-slate-800 px-2.5 py-1.5 rounded-xl border border-blue-200 dark:border-blue-800 shadow-2xs hover:bg-blue-50 dark:hover:bg-slate-700 transition-colors"
                        >
                          Modifier
                        </button>
                      </div>
                    ) : (
                      <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <MapPin className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                          <span>
                            Indiquez l&apos;adresse et la commune où récupérer le colis.
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={handleUseDefaultStore}
                          className="text-[11px] font-bold text-blue-600 dark:text-blue-400 hover:underline shrink-0 bg-white dark:bg-slate-800 px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 shadow-2xs hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
                        >
                          Ma boutique
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Point de ramassage (Origine) */}
                  <div className="p-4 rounded-2xl bg-white dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 shadow-xs space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                        <Store className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                        <span>Coordonnées du Point de Collecte (Origine)</span>
                      </span>
                      <button
                        type="button"
                        onClick={handleDetectCurrentLocation}
                        className="text-[10px] font-bold text-blue-600 dark:text-blue-300 hover:text-blue-800 bg-blue-50 dark:bg-blue-950/60 hover:bg-blue-100 dark:hover:bg-blue-900/60 px-2 py-1 rounded-lg border border-blue-200 dark:border-blue-800 flex items-center gap-1 transition-colors cursor-pointer shrink-0"
                        title="Remplir avec votre position GPS réelle"
                      >
                        <Crosshair className="w-3.5 h-3.5" />
                        <span>Détecter GPS</span>
                      </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                          Nom de la boutique ou lieu <span className="text-red-500">*</span>
                        </label>
                        <input
                          type="text"
                          value={pickupStoreName}
                          onChange={(e) => {
                            setPickupStoreName(e.target.value);
                            if (step2Errors.pickupName) setStep2Errors({ ...step2Errors, pickupName: undefined });
                          }}
                          placeholder="Ex: Ma Boutique, Dépôt Sarah..."
                          className={`w-full text-xs p-2.5 rounded-xl border outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 ${
                            step2Errors.pickupName
                              ? 'border-red-400 bg-red-50/30 dark:bg-red-950/30 focus:ring-2 focus:ring-red-400'
                              : 'border-slate-300 dark:border-slate-700 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-900/40'
                          }`}
                        />
                        {step2Errors.pickupName && (
                          <p className="text-[11px] text-red-600 dark:text-red-400 font-semibold mt-1 flex items-center gap-1">
                            <AlertCircle className="w-3 h-3 shrink-0" />
                            {step2Errors.pickupName}
                          </p>
                        )}
                      </div>
                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                            Commune de collecte (Bénin)
                          </label>
                          <span className="text-[10px] text-blue-600 dark:text-blue-400 font-medium">77 communes</span>
                        </div>
                        <select
                          value={pickupCommune}
                          onChange={(e) => handlePickupCommuneChange(e.target.value)}
                          className="w-full text-xs p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 focus:border-blue-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-medium"
                        >
                          <option value="">-- Choisir la commune de collecte (Bénin) --</option>
                          {BENIN_DEPARTMENTS.map((dept) => (
                            <optgroup key={dept.code} label={dept.name}>
                              {dept.communes.map((commune) => (
                                <option key={commune} value={commune}>
                                  {commune}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                          Adresse / Quartier de collecte <span className="text-red-500">*</span>
                        </label>
                        <input
                          type="text"
                          value={pickupAddress}
                          onChange={(e) => {
                            setPickupAddress(e.target.value);
                            if (step2Errors.pickupAddress) setStep2Errors({ ...step2Errors, pickupAddress: undefined });
                          }}
                          placeholder="Adresse ou quartier de collecte"
                          className={`w-full text-xs p-2.5 rounded-xl border outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 ${
                            step2Errors.pickupAddress
                              ? 'border-red-400 bg-red-50/30 dark:bg-red-950/30 focus:ring-2 focus:ring-red-400'
                              : 'border-slate-300 dark:border-slate-700 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-900/40'
                          }`}
                        />
                        {step2Errors.pickupAddress && (
                          <p className="text-[11px] text-red-600 dark:text-red-400 font-semibold mt-1 flex items-center gap-1">
                            <AlertCircle className="w-3 h-3 shrink-0" />
                            {step2Errors.pickupAddress}
                          </p>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Destination */}
                  <div className="space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-1 mb-1">
                          <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                            Commune de livraison <span className="text-red-500">*</span>
                          </label>
                          <span className="text-[10px] font-bold text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/60 px-2 py-0.5 rounded-full border border-blue-200 dark:border-blue-800 shrink-0">
                            77 communes (12 dép.)
                          </span>
                        </div>
                        <select
                          value={dropoffCommune}
                          onChange={(e) => {
                            handleCommuneChange(e.target.value);
                            if (step2Errors.dropoffCommune) setStep2Errors({ ...step2Errors, dropoffCommune: undefined });
                          }}
                          className={`w-full text-xs p-2.5 rounded-xl border outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-medium ${
                            step2Errors.dropoffCommune
                              ? 'border-red-400 bg-red-50/30 dark:bg-red-950/30 focus:ring-2 focus:ring-red-400'
                              : 'border-slate-300 dark:border-slate-700 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-900/40'
                          }`}
                        >
                          <option value="">-- Sélectionner la commune de livraison (77 communes) --</option>
                          {BENIN_DEPARTMENTS.map((dept) => (
                            <optgroup key={dept.code} label={dept.name}>
                              {dept.communes.map((commune) => (
                                <option key={commune} value={commune}>
                                  {commune}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                        {step2Errors.dropoffCommune && (
                          <p className="text-[11px] text-red-600 dark:text-red-400 font-semibold mt-1 flex items-center gap-1">
                            <AlertCircle className="w-3 h-3 shrink-0" />
                            {step2Errors.dropoffCommune}
                          </p>
                        )}
                      </div>

                      <div className="sm:col-span-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                          <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                            Adresse exacte / Repères de livraison <span className="text-red-500">*</span>
                          </label>
                          <button
                            type="button"
                            onClick={() => focusMapForTarget('destination')}
                            className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 px-2 py-0.5 rounded-lg border border-emerald-200 dark:border-emerald-800 flex items-center gap-1 transition-colors cursor-pointer shrink-0"
                          >
                            <MapPin className="w-3 h-3" />
                            <span>{destinationPos ? 'Ajuster sur la carte' : 'Choisir sur la carte'}</span>
                          </button>
                        </div>
                        <input
                          type="text"
                          value={dropoffAddress}
                          onChange={(e) => {
                            setDropoffAddress(e.target.value);
                            if (step2Errors.address) setStep2Errors({ ...step2Errors, address: undefined });
                          }}
                          placeholder="Saisissez l’adresse ou cliquez / recherchez un lieu sur la carte ci-dessous..."
                          className={`w-full text-xs p-2.5 rounded-xl border outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 ${
                            step2Errors.address
                              ? 'border-red-400 bg-red-50/30 dark:bg-red-950/30 focus:ring-2 focus:ring-red-400'
                              : dropoffMapMeta && destinationPos
                              ? 'border-emerald-400 dark:border-emerald-600 focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 dark:focus:ring-emerald-900/40'
                              : 'border-slate-300 dark:border-slate-700 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-900/40'
                          }`}
                        />
                        {step2Errors.address && (
                          <p className="text-[11px] text-red-600 dark:text-red-400 font-semibold mt-1 flex items-center gap-1">
                            <AlertCircle className="w-3 h-3 shrink-0" />
                            {step2Errors.address}
                          </p>
                        )}
                        {isResolvingDropoff && (
                          <p className="text-[11px] text-blue-600 dark:text-blue-400 font-semibold mt-1 flex items-center gap-1.5">
                            <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                            <span>Synchronisation de l’adresse sélectionnée sur la carte…</span>
                          </p>
                        )}
                        {!isResolvingDropoff && dropoffMapMeta && destinationPos && (
                          <div className="mt-1.5 px-2.5 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                            <span className="flex items-center gap-1.5 text-emerald-800 dark:text-emerald-200 font-semibold min-w-0">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                              <span className="truncate">
                                Synchronisé carte ({dropoffMapMeta.source === 'google_places' ? 'Google Places' : dropoffMapMeta.source === 'google_geocoding' ? 'Google Maps' : 'Repère GPS'}) · {dropoffCommune}
                              </span>
                            </span>
                            <span className="font-mono text-[10px] text-emerald-700 dark:text-emerald-300 shrink-0">
                              {formatCoordsLabel(destinationPos)}
                            </span>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Intégration Google Maps Interactive & Calculateur de Distance (100 FCFA/km) */}
                    <div ref={mapSectionRef} className="pt-2 space-y-2 scroll-mt-6">
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <label className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                          <Navigation className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                          <span>Carte interactive — Rechercher ou cliquer le lieu</span>
                        </label>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setOriginPos(null);
                              setDestinationPos(null);
                              setPickupMapMeta(null);
                              setDropoffMapMeta(null);
                              showToast('Positions réinitialisées sur la carte.', 'info');
                            }}
                            className="text-[10px] font-bold text-slate-500 dark:text-slate-300 hover:text-slate-800 dark:hover:text-white px-2 py-0.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 cursor-pointer"
                          >
                            Effacer les pins
                          </button>
                          <span className="text-[11px] font-bold text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/60 px-2.5 py-0.5 rounded-lg border border-blue-200 dark:border-blue-800">
                            Tarification : {platformConfig.pricing.pricePerKmFCFA} {platformConfig.general.currency} / km
                          </span>
                        </div>
                      </div>

                      <GoogleMapDelivery
                        origin={originPos}
                        destination={destinationPos}
                        originLabel={
                          pickupStoreName.trim() ||
                          formatMapPinLabel(pickupMapMeta, 'Point Collecte (Boutique)')
                        }
                        destinationLabel={
                          dropoffAddress.trim()
                            ? dropoffAddress.trim().length > 34
                              ? `${dropoffAddress.trim().slice(0, 33)}…`
                              : dropoffAddress.trim()
                            : formatMapPinLabel(
                                dropoffMapMeta,
                                `${clientName || 'Client'} (${dropoffCommune || 'Livraison'})`
                              )
                        }
                        onlineCouriers={onlineMapCouriers}
                        onSelectOnlineCourier={handleSelectCourier}
                        interactive={true}
                        showSearchBar={true}
                        isResolvingLocation={isResolvingDropoff || isResolvingPickup}
                        onOriginPlaceSelect={applySelectedOriginLocation}
                        onDestinationPlaceSelect={applySelectedDropoffLocation}
                        onOriginChange={(pos) => {
                          void handleOriginCoordsSelected(pos);
                        }}
                        onDestinationChange={(pos) => {
                          void handleDestinationCoordsSelected(pos);
                        }}
                        activeTarget={mapActiveTarget}
                        onActiveTargetChange={setMapActiveTarget}
                        onRouteCalculated={setRouteEstimate}
                        heightClass="h-[310px]"
                      />

                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 p-3 rounded-2xl bg-gradient-to-r from-blue-50/80 to-indigo-50/80 dark:from-blue-950/40 dark:to-indigo-950/40 border border-blue-200 dark:border-blue-800/70 text-xs">
                        <div>
                          <span className="text-[10px] text-slate-500 dark:text-slate-400 font-semibold block">Distance calculée</span>
                          <span className="text-sm font-black text-blue-900 dark:text-blue-200">
                            {originPos && destinationPos ? `${distanceKm} km` : 'En attente des 2 points'}
                          </span>
                        </div>
                        <div>
                          <span className="text-[10px] text-slate-500 dark:text-slate-400 font-semibold block">
                            Frais livraison ({platformConfig.pricing.pricePerKmFCFA} F/km)
                          </span>
                          <span className="text-sm font-black text-emerald-700 dark:text-emerald-400">
                            {originPos && destinationPos ? `${deliveryFee.toLocaleString('fr-FR')} ${platformConfig.general.currency}` : 'Calcul automatique'}
                          </span>
                        </div>
                        <div className="col-span-2 sm:col-span-1">
                          <span className="text-[10px] text-slate-500 dark:text-slate-400 font-semibold block">
                            Temps de trajet estimé {routeEstimate?.source === 'google_routes' ? '(Google Maps)' : ''}
                          </span>
                          <span className="text-sm font-extrabold text-indigo-800 dark:text-indigo-300 flex items-center gap-1">
                            <Clock className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                            <span>{originPos && destinationPos ? `~${estimatedDurationText}` : '--'}</span>
                          </span>
                        </div>
                      </div>

                      <GoogleMapsGroundingAssistant
                        title="Vérifier un lieu ou repère avec Google Maps IA"
                        subtitle="Confirmez un carrefour, une pharmacie ou un repère informel transmis par le client."
                        initialQuery={
                          dropoffAddress.trim()
                            ? `${dropoffAddress.trim()}${dropoffCommune ? `, ${dropoffCommune}` : ''}`
                            : dropoffCommune || ''
                        }
                        commune={dropoffCommune || pickupCommune}
                        coordinates={destinationPos || originPos}
                        context="dropoff"
                        defaultCollapsed={true}
                        quickSuggestions={[
                          ...(dropoffAddress.trim() || dropoffCommune
                            ? [
                                {
                                  label: 'Vérifier livraison',
                                  query: `${dropoffAddress.trim() || 'Centre'} ${dropoffCommune || ''}`.trim(),
                                  context: 'dropoff' as const,
                                  commune: dropoffCommune || undefined,
                                  coordinates: destinationPos,
                                },
                              ]
                            : []),
                          ...(pickupAddress.trim() || pickupCommune
                            ? [
                                {
                                  label: 'Vérifier collecte',
                                  query: `${pickupStoreName ? `${pickupStoreName}, ` : ''}${pickupAddress.trim() || pickupCommune}`.trim(),
                                  context: 'pickup' as const,
                                  commune: pickupCommune || undefined,
                                  coordinates: originPos,
                                },
                              ]
                            : []),
                          {
                            label: 'Repères proches',
                            query: `Repères principaux et points d'accès pour livraison à ${dropoffCommune || pickupCommune || 'Cotonou'}`,
                            context: 'dropoff' as const,
                            commune: dropoffCommune || pickupCommune || undefined,
                            coordinates: destinationPos || originPos,
                          },
                        ]}
                        selectPlaceLabel="Utiliser pour livraison"
                        onSelectPlace={(place) => {
                          setDropoffAddress((prev) => {
                            const existing = prev.trim();
                            if (!existing) return place.title;
                            if (existing.toLowerCase().includes(place.title.toLowerCase())) return existing;
                            return `${existing} (Repère : ${place.title})`;
                          });
                          setStep2Errors((prev) => ({ ...prev, address: undefined }));
                          showToast(`Repère Google Maps ajouté à l'adresse : ${place.title}`, 'success');
                        }}
                      />
                    </div>
                  </div>

                  {/* Description du colis */}
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                      Description du contenu du colis <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={itemDescription}
                      onChange={(e) => {
                        setItemDescription(e.target.value);
                        if (step2Errors.desc) setStep2Errors({ ...step2Errors, desc: undefined });
                      }}
                      placeholder="Ex: Robe de soirée, sac à main, coffret cosmétique, paire de baskets..."
                      className={`w-full text-xs p-3 rounded-2xl border outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 ${
                        step2Errors.desc
                          ? 'border-red-400 bg-red-50/30 dark:bg-red-950/30 focus:ring-2 focus:ring-red-400'
                          : 'border-slate-300 dark:border-slate-700 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-900/40'
                      }`}
                    />
                    {step2Errors.desc && (
                      <p className="text-[11px] text-red-600 dark:text-red-400 font-semibold mt-1 flex items-center gap-1">
                        <AlertCircle className="w-3 h-3 shrink-0" />
                        {step2Errors.desc}
                      </p>
                    )}
                  </div>

                  {/* Format & Poids & Fragile */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-1">
                    <div>
                      <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Format colis</label>
                      <div className="grid grid-cols-4 gap-1">
                        {(['S', 'M', 'L', 'XL'] as const).map((fmt) => (
                          <button
                            key={fmt}
                            type="button"
                            onClick={() => setItemFormat(fmt)}
                            className={`py-2 text-xs font-bold rounded-xl border transition-all ${
                              itemFormat === fmt
                                ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                                : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700'
                            }`}
                          >
                            {fmt}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Poids approx. (kg)</label>
                      <input
                        type="number"
                        min="0.1"
                        step="0.1"
                        value={itemWeight}
                        onChange={(e) => setItemWeight(parseFloat(e.target.value) || 1)}
                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:border-blue-600 outline-none"
                      />
                    </div>

                    <div className="flex flex-col justify-end">
                      <label className="flex items-center gap-2 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors">
                        <input
                          type="checkbox"
                          checked={isFragile}
                          onChange={(e) => setIsFragile(e.target.checked)}
                          className="w-4 h-4 text-blue-600 rounded border-slate-300 dark:border-slate-600"
                        />
                        <span className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1">
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                          <span>Fragile</span>
                        </span>
                      </label>
                    </div>
                  </div>

                  {/* Type de livraison, Véhicule & Code Promo */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-1">
                    <div>
                      <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Priorité de livraison</label>
                      <select
                        value={featureFlags.allowPriorityDeliveries ? deliveryType : 'standard'}
                        onChange={(e) => setDeliveryType(e.target.value as any)}
                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:border-blue-600 outline-none"
                      >
                        <option value="standard">Standard (x{platformConfig.pricing.deliveryTypes.standardMultiplier})</option>
                        {featureFlags.allowPriorityDeliveries && (
                          <>
                            <option value="express">Express (x{platformConfig.pricing.deliveryTypes.expressMultiplier})</option>
                            <option value="urgent">Urgent (x{platformConfig.pricing.deliveryTypes.urgentMultiplier})</option>
                          </>
                        )}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Véhicule souhaité</label>
                      <select
                        value={vehicleCategory}
                        onChange={(e) => setVehicleCategory(e.target.value as any)}
                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:border-blue-600 outline-none"
                      >
                        <option value="moto">Moto (x{platformConfig.pricing.vehicleMultipliers.moto})</option>
                        <option value="tricycle">Tricycle (x{platformConfig.pricing.vehicleMultipliers.tricycle})</option>
                        <option value="voiture">Voiture (x{platformConfig.pricing.vehicleMultipliers.voiture})</option>
                        <option value="camionnette">Camionnette (x{platformConfig.pricing.vehicleMultipliers.camionnette})</option>
                      </select>
                    </div>

                    {featureFlags.allowPromotions && (
                      <div>
                        <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Code promo (optionnel)</label>
                        <input
                          type="text"
                          value={promoCode}
                          onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                          placeholder="Ex: PROMO10"
                          className="w-full text-xs p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 font-mono uppercase focus:border-blue-600 outline-none"
                        />
                      </div>
                    )}
                  </div>

                  {/* Montant COD (Paiement à la livraison) */}
                  <div className="p-4 rounded-2xl bg-gradient-to-br from-blue-50 to-indigo-50 dark:from-blue-950/40 dark:to-indigo-950/40 border border-blue-200 dark:border-blue-800/70 space-y-3">
                    <div className="flex items-center justify-between">
                      <div>
                        <span className="text-xs font-black text-slate-900 dark:text-white block">
                          Montant Marchandise à Encaisser (COD)
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          Saisir 0 si le client a déjà réglé sa commande
                        </span>
                      </div>
                      <span className="text-xs font-bold text-blue-700 dark:text-blue-300 bg-blue-100 dark:bg-blue-900/60 px-2 py-0.5 rounded-full">
                        FCFA
                      </span>
                    </div>

                    <div className="relative">
                      <input
                        type="number"
                        min="0"
                        step="500"
                        value={codAmount === '' ? '' : codAmount}
                        onChange={(e) => {
                          const val = e.target.value;
                          setCodAmount(val === '' ? '' : Math.max(0, parseInt(val, 10) || 0));
                        }}
                        placeholder="0 (si prépayé) ou ex: 15000"
                        className="w-full text-base font-extrabold text-slate-900 dark:text-white p-3 rounded-xl border border-blue-300 dark:border-blue-700 focus:border-blue-600 outline-none bg-white dark:bg-slate-800 placeholder:text-slate-400 dark:placeholder:text-slate-500"
                      />
                    </div>

                    {/* Synthèse Tarification & Répartition selon l'option choisie */}
                    {(() => {
                      const numericCodPreview = typeof codAmount === 'number' ? codAmount : 0;
                      const breakdown = resolveOrderPaymentBreakdown({
                        customerPaymentMode,
                        itemValueCOD: numericCodPreview,
                        deliveryFee,
                      });
                      return (
                        <>
                          <div className="pt-2 border-t border-blue-200/60 dark:border-blue-800/60 grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                            <div className="bg-white/80 dark:bg-slate-800/80 rounded-xl p-2.5 border border-blue-100 dark:border-blue-900/50">
                              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                                À payer via SasPay
                              </span>
                              <strong className="font-mono text-sm text-blue-700 dark:text-blue-300">
                                {breakdown.onlinePayableFCFA.toLocaleString('fr-FR')} FCFA
                              </strong>
                            </div>
                            <div className="bg-white/80 dark:bg-slate-800/80 rounded-xl p-2.5 border border-blue-100 dark:border-blue-900/50">
                              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                                À encaisser par le livreur
                              </span>
                              <strong className="font-mono text-sm text-emerald-700 dark:text-emerald-300">
                                {breakdown.cashToCollectByCourierFCFA.toLocaleString('fr-FR')} FCFA
                              </strong>
                            </div>
                            <div className="bg-white/80 dark:bg-slate-800/80 rounded-xl p-2.5 border border-blue-100 dark:border-blue-900/50">
                              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                                Frais de livraison
                              </span>
                              <strong className="font-mono text-sm text-slate-900 dark:text-white">
                                {deliveryFee.toLocaleString('fr-FR')} FCFA
                              </strong>
                            </div>
                          </div>

                          {/* 3 Options de paiement client */}
                          <div className="pt-3 border-t border-blue-200/60 dark:border-blue-800/60 space-y-2.5">
                            <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300 block">
                              Option de paiement du client (LivraLink &amp; SasPay)
                            </span>
                            <div className="grid grid-cols-1 gap-2">
                              <button
                                type="button"
                                onClick={() => setCustomerPaymentMode('cash_on_delivery')}
                                className={`p-3 rounded-xl border text-left text-xs transition-colors cursor-pointer ${
                                  customerPaymentMode === 'cash_on_delivery'
                                    ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                                    : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-300'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2 font-bold">
                                  <span>Option 1 · Main à main (Produit + Livraison)</span>
                                  <span className="font-mono text-[11px] shrink-0">
                                    {(numericCodPreview + deliveryFee).toLocaleString('fr-FR')} F au livreur
                                  </span>
                                </div>
                                <div className={`text-[10px] font-normal mt-1 ${customerPaymentMode === 'cash_on_delivery' ? 'text-blue-100' : 'text-slate-500 dark:text-slate-400'}`}>
                                  Le client règle tout en main à main au livreur ; le livreur s&apos;acquitte ensuite de la commission LivraLink.
                                </div>
                              </button>

                              <button
                                type="button"
                                onClick={() => setCustomerPaymentMode('delivery_fee_online')}
                                className={`p-3 rounded-xl border text-left text-xs transition-colors cursor-pointer ${
                                  customerPaymentMode === 'delivery_fee_online'
                                    ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                                    : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-300'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2 font-bold">
                                  <span>Option 2 · Livraison seule en ligne (SasPay)</span>
                                  <span className="font-mono text-[11px] shrink-0">
                                    {deliveryFee.toLocaleString('fr-FR')} F en ligne
                                  </span>
                                </div>
                                <div className={`text-[10px] font-normal mt-1 ${customerPaymentMode === 'delivery_fee_online' ? 'text-blue-100' : 'text-slate-500 dark:text-slate-400'}`}>
                                  Produit réglé au vendeur hors LivraLink. Le client paie uniquement la livraison via SasPay ; commission déduite automatiquement après confirmation (0 dette livreur).
                                </div>
                              </button>

                              <button
                                type="button"
                                onClick={() => setCustomerPaymentMode('full_online')}
                                className={`p-3 rounded-xl border text-left text-xs transition-colors cursor-pointer ${
                                  customerPaymentMode === 'full_online'
                                    ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                                    : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-300'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2 font-bold">
                                  <span>Option 3 · Tout payer en ligne (Produit + Livraison)</span>
                                  <span className="font-mono text-[11px] shrink-0">
                                    {(numericCodPreview + deliveryFee).toLocaleString('fr-FR')} F en ligne
                                  </span>
                                </div>
                                <div className={`text-[10px] font-normal mt-1 ${customerPaymentMode === 'full_online' ? 'text-blue-100' : 'text-slate-500 dark:text-slate-400'}`}>
                                  Paiement intégral via SasPay. Après confirmation de livraison, la commission est déduite et le prix produit ({numericCodPreview.toLocaleString('fr-FR')} F) est crédité dans votre portefeuille vendeur.
                                </div>
                              </button>
                            </div>

                            {customerPaymentMode !== 'cash_on_delivery' && (
                              <div className="rounded-xl bg-emerald-50/80 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 px-3 py-2 text-[11px] text-emerald-900 dark:text-emerald-200 space-y-1">
                                <div className="font-bold">
                                  Moyens acceptés via SasPay (selon activation du compte marchand)
                                </div>
                                <div className="text-[10px] opacity-90">
                                  MTN MoMo · Moov Money · Celtiis Cash · Carte bancaire (XOF)
                                </div>
                                {customerPaymentMode === 'delivery_fee_online' ? (
                                  <div className="text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                                    Rappel : le produit ({numericCodPreview.toLocaleString('fr-FR')} FCFA) est payé directement au vendeur hors LivraLink.
                                  </div>
                                ) : (
                                  <div className="text-[10px] font-semibold text-emerald-800 dark:text-emerald-300">
                                    Montant produit reversé au portefeuille vendeur après POD : {numericCodPreview.toLocaleString('fr-FR')} FCFA
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </div>

                {/* Step 2 Actions */}
                <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setCurrentStep(1)}
                    className="min-h-[44px] px-5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Retour : Client</span>
                  </button>

                  <button
                    type="button"
                    onClick={goToStep3}
                    className="min-h-[44px] px-6 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs shadow-md shadow-blue-600/20 active:scale-95 transition-all flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <span>Continuer vers l&apos;attribution</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Step 2 Client Summary Sidebar */}
              <div className="lg:col-span-4 space-y-4">
                <div className="bg-white dark:bg-slate-900 rounded-3xl p-5 border border-slate-200 dark:border-slate-800 shadow-xs space-y-3">
                  <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
                    <span className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                      <User className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      <span>Destinataire saisi</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setCurrentStep(1)}
                      className="text-[11px] font-bold text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      Modifier
                    </button>
                  </div>

                  <div className="text-xs space-y-1.5">
                    <p className="font-bold text-slate-900 dark:text-white">{clientName || 'Non renseigné'}</p>
                    <p className="text-slate-600 dark:text-slate-300 flex items-center gap-1">
                      <Phone className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                      {clientPhone || 'Aucun numéro'}
                    </p>
                    {clientNote && (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 italic bg-slate-50 dark:bg-slate-800 p-2 rounded-xl border border-slate-100 dark:border-slate-700">
                        « {clientNote} »
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* =========================================================================
              ÉTAPE 3 : ATTRIBUTION LIVREUR & CONFIRMATION
             ========================================================================= */}
          {currentStep === 3 && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* Left Column: Recap of Order */}
              <div className="lg:col-span-5 space-y-5">
                {/* Order Summary Card */}
                <div className="bg-white dark:bg-slate-900 rounded-3xl p-6 border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
                  <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
                    <h2 className="text-sm font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
                      <Receipt className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                      <span>Récapitulatif de la livraison</span>
                    </h2>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300">
                      Prêt à assigner
                    </span>
                  </div>

                  {/* Client info */}
                  <div className="flex items-start justify-between text-xs bg-slate-50 dark:bg-slate-800/70 p-3 rounded-2xl border border-slate-200 dark:border-slate-700">
                    <div>
                      <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase">Destinataire</span>
                      <p className="font-bold text-slate-900 dark:text-white">{clientName || 'Client'}</p>
                      <p className="text-slate-600 dark:text-slate-300">{clientPhone}</p>
                      {clientNote && <p className="text-[11px] text-amber-700 dark:text-amber-400 italic mt-0.5">« {clientNote} »</p>}
                    </div>
                    <button
                      type="button"
                      onClick={() => setCurrentStep(1)}
                      className="text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 p-1"
                      title="Modifier le client"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {/* Route info */}
                  <div className="text-xs bg-slate-50 dark:bg-slate-800/70 p-3 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-2">
                    <div className="flex items-start justify-between">
                      <div className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                        <span className="w-2.5 h-2.5 rounded-full bg-blue-600 shrink-0"></span>
                        <div>
                          <span className="text-[10px] text-slate-400 dark:text-slate-500 block">Ramassage :</span>
                          <strong className="text-slate-900 dark:text-white">{pickupStoreName}</strong> ({pickupAddress})
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setCurrentStep(2)}
                        className="text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 p-1"
                        title="Modifier l'adresse"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="flex items-start gap-2 text-slate-700 dark:text-slate-300 pt-1 border-t border-slate-100 dark:border-slate-700">
                      <span className="w-2.5 h-2.5 rounded-full bg-emerald-600 shrink-0 mt-1"></span>
                      <div>
                        <span className="text-[10px] text-slate-400 dark:text-slate-500 block">
                          Livraison ({dropoffCommune}){destinationPos ? ` · GPS ${formatCoordsLabel(destinationPos)}` : ''} :
                        </span>
                        <strong className="text-slate-900 dark:text-white">{dropoffAddress}</strong>
                      </div>
                    </div>
                  </div>

                  {/* Parcel info & COD */}
                  <div className="bg-slate-50 dark:bg-slate-800/70 p-3.5 rounded-2xl border border-slate-200 dark:border-slate-700 text-xs space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <span className="text-slate-600 dark:text-slate-300">Contenu : <strong className="text-slate-900 dark:text-white">{itemDescription || 'Marchandise'}</strong></span>
                      <span className="text-slate-500 dark:text-slate-400 font-semibold">{itemFormat} • {itemWeight} kg {isFragile && '• Fragile'}</span>
                    </div>

                    <div className="pt-2 border-t border-slate-200 dark:border-slate-700 flex flex-wrap justify-between items-center gap-1 text-xs">
                      <span className="text-slate-600 dark:text-slate-300">Montant COD :</span>
                      <strong className="text-slate-900 dark:text-white font-mono">{numericCod.toLocaleString('fr-FR')} FCFA</strong>
                    </div>
                    <div className="flex flex-wrap justify-between items-center gap-1 text-xs">
                      <span className="text-slate-600 dark:text-slate-300">Trajet &amp; Durée estimée :</span>
                      <strong className="text-indigo-700 dark:text-indigo-300 font-bold">
                        {distanceKm} km • ~{estimatedDurationText}
                      </strong>
                    </div>
                    <div className="flex flex-wrap justify-between items-center gap-1 text-xs">
                      <span className="text-slate-600 dark:text-slate-300">Frais livraison standard :</span>
                      <strong className="text-slate-900 dark:text-white font-mono">{deliveryFee.toLocaleString('fr-FR')} FCFA</strong>
                    </div>

                    <div className="pt-2 border-t border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-xs sm:text-sm font-black text-blue-700 dark:text-blue-400">
                      <span>Total à percevoir client :</span>
                      <span className="font-mono">{totalClient.toLocaleString('fr-FR')} FCFA</span>
                    </div>
                  </div>
                </div>

                {/* Dispatch Mode Card */}
                <div className="p-5 rounded-3xl bg-slate-900 text-white space-y-4 shadow-md border border-slate-800">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-amber-300 flex items-center gap-1.5">
                      <Radar className="w-4 h-4" />
                      <span>Mode d&apos;Attribution Intelligente</span>
                    </span>
                    <span className="text-[10px] bg-emerald-400/20 text-emerald-300 border border-emerald-400/30 px-2 py-0.5 rounded-full font-bold whitespace-nowrap">
                      {dispatchMode === 'open'
                        ? 'Ouvert (Tous)'
                        : dispatchMode === 'auto'
                        ? 'Auto GPS (Séquentiel)'
                        : 'Direct'}
                    </span>
                  </div>

                  {/* Mode switcher tabs */}
                  <div className="grid grid-cols-3 gap-1.5 p-1 bg-slate-800/80 rounded-2xl text-[11px] font-bold">
                    <button
                      type="button"
                      onClick={() => setDispatchMode('open')}
                      className={`py-2 px-1.5 rounded-xl transition-all flex items-center justify-center gap-1 cursor-pointer ${
                        dispatchMode === 'open'
                          ? 'bg-emerald-500 text-slate-950 shadow-xs'
                          : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      <Users className="w-3.5 h-3.5 shrink-0" />
                      <span>Tous</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDispatchMode('auto')}
                      className={`py-2 px-1.5 rounded-xl transition-all flex items-center justify-center gap-1 cursor-pointer ${
                        dispatchMode === 'auto'
                          ? 'bg-amber-400 text-slate-950 shadow-xs'
                          : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      <Crosshair className="w-3.5 h-3.5 shrink-0" />
                      <span>Auto GPS</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDispatchMode('direct')}
                      className={`py-2 px-1.5 rounded-xl transition-all flex items-center justify-center gap-1 cursor-pointer ${
                        dispatchMode === 'direct'
                          ? 'bg-blue-600 text-white shadow-xs'
                          : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      <User className="w-3.5 h-3.5 shrink-0" />
                      <span>Direct</span>
                    </button>
                  </div>

                  {dispatchMode === 'open' ? (
                    <div className="space-y-3">
                      <div className="p-3 rounded-2xl bg-emerald-500/10 border border-emerald-400/30 text-[11px] text-emerald-100 leading-relaxed flex items-start gap-2">
                        <Radio className="w-4 h-4 text-emerald-300 shrink-0 mt-0.5" />
                        <p>
                          Tous les livreurs vérifiés en ligne reçoivent la course en même temps — le premier qui accepte la prend.
                        </p>
                      </div>
                      <p className="text-[11px] text-slate-300 leading-relaxed">
                        {onlineVerifiedCouriers.length > 0 ? (
                          <>
                            <strong className="text-emerald-300">{onlineVerifiedCouriers.length} livreur(s) vérifié(s) en ligne</strong>{' '}
                            verront immédiatement cette proposition.
                          </>
                        ) : (
                          <>
                            Aucun livreur en ligne pour le moment : la course reste visible dès qu&apos;un livreur vérifié se connecte.
                          </>
                        )}
                      </p>
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => void handleConfirmAssignment(true)}
                        className="w-full py-3 bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 font-black text-xs rounded-xl shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-95"
                      >
                        {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Radio className="w-4 h-4" />}
                        <span>{isSubmitting ? 'Enregistrement...' : 'Publier pour tous les livreurs'}</span>
                      </button>
                    </div>
                  ) : dispatchMode === 'auto' ? (
                    <div className="space-y-3">
                      <div className="space-y-2 text-xs">
                        <label className="block text-[11px] font-bold text-slate-300">
                          Livreur préféré pour cette course (optionnel)
                        </label>
                        <select
                          value={preferredCourierId}
                          onChange={(e) => setPreferredCourierId(e.target.value)}
                          className="w-full p-2.5 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs font-medium outline-none focus:ring-2 focus:ring-emerald-500"
                        >
                          <option value="">Aucun — Proposer au plus proche par GPS</option>
                          {kycVerifiedCouriers.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name} ({c.status === 'en_ligne' && c.isAvailable !== false ? 'En ligne' : c.status === 'en_course' ? 'En course' : 'Hors-ligne'})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="space-y-2 text-xs">
                        <label className="block text-[11px] font-bold text-slate-300">
                          Délai avant basculement automatique au suivant
                        </label>
                        <select
                          value={offerTimeoutSeconds}
                          onChange={(e) => setOfferTimeoutSeconds(Number(e.target.value) || DEFAULT_OFFER_TIMEOUT_SECONDS)}
                          className="w-full p-2 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs font-medium outline-none focus:ring-2 focus:ring-emerald-500"
                        >
                          <option value={20}>20 secondes</option>
                          <option value={30}>30 secondes (Recommandé)</option>
                          <option value={45}>45 secondes</option>
                          <option value={60}>60 secondes</option>
                        </select>
                      </div>

                      <p className="text-[11px] text-slate-300 leading-relaxed">
                        {rankedDispatchPreview.candidates.length > 0 ? (
                          <>
                            <strong>1er sollicité :</strong>{' '}
                            <span className="text-emerald-300 font-bold">
                              {rankedDispatchPreview.candidates[0].name}
                            </span>{' '}
                            {rankedDispatchPreview.candidates[0].isPreferred
                              ? '(Préféré)'
                              : rankedDispatchPreview.candidates[0].distanceKm !== null
                              ? `(${rankedDispatchPreview.candidates[0].distanceKm} km)`
                              : ''}
                            {' · '}Bascule auto après {offerTimeoutSeconds}s si refus.
                          </>
                        ) : (
                          <>
                            Aucun livreur en ligne détecté : la course sera enregistrée en attente.
                          </>
                        )}
                      </p>
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => void handleConfirmAssignment(true)}
                        className="w-full py-3 bg-gradient-to-r from-amber-400 to-orange-400 hover:from-amber-300 hover:to-orange-300 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 font-black text-xs rounded-xl shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-95"
                      >
                        {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Radar className="w-4 h-4" />}
                        <span>{isSubmitting ? 'Enregistrement...' : "Publier & Lancer l'attribution"}</span>
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <p className="text-[11px] text-slate-300 leading-relaxed">
                        Attribution directe à <strong>{currentSelectedDriver?.name || 'aucun livreur disponible'}</strong>.
                      </p>
                      <button
                        type="button"
                        disabled={!currentSelectedDriver || isSubmitting}
                        onClick={() => void handleConfirmAssignment(false)}
                        className="w-full py-3 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs rounded-xl shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-95"
                      >
                        {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <UserCheck className="w-4 h-4" />}
                        <span>
                          {isSubmitting
                            ? 'Enregistrement...'
                            : currentSelectedDriver
                            ? `Assigner à ${currentSelectedDriver.name}`
                            : 'Aucun livreur en ligne'}
                        </span>
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Right Column: Live Google Maps Route Preview + Ranked Couriers */}
              <div className="lg:col-span-7 space-y-5">
                {/* Visualisation Google Maps & Estimation temps de trajet */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-700 dark:text-slate-300">
                    <span className="flex items-center gap-1.5 text-blue-700 dark:text-blue-400">
                      <MapIcon className="w-4 h-4" />
                      <span>Visualisation du trajet &amp; Temps estimé (Google Maps)</span>
                    </span>
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-indigo-50 dark:bg-indigo-950/60 text-indigo-800 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 text-[11px]">
                      <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping"></span>
                      <span>
                        {rankedDispatchPreview.candidates.length} livreur(s) éligible(s) GPS • ~{estimatedDurationText}
                      </span>
                    </span>
                  </div>
                  <GoogleMapDelivery
                    origin={
                      originPos ||
                      getLocationForCommune(pickupCommune || pickupAddress || 'Cotonou - Haie Vive')
                    }
                    destination={
                      destinationPos ||
                      getLocationForCommune(dropoffCommune || dropoffAddress || 'Cotonou - Cadjehoun')
                    }
                    originLabel={`Retrait : ${pickupStoreName || 'Boutique'}`}
                    destinationLabel={`Livraison : ${clientName || 'Client'} (${dropoffCommune || 'Bénin'})`}
                    onlineCouriers={onlineMapCouriers}
                    onSelectOnlineCourier={handleSelectCourier}
                    interactive={false}
                    onRouteCalculated={setRouteEstimate}
                    heightClass="h-[260px] sm:h-[300px]"
                  />
                </div>

                {/* Available Couriers Fleet List */}
                <div className="space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                        <span>Livreurs vérifiés</span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300">
                          {rankedDispatchPreview.candidates.length} disponible(s)
                        </span>
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {dispatchMode === 'open'
                          ? 'Tous les livreurs vérifiés en ligne reçoivent la course simultanément.'
                          : dispatchMode === 'auto'
                          ? 'Sollicitation séquentielle : un livreur à la fois.'
                          : 'Sélectionnez un livreur en ligne.'}
                      </p>
                    </div>
                    <div className="flex items-center gap-1 text-xs">
                      <button
                        type="button"
                        onClick={() => setFilterType('all')}
                        className={`px-2.5 py-1 rounded-lg font-bold transition-all ${
                          filterType === 'all' ? 'bg-blue-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Tous
                      </button>
                      <button
                        type="button"
                        onClick={() => setFilterType('nearest')}
                        className={`px-2.5 py-1 rounded-lg font-bold transition-all ${
                          filterType === 'nearest' ? 'bg-blue-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Proches (&le;4 km)
                      </button>
                    </div>
                  </div>

                  {dispatchMode === 'open' && (
                    <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/40 rounded-xl border border-emerald-200 dark:border-emerald-800/70 text-xs text-emerald-900 dark:text-emerald-200 flex items-center gap-2">
                      <Radio className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      <p className="leading-snug">
                        Diffusion ouverte : tous les livreurs vérifiés en ligne sont alertés en même temps. Le premier qui accepte remporte la course.
                      </p>
                    </div>
                  )}
                  {dispatchMode === 'auto' && (
                    <div className="p-2.5 bg-amber-50 dark:bg-amber-950/40 rounded-xl border border-amber-200 dark:border-amber-800/70 text-xs text-amber-900 dark:text-amber-200 flex items-center gap-2">
                      <Radar className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                      <p className="leading-snug">
                        Envoi ciblé au livreur prioritaire, avec bascule automatique s&apos;il décline.
                      </p>
                    </div>
                  )}

                  <div className="space-y-2.5">
                    {displayedDrivers.map(({ courier, gpsCheck, liveDistanceKm, rankOrder, isPreferred }) => {
                      const isSelected = courier.id === selectedDriverId && dispatchMode === 'direct';
                      const isOnline = courier.status === 'en_ligne' && courier.isAvailable !== false;
                      const gpsHasValidSignal = gpsCheck.valid || courier.gpsStatus === 'live';
                      const gpsIsStale = !gpsHasValidSignal && (gpsCheck.reason === 'stale_gps' || courier.gpsStatus === 'stale');

                      return (
                        <div
                          key={courier.id}
                          onClick={() => handleSelectCourier(courier.id)}
                          className={`p-3.5 rounded-2xl border transition-all ${
                            isOnline ? 'cursor-pointer' : 'cursor-not-allowed opacity-75'
                          } ${
                            isSelected
                              ? 'border-2 border-blue-600 bg-blue-50/50 dark:bg-blue-950/40 shadow-sm ring-2 ring-blue-600/20'
                              : rankOrder === 1
                              ? 'border-emerald-300 dark:border-emerald-700 bg-emerald-50/30 dark:bg-emerald-950/30 hover:border-emerald-400'
                              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-600'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-3 min-w-0">
                              <div className="w-10 h-10 rounded-full bg-blue-100 dark:bg-blue-950/70 text-blue-700 dark:text-blue-300 font-extrabold flex items-center justify-center text-sm shrink-0">
                                {rankOrder !== null ? `#${rankOrder}` : courier.avatarInitials}
                              </div>
                              <div className="min-w-0">
                                <h4 className="font-bold text-xs sm:text-sm text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                                  <span>{courier.name}</span>
                                  <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">({courier.vehicle})</span>
                                  {isPreferred && (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[10px] font-extrabold inline-flex items-center gap-0.5">
                                      <Star className="w-2.5 h-2.5 fill-amber-600 text-amber-600" />
                                      <span>Préféré</span>
                                    </span>
                                  )}
                                </h4>
                                <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 flex-wrap">
                                  <span className="text-amber-600 dark:text-amber-400 font-bold inline-flex items-center gap-0.5">
                                    <Star className="w-3 h-3 fill-amber-500 text-amber-500" />
                                    <span>{courier.rating}</span>
                                  </span>
                                  <span>•</span>
                                  <span className={isOnline ? 'text-emerald-700 dark:text-emerald-400 font-bold' : 'text-slate-500 dark:text-slate-400'}>
                                    {isOnline ? 'En ligne' : courier.status === 'en_course' ? 'En course' : 'Hors-ligne'}
                                  </span>
                                  <span>•</span>
                                  {isOnline ? (
                                    <span
                                      className={
                                        gpsHasValidSignal
                                          ? 'text-blue-700 dark:text-blue-400 font-bold'
                                          : gpsIsStale
                                          ? 'text-amber-700 dark:text-amber-400'
                                          : 'text-slate-500 dark:text-slate-400'
                                      }
                                    >
                                      {gpsHasValidSignal
                                        ? 'GPS actif'
                                        : gpsIsStale
                                        ? 'Signal GPS ancien'
                                        : 'Signal en attente'}
                                    </span>
                                  ) : (
                                    <span className="text-slate-500 dark:text-slate-400">
                                      Zone : {courier.zone || 'Cotonou'}
                                    </span>
                                  )}
                                  {liveDistanceKm !== null && (
                                    <>
                                      <span>•</span>
                                      <span className="text-emerald-700 dark:text-emerald-400 font-bold">
                                        {liveDistanceKm} km du retrait
                                      </span>
                                    </>
                                  )}
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-3 shrink-0">
                              <span className="font-extrabold text-blue-700 dark:text-blue-400 text-xs sm:text-sm">
                                {deliveryFee.toLocaleString('fr-FR')} F
                              </span>
                              <div
                                className={`w-5 h-5 rounded-full border-2 flex items-center justify-center ${
                                  isSelected ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300 dark:border-slate-600'
                                }`}
                              >
                                {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Final Step Actions */}
                <div className="pt-2 flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setCurrentStep(2)}
                    className="min-h-[44px] px-5 py-3 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Retour : Colis</span>
                  </button>

                  {dispatchMode === 'open' ? (
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => void handleConfirmAssignment(true)}
                      className="min-h-[44px] flex-1 py-3.5 px-6 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-extrabold text-xs sm:text-sm shadow-lg shadow-emerald-600/30 active:scale-95 transition-all flex items-center justify-center gap-2 cursor-pointer text-center"
                    >
                      {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Radio className="w-4 h-4" />}
                      <span className="hidden sm:inline">{isSubmitting ? 'Enregistrement...' : 'Publier pour tous les livreurs'}</span>
                      <span className="sm:hidden">{isSubmitting ? 'Enregistrement...' : 'Publier (Tous)'}</span>
                    </button>
                  ) : dispatchMode === 'auto' ? (
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => void handleConfirmAssignment(true)}
                      className="min-h-[44px] flex-1 py-3.5 px-6 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 disabled:opacity-50 disabled:cursor-not-allowed text-white font-extrabold text-xs sm:text-sm shadow-lg shadow-amber-500/30 active:scale-95 transition-all flex items-center justify-center gap-2 cursor-pointer text-center"
                    >
                      {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Radar className="w-4 h-4" />}
                      <span className="hidden sm:inline">{isSubmitting ? 'Enregistrement...' : "Publier & Lancer l'attribution"}</span>
                      <span className="sm:hidden">{isSubmitting ? 'Enregistrement...' : "Lancer l'attribution"}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={!currentSelectedDriver || isSubmitting}
                      onClick={() => void handleConfirmAssignment(false)}
                      className="min-h-[44px] flex-1 py-3.5 px-6 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-extrabold text-xs sm:text-sm shadow-lg shadow-blue-600/30 active:scale-95 transition-all flex items-center justify-center gap-2 cursor-pointer text-center"
                    >
                      {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <UserCheck className="w-4 h-4" />}
                      <span className="truncate">
                        {isSubmitting
                          ? 'Enregistrement...'
                          : currentSelectedDriver
                          ? `Attribuer à ${currentSelectedDriver.name}`
                          : 'Aucun livreur en ligne'}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <MobileBottomNav />
    </div>
  );
};
