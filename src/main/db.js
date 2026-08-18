/*
 * db.js — prospector.db application metadata store.
 * =============================================================================
 * Holds everything that is NOT tile imagery: user settings, user-defined
 * regions (from drawn selections they chose to save), and download history.
 * Future user features (waypoints, claims) get their own tables here without
 * touching the tile cache.
 *
 * One connection, reused. All access wrapped in try/catch with logging.
 * ============================================================================
 */
'use strict';

const path = require('path');
const Database = require('better-sqlite3');
const log = require('./logger');

let db = null;

function init(userDataPath) {
  const fp = path.join(userDataPath, 'prospector.db');
  db = new Database(fp);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS regions (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      provider_id   TEXT NOT NULL,
      bbox          TEXT NOT NULL,   -- JSON {west,south,east,north}
      default_center TEXT,           -- JSON [lng,lat]
      default_zoom  INTEGER,
      user_created  INTEGER DEFAULT 1,
      created_at    INTEGER
    );
    CREATE TABLE IF NOT EXISTS download_history (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_id TEXT, layer_id TEXT,
      bbox        TEXT,
      min_zoom    INTEGER, max_zoom INTEGER,
      tiles_done  INTEGER, tiles_failed INTEGER, bytes INTEGER,
      status      TEXT,
      started_at  INTEGER, finished_at INTEGER
    );

    /* -----------------------------------------------------------------------
     * EXTENSION POINT (future user features). These tables are created now so
     * the schema is forward-compatible; the renderer's layer scaffolding can
     * begin reading/writing them without a migration.
     * --------------------------------------------------------------------- */
    CREATE TABLE IF NOT EXISTS waypoints (
      id         TEXT PRIMARY KEY,
      name       TEXT,
      lng        REAL, lat REAL,
      properties TEXT,            -- arbitrary JSON
      created_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS features (
      id         TEXT PRIMARY KEY,
      layer      TEXT,            -- e.g. 'mining-claims', 'land-status'
      geojson    TEXT,            -- a GeoJSON Feature as JSON
      created_at INTEGER
    );
  `);
  log.info('[db] prospector.db ready at ' + fp);
}

// ---- settings --------------------------------------------------------------
function getSetting(key, fallback = null) {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch (_) {
      return row.value;
    }
  } catch (e) {
    log.error('[db] getSetting ' + key, e);
    return fallback;
  }
}

function setSetting(key, value) {
  try {
    db.prepare(
      'INSERT INTO settings (key,value) VALUES (?,?) ' +
        'ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    ).run(key, JSON.stringify(value));
    return true;
  } catch (e) {
    log.error('[db] setSetting ' + key, e);
    return false;
  }
}

// ---- user regions ----------------------------------------------------------
function getUserRegions() {
  try {
    const rows = db.prepare('SELECT * FROM regions ORDER BY created_at DESC').all();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      providerId: r.provider_id,
      bbox: JSON.parse(r.bbox),
      defaultCenter: r.default_center ? JSON.parse(r.default_center) : null,
      defaultZoom: r.default_zoom,
      userCreated: !!r.user_created,
    }));
  } catch (e) {
    log.error('[db] getUserRegions', e);
    return [];
  }
}

function saveRegion(region) {
  try {
    db.prepare(
      `INSERT INTO regions (id,name,provider_id,bbox,default_center,default_zoom,user_created,created_at)
       VALUES (@id,@name,@providerId,@bbox,@center,@zoom,1,@now)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, provider_id=excluded.provider_id, bbox=excluded.bbox,
         default_center=excluded.default_center, default_zoom=excluded.default_zoom`
    ).run({
      id: region.id,
      name: region.name,
      providerId: region.providerId,
      bbox: JSON.stringify(region.bbox),
      center: region.defaultCenter ? JSON.stringify(region.defaultCenter) : null,
      zoom: region.defaultZoom || null,
      now: Date.now(),
    });
    return true;
  } catch (e) {
    log.error('[db] saveRegion', e);
    return false;
  }
}

function deleteRegion(id) {
  try {
    db.prepare('DELETE FROM regions WHERE id=?').run(id);
    return true;
  } catch (e) {
    log.error('[db] deleteRegion', e);
    return false;
  }
}

// ---- download history ------------------------------------------------------
function recordDownload(rec) {
  try {
    const info = db
      .prepare(
        `INSERT INTO download_history
         (provider_id,layer_id,bbox,min_zoom,max_zoom,tiles_done,tiles_failed,bytes,status,started_at,finished_at)
         VALUES (@providerId,@layerId,@bbox,@minZoom,@maxZoom,@tilesDone,@tilesFailed,@bytes,@status,@startedAt,@finishedAt)`
      )
      .run({
        providerId: rec.providerId,
        layerId: rec.layerId,
        bbox: JSON.stringify(rec.bbox),
        minZoom: rec.minZoom,
        maxZoom: rec.maxZoom,
        tilesDone: rec.tilesDone || 0,
        tilesFailed: rec.tilesFailed || 0,
        bytes: rec.bytes || 0,
        status: rec.status || 'complete',
        startedAt: rec.startedAt || Date.now(),
        finishedAt: rec.finishedAt || Date.now(),
      });
    return info.lastInsertRowid;
  } catch (e) {
    log.error('[db] recordDownload', e);
    return null;
  }
}

function getDownloadHistory(limit = 50) {
  try {
    return db
      .prepare('SELECT * FROM download_history ORDER BY finished_at DESC LIMIT ?')
      .all(limit);
  } catch (e) {
    log.error('[db] getDownloadHistory', e);
    return [];
  }
}

function close() {
  try {
    if (db) db.close();
  } catch (_) {
    /* ignore */
  }
}

module.exports = {
  init,
  getSetting,
  setSetting,
  getUserRegions,
  saveRegion,
  deleteRegion,
  recordDownload,
  getDownloadHistory,
  close,
};
