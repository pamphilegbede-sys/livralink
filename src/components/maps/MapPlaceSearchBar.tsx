/// <reference types="google.maps" />
// Source: Google Maps Platform Code Assist
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useMap, useMapsLibrary } from '@vis.gl/react-google-maps';
import { Loader2, MapPin, Search, X } from 'lucide-react';
import {
  buildSelectedLocationFromPlace,
  type SelectedMapLocation,
} from '../../utils/locationSync';

export interface MapPlaceSearchBarProps {
  activeTarget: 'origin' | 'destination';
  biasCenter?: { lat: number; lng: number } | null;
  placeholder?: string;
  mapInstanceId?: string;
  onPlaceSelect: (location: SelectedMapLocation, target: 'origin' | 'destination') => void;
}

/**
 * Modern Places API (New) Autocomplete search bar using
 * AutocompleteSuggestion.fetchAutocompleteSuggestions + AutocompleteSessionToken
 * + place.fetchFields(). Never uses legacy PlacesService/Autocomplete.
 */
export const MapPlaceSearchBar: React.FC<MapPlaceSearchBarProps> = ({
  activeTarget,
  biasCenter,
  placeholder,
  mapInstanceId,
  onPlaceSelect,
}) => {
  const placesLib = useMapsLibrary('places');
  const map = useMap(mapInstanceId);

  const [inputValue, setInputValue] = useState('');
  const [suggestions, setSuggestions] = useState<google.maps.places.AutocompleteSuggestion[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isFetchingDetails, setIsFetchingDetails] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const sessionTokenRef = useRef<google.maps.places.AutocompleteSessionToken | null>(null);
  const lastFetchedKeyRef = useRef<string | null>(null);
  const onPlaceSelectRef = useRef(onPlaceSelect);
  onPlaceSelectRef.current = onPlaceSelect;
  const activeTargetRef = useRef(activeTarget);
  activeTargetRef.current = activeTarget;
  const containerRef = useRef<HTMLDivElement>(null);

  // Primitive keys for safe useEffect dependencies (no object literals)
  const trimmed = inputValue.trim();
  const biasLat = biasCenter && Number.isFinite(biasCenter.lat) ? biasCenter.lat.toFixed(3) : '';
  const biasLng = biasCenter && Number.isFinite(biasCenter.lng) ? biasCenter.lng.toFixed(3) : '';

  const resetSession = useCallback(() => {
    sessionTokenRef.current = null;
    lastFetchedKeyRef.current = null;
    setSuggestions([]);
    setIsLoading(false);
    setErrorMsg(null);
  }, []);

  // Close dropdown on outside click
  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  useEffect(() => {
    if (!placesLib || !isOpen) return;

    if (trimmed.length < 2) {
      lastFetchedKeyRef.current = null;
      setSuggestions((prev) => (prev.length > 0 ? [] : prev));
      setErrorMsg(null);
      setIsLoading(false);
      return;
    }

    const requestKey = `${trimmed}::${biasLat},${biasLng}`;
    if (lastFetchedKeyRef.current === requestKey) return;

    let cancelled = false;
    let completed = false;

    const timerId = window.setTimeout(() => {
      if (cancelled) return;
      lastFetchedKeyRef.current = requestKey;

      const { AutocompleteSessionToken, AutocompleteSuggestion } = placesLib;
      if (!sessionTokenRef.current) {
        sessionTokenRef.current = new AutocompleteSessionToken();
      }

      const request: google.maps.places.AutocompleteRequest = {
        input: trimmed,
        language: 'fr',
        region: 'bj',
        includedRegionCodes: ['bj'],
        sessionToken: sessionTokenRef.current,
      };

      if (biasLat && biasLng) {
        request.locationBias = {
          center: { lat: Number(biasLat), lng: Number(biasLng) },
          radius: 30000,
        };
      }

      setIsLoading(true);
      setErrorMsg(null);

      AutocompleteSuggestion.fetchAutocompleteSuggestions(request)
        .then((res) => {
          if (cancelled) return;
          completed = true;
          setSuggestions(res.suggestions || []);
          setIsLoading(false);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          completed = true;
          setSuggestions([]);
          setIsLoading(false);
          setErrorMsg('Recherche indisponible. Cliquez directement sur la carte pour placer le repère.');
          console.warn('Autocomplete Places (New) indisponible:', err);
        });
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
      if (!completed && lastFetchedKeyRef.current === requestKey) {
        lastFetchedKeyRef.current = null;
      }
      if (!completed) {
        setIsLoading(false);
      }
    };
  }, [placesLib, trimmed, biasLat, biasLng, isOpen]);

  const handleSelectSuggestion = useCallback(
    async (suggestion: google.maps.places.AutocompleteSuggestion) => {
      const pred = suggestion.placePrediction;
      if (!pred) return;

      setIsFetchingDetails(true);
      setIsOpen(false);
      setErrorMsg(null);

      try {
        const place = pred.toPlace();
        await place.fetchFields({
          fields: ['displayName', 'formattedAddress', 'addressComponents', 'location', 'viewport'],
        });

        const selected = buildSelectedLocationFromPlace({
          id: place.id || pred.placeId,
          displayName: place.displayName || pred.mainText?.text || undefined,
          formattedAddress: place.formattedAddress || pred.text?.text || undefined,
          addressComponents: place.addressComponents || undefined,
          location: place.location || undefined,
        });

        if (selected) {
          setInputValue(
            selected.displayName && selected.formattedAddress
              ? `${selected.displayName}`
              : selected.formattedAddress || pred.text?.text || ''
          );
          if (map) {
            if (place.viewport) {
              map.fitBounds(place.viewport, { top: 60, right: 45, bottom: 60, left: 45 });
            } else {
              map.panTo({ lat: selected.lat, lng: selected.lng });
              map.setZoom(16);
            }
          }
          onPlaceSelectRef.current(selected, activeTargetRef.current);
        }
        resetSession();
      } catch (err) {
        console.warn('Lecture des détails du lieu impossible:', err);
        setErrorMsg('Impossible de récupérer ce lieu. Cliquez sur la carte pour confirmer.');
      } finally {
        setIsFetchingDetails(false);
      }
    },
    [map, resetSession]
  );

  const targetPlaceholder =
    placeholder ||
    (activeTarget === 'origin'
      ? 'Rechercher le lieu de collecte (boutique, carrefour, rue...)'
      : 'Rechercher le lieu de livraison (pharmacie, rue, quartier...)');

  return (
    <div ref={containerRef} className="relative w-full z-30">
      <div className="flex items-center gap-2 bg-white dark:bg-slate-900 rounded-xl border border-slate-300 dark:border-slate-700 focus-within:border-blue-600 focus-within:ring-2 focus-within:ring-blue-100 dark:focus-within:ring-blue-900/40 px-3 py-2 shadow-2xs transition-all">
        {isLoading || isFetchingDetails ? (
          <Loader2 className="w-4 h-4 text-blue-600 dark:text-blue-400 animate-spin shrink-0" />
        ) : (
          <Search className="w-4 h-4 text-slate-400 shrink-0" />
        )}
        <input
          type="text"
          value={inputValue}
          onChange={(e) => {
            setInputValue(e.target.value);
            setIsOpen(true);
            if (errorMsg) setErrorMsg(null);
          }}
          onFocus={() => {
            if (trimmed.length >= 2) setIsOpen(true);
          }}
          placeholder={targetPlaceholder}
          aria-label={targetPlaceholder}
          className="w-full bg-transparent text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 outline-none"
        />
        <span
          className={`hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold shrink-0 ${
            activeTarget === 'origin'
              ? 'bg-blue-100 dark:bg-blue-950/70 text-blue-700 dark:text-blue-300'
              : 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300'
          }`}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              activeTarget === 'origin' ? 'bg-blue-600' : 'bg-emerald-600'
            }`}
          />
          {activeTarget === 'origin' ? 'Collecte' : 'Livraison'}
        </span>
        {inputValue && (
          <button
            type="button"
            onClick={() => {
              setInputValue('');
              resetSession();
              setIsOpen(false);
            }}
            aria-label="Effacer la recherche"
            className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5 rounded cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {errorMsg && (
        <p className="mt-1 px-1 text-[11px] text-amber-700 dark:text-amber-300 font-medium">
          {errorMsg}
        </p>
      )}

      {isOpen && suggestions.length > 0 && (
        <ul
          role="listbox"
          className="absolute left-0 right-0 mt-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl max-h-60 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 z-50"
        >
          {suggestions.map((suggestion, idx) => {
            const pred = suggestion.placePrediction;
            if (!pred) return null;
            const mainText = pred.mainText?.text || pred.text?.text || 'Lieu Google Maps';
            const secondaryText = pred.secondaryText?.text || '';
            return (
              <li key={pred.placeId || `${mainText}-${idx}`}>
                <button
                  type="button"
                  onClick={() => {
                    void handleSelectSuggestion(suggestion);
                  }}
                  className="w-full text-left px-3.5 py-2.5 hover:bg-blue-50 dark:hover:bg-slate-800 transition-colors flex items-start gap-2.5 cursor-pointer"
                >
                  <MapPin
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      activeTarget === 'origin'
                        ? 'text-blue-600 dark:text-blue-400'
                        : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-bold text-slate-900 dark:text-white truncate">
                      {mainText}
                    </span>
                    {secondaryText && (
                      <span className="block text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {secondaryText}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {isOpen && !isLoading && !errorMsg && trimmed.length >= 2 && suggestions.length === 0 && placesLib && (
        <div className="absolute left-0 right-0 mt-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-lg px-3.5 py-2.5 text-[11px] text-slate-500 dark:text-slate-400 z-50">
          Aucun résultat trouvé au Bénin. Cliquez directement sur la carte pour placer le repère.
        </div>
      )}
    </div>
  );
};
