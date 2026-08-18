/*
 * seed-cache.js — download a small Arizona area into the REAL user cache so the
 * app can be verified rendering fully offline. Run under Electron:
 *   electron test/seed-cache.js
 */
'use strict';

const { app } = require('electron');
const path = require('path');

const log = require('../src/main/logger');
const db = require('../src/main/db');
const mbtiles = require('../src/main/mbtiles');
const engine = require('../src/main/download-engine');

// When run as `electron test/seed-cache.js`, Electron defaults the app name to
// "Electron". Force the real name so userData resolves to the SAME cache the
// packaged app uses (…/AppData/Roaming/ProspectorMap).
app.setName('ProspectorMap');

const AZ = { west: -114.8, south: 31.3, east: -109.0, north: 37.0 };

function run(job) {
  return new Promise((resolve) => {
    engine.once('done', resolve);
    engine.start(job);
  });
}

app.whenReady().then(async () => {
  const userData = app.getPath('userData');
  log.init(userData);
  db.init(userData);
  mbtiles.init(path.join(userData, 'tiles'));

  for (const layerId of ['hillshade', 'topo']) {
    const job = { providerId: 'usgs', layerId, bbox: AZ, minZoom: 5, maxZoom: 8 };
    console.log(`seeding ${layerId} z5-8 ...`, JSON.stringify(engine.estimate(job)));
    const r = await run(job);
    console.log(`  -> ${layerId}: written=${r.written} failed=${r.failed} bytes=${r.bytes}`);
  }
  mbtiles.closeAll();
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
