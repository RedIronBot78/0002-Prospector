/* =============================================================================
 * layers.js — the Layers panel: terrain toggles + opacity, future-layer stubs.
 * ========================================================================== */
'use strict';

(function () {
  function build() {
    const provider = PM.state.providers.find((p) => p.id === PM.state.activeProviderId);
    if (!provider) return;

    // ---- active terrain layers (built from provider config) ----
    const host = document.getElementById('terrain-layers');
    host.innerHTML = '';
    // show hillshade at top of the panel -> reverse of bottom-to-top draw order
    const order = PM.TERRAIN_ORDER.slice().reverse();
    for (const mode of order) {
      const layer = provider.tileLayers[mode];
      if (!layer) continue;
      const item = document.createElement('div');
      item.className = 'layer-item';
      item.dataset.mode = mode;
      item.innerHTML = `
        <div class="layer-item-head">
          <label class="layer-name">
            <input type="checkbox" class="terrain-toggle" ${PM.state.layerVisible[mode] ? 'checked' : ''}/>
            <span>${layer.label}</span>
          </label>
        </div>
        <div class="layer-desc">${layer.description}</div>
        <div class="opacity-row">
          <span class="small muted">opacity</span>
          <input type="range" class="terrain-opacity" min="0" max="100"
                 value="${Math.round(PM.state.layerOpacity[mode] * 100)}"/>
          <span class="opacity-val mono">${Math.round(PM.state.layerOpacity[mode] * 100)}%</span>
        </div>`;

      item.querySelector('.terrain-toggle').addEventListener('change', (e) => {
        PM.map.setTerrainVisible(mode, e.target.checked);
        PM.status && PM.status.setMode(PM.state.currentMode);
      });
      const range = item.querySelector('.terrain-opacity');
      const valEl = item.querySelector('.opacity-val');
      range.addEventListener('input', (e) => {
        const v = parseInt(e.target.value, 10) / 100;
        PM.map.setTerrainOpacity(mode, v);
        valEl.textContent = `${e.target.value}%`;
      });
      host.appendChild(item);
    }

    // ---- online fallback toggle ----
    const fb = document.getElementById('toggle-online-fallback');
    fb.checked = PM.state.onlineFallback;
    fb.onchange = (e) => PM.map.setOnlineFallback(e.target.checked);

    // ---- future layers (scaffolded, disabled extension points) ----
    const fhost = document.getElementById('future-layers');
    if (!fhost.dataset.built) {
      for (const fl of PM.FUTURE_LAYERS) {
        const row = document.createElement('div');
        row.className = 'future-item';
        row.title = 'Add data to enable — see DEVELOPER.md / ProspectorMap.addVectorLayer()';
        row.innerHTML = `<span>${fl.label}</span><span class="pill">soon</span>`;
        fhost.appendChild(row);
      }
      fhost.dataset.built = '1';
    }
  }

  // Re-sync checkboxes/sliders after programmatic changes (keyboard shortcuts).
  function refresh() {
    const host = document.getElementById('terrain-layers');
    if (!host) return;
    host.querySelectorAll('.layer-item').forEach((item) => {
      const mode = item.dataset.mode;
      const cb = item.querySelector('.terrain-toggle');
      if (cb) cb.checked = !!PM.state.layerVisible[mode];
    });
  }

  function toggle() {
    document.getElementById('layer-panel').classList.toggle('hidden');
  }

  PM.layers = { build, refresh, toggle };
})();
