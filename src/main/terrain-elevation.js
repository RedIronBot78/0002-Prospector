/*
 * terrain-elevation.js — offline point-elevation from downloaded DEMs.
 * =============================================================================
 * The cursor elevation readout used to be online-only (USGS EPQS). Once the
 * user has acquired terrain, the answer is sitting on disk at better quality
 * than the web service — so local DEMs are consulted first (best resolution
 * wins), and the network is only a fallback (see elevation.js).
 *
 * Keeps a tiny LRU of open DemSource handles: cursor movement hammers the
 * same one or two files, and each open parses TIFF headers.
 * ============================================================================
 */
'use strict';

const fs = require('fs');
const db = require('./db');
const log = require('./logger');
const { DemSource } = require('./terrain-dem');

const MAX_OPEN = 4;
const open = new Map(); // localPath -> Promise<DemSource> (LRU by insertion)

async function getSource(localPath) {
  if (open.has(localPath)) {
    const src = open.get(localPath);
    open.delete(localPath); // refresh LRU position
    open.set(localPath, src);
    return src;
  }
  const promise = DemSource.open(localPath);
  open.set(localPath, promise);
  if (open.size > MAX_OPEN) {
    const [oldPath, oldPromise] = open.entries().next().value;
    open.delete(oldPath);
    oldPromise.then((s) => s.close()).catch(() => {});
  }
  return promise;
}

/**
 * Elevation in metres at lng/lat from the best local DEM, or null when no
 * downloaded file covers the point (caller then falls back to the network).
 */
async function sampleLocal(lat, lng) {
  // listTerrainFiles orders by resolution ascending — best data first.
  const candidates = db
    .listTerrainFiles('complete')
    .filter(
      (f) =>
        f.localPath &&
        f.bbox &&
        lng >= f.bbox.west &&
        lng <= f.bbox.east &&
        lat >= f.bbox.south &&
        lat <= f.bbox.north
    );
  for (const f of candidates) {
    try {
      if (!fs.existsSync(f.localPath)) continue;
      const src = await getSource(f.localPath);
      const v = await src.sampleLngLat(lng, lat);
      if (v != null) return v;
    } catch (e) {
      log.debug('[terrain-elev] sample failed for ' + f.localPath, e && e.message);
    }
  }
  return null;
}

function closeAll() {
  for (const p of open.values()) p.then((s) => s.close()).catch(() => {});
  open.clear();
}

module.exports = { sampleLocal, closeAll };
