/*
 * terrain-smoke.js — LIVE end-to-end acquisition test. Run under Electron:
 *   node_modules/.bin/electron test/terrain-smoke.js
 *
 * Exercises the REAL pipeline against USGS: discovery → source-DEM download →
 * processing → protocol serving → offline elevation. Uses the app's real
 * userData (app.setName), so the acquired terrain is immediately usable in
 * the app afterwards. Downloads one ~300 MB 1-meter DEM — network required.
 * Prints measured timings for the download and processing phases.
 */
'use strict';

const { app } = require('electron');
const path = require('path');

const log = require('../src/main/logger');
const db = require('../src/main/db');
const config = require('../src/main/config');
const mbtiles = require('../src/main/mbtiles');
const tc = require('../src/main/tile-coords');
const terrainManager = require('../src/main/terrain-manager');
const terrainElevation = require('../src/main/terrain-elevation');
const proto = require('../src/main/tile-protocol');
const { readPng, terrariumAt } = require('./helpers/png-read');

// Small prospect inside a single USGS 1m cell (Bradshaw Mtns, AZ).
const BBOX = { west: -112.40, south: 34.17, east: -112.37, north: 34.19 };

function fail(msg) {
  console.error('FAIL: ' + msg);
  app.exit(1);
}

app.setName('ProspectorMap'); // use the real app's userData

app.whenReady().then(async () => {
  const userData = app.getPath('userData');
  console.log('userData:', userData);
  log.init(userData);
  db.init(userData);
  mbtiles.init(path.join(userData, 'tiles'));
  terrainManager.init(userData);

  // ---- 1. discovery -------------------------------------------------------
  console.log('\n[1] discovering terrain for', JSON.stringify(BBOX), '…');
  const t0 = Date.now();
  const plan = await terrainManager.discover('usgs', BBOX);
  console.log('    ' + plan.message);
  if (!plan.best) return fail('no terrain found');
  console.log(
    `    best: ${plan.best.label} | files=${plan.best.fileCount} | ` +
      `${(plan.best.totalBytes / 1048576).toFixed(0)} MB | coverage=${plan.best.coverage}`
  );
  if (!plan.best.lidarDerived || plan.best.resolutionM !== 1) {
    return fail('expected 1 m lidar for this area');
  }
  if (plan.best.fileCount !== 1) {
    return fail(`expected a single source file for this small bbox, got ${plan.best.fileCount}`);
  }
  console.log(`    discovery took ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // ---- 2. acquire (download + process) ------------------------------------
  console.log('\n[2] acquiring (download + process)…');
  let lastPhase = '';
  let dlSeconds = 0;
  let dlBytes = 0;
  const tAcq = Date.now();
  let tPhase = tAcq;
  terrainManager.on('progress', (p) => {
    if (p.phase !== lastPhase) {
      if (lastPhase === 'download') {
        dlSeconds = (Date.now() - tPhase) / 1000;
      }
      lastPhase = p.phase;
      tPhase = Date.now();
      console.log(`    phase -> ${p.phase}`);
    }
    if (p.phase === 'download') {
      dlBytes = p.bytesDone;
      process.stdout.write(
        `\r    ${(p.bytesDone / 1048576).toFixed(0)} MB` +
          ` @ ${(p.bytesPerSec / 1048576).toFixed(1)} MB/s  ETA ${p.etaSeconds ? Math.round(p.etaSeconds) + 's' : '—'}   `
      );
    }
  });
  const summary = await terrainManager.acquire(plan.best.datasetTag);
  const procSeconds = (Date.now() - tPhase) / 1000;
  if (dlSeconds === 0) dlSeconds = (Date.now() - tAcq) / 1000 - procSeconds;
  console.log('\n    summary:', JSON.stringify({ status: summary.status, files: summary.downloadedFiles, tiles: summary.tiles }));
  if (summary.status !== 'complete') return fail('acquisition not complete: ' + summary.status);

  console.log(`\n    MEASURED download: ${(dlBytes / 1048576).toFixed(0)} MB in ${dlSeconds.toFixed(1)}s = ${(dlBytes / 1048576 / dlSeconds).toFixed(1)} MB/s`);
  console.log(`    MEASURED processing: ${summary.tiles} tiles in ${procSeconds.toFixed(1)}s = ${(summary.tiles / procSeconds).toFixed(0)} tiles/s`);

  // ---- 3. metadata --------------------------------------------------------
  const files = db.listTerrainFiles('complete');
  if (!files.length) return fail('no terrain_files metadata recorded');
  console.log(`\n[3] metadata: ${files.length} source file(s); first:`, files[0].title, `${files[0].resolutionM}m lidar=${files[0].lidarDerived}`);
  const areas = db.listTerrainAreas();
  if (!areas.length) return fail('no terrain_areas recorded');

  // ---- 4. serve a produced tile through the real protocol handler ---------
  const z = 15;
  const t = tc.lngLatToTile((BBOX.west + BBOX.east) / 2, (BBOX.south + BBOX.north) / 2, z);
  const hit = proto.handle({ url: `ptiles://terrain-dem/${z}/${t.x}/${t.y}` });
  if (hit.status !== 200) return fail('protocol did not serve a terrain tile (status ' + hit.status + ')');
  const buf = Buffer.from(await hit.arrayBuffer());
  const png = readPng(buf);
  const elev = terrariumAt(png, 128, 128);
  console.log(`\n[4] protocol z${z} tile OK (${buf.length} bytes); center elevation ${elev.toFixed(1)} m`);
  if (!(elev > 800 && elev < 2500)) return fail('implausible elevation for the Bradshaws: ' + elev);

  // A terrain miss must be 404, NOT 204: MapLibre turns an empty raster-dem
  // body into a 1x1 DEM that breaks border backfill against real tiles.
  const miss = proto.handle({ url: 'ptiles://terrain-dem/15/1/1' });
  if (miss.status !== 404) return fail('terrain protocol miss did not 404 (got ' + miss.status + ')');

  // ---- 5. offline elevation from the source DEM ---------------------------
  const lat = (BBOX.south + BBOX.north) / 2;
  const lng = (BBOX.west + BBOX.east) / 2;
  const local = await terrainElevation.sampleLocal(lat, lng);
  if (local == null) return fail('local elevation lookup returned null');
  console.log(`\n[5] offline elevation at ${lat.toFixed(4)},${lng.toFixed(4)}: ${local.toFixed(1)} m (${(local * 3.28084).toFixed(0)} ft)`);
  if (!(local > 800 && local < 2500)) return fail('implausible local elevation');

  console.log('\nALL TERRAIN SMOKE CHECKS PASSED');
  terrainElevation.closeAll();
  mbtiles.closeAll();
  db.close();
  app.exit(0);
}).catch((e) => fail('unexpected: ' + (e && e.stack)));
