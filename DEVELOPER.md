# ProspectorMap — Developer Notes

## The terrain-data philosophy (read this first)

ProspectorMap's core principle:

> **Download the best available representation of the ground, not merely a
> picture of the ground.**

Terrain is acquired as **source elevation data** — lidar-derived bare-earth
DEMs where they exist — in a few large, resumable file transfers. Every terrain
*visualization* (hillshade today; 3D now; slope/aspect/contours later) is a
**view derived from that one local dataset**, not a separate download.

Rendered map images (topo sheets, satellite imagery) still exist in the app,
but as **reference layers**: context pictures, cached tile-by-tile because
that is the only form their sources are published in.

Do not regress terrain to pre-rendered tile downloads. That was the original
v1 design and it was replaced deliberately — see the decision records below.

---

## 1. Architecture at a glance

```
src/
├── main/                     Electron MAIN process (owns fs, SQLite, network)
│   ├── main.js               lifecycle, window, protocol + IPC registration
│   ├── config.js             ★ providers / terrain datasets / regions as DATA
│   │
│   │  — terrain pipeline (the primary acquisition path) —
│   ├── terrain-catalog.js    ★ discovery: what data exists for a bbox?
│   ├── terrain-downloader.js ★ resumable large-file transfer engine
│   ├── terrain-dem.js        ★ GeoTIFF reading, CRS handling, sampling
│   ├── terrain-processor.js  ★ DEM → terrarium raster-dem tiles (MBTiles)
│   ├── terrain-manager.js    ★ orchestration + terrain metadata writes
│   ├── terrain-elevation.js  offline point elevation from source DEMs
│   │
│   │  — shared infrastructure —
│   ├── mbtiles.js            one cached SQLite connection per .mbtiles
│   ├── tile-protocol.js      ptiles:// (terrain-dem + reference hosts)
│   ├── tile-coords.js        XYZ ⇄ TMS ⇄ Web-Mercator math (unit-tested)
│   ├── png.js                tiny PNG encoder (terrarium tiles, app icon)
│   ├── db.js                 prospector.db schema + accessors
│   ├── network.js            small https helpers (JSON/buffer, UA, timeout)
│   ├── logger.js             append-only prospectormap.log
│   │
│   │  — reference layers only —
│   ├── download-engine.js    XYZ tile cacher for topo/imagery pictures
│   ├── elevation.js          cursor elevation: local DEM first, EPQS fallback
│   └── geocoder.js           provider-aware place search
├── preload/preload.js        contextBridge → window.ProspectorAPI (only bridge)
└── renderer/                 plain HTML/CSS/JS + bundled MapLibre
    └── js/  constants.js (layer z-order), map.js (extension API),
         layers.js, search.js, draw.js, download.js, status.js, app.js
```

**Process boundaries (unchanged, enforced):** the renderer has no Node, fs,
SQLite, or arbitrary-network access. It calls `window.ProspectorAPI.*` only.
Terrain IPC accepts a bbox or a dataset tag — URLs and file paths never cross
the bridge inbound; the main process re-derives everything from provider
metadata.

