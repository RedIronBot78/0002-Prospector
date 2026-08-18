/*
 * terrain-processor.js — source DEMs → local raster-dem tiles.
 * =============================================================================
 * Turns downloaded elevation GeoTIFFs into terrarium-encoded raster-dem PNG
 * tiles in ONE merged MBTiles pyramid (config.TERRAIN_DEM). MapLibre consumes
 * that pyramid as a raster-dem source, which is what makes hillshade a GPU
 * shader effect and 3D terrain a toggle — both are *views* of this dataset,
 * not separate downloads. Future visualizations (slope, aspect, contours)
 * read the same source files at full float precision.
 *
 * Why terrarium PNG in MBTiles (decision record in DEVELOPER.md):
 *   - raster-dem is MapLibre's native elevation format — zero renderer glue;
 *   - terrarium quantizes to 1/256 m, far below source accuracy;
 *   - tiles reuse the existing MBTiles store + ptiles:// protocol untouched;
 *   - one merged pyramid means every acquired area joins one seamless source.
 *
 * Tiles are always REGENERATED (INSERT OR REPLACE) for the area being
 * processed: when a better dataset is acquired over an old footprint, best
 * data wins unconditionally. Processing is pure local CPU (the expensive
 * network phase has its own resume logic), so re-running an area is cheap.
 *
 * Encoding: v = (elevation_m + 32768) * 256, R=v>>16, G=(v>>8)&255, B=v&255.
 * Tiles with no valid source data at all are skipped → protocol answers 204 →
 * the map falls through to the online preview relief exactly like any other
 * uncached area.
 * ============================================================================
 */
'use strict';

const EventEmitter = require('events');

const config = require('./config');
const mbtiles = require('./mbtiles');
const tc = require('./tile-coords');
const { DemSource, sampleWindow, isValidElevation } = require('./terrain-dem');
const { encodePng } = require('./png');
const log = require('./logger');

const TILE = 256;
const WARP_GRID = 8; // control points per tile edge for projected sources
const WRITE_BATCH = 64;
const PROGRESS_INTERVAL_MS = 400;

// Ground resolution (m/px) of a 256px web-mercator tile at zoom z, latitude φ.
function groundResolution(lat, z) {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, z);
}

class TerrainProcessor extends EventEmitter {
  constructor() {
    super();
    this.state = 'idle'; // idle | running | cancelling
    this._cancel = false;
    this._lastEmit = 0;
  }

  cancel() {
    if (this.state === 'running') {
      this._cancel = true;
      this.state = 'cancelling';
    }
  }

  /**
   * Generate raster-dem tiles for an area from local source files.
   * @param {{west,south,east,north}} bbox
   * @param {string[]} filePaths  validated DEM GeoTIFFs covering the bbox
   * @param {number} maxZoom      resolution-derived cap from the dataset config
   */
  async processArea(bbox, filePaths, maxZoom) {
    if (this.state !== 'idle') throw new Error('processor is busy');
    this.state = 'running';
    this._cancel = false;
    const startTime = Date.now();

    const minZoom = config.TERRAIN_DEM.minZoom;
    const sources = [];
    try {
      for (const p of filePaths) sources.push(await DemSource.open(p));

      const tilesTotal = tc.tileCountForBbox(bbox, minZoom, maxZoom);
      let tilesDone = 0;
      let tilesSkipped = 0;
      let batch = [];
      const meta = {
        name: 'terrain-dem',
        format: config.TERRAIN_DEM.format,
        type: 'baselayer',
        version: '1.0',
        encoding: config.TERRAIN_DEM.encoding,
        minzoom: minZoom,
        maxzoom: maxZoom,
      };

      const flush = () => {
        if (batch.length === 0) return;
        mbtiles.writeTilesBatch(config.TERRAIN_DEM.file, batch, meta);
        batch = [];
      };

      for (let z = minZoom; z <= maxZoom && !this._cancel; z++) {
        const range = tc.tileRangeForBbox(bbox, z);
        for (let x = range.minX; x <= range.maxX && !this._cancel; x++) {
          for (let y = range.minY; y <= range.maxY && !this._cancel; y++) {
            const png = await this._renderTile(sources, z, x, y);
            if (png) batch.push({ z, x, y, data: png });
            else tilesSkipped++;
            tilesDone++;
            if (batch.length >= WRITE_BATCH) flush();
            this._progress(tilesDone, tilesTotal, startTime);
          }
        }
      }
      flush();

      const cancelled = this._cancel;
      this.state = 'idle';
      this._cancel = false;
      const result = {
        status: cancelled ? 'cancelled' : 'complete',
        tilesDone,
        tilesTotal,
        tilesSkipped,
        minZoom,
        maxZoom,
        elapsedSeconds: (Date.now() - startTime) / 1000,
      };
      log.info(`[terrain-proc] ${result.status}: ${tilesDone}/${tilesTotal} tiles (${tilesSkipped} empty) in ${result.elapsedSeconds.toFixed(1)}s`);
      return result;
    } finally {
      for (const s of sources) s.close();
      if (this.state !== 'idle') {
        this.state = 'idle';
        this._cancel = false;
      }
    }
  }

