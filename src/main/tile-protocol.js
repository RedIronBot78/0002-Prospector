/*
 * tile-protocol.js — the privileged ptiles:// custom protocol.
 * =============================================================================
 * Request shapes:
 *   ptiles://terrain-dem/{z}/{x}/{y}        locally-built raster-dem tiles
 *   ptiles://<provider>-<layer>/{z}/{x}/{y} cached reference layers
 *   e.g.  ptiles://usgs-topo/8/52/99
 *
 * Contract (ROBUSTNESS): this handler NEVER throws and NEVER surfaces a broken
 * tile to the map. On a cache miss, a missing file, a bad URL, or any error it
 * returns HTTP 204 (no content). MapLibre treats 204 as "transparent tile" and
 * simply shows whatever layer is beneath (e.g. the online fallback).
 *
 * The scheme is registered as privileged BEFORE app `ready` (see main.js):
 *   protocol.registerSchemesAsPrivileged([{ scheme:'ptiles',
 *     privileges:{ standard:true, secure:true, supportFetchAPI:true } }])
 * ============================================================================
 */
'use strict';

const config = require('./config');
const mbtiles = require('./mbtiles');
const log = require('./logger');

const SCHEME = 'ptiles';

const CONTENT_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

// Sniff the real image type from magic bytes. USGS basemap caches are "mixed"
// (mostly JPEG, PNG at tile edges), so the configured format is only a hint —
// returning the wrong Content-Type can confuse strict decoders. Falls back to
// the layer's configured format when the signature is unrecognized.
function sniffContentType(buf, fallbackFormat) {
  if (buf && buf.length >= 4) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
      return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46)
      return 'image/webp'; // RIFF (WEBP)
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  }
  return CONTENT_TYPES[fallbackFormat] || 'application/octet-stream';
}

// Reference RASTER layers: a miss is "nothing to draw here" — 204 makes
// MapLibre treat the tile as transparent and show whatever is beneath.
function noContent() {
  return new Response(null, { status: 204 });
}

// raster-dem is different: MapLibre turns an empty body into a degenerate 1x1
// DEM, which then throws "dem dimension mismatch" against every real 256px
// neighbour during border backfill (breaking the backfill that keeps hillshade
// seamless). A miss must be a hard error so the tile is simply marked errored.
function notFound() {
  return new Response(null, { status: 404 });
}

// Parse ptiles://<host>/8/52/99 -> { host, z, x, y }. For reference layers the
// host is "<provider>-<layer>"; provider ids never contain '-', so we split on
// the FIRST hyphen to keep layer ids that may contain hyphens intact.
function parse(urlStr) {
  try {
    const u = new URL(urlStr);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 3) return null;
    const z = parseInt(parts[0], 10);
    const x = parseInt(parts[1], 10);
    const y = parseInt(parts[2].replace(/\.[a-z]+$/i, ''), 10); // tolerate .png suffix
    if ([z, x, y].some((n) => Number.isNaN(n))) return null;
    return { host: u.hostname, z, x, y };
  } catch (_) {
    return null;
  }
}

// Resolve a request host to { fileName, format, isTerrain } or null.
function resolveHost(host) {
  if (host === config.TERRAIN_DEM.host) {
    return {
      fileName: config.TERRAIN_DEM.file,
      format: config.TERRAIN_DEM.format,
      isTerrain: true,
    };
  }
  const dash = host.indexOf('-');
  if (dash < 0) return null;
  const layer = config.getReferenceLayer(host.slice(0, dash), host.slice(dash + 1));
  if (!layer) return null;
  return {
    fileName: config.mbtilesName(host.slice(0, dash), host.slice(dash + 1)),
    format: layer.format,
    isTerrain: false,
  };
}

function handle(request) {
  try {
    const parsed = parse(request.url);
    if (!parsed) return noContent();

    const target = resolveHost(parsed.host);
    if (!target) return noContent();
    const miss = target.isTerrain ? notFound : noContent;

    if (!mbtiles.fileExists(target.fileName)) return miss(); // nothing cached yet

    const data = mbtiles.readTile(target.fileName, parsed.z, parsed.x, parsed.y);
    if (!data) return miss();

    const type = sniffContentType(data, target.format);
    return new Response(data, {
      status: 200,
      headers: {
        'Content-Type': type,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (e) {
    // Absolutely never throw out of the protocol handler.
    log.error('[ptiles] handler error', e);
    return noContent();
  }
}

module.exports = { SCHEME, handle, parse };
