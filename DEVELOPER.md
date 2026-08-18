# ProspectorMap — Developer Notes

This document explains the two extension surfaces you'll use to grow the app
**without touching the core**:

1. The **region / provider model** — add states, countries, and data sources as
   *data*.
2. The **layer extension API** — add overlays (claims, land status, waypoints,
   custom imports) as *modules*.

It closes with a build/run reference.

---

## 1. Architecture at a glance

```
src/
├── main/                  Electron MAIN process (owns fs + SQLite + network)
│   ├── main.js            app lifecycle, window, protocol + IPC registration
│   ├── config.js          ★ PROVIDERS + REGIONS as data (the extension point)
│   ├── tile-coords.js     XYZ ⇄ TMS ⇄ Web-Mercator math (unit-tested)
│   ├── mbtiles.js         one cached SQLite connection per .mbtiles file
│   ├── tile-protocol.js   the ptiles:// handler (200 on hit, 204 on miss)
│   ├── download-engine.js resumable, bounded-concurrency tile downloader
│   ├── db.js              prospector.db (settings, user regions, history…)
│   ├── elevation.js       provider-aware elevation lookups
│   ├── geocoder.js        provider-aware place search
│   ├── network.js         tiny https helper (timeouts, redirects, UA)
│   └── ipc.js             wires all of the above to preload channels
├── preload/preload.js     contextBridge → window.ProspectorAPI (only bridge)
└── renderer/
    ├── index.html / styles.css
    └── js/
        ├── constants.js   ★ PM.LAYERS z-order + PM.VECTOR_ANCHOR
        ├── map.js         ★ window.ProspectorMap extension API
        ├── layers.js, search.js, draw.js, download.js, status.js, app.js
```

**Process boundaries (important):**

- The **renderer never** touches Node, `fs`, SQLite, or the raw network. It only
  calls `window.ProspectorAPI.*` (defined in `preload.js`, handled in `ipc.js`).
- `better-sqlite3` is **synchronous** and lives **only** in the main process.
- Cached tiles reach the map through the privileged **`ptiles://`** protocol, so
  rendering reads from local storage, not the network, during normal use.

