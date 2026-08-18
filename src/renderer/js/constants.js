/* =============================================================================
 * constants.js — shared renderer constants & helpers.
 * Loaded first; everything else hangs off window.PM.
 * ========================================================================== */
'use strict';

window.PM = window.PM || {};

/* -----------------------------------------------------------------------------
 * LAYER IDs & Z-ORDER — the single source of truth for layer stacking.
 * MapLibre draws layers in insertion order (later = on top). We add them in the
 * ORDER array order at startup so terrain, future overlays, and user features
 * always stack predictably:
 *
 *   background  (bottom)
 *   remote-*    online fallback rasters (lowest priority)
 *   local-*     cached rasters from ptiles://  (the offline norm)
 *   --- EXTENSION POINT: vector overlays go here, above terrain ---
 *   geology, hydrology, land-status, mining-claims, grid-search
 *   waypoints   user features (near top)
 *   draw-area   selection rectangle (always top)
 * --------------------------------------------------------------------------- */
PM.LAYERS = {
  BACKGROUND: 'bg',

  REMOTE_IMAGERY: 'remote-imagery',
  LOCAL_IMAGERY: 'local-imagery',
  REMOTE_TOPO: 'remote-topo',
  LOCAL_TOPO: 'local-topo',
  REMOTE_HILLSHADE: 'remote-hillshade',
  LOCAL_HILLSHADE: 'local-hillshade',

  // ---- EXTENSION POINT: future vector overlay layer ids (stubs) ----
  GEOLOGY: 'geology',
  HYDROLOGY: 'hydrology',
  LAND_STATUS: 'land-status',
  MINING_CLAIMS: 'mining-claims',
  GRID_SEARCH: 'grid-search',

  WAYPOINTS: 'waypoints',
  DRAW_AREA: 'draw-area',
};

// The "anchor" above which extension vector layers should be inserted so they
// sit above terrain but below user waypoints. map.js exposes addVectorLayer()
// that defaults beforeId to this.
PM.VECTOR_ANCHOR = PM.LAYERS.WAYPOINTS;

// Terrain layer display order (bottom -> top) and their local/remote source ids.
PM.TERRAIN_ORDER = ['imagery', 'topo', 'hillshade'];

// Future (scaffolded) layers shown disabled in the panel. Generic to ALL
// prospecting — not gold-specific.
PM.FUTURE_LAYERS = [
  { id: 'mining-claims', label: 'Mining Claims' },
  { id: 'land-status', label: 'Land Status (BLM/USFS/etc.)' },
  { id: 'grid-search', label: 'Grid Search Tracker' },
  { id: 'waypoints', label: 'Waypoints & Pins' },
  { id: 'geology', label: 'Geological Data' },
  { id: 'hydrology', label: 'Hydrology / Drainages' },
  { id: 'custom-import', label: 'Custom Import (GPX/GeoJSON/KML)' },
];

// Keyboard shortcuts — used for handling AND for the in-app help list.
PM.KEYS = [
  { combo: 'L', desc: 'Cycle terrain layer mode (hillshade → topo → imagery)' },
  { combo: '1 / 2 / 3', desc: 'Toggle hillshade / topo / imagery' },
  { combo: 'D', desc: 'Open the Download panel' },
  { combo: 'A', desc: 'Enter / exit draw-area mode' },
  { combo: 'P', desc: 'Toggle the Layers panel' },
  { combo: 'N', desc: 'Reset north & pitch (face up, flat)' },
  { combo: 'R', desc: 'Reset to region overview' },
  { combo: '+ / -', desc: 'Zoom in / out' },
  { combo: 'Arrows', desc: 'Pan the map' },
  { combo: '?', desc: 'Show this shortcuts list' },
  { combo: 'Esc', desc: 'Cancel draw / close panels' },
];

/* ---- formatting helpers ---- */
PM.fmt = {
  bytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(n) / Math.log(1024));
    return `${(n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
  },
  int(n) {
    return (n || 0).toLocaleString('en-US');
  },
  duration(sec) {
    if (sec == null || !isFinite(sec)) return '—';
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m < 60) return `${m}m ${s}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  },
  coord(n, dec = 5) {
    return Number(n).toFixed(dec);
  },
};

// Shared mutable app state.
PM.state = {
  providers: [],
  regions: [],
  activeProviderId: 'usgs',
  activeRegion: null,
  layerVisible: { hillshade: true, topo: false, imagery: false },
  layerOpacity: { hillshade: 1, topo: 1, imagery: 1 },
  onlineFallback: true,
  currentMode: 'hillshade',
  drawMode: false,
  lastDrawnBbox: null,
};
