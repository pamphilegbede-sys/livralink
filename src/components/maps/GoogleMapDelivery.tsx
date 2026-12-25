/// <reference types="google.maps" />
// Source: Google Maps Platform Code Assist
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  APIProvider,
  APILoadingStatus,
  Map,
  AdvancedMarker,
  RenderingType,
  useApiLoadingStatus,
  useMap,
  useMapsLibrary,
} from '@vis.gl/react-google-maps';
import {
  getGoogleMapsApiKey,
  getGoogleMapsMapId,
  calculateDistanceKm,
  DeliveryTravelMode,
  RouteEstimationResult,
  estimateFallbackDurationMinutes,
  formatTravelDuration,
} from '../../config/maps';
import {
  buildSelectedLocationFromPlace,
  type SelectedMapLocation,
} from '../../utils/locationSync';
import { MapPlaceSearchBar } from './MapPlaceSearchBar';
import {
  AlertTriangle,
  Bike,
  Car,
  Clock,
  ExternalLink,
  Info,
  Loader2,
  Map as MapIcon,
  MapPin,
  MousePointerClick,
  Move,
  Ruler,
  Store,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';

function supportsWebGL2(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2'));
  } catch {
    return false;
  }
}

const MapResizeWatcher: React.FC = () => {
  const map = useMap();

  useEffect(() => {
    if (!map || typeof google === 'undefined' || !google.maps) {
      return;
    }

    const triggerResize = () => {
      try {
        google.maps.event.trigger(map, 'resize');
      } catch {
        // Ignorer si l'instance vient d'être démontée
      }
    };

    const settleTimer = window.setTimeout(triggerResize, 260);
    const mapDiv = typeof map.getDiv === 'function' ? map.getDiv() : null;
    let observer: ResizeObserver | null = null;

    if (mapDiv && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        window.requestAnimationFrame(triggerResize);
      });
      observer.observe(mapDiv);
    }

    return () => {
      window.clearTimeout(settleTimer);
      observer?.disconnect();
    };
  }, [map]);

  return null;
};

const MapLoadStatusObserver: React.FC<{
  onStatusError: (reason: 'auth' | 'load' | null) => void;
}> = ({ onStatusError }) => {
  const status = useApiLoadingStatus();

  useEffect(() => {
    if (status === APILoadingStatus.AUTH_FAILURE) {
      onStatusError('auth');
    } else if (status === APILoadingStatus.FAILED) {
      onStatusError('load');
    } else if (status === APILoadingStatus.LOADED) {
      onStatusError(null);
    }
  }, [status, onStatusError]);

  return null;
};

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OnlineCourierPin {
  id: string;
  name: string;
  position: LatLng;
  vehicle?: string;
  zone?: string;
  distanceKm?: number | null;
  isSelected?: boolean;
  status?: 'en_ligne' | 'en_course';
}

export interface TourWaypointPin {
  orderId: string;
  sequence: number;
  kind: 'pickup' | 'dropoff';
  label: string;
  position: LatLng;
}

export interface GoogleMapDeliveryProps {
  origin?: LatLng | null;
  destination?: LatLng | null;
  originLabel?: string;
  destinationLabel?: string;
  courierPosition?: LatLng | null;
  courierName?: string;
  onlineCouriers?: OnlineCourierPin[];
  waypoints?: TourWaypointPin[];
  onSelectOnlineCourier?: (courierId: string) => void;
  interactive?: boolean;
  showSearchBar?: boolean;
  isResolvingLocation?: boolean;
  onDestinationChange?: (newPos: LatLng) => void;
  onOriginChange?: (newPos: LatLng) => void;
  onDestinationPlaceSelect?: (location: SelectedMapLocation) => void;
  onOriginPlaceSelect?: (location: SelectedMapLocation) => void;
  activeTarget?: 'origin' | 'destination';
  onActiveTargetChange?: (target: 'origin' | 'destination') => void;
  heightClass?: string;
  travelMode?: DeliveryTravelMode;
  showTravelModeSelector?: boolean;
  onRouteCalculated?: (result: RouteEstimationResult) => void;
}

const PlacesResolverBridge: React.FC<{
  resolverRef: React.MutableRefObject<
    ((placeId: string, fallbackCoords: LatLng) => Promise<SelectedMapLocation | null>) | null
  >;
}> = ({ resolverRef }) => {
  const placesLib = useMapsLibrary('places');

  useEffect(() => {
    if (!placesLib) {
      resolverRef.current = null;
      return;
    }
    resolverRef.current = async (placeId: string, fallbackCoords: LatLng) => {
      try {
        const place = new placesLib.Place({ id: placeId });
        await place.fetchFields({
          fields: ['displayName', 'formattedAddress', 'addressComponents', 'location'],
        });
        return buildSelectedLocationFromPlace(
          {
            id: place.id || placeId,
            displayName: place.displayName || undefined,
            formattedAddress: place.formattedAddress || undefined,
            addressComponents: place.addressComponents || undefined,
            location: place.location || undefined,
          },
          fallbackCoords
        );
      } catch (err) {
        console.warn('Lecture POI Google Places impossible:', err);
        return null;
      }
    };
    return () => {
      resolverRef.current = null;
    };
  }, [placesLib, resolverRef]);

  return null;
};

