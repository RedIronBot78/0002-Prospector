/*
 * elevation.js — point elevation for the cursor readout, local-first.
 * =============================================================================
 * 1. Downloaded terrain (terrain-elevation.js): best-resolution local DEM,
 *    fully offline, better quality than the web service.
 * 2. Fallback: the provider's online elevation service (USGS EPQS), timeout-
 *    guarded, for ground the user hasn't acquired yet.
 * Returns FEET (the app's display unit) or null; the UI shows "--" on null.
 * ============================================================================
 */
'use strict';

const config = require('./config');
const net = require('./network');
const log = require('./logger');
const terrainElevation = require('./terrain-elevation');

const METERS_TO_FEET = 3.28084;

// USGS EPQS returns sentinels when a point has no data.
const NO_DATA_SENTINELS = new Set([-1000000, 1e30]);

function pluck(obj, pathStr) {
  return pathStr.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

async function getElevation(providerId, lat, lng) {
  // Local DEMs first — offline, and finer than the online service wherever
  // lidar-derived data has been acquired.
  try {
    const meters = await terrainElevation.sampleLocal(lat, lng);
    if (meters != null) return meters * METERS_TO_FEET;
  } catch (e) {
    log.debug('[elevation] local lookup error', e && e.message);
  }

  // Online fallback (config: units=Feet already).
  try {
    const provider = config.getProvider(providerId);
    if (!provider || !provider.elevationService) return null;
    const svc = provider.elevationService;
    const url = svc.urlTemplate
      .replace(/\{lat\}/g, encodeURIComponent(lat))
      .replace(/\{lng\}/g, encodeURIComponent(lng));
    const json = await net.fetchJson(url, { timeout: 8000 });
    const raw = pluck(json, svc.resultPath || 'value');
    if (raw == null) return null;
    const num = typeof raw === 'number' ? raw : parseFloat(raw);
    if (!Number.isFinite(num) || NO_DATA_SENTINELS.has(num)) return null;
    return num;
  } catch (e) {
    // Network blips are normal offline; log at debug to avoid log spam.
    log.debug('[elevation] online lookup failed', e && e.message);
    return null;
  }
}

module.exports = { getElevation };
