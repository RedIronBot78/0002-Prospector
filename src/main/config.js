/*
 * config.js — DATA-DRIVEN providers, terrain sources & regions.
 * =============================================================================
 * Nothing in the engine is hard-coded to a state, a provider, or a mineral.
 * To extend the app you APPEND data here — you do not change engine code.
 *
 * Two kinds of base data, deliberately separated:
 *
 *   TERRAIN (elevation) — the primary product. Acquired as SOURCE ELEVATION
 *     DATA (lidar-derived bare-earth DEMs where available) through the
 *     provider's `terrain.discovery` service, then processed locally into
 *     raster-dem tiles. All terrain visualization (hillshade today; slope,
 *     aspect, contours, 3D later) derives from this one dataset.
 *
 *   REFERENCE layers (topo, imagery) — pictures for context. Cached as
 *     rendered XYZ tiles because that is the only form their sources exist in.
 *
 *   A REGION is a named, bounded convenience preset tied to a provider.
 *
 * ----------------------------------------------------------------------------
 * ADDING A NEW REGION (e.g. Nevada): append to REGIONS:
 *   {
 *     id: 'us-nv', name: 'Nevada', providerId: 'usgs',
 *     bbox: { west: -120.0, south: 35.0, east: -114.0, north: 42.0 },
 *     defaultCenter: [-117.0, 39.0], defaultZoom: 6
 *   }
 *
 * ADDING A NEW PROVIDER (another country's mapping agency): append to
 * PROVIDERS with its own referenceLayers / terrain / elevationService /
 * geocoder. The catalog, downloader, processor, protocol handler and services
 * read these fields generically. A new terrain discovery *protocol* (something
 * other than TNM-style product search) needs a branch in terrain-catalog.js;
 * everything downstream (download, processing, rendering) is source-agnostic.
 * ============================================================================
 */
'use strict';

// Reference-layer tile downloads never exceed this zoom.
const HARD_MAX_ZOOM = 16;

/*
 * The processed elevation dataset. One MBTiles pyramid of terrarium-encoded
 * raster-dem tiles, merged across every terrain area the user acquires.
 * Served at ptiles://terrain-dem/{z}/{x}/{y}; consumed by MapLibre as a
 * raster-dem source (GPU hillshade + 3D terrain from the same tiles).
 */
const TERRAIN_DEM = {
  host: 'terrain-dem', // ptiles:// hostname
  file: 'terrain-dem.mbtiles', // lives in the tiles/ directory
  format: 'png',
  encoding: 'terrarium',
  minZoom: 8, // below this the online preview relief carries browsing
};

const PROVIDERS = [
  {
    id: 'usgs',
    name: 'USGS (United States)',
    coverage: 'United States',

    /*
     * TERRAIN — elevation-data acquisition.
     *
     * discovery: The National Map (TNM) Access API, USGS's official
     * programmatic product-search service. Given a bbox + dataset tag it
     * returns the exact source files (Cloud-Optimized GeoTIFFs staged on
     * prd-tnm.s3.amazonaws.com — USGS's official bulk-download host, which
     * supports HTTP range requests) with per-file size, bounds and date.
     *
     * datasets are listed BEST FIRST. The catalog queries them in order and
     * auto-selects the highest-resolution product that actually covers the
     * requested area — coverage is discovered per-request from live metadata,
     * never assumed. maxZoom caps local tile generation at the zoom where one
     * output pixel ≈ one source cell (MapLibre overzooms smoothly past it).
     *
     * NOTE: NED 1/9 arc-second (3 m, lidar-derived) is deliberately absent:
     * USGS distributes it only as ERDAS IMG inside ZIP, which this app cannot
     * decode without GDAL. Its footprint is being superseded by the 1-meter
     * program. See DEVELOPER.md "Known limitations".
     */
    terrain: {
      discovery: {
        type: 'tnm',
        productsUrl: 'https://tnmaccess.nationalmap.gov/api/v1/products',
        datasets: [
          {
            tag: 'Digital Elevation Model (DEM) 1 meter',
            label: '1-meter lidar-derived bare-earth DEM',
            shortLabel: '1 m lidar',
            resolutionM: 1,
            lidarDerived: true,
            maxZoom: 17,
          },
          {
            tag: 'National Elevation Dataset (NED) 1/3 arc-second',
            label: '10-meter elevation (1/3 arc-second DEM)',
            shortLabel: '10 m',
            resolutionM: 10,
            lidarDerived: false,
            maxZoom: 14,
          },
          {
            tag: 'National Elevation Dataset (NED) 1 arc-second',
            label: '30-meter elevation (1 arc-second DEM)',
            shortLabel: '30 m',
            resolutionM: 30,
            lidarDerived: false,
            maxZoom: 12,
          },
        ],
      },
      // Online browsing preview only (live raster, never bulk-downloaded):
      // pre-rendered USGS shaded relief shown where no local terrain exists.
      previewUrlTemplate:
        'https://basemap.nationalmap.gov/arcgis/rest/services/USGSShadedReliefOnly/MapServer/tile/{z}/{y}/{x}',
    },

    /*
     * REFERENCE layers — rendered map images for context, cached tile-by-tile
     * (their sources only exist pre-rendered). Each is an independent MBTiles
     * cache target.
     */
    referenceLayers: {
      topo: {
        label: 'Topographic Map (USGS Topo)',
        description: 'Standard USGS topo: contours, roads, water, place names.',
        urlTemplate:
          'https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}',
        tileScheme: 'arcgis', // URL order is z, y, x (row before column)
        format: 'jpg', // mixed JPEG/PNG cache; protocol handler sniffs type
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

    // Online point-elevation fallback, used only where no local DEM covers
    // the cursor (local DEM lookups are preferred — see elevation.js).
    elevationService: {
      type: 'usgs-epqs',
      urlTemplate:
        'https://epqs.nationalmap.gov/v1/json?x={lng}&y={lat}&units=Feet&includeDate=false',
      resultPath: 'value',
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

function getReferenceLayer(providerId, layerId) {
  const p = getProvider(providerId);
  if (!p) return null;
  return p.referenceLayers[layerId] || null;
}

// Stable on-disk name for a (provider, reference-layer) MBTiles file.
function mbtilesName(providerId, layerId) {
  return `${providerId}-${layerId}.mbtiles`;
}

module.exports = {
  PROVIDERS,
  REGIONS,
  HARD_MAX_ZOOM,
  TERRAIN_DEM,
  getProvider,
  getReferenceLayer,
  mbtilesName,
};