interface InternalRouteState extends RouteEstimationResult {
  isComputing: boolean;
}

// Composant interne utilisant la librairie moderne Routes (Route.computeRoutes)
// pour tracer l'itinéraire routier réel et estimer le temps de trajet
const MapRouteRenderer: React.FC<{
  origin?: LatLng | null;
  destination?: LatLng | null;
  courierPosition?: LatLng | null;
  onlineCouriers?: OnlineCourierPin[];
  waypoints?: TourWaypointPin[];
  travelMode: DeliveryTravelMode;
  onRouteStateChange: (state: InternalRouteState | null) => void;
}> = ({ origin, destination, courierPosition, onlineCouriers, waypoints, travelMode, onRouteStateChange }) => {
  const map = useMap();
  const routesLib = useMapsLibrary('routes');
  const polylinesRef = useRef<google.maps.Polyline[]>([]);
  const onRouteStateChangeRef = useRef(onRouteStateChange);
  onRouteStateChangeRef.current = onRouteStateChange;

  const onlineCouriersKey = (onlineCouriers || [])
    .map((c) => `${c.id}:${c.position.lat.toFixed(4)},${c.position.lng.toFixed(4)}`)
    .join('|');
  const waypointsKey = (waypoints || [])
    .map((w) => `${w.sequence}:${w.kind}:${w.position.lat.toFixed(4)},${w.position.lng.toFixed(4)}`)
    .join('|');

  useEffect(() => {
    const clearPolylines = () => {
      polylinesRef.current.forEach((p) => p.setMap(null));
      polylinesRef.current = [];
    };

    if (!map || typeof google === 'undefined' || !google.maps) {
      return;
    }

    clearPolylines();

    if (waypoints && waypoints.length > 0) {
      const sorted = [...waypoints].sort((a, b) => a.sequence - b.sequence);
      const bounds = new google.maps.LatLngBounds();
      const path: LatLng[] = [];
      if (courierPosition) {
        bounds.extend(courierPosition);
        path.push(courierPosition);
      }
      sorted.forEach((wp) => {
        bounds.extend(wp.position);
        path.push(wp.position);
      });
      if (sorted.length === 1 && !courierPosition) {
        map.setCenter(sorted[0].position);
        map.setZoom(14);
      } else {
        map.fitBounds(bounds, { top: 55, right: 45, bottom: 55, left: 45 });
      }
      if (path.length >= 2) {
        const line = new google.maps.Polyline({
          path,
          geodesic: true,
          strokeColor: '#2563eb',
          strokeOpacity: 0.85,
          strokeWeight: 4,
        });
        line.setMap(map);
        polylinesRef.current.push(line);
      }
      onRouteStateChangeRef.current(null);
      return;
    }

    if (!origin && !destination) {
      if (onlineCouriers && onlineCouriers.length === 1) {
        map.setCenter(onlineCouriers[0].position);
        map.setZoom(14);
      } else if (onlineCouriers && onlineCouriers.length > 1) {
        const bounds = new google.maps.LatLngBounds();
        onlineCouriers.forEach((c) => bounds.extend(c.position));
        map.fitBounds(bounds, { top: 55, right: 45, bottom: 55, left: 45 });
      } else {
        map.setCenter({ lat: 6.3703, lng: 2.4312 });
        map.setZoom(12);
      }
      onRouteStateChangeRef.current(null);
      return;
    }

    if (origin && !destination) {
      if (onlineCouriers && onlineCouriers.length > 0) {
        const bounds = new google.maps.LatLngBounds();
        bounds.extend(origin);
        onlineCouriers.forEach((c) => bounds.extend(c.position));
        map.fitBounds(bounds, { top: 55, right: 45, bottom: 55, left: 45 });
      } else {
        map.setCenter(origin);
        map.setZoom(14);
      }
      onRouteStateChangeRef.current(null);
      return;
    }

    if (!origin && destination) {
      map.setCenter(destination);
      map.setZoom(14);
      onRouteStateChangeRef.current(null);
      return;
    }

    if (!origin || !destination) return;

    const isSamePoint =
      Math.abs(origin.lat - destination.lat) < 0.0001 &&
      Math.abs(origin.lng - destination.lng) < 0.0001;

    const fallbackKm = calculateDistanceKm(origin, destination);
    const fallbackDurationMins = estimateFallbackDurationMinutes(fallbackKm, travelMode);
    const fallbackState: RouteEstimationResult = {
      distanceKm: fallbackKm,
      durationMinutes: fallbackDurationMins,
      durationText: formatTravelDuration(fallbackDurationMins),
      source: 'fallback',
      travelMode,
    };

    const renderFallbackRoute = () => {
      clearPolylines();
      const bounds = new google.maps.LatLngBounds();
      bounds.extend(origin);
      bounds.extend(destination);
      if (courierPosition) {
        bounds.extend(courierPosition);
      }

      if (isSamePoint) {
        map.setCenter(origin);
        map.setZoom(14);
      } else {
        map.fitBounds(bounds, { top: 55, right: 45, bottom: 55, left: 45 });
      }

      const routeCoordinates = [
        origin,
        {
          lat: (origin.lat * 2 + destination.lat) / 3,
          lng: (origin.lng * 2 + destination.lng) / 3,
        },
        {
          lat: (origin.lat + destination.lat * 2) / 3,
          lng: (origin.lng + destination.lng * 2) / 3,
        },
        destination,
      ];

      const fallbackLine = new google.maps.Polyline({
        path: routeCoordinates,
        geodesic: true,
        strokeColor: '#2563eb',
        strokeOpacity: 0.78,
        strokeWeight: 4,
        map,
      });
      polylinesRef.current = [fallbackLine];
      onRouteStateChangeRef.current({ ...fallbackState, isComputing: false });
    };

    if (isSamePoint) {
      map.setCenter(origin);
      map.setZoom(15);
      onRouteStateChangeRef.current({
        distanceKm: 1.0,
        durationMinutes: 5,
        durationText: formatTravelDuration(5),
        source: 'fallback',
        travelMode,
        isComputing: false,
      });
      return;
    }

    // Si la librairie routes n'est pas encore chargée, afficher l'estimation de secours en attendant
    if (!routesLib || !routesLib.Route) {
      renderFallbackRoute();
      return clearPolylines;
    }

    let cancelled = false;
    onRouteStateChangeRef.current({ ...fallbackState, isComputing: true });

    const computeWithMode = async (mode: DeliveryTravelMode) => {
      const request: google.maps.routes.ComputeRoutesRequest = {
        origin: { lat: origin.lat, lng: origin.lng },
        destination: { lat: destination.lat, lng: destination.lng },
        travelMode: mode as google.maps.TravelModeString,
        routingPreference: 'TRAFFIC_AWARE',
        fields: ['path', 'distanceMeters', 'durationMillis', 'viewport', 'localizedValues'],
        internalUsageAttributionIds: ['gmp_mcp_codeassist_v1_aistudio'],
      };
      return routesLib.Route.computeRoutes(request);
    };

    const runCompute = async () => {
      try {
        let effectiveMode: DeliveryTravelMode = travelMode;
        let response: { routes: google.maps.routes.Route[] | undefined } | null = null;

        try {
          response = await computeWithMode(travelMode);
        } catch (firstErr) {
          if (travelMode === 'TWO_WHEELER') {
            effectiveMode = 'DRIVING';
            response = await computeWithMode('DRIVING');
          } else {
            throw firstErr;
          }
        }

        if (cancelled) return;

        if ((!response?.routes || response.routes.length === 0) && effectiveMode === 'TWO_WHEELER') {
          effectiveMode = 'DRIVING';
          response = await computeWithMode('DRIVING');
          if (cancelled) return;
        }

        const primaryRoute = response?.routes?.[0];
        if (!primaryRoute) {
          renderFallbackRoute();
          return;
        }

        clearPolylines();
        let createdPolylines: google.maps.Polyline[] = [];
        if (typeof primaryRoute.createPolylines === 'function') {
          createdPolylines = primaryRoute.createPolylines();
        } else if (primaryRoute.path && primaryRoute.path.length > 0) {
          createdPolylines = [
            new google.maps.Polyline({
              path: primaryRoute.path,
              geodesic: true,
            }),
          ];
        }

        createdPolylines.forEach((polyline) => {
          polyline.setOptions({
            strokeColor: '#2563eb',
            strokeOpacity: 0.92,
            strokeWeight: 5,
          });
          polyline.setMap(map);
        });
        polylinesRef.current = createdPolylines;

        if (primaryRoute.viewport) {
          const bounds = new google.maps.LatLngBounds(
            primaryRoute.viewport.getSouthWest(),
            primaryRoute.viewport.getNorthEast()
          );
          if (courierPosition) {
            bounds.extend(courierPosition);
          }
          map.fitBounds(bounds, { top: 55, right: 45, bottom: 55, left: 45 });
        } else {
          const bounds = new google.maps.LatLngBounds();
          bounds.extend(origin);
          bounds.extend(destination);
          if (courierPosition) bounds.extend(courierPosition);
          map.fitBounds(bounds, { top: 55, right: 45, bottom: 55, left: 45 });
        }

        const meters = primaryRoute.distanceMeters;
        const routeKm =
          typeof meters === 'number' && Number.isFinite(meters) && meters > 0
            ? Math.max(0.5, Math.round((meters / 1000) * 10) / 10)
            : fallbackKm;

        const durationMs = primaryRoute.durationMillis;
        const durationMinutes =
          typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
            ? Math.max(1, Math.round(durationMs / 60000))
            : estimateFallbackDurationMinutes(routeKm, effectiveMode);

        const durationText =
          primaryRoute.localizedValues?.duration || formatTravelDuration(durationMinutes);

        onRouteStateChangeRef.current({
          distanceKm: routeKm,
          durationMinutes,
          durationText,
          source: 'google_routes',
          travelMode: effectiveMode,
          isComputing: false,
        });
      } catch (err) {
        if (cancelled) return;
        console.warn('Calcul itinéraire Google Routes indisponible, repli sur estimation distance:', err);
        renderFallbackRoute();
      }
    };

    runCompute();

    return () => {
      cancelled = true;
      clearPolylines();
    };
  }, [map, routesLib, origin?.lat, origin?.lng, destination?.lat, destination?.lng, courierPosition?.lat, courierPosition?.lng, onlineCouriersKey, waypointsKey, travelMode]);

  return null;
};

