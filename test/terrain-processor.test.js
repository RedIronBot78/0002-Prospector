/*
 * terrain-processor tests — DEM GeoTIFF → terrarium raster-dem MBTiles.
 * Needs better-sqlite3 (Electron ABI), so run via:
 *   ELECTRON_RUN_AS_NODE=1 electron test/terrain-processor.test.js
 * (test/run-all.js does this automatically.)
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const proj4 = require('proj4');

const log = require('../src/main/logger');
const mbtiles = require('../src/main/mbtiles');
const config = require('../src/main/config');
const tc = require('../src/main/tile-coords');
const { TerrainProcessor } = require('../src/main/terrain-processor');
const { DemSource } = require('../src/main/terrain-dem');
const { makeDem, utmPlane, geoPlane } = require('./helpers/synth-dem');
const { readPng, terrariumAt } = require('./helpers/png-read');

let passed = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log(`  ok  ${name}`);
}

(async function main() {
  console.log('terrain-processor:');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-proc-'));
  log.init(tmp);
  mbtiles.init(path.join(tmp, 'tiles'));

  // ---- write synthetic DEMs to disk ---------------------------------------
  const utmSpec = utmPlane();
  const utmPath = path.join(tmp, 'utm.tif');
  fs.writeFileSync(utmPath, await makeDem(utmSpec));
  const geoSpec = geoPlane();
  const geoPath = path.join(tmp, 'geo.tif');
  fs.writeFileSync(geoPath, await makeDem(geoSpec));

  // ---- DemSource geometry + sampling --------------------------------------
  {
    const src = await DemSource.open(utmPath);
    ok('UTM CRS detected as projected', src.crs.kind === 'projected');
    ok('proj def is UTM 12 NAD83', /utm/.test(src.crs.def) && /zone=12/.test(src.crs.def));
    // Analytic check: sample at a known native point via lng/lat round trip.
    const inv = proj4(src.crs.def, 'WGS84');
    const [lng, lat] = inv.forward([372500, 3787500]);
    const v = await src.sampleLngLat(lng, lat);
    const expect = utmSpec.elevFn(372500, 3787500);
    ok(`UTM sample matches plane (${v.toFixed(2)} ≈ ${expect.toFixed(2)})`, Math.abs(v - expect) < 0.05);
    src.close();
  }
  {
    const src = await DemSource.open(geoPath);
    ok('geographic CRS detected', src.crs.kind === 'geographic');
    const v = await src.sampleLngLat(-112.4, 34.27);
    const expect = geoSpec.elevFn(-112.4, 34.27);
    ok(`geographic sample matches plane (${v.toFixed(2)} ≈ ${expect.toFixed(2)})`, Math.abs(v - expect) < 0.05);
    src.close();
  }

  // ---- process the UTM plane over a bbox inside it ------------------------
  // UTM DEM covers ~370000-375120 E, 3784880-3790000 N (zone 12). Use a bbox
  // safely inside it.
  const inv = proj4('+proj=utm +zone=12 +datum=NAD83 +units=m +no_defs', 'WGS84');
  const sw = inv.forward([371000, 3785800]);
  const ne = inv.forward([374000, 3789000]);
  const bbox = { west: sw[0], south: sw[1], east: ne[0], north: ne[1] };

  const maxZoom = 13; // small test pyramid: z8..z13
  const proc = new TerrainProcessor();
  const progressEvents = [];
  proc.on('progress', (p) => progressEvents.push(p));
  const result = await proc.processArea(bbox, [utmPath], maxZoom);

  ok('processing completes', result.status === 'complete');
  ok('tiles were produced', result.tilesDone > 0 && result.tilesDone === result.tilesTotal);
  ok('progress events emitted', progressEvents.length > 0);

  const file = config.TERRAIN_DEM.file;
  ok('terrain-dem.mbtiles created', mbtiles.fileExists(file));
  ok('tile count matches non-empty tiles', mbtiles.tileCount(file) === result.tilesDone - result.tilesSkipped);

  // ---- decode a produced tile and verify elevations -----------------------
  {
    const z = 12;
    const center = tc.lngLatToTile((bbox.west + bbox.east) / 2, (bbox.south + bbox.north) / 2, z);
    const buf = mbtiles.readTile(file, z, center.x, center.y);
    ok('center tile readable via XYZ', !!buf);
    const png = readPng(buf);
    ok('tile is 256x256 RGB PNG', png.w === 256 && png.h === 256 && png.channels === 3);

    // Compare pixels against the analytic plane — but only where the pixel
    // actually lies inside the DEM (the z12 tile is wider than the synthetic
    // DEM; outside pixels are gap-filled by design, not comparable).
    const fwd = proj4('WGS84', '+proj=utm +zone=12 +datum=NAD83 +units=m +no_defs');
    const margin = 30; // metres inside the DEM edge
    const demE = [utmSpec.originX + margin, utmSpec.originX + utmSpec.width * utmSpec.res - margin];
    const demN = [utmSpec.originY - utmSpec.height * utmSpec.res + margin, utmSpec.originY - margin];
    let maxErr = 0;
    let checked = 0;
    for (const [px, py] of [[10, 10], [64, 64], [128, 128], [200, 40], [40, 200], [128, 30]]) {
      const nw = tc.tileToLngLat(center.x, center.y, z);
      const se = tc.tileToLngLat(center.x + 1, center.y + 1, z);
      const lng = nw.lng + ((px + 0.5) / 256) * (se.lng - nw.lng);
      // mercator: derive lat from the tile row fraction, not linear interp
      const n = Math.pow(2, z);
      const yt = (center.y + (py + 0.5) / 256) / n;
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * yt))) * 180) / Math.PI;
      const [E, N] = fwd.forward([lng, lat]);
      if (E < demE[0] || E > demE[1] || N < demN[0] || N > demN[1]) continue;
      const expect = utmSpec.elevFn(E, N);
      const got = terrariumAt(png, px, py);
      maxErr = Math.max(maxErr, Math.abs(got - expect));
      checked++;
    }
    ok(`checked ${checked} in-coverage pixels`, checked >= 3);
    ok(`decoded elevations match plane (max err ${maxErr.toFixed(3)} m < 0.15)`, maxErr < 0.15);

    // Out-of-coverage pixels are gap-filled with plausible finite values.
    const fillVal = terrariumAt(png, 250, 250);
    ok(`gap-fill produces finite elevation (${fillVal.toFixed(1)} m)`, Number.isFinite(fillVal) && fillVal > -100 && fillVal < 5000);
  }

  // ---- tiles outside the DEM are skipped, not written ---------------------
  {
    const z = 12;
    const rng = tc.tileRangeForBbox(bbox, z);
    const far = mbtiles.readTile(file, z, rng.minX - 50, rng.minY - 50);
    ok('far-away tile absent (204 path)', far === null);
  }

  // ---- geographic source processes too ------------------------------------
  {
    const gb = { west: -112.415, south: 34.24, east: -112.395, north: 34.26 };
    const p2 = new TerrainProcessor();
    const r2 = await p2.processArea(gb, [geoPath], 13);
    ok('geographic-CRS area processes', r2.status === 'complete' && r2.tilesDone > 0);
    const t = tc.lngLatToTile(-112.405, 34.25, 13);
    const buf = mbtiles.readTile(file, 13, t.x, t.y);
    ok('geographic-derived tile present', !!buf);
    const png = readPng(buf);
    // Exact expectation at the actual pixel-center coordinates.
    const px = 128;
    const py = 128;
    const nwT = tc.tileToLngLat(t.x, t.y, 13);
    const seT = tc.tileToLngLat(t.x + 1, t.y + 1, 13);
    const lngP = nwT.lng + ((px + 0.5) / 256) * (seT.lng - nwT.lng);
    const ytP = (t.y + (py + 0.5) / 256) / Math.pow(2, 13);
    const latP = (Math.atan(Math.sinh(Math.PI * (1 - 2 * ytP))) * 180) / Math.PI;
    const inGeoDem =
      lngP > geoSpec.originX + 0.001 &&
      lngP < geoSpec.originX + geoSpec.width * geoSpec.res - 0.001 &&
      latP < geoSpec.originY - 0.001 &&
      latP > geoSpec.originY - geoSpec.height * geoSpec.res + 0.001;
    ok('probe pixel lies inside geographic DEM', inGeoDem);
    const got = terrariumAt(png, px, py);
    const expectG = geoSpec.elevFn(lngP, latP);
    ok(
      `geographic tile matches plane (${got.toFixed(2)} ≈ ${expectG.toFixed(2)})`,
      Math.abs(got - expectG) < 0.15
    );
  }

  // ---- cancellation stops early -------------------------------------------
  {
    const p3 = new TerrainProcessor();
    let cancelled = false;
    p3.on('progress', () => {
      if (!cancelled) {
        cancelled = true;
        p3.cancel();
      }
    });
    const r3 = await p3.processArea(bbox, [utmPath], 15); // bigger job
    ok('cancel stops processing early', r3.status === 'cancelled' && r3.tilesDone < r3.tilesTotal);
  }

  mbtiles.closeAll();
  console.log(`\nAll ${passed} terrain-processor checks passed.`);
  process.exit(0);
})().catch((e) => {
  console.error('FAIL:', e);
  process.exit(1);
});
