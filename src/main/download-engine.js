/*
 * download-engine.js — resumable tile downloader for REFERENCE layers only.
 * =============================================================================
 * Caches rendered map images (topo, satellite imagery) tile-by-tile, because
 * those sources only exist as pre-rendered tile services. TERRAIN does NOT go
 * through here — elevation is acquired as a few large source DEM files by
 * terrain-downloader.js and processed locally (see DEVELOPER.md).
 *
 * Runs in the main process. A single active job at a time (matching the
 * pause/resume/cancel IPC API). Emits 'progress' / 'state' / 'done' / 'error'.
 *
 *   - Computes the full tile list for a bbox + zoom range.
 *   - SKIPS tiles already present in the target MBTiles -> resumable for free.
 *   - Bounded concurrency with a small delay between batches: this hits an
 *     interactive USGS tile API, so politeness matters here.
 *   - Per-tile retry w/ backoff; one bad tile never halts the job.
 *   - Batched SQLite transactions; regular progress with rate + ETA.
 *   - Pause / resume / cancel; estimate() before starting.
 * ============================================================================
 */
'use strict';

const EventEmitter = require('events');
const config = require('./config');
const mbtiles = require('./mbtiles');
const net = require('./network');
const tc = require('./tile-coords');
const log = require('./logger');

// Tuning knobs.
const CONCURRENCY = 6;
const BATCH_DELAY_MS = 120; // pause between batches — be kind to USGS
const WRITE_BATCH = 96; // tiles per SQLite transaction
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 400;
const TILE_TIMEOUT_MS = 20000;
const PROGRESS_INTERVAL_MS = 350;

