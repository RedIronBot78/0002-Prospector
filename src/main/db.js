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
     * TERRAIN metadata — which source elevation files exist locally and which
     * user areas were built from them. terrain_files is the duplicate-
     * avoidance ledger (keyed by the provider's stable product sourceId) and
     * the index behind offline point-elevation lookups.
     * --------------------------------------------------------------------- */
    CREATE TABLE IF NOT EXISTS terrain_files (
      source_id    TEXT PRIMARY KEY,  -- provider product id (TNM sourceId)
      dataset      TEXT,              -- e.g. 'Digital Elevation Model (DEM) 1 meter'
      title        TEXT,
      resolution_m REAL,
      lidar        INTEGER,           -- 1 = lidar-derived bare earth
      size_bytes   INTEGER,
      url          TEXT,
      bbox         TEXT,              -- JSON {west,south,east,north} (WGS84)
      pub_date     TEXT,
      local_path   TEXT,
      status       TEXT,              -- complete | failed
      downloaded_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS terrain_areas (
      id           TEXT PRIMARY KEY,
      name         TEXT,
      bbox         TEXT,              -- JSON {west,south,east,north}
      dataset      TEXT,
      label        TEXT,              -- user-facing dataset label
      resolution_m REAL,
      lidar        INTEGER,
      min_zoom     INTEGER, max_zoom INTEGER,
      file_ids     TEXT,              -- JSON [sourceId,...]
      status       TEXT,              -- complete | partial
      created_at   INTEGER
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

// ---- terrain files ---------------------------------------------------------
function rowToTerrainFile(r) {
  return {
    sourceId: r.source_id,
    dataset: r.dataset,
    title: r.title,
    resolutionM: r.resolution_m,
    lidarDerived: !!r.lidar,
    sizeBytes: r.size_bytes,
    url: r.url,
    bbox: r.bbox ? JSON.parse(r.bbox) : null,
    pubDate: r.pub_date,
    localPath: r.local_path,
    status: r.status,
    downloadedAt: r.downloaded_at,
  };
}

function upsertTerrainFile(f) {
  try {
    db.prepare(
      `INSERT INTO terrain_files
         (source_id,dataset,title,resolution_m,lidar,size_bytes,url,bbox,pub_date,local_path,status,downloaded_at)
       VALUES (@sourceId,@dataset,@title,@resolutionM,@lidar,@sizeBytes,@url,@bbox,@pubDate,@localPath,@status,@now)
       ON CONFLICT(source_id) DO UPDATE SET
         local_path=excluded.local_path, status=excluded.status,
         downloaded_at=excluded.downloaded_at, size_bytes=excluded.size_bytes`
    ).run({
      sourceId: f.sourceId,
      dataset: f.dataset || null,
      title: f.title || null,
      resolutionM: f.resolutionM || null,
      lidar: f.lidarDerived ? 1 : 0,
      sizeBytes: f.sizeBytes || 0,
      url: f.url || null,
      bbox: f.bbox ? JSON.stringify(f.bbox) : null,
      pubDate: f.pubDate || null,
      localPath: f.localPath || null,
      status: f.status || 'complete',
      now: Date.now(),
    });
    return true;
  } catch (e) {
    log.error('[db] upsertTerrainFile', e);
    return false;
  }
}

function getTerrainFile(sourceId) {
  try {
    const r = db.prepare('SELECT * FROM terrain_files WHERE source_id=?').get(sourceId);
    return r ? rowToTerrainFile(r) : null;
  } catch (e) {
    log.error('[db] getTerrainFile', e);
    return null;
  }
}

function listTerrainFiles(status = null) {
  try {
    const rows = status
      ? db.prepare('SELECT * FROM terrain_files WHERE status=? ORDER BY resolution_m ASC').all(status)
      : db.prepare('SELECT * FROM terrain_files ORDER BY resolution_m ASC').all();
    return rows.map(rowToTerrainFile);
  } catch (e) {
    log.error('[db] listTerrainFiles', e);
    return [];
  }
}

function deleteTerrainFile(sourceId) {
  try {
    db.prepare('DELETE FROM terrain_files WHERE source_id=?').run(sourceId);
    return true;
  } catch (e) {
    log.error('[db] deleteTerrainFile', e);
    return false;
  }
}

// ---- terrain areas ---------------------------------------------------------
function saveTerrainArea(a) {
  try {
    db.prepare(
      `INSERT INTO terrain_areas
         (id,name,bbox,dataset,label,resolution_m,lidar,min_zoom,max_zoom,file_ids,status,created_at)
       VALUES (@id,@name,@bbox,@dataset,@label,@resolutionM,@lidar,@minZoom,@maxZoom,@fileIds,@status,@now)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, bbox=excluded.bbox, dataset=excluded.dataset,
         label=excluded.label, resolution_m=excluded.resolution_m, lidar=excluded.lidar,
         min_zoom=excluded.min_zoom, max_zoom=excluded.max_zoom,
         file_ids=excluded.file_ids, status=excluded.status`
    ).run({
      id: a.id,
      name: a.name || null,
      bbox: JSON.stringify(a.bbox),
      dataset: a.dataset,
      label: a.label || null,
      resolutionM: a.resolutionM || null,
      lidar: a.lidarDerived ? 1 : 0,
      minZoom: a.minZoom,
      maxZoom: a.maxZoom,
      fileIds: JSON.stringify(a.fileIds || []),
      status: a.status || 'complete',
      now: Date.now(),
    });
    return true;
  } catch (e) {
    log.error('[db] saveTerrainArea', e);
    return false;
  }
}

function listTerrainAreas() {
  try {
    return db
      .prepare('SELECT * FROM terrain_areas ORDER BY created_at DESC')
      .all()
      .map((r) => ({
        id: r.id,
        name: r.name,
        bbox: JSON.parse(r.bbox),
        dataset: r.dataset,
        label: r.label,
        resolutionM: r.resolution_m,
        lidarDerived: !!r.lidar,
        minZoom: r.min_zoom,
        maxZoom: r.max_zoom,
        fileIds: r.file_ids ? JSON.parse(r.file_ids) : [],
        status: r.status,
        createdAt: r.created_at,
      }));
  } catch (e) {
    log.error('[db] listTerrainAreas', e);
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
  upsertTerrainFile,
  getTerrainFile,
  listTerrainFiles,
  deleteTerrainFile,
  saveTerrainArea,
  listTerrainAreas,
  close,
};
