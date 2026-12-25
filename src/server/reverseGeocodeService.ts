// Source: Google Maps Platform Code Assist
import {
  matchBeninCommuneFromLocation,
  cleanFormattedAddressForBenin,
  type PlaceAddressComponent,
  type SelectedMapLocation,
} from '../utils/locationSync';

export interface ReverseGeocodeInput {
  latitude: number;
  longitude: number;
}

type FetchImpl = typeof fetch;

let customFetchForTests: FetchImpl | null = null;

export function setReverseGeocodeFetchForTests(impl: FetchImpl | null): void {
  customFetchForTests = impl;
}

function getServerGeocodingApiKey(): string {
  return String(
    process.env.GOOGLE_MAPS_SERVER_API_KEY ||
      process.env.GOOGLE_MAPS_API_KEY ||
      process.env.VITE_GOOGLE_MAPS_API_KEY ||
      ''
  ).trim();
}

function extractComponent(
  components: PlaceAddressComponent[] | undefined,
  types: string[]
): string | undefined {
  if (!Array.isArray(components)) return undefined;
  const match = components.find(
    (c) => Array.isArray(c.types) && types.some((t) => c.types!.includes(t))
  );
  const val = (match?.longText || match?.shortText || '').trim();
  return val || undefined;
}

/**
 * Validates WGS84 latitude / longitude pairs strictly.
 */
export function parseValidCoordinates(
  rawLat: unknown,
  rawLng: unknown
): { latitude: number; longitude: number } | null {
  const latitude = typeof rawLat === 'string' ? Number(rawLat) : rawLat;
  const longitude = typeof rawLng === 'string' ? Number(rawLng) : rawLng;
  if (
    typeof latitude !== 'number' ||
    typeof longitude !== 'number' ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude)
  ) {
    return null;
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return null;
  }
  return { latitude, longitude };
}

/**
 * Reverse geocodes coordinates using Google Maps Geocoding API v4 REST
 * (server-side proxy to avoid browser CORS restrictions and legacy JS Geocoder).
 * Gracefully falls back to closest official Benin commune when no server key
 * is configured or the upstream API is unreachable/restricted.
 */
export async function reverseGeocodeCoordinates(
  input: ReverseGeocodeInput
): Promise<{ location: SelectedMapLocation; usedExternalApi: boolean }> {
  const { latitude, longitude } = input;
  const fallbackCommune = matchBeninCommuneFromLocation({ lat: latitude, lng: longitude });
  const fallbackLocation: SelectedMapLocation = {
    lat: latitude,
    lng: longitude,
    commune: fallbackCommune,
    source: 'commune_fallback',
  };

  const apiKey = getServerGeocodingApiKey();
  if (!apiKey) {
    return { location: fallbackLocation, usedExternalApi: false };
  }

  const url = new URL('https://geocode.googleapis.com/v4/geocode/location');
  url.searchParams.set('location.latitude', String(latitude));
  url.searchParams.set('location.longitude', String(longitude));
  url.searchParams.set('languageCode', 'fr');
  url.searchParams.set('regionCode', 'BJ');

  const fetchFn = customFetchForTests || fetch;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetchFn(url.toString(), {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask':
          'results.placeId,results.formattedAddress,results.addressComponents,results.types,plusCode',
        'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      return { location: fallbackLocation, usedExternalApi: true };
    }

    const payload = (await response.json()) as {
      results?: Array<{
        placeId?: string;
        formattedAddress?: string;
        types?: string[];
        addressComponents?: Array<{
          longText?: string;
          shortText?: string;
          types?: string[];
        }>;
      }>;
    };

    const results = Array.isArray(payload?.results) ? payload.results : [];
    if (results.length === 0) {
      return { location: fallbackLocation, usedExternalApi: true };
    }

    // Prefer street/premise/POI result over coarse country/locality-only entries
    const best =
      results.find((r) =>
        Array.isArray(r.types) &&
        r.types.some((t) =>
          ['street_address', 'route', 'premise', 'subpremise', 'point_of_interest', 'establishment'].includes(t)
        )
      ) ||
      results.find((r) => Boolean(r.formattedAddress)) ||
      results[0];

    const components: PlaceAddressComponent[] = Array.isArray(best.addressComponents)
      ? best.addressComponents.map((c) => ({
          longText: c.longText || undefined,
          shortText: c.shortText || undefined,
          types: Array.isArray(c.types) ? c.types : undefined,
        }))
      : [];

    const rawFormatted = String(best.formattedAddress || '').trim();
    const formattedAddress = cleanFormattedAddressForBenin(rawFormatted) || rawFormatted || undefined;
    const neighborhood = extractComponent(components, [
      'neighborhood',
      'sublocality_level_2',
      'sublocality_level_1',
      'sublocality',
    ]);
    const streetNumber = extractComponent(components, ['street_number']);
    const route = extractComponent(components, ['route']);
    const streetAddress = [streetNumber, route].filter(Boolean).join(' ').trim() || undefined;

    const commune = matchBeninCommuneFromLocation({
      lat: latitude,
      lng: longitude,
      formattedAddress,
      neighborhood,
      addressComponents: components,
    });

    return {
      usedExternalApi: true,
      location: {
        lat: latitude,
        lng: longitude,
        formattedAddress,
        streetAddress,
        neighborhood,
        commune,
        placeId: typeof best.placeId === 'string' && best.placeId.trim() ? best.placeId.trim() : undefined,
        addressComponents: components.length > 0 ? components : undefined,
        source: formattedAddress ? 'google_geocoding' : 'commune_fallback',
      },
    };
  } catch {
    return { location: fallbackLocation, usedExternalApi: true };
  } finally {
    clearTimeout(timeoutId);
  }
}