// Rough average compressed bytes per tile, used only for size ESTIMATES.
const AVG_TILE_BYTES = { png: 18000, jpg: 28000, jpeg: 28000, webp: 16000 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class DownloadEngine extends EventEmitter {
  constructor() {
    super();
    this._reset();
  }

  _reset() {
    this.job = null;
    this.state = 'idle'; // idle | running | paused | cancelling | done | error
    this.total = 0;
    this.done = 0; // tiles written this session
    this.skipped = 0; // already-cached tiles
    this.failed = 0;
    this.bytes = 0;
    this.startTime = 0;
    this._cancel = false;
    this._pause = false;
    this._lastEmit = 0;
  }

  isBusy() {
    return this.state === 'running' || this.state === 'paused' || this.state === 'cancelling';
  }

  // -------------------------------------------------------------------------
  // Estimate without downloading anything. Fast: counts tiles, subtracts those
  // already cached, applies an average byte size per tile.
  // -------------------------------------------------------------------------
  estimate(job) {
    const layer = config.getReferenceLayer(job.providerId, job.layerId);
    if (!layer) throw new Error(`unknown layer ${job.providerId}/${job.layerId}`);
    const minZoom = clampZoom(job.minZoom, layer);
    const maxZoom = clampZoom(job.maxZoom, layer);

    const total = tc.tileCountForBbox(job.bbox, minZoom, maxZoom);

    // Count how many we already have (resume-aware).
    const fileName = config.mbtilesName(job.providerId, job.layerId);
    let cached = 0;
    if (mbtiles.fileExists(fileName)) {
      for (let z = minZoom; z <= maxZoom; z++) {
        const have = mbtiles.existingKeysAtZoom(fileName, z);
        const r = tc.tileRangeForBbox(job.bbox, z);
        for (let x = r.minX; x <= r.maxX; x++) {
          for (let y = r.minY; y <= r.maxY; y++) {
            if (have.has(`${x}:${y}`)) cached++;
          }
        }
      }
    }
    const remaining = total - cached;
    const avg = AVG_TILE_BYTES[layer.format] || 20000;
    return {
      tileCount: total,
      cachedCount: cached,
      remainingCount: remaining,
      estimatedBytes: total * avg,
      remainingBytes: remaining * avg,
      minZoom,
      maxZoom,
    };
  }

  // -------------------------------------------------------------------------
  async start(job) {
    if (this.isBusy()) throw new Error('a download is already in progress');

    const layer = config.getReferenceLayer(job.providerId, job.layerId);
    if (!layer) throw new Error(`unknown layer ${job.providerId}/${job.layerId}`);

    this._reset();
    const minZoom = clampZoom(job.minZoom, layer);
    const maxZoom = clampZoom(job.maxZoom, layer);
    this.job = { ...job, minZoom, maxZoom };
    this.startTime = Date.now();

    const fileName = config.mbtilesName(job.providerId, job.layerId);

    // Build the list of tiles still needed (skip already-cached for resume).
    const todo = [];
    for (let z = minZoom; z <= maxZoom; z++) {
      const have = mbtiles.fileExists(fileName)
        ? mbtiles.existingKeysAtZoom(fileName, z)
        : new Set();
      const r = tc.tileRangeForBbox(job.bbox, z);
      for (let x = r.minX; x <= r.maxX; x++) {
        for (let y = r.minY; y <= r.maxY; y++) {
          if (have.has(`${x}:${y}`)) this.skipped++;
          else todo.push({ z, x, y });
        }
      }
    }
    this.total = this.skipped + todo.length;
    this.state = 'running';
    this._emitState();

    log.info(
      `[download] start ${job.providerId}/${job.layerId} z${minZoom}-${maxZoom} ` +
        `total=${this.total} todo=${todo.length} skipped=${this.skipped}`
    );

    // Nothing to do — already fully cached.
    if (todo.length === 0) {
      this._finish('complete', fileName);
      return;
    }

    const meta = {
      name: `${job.providerId}-${job.layerId}`,
      format: layer.format,
      type: 'baselayer',
      version: '1.0',
      minzoom: minZoom,
      maxzoom: maxZoom,
      bounds: `${job.bbox.west},${job.bbox.south},${job.bbox.east},${job.bbox.north}`,
    };

    let writeBuffer = [];
    let metaWritten = false;
    const flush = () => {
      if (writeBuffer.length === 0) return;
      try {
        mbtiles.writeTilesBatch(fileName, writeBuffer, metaWritten ? null : meta);
        metaWritten = true;
        this.done += writeBuffer.length;
      } catch (e) {
        // A write failure shouldn't lose the whole job; count as failed.
        this.failed += writeBuffer.length;
        log.error('[download] batch write failed', e);
      }
      writeBuffer = [];
    };

    try {
      for (let i = 0; i < todo.length; i += CONCURRENCY) {
        if (this._cancel) break;
        await this._waitWhilePaused();
        if (this._cancel) break;

        const batch = todo.slice(i, i + CONCURRENCY);
        const results = await Promise.all(
          batch.map((t) => this._fetchTile(layer, t))
        );

        for (const res of results) {
          if (res.ok) {
            writeBuffer.push({ z: res.tile.z, x: res.tile.x, y: res.tile.y, data: res.data });
            this.bytes += res.data.length;
          } else {
            this.failed++;
          }
        }

        if (writeBuffer.length >= WRITE_BATCH) flush();
        this._emitProgress();
        if (i + CONCURRENCY < todo.length) await sleep(BATCH_DELAY_MS);
      }
      flush(); // final partial batch

      if (this._cancel) {
        this._finish('cancelled', fileName);
      } else {
        this._finish('complete', fileName);
      }
    } catch (e) {
      flush();
      log.error('[download] fatal job error', e);
      this.state = 'error';
      this._emitState();
      this.emit('error', { message: e.message });
    }
  }

  async _fetchTile(layer, tile) {
    const url = tc.buildTileUrl(layer.urlTemplate, tile.z, tile.x, tile.y);
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (this._cancel) return { ok: false, tile };
      try {
        const { buffer } = await net.fetchBuffer(url, { timeout: TILE_TIMEOUT_MS });
        if (buffer && buffer.length > 0) return { ok: true, tile, data: buffer };
        throw new Error('empty tile body');
      } catch (e) {
        if (attempt === MAX_RETRIES) {
          log.debug(`[download] tile failed ${tile.z}/${tile.x}/${tile.y}: ${e.message}`);
          return { ok: false, tile };
        }
        const backoff = RETRY_BASE_MS * Math.pow(2, attempt) + Math.random() * 200;
        await sleep(backoff);
      }
    }
    return { ok: false, tile };
  }

  async _waitWhilePaused() {
    while (this._pause && !this._cancel) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(150);
    }
  }

  pause() {
    if (this.state === 'running') {
      this._pause = true;
      this.state = 'paused';
      this._emitState();
      log.info('[download] paused');
    }
  }

  resume() {
    if (this.state === 'paused') {
      this._pause = false;
      this.state = 'running';
      this._emitState();
      log.info('[download] resumed');
    }
  }

  cancel() {
    if (this.isBusy()) {
      this._cancel = true;
      this._pause = false; // break out of pause wait
      this.state = 'cancelling';
      this._emitState();
      log.info('[download] cancelling');
    }
  }

  // ---- progress / state emission ------------------------------------------
  _metrics() {
    const elapsed = Math.max(0.001, (Date.now() - this.startTime) / 1000);
    const tilesPerSec = this.done / elapsed;
    const bytesPerSec = this.bytes / elapsed;
    const processed = this.done + this.failed; // of the to-download set
    const remaining = Math.max(0, this.total - this.skipped - processed);
    const etaSeconds = tilesPerSec > 0 ? remaining / tilesPerSec : null;
    return {
      state: this.state,
      total: this.total,
      done: this.done + this.skipped, // include resumed tiles in the headline
      written: this.done,
      skipped: this.skipped,
      failed: this.failed,
      bytes: this.bytes,
      tilesPerSec,
      bytesPerSec,
      etaSeconds,
      elapsedSeconds: elapsed,
      providerId: this.job ? this.job.providerId : null,
      layerId: this.job ? this.job.layerId : null,
    };
  }

  _emitProgress(force = false) {
    const now = Date.now();
    if (!force && now - this._lastEmit < PROGRESS_INTERVAL_MS) return;
    this._lastEmit = now;
    this.emit('progress', this._metrics());
  }

  _emitState() {
    this.emit('state', this._metrics());
  }

  _finish(status, fileName) {
    this.state = status === 'cancelled' ? 'idle' : 'done';
    const m = this._metrics();
    m.status = status;
    m.fileName = fileName;
    m.cacheTileCount = mbtiles.tileCount(fileName);
    m.cacheBytes = mbtiles.fileSizeBytes(fileName);
    this._emitProgress(true);
    this.emit('done', m);
    log.info(
      `[download] ${status} ${fileName} written=${this.done} failed=${this.failed} bytes=${this.bytes}`
    );
  }
}

function clampZoom(z, layer) {
  const lo = layer.minZoom != null ? layer.minZoom : 0;
  const hi = Math.min(layer.maxZoom != null ? layer.maxZoom : config.HARD_MAX_ZOOM, config.HARD_MAX_ZOOM);
  return Math.max(lo, Math.min(hi, z));
}

module.exports = new DownloadEngine();
