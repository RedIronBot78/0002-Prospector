/*
 * terrain-dem.js — reading elevation out of downloaded source DEMs.
 * =============================================================================
 * DemSource wraps one USGS DEM GeoTIFF (Cloud-Optimized: full-res image plus
 * embedded overview pyramid) and answers the only two questions the rest of
 * the app asks:
 *
 *   window(nativeBbox, targetResM) → a decoded elevation grid at an
 *     appropriate pyramid level (never decodes megapixels to feed a 256 px
 *     tile), with enough geometry to bilinearly sample it;
 *   sampleLngLat(lng, lat) → one bare-earth elevation in metres (full-res).
 *
 * CRS reality of the products we use (see DEVELOPER.md):
 *   - 1 m DEMs are projected, NAD83 / UTM (verified EPSG 26912 for AZ);
 *   - 1/3" and 1" NED are geographic NAD83.
 * UTM→WGS84 goes through proj4 with generated `+proj=utm` definitions; the
 * NAD83≈WGS84 approximation costs ~1 m horizontally, which is at the noise
 * floor of both the data and consumer GPS. Zone detection prefers the
 * citation string ("NAD83 / UTM zone 12N") over raw EPSG ranges because USGS
 * projects span several NAD83 realizations with different code blocks.
 * ============================================================================
 */
'use strict';

const proj4 = require('proj4');
const { fromFile } = require('geotiff');

// Any value at or below this (or non-finite) is treated as nodata. USGS DEMs
// use -999999; some products use large negative sentinels.
const NODATA_FLOOR = -9999;

function utmDef(zone, south, datum) {
  return `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=${datum} +units=m +no_defs`;
}

// Determine the source CRS. Returns { kind: 'geographic' } or
// { kind: 'projected', def } where def is a proj4 definition string.
function detectCrs(geoKeys) {
  const projected = geoKeys.ProjectedCSTypeGeoKey;
  if (!projected || geoKeys.GTModelTypeGeoKey === 2) {
    return { kind: 'geographic' };
  }
  // Prefer the citation text — robust across NAD83 realizations.
  const citation = `${geoKeys.GTCitationGeoKey || ''} ${geoKeys.PCSCitationGeoKey || ''}`;
  const m = /UTM\s+zone\s+(\d+)\s*([NS])/i.exec(citation);
  if (m) {
    const datum = /WGS\s*84/i.test(citation) ? 'WGS84' : 'NAD83';
    return { kind: 'projected', def: utmDef(parseInt(m[1], 10), m[2].toUpperCase() === 'S', datum) };
  }
  const code = projected;
  if (code >= 26901 && code <= 26923) return { kind: 'projected', def: utmDef(code - 26900, false, 'NAD83') };
  if (code >= 6330 && code <= 6348) return { kind: 'projected', def: utmDef(code - 6329, false, 'NAD83') };
  if (code >= 32601 && code <= 32660) return { kind: 'projected', def: utmDef(code - 32600, false, 'WGS84') };
  if (code >= 32701 && code <= 32760) return { kind: 'projected', def: utmDef(code - 32700, true, 'WGS84') };
  throw new Error(`unsupported DEM projection (EPSG:${code}); citation: "${citation.trim()}"`);
}

class DemSource {
  /** Open a DEM GeoTIFF from disk and read its geometry + pyramid layout. */
  static async open(filePath) {
    const tiff = await fromFile(filePath);
    const count = await tiff.getImageCount();
    const full = await tiff.getImage(0);
    const src = new DemSource();
    src.path = filePath;
    src._tiff = tiff;
    src.width = full.getWidth();
    src.height = full.getHeight();
    const [west, south, east, north] = full.getBoundingBox();
    src.native = { west, south, east, north };
    src.nodata = full.getGDALNoData();
    src.crs = detectCrs(full.getGeoKeys());
    src.resNative = (east - west) / src.width; // metres (UTM) or degrees (geo)

    src._levels = [{ image: full, w: src.width, h: src.height }];
    for (let i = 1; i < count; i++) {
      const img = await tiff.getImage(i);
      src._levels.push({ image: img, w: img.getWidth(), h: img.getHeight() });
    }

    if (src.crs.kind === 'projected') {
      src._fwd = proj4('WGS84', src.crs.def); // lng/lat -> native
    }

    // lng/lat footprint (conservative: min/max of transformed corners).
    if (src.crs.kind === 'geographic') {
      src.lngLat = { ...src.native };
    } else {
      const inv = proj4(src.crs.def, 'WGS84');
      const corners = [
        inv.forward([west, south]),
        inv.forward([east, south]),
        inv.forward([west, north]),
        inv.forward([east, north]),
      ];
      src.lngLat = {
        west: Math.min(...corners.map((c) => c[0])),
        east: Math.max(...corners.map((c) => c[0])),
        south: Math.min(...corners.map((c) => c[1])),
        north: Math.max(...corners.map((c) => c[1])),
      };
    }
    return src;
  }

