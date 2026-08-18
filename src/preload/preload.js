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

// Keep a map from the user's callback -> the wrapped ipcRenderer listener so
// offDownloadProgress() can remove the right one.
const progressListeners = new Map();
const doneListeners = new Map();

const api = {
  // ---- providers & regions ----
  getProviders: () => ipcRenderer.invoke('providers:get'),
  getRegions: () => ipcRenderer.invoke('regions:get'),
  saveRegion: (region) => ipcRenderer.invoke('regions:save', region),
  deleteRegion: (id) => ipcRenderer.invoke('regions:delete', id),

  // ---- cache ----
  getCacheStats: () => ipcRenderer.invoke('cache:stats'),

  // ---- download ----
  estimateDownload: (job) => ipcRenderer.invoke('download:estimate', job),
  startDownload: (job) => ipcRenderer.invoke('download:start', job),
  pauseDownload: () => ipcRenderer.invoke('download:pause'),
  resumeDownload: () => ipcRenderer.invoke('download:resume'),
  cancelDownload: () => ipcRenderer.invoke('download:cancel'),

  onDownloadProgress: (cb) => {
    const listener = (_e, payload) => cb(payload);
    progressListeners.set(cb, listener);
    ipcRenderer.on('download:progress', listener);
  },
  offDownloadProgress: (cb) => {
    const listener = progressListeners.get(cb);
    if (listener) {
      ipcRenderer.removeListener('download:progress', listener);
      progressListeners.delete(cb);
    }
  },
  onDownloadDone: (cb) => {
    const listener = (_e, payload) => cb(payload);
    doneListeners.set(cb, listener);
    ipcRenderer.on('download:done', listener);
  },
  offDownloadDone: (cb) => {
    const listener = doneListeners.get(cb);
    if (listener) {
      ipcRenderer.removeListener('download:done', listener);
      doneListeners.delete(cb);
    }
  },

  // ---- elevation & geocoding ----
  getElevation: (lat, lng, providerId) =>
    ipcRenderer.invoke('elevation:get', { providerId, lat, lng }),
  searchLocation: (query, providerId) =>
    ipcRenderer.invoke('geocode:search', { providerId, query }),

  // ---- settings ----
  getSetting: (key, fallback) => ipcRenderer.invoke('setting:get', { key, fallback }),
  setSetting: (key, value) => ipcRenderer.invoke('setting:set', { key, value }),

  // ---- history ----
  getDownloadHistory: () => ipcRenderer.invoke('history:get'),
};

contextBridge.exposeInMainWorld('ProspectorAPI', api);
