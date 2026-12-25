import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSelectedLocationFromPlace,
  cleanFormattedAddressForBenin,
  formatMapPinLabel,
  formatSelectedLocationAddress,
  matchBeninCommuneFromLocation,
} from '../utils/locationSync';
import {
  parseValidCoordinates,
  reverseGeocodeCoordinates,
  setReverseGeocodeFetchForTests,
} from '../server/reverseGeocodeService';

describe('Map Location Selection & Field Sync', () => {
  it('matches official Benin commune from Google Places/Geocoding address components and text', () => {
    assert.equal(
      matchBeninCommuneFromLocation({
        lat: 6.3572,
        lng: 2.4176,
        formattedAddress: 'Rue 1205, Haie Vive, Cotonou, Bénin',
        addressComponents: [
          { longText: 'Haie Vive', types: ['neighborhood', 'political'] },
          { longText: 'Cotonou', types: ['locality', 'political'] },
        ],
      }),
      'Cotonou - Haie Vive'
    );

    assert.equal(
      matchBeninCommuneFromLocation({
        lat: 6.4015,
        lng: 2.3422,
        formattedAddress: 'Échangeur de Godomey, Abomey-Calavi, Bénin',
      }),
      'Abomey-Calavi - Godomey'
    );

    // Coordinate-only fallback picks nearest official Benin commune
    assert.equal(
      matchBeninCommuneFromLocation({ lat: 6.4969, lng: 2.6289 }),
      'Porto-Novo (Capitale)'
    );
  });

  it('formats delivery address without duplicating place name or trailing country', () => {
    assert.equal(
      cleanFormattedAddressForBenin('Boulevard Steinmetz, Cotonou, Bénin'),
      'Boulevard Steinmetz, Cotonou'
    );

    assert.equal(
      formatSelectedLocationAddress({
        lat: 6.3638,
        lng: 2.4082,
        displayName: 'Pharmacie Camp Guézo',
        formattedAddress: 'Boulevard Steinmetz, Cadjehoun, Cotonou, Bénin',
        commune: 'Cotonou - Cadjehoun',
        source: 'google_places',
      }),
      'Pharmacie Camp Guézo, Boulevard Steinmetz, Cadjehoun, Cotonou'
    );

    // Does not duplicate displayName if already inside formattedAddress
    assert.equal(
      formatSelectedLocationAddress({
        lat: 6.3638,
        lng: 2.4082,
        displayName: 'Haie Vive',
        formattedAddress: 'Rue 120, Haie Vive, Cotonou, Bénin',
        commune: 'Cotonou - Haie Vive',
        source: 'google_places',
      }),
      'Rue 120, Haie Vive, Cotonou'
    );

    // Honest coordinate fallback when reverse geocoding unavailable
    assert.equal(
      formatSelectedLocationAddress({
        lat: 6.3638,
        lng: 2.4082,
        commune: 'Cotonou - Cadjehoun',
        source: 'commune_fallback',
      }),
      'Point sur carte — Cotonou - Cadjehoun (6.3638, 2.4082)'
    );

    assert.equal(
      formatMapPinLabel(
        {
          lat: 6.3638,
          lng: 2.4082,
          displayName: 'Pharmacie Camp Guézo',
          commune: 'Cotonou - Cadjehoun',
          source: 'google_places',
        },
        'Client'
      ),
      'Pharmacie Camp Guézo'
    );
  });

  it('builds SelectedMapLocation from Google Places (New) JS SDK Place object', () => {
    const built = buildSelectedLocationFromPlace({
      id: 'ChIJ_test_123',
      displayName: 'Stade de l’Amitié',
      formattedAddress: 'Kouhounou, Cotonou, Bénin',
      addressComponents: [
        { longText: 'Kouhounou', shortText: 'Kouhounou', types: ['neighborhood'] },
        { longText: 'Cotonou', shortText: 'Cotonou', types: ['locality'] },
      ],
      location: { lat: () => 6.3861, lng: () => 2.3856 },
    });

    assert.ok(built);
    assert.equal(built.lat, 6.3861);
    assert.equal(built.lng, 2.3856);
    assert.equal(built.commune, 'Cotonou - Kouhounou / Stade');
    assert.equal(built.placeId, 'ChIJ_test_123');
    assert.equal(built.source, 'google_places');
  });

  it('validates WGS84 coordinates strictly and calls Geocoding API v4 REST with attribution header', async () => {
    assert.equal(parseValidCoordinates(99, 2.4), null);
    assert.equal(parseValidCoordinates(6.36, NaN), null);
    assert.deepEqual(parseValidCoordinates('6.3638', '2.4082'), {
      latitude: 6.3638,
      longitude: 2.4082,
    });

    const prevKey = process.env.GOOGLE_MAPS_SERVER_API_KEY;
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'fake-test-server-key';
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};

    setReverseGeocodeFetchForTests(async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = Object.fromEntries(
        Object.entries((init?.headers || {}) as Record<string, string>)
      );
      return new Response(
        JSON.stringify({
          results: [
            {
              placeId: 'ChIJ_geo_1',
              formattedAddress: 'Carrefour Unafrica, Akpakpa, Cotonou, Bénin',
              types: ['street_address'],
              addressComponents: [
                { longText: 'Akpakpa', shortText: 'Akpakpa', types: ['sublocality_level_1'] },
                { longText: 'Cotonou', shortText: 'Cotonou', types: ['locality'] },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    try {
      const res = await reverseGeocodeCoordinates({ latitude: 6.3762, longitude: 2.4563 });
      assert.equal(res.usedExternalApi, true);
      assert.ok(capturedUrl.startsWith('https://geocode.googleapis.com/v4/geocode/location'));
      assert.ok(capturedUrl.includes('languageCode=fr'));
      assert.ok(capturedUrl.includes('regionCode=BJ'));
      assert.equal(capturedHeaders['X-Goog-Maps-Solution-ID'], 'gmp_mcp_codeassist_v1_aistudio');
      assert.equal(res.location.source, 'google_geocoding');
      assert.equal(res.location.commune, 'Cotonou - Akpakpa');
      assert.equal(res.location.formattedAddress, 'Carrefour Unafrica, Akpakpa, Cotonou');
      assert.equal(res.location.placeId, 'ChIJ_geo_1');
    } finally {
      setReverseGeocodeFetchForTests(null);
      if (prevKey === undefined) {
        delete process.env.GOOGLE_MAPS_SERVER_API_KEY;
      } else {
        process.env.GOOGLE_MAPS_SERVER_API_KEY = prevKey;
      }
    }
  });

  it('enforces zero-legacy Google Maps APIs and attribution override across new/edited files', () => {
    const mapSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/maps/GoogleMapDelivery.tsx'),
      'utf8'
    );
    const searchSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/maps/MapPlaceSearchBar.tsx'),
      'utf8'
    );
    const revSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/server/reverseGeocodeService.ts'),
      'utf8'
    );
    const vendorSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/views/VendeurNewDelivery.tsx'),
      'utf8'
    );

    for (const src of [mapSrc, searchSrc, revSrc]) {
      assert.equal(src.includes('new google.maps.Geocoder'), false);
      assert.equal(src.includes('new google.maps.Marker('), false);
      assert.equal(src.includes('google.maps.places.PlacesService'), false);
      assert.equal(src.includes('new google.maps.DirectionsService'), false);
      assert.equal(src.includes('gmp_git_agentskills_v1'), false);
    }
    assert.equal(mapSrc.includes('gmp_mcp_codeassist_v1_aistudio'), true);
    assert.equal(revSrc.includes('gmp_mcp_codeassist_v1_aistudio'), true);

    assert.ok(vendorSrc.includes('showSearchBar={true}'));
    assert.ok(vendorSrc.includes('onDestinationPlaceSelect={applySelectedDropoffLocation}'));
    assert.ok(vendorSrc.includes('onOriginPlaceSelect={applySelectedOriginLocation}'));
  });
});
