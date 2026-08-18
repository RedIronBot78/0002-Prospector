/*
 * terrain-catalog.js — "what is the best ground data for this area?"
 * =============================================================================
 * Queries the provider's terrain discovery service (USGS: The National Map
 * Access API) for each configured elevation dataset, best-first, and builds an
 * acquisition PLAN:
 *
 *   - which source files (DEM GeoTIFFs) overlap the requested bbox;
 *   - deduplicated (USGS republishes the same cell as multiple editions —
 *     we keep only the newest per spatial cell);
 *   - reduced to the MINIMAL file set that actually covers the bbox (products
 *     overlap their neighbors by a small buffer, so a bbox touching a cell
 *     edge would otherwise drag in a ~300 MB neighbor for a 100 m sliver);
 *   - with real coverage measured against live metadata (never assumed);
 *   - with total size and how much of it is already on disk.
 *
 * Selection rule (documented in DEVELOPER.md): choose the highest-resolution
 * dataset whose products cover ≥ 98% of the bbox; if none reaches 98%, choose
 * the dataset with the best coverage. Every candidate is returned as an
 * "alternative" so the UI can offer an advanced override.
 * ============================================================================
 */
'use strict';

const config = require('./config');
const net = require('./network');
const log = require('./logger');

// Coverage / minimal-set analysis samples the bbox on this grid. 48x48 = 2304
// points ≈ resolves features down to ~2% of the bbox edge — plenty for
// deciding which multi-hundred-MB files are worth fetching.
const GRID = 48;
const FULL_COVERAGE = 0.98;
const PAGE_SIZE = 200;
const MAX_PRODUCTS = 1000; // safety valve for absurdly large boxes

// ---------------------------------------------------------------------------
// TNM Access API paging
// ---------------------------------------------------------------------------
async function queryTnmProducts(discovery, datasetTag, bbox) {
  const items = [];
  let offset = 0;
  for (;;) {
    const url =
      `${discovery.productsUrl}?datasets=${encodeURIComponent(datasetTag)}` +
      `&bbox=${bbox.west},${bbox.south},${bbox.east},${bbox.north}` +
      `&prodFormats=GeoTIFF&outputFormat=JSON&max=${PAGE_SIZE}&offset=${offset}`;
    const json = await net.fetchJson(url, { timeout: 25000 });
    const page = Array.isArray(json.items) ? json.items : [];
    items.push(...page);
    offset += page.length;
    if (page.length < PAGE_SIZE || offset >= Math.min(json.total || 0, MAX_PRODUCTS)) break;
  }
  return items;
}

function normalizeProduct(item) {
  const bb = item.boundingBox || {};
  return {
    sourceId: item.sourceId,
    title: item.title,
    url: item.downloadURL,
    sizeBytes: item.sizeInBytes || 0,
    pubDate: item.publicationDate || item.lastUpdated || '',
    bbox: { west: bb.minX, south: bb.minY, east: bb.maxX, north: bb.maxY },
  };
}

function isUsable(p) {
  return (
    p.sourceId &&
    p.url &&
    /\.tiff?$/i.test(p.url) &&
    Number.isFinite(p.bbox.west) &&
    Number.isFinite(p.bbox.east) &&
    Number.isFinite(p.bbox.south) &&
    Number.isFinite(p.bbox.north)
  );
}

// USGS republishes cells as new editions (same footprint, newer date). Key by
// the cell center rounded to ~1 km: distinct cells are ≥ 9 km apart in every
// dataset we use, while editions of one cell differ by metres at most.
function dedupeNewest(products) {
  const byCell = new Map();
  for (const p of products) {
    const cx = ((p.bbox.west + p.bbox.east) / 2).toFixed(2);
    const cy = ((p.bbox.south + p.bbox.north) / 2).toFixed(2);
    const key = `${cx},${cy}`;
    const prev = byCell.get(key);
    if (!prev || String(p.pubDate) > String(prev.pubDate)) byCell.set(key, p);
  }
  return [...byCell.values()];
}

function bboxContains(bb, lng, lat) {
  return lng >= bb.west && lng <= bb.east && lat >= bb.south && lat <= bb.north;
}

/*
 * Greedy minimal cover on a sampling grid: walk products newest-first and keep
 * only those that cover at least one not-yet-covered grid point. Returns the
 * kept products and the covered-point fraction.
 */
