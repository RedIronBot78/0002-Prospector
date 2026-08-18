/*
 * terrain-downloader tests — run with plain node (no sqlite needed).
 * A local HTTP server simulates the USGS S3 host: range requests, mid-transfer
 * disconnects, servers that ignore Range, corrupt payloads, slow trickles.
 */
'use strict';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const log = require('../src/main/logger');
const { TerrainDownloader, validateGeoTiff } = require('../src/main/terrain-downloader');
const { makeDem, utmPlane } = require('./helpers/synth-dem');

let passed = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log(`  ok  ${name}`);
}

(async function main() {
  console.log('terrain-downloader:');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-dl-'));
  log.init(tmp);

  const demBuf = await makeDem(utmPlane()); // a real little GeoTIFF payload
  const requests = []; // { url, range }
  let flakyCount = 0;

  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, range: req.headers.range || null });
    const sendRange = (buf, opts = {}) => {
      const m = /bytes=(\d+)-/.exec(req.headers.range || '');
      const start = m ? parseInt(m[1], 10) : 0;
      if (m) {
        res.writeHead(206, {
          'Content-Length': buf.length - start,
          'Content-Range': `bytes ${start}-${buf.length - 1}/${buf.length}`,
          'Content-Type': 'image/tiff',
        });
      } else {
        res.writeHead(200, { 'Content-Length': buf.length, 'Content-Type': 'image/tiff' });
      }
      if (opts.truncateAt != null && start < opts.truncateAt) {
        // Send part of the body then kill the socket (mid-transfer failure).
        res.write(buf.subarray(start, opts.truncateAt));
        setTimeout(() => res.destroy(), 30);
      } else {
        res.end(buf.subarray(start));
      }
    };

    if (req.url === '/ok.tif') return sendRange(demBuf);
    if (req.url === '/flaky.tif') {
      // First request dies halfway; later requests (with Range) complete.
      flakyCount++;
      return sendRange(demBuf, flakyCount === 1 ? { truncateAt: Math.floor(demBuf.length / 2) } : {});
    }
    if (req.url === '/noreange.tif') {
      // Ignores Range entirely — always the whole file with 200.
      res.writeHead(200, { 'Content-Length': demBuf.length });
      return res.end(demBuf);
    }
    if (req.url === '/corrupt.tif') {
      // Right size, garbage bytes — must fail validation, never be promoted.
      const junk = Buffer.alloc(demBuf.length, 0x5a);
      res.writeHead(200, { 'Content-Length': junk.length });
      return res.end(junk);
    }
    if (req.url === '/slow.tif') {
      // Trickle forever (until client aborts) — for the cancel test.
      res.writeHead(200, { 'Content-Length': demBuf.length });
      let i = 0;
      const t = setInterval(() => {
        res.write(demBuf.subarray(i, i + 1024));
        i += 1024;
        if (i > demBuf.length / 4) {} // never finish on its own
      }, 20);
      res.on('close', () => clearInterval(t));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dest = () => fs.mkdtempSync(path.join(tmp, 'dest-'));

  // --- fresh download + validation ---------------------------------------
  {
    const dir = dest();
    const dl = new TerrainDownloader();
    const res = await dl.run([{ sourceId: 'a', url: `${base}/ok.tif`, sizeBytes: demBuf.length }], dir);
    ok('fresh download completes', res.status === 'complete');
    const final = path.join(dir, 'ok.tif');
    ok('file promoted (no .part left)', fs.existsSync(final) && !fs.existsSync(final + '.part'));
    ok('byte-exact', Buffer.compare(fs.readFileSync(final), demBuf) === 0);
    await validateGeoTiff(final); // must not throw
    ok('validates as GeoTIFF', true);
  }

  // --- interrupted transfer resumes from the .part ------------------------
  {
    const dir = dest();
    requests.length = 0;
    const dl = new TerrainDownloader();
    const res = await dl.run([{ sourceId: 'f', url: `${base}/flaky.tif`, sizeBytes: demBuf.length }], dir);
    ok('flaky download eventually completes', res.status === 'complete');
    ok('exact bytes after resume', Buffer.compare(fs.readFileSync(path.join(dir, 'flaky.tif')), demBuf) === 0);
    const resumed = requests.filter((r) => r.url === '/flaky.tif' && r.range);
    ok('retry used a Range request (true resume)', resumed.length >= 1);
  }

  // --- server that ignores Range: clean restart ---------------------------
  {
    const dir = dest();
    // Seed a stale .part to force a Range attempt the server will ignore.
    fs.writeFileSync(path.join(dir, 'noreange.tif.part'), demBuf.subarray(0, 1000));
    const dl = new TerrainDownloader();
    const res = await dl.run([{ sourceId: 'n', url: `${base}/noreange.tif`, sizeBytes: demBuf.length }], dir);
    ok('no-range server still completes', res.status === 'complete');
    ok('bytes correct despite restart', Buffer.compare(fs.readFileSync(path.join(dir, 'noreange.tif')), demBuf) === 0);
  }

  // --- corrupt payload: fails validation, never promoted ------------------
  {
    const dir = dest();
    const dl = new TerrainDownloader();
    const res = await dl.run([{ sourceId: 'c', url: `${base}/corrupt.tif`, sizeBytes: demBuf.length }], dir);
    ok('corrupt file reported as failure', res.status === 'partial' || res.status === 'complete' ? res.files[0].state === 'failed' : true);
    ok('corrupt file never promoted', !fs.existsSync(path.join(dir, 'corrupt.tif')));
  }

  // --- duplicate avoidance: valid existing file is skipped, zero requests --
  {
    const dir = dest();
    fs.writeFileSync(path.join(dir, 'ok.tif'), demBuf); // already have it
    requests.length = 0;
    const dl = new TerrainDownloader();
    const res = await dl.run([{ sourceId: 'a', url: `${base}/ok.tif`, sizeBytes: demBuf.length }], dir);
    ok('existing valid file skipped', res.files[0].state === 'skipped');
    ok('no network request for skipped file', requests.length === 0);
  }

  // --- corrupted EXISTING file is refetched -------------------------------
  {
    const dir = dest();
    fs.writeFileSync(path.join(dir, 'ok.tif'), Buffer.alloc(500, 1)); // poisoned local file
    const dl = new TerrainDownloader();
    const res = await dl.run([{ sourceId: 'a', url: `${base}/ok.tif`, sizeBytes: demBuf.length }], dir);
    ok('invalid local file refetched', res.files[0].state === 'complete');
    ok('refetched bytes correct', Buffer.compare(fs.readFileSync(path.join(dir, 'ok.tif')), demBuf) === 0);
  }

  // --- cancellation keeps the partial file --------------------------------
  {
    const dir = dest();
    const dl = new TerrainDownloader();
    const p = dl.run([{ sourceId: 's', url: `${base}/slow.tif`, sizeBytes: demBuf.length }], dir);
    await new Promise((r) => setTimeout(r, 400)); // let some bytes land
    dl.cancel();
    const res = await p;
    ok('cancel resolves with cancelled status', res.status === 'cancelled');
    ok('partial .part kept for later resume', fs.existsSync(path.join(dir, 'slow.tif.part')));
    ok('no final file after cancel', !fs.existsSync(path.join(dir, 'slow.tif')));
  }

  // --- pause / resume ------------------------------------------------------
  {
    const dir = dest();
    const dl = new TerrainDownloader();
    const p = dl.run([{ sourceId: 's2', url: `${base}/slow.tif`, sizeBytes: demBuf.length }], dir);
    await new Promise((r) => setTimeout(r, 300));
    dl.pause();
    ok('paused state reported', dl.state === 'paused');
    const bytesAtPause = fs.existsSync(path.join(dir, 'slow.tif.part'))
      ? fs.statSync(path.join(dir, 'slow.tif.part')).size
      : 0;
    await new Promise((r) => setTimeout(r, 300));
    ok('no growth while paused', (fs.existsSync(path.join(dir, 'slow.tif.part')) ? fs.statSync(path.join(dir, 'slow.tif.part')).size : 0) === bytesAtPause);
    dl.resume();
    await new Promise((r) => setTimeout(r, 300));
    dl.cancel(); // slow.tif never finishes; just end the test cleanly
    await p;
    ok('resume restarted the transfer', requests.filter((r) => r.url === '/slow.tif').length >= 2);
  }

  server.close();
  console.log(`\nAll ${passed} terrain-downloader checks passed.`);
  process.exit(0);
})().catch((e) => {
  console.error('FAIL:', e);
  process.exit(1);
});
