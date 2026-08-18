/*
 * terrain-downloader.js — resumable large-file transfer engine.
 * =============================================================================
 * The opposite philosophy of the reference-layer tile downloader: a SMALL
 * number of LARGE transfers (hundred-MB DEM GeoTIFFs) instead of thousands of
 * tiny tile requests. Designed for USGS's staged-products S3 host, which
 * supports HTTP range requests (verified: Accept-Ranges: bytes / 206).
 *
 *   - streams to <name>.part, never buffering a file in memory;
 *   - resumes interrupted transfers with Range: bytes=<partSize>- (and
 *     restarts cleanly if a server ignores Range);
 *   - inactivity-based timeout (a 300 MB file may legitimately take minutes;
 *     what matters is whether bytes are still flowing);
 *   - retries with backoff per file; one failed file never sinks the batch;
 *   - validates completed files (exact size + TIFF decode probe) before the
 *     .part is promoted to its final name — a corrupt download is deleted and
 *     re-fetched on the next attempt;
 *   - skips files already present and valid (duplicate avoidance);
 *   - pause / resume / cancel, keeping .part files so progress is never lost;
 *   - progress: bytes, rate (EWMA), ETA, per-file states.
 *
 * No deliberate throttling: transfers are not against an interactive tile API
 * but USGS's bulk-download host; FILE_CONCURRENCY=3 parallel streams is a
 * normal client workload for it.
 * ============================================================================
 */
'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { URL } = require('url');

const log = require('./logger');
const { DEFAULT_UA } = require('./network');

const FILE_CONCURRENCY = 3;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1500;
const INACTIVITY_TIMEOUT_MS = 30000;
const PROGRESS_INTERVAL_MS = 400;
const MAX_REDIRECTS = 4;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// One streaming GET with Range support. Resolves { status, headers, stream }.
// ---------------------------------------------------------------------------
function openStream(urlStr, rangeStart, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch (_) {
      return reject(new Error(`bad url: ${urlStr}`));
    }
    const lib = url.protocol === 'http:' ? http : https;
    const headers = { 'User-Agent': DEFAULT_UA };
    if (rangeStart > 0) headers.Range = `bytes=${rangeStart}-`;

    const req = lib.get(url, { headers }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error('too many redirects'));
        const next = new URL(res.headers.location, url).toString();
        return resolve(openStream(next, rangeStart, redirectsLeft - 1));
      }
      if (status !== 200 && status !== 206) {
        res.resume();
        return reject(new Error(`HTTP ${status} for ${urlStr}`));
      }
      resolve({ status, headers: res.headers, stream: res, request: req });
    });
    req.on('error', reject);
  });
}

// Total size as reported by the server (authoritative over catalog estimates).
function totalFromHeaders(status, headers) {
  if (status === 206 && headers['content-range']) {
    const m = /\/(\d+)\s*$/.exec(headers['content-range']);
    if (m) return parseInt(m[1], 10);
  }
  const len = parseInt(headers['content-length'] || '0', 10);
  return Number.isFinite(len) ? len : 0;
}

// ---------------------------------------------------------------------------
// Validation: is this really a usable DEM GeoTIFF?
// ---------------------------------------------------------------------------
async function validateGeoTiff(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    const magic = head.toString('latin1', 0, 2);
    if (!((magic === 'II' || magic === 'MM') && (head[2] === 42 || head[2] === 43 || head[3] === 42 || head[3] === 43))) {
      throw new Error('not a TIFF (bad magic)');
    }
  } finally {
    fs.closeSync(fd);
  }
  // Full structural probe: open with geotiff and decode a tiny window.
  const { fromFile } = require('geotiff');
  const tiff = await fromFile(filePath);
  try {
    const img = await tiff.getImage(0);
    const w = img.getWidth();
    const h = img.getHeight();
    if (!(w > 0 && h > 0)) throw new Error('empty raster');
    const px = await img.readRasters({ window: [0, 0, Math.min(2, w), Math.min(2, h)] });
    if (!px || !px[0] || px[0].length === 0) throw new Error('decode probe failed');
  } finally {
    if (typeof tiff.close === 'function') tiff.close();
  }
}

// ---------------------------------------------------------------------------
class TerrainDownloader extends EventEmitter {
  constructor() {
    super();
    this._reset();
  }

