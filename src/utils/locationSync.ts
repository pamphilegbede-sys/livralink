import {
  BENIN_COMMUNES_COORDS,
  findClosestBeninCommune,
  isValidBeninCoordinate,
} from '../config/maps';

export interface PlaceAddressComponent {
  longText?: string;
  shortText?: string;
  types?: string[];
}

export interface SelectedMapLocation {
  lat: number;
  lng: number;
  formattedAddress?: string;
  streetAddress?: string;
  displayName?: string;
  neighborhood?: string;
  commune: string;
  placeId?: string;
  addressComponents?: PlaceAddressComponent[];
  source: 'google_places' | 'google_geocoding' | 'commune_fallback';
}

function normalizeTextForMatch(input: string): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractAddressComponentText(
  components: PlaceAddressComponent[] | undefined,
  types: string[]
): string | undefined {
  if (!Array.isArray(components)) return undefined;
  const found = components.find(
    (c) => Array.isArray(c.types) && types.some((t) => c.types!.includes(t))
  );
  const value = (found?.longText || found?.shortText || '').trim();
  return value || undefined;
}

/**
 * Resolves the closest official LivraLink Benin commune dropdown option
 * from Google Places / Geocoding API components + coordinates.
 */
export function matchBeninCommuneFromLocation(input: {
  lat: number;
  lng: number;
  formattedAddress?: string;
  displayName?: string;
  neighborhood?: string;
  addressComponents?: PlaceAddressComponent[];
}): string {
  const candidates: string[] = [];
  const pushCandidate = (value?: string) => {
    const trimmed = String(value || '').trim();
    if (trimmed) candidates.push(trimmed);
  };

  pushCandidate(input.neighborhood);
  pushCandidate(
    extractAddressComponentText(input.addressComponents, [
      'neighborhood',
      'sublocality_level_2',
      'sublocality_level_1',
      'sublocality',
    ])
  );
  pushCandidate(
    extractAddressComponentText(input.addressComponents, ['locality', 'postal_town'])
  );
  pushCandidate(
    extractAddressComponentText(input.addressComponents, [
      'administrative_area_level_3',
      'administrative_area_level_2',
      'administrative_area_level_1',
    ])
  );
  pushCandidate(input.displayName);
  pushCandidate(input.formattedAddress);

  const normalizedCandidates = candidates.map(normalizeTextForMatch).filter(Boolean);

  // Build weighted list of official commune entries so specific districts like
  // "Cotonou - Haie Vive" beat generic "Cotonou" or "Cotonou (Centre-Ville)".
  const officialKeys = Object.keys(BENIN_COMMUNES_COORDS).filter(
    (k) => k !== 'Cotonou' && k !== 'Abomey-Calavi' && k !== 'Porto-Novo' && k !== 'Sèmè-Kpodji'
  );

  // Pass 1: exact sub-area / neighborhood match (e.g. "Haie Vive", "Godomey", "Akpakpa")
  for (const cand of normalizedCandidates) {
    let bestKey: string | null = null;
    let bestScore = 0;

    for (const key of officialKeys) {
      const point = BENIN_COMMUNES_COORDS[key];
      const normKey = normalizeTextForMatch(key);
      const normName = normalizeTextForMatch(point.name);
      const dashParts = key
        .split(/[-–—/()]/)
        .map((p) => normalizeTextForMatch(p))
        .filter((p) => p.length >= 3 && p !== 'centre' && p !== 'ville' && p !== 'capitale' && p !== 'cotonou' && p !== 'abomey calavi');

      // Prefer exact match on full key or name
      if (cand === normKey || cand === normName) {
        return point.commune || key;
      }

      // Check specific neighborhood / city token
      for (const part of dashParts) {
        const regex = new RegExp(`(^|\\s)${part}(\\s|$)`);
        if (regex.test(cand)) {
          const score = 100 + part.length;
          if (score > bestScore) {
            bestScore = score;
            bestKey = point.commune || key;
          }
        }
      }

      if (bestScore === 0 && normName.length >= 4 && cand.includes(normName)) {
        const score = 50 + normName.length;
        if (score > bestScore) {
          bestScore = score;
          bestKey = point.commune || key;
        }
      }
    }

    if (bestKey) return bestKey;
  }

  // Pass 2: coordinate proximity within Benin (official 77 communes dataset)
  if (isValidBeninCoordinate(input.lat, input.lng)) {
    const closest = findClosestBeninCommune(input.lat, input.lng);
    return closest.point.commune || closest.communeKey;
  }

  // Outside Benin or invalid fallback: keep default reference safe
  const fallback = findClosestBeninCommune(input.lat, input.lng);
  return fallback.point.commune || fallback.communeKey;
}

/**
 * Strips redundant country suffixes like ", Bénin" / ", Benin" so delivery address
 * lines stay compact and readable while keeping street + area + city info intact.
 */