**Storage** (under Electron's `userData`):

```
terrain/source/   downloaded DEM GeoTIFFs (kept — see ADR-3)
tiles/            terrain-dem.mbtiles (built terrain tiles)
                  usgs-topo.mbtiles, usgs-imagery.mbtiles (reference caches)
prospector.db     settings, regions, terrain_files, terrain_areas, history
prospectormap.log
```

---

## 2. The terrain pipeline

```
SELECT AREA (renderer draw/viewport/region → bbox)
   ↓ terrain:discover
DISCOVER  terrain-catalog.js
   TNM Access API per dataset (best-first) → normalize → dedupe editions →
   minimal covering file set → coverage % → plan {best, alternatives, message}
   ↓ terrain:acquire(datasetTag)
DOWNLOAD  terrain-downloader.js
   ≤3 parallel streaming transfers → .part files → Range-resume →
   inactivity timeout → retry/backoff → validate (size + TIFF decode probe)
   → promote to terrain/source/ → terrain_files rows
   ↓
PROCESS   terrain-processor.js
   for each XYZ tile z8..maxZoom(bbox): sample source DEMs (overview-aware
   windows, warp-grid reprojection, bilinear) → terrarium RGB PNG →
   INSERT OR REPLACE into terrain-dem.mbtiles → terrain_areas row
   ↓
RENDER    ptiles://terrain-dem/{z}/{x}/{y} → MapLibre raster-dem source
   → GPU hillshade layer + setTerrain() 3D — same tiles, both views
   ↓
REUSE     terrain-elevation.js reads the SOURCE GeoTIFFs directly for
   offline point elevations; future slope/aspect/contours do the same at
   full float precision.
```

### Discovery details (`terrain-catalog.js`)

- **Service:** The National Map Access API
  (`https://tnmaccess.nationalmap.gov/api/v1/products?bbox=…&datasets=…`) —
  USGS's official programmatic product search. Returns per-file `downloadURL`
  (on `prd-tnm.s3.amazonaws.com`, the official bulk host), `sizeInBytes`,
  `boundingBox`, `publicationDate`.
- **Datasets queried** (config `terrain.discovery.datasets`, best first):
  1. `Digital Elevation Model (DEM) 1 meter` — lidar bare-earth, ~300 MB per
     10×10 km UTM cell, Cloud-Optimized GeoTIFF with overview pyramid.
  2. `National Elevation Dataset (NED) 1/3 arc-second` (~10 m) — ~420 MB per
     1°×1° geographic cell. Multiple *editions* of the same cell exist; the
     catalog dedupes to the newest.
  3. `National Elevation Dataset (NED) 1 arc-second` (~30 m) — last resort.
- **Minimal file set:** products overlap their neighbors by a small buffer, so
  a bbox touching a cell edge would naively drag in a ~300 MB neighbor for a
  100 m sliver. A greedy cover over a 48×48 sampling grid keeps only files
  that cover otherwise-uncovered points.
- **Selection rule:** highest-resolution dataset with ≥98% grid coverage;
  otherwise the best-covering dataset. All candidates are returned as
  `alternatives` so the UI's Advanced section can override. Coverage is
  measured from live metadata per request — **never assumed**.

### Download details (`terrain-downloader.js`)

Files stream to `<name>.part`; resume sends `Range: bytes=<partSize>-`
(verified supported by the S3 host; a 200-despite-Range response restarts
cleanly). Timeouts are **inactivity-based** (30 s without bytes), not
whole-transfer. A completed `.part` must pass validation — exact size, TIFF
magic, and a `geotiff` open + tiny-window decode — before being renamed into
place; corrupt payloads are deleted and retried, and a corrupt *pre-existing*
file is refetched. Already-valid files are skipped with zero requests
(duplicate avoidance). Pause aborts sockets but keeps `.part`s; cancel does
the same and ends the job. No deliberate throttling: this is USGS's bulk
host, not an interactive tile API (the reference-layer engine, which *does*
hit an interactive API, keeps its politeness delays).

### Processing details (`terrain-processor.js`, `terrain-dem.js`)

- Output: 256px **terrarium-encoded** RGB PNGs
  (`v=(elev_m+32768)*256; R=v>>16, G=(v>>8)&255, B=v&255`), zooms
  `config.TERRAIN_DEM.minZoom (8)` → dataset `maxZoom` (17 for 1 m, where one
  output pixel ≈ one source cell; MapLibre overzooms past it smoothly).
- Sources are read through their **embedded overview pyramids**: a z8 tile
  reads a decimated level, never megapixels of full-res floats.
- **Reprojection:** 1 m DEMs are NAD83/UTM. Per tile, a 9×9 warp grid of
  proj4 transforms is bilinearly interpolated per-pixel (proj4-per-pixel
  would dominate runtime). Control rows are spaced in **mercator** latitude
  to match pixel rows — measured max error 0.002 m on a synthetic plane.
  NAD83≈WGS84 (~1 m horizontal) is accepted; see ADR-5.
- **Nodata / coverage edges:** valid-corner fallback while sampling, then
  row-scan nearest-valid fill, then tile mean; tiles with no valid data at
  all are skipped → protocol 204 → the map falls through to the online
  preview exactly like any uncached area.
- Tiles are always **regenerated** (`INSERT OR REPLACE`) for the area being
  processed, so acquiring better data over an old footprint wins
  unconditionally. Processing is local CPU (~seconds per prospect); the
  resume-worthy phase (network) has its own resume logic.

### Metadata (`db.js`)

- `terrain_files` — one row per source file (keyed by TNM `sourceId`):
  dataset, resolution, lidar flag, size, URL, WGS84 bbox, publication date,
  local path, status, download time. This is the duplicate-avoidance ledger
  *and* the spatial index for offline elevation lookups.
- `terrain_areas` — one row per acquired area: bbox, dataset, label,
  resolution, zoom range, contributing file ids, status
  (`complete`/`partial`).

---

## 3. Architecture decision records

**ADR-1: Source DEMs replaced pre-rendered terrain tiles.**
v1 cached USGS shaded-relief *images* tile-by-tile: thousands of ~20 KB HTTP
requests, no elevation values, one baked-in light direction, nothing
derivable. v2 downloads the measured ground itself: fewer/larger transfers
(measured: one 302 MB lidar file at 10.7 MB/s in 28 s ≈ the entire terrain
content of a prospect), full float32 elevations on disk, and every
visualization derived locally. Do not reintroduce a "hillshade" download
layer; hillshade is a *view*.

**ADR-2: Terrarium raster-dem PNGs in MBTiles as the display format.**
Considered: serving GeoTIFF directly (MapLibre can't), PMTiles (new reader
code for zero gain — tiles are generated locally, not remotely fetched), and
float grids (no GPU path). Terrarium PNG in the existing MBTiles store won:
MapLibre consumes it natively as `raster-dem` (GPU hillshade with adjustable
light + `setTerrain` 3D from the same source), quantization is 1/256 m (far
below source accuracy), and the store/protocol needed zero changes. One
merged pyramid (`terrain-dem.mbtiles`) keeps every acquired area in a single
seamless MapLibre source.

**ADR-3: Source GeoTIFFs are kept after processing.**
They are the canonical measured ground: (a) offline point-elevation reads
them directly at full precision (already shipped); (b) future slope/aspect/
contour/analysis tools need floats, not 8-bit RGB; (c) reprocessing (deeper
zooms, different encodings) without re-downloading hundreds of MB. Disk cost
≈ 1.3× the display tiles — accepted deliberately. A "delete source, keep
tiles" space-saver would be a user-facing option, not a default.

**ADR-4: Raw lidar point clouds (LPC/LAZ) are not the default.**
The lidar-derived 1 m DEM already ships USGS's own best bare-earth surface at
~1/50 the size of source LAZ, with none of the point-cloud processing burden
(LAZ decoding, ground classification, gridding). Point-cloud support can be
added later as an *advanced* dataset without changing this pipeline's shape.

**ADR-5: proj4 with generated UTM definitions; NAD83 treated as WGS84.**
The products span several NAD83 realizations (EPSG 269xx, 6330+). CRS
detection prefers the GeoTIFF citation string ("NAD83 / UTM zone 12N"), then
EPSG ranges. The NAD83↔WGS84 datum gap (~1 m horizontal) is at the noise
floor of consumer GPS and the data itself; a full datum-shift pipeline would
add complexity for no field-visible benefit.

**ADR-6: NED 1/9 arc-second (3 m) is excluded.**
Published only as ERDAS IMG inside ZIP — undecodable without GDAL, and its
footprint is being superseded by the 1-meter program. Revisit only if a
GeoTIFF distribution appears.

**ADR-7: terrain-dem misses return 404, and the DEM source is bounded.**
Reference raster layers answer a cache miss with **204** so MapLibre draws a
transparent tile and lower layers show through — correct for pictures. For
`raster-dem` that behaviour is actively harmful: MapLibre converts an empty
body into a **1×1 DEM** (`dim=1`), and every border backfill against a real
256px neighbour then throws `dem dimension mismatch`, silently disabling the
backfill that keeps hillshade continuous across tile edges. (Diagnosed live:
a viewport over a small acquired area produced 16 × `dim1` tiles vs 8 real
ones and 8 thrown errors.) Terrain misses therefore return **404**, so the
tile is simply marked errored and skipped.

Complementing that, the raster-dem source is created **only when local terrain
exists** and carries `bounds` = the union of acquired areas plus
`minzoom = TERRAIN_DEM.minZoom`, so MapLibre never requests tiles outside the
ground we hold. `PM.map.refreshTerrainSource()` rebuilds the source (preserving
3D state) after each acquisition. If you ever add a second DEM-like source,
keep this 404 rule — it is not interchangeable with the 204 used elsewhere.

---

## 4. Renderer integration

- `map.js` adds one `raster-dem` source
  (`ptiles://terrain-dem/{z}/{x}/{y}`, `encoding:'terrarium'`) driving both
  the `hillshade` layer and `map.setTerrain()` (key **T**). It exists only
  when terrain has been acquired, and is bounded to that ground — see ADR-7.
- Layer z-order lives in `constants.js` (`PM.LAYERS`), bottom→top:
  `bg → imagery pair → topo pair → preview-relief (online-only) →
  terrain-hillshade → [vector extension point] → waypoints → draw-area`.
- The **online preview relief** is a live USGS shaded-relief raster shown
  where no local terrain exists. It is browsing chrome — never bulk-cached.
- Offline behavior: reference-layer `ptiles://` misses return 204 →
  transparent → online layers show through if connected, dark ground
  otherwise. Terrain misses return 404 (ADR-7). Never a broken tile.
- Cursor elevation (`status.js` → `elevation:get`): local source DEMs first
  (offline, best quality), USGS EPQS online fallback, `--` on nothing.

### Extension API (unchanged surface, one addition)

`window.ProspectorMap` still exposes `instance`, `LAYERS`,
`addVectorLayer(id, geojson, style, beforeId)` (inserts above terrain, below
waypoints by default), `removeLayer`, `setLayerVisibility`,
`setLayerOpacity`, `flyTo`, `getCurrentBounds`,
`enterDrawAreaMode`/`exitDrawAreaMode`, plus **`setTerrain3D(on)`**.

Worked example (a future mining-claims module, no core edits):

```js
window.ProspectorMap.addVectorLayer('mining-claims', claimsGeojson, {
  type: 'fill',
  paint: { 'fill-color': '#c8a84b', 'fill-opacity': 0.18,
           'fill-outline-color': '#d4b866' },
});
```

`prospector.db` already has `waypoints` and `features` tables for such
modules to persist into.

### Adding a region / provider

Regions: append to `REGIONS` in `config.js` (or draw + "Save as region…" at
runtime → `prospector.db`). Providers: append to `PROVIDERS` with
`referenceLayers`, `terrain` (discovery datasets + preview), elevation and
geocoder config. A non-TNM terrain *discovery protocol* needs one new branch
in `terrain-catalog.js`; the downloader, processor, storage, and renderer
are already source-agnostic.

---

## 5. IPC surface (`window.ProspectorAPI`)

```
Terrain:   discoverTerrain(bbox) · acquireTerrain(datasetTag)
           pauseTerrain/resumeTerrain/cancelTerrain · getTerrainStatus()
           onTerrainProgress/Done/Error (+off*)
Reference: getCacheStats · estimateDownload(job) · startDownload(job)
           pauseDownload/resumeDownload/cancelDownload
           onDownloadProgress/Done (+off*)
Shared:    getProviders · getRegions · saveRegion · deleteRegion
           getElevation(lat,lng) · searchLocation(query)
           getSetting/setSetting
```

Terrain progress payloads: `{phase:'download', bytesDone, bytesTotal,
bytesPerSec, etaSeconds, files[]}` or `{phase:'process', tilesDone,
tilesTotal, tilesPerSec, etaSeconds}`.

---

## 6. Build, run, test

Requirements: Node 20+, Python 3 + VS2022 C++ tools (better-sqlite3 rebuild).

```bash
npm install         # + vendors MapLibre locally, generates the icon
npm run rebuild     # better-sqlite3 against Electron's ABI (if needed)
npm start           # run in development
npm test            # ALL offline suites (tile-coords, catalog, downloader,
                    # processor — the last via Electron-as-Node for sqlite)
npm run test:live   # LIVE end-to-end: real discovery + one ~300 MB lidar DEM
                    # download + processing + protocol + offline elevation
node_modules/.bin/electron test/download-smoke.js   # live reference-layer path
npm run dist        # dist/ProspectorMap-Setup-<version>.exe (NSIS)
```

Dependencies (all pure-JS except better-sqlite3): `better-sqlite3` (tile +
metadata store), `geotiff` (DEM decode, overview-aware windows; also
synthesizes test fixtures), `proj4` (UTM→WGS84). MapLibre is bundled locally
from node_modules — never CDN.

Packaging: `better-sqlite3` is `asarUnpack`ed (native modules can't load from
asar). geotiff/proj4 are pure JS and pack normally.

### Smoke/debug env hooks (inert unless set)

`PM_SMOKE=1` auto-quits after first paint; `PM_SMOKE_MS` delay;
`PM_SMOKE_CAPTURE=<png>` captures the window; `PM_SMOKE_JS=<js>` runs a
snippet first (`PM_SMOKE_JS_DELAY` before capture). Used by non-interactive
verification.

---

## 7. Known limitations

- **Coverage gaps are real:** 1 m lidar does not cover all of the US; the app
  reports what exists and falls back honestly (10 m / 30 m).
- **1/9 arc-second (3 m) excluded** — IMG-only distribution (ADR-6).
- **Alaska:** 5 m IFSAR / 2 arc-second datasets are not yet in the priority
  list; adding them is config data once GeoTIFF availability is confirmed.
- **Processing rate** (~11 z-tiles/s measured for 1 m sources) is fine for
  prospect-sized areas (~16 s) but a whole-state 1 m job would be hours of
  CPU (and ~50 GB of source data) — the UI's size reporting steers away from
  that; a worker-thread pool is the obvious future speedup.
- **One acquisition at a time** (matching the single pause/resume/cancel UX).
- **Elevation precision:** terrarium display tiles quantize to 1/256 m;
  analysis should read source GeoTIFFs (as `terrain-elevation.js` does).