  _reset() {
    this.state = 'idle'; // idle | running | paused | cancelling | done | error
    this.files = []; // { sourceId,url,sizeBytes,destPath,state,bytes,total,error }
    this.startTime = 0;
    this._pause = false;
    this._cancel = false;
    this._active = new Set(); // in-flight requests for abort
    this._lastEmit = 0;
    this._rate = 0; // EWMA bytes/sec
    this._rateSample = { t: 0, bytes: 0 };
  }

  isBusy() {
    return this.state === 'running' || this.state === 'paused' || this.state === 'cancelling';
  }

  /**
   * Download a batch of files into destDir. Files already present and valid
   * are skipped. Resolves when the batch settles (complete/cancelled).
   * @param {Array} files [{ sourceId, url, sizeBytes }]
   * @param {string} destDir
   */
  async run(files, destDir) {
    if (this.isBusy()) throw new Error('a terrain download is already in progress');
    this._reset();
    fs.mkdirSync(destDir, { recursive: true });

    this.files = files.map((f) => ({
      sourceId: f.sourceId,
      url: f.url,
      destPath: path.join(destDir, path.basename(new URL(f.url).pathname)),
      state: 'pending', // pending | downloading | validating | complete | skipped | failed
      bytes: 0,
      total: f.sizeBytes || 0,
      error: null,
    }));

    this.state = 'running';
    this.startTime = Date.now();
    this._emitProgress(true);

    // Fast-path skip: already downloaded and structurally valid.
    for (const f of this.files) {
      if (fs.existsSync(f.destPath)) {
        try {
          await validateGeoTiff(f.destPath);
          f.state = 'skipped';
          f.bytes = f.total = fs.statSync(f.destPath).size;
          this.emit('file', { sourceId: f.sourceId, state: 'skipped', path: f.destPath });
        } catch (e) {
          log.warn(`[terrain-dl] existing file invalid, refetching: ${f.destPath}`, e.message);
          fs.rmSync(f.destPath, { force: true });
        }
      }
    }

    const queue = this.files.filter((f) => f.state === 'pending');
    const workers = [];
    for (let i = 0; i < Math.min(FILE_CONCURRENCY, queue.length); i++) {
      workers.push(this._worker(queue));
    }
    await Promise.all(workers);

    const failed = this.files.filter((f) => f.state === 'failed').length;
    if (this._cancel) this.state = 'idle';
    else this.state = failed > 0 && failed === this.files.length ? 'error' : 'done';
    this._emitProgress(true);

    return {
      status: this._cancel ? 'cancelled' : failed === 0 ? 'complete' : 'partial',
      files: this.files.map((f) => ({
        sourceId: f.sourceId,
        state: f.state,
        path: f.destPath,
        bytes: f.bytes,
        error: f.error,
      })),
    };
  }

  async _worker(queue) {
    for (;;) {
      if (this._cancel) return;
      await this._waitWhilePaused();
      if (this._cancel) return;
      const file = queue.shift();
      if (!file) return;
      await this._downloadFile(file);
    }
  }