export const GoogleMapDelivery: React.FC<GoogleMapDeliveryProps> = ({
  origin,
  destination,
  originLabel = 'Point de Ramassage (Boutique)',
  destinationLabel = 'Point de Livraison (Client)',
  courierPosition,
  courierName = 'Coursier LivraLink',
  onlineCouriers = [],
  waypoints = [],
  onSelectOnlineCourier,
  interactive = false,
  showSearchBar = false,
  isResolvingLocation = false,
  onDestinationChange,
  onOriginChange,
  onDestinationPlaceSelect,
  onOriginPlaceSelect,
  activeTarget = 'destination',
  onActiveTargetChange,
  heightClass = 'h-[340px]',
  travelMode = 'DRIVING',
  showTravelModeSelector = true,
  onRouteCalculated,
}) => {
  const { platformConfig, computeQuotePreview } = useApp();
  const [, setMapLoaded] = useState(false);
  const [mapLoadError, setMapLoadError] = useState<'missing_key' | 'auth' | 'load' | null>(null);
  const [internalActiveTarget, setInternalActiveTarget] = useState<'origin' | 'destination'>(activeTarget);
  const [selectedTravelMode, setSelectedTravelMode] = useState<DeliveryTravelMode>(travelMode);
  const [routeState, setRouteState] = useState<InternalRouteState | null>(null);
  const [isResolvingPoi, setIsResolvingPoi] = useState(false);
  const placesResolverRef = useRef<
    ((placeId: string, fallbackCoords: LatLng) => Promise<SelectedMapLocation | null>) | null
  >(null);
  const mapInstanceId = useId();

  const apiKey = useMemo(() => getGoogleMapsApiKey(), []);
  const mapId = useMemo(() => getGoogleMapsMapId(), []);
  const hasWebGL2 = useMemo(() => supportsWebGL2(), []);

  useEffect(() => {
    if (!apiKey) {
      setMapLoadError('missing_key');
      return;
    }

    const win = window as unknown as {
      gm_authFailure?: () => void;
      __livralinkGmAuthPatched?: boolean;
    };

    if (!win.__livralinkGmAuthPatched) {
      const previousHandler = typeof win.gm_authFailure === 'function' ? win.gm_authFailure : null;
      win.gm_authFailure = () => {
        window.dispatchEvent(new CustomEvent('livralink:gm-auth-failure'));
        if (previousHandler) {
          previousHandler();
        }
      };
      win.__livralinkGmAuthPatched = true;
    }

    const handleAuthFailure = () => setMapLoadError('auth');
    window.addEventListener('livralink:gm-auth-failure', handleAuthFailure);
    return () => {
      window.removeEventListener('livralink:gm-auth-failure', handleAuthFailure);
    };
  }, [apiKey]);

  useEffect(() => {
    setSelectedTravelMode(travelMode);
  }, [travelMode]);

  const onRouteCalculatedRef = useRef(onRouteCalculated);
  onRouteCalculatedRef.current = onRouteCalculated;

  const currentTarget = onActiveTargetChange ? activeTarget : internalActiveTarget;
  const setTarget = (t: 'origin' | 'destination') => {
    if (onActiveTargetChange) {
      onActiveTargetChange(t);
    } else {
      setInternalActiveTarget(t);
    }
  };

  // Calcul de base de distance / durée immédiatement disponible en attendant ou en secours de Routes API
  const hasBothPoints = Boolean(origin && destination);
  const fallbackDistanceKm = useMemo(() => {
    if (origin && destination) {
      return calculateDistanceKm(origin, destination);
    }
    return 0;
  }, [origin, destination]);

  const fallbackDurationMinutes = useMemo(() => {
    if (origin && destination) {
      return estimateFallbackDurationMinutes(fallbackDistanceKm, selectedTravelMode);
    }
    return 0;
  }, [origin, destination, fallbackDistanceKm, selectedTravelMode]);

  const effectiveDistanceKm = hasBothPoints
    ? (routeState?.distanceKm ?? fallbackDistanceKm)
    : 0;
  const effectiveDurationMinutes = hasBothPoints
    ? (routeState?.durationMinutes ?? fallbackDurationMinutes)
    : 0;
  const effectiveDurationText = hasBothPoints
    ? (routeState?.durationText || formatTravelDuration(effectiveDurationMinutes))
    : '--';
  const effectiveSource = routeState?.source ?? 'fallback';
  const isComputingRoute = Boolean(hasBothPoints && routeState?.isComputing);

  const deliveryFee = useMemo(() => {
    if (hasBothPoints) {
      return computeQuotePreview({ distanceKm: effectiveDistanceKm }).finalDeliveryFeeFCFA;
    }
    return 0;
  }, [hasBothPoints, effectiveDistanceKm, computeQuotePreview]);

  const handleRouteStateChange = (nextState: InternalRouteState | null) => {
    setRouteState(nextState);
    if (nextState && onRouteCalculatedRef.current) {
      onRouteCalculatedRef.current({
        distanceKm: nextState.distanceKm,
        durationMinutes: nextState.durationMinutes,
        durationText: nextState.durationText,
        source: nextState.source,
        travelMode: nextState.travelMode,
      });
    }
  };

  const center = useMemo(() => {
    if (origin && destination) {
      return {
        lat: (origin.lat + destination.lat) / 2,
        lng: (origin.lng + destination.lng) / 2,
      };
    }
    if (origin) return origin;
    if (destination) return destination;
    return { lat: 6.3703, lng: 2.4312 }; // Cotonou par défaut
  }, [origin, destination]);

  const dispatchTargetCoords = (target: 'origin' | 'destination', pos: LatLng) => {
    if (target === 'origin' && onOriginChange) {
      onOriginChange(pos);
    } else if (target === 'destination' && onDestinationChange) {
      onDestinationChange(pos);
    } else if (onDestinationChange) {
      onDestinationChange(pos);
    }
  };

  const dispatchTargetPlace = (target: 'origin' | 'destination', location: SelectedMapLocation) => {
    const pos = { lat: location.lat, lng: location.lng };
    if (target === 'origin') {
      if (onOriginPlaceSelect) {
        onOriginPlaceSelect(location);
      } else if (onOriginChange) {
        onOriginChange(pos);
      }
    } else {
      if (onDestinationPlaceSelect) {
        onDestinationPlaceSelect(location);
      } else if (onDestinationChange) {
        onDestinationChange(pos);
      }
    }
  };

  const handleMapClick = (e: any) => {
    if (!interactive) return;
    const latLng = e.detail?.latLng || (e.latLng ? { lat: e.latLng.lat(), lng: e.latLng.lng() } : null);
    if (!latLng) return;

    const clickedPos = { lat: latLng.lat, lng: latLng.lng };
    const clickedPlaceId = typeof e.detail?.placeId === 'string' && e.detail.placeId.trim()
      ? e.detail.placeId.trim()
      : null;

    if (clickedPlaceId && typeof e.stop === 'function') {
      e.stop();
    }

    const targetSnapshot: 'origin' | 'destination' = currentTarget;

    if (clickedPlaceId && placesResolverRef.current) {
      setIsResolvingPoi(true);
      void placesResolverRef
        .current(clickedPlaceId, clickedPos)
        .then((resolved) => {
          if (resolved) {
            dispatchTargetPlace(targetSnapshot, resolved);
          } else {
            dispatchTargetCoords(targetSnapshot, clickedPos);
          }
        })
        .finally(() => {
          setIsResolvingPoi(false);
        });
      return;
    }

    dispatchTargetCoords(targetSnapshot, clickedPos);
  };

  const handleOriginDragEnd = (e: google.maps.MapMouseEvent) => {
    if (!interactive || !e.latLng) return;
    dispatchTargetCoords('origin', { lat: e.latLng.lat(), lng: e.latLng.lng() });
  };

  const handleDestinationDragEnd = (e: google.maps.MapMouseEvent) => {
    if (!interactive || !e.latLng) return;
    dispatchTargetCoords('destination', { lat: e.latLng.lat(), lng: e.latLng.lng() });
  };

  const googleMapsUrl = origin && destination
    ? `https://www.google.com/maps/dir/?api=1&origin=${origin.lat},${origin.lng}&destination=${destination.lat},${destination.lng}&travelmode=${selectedTravelMode === 'TWO_WHEELER' ? 'two_wheeler' : 'driving'}`
    : `https://www.google.com/maps/@${center.lat},${center.lng},13z`;

  const effectiveMapError = !apiKey ? 'missing_key' : mapLoadError;

  const infoOverlay = (
    <div className="absolute top-3 left-3 z-10 bg-white/95 dark:bg-slate-900/95 px-3 py-2 rounded-2xl shadow-md border border-slate-200 dark:border-slate-700 text-xs flex items-center gap-2 max-w-[92%] flex-wrap">
      <div className="flex items-center gap-1 text-blue-600 dark:text-blue-400 font-extrabold">
        <MapIcon className="w-4 h-4" />
        <span>Google Maps</span>
      </div>
      <div className="h-3.5 w-px bg-slate-300 dark:bg-slate-700"></div>

      {hasBothPoints ? (
        <>
          <div className="flex items-center gap-1 font-bold text-slate-800 dark:text-slate-100" title="Distance du trajet">
            <Ruler className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
            <span>{effectiveDistanceKm} km</span>
          </div>
          <div className="h-3.5 w-px bg-slate-300 dark:bg-slate-700"></div>
          <div
            className="flex items-center gap-1 font-extrabold text-indigo-800 dark:text-indigo-200 bg-indigo-50 dark:bg-indigo-950/60 px-2 py-0.5 rounded-lg border border-indigo-200 dark:border-indigo-800"
            title={
              effectiveSource === 'google_routes'
                ? 'Temps de trajet calculé par Google Maps Routes (trafic en temps réel)'
                : 'Temps de trajet estimé selon la distance'
            }
          >
            {isComputingRoute ? (
              <span className="w-3 h-3 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin"></span>
            ) : (
              <Clock className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
            )}
            <span>~{effectiveDurationText}</span>
            <span className="text-[10px] font-semibold text-indigo-600 dark:text-indigo-300">
              {effectiveSource === 'google_routes' ? '• Trafic réel' : '• Estimé'}
            </span>
          </div>
          <div className="h-3.5 w-px bg-slate-300 dark:bg-slate-700"></div>
          <div className="flex items-center gap-1 font-black text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 rounded-lg border border-emerald-200 dark:border-emerald-800">
            <span>{deliveryFee.toLocaleString('fr-FR')} {platformConfig.general.currency}</span>
            <span className="text-[10px] font-normal text-emerald-600 dark:text-emerald-400 hidden sm:inline">
              ({platformConfig.pricing.pricePerKmFCFA} F/km)
            </span>
          </div>

          {showTravelModeSelector && (
            <>
              <div className="h-3.5 w-px bg-slate-300 dark:bg-slate-700 hidden sm:block"></div>
              <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 p-0.5 rounded-lg border border-slate-200 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() => setSelectedTravelMode('TWO_WHEELER')}
                  className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold flex items-center gap-1 transition-colors cursor-pointer ${
                    selectedTravelMode === 'TWO_WHEELER'
                      ? 'bg-blue-600 text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                  title="Estimer pour deux-roues / moto"
                >
                  <Bike className="w-3 h-3" />
                  <span>Moto</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedTravelMode('DRIVING')}
                  className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold flex items-center gap-1 transition-colors cursor-pointer ${
                    selectedTravelMode === 'DRIVING'
                      ? 'bg-blue-600 text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                  title="Estimer pour voiture / utilitaire"
                >
                  <Car className="w-3 h-3" />
                  <span>Voiture</span>
                </button>
              </div>
            </>
          )}
        </>
      ) : onlineCouriers.length > 0 && !origin && !destination ? (
        <span className="text-[11px] text-emerald-700 dark:text-emerald-300 font-semibold flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
          {onlineCouriers.length} livreur(s) actif(s) localisé(s) en direct
        </span>
      ) : origin ? (
        <span className="text-[11px] text-blue-700 dark:text-blue-300 font-semibold flex items-center gap-1">
          <span className="w-2 h-2 rounded-full bg-blue-600"></span>
          Collecte définie • Choisissez la destination
        </span>
      ) : destination ? (
        <span className="text-[11px] text-emerald-700 dark:text-emerald-300 font-semibold flex items-center gap-1">
          <span className="w-2 h-2 rounded-full bg-emerald-600"></span>
          Destination définie • Choisissez la collecte
        </span>
      ) : (
        <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium flex items-center gap-1">
          <Info className="w-3.5 h-3.5 text-amber-500" />
          Positionnez vos points de collecte et livraison
        </span>
      )}

      <div className="h-3.5 w-px bg-slate-300 dark:bg-slate-700"></div>
      <a
        href={googleMapsUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="text-[11px] font-bold text-blue-700 dark:text-blue-400 hover:text-blue-900 dark:hover:text-blue-300 underline flex items-center gap-1 ml-auto"
        title="Ouvrir l'itinéraire dans Google Maps"
      >
        <span>GPS</span>
        <ExternalLink className="w-3 h-3" />
      </a>
    </div>
  );

  const mapContainerClasses = `w-full ${heightClass} min-h-[240px] rounded-2xl overflow-hidden relative border border-slate-200 dark:border-slate-700 shadow-sm bg-slate-100 dark:bg-slate-900 flex flex-col`;
  const showingResolving = isResolvingLocation || isResolvingPoi;

  if (!apiKey || effectiveMapError) {
    return (
      <div className={mapContainerClasses}>
        <div className="flex-1 min-h-0 w-full relative flex items-center justify-center p-6 pt-16 text-center bg-slate-100 dark:bg-slate-900">
          {infoOverlay}
          <div className="max-w-md rounded-2xl border border-amber-200 dark:border-amber-800/70 bg-white dark:bg-slate-800 p-4 shadow-sm text-left">
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-xl bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="space-y-1 text-xs">
                <p className="font-bold text-slate-900 dark:text-white">
                  {effectiveMapError === 'missing_key'
                    ? 'Clé Google Maps non configurée sur cet environnement'
                    : effectiveMapError === 'auth'
                    ? 'Autorisation Google Maps refusée pour ce domaine'
                    : 'Impossible de charger la carte Google Maps'}
                </p>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                  {effectiveMapError === 'missing_key'
                    ? 'La variable publique VITE_GOOGLE_MAPS_API_KEY est absente. Le calcul de distance et le lien GPS externe restent disponibles.'
                    : 'Vérifiez la clé API Google Maps, les restrictions de référents HTTP, la facturation et l’activation de Maps JavaScript API dans Google Cloud.'}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <APIProvider
      apiKey={apiKey}
      libraries={['routes', 'places']}
      language="fr"
      region="BJ"
      onLoad={() => setMapLoaded(true)}
      onError={() => setMapLoadError((prev) => prev || 'load')}
    >
      <MapLoadStatusObserver onStatusError={(reason) => reason && setMapLoadError(reason)} />
      <div className="w-full space-y-2">
        {interactive && showSearchBar && (
          <MapPlaceSearchBar
            mapInstanceId={mapInstanceId}
            activeTarget={currentTarget}
            biasCenter={
              currentTarget === 'destination'
                ? destination || origin || { lat: 6.3703, lng: 2.4312 }
                : origin || destination || { lat: 6.3703, lng: 2.4312 }
            }
            onPlaceSelect={(location, target) => dispatchTargetPlace(target, location)}
          />
        )}

        <div className={mapContainerClasses}>
          <div className="flex-1 min-h-0 w-full relative">
            <Map
              id={mapInstanceId}
              defaultCenter={center}
              defaultZoom={origin || destination ? 13 : 12}
              mapId={mapId}
              renderingType={hasWebGL2 ? undefined : RenderingType.RASTER}
              internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
              gestureHandling={interactive ? 'greedy' : 'cooperative'}
              disableDefaultUI={false}
              zoomControl={true}
              mapTypeControl={true}
              fullscreenControl={true}
              streetViewControl={false}
              onClick={handleMapClick}
              className="w-full h-full"
              style={{ width: '100%', height: '100%' }}
            >
              <MapResizeWatcher />
              <PlacesResolverBridge resolverRef={placesResolverRef} />
              <MapRouteRenderer
                origin={origin}
                destination={destination}
                courierPosition={courierPosition}
                onlineCouriers={onlineCouriers}
                waypoints={waypoints}
                travelMode={selectedTravelMode}
                onRouteStateChange={handleRouteStateChange}
              />

              {/* Arrêts ordonnés d'une tournée multi-colis */}
              {waypoints.length > 0 && waypoints.map((wp) => (
                <AdvancedMarker
                  key={`wp-${wp.orderId}-${wp.kind}-${wp.sequence}`}
                  position={wp.position}
                  title={`${wp.sequence}. ${wp.kind === 'pickup' ? 'Collecte' : 'Livraison'} — ${wp.label}`}
                >
                  <div className="relative flex flex-col items-center">
                    <div
                      className={`w-7 h-7 rounded-full text-white text-[11px] font-black shadow-lg border-2 border-white flex items-center justify-center ${
                        wp.kind === 'pickup' ? 'bg-blue-600' : 'bg-emerald-600'
                      }`}
                    >
                      {wp.sequence}
                    </div>
                    <span className="bg-slate-900/90 text-white text-[9px] font-bold px-1.5 py-0.5 rounded shadow mt-0.5 whitespace-nowrap">
                      {wp.kind === 'pickup' ? 'Retrait' : 'Client'} {wp.orderId}
                    </span>
                  </div>
                </AdvancedMarker>
              ))}

              {/* Pin Ramassage Boutique (Bleu) */}
              {waypoints.length === 0 && origin && (
                <AdvancedMarker
                  position={origin}
                  title={interactive ? `${originLabel} (glisser pour ajuster)` : originLabel}
                  draggable={interactive}
                  onDragEnd={interactive ? handleOriginDragEnd : undefined}
                >
                  <div className="relative group cursor-grab active:cursor-grabbing flex flex-col items-center">
                    <div className="bg-blue-600 text-white p-2 rounded-xl shadow-lg border-2 border-white flex items-center justify-center transform hover:scale-110 transition-transform">
                      <Store className="w-4 h-4" />
                    </div>
                    <span className="bg-slate-900/95 text-white text-[10px] font-bold px-2 py-0.5 rounded-md shadow-md mt-1 whitespace-nowrap max-w-[200px] truncate">
                      {originLabel}
                    </span>
                  </div>
                </AdvancedMarker>
              )}

              {/* Pin Destination Client (Émeraude) */}
              {waypoints.length === 0 && destination && (
                <AdvancedMarker
                  position={destination}
                  title={interactive ? `${destinationLabel} (glisser pour ajuster)` : destinationLabel}
                  draggable={interactive}
                  onDragEnd={interactive ? handleDestinationDragEnd : undefined}
                >
                  <div className="relative group cursor-grab active:cursor-grabbing flex flex-col items-center">
                    <div className="bg-emerald-600 text-white p-2 rounded-xl shadow-lg border-2 border-white flex items-center justify-center transform hover:scale-110 transition-transform">
                      <MapPin className="w-4 h-4" />
                    </div>
                    <span className="bg-emerald-800 text-white text-[10px] font-bold px-2 py-0.5 rounded-md shadow-md mt-1 whitespace-nowrap max-w-[220px] truncate">
                      {destinationLabel}
                    </span>
                  </div>
                </AdvancedMarker>
              )}

              {/* Pin Coursier assigné en direct (Ambre) */}
              {courierPosition && (
                <AdvancedMarker position={courierPosition} title={courierName}>
                  <div className="relative group cursor-pointer flex flex-col items-center">
                    <div className="relative bg-amber-500 text-slate-950 p-2 rounded-xl shadow-xl border-2 border-white flex items-center justify-center">
                      <Bike className="w-5 h-5" />
                      <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-emerald-500 border border-white"></span>
                    </div>
                    <span className="bg-amber-600 text-white text-[10px] font-extrabold px-2 py-0.5 rounded-md shadow-md mt-1 whitespace-nowrap">
                      {courierName}
                    </span>
                  </div>
                </AdvancedMarker>
              )}

              {/* Pins Livreurs en ligne à proximité / sur la flotte */}
              {onlineCouriers.map((mc) => (
                <AdvancedMarker
                  key={mc.id}
                  position={mc.position}
                  title={`${mc.name}${mc.vehicle ? ` (${mc.vehicle})` : ''}`}
                  onClick={onSelectOnlineCourier ? () => onSelectOnlineCourier(mc.id) : undefined}
                >
                  <div className="relative group cursor-pointer flex flex-col items-center">
                    <div
                      className={`p-1.5 rounded-xl shadow-lg border-2 border-white flex items-center justify-center transition-transform hover:scale-110 ${
                        mc.isSelected
                          ? 'bg-blue-600 text-white ring-4 ring-blue-300'
                          : mc.status === 'en_course'
                          ? 'bg-indigo-600 text-white'
                          : 'bg-emerald-500 text-white'
                      }`}
                    >
                      <Bike className="w-4 h-4" />
                    </div>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-md shadow-md mt-1 whitespace-nowrap ${
                        mc.isSelected
                          ? 'bg-blue-700 text-white'
                          : 'bg-slate-900/95 text-white'
                      }`}
                    >
                      {mc.name}
                      {typeof mc.distanceKm === 'number' && Number.isFinite(mc.distanceKm)
                        ? ` · ${mc.distanceKm} km`
                        : ''}
                    </span>
                  </div>
                </AdvancedMarker>
              ))}
            </Map>

            {/* Overlay d'information Google Maps en haut à gauche */}
            {infoOverlay}

            {/* Indicateur de résolution d'adresse */}
            {showingResolving && (
              <div className="absolute top-14 left-3 z-10 bg-slate-900/92 text-white text-[11px] font-semibold px-3 py-1.5 rounded-xl shadow-lg flex items-center gap-2 border border-slate-700/70">
                <Loader2 className="w-3.5 h-3.5 text-emerald-400 animate-spin" />
                <span>Récupération de l’adresse exacte…</span>
              </div>
            )}

            {/* Interactive Target Switcher & Hint si interactif */}
            {interactive && (
              <div className="absolute bottom-3 left-3 right-3 z-10 flex items-center justify-between gap-2 flex-wrap">
                <div className="bg-slate-900/95 p-1 rounded-xl shadow-lg border border-slate-700/60 flex items-center gap-1 text-[11px]">
                  <span className="text-slate-300 font-semibold px-2 hidden sm:inline">Placer au clic :</span>
                  <button
                    type="button"
                    onClick={() => setTarget('origin')}
                    className={`px-2.5 py-1 rounded-lg font-bold transition-all flex items-center gap-1 cursor-pointer ${
                      currentTarget === 'origin'
                        ? 'bg-blue-600 text-white shadow-xs ring-2 ring-blue-300/60'
                        : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    <Store className="w-3.5 h-3.5" />
                    <span>Point Collecte</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setTarget('destination')}
                    className={`px-2.5 py-1 rounded-lg font-bold transition-all flex items-center gap-1 cursor-pointer ${
                      currentTarget === 'destination'
                        ? 'bg-emerald-600 text-white shadow-xs ring-2 ring-emerald-300/60'
                        : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    <MapPin className="w-3.5 h-3.5" />
                    <span>Point Livraison</span>
                  </button>
                </div>

                <div className="bg-slate-900/90 text-white text-[10px] font-medium px-2.5 py-1.5 rounded-xl shadow-md flex items-center gap-1.5 pointer-events-none ml-auto">
                  {destination || origin ? (
                    <>
                      <Move className="w-3 h-3 text-emerald-300" />
                      <span>Cliquez ou glissez le pin pour ajuster</span>
                    </>
                  ) : (
                    <>
                      <MousePointerClick className="w-3.5 h-3.5 text-amber-300" />
                      <span>Cliquez sur la carte pour définir la position</span>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </APIProvider>
  );
};