  /** Render one terrarium tile; null when no source has valid data here. */
  async _renderTile(sources, z, x, y) {
    const nw = tc.tileToLngLat(x, y, z);
    const se = tc.tileToLngLat(x + 1, y + 1, z);
    const bounds = { west: nw.lng, north: nw.lat, east: se.lng, south: se.lat };

    const overlapping = sources.filter(
      (s) =>
        s.lngLat.west < bounds.east &&
        s.lngLat.east > bounds.west &&
        s.lngLat.south < bounds.north &&
        s.lngLat.north > bounds.south
    );
    if (overlapping.length === 0) return null;

    const centerLat = (bounds.north + bounds.south) / 2;
    const targetRes = groundResolution(centerLat, z);

    // Per-pixel geographic coordinates (lng linear; lat via mercator rows).
    const lngs = new Float64Array(TILE);
    for (let i = 0; i < TILE; i++) {
      lngs[i] = bounds.west + ((i + 0.5) / TILE) * (bounds.east - bounds.west);
    }
    const lats = new Float64Array(TILE);
    const n = Math.pow(2, z);
    for (let j = 0; j < TILE; j++) {
      const yt = (y + (j + 0.5) / TILE) / n;
      lats[j] = (Math.atan(Math.sinh(Math.PI * (1 - 2 * yt))) * 180) / Math.PI;
    }

    // Prepare per-source decoded windows + (for projected CRS) a warp grid:
    // proj4 per pixel would dominate runtime, so we transform only a small
    // control grid and bilinearly interpolate native coordinates between.
    const prepared = [];
    for (const src of overlapping) {
      let warp = null;
      let nb;
      if (src.crs.kind === 'projected') {
        const g = WARP_GRID;
        const gx = new Float64Array((g + 1) * (g + 1));
        const gy = new Float64Array((g + 1) * (g + 1));
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (let gj = 0; gj <= g; gj++) {
          // Control rows must sit at MERCATOR-spaced latitudes (same spacing
          // as pixel rows), because the per-pixel lookup interpolates by tile
          // row fraction.
          const yt = (y + gj / g) / n;
          const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * yt))) * 180) / Math.PI;
          for (let gi = 0; gi <= g; gi++) {
            const lng = bounds.west + (gi / g) * (bounds.east - bounds.west);
            const [nx, ny] = src.toNative(lng, lat);
            gx[gj * (g + 1) + gi] = nx;
            gy[gj * (g + 1) + gi] = ny;
            if (nx < minX) minX = nx;
            if (nx > maxX) maxX = nx;
            if (ny < minY) minY = ny;
            if (ny > maxY) maxY = ny;
          }
        }
        warp = { g, gx, gy };
        const pad = targetRes * 2;
        nb = { west: minX - pad, east: maxX + pad, south: minY - pad, north: maxY + pad };
      } else {
        nb = { west: bounds.west, east: bounds.east, south: bounds.south, north: bounds.north };
      }
      const win = await src.window(nb, targetRes);
      if (win) prepared.push({ src, win, warp });
    }
    if (prepared.length === 0) return null;

    // Sample elevations.
    const elev = new Float32Array(TILE * TILE);
    let validCount = 0;
    let sum = 0;
    for (let j = 0; j < TILE; j++) {
      const fy = (j + 0.5) / TILE;
      for (let i = 0; i < TILE; i++) {
        const fx = (i + 0.5) / TILE;
        let v = NaN;
        for (const p of prepared) {
          let nx, ny;
          if (p.warp) {
            // Bilinear interpolation of the warp control grid.
            const g = p.warp.g;
            const u = fx * g;
            const w = fy * g;
            const ui = Math.min(g - 1, Math.floor(u));
            const wi = Math.min(g - 1, Math.floor(w));
            const ut = u - ui;
            const wt = w - wi;
            const idx = wi * (g + 1) + ui;
            nx =
              p.warp.gx[idx] * (1 - ut) * (1 - wt) +
              p.warp.gx[idx + 1] * ut * (1 - wt) +
              p.warp.gx[idx + g + 1] * (1 - ut) * wt +
              p.warp.gx[idx + g + 2] * ut * wt;
            ny =
              p.warp.gy[idx] * (1 - ut) * (1 - wt) +
              p.warp.gy[idx + 1] * ut * (1 - wt) +
              p.warp.gy[idx + g + 1] * (1 - ut) * wt +
              p.warp.gy[idx + g + 2] * ut * wt;
          } else {
            nx = lngs[i];
            ny = lats[j];
          }
          const s = sampleWindow(p.win, nx, ny);
          if (s != null && isValidElevation(s)) {
            v = s;
            break;
          }
        }
        elev[j * TILE + i] = v;
        if (!Number.isNaN(v)) {
          validCount++;
          sum += v;
        }
      }
    }
    if (validCount === 0) return null;

    // Fill remaining gaps (coverage edges): nearest-valid along the row, then
    // the tile mean — keeps hillshade from rendering cliffs at data borders.
    if (validCount < TILE * TILE) {
      const mean = sum / validCount;
      for (let j = 0; j < TILE; j++) {
        let last = NaN;
        const row = j * TILE;
        for (let i = 0; i < TILE; i++) {
          if (Number.isNaN(elev[row + i])) elev[row + i] = last;
          else last = elev[row + i];
        }
        last = NaN;
        for (let i = TILE - 1; i >= 0; i--) {
          if (Number.isNaN(elev[row + i])) elev[row + i] = Number.isNaN(last) ? mean : last;
          else last = elev[row + i];
        }
      }
    }

    // Terrarium encode.
    const rgb = new Uint8Array(TILE * TILE * 3);
    for (let k = 0; k < TILE * TILE; k++) {
      let v = Math.round((elev[k] + 32768) * 256);
      if (v < 0) v = 0;
      if (v > 0xffffff) v = 0xffffff;
      rgb[k * 3] = (v >> 16) & 255;
      rgb[k * 3 + 1] = (v >> 8) & 255;
      rgb[k * 3 + 2] = v & 255;
    }
    return encodePng(rgb, TILE, TILE, { channels: 3, level: 4 });
  }

  _progress(tilesDone, tilesTotal, startTime) {
    const now = Date.now();
    if (now - this._lastEmit < PROGRESS_INTERVAL_MS && tilesDone !== tilesTotal) return;
    this._lastEmit = now;
    const elapsed = (now - startTime) / 1000;
    const rate = tilesDone / Math.max(0.001, elapsed);
    this.emit('progress', {
      phase: 'process',
      state: this.state,
      tilesDone,
      tilesTotal,
      tilesPerSec: rate,
      etaSeconds: rate > 0 ? (tilesTotal - tilesDone) / rate : null,
    });
  }
}

module.exports = { TerrainProcessor, groundResolution };
