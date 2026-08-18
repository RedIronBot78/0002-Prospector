/* =============================================================================
 * download.js — the Download modal.
 * =============================================================================
 * Two acquisition paths, one shared area chooser:
 *
 *   TERRAIN (primary): Find best available terrain → plan card (source,
 *     resolution, lidar?, coverage, size) → download a few large source DEMs →
 *     local processing → offline hillshade/3D. Advanced <details> lets the
 *     user override the auto-selected dataset.
 *
 *   REFERENCE: the classic tile cacher for topo/imagery context images.
 * ========================================================================== */
'use strict';

(function () {
  const $ = (id) => document.getElementById(id);

  const WARN_REF_BYTES = 250 * 1024 * 1024;
  const WARN_REF_TILES = 120000;

  let activeTab = 'terrain';
  let extent = 'draw'; // 'draw' | 'viewport' | 'region'
  let plan = null; // last terrain discovery result
  let chosenDataset = null;
  let terrainBusy = false;
  let refBusy = false;
  let estimateTimer = null;

  // ---- shared extent -------------------------------------------------------
  function currentBbox() {
    if (extent === 'region') {
      const r = PM.state.regions.find((x) => x.id === $('dl-region').value);
      return r ? r.bbox : null;
    }
    if (extent === 'draw') return PM.state.lastDrawnBbox;
    if (extent === 'viewport') return PM.map.getBounds();
    return null;
  }

  function setExtent(next) {
    extent = next;
    document.querySelectorAll('#dl-extent .seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.extent === next)
    );
    $('dl-region').classList.toggle('hidden', next !== 'region');
    $('dl-draw-hint').classList.toggle('hidden', !(next === 'draw' && !PM.state.lastDrawnBbox));
    renderExtentReadout();
    clearPlan(); // a different area invalidates any discovered plan
    applyRefZoomDefaults();
    scheduleEstimate();
  }

  function renderExtentReadout() {
    const bbox = currentBbox();
    const el = $('dl-extent-readout');
    if (!bbox) {
      el.innerHTML = '';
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

  // ---- tabs ----------------------------------------------------------------
  function setTab(tab) {
    activeTab = tab;
    document.querySelectorAll('#dl-tabs .seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.tab === tab)
    );
    $('pane-terrain').classList.toggle('hidden', tab !== 'terrain');
    $('pane-reference').classList.toggle('hidden', tab !== 'reference');
  }

  // ==========================================================================
  // TERRAIN
  // ==========================================================================
  function clearPlan() {
    plan = null;
    chosenDataset = null;
    $('terrain-plan').classList.add('hidden');
    $('btn-discover').classList.toggle('hidden', terrainBusy);
  }

  async function discover() {
    const bbox = currentBbox();
    if (!bbox) {
      PM.status.toast('Choose or draw an area first');
      return;
    }
    $('btn-discover').disabled = true;
    $('btn-discover').textContent = 'Checking USGS coverage…';
    try {
      plan = await window.ProspectorAPI.discoverTerrain(bbox, PM.state.activeProviderId);
    } catch (_) {
      plan = null;
    }
    $('btn-discover').disabled = false;
    $('btn-discover').textContent = 'Find best available terrain';
    if (!plan || plan.error || !plan.best) {
      PM.status.toast(plan && plan.message ? plan.message : 'Terrain discovery failed — are you online?');
      return;
    }
    chosenDataset = plan.best.datasetTag;
    renderPlan();
  }

  function renderPlan() {
    const best = plan.alternatives.find((a) => a.datasetTag === chosenDataset) || plan.best;
    $('plan-message').textContent = plan.message;

    const badges = [];
    badges.push(`<span class="badge">${best.resolutionM} m resolution</span>`);
    badges.push(
      best.lidarDerived
        ? '<span class="badge badge-gold">LIDAR bare-earth</span>'
        : '<span class="badge">not lidar</span>'
    );
    badges.push(`<span class="badge">${Math.round(best.coverage * 100)}% coverage</span>`);
    badges.push(
      `<span class="badge">${best.fileCount} file${best.fileCount === 1 ? '' : 's'}</span>`
    );
    const already = best.totalBytes - best.downloadBytes;
    badges.push(
      `<span class="badge">${PM.fmt.bytes(best.downloadBytes)} to download</span>` +
        (already > 0 ? `<span class="badge badge-ok">${PM.fmt.bytes(already)} already here</span>` : '')
    );
    $('plan-badges').innerHTML = badges.join('');

    // Advanced: pick a different dataset.
    $('plan-alternatives').innerHTML = plan.alternatives
      .map(
        (a) => `
        <label class="alt-row">
          <input type="radio" name="alt-dataset" value="${a.datasetTag}"
                 ${a.datasetTag === chosenDataset ? 'checked' : ''}/>
          <span>${a.description}</span>
        </label>`
      )
      .join('');
    $('plan-alternatives')
      .querySelectorAll('input[name=alt-dataset]')
      .forEach((r) =>
        r.addEventListener('change', () => {
          chosenDataset = r.value;
          renderPlan();
        })
      );

    $('terrain-plan').classList.remove('hidden');
    $('btn-discover').classList.add('hidden');
  }

  async function acquire() {
    if (!chosenDataset) return;
    setTerrainBusy(true);
    const res = await window.ProspectorAPI.acquireTerrain(chosenDataset);
    if (!res.started) {
      setTerrainBusy(false);
      PM.status.toast(res.error || 'Could not start the terrain download');
    }
  }

  function setTerrainBusy(on) {
    terrainBusy = on;
    $('terrain-progress').classList.toggle('hidden', !on);
    $('terrain-plan').classList.toggle('hidden', on || !plan);
    $('btn-discover').classList.toggle('hidden', on || !!plan);
    $('btn-t-pause').classList.toggle('hidden', !on);
    $('btn-t-resume').classList.add('hidden');
  }

  function onTerrainProgress(p) {
    if (!terrainBusy && (p.state === 'running' || p.state === 'paused' || p.phase === 'process')) {
      setTerrainBusy(true);
    }
    if (p.phase === 'download') {
      $('tp-phase').textContent = 'Phase 1 of 2 — downloading source elevation files';
      const pct = p.bytesTotal ? (p.bytesDone / p.bytesTotal) * 100 : 0;
      $('tp-fill').style.width = Math.min(100, pct).toFixed(1) + '%';
      $('tp-main').textContent = `${PM.fmt.bytes(p.bytesDone)} / ${PM.fmt.bytes(p.bytesTotal)}`;
      $('tp-rate').textContent = p.bytesPerSec ? `${PM.fmt.bytes(p.bytesPerSec)}/s` : '—';
      $('tp-eta').textContent = `ETA ${PM.fmt.duration(p.etaSeconds)}`;
      $('tp-files').innerHTML = (p.files || [])
        .map((f) => {
          const pctf = f.total ? Math.round((f.bytes / f.total) * 100) : 0;
          const label =
            f.state === 'complete' || f.state === 'skipped'
              ? '✓'
              : f.state === 'failed'
              ? '✗'
              : f.state === 'validating'
              ? 'checking'
              : f.state === 'downloading'
              ? pctf + '%'
              : '…';
          return `<div class="tp-file"><span class="tp-name">${f.name}</span><span class="mono">${label}</span></div>`;
        })
        .join('');
      if (p.state === 'paused') {
        $('btn-t-pause').classList.add('hidden');
        $('btn-t-resume').classList.remove('hidden');
      } else if (p.state === 'running') {
        $('btn-t-pause').classList.remove('hidden');
        $('btn-t-resume').classList.add('hidden');
      }
    } else if (p.phase === 'process') {
      $('tp-phase').textContent = 'Phase 2 of 2 — building offline terrain tiles';
      const pct = p.tilesTotal ? (p.tilesDone / p.tilesTotal) * 100 : 0;
      $('tp-fill').style.width = Math.min(100, pct).toFixed(1) + '%';
      $('tp-main').textContent = `${PM.fmt.int(p.tilesDone)} / ${PM.fmt.int(p.tilesTotal)} tiles`;
      $('tp-rate').textContent = p.tilesPerSec ? `${p.tilesPerSec.toFixed(0)} tiles/s` : '—';
      $('tp-eta').textContent = `ETA ${PM.fmt.duration(p.etaSeconds)}`;
      $('tp-files').innerHTML = '';
      // Processing is local CPU — pausing it is pointless, so hide pause.
      $('btn-t-pause').classList.add('hidden');
      $('btn-t-resume').classList.add('hidden');
    }
  }

  async function onTerrainDone(summary) {
    setTerrainBusy(false);
    clearPlan();
    refreshTerrainHoldings();
    PM.layers.refreshTerrainSummary();
    if (summary.status === 'cancelled') {
      PM.status.toast('Terrain download cancelled — completed files are kept for next time');
      return;
    }
    // Rebuild the DEM source so it covers the newly-acquired ground, then show it.
    await PM.map.refreshTerrainSource();
    PM.map.setTerrainHillshade(true);
    PM.layers.refresh();
    PM.status.setMode(PM.state.currentMode);
    const failNote = summary.failedFiles ? ` (${summary.failedFiles} file(s) failed — re-run to retry)` : '';
    PM.status.toast(`Terrain ready — ${summary.downloadedFiles} source files, ${PM.fmt.int(summary.tiles)} tiles${failNote}`, 5000);
  }

  function onTerrainError(err) {
    setTerrainBusy(false);
    PM.status.toast(`Terrain ${err.phase || ''} failed: ${err.message}`, 5000);
  }

  async function refreshTerrainHoldings() {
    const host = $('terrain-holdings');
    try {
      const s = await window.ProspectorAPI.getTerrainStatus();
      if (!s.areas.length && !s.files.length) {
        host.innerHTML = `<div class="cache-row empty">No terrain yet — draw an area and find the best available data.</div>`;
        return;
      }
      const srcBytes = s.files.reduce((t, f) => t + (f.sizeBytes || 0), 0);
      const rows = s.areas.map((a) => {
        const dims = `${((a.bbox.east - a.bbox.west) * 111 * Math.cos((a.bbox.south * Math.PI) / 180)).toFixed(0)}×${((a.bbox.north - a.bbox.south) * 111).toFixed(0)} km`;
        return `
        <div class="cache-row">
          <div>
            <div>${a.label || a.dataset}${a.lidarDerived ? ' <span class="badge badge-gold badge-sm">LIDAR</span>' : ''}</div>
            <div class="cache-meta">${dims} · ${a.resolutionM} m · ${a.fileIds.length} source file${a.fileIds.length === 1 ? '' : 's'}${a.status === 'partial' ? ' · partial' : ''}</div>
          </div>
        </div>`;
      });
      rows.push(
        `<div class="cache-row"><div><div>Totals</div><div class="cache-meta">${s.files.length} source files ${PM.fmt.bytes(srcBytes)} · ${PM.fmt.int(s.demTileCount)} terrain tiles ${PM.fmt.bytes(s.demBytes)}</div></div></div>`
      );
      host.innerHTML = rows.join('');
    } catch (_) {
      host.innerHTML = '';
    }
  }

  // ==========================================================================
  // REFERENCE (tile cacher)
  // ==========================================================================
  function selectedLayerId() {
    return $('dl-layer').value;
  }
  function refZoomRange() {
    let min = parseInt($('dl-minzoom').value, 10);
    let max = parseInt($('dl-maxzoom').value, 10);
    if (min > max) [min, max] = [max, min];
    return { min, max };
  }

  function applyRefZoomDefaults() {
    if (extent === 'region') {
      $('dl-minzoom').value = 5;
      $('dl-maxzoom').value = 12;
    } else {
      $('dl-minzoom').value = 8;
      $('dl-maxzoom').value = 15;
    }
    updateRefZoomReadout();
  }

  function updateRefZoomReadout() {
    const z = refZoomRange();
    $('dl-zoom-readout').textContent = `z${z.min}–z${z.max}`;
  }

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
    const z = refZoomRange();
    const job = { providerId: PM.state.activeProviderId, layerId, bbox, minZoom: z.min, maxZoom: z.max };
    try {
      const est = await window.ProspectorAPI.estimateDownload(job);
      $('est-tiles').textContent = PM.fmt.int(est.tileCount);
      $('est-size').textContent = PM.fmt.bytes(est.estimatedBytes);
      $('est-cached').textContent =
        est.cachedCount != null
          ? `${PM.fmt.int(est.cachedCount)} (${PM.fmt.bytes(est.remainingBytes)} to fetch)`
          : '—';
      const warn = est.estimatedBytes > WARN_REF_BYTES || est.tileCount > WARN_REF_TILES;
      const warnEl = $('est-warning');
      if (warn) {
        warnEl.textContent =
          `Large download: ~${PM.fmt.int(est.tileCount)} small tile requests (~${PM.fmt.bytes(est.estimatedBytes)}). ` +
          `Reference images are context, not data — consider a smaller area or lower max zoom.`;
        warnEl.classList.remove('hidden');
      } else {
        warnEl.classList.add('hidden');
      }
    } catch (_) {
      $('est-tiles').textContent = '—';
    }
  }

  async function startReference() {
    const bbox = currentBbox();
    if (!bbox) {
      PM.status.toast('Choose or draw an area first');
      return;
    }
    const z = refZoomRange();
    const job = {
      providerId: PM.state.activeProviderId,
      layerId: selectedLayerId(),
      bbox,
      minZoom: z.min,
      maxZoom: z.max,
    };
    setRefBusy(true);
    await window.ProspectorAPI.startDownload(job);
  }

  function setRefBusy(on) {
    refBusy = on;
    $('dl-idle-actions').classList.toggle('hidden', on);
    $('dl-active-actions').classList.toggle('hidden', !on);
    $('dl-progress').classList.toggle('hidden', !on);
    $('btn-pause').classList.toggle('hidden', !on);
    $('btn-resume').classList.add('hidden');
  }

  function onRefProgress(p) {
    if (!refBusy && (p.state === 'running' || p.state === 'paused')) setRefBusy(true);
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

  function onRefDone(p) {
    setRefBusy(false);
    refreshRefCache();
    if (p.status === 'complete') {
      PM.status.toast(`Reference maps cached — ${PM.fmt.int(p.written)} new tiles (${PM.fmt.int(p.failed)} failed)`);
    } else if (p.status === 'cancelled') {
      PM.status.toast('Download cancelled (progress kept — resumable)');
    }
    scheduleEstimate();
  }

  async function refreshRefCache() {
    const stats = await window.ProspectorAPI.getCacheStats();
    const host = $('cache-list');
    const cached = stats.filter((s) => s.exists && s.tileCount > 0);
    if (!cached.length) {
      host.innerHTML = `<div class="cache-row empty">Nothing cached yet.</div>`;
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
        </div>`
      )
      .join('');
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
      PM.status.toast(`Saved region "${name}"`);
    }
    $('save-region-overlay').classList.add('hidden');
  }

  // ---- open/close ----------------------------------------------------------
  function fillSelects() {
    const provider = PM.state.providers.find((p) => p.id === PM.state.activeProviderId);
    $('dl-layer').innerHTML = Object.entries(provider.referenceLayers)
      .map(([id, l]) => `<option value="${id}">${l.label}</option>`)
      .join('');
    $('dl-region').innerHTML = PM.state.regions
      .map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`)
      .join('');
  }

  function open(tab) {
    $('download-overlay').classList.remove('hidden');
    if (tab) setTab(tab);
    renderExtentReadout();
    $('dl-draw-hint').classList.toggle('hidden', !(extent === 'draw' && !PM.state.lastDrawnBbox));
    refreshTerrainHoldings();
    refreshRefCache();
    scheduleEstimate();
  }
  function close() {
    $('download-overlay').classList.add('hidden');
  }

  function openForDrawnArea(bbox) {
    PM.state.lastDrawnBbox = bbox;
    open('terrain');
    setExtent('draw');
    if (!terrainBusy) discover(); // the drawn box is the primary flow — go find data
  }

  // ---- init ----------------------------------------------------------------
  function init() {
    fillSelects();

    document.querySelectorAll('#dl-tabs .seg-btn').forEach((b) =>
      b.addEventListener('click', () => setTab(b.dataset.tab))
    );
    document.querySelectorAll('#dl-extent .seg-btn').forEach((b) =>
      b.addEventListener('click', () => setExtent(b.dataset.extent))
    );
    $('dl-region').addEventListener('change', () => {
      renderExtentReadout();
      clearPlan();
      scheduleEstimate();
    });

    // terrain
    $('btn-discover').addEventListener('click', discover);
    $('btn-acquire').addEventListener('click', acquire);
    $('btn-t-pause').addEventListener('click', () => window.ProspectorAPI.pauseTerrain());
    $('btn-t-resume').addEventListener('click', () => window.ProspectorAPI.resumeTerrain());
    $('btn-t-cancel').addEventListener('click', () => window.ProspectorAPI.cancelTerrain());
    window.ProspectorAPI.onTerrainProgress(onTerrainProgress);
    window.ProspectorAPI.onTerrainDone(onTerrainDone);
    window.ProspectorAPI.onTerrainError(onTerrainError);

    // reference
    $('dl-layer').addEventListener('change', scheduleEstimate);
    ['dl-minzoom', 'dl-maxzoom'].forEach((id) =>
      $(id).addEventListener('input', () => {
        updateRefZoomReadout();
        scheduleEstimate();
      })
    );
    $('btn-start-download').addEventListener('click', startReference);
    $('btn-pause').addEventListener('click', () => window.ProspectorAPI.pauseDownload());
    $('btn-resume').addEventListener('click', () => window.ProspectorAPI.resumeDownload());
    $('btn-cancel').addEventListener('click', () => window.ProspectorAPI.cancelDownload());
    window.ProspectorAPI.onDownloadProgress(onRefProgress);
    window.ProspectorAPI.onDownloadDone(onRefDone);

    $('btn-save-region').addEventListener('click', commitSaveRegion);

    setTab('terrain');
    setExtent('viewport'); // sensible default before anything is drawn
    updateRefZoomReadout();
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  PM.download = { init, open, close, openForDrawnArea };
})();