  /** lng/lat → native CRS coordinates. */
  toNative(lng, lat) {
    if (this.crs.kind === 'geographic') return [lng, lat];
    return this._fwd.forward([lng, lat]);
  }

  containsLngLat(lng, lat) {
    const b = this.lngLat;
    return lng >= b.west && lng <= b.east && lat >= b.south && lat <= b.north;
  }

  // Approximate metres-per-native-unit (for matching overview levels against a
  // metres target on geographic sources).
  _nativeUnitMetres() {
    if (this.crs.kind === 'projected') return 1;
    const midLat = (this.native.south + this.native.north) / 2;
    return 111320 * Math.cos((midLat * Math.PI) / 180);
  }

  /**
   * Decode the sub-grid covering nativeBbox at a pyramid level whose ground
   * resolution is ≤ targetResM (i.e., detailed *enough*, decoded *small*).
   * Returns { data, w, h, west, north, dx, dy } or null when out of bounds.
   */
  async window(nativeBbox, targetResM) {
    const b = this.native;
    const west = Math.max(nativeBbox.west, b.west);
    const east = Math.min(nativeBbox.east, b.east);
    const south = Math.max(nativeBbox.south, b.south);
    const north = Math.min(nativeBbox.north, b.north);
    if (!(east > west && north > south)) return null;

    // Coarsest level still at/finer than the target resolution.
    const unitM = this._nativeUnitMetres();
    let level = this._levels[0];
    for (const lv of this._levels) {
      const resM = ((b.east - b.west) / lv.w) * unitM;
      if (resM <= targetResM) level = lv; // levels are ordered fine→coarse
      else break;
    }

    const dx = (b.east - b.west) / level.w;
    const dy = (b.north - b.south) / level.h;
    // ±1 px padding so bilinear sampling at the window edge has neighbors.
    const x0 = Math.max(0, Math.floor((west - b.west) / dx) - 1);
    const x1 = Math.min(level.w, Math.ceil((east - b.west) / dx) + 1);
    const y0 = Math.max(0, Math.floor((b.north - north) / dy) - 1);
    const y1 = Math.min(level.h, Math.ceil((b.north - south) / dy) + 1);
    if (!(x1 > x0 && y1 > y0)) return null;

    const rasters = await level.image.readRasters({ window: [x0, y0, x1, y1] });
    return {
      data: rasters[0],
      w: x1 - x0,
      h: y1 - y0,
      west: b.west + x0 * dx,
      north: b.north - y0 * dy,
      dx,
      dy,
    };
  }

  /** One elevation (metres) at lng/lat from the full-resolution grid. */
  async sampleLngLat(lng, lat) {
    if (!this.containsLngLat(lng, lat)) return null;
    const [nx, ny] = this.toNative(lng, lat);
    const pad = this.resNative * 2;
    const win = await this.window(
      { west: nx - pad, east: nx + pad, south: ny - pad, north: ny + pad },
      0 // force full resolution
    );
    if (!win) return null;
    return sampleWindow(win, nx, ny);
  }

  close() {
    if (this._tiff && typeof this._tiff.close === 'function') this._tiff.close();
  }
}

function isValidElevation(v) {
  return Number.isFinite(v) && v > NODATA_FLOOR;
}

/**
 * Bilinear sample of a decoded window at native coordinates. Falls back to
 * the nearest valid corner when nodata intrudes; null when nothing is valid.
 */
function sampleWindow(win, nativeX, nativeY) {
  const fx = (nativeX - win.west) / win.dx - 0.5;
  const fy = (win.north - nativeY) / win.dy - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;

  const at = (x, y) => {
    const cx = Math.min(win.w - 1, Math.max(0, x));
    const cy = Math.min(win.h - 1, Math.max(0, y));
    return win.data[cy * win.w + cx];
  };

  const v00 = at(x0, y0);
  const v10 = at(x0 + 1, y0);
  const v01 = at(x0, y0 + 1);
  const v11 = at(x0 + 1, y0 + 1);
  const valid00 = isValidElevation(v00);
  const valid10 = isValidElevation(v10);
  const valid01 = isValidElevation(v01);
  const valid11 = isValidElevation(v11);

  if (valid00 && valid10 && valid01 && valid11) {
    const top = v00 * (1 - tx) + v10 * tx;
    const bot = v01 * (1 - tx) + v11 * tx;
    return top * (1 - ty) + bot * ty;
  }
  // Nearest valid corner (coverage edges).
  const corners = [
    { v: v00, d: tx * tx + ty * ty, ok: valid00 },
    { v: v10, d: (1 - tx) * (1 - tx) + ty * ty, ok: valid10 },
    { v: v01, d: tx * tx + (1 - ty) * (1 - ty), ok: valid01 },
    { v: v11, d: (1 - tx) * (1 - tx) + (1 - ty) * (1 - ty), ok: valid11 },
  ].filter((c) => c.ok);
  if (corners.length === 0) return null;
  corners.sort((a, b) => a.d - b.d);
  return corners[0].v;
}

module.exports = { DemSource, sampleWindow, isValidElevation, detectCrs };