function selectCoveringFiles(bbox, products) {
  const pts = [];
  for (let iy = 0; iy < GRID; iy++) {
    for (let ix = 0; ix < GRID; ix++) {
      pts.push({
        lng: bbox.west + ((ix + 0.5) / GRID) * (bbox.east - bbox.west),
        lat: bbox.south + ((iy + 0.5) / GRID) * (bbox.north - bbox.south),
        covered: false,
      });
    }
  }
  const sorted = [...products].sort((a, b) => String(b.pubDate).localeCompare(String(a.pubDate)));
  const kept = [];
  let coveredCount = 0;
  for (const p of sorted) {
    let contributes = false;
    for (const pt of pts) {
      if (!pt.covered && bboxContains(p.bbox, pt.lng, pt.lat)) {
        pt.covered = true;
        coveredCount++;
        contributes = true;
      }
    }
    if (contributes) kept.push(p);
    if (coveredCount === pts.length) break;
  }
  return { files: kept, coverage: coveredCount / pts.length };
}

// ---------------------------------------------------------------------------
// Plan building
// ---------------------------------------------------------------------------
function describeCandidate(c) {
  const gb = c.totalBytes / 1073741824;
  const size = gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(c.totalBytes / 1048576)} MB`;
  const cov = c.coverage >= FULL_COVERAGE ? 'full coverage' : `${Math.round(c.coverage * 100)}% coverage`;
  return `${c.label} — ${c.fileCount} file${c.fileCount === 1 ? '' : 's'}, ${size}, ${cov}`;
}

/**
 * Discover the best available terrain for a bbox.
 * @param {string} providerId
 * @param {{west,south,east,north}} bbox
 * @param {(sourceId: string) => boolean} isDownloaded  duplicate-avoidance probe
 * @returns plan { bbox, best, alternatives, message }
 */
async function discover(providerId, bbox, isDownloaded = () => false) {
  const provider = config.getProvider(providerId);
  if (!provider || !provider.terrain) throw new Error(`no terrain config for provider ${providerId}`);
  const discovery = provider.terrain.discovery;
  if (discovery.type !== 'tnm') throw new Error(`unknown terrain discovery type ${discovery.type}`);

  const candidates = [];
  for (const ds of discovery.datasets) {
    let raw;
    try {
      raw = await queryTnmProducts(discovery, ds.tag, bbox);
    } catch (e) {
      log.warn(`[catalog] TNM query failed for "${ds.tag}"`, e && e.message);
      continue; // a failing dataset must not sink the whole discovery
    }
    const usable = dedupeNewest(raw.map(normalizeProduct).filter(isUsable));
    if (usable.length === 0) continue;

    const { files, coverage } = selectCoveringFiles(bbox, usable);
    if (coverage === 0) continue;

    const withLocal = files.map((f) => ({ ...f, alreadyDownloaded: !!isDownloaded(f.sourceId) }));
    const totalBytes = withLocal.reduce((s, f) => s + f.sizeBytes, 0);
    const downloadBytes = withLocal.reduce((s, f) => s + (f.alreadyDownloaded ? 0 : f.sizeBytes), 0);

    candidates.push({
      datasetTag: ds.tag,
      label: ds.label,
      shortLabel: ds.shortLabel,
      resolutionM: ds.resolutionM,
      lidarDerived: ds.lidarDerived,
      maxZoom: ds.maxZoom,
      coverage,
      files: withLocal,
      fileCount: withLocal.length,
      totalBytes,
      downloadBytes,
    });
  }

  if (candidates.length === 0) {
    return {
      bbox,
      best: null,
      alternatives: [],
      message:
        'No elevation data was found for this area. It may be outside the ' +
        "provider's coverage — try a different area.",
    };
  }

  // Highest resolution with (near-)full coverage wins; else best coverage.
  const best =
    candidates.find((c) => c.coverage >= FULL_COVERAGE) ||
    [...candidates].sort((a, b) => b.coverage - a.coverage)[0];

  let message = `Best available terrain: ${best.label}`;
  if (best.lidarDerived) message += ' (lidar bare-earth)';
  if (best.coverage < FULL_COVERAGE) {
    message += `, covering ${Math.round(best.coverage * 100)}% of this area`;
  }
  const better = candidates[0];
  if (best !== better && better.coverage > 0) {
    // A finer dataset exists but doesn't cover the area.
    message += `. ${better.shortLabel} data exists for ~${Math.round(better.coverage * 100)}% of this area (choose it under Advanced if partial coverage is acceptable)`;
  } else if (candidates[0] === best && best.resolutionM > 1) {
    message += '. Higher-resolution lidar-derived terrain is not available for this area';
  }
  message += '.';

  return {
    bbox,
    best,
    alternatives: candidates.map((c) => ({ ...c, description: describeCandidate(c) })),
    message,
  };
}

module.exports = {
  discover,
  // exported for unit tests
  _internal: { dedupeNewest, selectCoveringFiles, normalizeProduct, isUsable },
};
