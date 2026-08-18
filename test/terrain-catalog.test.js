/*
 * Unit checks for terrain-catalog.js selection logic — run with plain node.
 * Uses fixture product lists (no network).
 */
'use strict';

const assert = require('assert');
const { _internal } = require('../src/main/terrain-catalog');
const { dedupeNewest, selectCoveringFiles, normalizeProduct, isUsable } = _internal;

let passed = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log(`  ok  ${name}`);
}

console.log('terrain-catalog:');

// Shorthand for fixture products.
function prod(id, bbox, pub, extra = {}) {
  return {
    sourceId: id,
    title: id,
    url: `https://example.com/${id}.tif`,
    sizeBytes: 100 * 1048576,
    pubDate: pub,
    bbox,
    ...extra,
  };
}

// --- normalizeProduct / isUsable ------------------------------------------
{
  const item = {
    sourceId: 'abc',
    title: 'USGS 1 Meter x37y379',
    downloadURL: 'https://prd-tnm.s3.amazonaws.com/x.tif',
    sizeInBytes: 5,
    publicationDate: '2024-04-02',
    boundingBox: { minX: -112.4, maxX: -112.3, minY: 34.1, maxY: 34.2 },
  };
  const n = normalizeProduct(item);
  ok('normalize maps fields', n.sourceId === 'abc' && n.bbox.west === -112.4 && n.bbox.north === 34.2);
  ok('normalized product is usable', isUsable(n));
  ok('zip product rejected', !isUsable({ ...n, url: 'https://x/y.zip' }));
  ok('missing bbox rejected', !isUsable({ ...n, bbox: { west: NaN, south: 1, east: 2, north: 3 } }));
}

// --- dedupeNewest: multiple editions of the same cell ----------------------
{
  const cell = { west: -113.0006, south: 33.9994, east: -111.9994, north: 35.0006 };
  const eds = [
    prod('ed-2021', cell, '2021-10-04'),
    prod('ed-2024', cell, '2024-04-02'),
    prod('ed-2026', cell, '2026-06-01'),
  ];
  const out = dedupeNewest(eds);
  ok('editions collapse to one', out.length === 1);
  ok('newest edition wins', out[0].sourceId === 'ed-2026');
}

// --- dedupeNewest keeps distinct cells ------------------------------------
{
  const a = prod('cell-a', { west: -112.41, south: 34.15, east: -112.30, north: 34.24 }, '2024-01-01');
  const b = prod('cell-b', { west: -112.30, south: 34.15, east: -112.19, north: 34.24 }, '2024-01-01');
  ok('adjacent cells both kept', dedupeNewest([a, b]).length === 2);
}

// --- selectCoveringFiles: sliver neighbors are dropped ---------------------
{
  const bbox = { west: -112.40, south: 34.16, east: -112.32, north: 34.23 };
  // One cell fully covers the bbox; a neighbor overlaps only a ~100 m sliver
  // (USGS cells overlap each other by a small buffer).
  const covering = prod('covering', { west: -112.412, south: 34.153, east: -112.302, north: 34.244 }, '2024-01-01');
  const sliver = prod('sliver', { west: -112.322, south: 34.153, east: -112.19, north: 34.244 }, '2024-06-01');
  const { files, coverage } = selectCoveringFiles(bbox, [covering, sliver]);
  ok('full coverage found', coverage === 1);
  // The sliver product is newer (sorted first) but the covering cell must
  // still be kept; the sliver only contributes its narrow band.
  ok('covering cell kept', files.some((f) => f.sourceId === 'covering'));
}

// --- selectCoveringFiles: only needed cells kept ---------------------------
{
  const bbox = { west: -112.35, south: 34.20, east: -112.25, north: 34.28 };
  const cells = [
    prod('x37y379', { west: -112.4117, south: 34.1528, east: -112.3017, north: 34.2442 }, '2024-04-02'),
    prod('x37y380', { west: -112.4132, south: 34.2430, east: -112.3031, north: 34.3344 }, '2024-04-02'),
    prod('x38y379', { west: -112.3031, south: 34.1540, east: -112.1933, north: 34.2453 }, '2024-04-02'),
    prod('x38y380', { west: -112.3045, south: 34.2442, east: -112.1946, north: 34.3355 }, '2024-04-02'),
    // A far-away cell that TNM should never have returned:
    prod('faraway', { west: -113.5, south: 35.1, east: -113.4, north: 35.2 }, '2024-04-02'),
  ];
  const { files, coverage } = selectCoveringFiles(bbox, cells);
  ok('4-corner bbox needs 4 cells', files.length === 4);
  ok('far-away cell excluded', !files.some((f) => f.sourceId === 'faraway'));
  ok('full coverage', coverage === 1);
}

// --- partial coverage reported honestly ------------------------------------
{
  const bbox = { west: -112.40, south: 34.10, east: -112.20, north: 34.30 };
  const oneCell = prod('only', { west: -112.4117, south: 34.1528, east: -112.3017, north: 34.2442 }, '2024-04-02');
  const { coverage } = selectCoveringFiles(bbox, [oneCell]);
  ok('partial coverage between 15% and 45%', coverage > 0.15 && coverage < 0.45);
}

// --- empty input -----------------------------------------------------------
{
  const { files, coverage } = selectCoveringFiles({ west: 0, south: 0, east: 1, north: 1 }, []);
  ok('no products → zero coverage', files.length === 0 && coverage === 0);
}

console.log(`\nAll ${passed} terrain-catalog checks passed.`);
