/*
 * ipc.js — wires the renderer-facing API (via preload) to main-process modules.
 * =============================================================================
 * Every channel here has a matching method in preload.js exposed on
 * window.ProspectorAPI. The renderer NEVER touches Node, fs, or sqlite — it
 * only sends these messages. Terrain channels accept only a bbox or a dataset
 * tag; file paths and URLs never cross the bridge inbound.
 * ============================================================================
 */
'use strict';

const { ipcMain } = require('electron');
const config = require('./config');
const db = require('./db');
const mbtiles = require('./mbtiles');
const elevation = require('./elevation');
const geocoder = require('./geocoder');
const downloadEngine = require('./download-engine');
const terrainManager = require('./terrain-manager');
const log = require('./logger');

function register(getWindow) {
  // ---- providers & regions ------------------------------------------------
  ipcMain.handle('providers:get', () =>
    config.PROVIDERS.map((p) => ({
      id: p.id,
      name: p.name,
      coverage: p.coverage,
      referenceLayers: p.referenceLayers,
      terrainPreviewUrlTemplate: p.terrain ? p.terrain.previewUrlTemplate : null,
      terrainDatasets: p.terrain
        ? p.terrain.discovery.datasets.map((d) => ({
            tag: d.tag,
            label: d.label,
            shortLabel: d.shortLabel,
            resolutionM: d.resolutionM,
            lidarDerived: d.lidarDerived,
          }))
        : [],
    }))
  );

  ipcMain.handle('regions:get', () => {
    // Built-in presets + user-saved regions from prospector.db.
    return [...config.REGIONS, ...db.getUserRegions()];
  });

  ipcMain.handle('regions:save', (_e, region) => {
    // Generate an id for user-drawn regions if absent.
    if (!region.id) region.id = 'user-' + Date.now().toString(36);
    if (!region.providerId) region.providerId = config.PROVIDERS[0].id;
    const ok = db.saveRegion(region);
    return ok ? region : null;
  });

  ipcMain.handle('regions:delete', (_e, id) => db.deleteRegion(id));

  // ---- terrain (the primary acquisition path) -----------------------------
  ipcMain.handle('terrain:discover', async (_e, { providerId, bbox }) => {
    try {
      return await terrainManager.discover(providerId || config.PROVIDERS[0].id, bbox);
    } catch (e) {
      log.error('[ipc] terrain:discover failed', e);
      return { bbox, best: null, alternatives: [], message: null, error: e.message };
    }
  });

  ipcMain.handle('terrain:acquire', (_e, { datasetTag }) => {
    try {
      // Resolves when the whole job finishes; progress flows via events, so
      // the invoke returns immediately.
      terrainManager.acquire(datasetTag).catch((e) => log.error('[ipc] terrain acquire error', e));
      return { started: true };
    } catch (e) {
      return { started: false, error: e.message };
    }
  });

  ipcMain.handle('terrain:pause', () => (terrainManager.pause(), true));
  ipcMain.handle('terrain:resume', () => (terrainManager.resume(), true));
  ipcMain.handle('terrain:cancel', () => (terrainManager.cancel(), true));
  ipcMain.handle('terrain:status', () => terrainManager.status());

  // ---- reference-layer cache stats ---------------------------------------
  ipcMain.handle('cache:stats', () => {
    const out = [];
    for (const provider of config.PROVIDERS) {
      for (const layerId of Object.keys(provider.referenceLayers)) {
        const fileName = config.mbtilesName(provider.id, layerId);
        out.push({
          providerId: provider.id,
          layerId,
          label: provider.referenceLayers[layerId].label,
          format: provider.referenceLayers[layerId].format,
          exists: mbtiles.fileExists(fileName),
          tileCount: mbtiles.tileCount(fileName),
          bytes: mbtiles.fileSizeBytes(fileName),
        });
      }
    }
    return out;
  });

  // ---- reference-layer download (tile-based) ------------------------------
  ipcMain.handle('download:estimate', (_e, job) => {
    try {
      return downloadEngine.estimate(job);
    } catch (e) {
      log.error('[ipc] estimate failed', e);
      return { tileCount: 0, estimatedBytes: 0, error: e.message };
    }
  });

  ipcMain.handle('download:start', async (_e, job) => {
    try {
      downloadEngine.start(job).catch((e) => log.error('[ipc] download run error', e));
      return { started: true };
    } catch (e) {
      log.error('[ipc] download:start failed', e);
      return { started: false, error: e.message };
    }
  });

  ipcMain.handle('download:pause', () => (downloadEngine.pause(), true));
  ipcMain.handle('download:resume', () => (downloadEngine.resume(), true));
  ipcMain.handle('download:cancel', () => (downloadEngine.cancel(), true));

  // ---- elevation & geocoding (proxied to dodge renderer CSP) --------------
  ipcMain.handle('elevation:get', (_e, { providerId, lat, lng }) =>
    elevation.getElevation(providerId || config.PROVIDERS[0].id, lat, lng)
  );

  ipcMain.handle('geocode:search', (_e, { providerId, query }) =>
    geocoder.searchLocation(providerId || config.PROVIDERS[0].id, query)
  );

  // ---- settings -----------------------------------------------------------
  ipcMain.handle('setting:get', (_e, { key, fallback }) => db.getSetting(key, fallback));
  ipcMain.handle('setting:set', (_e, { key, value }) => db.setSetting(key, value));

  // ---- event forwarding to the renderer -----------------------------------
  const forward = (channel) => (payload) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };

  terrainManager.on('progress', forward('terrain:progress'));
  terrainManager.on('done', forward('terrain:done'));
  terrainManager.on('error', forward('terrain:error'));

  downloadEngine.on('progress', forward('download:progress'));
  downloadEngine.on('state', forward('download:progress'));
  downloadEngine.on('done', (payload) => {
    // Persist a history record on completion.
    if (payload.status === 'complete' && downloadEngine.job) {
      db.recordDownload({
        providerId: payload.providerId,
        layerId: payload.layerId,
        bbox: downloadEngine.job.bbox,
        minZoom: downloadEngine.job.minZoom,
        maxZoom: downloadEngine.job.maxZoom,
        tilesDone: payload.written,
        tilesFailed: payload.failed,
        bytes: payload.bytes,
        status: payload.status,
        startedAt: Date.now() - Math.round(payload.elapsedSeconds * 1000),
        finishedAt: Date.now(),
      });
    }
    forward('download:done')(payload);
  });
  downloadEngine.on('error', forward('download:error'));
}

module.exports = { register };
