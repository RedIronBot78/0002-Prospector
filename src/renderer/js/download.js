/* =============================================================================
 * download.js — the Download panel (modal): choose layer + extent + zoom,
 * estimate size, start/pause/resume/cancel, and manage cached layers.
 * ========================================================================== */
'use strict';

(function () {
  const $ = (id) => document.getElementById(id);

  const WARN_BYTES = 250 * 1024 * 1024; // warn past ~250 MB
  const WARN_TILES = 120000;

  let extent = 'region'; // 'region' | 'draw' | 'viewport'
  let estimateTimer = null;
  let active = false; // a job is running/paused

  // ---- extent -> bbox ------------------------------------------------------
  function currentBbox() {
    if (extent === 'region') {
      const r = PM.state.regions.find((x) => x.id === $('dl-region').value);
      return r ? r.bbox : null;
    }
    if (extent === 'draw') return PM.state.lastDrawnBbox;
    if (extent === 'viewport') return PM.map.getBounds();
    return null;
  }

  function selectedLayerId() {
    return $('dl-layer').value;
  }
  function zoomRange() {
    let min = parseInt($('dl-minzoom').value, 10);
    let max = parseInt($('dl-maxzoom').value, 10);
    if (min > max) [min, max] = [max, min];
    return { min, max };
  }

  // ---- populate selects ----------------------------------------------------
  function fillSelects() {
    const provider = PM.state.providers.find((p) => p.id === PM.state.activeProviderId);
    const layerSel = $('dl-layer');
    layerSel.innerHTML = Object.entries(provider.tileLayers)
      .map(([id, l]) => `<option value="${id}">${l.label}</option>`)
      .join('');

    const regionSel = $('dl-region');
    regionSel.innerHTML = PM.state.regions
      .map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`)
      .join('');
  }

  // ---- defaults for zoom by extent ----------------------------------------
  function applyZoomDefaults() {
    if (extent === 'region') {
      $('dl-minzoom').value = 5;
      $('dl-maxzoom').value = 12;
    } else {
      // smaller drawn / viewport areas can afford more detail
      $('dl-minzoom').value = 8;
      $('dl-maxzoom').value = 15;
    }
    updateZoomReadout();
  }

  function updateZoomReadout() {
    const z = zoomRange();
    $('dl-zoom-readout').textContent = `z${z.min}–z${z.max}`;
  }

  // ---- estimate ------------------------------------------------------------
  function scheduleEstimate() {
    clearTimeout(estimateTimer);
    estimateTimer = setTimeout(runEstimate, 300);
  }

  async function runEstimate() {
    const bbox = currentBbox();
    const layerId = selectedLayerId();
    if (!bbox || !layerId) {
      $('est-tiles').textContent = '—';
      $('est-size').textContent = '—';
      $('est-cached').textContent = '—';
      return;
    }
    const z = zoomRange();
    const job = { providerId: PM.state.activeProviderId, layerId, bbox, minZoom: z.min, maxZoom: z.max };
    try {
      const est = await window.ProspectorAPI.estimateDownload(job);
      $('est-tiles').textContent = PM.fmt.int(est.tileCount);
      $('est-size').textContent = PM.fmt.bytes(est.estimatedBytes);
      $('est-cached').textContent =
        est.cachedCount != null
          ? `${PM.fmt.int(est.cachedCount)} (${PM.fmt.bytes(est.remainingBytes)} to fetch)`
          : '—';
      const warn = est.estimatedBytes > WARN_BYTES || est.tileCount > WARN_TILES;
      const warnEl = $('est-warning');
      if (warn) {
        warnEl.textContent =
          `Large download: ~${PM.fmt.int(est.tileCount)} tiles (~${PM.fmt.bytes(est.estimatedBytes)}). ` +
          `Consider a smaller area or lower max zoom. It is resumable — you can stop and continue later.`;
        warnEl.classList.remove('hidden');
      } else {
        warnEl.classList.add('hidden');
      }
    } catch (_) {
      $('est-tiles').textContent = '—';
    }
  }

  // ---- extent UI -----------------------------------------------------------
  function setExtent(next) {
    extent = next;
    document.querySelectorAll('#dl-extent .seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.extent === next)
    );
    $('dl-region').classList.toggle('hidden', next !== 'region');
    $('dl-draw-hint').classList.toggle('hidden', next !== 'draw');
    renderExtentReadout();
    applyZoomDefaults();
    scheduleEstimate();
  }

  function renderExtentReadout() {
    const bbox = currentBbox();
    const el = $('dl-extent-readout');
    if (!bbox) {
      el.innerHTML =
        extent === 'draw'
          ? 'No area drawn yet — close this dialog and drag a rectangle on the map.'
          : '';
      return;
    }
    const w = (bbox.east - bbox.west).toFixed(3);
    const h = (bbox.north - bbox.south).toFixed(3);
    let html =
      `bbox  W ${bbox.west.toFixed(3)}  S ${bbox.south.toFixed(3)}  ` +
      `E ${bbox.east.toFixed(3)}  N ${bbox.north.toFixed(3)}  (${w}°×${h}°)`;
    if (extent === 'draw') {
      html += `  <button id="btn-save-region-open" class="btn mini-btn" style="margin-left:8px">Save as region…</button>`;
    }
    el.innerHTML = html;
    const sb = $('btn-save-region-open');
    if (sb) sb.addEventListener('click', () => openSaveRegion(bbox));
  }

  // ---- save drawn area as a named region ----------------------------------
  function openSaveRegion(bbox) {
    PM._pendingRegionBbox = bbox;
    $('save-region-name').value = '';
    $('save-region-overlay').classList.remove('hidden');
    $('save-region-name').focus();
  }

  async function commitSaveRegion() {
    const name = $('save-region-name').value.trim();
    const bbox = PM._pendingRegionBbox;
    if (!name || !bbox) return;
    const center = [(bbox.west + bbox.east) / 2, (bbox.south + bbox.north) / 2];
    const region = {
      name,
      providerId: PM.state.activeProviderId,
      bbox,
      defaultCenter: center,
      defaultZoom: 10,
    };
    const saved = await window.ProspectorAPI.saveRegion(region);
    if (saved) {
      PM.state.regions = await window.ProspectorAPI.getRegions();
      fillSelects();
      PM.status && PM.status.toast(`Saved region "${name}"`);
    }
    $('save-region-overlay').classList.add('hidden');
  }

  // ---- start / control -----------------------------------------------------
  async function start() {
    const bbox = currentBbox();
    const layerId = selectedLayerId();
    if (!bbox) {
      PM.status && PM.status.toast('Choose or draw an area first');
      return;
    }
    const z = zoomRange();
    const job = { providerId: PM.state.activeProviderId, layerId, bbox, minZoom: z.min, maxZoom: z.max };
    setActive(true);
    await window.ProspectorAPI.startDownload(job);
  }

  function setActive(on) {
    active = on;
    $('dl-idle-actions').classList.toggle('hidden', on);
    $('dl-active-actions').classList.toggle('hidden', !on);
    $('dl-progress').classList.toggle('hidden', !on);
    $('btn-pause').classList.toggle('hidden', !on);
    $('btn-resume').classList.add('hidden');
  }

  function onProgress(p) {
    if (!active && (p.state === 'running' || p.state === 'paused')) setActive(true);
    const pct = p.total ? Math.min(100, (p.done / p.total) * 100) : 0;
    $('progress-fill').style.width = pct.toFixed(1) + '%';
    $('prog-count').textContent = `${PM.fmt.int(p.done)} / ${PM.fmt.int(p.total)}`;
    $('prog-rate').textContent = `${p.tilesPerSec ? p.tilesPerSec.toFixed(1) : '0'} tiles/s`;
    $('prog-eta').textContent = `ETA ${PM.fmt.duration(p.etaSeconds)}`;
    $('prog-bytes').textContent = PM.fmt.bytes(p.bytes);
    $('prog-failed').textContent = `${PM.fmt.int(p.failed)} failed`;

    if (p.state === 'paused') {
      $('btn-pause').classList.add('hidden');
      $('btn-resume').classList.remove('hidden');
    } else if (p.state === 'running') {
      $('btn-pause').classList.remove('hidden');
      $('btn-resume').classList.add('hidden');
    }
  }

  function onDone(p) {
    setActive(false);
    refreshCache();
    if (p.status === 'complete') {
      PM.status && PM.status.toast(
        `Download complete — ${PM.fmt.int(p.written)} new tiles (${PM.fmt.int(p.failed)} failed)`
      );
    } else if (p.status === 'cancelled') {
      PM.status && PM.status.toast('Download cancelled (progress kept — resumable)');
    }
    scheduleEstimate(); // refresh "already cached"
  }

  // ---- cached layers list --------------------------------------------------
  async function refreshCache() {
    const stats = await window.ProspectorAPI.getCacheStats();
    const host = $('cache-list');
    const cached = stats.filter((s) => s.exists && s.tileCount > 0);
    PM._hasCache = cached.length > 0;
    if (!cached.length) {
      host.innerHTML = `<div class="cache-row empty">Nothing cached yet — download an area above.</div>`;
      return;
    }
    host.innerHTML = cached
      .map(
        (s) => `
        <div class="cache-row">
          <div>
            <div>${escapeHtml(s.label)}</div>
            <div class="cache-meta">${PM.fmt.int(s.tileCount)} tiles · ${PM.fmt.bytes(s.bytes)}</div>
          </div>
          <button class="btn mini-btn" data-redl="${s.layerId}">Re-download</button>
        </div>`
      )
      .join('');
    host.querySelectorAll('[data-redl]').forEach((b) =>
      b.addEventListener('click', () => {
        $('dl-layer').value = b.dataset.redl;
        setExtent('region');
        $('cache-list').scrollIntoView({ behavior: 'smooth', block: 'start' });
      })
    );
  }

  // ---- open/close ----------------------------------------------------------
  function open() {
    $('download-overlay').classList.remove('hidden');
    if (!active) setActive(false);
    refreshCache();
    renderExtentReadout();
    scheduleEstimate();
  }
  function close() {
    $('download-overlay').classList.add('hidden');
  }
  function openForDrawnArea(bbox) {
    PM.state.lastDrawnBbox = bbox;
    open();
    setExtent('draw');
  }

  // ---- init ----------------------------------------------------------------
  function init() {
    fillSelects();

    document.querySelectorAll('#dl-extent .seg-btn').forEach((b) =>
      b.addEventListener('click', () => setExtent(b.dataset.extent))
    );
    $('dl-layer').addEventListener('change', scheduleEstimate);
    $('dl-region').addEventListener('change', () => {
      renderExtentReadout();
      scheduleEstimate();
    });
    ['dl-minzoom', 'dl-maxzoom'].forEach((id) =>
      $(id).addEventListener('input', () => {
        updateZoomReadout();
        scheduleEstimate();
      })
    );

    $('btn-start-download').addEventListener('click', start);
    $('btn-pause').addEventListener('click', () => window.ProspectorAPI.pauseDownload());
    $('btn-resume').addEventListener('click', () => window.ProspectorAPI.resumeDownload());
    $('btn-cancel').addEventListener('click', () => window.ProspectorAPI.cancelDownload());
    $('btn-save-region').addEventListener('click', commitSaveRegion);

    window.ProspectorAPI.onDownloadProgress(onProgress);
    window.ProspectorAPI.onDownloadDone(onDone);

    setExtent('region');
    updateZoomReadout();
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  PM.download = { init, open, close, openForDrawnArea, refreshCache };
})();
