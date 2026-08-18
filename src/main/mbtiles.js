/*
 * mbtiles.js — MBTiles file management.
 * =============================================================================
 * One MBTiles SQLite file per (provider, layer). Holds exactly ONE cached,
 * reused better-sqlite3 connection per file — never open/close per request.
 *
 * MBTiles stores rows in TMS (bottom-left origin). Callers here pass XYZ tile
 * coordinates; this module applies the Y-flip on the boundary so the rest of
 * the app only ever thinks in XYZ.
 *
 * Every method is wrapped so a failure degrades to "miss"/no-op rather than
 * throwing into the protocol handler or download engine.
 * ============================================================================
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const tc = require('./tile-coords');
const log = require('./logger');

// providerId-layerId  ->  { db, statements, file }
const openFiles = new Map();

let tilesDir = null;

function init(dir) {
  tilesDir = dir;
  fs.mkdirSync(tilesDir, { recursive: true });
}

function filePath(fileName) {
  return path.join(tilesDir, fileName);
}

// Standard MBTiles schema + indexes. Idempotent.
function applySchema(db) {
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS tiles (
      zoom_level  INTEGER NOT NULL,
      tile_column INTEGER NOT NULL,
      tile_row    INTEGER NOT NULL,
      tile_data   BLOB    NOT NULL,
      PRIMARY KEY (zoom_level, tile_column, tile_row)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS tile_index
      ON tiles (zoom_level, tile_column, tile_row);
  `);
}

function setMetadata(db, meta) {
  const stmt = db.prepare(
    'INSERT INTO metadata (name, value) VALUES (?, ?) ' +
      'ON CONFLICT(name) DO UPDATE SET value = excluded.value'
  );
  const tx = db.transaction((rows) => {
    for (const [k, v] of Object.entries(rows)) stmt.run(k, String(v));
  });
  tx(meta);
}

// Open (creating if needed) the MBTiles file for fileName. Returns a handle
// with prepared statements, or null if it could not be opened.
function open(fileName, { create = false, meta = null } = {}) {
  const key = fileName;
  if (openFiles.has(key)) return openFiles.get(key);

  const fp = filePath(fileName);
  if (!create && !fs.existsSync(fp)) return null; // pure miss, no file yet

  try {
    const db = new Database(fp);
    applySchema(db);
    if (meta) setMetadata(db, meta);
    const handle = {
      db,
      file: fileName,
      getTile: db.prepare(
        'SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?'
      ),
      hasTile: db.prepare(
        'SELECT 1 FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=? LIMIT 1'
      ),
      putTile: db.prepare(
        'INSERT OR REPLACE INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?,?,?,?)'
      ),
      countTiles: db.prepare('SELECT COUNT(*) AS c FROM tiles'),
    };
    openFiles.set(key, handle);
    return handle;
  } catch (e) {
    log.error(`[mbtiles] failed to open ${fileName}`, e);
    return null;
  }
}

// Read a tile by XYZ coords. Returns Buffer or null. Never throws.
function readTile(fileName, z, x, y) {
  try {
    const h = open(fileName);
    if (!h) return null;
    const row = h.getTile.get(z, x, tc.flipY(y, z));
    return row ? row.tile_data : null;
  } catch (e) {
    log.error(`[mbtiles] readTile ${fileName} ${z}/${x}/${y}`, e);
    return null;
  }
}

function hasTile(fileName, z, x, y) {
  try {
    const h = open(fileName);
    if (!h) return false;
    return !!h.hasTile.get(z, x, tc.flipY(y, z));
  } catch (_) {
    return false;
  }
}

// Write many tiles in one transaction. tiles: [{ z, x, y, data:Buffer }].
function writeTilesBatch(fileName, tiles, meta) {
  const h = open(fileName, { create: true, meta });
  if (!h) throw new Error(`cannot open MBTiles for write: ${fileName}`);
  const tx = h.db.transaction((items) => {
    for (const t of items) h.putTile.run(t.z, t.x, tc.flipY(t.y, t.z), t.data);
  });
  tx(tiles);
}

// Return the set of XYZ "x:y" keys already present at a given zoom (for resume).
function existingKeysAtZoom(fileName, z) {
  const set = new Set();
  try {
    const h = open(fileName);
    if (!h) return set;
    const rows = h.db
      .prepare('SELECT tile_column AS x, tile_row AS r FROM tiles WHERE zoom_level=?')
      .all(z);
    for (const row of rows) {
      const y = tc.flipY(row.r, z); // back to XYZ
      set.add(`${row.x}:${y}`);
    }
  } catch (e) {
    log.error(`[mbtiles] existingKeysAtZoom ${fileName} z${z}`, e);
  }
  return set;
}

function tileCount(fileName) {
  try {
    const h = open(fileName);
    if (!h) return 0;
    return h.countTiles.get().c;
  } catch (_) {
    return 0;
  }
}

function fileSizeBytes(fileName) {
  try {
    const fp = filePath(fileName);
    if (!fs.existsSync(fp)) return 0;
    let total = fs.statSync(fp).size;
    // include WAL sidecar if present
    for (const ext of ['-wal', '-shm']) {
      const side = fp + ext;
      if (fs.existsSync(side)) total += fs.statSync(side).size;
    }
    return total;
  } catch (_) {
    return 0;
  }
}

function fileExists(fileName) {
  return fs.existsSync(filePath(fileName));
}

function closeAll() {
  for (const h of openFiles.values()) {
    try {
      h.db.close();
    } catch (_) {
      /* ignore */
    }
  }
  openFiles.clear();
}

module.exports = {
  init,
  open,
  readTile,
  hasTile,
  writeTilesBatch,
  existingKeysAtZoom,
  tileCount,
  fileSizeBytes,
  fileExists,
  filePath,
  closeAll,
};