**Storage** (under Electron's `userData`):

```
tiles/<provider>-<layer>.mbtiles   e.g. usgs-hillshade.mbtiles
prospector.db                      settings, user regions, download history
prospectormap.log
```

---

## 2. The region / provider model (`src/main/config.js`)

Two plain data structures drive everything. **Adding coverage is data entry, not
code surgery.**

- A **PROVIDER** describes *how to fetch* tiles + elevation + geocoding for some
  coverage area (URL templates, formats, zoom limits, service types).
- A **REGION** is a named, bounded preset that points at a provider by id.

The download engine, `ptiles://` handler, elevation, and geocoder all read these
fields **generically**. They contain no place names or provider names.

### Tile coordinate notes (already handled for you)

- MapLibre asks for **XYZ** tiles (`{z}/{x}/{y}`, origin top-left).
- MBTiles stores **TMS** rows (origin bottom-left): `tmsY = (2^z − 1) − y`. The
  flip is applied in exactly one place (`tile-coords.flipY`) and used by both the
  writer and the reader.
- USGS ArcGIS endpoints are `/tile/{z}/{row}/{col}` = `{z}/{y}/{x}`. Because the
  URL template literally encodes that order, `buildTileUrl` just substitutes the
  tokens — no special-casing needed.

### Worked example — add a new region (Nevada)

Append one object to `REGIONS` in `config.js`:

```js
const REGIONS = [
  { id: 'us-az', name: 'Arizona', providerId: 'usgs',
    bbox: { west: -114.8, south: 31.3, east: -109.0, north: 37.0 },
    defaultCenter: [-111.9, 34.5], defaultZoom: 7 },

  // ← add this:
  { id: 'us-nv', name: 'Nevada', providerId: 'usgs',
    bbox: { west: -120.0, south: 35.0, east: -114.0, north: 42.0 },
    defaultCenter: [-117.0, 39.3], defaultZoom: 6 },
];
```

That's the entire change. Nevada now appears in the Download panel's region
presets and as a startable region. (Users can also create regions at runtime by
drawing an area and choosing **Save as region…**; those persist in
`prospector.db` and are merged with the built-ins by `getRegions()`.)

### Worked example — add a new provider (non-USGS)

A region for, say, a different country just points at a new provider. Append to
`PROVIDERS` with its own `tileLayers`, `elevationService`, and `geocoder`:

```js
{
  id: 'ign-fr',
  name: 'IGN (France)',
  coverage: 'France',
  tileLayers: {
    topo: {
      label: 'IGN Topographic',
      description: 'French national topographic map.',
      urlTemplate: 'https://example.tld/topo/{z}/{x}/{y}.png',
      tileScheme: 'xyz',      // URL order is z, x, y
      format: 'png', minZoom: 0, maxZoom: 18,
    },
    // hillshade / imagery as available…
  },
  elevationService: {
    type: 'custom-json',
    urlTemplate: 'https://example.tld/elev?lat={lat}&lng={lng}',
    resultPath: 'elevation.value', // dotted path into the JSON
    units: 'm',
  },
  geocoder: {
    type: 'nominatim',
    urlTemplate: 'https://nominatim.openstreetmap.org/search?format=json&q={query}&limit=5',
    userAgent: 'ProspectorMap/1.0',
  },
}
```

No engine code changes. Notes:

- MBTiles files are named `${providerId}-${layerId}.mbtiles`, so providers never
  collide on disk.
- `elevation.js` already supports a dotted `resultPath` and a configurable URL.
  A genuinely new geocoder *response shape* is the only thing that needs a new
  `if (svc.type === ...)` branch in `geocoder.js` (Nominatim is built in).

---

## 3. The layer extension API (`window.ProspectorMap`)

The terrain rasters are the foundation. Everything else is a **layer added on
top** through one documented object, available in the renderer once the map has
loaded:

```js
window.ProspectorMap = {
  instance,                                  // the live MapLibre Map
  LAYERS,                                     // named layer-id constants (+ stubs)
  addVectorLayer(id, geojson, style, beforeId),
  removeLayer(id),
  setLayerVisibility(id, visible),
  setLayerOpacity(id, value),                 // 0..1, type-aware
  flyTo(lngLat, zoom),
  getCurrentBounds(),                         // {west,south,east,north}
  enterDrawAreaMode(), exitDrawAreaMode(),
}
```

### Z-order is a single source of truth

`PM.LAYERS` (in `renderer/js/constants.js`) defines the stack, bottom → top:

```
background → remote-* (online fallback) → local-* (cached terrain)
          → [VECTOR OVERLAYS GO HERE] → waypoints → draw-area
```

`PM.VECTOR_ANCHOR` (= `PM.LAYERS.WAYPOINTS`) is the insertion anchor.
`addVectorLayer` defaults `beforeId` to it, so **new overlays land above terrain
but below user waypoints** automatically. Pass an explicit `beforeId` to place a
layer elsewhere in the stack.

### Worked example — add a "Mining Claims" overlay

A future module (its own file, no edits to core) can do:

```js
// mining-claims.js  — loaded after the core renderer scripts
(async function () {
  // 1. Your data as GeoJSON (from a file import, an API, prospector.db, …)
  const claims = {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: { name: 'Lucky Strike #1', serial: 'AMC123456' },
      geometry: { type: 'Polygon', coordinates: [[
        [-112.10, 34.18], [-112.08, 34.18],
        [-112.08, 34.20], [-112.10, 34.20], [-112.10, 34.18],
      ]] },
    }],
  };

  // 2. Add it above terrain, below waypoints (default anchor).
  const M = window.ProspectorMap;
  M.addVectorLayer('mining-claims', claims, {
    type: 'fill',
    paint: { 'fill-color': '#c8a84b', 'fill-opacity': 0.18,
             'fill-outline-color': '#d4b866' },
  });
  // optional crisp outline on top of the fill:
  M.addVectorLayer('mining-claims-outline', claims, {
    type: 'line',
    paint: { 'line-color': '#d4b866', 'line-width': 1.5 },
  });

  // 3. Toggle / fade it like any layer:
  M.setLayerVisibility('mining-claims', true);
  M.setLayerOpacity('mining-claims', 0.25);
  // M.removeLayer('mining-claims');  // and its '-src' source, when done
})();
```

`style.type` may be `'fill' | 'line' | 'circle' | 'symbol'`; `paint`/`layout`
are passed straight through to MapLibre. `setLayerOpacity` picks the right paint
property for the layer type automatically.

The same recipe covers **Land Status**, **Hydrology/Drainages**, **Grid Search**,
**Geology**, and **Custom Imports** (parse GPX/GeoJSON/KML → GeoJSON →
`addVectorLayer`). Stable layer ids for these already exist as stubs in
`PM.LAYERS`. The Layers panel lists them as disabled "Future Layers"; wiring one
up is: add a module that calls `addVectorLayer`, then flip its panel row from a
stub to a real toggle in `renderer/js/layers.js`.

Persistence for user-created features is ready too: `prospector.db` has
`waypoints` and `features` tables (see `db.js`), so a module can round-trip its
GeoJSON without a schema migration.

---

## 4. Preload / IPC API (`window.ProspectorAPI`)

The complete renderer-facing surface (promise-based; see `preload.js`):

```
getProviders()                 getRegions()              saveRegion(region)
deleteRegion(id)               getCacheStats()
estimateDownload(job)          startDownload(job)
pauseDownload() resumeDownload() cancelDownload()
onDownloadProgress(cb)         offDownloadProgress(cb)
onDownloadDone(cb)             offDownloadDone(cb)
getElevation(lat, lng)         searchLocation(query)
getSetting(key, fallback)      setSetting(key, value)    getDownloadHistory()
```

A download **job** is `{ providerId, layerId, bbox, minZoom, maxZoom }`, where
`bbox = { west, south, east, north }`. Progress events carry
`{ state, total, done, written, skipped, failed, bytes, tilesPerSec,
bytesPerSec, etaSeconds }`.

---

## 5. Build & run

Requirements: Node 20+/22+, and (for the native rebuild) Python 3 + Visual
Studio 2022 "Desktop development with C++".

```bash
npm install          # also vendors MapLibre locally + generates the icon
npm run rebuild      # rebuild better-sqlite3 against Electron's ABI (if needed)
npm start            # run the app in development

npm test             # tile-coordinate unit checks
# end-to-end pipeline checks (run under Electron):
node_modules/.bin/electron test/download-smoke.js

npm run dist         # build dist/ProspectorMap-Setup-<version>.exe (NSIS)
```

Packaging notes:

- MapLibre is **bundled locally** (`scripts/copy-vendor.js` → `renderer/vendor/`),
  never a CDN, so the production CSP can stay strict.
- `better-sqlite3` is **unpacked from the asar** (`asarUnpack` in `package.json`)
  because native `.node` modules can't be loaded from inside an archive.
- The NSIS installer is **not** one-click: users may choose the install
  directory. Output and config live in the `build` field of `package.json`.

### Smoke/debug env hooks (no effect unless set)

`main.js` honors a few env vars for non-interactive verification:
`PM_SMOKE=1` (auto-quit after first paint), `PM_SMOKE_CAPTURE=<png>` (capture the
window), `PM_SMOKE_JS=<js>` (run a snippet first), `PM_SMOKE_NET=1` (log online
vs. ptiles request counts). They are inert in normal use.
