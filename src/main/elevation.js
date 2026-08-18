/*
 * elevation.js — provider-aware, timeout-guarded elevation lookups.
 * =============================================================================
 * Reads the active provider's elevationService config (url template + the JSON
 * path the number lives at). Returns a number (feet, per USGS EPQS config) or
 * null on any failure — the UI shows "--" when null.
 * ============================================================================
 */
'use strict';

const config = require('./config');
const net = require('./network');
const log = require('./logger');
const tc = require('./tile-coords');

// USGS EPQS returns this sentinel when a point has no elevation data.
const NO_DATA_SENTINELS = new Set([-1000000, -1000000.0, 1e30]);

function pluck(obj, pathStr) {
  return pathStr.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

async function getElevation(providerId, lat, lng) {
  try {
    const provider = config.getProvider(providerId);
    if (!provider || !provider.elevationService) return null;
    const svc = provider.elevationService;

    const url = svc.urlTemplate
      .replace(/\{lat\}/g, encodeURIComponent(lat))
      .replace(/\{lng\}/g, encodeURIComponent(lng));

    const json = await net.fetchJson(url, { timeout: 8000 });
    let raw = pluck(json, svc.resultPath || 'value');
    if (raw == null) return null;

    const num = typeof raw === 'number' ? raw : parseFloat(raw);
    if (!Number.isFinite(num)) return null;
    if (NO_DATA_SENTINELS.has(num)) return null;
    return num;
  } catch (e) {
    // Network blips are normal offline; log at debug to avoid log spam.
    log.debug('[elevation] lookup failed', e && e.message);
    return null;
  }
}

module.exports = { getElevation };