export function cleanFormattedAddressForBenin(raw?: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  return trimmed
    .replace(/,\s*(b[eé]nin|benin)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Formats the exact delivery/pickup address string written into the form input
 * so the map marker label and the form field display the exact same location.
 */
export function formatSelectedLocationAddress(location: SelectedMapLocation): string {
  const cleanName = String(location.displayName || '').trim();
  const cleanFormatted = cleanFormattedAddressForBenin(location.formattedAddress);
  const cleanStreet = cleanFormattedAddressForBenin(location.streetAddress);

  if (cleanName && cleanFormatted) {
    const normName = normalizeTextForMatch(cleanName);
    const normFormatted = normalizeTextForMatch(cleanFormatted);
    if (normFormatted.includes(normName)) {
      return cleanFormatted;
    }
    return `${cleanName}, ${cleanFormatted}`;
  }

  if (cleanFormatted) return cleanFormatted;
  if (cleanName && cleanStreet && !normalizeTextForMatch(cleanStreet).includes(normalizeTextForMatch(cleanName))) {
    return `${cleanName}, ${cleanStreet}`;
  }
  if (cleanName) return cleanName;
  if (cleanStreet) return cleanStreet;

  // Honest coordinate-based label when reverse geocoding is unavailable
  const latStr = location.lat.toFixed(4);
  const lngStr = location.lng.toFixed(4);
  return `Point sur carte — ${location.commune} (${latStr}, ${lngStr})`;
}

/**
 * Builds a concise pin label for the map marker matching the selected location.
 */
export function formatMapPinLabel(
  location: SelectedMapLocation | null | undefined,
  fallbackLabel: string
): string {
  if (!location) return fallbackLabel;
  if (location.displayName && location.displayName.trim()) {
    return location.displayName.trim();
  }
  const cleanAddr = cleanFormattedAddressForBenin(location.formattedAddress);
  if (cleanAddr) {
    const shortPart = cleanAddr.split(',')[0]?.trim();
    if (shortPart && shortPart.length >= 3) {
      return shortPart.length > 36 ? `${shortPart.slice(0, 35)}…` : shortPart;
    }
  }
  return location.commune || fallbackLabel;
}

/**
 * Builds a SelectedMapLocation from a Google Maps Places (New) Place object.
 */
export function buildSelectedLocationFromPlace(
  place: {
    id?: string;
    displayName?: string | null;
    formattedAddress?: string | null;
    addressComponents?: Array<{
      longText?: string | null;
      shortText?: string | null;
      types?: string[];
    }> | null;
    location?: { lat: (() => number) | number; lng: (() => number) | number } | null;
  },
  fallbackCoords?: { lat: number; lng: number }
): SelectedMapLocation | null {
  const rawLat =
    typeof place.location?.lat === 'function'
      ? place.location.lat()
      : typeof place.location?.lat === 'number'
      ? place.location.lat
      : fallbackCoords?.lat;
  const rawLng =
    typeof place.location?.lng === 'function'
      ? place.location.lng()
      : typeof place.location?.lng === 'number'
      ? place.location.lng
      : fallbackCoords?.lng;

  if (
    typeof rawLat !== 'number' ||
    typeof rawLng !== 'number' ||
    !Number.isFinite(rawLat) ||
    !Number.isFinite(rawLng)
  ) {
    return null;
  }

  const components: PlaceAddressComponent[] = Array.isArray(place.addressComponents)
    ? place.addressComponents.map((c) => ({
        longText: c.longText || undefined,
        shortText: c.shortText || undefined,
        types: Array.isArray(c.types) ? c.types : undefined,
      }))
    : [];

  const displayName = String(place.displayName || '').trim() || undefined;
  const formattedAddress = String(place.formattedAddress || '').trim() || undefined;
  const neighborhood = extractAddressComponentText(components, [
    'neighborhood',
    'sublocality_level_1',
    'sublocality',
  ]);
  const streetAddress = extractAddressComponentText(components, ['route', 'street_address']);

  const commune = matchBeninCommuneFromLocation({
    lat: rawLat,
    lng: rawLng,
    formattedAddress,
    displayName,
    neighborhood,
    addressComponents: components,
  });

  return {
    lat: rawLat,
    lng: rawLng,
    displayName,
    formattedAddress,
    streetAddress,
    neighborhood,
    commune,
    placeId: typeof place.id === 'string' && place.id.trim() ? place.id.trim() : undefined,
    addressComponents: components.length > 0 ? components : undefined,
    source: 'google_places',
  };
}

/**
 * Formats coordinates safely as "6.3571, 2.4175".
 */
export function formatCoordsLabel(pos: { lat: number; lng: number } | null | undefined): string {
  if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lng)) return '';
  return `${pos.lat.toFixed(4)}, ${pos.lng.toFixed(4)}`;
}
