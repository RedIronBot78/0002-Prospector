/*
 * geocoder.js — provider-aware place search.
 * =============================================================================
 * Reads the active provider's geocoder config. Returns up to a handful of
 * { name, lat, lon } results, or [] on any failure. Normalizes the Nominatim
 * response shape; other geocoder types can be added by branching on svc.type.
 * ============================================================================
 */
'use strict';

const config = require('./config');
const net = require('./network');
const log = require('./logger');

async function searchLocation(providerId, query) {
  const q = (query || '').trim();
  if (!q) return [];
  try {
    const provider = config.getProvider(providerId);
    if (!provider || !provider.geocoder) return [];
    const svc = provider.geocoder;

    const url = svc.urlTemplate.replace(/\{query\}/g, encodeURIComponent(q));
    const headers = svc.userAgent ? { 'User-Agent': svc.userAgent } : {};
    const json = await net.fetchJson(url, { timeout: 10000, headers });

    if (svc.type === 'nominatim') {
      if (!Array.isArray(json)) return [];
      return json
        .map((r) => ({
          name: r.display_name,
          lat: parseFloat(r.lat),
          lon: parseFloat(r.lon),
        }))
        .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon));
    }

    // Unknown geocoder type: nothing to normalize.
    return [];
  } catch (e) {
    log.debug('[geocoder] search failed', e && e.message);
    return [];
  }
}

module.exports = { searchLocation };
