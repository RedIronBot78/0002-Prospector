/* =============================================================================
 * app.js — renderer bootstrap. Loads config, builds the map + layers, wires UI,
 * keyboard shortcuts, first-run, and settings persistence.
 * ========================================================================== */
'use strict';

(async function () {
  const $ = (id) => document.getElementById(id);

  if (typeof maplibregl === 'undefined') {
    document.getElementById('map').innerHTML =
      '<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#888">' +
      'Map engine failed to load. Run "npm run vendor" to copy MapLibre locally.</div>';
    return;
  }

  // ---- 1. load config + persisted UI state --------------------------------
  PM.state.providers = await window.ProspectorAPI.getProviders();
  PM.state.regions = await window.ProspectorAPI.getRegions();
  PM.state.activeProviderId = PM.state.providers[0] ? PM.state.providers[0].id : 'usgs';

  const ui = await window.ProspectorAPI.getSetting('ui', null);
  if (ui) {
    if (ui.layerVisible) PM.state.layerVisible = ui.layerVisible;
    if (ui.layerOpacity) PM.state.layerOpacity = ui.layerOpacity;
    if (typeof ui.onlineFallback === 'boolean') PM.state.onlineFallback = ui.onlineFallback;
    if (ui.currentMode) PM.state.currentMode = ui.currentMode;
  }

  // pick active region (saved or first built-in = Arizona)
  PM.state.activeRegion =
    PM.state.regions.find((r) => r.id === (ui && ui.activeRegionId)) ||
    PM.state.regions[0] ||
    null;

  // ---- 2. build map + layers ----------------------------------------------
  await PM.map.init(PM.state.activeRegion);
  const provider = PM.state.providers.find((p) => p.id === PM.state.activeProviderId);
  PM.map.addTerrainLayers(provider);

  // ---- 3. init UI modules -------------------------------------------------
  PM.layers.build();
  PM.search.init();
  PM.draw.init();
  PM.download.init();
  PM.status.init();
  buildHelp();
  wireButtons();
  wireKeyboard();
  await initFirstRun();
  setupPersistence();

  PM.status.toast('Ready — ' + (PM.state.activeRegion ? PM.state.activeRegion.name : 'no region'));

  // ===========================================================================
  // UI wiring
  // ===========================================================================
  function wireButtons() {
    $('btn-download').addEventListener('click', () => PM.download.open());
    $('btn-layers').addEventListener('click', () => PM.layers.toggle());
    $('btn-help').addEventListener('click', () => $('help-overlay').classList.remove('hidden'));

    // generic close buttons (data-close="<id>")
    document.querySelectorAll('[data-close]').forEach((b) =>
      b.addEventListener('click', () => $(b.dataset.close).classList.add('hidden'))
    );

    // close overlays by clicking the dim backdrop
    document.querySelectorAll('.overlay').forEach((ov) =>
      ov.addEventListener('mousedown', (e) => {
        if (e.target === ov && ov.id !== 'first-run') ov.classList.add('hidden');
      })
    );

    // first-run actions
    $('first-run-download').addEventListener('click', () => {
      $('first-run').classList.add('hidden');
      PM.download.open();
    });
    $('first-run-dismiss').addEventListener('click', () =>
      $('first-run').classList.add('hidden')
    );
  }

  function buildHelp() {
    $('help-list').innerHTML = PM.KEYS.map(
      (k) => `<kbd>${k.combo}</kbd><span class="desc">${k.desc}</span>`
    ).join('');
  }

  // ---- keyboard shortcuts -------------------------------------------------
  function wireKeyboard() {
    window.addEventListener('keydown', (e) => {
      // don't hijack typing in inputs/selects
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea') {
        if (e.key === 'Escape') e.target.blur();
        return;
      }
      const map = PM.map.instance;
      switch (e.key) {
        case 'l': case 'L':
          PM.status.setMode(PM.map.cycleMode());
          break;
        case '1': PM.map.toggleMode('hillshade'); PM.status.setMode(PM.state.currentMode); break;
        case '2': PM.map.toggleMode('topo'); PM.status.setMode(PM.state.currentMode); break;
        case '3': PM.map.toggleMode('imagery'); PM.status.setMode(PM.state.currentMode); break;
        case 'd': case 'D': PM.download.open(); break;
        case 'a': case 'A':
          PM.draw.isActive() ? PM.draw.exit() : PM.draw.enter();
          break;
        case 'p': case 'P': PM.layers.toggle(); break;
        case 'n': case 'N': PM.map.resetNorthPitch(); break;
        case 'r': case 'R': PM.map.resetToRegion(); break;
        case '+': case '=': map.zoomIn(); break;
        case '-': case '_': map.zoomOut(); break;
        case 'ArrowUp': e.preventDefault(); map.panBy([0, -120]); break;
        case 'ArrowDown': e.preventDefault(); map.panBy([0, 120]); break;
        case 'ArrowLeft': e.preventDefault(); map.panBy([-120, 0]); break;
        case 'ArrowRight': e.preventDefault(); map.panBy([120, 0]); break;
        case '?': $('help-overlay').classList.remove('hidden'); break;
        case 'Escape':
          if (PM.draw.isActive()) { PM.draw.exit(); break; }
          document.querySelectorAll('.overlay:not(#first-run)').forEach((o) => o.classList.add('hidden'));
          $('layer-panel').classList.add('hidden');
          break;
        default: break;
      }
    });
  }

  // ---- first-run card ------------------------------------------------------
  async function initFirstRun() {
    const stats = await window.ProspectorAPI.getCacheStats();
    const hasCache = stats.some((s) => s.exists && s.tileCount > 0);
    if (!hasCache) $('first-run').classList.remove('hidden');

    // auto-dismiss once any cache exists (after a completed download)
    window.ProspectorAPI.onDownloadDone(() => {
      window.ProspectorAPI.getCacheStats().then((s) => {
        if (s.some((x) => x.exists && x.tileCount > 0))
          $('first-run').classList.add('hidden');
      });
    });
  }

  // ---- settings persistence -----------------------------------------------
  function setupPersistence() {
    let saveTimer = null;
    const save = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        window.ProspectorAPI.setSetting('ui', {
          layerVisible: PM.state.layerVisible,
          layerOpacity: PM.state.layerOpacity,
          onlineFallback: PM.state.onlineFallback,
          currentMode: PM.state.currentMode,
          activeRegionId: PM.state.activeRegion ? PM.state.activeRegion.id : null,
        });
      }, 400);
    };
    // any toggle/slider change in the layer panel persists UI state
    $('layer-panel').addEventListener('change', save);
    $('layer-panel').addEventListener('input', save);
    window.addEventListener('beforeunload', save);
  }
})();
