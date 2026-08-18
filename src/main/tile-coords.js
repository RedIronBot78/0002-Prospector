/*
 * tile-coords.js — the ONE place tile coordinate math lives.
 * =============================================================================
 * Used by BOTH the download engine (writing tiles) and the protocol handler
 * (reading tiles). Off-by-one and un-flipped-Y are the classic bugs here, so
 * the conversions are centralized and unit-tested (see test/tile-coords.test.js).
 *
 * Coordinate schemes:
 *   XYZ  (slippy / MapLibre / ArcGIS web-mercator tiles): origin TOP-LEFT.
 *        MapLibre asks us for {z}/{x}/{y}. ArcGIS serves /tile/{z}/{row=y}/{col=x}
 *        — same tile, the URL just lists row before column.
 *   TMS  (how MBTiles stores rows): origin BOTTOM-LEFT.
 *        Conversion:  tmsY = (2^z - 1) - y     (its own inverse)
 *
 * All longitudes are clamped to [-180,180) tile space; Web Mercator only spans
 * latitudes within ~±85.0511° (the projection limit).
 * ============================================================================
 */
'use strict';

const MAX_MERCATOR_LAT = 85.05112877980659;

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

// Flip Y between XYZ (top-left origin) and TMS (bottom-left origin).
// Self-inverse: flipping twice returns the original.
function flipY(y, z) {
  return Math.pow(2, z) - 1 - y;
}

// lng/lat (degrees) -> fractional tile coordinates at zoom z.
function lngLatToTileFloat(lng, lat, z) {
  const n = Math.pow(2, z);
  const clampedLat = clamp(lat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT);
  const latRad = (clampedLat * Math.PI) / 180;
  const x = ((lng + 180) / 360) * n;
  const y =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { x, y };
}

// lng/lat (degrees) -> integer XYZ tile indices at zoom z.
function lngLatToTile(lng, lat, z) {
  const n = Math.pow(2, z);
  const f = lngLatToTileFloat(lng, lat, z);
  return {
    x: clamp(Math.floor(f.x), 0, n - 1),
    y: clamp(Math.floor(f.y), 0, n - 1),
  };
}

// XYZ tile index -> lng/lat (degrees) of the tile's NW (top-left) corner.
function tileToLngLat(x, y, z) {
  const n = Math.pow(2, z);
  const lng = (x / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
  const lat = (latRad * 180) / Math.PI;
  return { lng, lat };
}

// Inclusive XYZ tile range covering a lng/lat bbox at zoom z.
// north maps to the SMALLER y (top), south to the larger y (bottom).
function tileRangeForBbox(bbox, z) {
  const n = Math.pow(2, z);
  const nw = lngLatToTile(bbox.west, bbox.north, z);
  const se = lngLatToTile(bbox.east, bbox.south, z);
  return {
    minX: clamp(Math.min(nw.x, se.x), 0, n - 1),
    maxX: clamp(Math.max(nw.x, se.x), 0, n - 1),
    minY: clamp(Math.min(nw.y, se.y), 0, n - 1),
    maxY: clamp(Math.max(nw.y, se.y), 0, n - 1),
  };
}

// Number of tiles a bbox needs at a single zoom level.
function tileCountForBboxAtZoom(bbox, z) {
  const r = tileRangeForBbox(bbox, z);
  return (r.maxX - r.minX + 1) * (r.maxY - r.minY + 1);
}

// Total tiles across an inclusive zoom range [minZoom, maxZoom].
function tileCountForBbox(bbox, minZoom, maxZoom) {
  let total = 0;
  for (let z = minZoom; z <= maxZoom; z++) total += tileCountForBboxAtZoom(bbox, z);
  return total;
}

// Generator yielding every { z, x, y } (XYZ) tile for a bbox + zoom range.
function* iterateTiles(bbox, minZoom, maxZoom) {
  for (let z = minZoom; z <= maxZoom; z++) {
    const r = tileRangeForBbox(bbox, z);
    for (let x = r.minX; x <= r.maxX; x++) {
      for (let y = r.minY; y <= r.maxY; y++) {
        yield { z, x, y };
      }
    }
  }
}

// Substitute a tile URL template. Handles {z}/{x}/{y} in any literal order, so
// ArcGIS templates written as .../tile/{z}/{y}/{x} resolve correctly.
function buildTileUrl(urlTemplate, z, x, y) {
  return urlTemplate
    .replace(/\{z\}/g, z)
    .replace(/\{x\}/g, x)
    .replace(/\{y\}/g, y);
}

module.exports = {
  MAX_MERCATOR_LAT,
  clamp,
  flipY,
  lngLatToTileFloat,
  lngLatToTile,
  tileToLngLat,
  tileRangeForBbox,
  tileCountForBboxAtZoom,
  tileCountForBbox,
  iterateTiles,
  buildTileUrl,
};
