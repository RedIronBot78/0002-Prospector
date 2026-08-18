/*
 * terrain-manager.js — orchestrates SELECT AREA → DISCOVER → DOWNLOAD →
 * PROCESS → STORE, and owns all terrain metadata writes.
 * =============================================================================
 * One acquisition job at a time (matching the app's pause/resume/cancel UX).
 *
 * Flow:
 *   discover(bbox)          → catalog plan (cached; the renderer shows it)
 *   acquire(datasetTag)     → phase 'download' (terrain-downloader, resumable)
 *                           → phase 'process'  (terrain-processor)
 *                           → terrain_files / terrain_areas metadata saved
 * Events: 'progress' (unified {phase,...}), 'done', 'error'.
 *
 * The renderer never supplies URLs — it only names a dataset from the plan
 * this module itself discovered, so everything that touches disk or network
 * stays derived from provider metadata inside the main process.
 * ============================================================================
 */
'use strict';

const EventEmitter = require('events');
const path = require('path');

const config = require('./config');
const db = require('./db');
const catalog = require('./terrain-catalog');
const { TerrainDownloader } = require('./terrain-downloader');
const { TerrainProcessor } = require('./terrain-processor');
const mbtiles = require('./mbtiles');
const log = require('./logger');

// Discovery results older than this are stale (upstream may have republished).
const PLAN_TTL_MS = 15 * 60 * 1000;

class TerrainManager extends EventEmitter {
  constructor() {
    super();
    this.sourceDir = null;
    this.downloader = new TerrainDownloader();
    this.processor = new TerrainProcessor();
    this.phase = 'idle'; // idle | download | process
    this._plan = null;
    this._planAt = 0;

    this.downloader.on('progress', (m) => this.emit('progress', m));
    this.processor.on('progress', (m) => this.emit('progress', m));
  }

  init(userDataPath) {
    this.sourceDir = path.join(userDataPath, 'terrain', 'source');
  }

  isBusy() {
    return this.phase !== 'idle';
  }

  // -------------------------------------------------------------------------
  async discover(providerId, bbox) {
    const isDownloaded = (sourceId) => {
      const f = db.getTerrainFile(sourceId);
      return !!(f && f.status === 'complete');
    };
    const plan = await catalog.discover(providerId, bbox, isDownloaded);
    this._plan = plan;
    this._planAt = Date.now();
    return plan;
  }

  // -------------------------------------------------------------------------
  async acquire(datasetTag) {
    if (this.isBusy()) throw new Error('a terrain acquisition is already running');
    if (!this._plan || Date.now() - this._planAt > PLAN_TTL_MS) {
      throw new Error('no current terrain plan — run discovery again');
    }
    const choice =
      this._plan.alternatives.find((c) => c.datasetTag === datasetTag) || this._plan.best;
    if (!choice) throw new Error('the terrain plan has no downloadable dataset');
    const bbox = this._plan.bbox;

    // ---- phase 1: download source files -----------------------------------
    this.phase = 'download';
    let dlResult;
    try {
      dlResult = await this.downloader.run(
        choice.files.map((f) => ({ sourceId: f.sourceId, url: f.url, sizeBytes: f.sizeBytes })),
        this.sourceDir
      );
    } catch (e) {
      this.phase = 'idle';
      this.emit('error', { phase: 'download', message: e.message });
      throw e;
    }

    // Record every validated file in the metadata ledger.
    const okFiles = dlResult.files.filter((f) => f.state === 'complete' || f.state === 'skipped');
    for (const f of okFiles) {
      const planned = choice.files.find((p) => p.sourceId === f.sourceId);
      db.upsertTerrainFile({
        sourceId: f.sourceId,
        dataset: choice.datasetTag,
        title: planned ? planned.title : null,
        resolutionM: choice.resolutionM,
        lidarDerived: choice.lidarDerived,
        sizeBytes: f.bytes || (planned ? planned.sizeBytes : 0),
        url: planned ? planned.url : null,
        bbox: planned ? planned.bbox : null,
        pubDate: planned ? planned.pubDate : null,
        localPath: f.path,
        status: 'complete',
      });
    }

    if (dlResult.status === 'cancelled') {
      this.phase = 'idle';
      this.emit('done', { status: 'cancelled', phase: 'download' });
      return { status: 'cancelled' };
    }
    if (okFiles.length === 0) {
      this.phase = 'idle';
      const msg = 'no terrain files could be downloaded';
      this.emit('error', { phase: 'download', message: msg });
      throw new Error(msg);
    }

    // ---- phase 2: process into raster-dem tiles ---------------------------
    this.phase = 'process';
    let procResult;
    try {
      procResult = await this.processor.processArea(
        bbox,
        okFiles.map((f) => f.path),
        choice.maxZoom
      );
    } catch (e) {
      this.phase = 'idle';
      this.emit('error', { phase: 'process', message: e.message });
      throw e;
    }

    // ---- record the area ---------------------------------------------------
    const failedCount = dlResult.files.length - okFiles.length;
    const area = {
      id: 'ta-' + Date.now().toString(36),
      bbox,
      dataset: choice.datasetTag,
      label: choice.label,
      resolutionM: choice.resolutionM,
      lidarDerived: choice.lidarDerived,
      minZoom: config.TERRAIN_DEM.minZoom,
      maxZoom: choice.maxZoom,
      fileIds: okFiles.map((f) => f.sourceId),
      status:
        procResult.status === 'complete' && failedCount === 0 ? 'complete' : 'partial',
    };
    if (procResult.status !== 'cancelled') db.saveTerrainArea(area);

    this.phase = 'idle';
    const summary = {
      status: procResult.status === 'cancelled' ? 'cancelled' : area.status,
      area,
      downloadedFiles: okFiles.length,
      failedFiles: failedCount,
      tiles: procResult.tilesDone,
      demTileCount: mbtiles.tileCount(config.TERRAIN_DEM.file),
      demBytes: mbtiles.fileSizeBytes(config.TERRAIN_DEM.file),
    };
    this.emit('done', summary);
    log.info('[terrain] acquisition ' + summary.status, {
      dataset: choice.datasetTag,
      files: okFiles.length,
      tiles: procResult.tilesDone,
    });
    return summary;
  }

  // -------------------------------------------------------------------------
  pause() {
    if (this.phase === 'download') this.downloader.pause();
    // Processing is local CPU with second-scale batches; pausing it buys
    // nothing, so pause only affects the network phase.
  }

  resume() {
    if (this.phase === 'download') this.downloader.resume();
  }

  cancel() {
    if (this.phase === 'download') this.downloader.cancel();
    else if (this.phase === 'process') this.processor.cancel();
  }

  status() {
    return {
      phase: this.phase,
      download: this.phase === 'download' ? this.downloader.metrics() : null,
      areas: db.listTerrainAreas(),
      files: db.listTerrainFiles('complete').map((f) => ({
        sourceId: f.sourceId,
        title: f.title,
        resolutionM: f.resolutionM,
        lidarDerived: f.lidarDerived,
        sizeBytes: f.sizeBytes,
      })),
      demTileCount: mbtiles.tileCount(config.TERRAIN_DEM.file),
      demBytes: mbtiles.fileSizeBytes(config.TERRAIN_DEM.file),
    };
  }
}

module.exports = new TerrainManager();
