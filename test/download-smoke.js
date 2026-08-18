/*
 * download-smoke.js — end-to-end pipeline check, run UNDER Electron:
 *   electron test/download-smoke.js
 *
 * Exercises the real path: download engine -> USGS tiles -> MBTiles write ->
 * ptiles:// protocol read-back (with the TMS Y-flip). Uses a throwaway temp
 * dir so it never touches real user data. Requires network for the download.
 */
'use strict';

const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

const log = require('../src/main/logger');
const config = require('../src/main/config');
const mbtiles = require('../src/main/mbtiles');
const engine = require('../src/main/download-engine');
const proto = require('../src/main/tile-protocol');

function fail(msg) {
  console.error('FAIL: ' + msg);
  app.exit(1);
}

app.whenReady().then(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-smoke-'));
  log.init(tmp);
  mbtiles.init(path.join(tmp, 'tiles'));

  // A tiny bbox near Phoenix, a couple of low zooms => only a handful of tiles.
  const job = {
    providerId: 'usgs',
    layerId: 'topo',
    bbox: { west: -112.08, south: 33.43, east: -112.02, north: 33.49 },
    minZoom: 7,
    maxZoom: 9,
  };

  // 1) estimate
  const est = engine.estimate(job);
  console.log('estimate:', JSON.stringify(est));
  if (!(est.tileCount > 0)) return fail('estimate returned no tiles');

  // 2) run the download to completion
  const result = await new Promise((resolve) => {
    engine.once('done', resolve);
    engine.start(job).catch((e) => fail('start threw: ' + e.message));
  });
  console.log('done:', JSON.stringify({ status: result.status, written: result.written, failed: result.failed, bytes: result.bytes }));

  if (result.status !== 'complete') return fail('status not complete: ' + result.status);
  if (!(result.written > 0)) return fail('no tiles written (network down?)');

  // 3) verify MBTiles file + count
  const fileName = config.mbtilesName('usgs', 'topo');
  const count = mbtiles.tileCount(fileName);
  console.log('mbtiles tileCount:', count, 'size:', mbtiles.fileSizeBytes(fileName));
  if (!(count > 0)) return fail('mbtiles empty after write');

  // 4) read back a known tile directly (XYZ in -> Buffer out, Y-flip internal)
  const tc = require('../src/main/tile-coords');
  const r = tc.tileRangeForBbox(job.bbox, 8);
  const buf = mbtiles.readTile(fileName, 8, r.minX, r.minY);
  if (!buf || buf.length === 0) return fail('readTile returned nothing for a cached tile');
  console.log('readTile z8 ok, bytes:', buf.length);

  // 5) verify the ptiles:// protocol handler: hit -> 200, miss -> 204
  const hit = proto.handle({ url: `ptiles://usgs-topo/8/${r.minX}/${r.minY}` });
  const miss = proto.handle({ url: `ptiles://usgs-topo/15/0/0` });
  console.log('protocol hit status:', hit.status, 'miss status:', miss.status);
  if (hit.status !== 200) return fail('protocol did not return 200 for a cached tile');
  if (miss.status !== 204) return fail('protocol did not return 204 for a miss');

  // 6) confirm the bytes match between direct read and protocol body
  const protoBytes = Buffer.from(await hit.arrayBuffer());
  if (protoBytes.length !== buf.length) return fail('protocol body size mismatch');

  console.log('\nALL SMOKE CHECKS PASSED');
  mbtiles.closeAll();
  // best-effort cleanup
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  app.exit(0);
}).catch((e) => fail('unexpected: ' + (e && e.stack)));
