/*
 * preload.js — the ONLY bridge between renderer and main.
 * =============================================================================
 * Exposes a clean, promise-based API on window.ProspectorAPI via contextBridge.
 * The renderer has no Node / fs / sqlite access; it can only call these methods.
 * Channel names here must match ipc.js exactly.
 * ============================================================================
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Event subscription helper that keeps user-callback -> wrapped-listener maps
// so the matching off*() can remove exactly the right listener.
function subscription(channel) {
  const listeners = new Map();
  return {
    on: (cb) => {
      const listener = (_e, payload) => cb(payload);
      listeners.set(cb, listener);
      ipcRenderer.on(channel, listener);
    },
    off: (cb) => {
      const listener = listeners.get(cb);
      if (listener) {
        ipcRenderer.removeListener(channel, listener);
        listeners.delete(cb);
      }
    },
  };
}

const terrainProgress = subscription('terrain:progress');
const terrainDone = subscription('terrain:done');
const terrainError = subscription('terrain:error');
const downloadProgress = subscription('download:progress');
const downloadDone = subscription('download:done');

const api = {
  // ---- providers & regions ----
  getProviders: () => ipcRenderer.invoke('providers:get'),
  getRegions: () => ipcRenderer.invoke('regions:get'),
  saveRegion: (region) => ipcRenderer.invoke('regions:save', region),
  deleteRegion: (id) => ipcRenderer.invoke('regions:delete', id),

  // ---- terrain (primary acquisition path) ----
  discoverTerrain: (bbox, providerId) =>
    ipcRenderer.invoke('terrain:discover', { providerId, bbox }),
  acquireTerrain: (datasetTag) => ipcRenderer.invoke('terrain:acquire', { datasetTag }),
  pauseTerrain: () => ipcRenderer.invoke('terrain:pause'),
  resumeTerrain: () => ipcRenderer.invoke('terrain:resume'),
  cancelTerrain: () => ipcRenderer.invoke('terrain:cancel'),
  getTerrainStatus: () => ipcRenderer.invoke('terrain:status'),
  onTerrainProgress: terrainProgress.on,
  offTerrainProgress: terrainProgress.off,
  onTerrainDone: terrainDone.on,
  offTerrainDone: terrainDone.off,
  onTerrainError: terrainError.on,
  offTerrainError: terrainError.off,

  // ---- reference-layer cache ----
  getCacheStats: () => ipcRenderer.invoke('cache:stats'),
  estimateDownload: (job) => ipcRenderer.invoke('download:estimate', job),
  startDownload: (job) => ipcRenderer.invoke('download:start', job),
  pauseDownload: () => ipcRenderer.invoke('download:pause'),
  resumeDownload: () => ipcRenderer.invoke('download:resume'),
  cancelDownload: () => ipcRenderer.invoke('download:cancel'),
  onDownloadProgress: downloadProgress.on,
  offDownloadProgress: downloadProgress.off,
  onDownloadDone: downloadDone.on,
  offDownloadDone: downloadDone.off,

  // ---- elevation & geocoding ----
  getElevation: (lat, lng, providerId) =>
    ipcRenderer.invoke('elevation:get', { providerId, lat, lng }),
  searchLocation: (query, providerId) =>
    ipcRenderer.invoke('geocode:search', { providerId, query }),

  // ---- settings ----
  getSetting: (key, fallback) => ipcRenderer.invoke('setting:get', { key, fallback }),
  setSetting: (key, value) => ipcRenderer.invoke('setting:set', { key, value }),
};

contextBridge.exposeInMainWorld('ProspectorAPI', api);
