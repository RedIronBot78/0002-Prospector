/*
 * config.js — DATA-DRIVEN providers & regions.
 * =============================================================================
 * This is the heart of ProspectorMap's region/provider model. Nothing in the
 * engine is hard-coded to a state, a provider, or a mineral. To extend the app
 * you APPEND data here (and, for user-drawn areas, persist regions in
 * prospector.db) — you do not change engine code.
 *
 *   PROVIDER = how to fetch tiles + ancillary data (elevation, geocoder) for
 *              some coverage area.
 *   REGION   = a named, bounded convenience preset tied to a provider.
 *
 * ----------------------------------------------------------------------------
 * ADDING A NEW REGION (e.g. Nevada):  append to REGIONS:
 *   {
 *     id: 'us-nv', name: 'Nevada', providerId: 'usgs',
 *     bbox: { west: -120.0, south: 35.0, east: -114.0, north: 42.0 },
 *     defaultCenter: [-117.0, 39.0], defaultZoom: 6
 *   }
 *
 * ADDING A NEW PROVIDER (e.g. a non-US national service): append to PROVIDERS
 * with its own tileLayers / elevationService / geocoder. A region then points
 * at it via providerId. The download engine, protocol handler, elevation and
 * geocoder services all read these fields generically — no other code changes.
 * ============================================================================
 */
'use strict';

// Default zoom ranges. "Whole region" downloads stop at a moderate zoom to keep
// size sane; small drawn areas may go deeper because the tile count stays low.
const DEFAULT_REGION_ZOOM = { minZoom: 5, maxZoom: 12 };
const DEFAULT_AREA_ZOOM = { minZoom: 5, maxZoom: 15 };
const HARD_MAX_ZOOM = 16;

const PROVIDERS = [
  {
    id: 'usgs',
    name: 'USGS (United States)',
    coverage: 'United States',
    // Each tile layer is an independent cache target -> its own MBTiles file.
    tileLayers: {
      hillshade: {
        label: 'Terrain Hillshade (Shaded Relief)',
        description:
          'USGS shaded-relief terrain derived from 3DEP elevation — reveals ' +
          'drainage patterns, ridgelines, and subtle terrain structure.',
        // NOTE: The 3DEPElevation ImageServer has no XYZ tile cache (its /tile
        // endpoint 404s). USGSShadedReliefOnly is the cached, pre-rendered
        // shaded-relief tile service and is the correct hillshade source.
        urlTemplate:
          'https://basemap.nationalmap.gov/arcgis/rest/services/USGSShadedReliefOnly/MapServer/tile/{z}/{y}/{x}',
        tileScheme: 'arcgis', // URL order is z, y, x (row before column)
        format: 'jpg', // USGS basemap caches serve JPEG (protocol sniffs anyway)
        minZoom: 0,
        maxZoom: 16,
      },
      topo: {
        label: 'Topographic Map (USGS Topo)',
        description: 'Standard USGS topo: contours, roads, water, place names.',
        urlTemplate:
          'https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}',
        tileScheme: 'arcgis',
        format: 'jpg', // USGSTopo is a mixed JPEG/PNG cache; handler sniffs type
        minZoom: 0,
        maxZoom: 16,
      },
      imagery: {
        label: 'Satellite Imagery',
        description: 'Aerial/satellite imagery for ground-truthing terrain.',
        urlTemplate:
          'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}',
        tileScheme: 'arcgis',
        format: 'jpg',
        minZoom: 0,
        maxZoom: 16,
      },
    },
    elevationService: {
      type: 'usgs-epqs',
      urlTemplate:
        'https://epqs.nationalmap.gov/v1/json?x={lng}&y={lat}&units=Feet&includeDate=false',
      resultPath: 'value', // where the elevation number lives in the JSON
      units: 'ft',
    },
    geocoder: {
      type: 'nominatim',
      urlTemplate:
        'https://nominatim.openstreetmap.org/search?format=json&q={query}&limit=5',
      userAgent: 'ProspectorMap/1.0',
    },
  },
];

// Built-in regions. Arizona ships as the one preset; everything else is data.
const REGIONS = [
  {
    id: 'us-az',
    name: 'Arizona',
    providerId: 'usgs',
    bbox: { west: -114.8, south: 31.3, east: -109.0, north: 37.0 },
    defaultCenter: [-111.9, 34.5],
    defaultZoom: 7,
  },
];

// ---- lookups ---------------------------------------------------------------
function getProvider(providerId) {
  return PROVIDERS.find((p) => p.id === providerId) || null;
}

function getRegion(regionId) {
  return REGIONS.find((r) => r.id === regionId) || null;
}

function getLayer(providerId, layerId) {
  const p = getProvider(providerId);
  if (!p) return null;
  return p.tileLayers[layerId] || null;
}

// Stable on-disk name for a (provider, layer) MBTiles file. The scheme must
// accommodate future providers/layers, so it is always `${provider}-${layer}`.
function mbtilesName(providerId, layerId) {
  return `${providerId}-${layerId}.mbtiles`;
}

// Returns the list of layer ids for a provider in a stable display order.
function layerIds(providerId) {
  const p = getProvider(providerId);
  return p ? Object.keys(p.tileLayers) : [];
}

module.exports = {
  PROVIDERS,
  REGIONS,
  DEFAULT_REGION_ZOOM,
  DEFAULT_AREA_ZOOM,
  HARD_MAX_ZOOM,
  getProvider,
  getRegion,
  getLayer,
  layerIds,
  mbtilesName,
};
