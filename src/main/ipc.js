/*
 * ipc.js — wires the renderer-facing API (via preload) to main-process modules.
 * =============================================================================
 * Every channel here has a matching method in preload.js exposed on
 * window.ProspectorAPI. The renderer NEVER touches Node, fs, or sqlite — it
 * only sends these messages.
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
const log = require('./logger');

function register(getWindow) {
  // ---- providers & regions ------------------------------------------------
  ipcMain.handle('providers:get', () =>
    // Strip nothing — providers are safe config data the renderer needs.
    config.PROVIDERS.map((p) => ({
      id: p.id,
      name: p.name,
      coverage: p.coverage,
      tileLayers: p.tileLayers,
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

  // ---- cache stats --------------------------------------------------------
  ipcMain.handle('cache:stats', () => {
    const out = [];
    for (const provider of config.PROVIDERS) {
      for (const layerId of Object.keys(provider.tileLayers)) {
        const fileName = config.mbtilesName(provider.id, layerId);
        out.push({
          providerId: provider.id,
          layerId,
          label: provider.tileLayers[layerId].label,
          format: provider.tileLayers[layerId].format,
          exists: mbtiles.fileExists(fileName),
          tileCount: mbtiles.tileCount(fileName),
          bytes: mbtiles.fileSizeBytes(fileName),
        });
      }
    }
    return out;
  });

  // ---- download estimate / control ---------------------------------------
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
      // start() resolves when the whole job finishes; we don't await it here so
      // the renderer call returns immediately and progress flows via events.
      downloadEngine.start(job).catch((e) => log.error('[ipc] download run error', e));
      return { started: true };
    } catch (e) {
      log.error('[ipc] download:start failed', e);
      return { started: false, error: e.message };
    }
  });

  ipcMain.handle('download:pause', () => {
    downloadEngine.pause();
    return true;
  });
  ipcMain.handle('download:resume', () => {
    downloadEngine.resume();
    return true;
  });
  ipcMain.handle('download:cancel', () => {
    downloadEngine.cancel();
    return true;
  });

  // ---- elevation & geocoding (provider-aware, proxied to dodge CSP) -------
  ipcMain.handle('elevation:get', (_e, { providerId, lat, lng }) =>
    elevation.getElevation(providerId || config.PROVIDERS[0].id, lat, lng)
  );

  ipcMain.handle('geocode:search', (_e, { providerId, query }) =>
    geocoder.searchLocation(providerId || config.PROVIDERS[0].id, query)
  );

  // ---- settings -----------------------------------------------------------
  ipcMain.handle('setting:get', (_e, { key, fallback }) => db.getSetting(key, fallback));
  ipcMain.handle('setting:set', (_e, { key, value }) => db.setSetting(key, value));

  // ---- download history ---------------------------------------------------
  ipcMain.handle('history:get', () => db.getDownloadHistory());

  // ---- forward download engine events to the renderer ---------------------
  const forward = (channel) => (payload) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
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