  async _downloadFile(file) {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (this._cancel) return;
      await this._waitWhilePaused();
      if (this._cancel) return;
      try {
        await this._transfer(file);
        // Validate BEFORE promoting the .part — never leave a corrupt "final".
        file.state = 'validating';
        this._emitProgress();
        const partPath = file.destPath + '.part';
        await validateGeoTiff(partPath);
        fs.renameSync(partPath, file.destPath);
        file.state = 'complete';
        this.emit('file', { sourceId: file.sourceId, state: 'complete', path: file.destPath });
        log.info(`[terrain-dl] complete ${path.basename(file.destPath)} (${file.bytes} bytes)`);
        return;
      } catch (e) {
        if (this._cancel || e.aborted) return; // pause/cancel abort, not a failure
        // A validation failure means the .part is poisoned — start that file over.
        if (/TIFF|decode|raster|size mismatch/i.test(e.message)) {
          fs.rmSync(file.destPath + '.part', { force: true });
          file.bytes = 0;
        }
        if (attempt === MAX_RETRIES) {
          file.state = 'failed';
          file.error = e.message;
          this.emit('file', { sourceId: file.sourceId, state: 'failed', error: e.message });
          log.error(`[terrain-dl] failed ${file.url}`, e.message);
          return;
        }
        log.warn(`[terrain-dl] retry ${attempt + 1} for ${path.basename(file.destPath)}: ${e.message}`);
        await sleep(RETRY_BASE_MS * Math.pow(2, attempt));
      }
    }
  }

  _transfer(file) {
    return new Promise(async (resolve, reject) => {
      const partPath = file.destPath + '.part';
      let start = 0;
      if (fs.existsSync(partPath)) start = fs.statSync(partPath).size; // resume point

      let res;
      try {
        res = await openStream(file.url, start);
      } catch (e) {
        return reject(e);
      }

      // Server ignored our Range → it sent the whole file; restart the .part.
      if (start > 0 && res.status === 200) {
        fs.rmSync(partPath, { force: true });
        start = 0;
      }
      // 206 → Content-Range carries the full size; 200 → Content-Length is it.
      const serverTotal = totalFromHeaders(res.status, res.headers);
      if (serverTotal > 0) file.total = serverTotal;
      file.bytes = start;
      file.state = 'downloading';

      const out = fs.createWriteStream(partPath, { flags: start > 0 ? 'a' : 'w' });
      let inactivity = null;
      const armInactivity = () => {
        clearTimeout(inactivity);
        inactivity = setTimeout(() => {
          const err = new Error(`no data for ${INACTIVITY_TIMEOUT_MS / 1000}s`);
          res.request.destroy(err);
        }, INACTIVITY_TIMEOUT_MS);
      };
      armInactivity();

      const abortable = {
        abort: () => {
          const err = new Error('aborted');
          err.aborted = true;
          res.request.destroy(err);
        },
      };
      this._active.add(abortable);

      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(inactivity);
        this._active.delete(abortable);
        if (err) {
          out.destroy();
          return reject(err);
        }
        // end() flushes queued writes before the callback — only then is the
        // on-disk size trustworthy.
        out.end(() => {
          const size = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
          if (file.total > 0 && size !== file.total) {
            return reject(new Error(`size mismatch: got ${size}, expected ${file.total}`));
          }
          file.bytes = size;
          resolve();
        });
      };

      res.stream.on('data', (chunkBuf) => {
        armInactivity();
        file.bytes += chunkBuf.length;
        this._noteRate(chunkBuf.length);
        this._emitProgress();
        // Pause/cancel: abort mid-stream; the .part keeps what we have.
        if (this._pause || this._cancel) abortable.abort();
      });
      res.stream.on('error', (e) => finish(e));
      out.on('error', (e) => finish(e));
      res.stream.on('end', () => finish(null));
      res.stream.pipe(out, { end: false });
    });
  }

  async _waitWhilePaused() {
    while (this._pause && !this._cancel) await sleep(150);
  }

  pause() {
    if (this.state !== 'running') return;
    this._pause = true;
    this.state = 'paused';
    for (const a of this._active) a.abort(); // keep .part files
    this._emitProgress(true);
    log.info('[terrain-dl] paused');
  }

  resume() {
    if (this.state !== 'paused') return;
    this._pause = false;
    this.state = 'running';
    this._emitProgress(true);
    log.info('[terrain-dl] resumed');
  }

  cancel() {
    if (!this.isBusy()) return;
    this._cancel = true;
    this._pause = false;
    this.state = 'cancelling';
    for (const a of this._active) a.abort();
    this._emitProgress(true);
    log.info('[terrain-dl] cancelling (partial files kept for later resume)');
  }

  // ---- progress -----------------------------------------------------------
  _noteRate(bytes) {
    const now = Date.now();
    const s = this._rateSample;
    s.bytes += bytes;
    const dt = now - s.t;
    if (dt >= 1000) {
      const inst = (s.bytes / dt) * 1000;
      this._rate = this._rate === 0 ? inst : this._rate * 0.6 + inst * 0.4;
      s.t = now;
      s.bytes = 0;
    }
  }

  metrics() {
    const bytesDone = this.files.reduce((s, f) => s + f.bytes, 0);
    const bytesTotal = this.files.reduce((s, f) => s + (f.total || 0), 0);
    const remaining = Math.max(0, bytesTotal - bytesDone);
    return {
      phase: 'download',
      state: this.state,
      bytesDone,
      bytesTotal,
      bytesPerSec: this._rate,
      etaSeconds: this._rate > 0 ? remaining / this._rate : null,
      files: this.files.map((f) => ({
        sourceId: f.sourceId,
        name: path.basename(f.destPath),
        state: f.state,
        bytes: f.bytes,
        total: f.total,
      })),
    };
  }

  _emitProgress(force = false) {
    const now = Date.now();
    if (!force && now - this._lastEmit < PROGRESS_INTERVAL_MS) return;
    this._lastEmit = now;
    this.emit('progress', this.metrics());
  }
}

module.exports = { TerrainDownloader, validateGeoTiff };
