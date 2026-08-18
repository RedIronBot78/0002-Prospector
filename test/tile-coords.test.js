/*
 * Unit checks for tile-coords.js — run with `npm test`.
 * Plain Node assertions, no test framework dependency.
 */
'use strict';

const assert = require('assert');
const tc = require('../src/main/tile-coords');

let passed = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log(`  ok  ${name}`);
}
function eq(name, a, b) {
  assert.strictEqual(a, b, `${name}: expected ${b}, got ${a}`);
  passed++;
  console.log(`  ok  ${name}`);
}

console.log('tile-coords:');

// --- flipY is its own inverse, and maps known values ----------------------
eq('flipY z0 y0', tc.flipY(0, 0), 0);
eq('flipY z1 y0', tc.flipY(0, 1), 1);
eq('flipY z1 y1', tc.flipY(1, 1), 0);
eq('flipY double-flip restores', tc.flipY(tc.flipY(5, 4), 4), 5);
eq('flipY z10 y200', tc.flipY(200, 10), 1023 - 200);

// --- origin / world corners at z0 -----------------------------------------
{
  const t = tc.lngLatToTile(-180, tc.MAX_MERCATOR_LAT, 0);
  eq('z0 NW corner x', t.x, 0);
  eq('z0 NW corner y', t.y, 0);
}

// --- Greenwich equator at z1 sits at the world center boundary ------------
{
  // (0,0) lng/lat is the meeting point of all four z1 tiles; floor -> {1,1}.
  const t = tc.lngLatToTile(0.0001, -0.0001, 1);
  eq('z1 just past center x', t.x, 1);
  eq('z1 just past center y', t.y, 1);
}

// --- round trip: tile NW corner -> back to same tile ----------------------
{
  const z = 12;
  const x = 1234;
  const y = 2345;
  const nw = tc.tileToLngLat(x, y, z);
  // nudge slightly inside the tile so floor lands on the same indices
  const back = tc.lngLatToTile(nw.lng + 1e-9, nw.lat - 1e-9, z);
  eq('roundtrip x', back.x, x);
  eq('roundtrip y', back.y, y);
}

// --- Arizona bbox produces a sane, increasing tile range ------------------
{
  const bbox = { west: -114.8, south: 31.3, east: -109.0, north: 37.0 };
  const r = tc.tileRangeForBbox(bbox, 7);
  ok('AZ z7 minX<=maxX', r.minX <= r.maxX);
  ok('AZ z7 minY<=maxY', r.minY <= r.maxY);
  // north -> smaller Y than south
  const nwTile = tc.lngLatToTile(bbox.west, bbox.north, 7);
  const seTile = tc.lngLatToTile(bbox.east, bbox.south, 7);
  ok('north has smaller Y than south', nwTile.y <= seTile.y);
  eq('range minY equals north tile y', r.minY, nwTile.y);
}

// --- tile counts grow ~4x per zoom for a fixed bbox -----------------------
{
  const bbox = { west: -114.8, south: 31.3, east: -109.0, north: 37.0 };
  const c7 = tc.tileCountForBboxAtZoom(bbox, 7);
  const c8 = tc.tileCountForBboxAtZoom(bbox, 8);
  ok('z8 count grows vs z7', c8 > c7);
  const total = tc.tileCountForBbox(bbox, 7, 8);
  eq('range total equals sum', total, c7 + c8);
}

// --- iterateTiles yields exactly tileCount tiles, all in range ------------
{
  const bbox = { west: -112.2, south: 33.3, east: -111.9, north: 33.6 };
  const minZ = 10;
  const maxZ = 11;
  let n = 0;
  for (const t of tc.iterateTiles(bbox, minZ, maxZ)) {
    assert.ok(t.z >= minZ && t.z <= maxZ);
    assert.ok(t.x >= 0 && t.y >= 0);
    n++;
  }
  eq('iterate count matches', n, tc.tileCountForBbox(bbox, minZ, maxZ));
}

// --- ArcGIS URL ordering: template lists z,y,x literally -------------------
{
  const url = tc.buildTileUrl('https://x/tile/{z}/{y}/{x}', 7, 22, 49);
  eq('arcgis url z,y,x order', url, 'https://x/tile/7/49/22');
}

console.log(`\nAll ${passed} tile-coords checks passed.`);
