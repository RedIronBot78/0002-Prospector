/* =============================================================================
 * layers.js — the Layers panel: terrain views, reference layers, future stubs.
 * ========================================================================== */
'use strict';

(function () {
  async function build() {
    const provider = PM.state.providers.find((p) => p.id === PM.state.activeProviderId);
    if (!provider) return;
    const t = PM.state.terrain;

    // ---- terrain views (all driven by the local elevation dataset) ----
    const thost = document.getElementById('terrain-views');
    thost.innerHTML = `
      <div class="layer-item" id="terrain-hillshade-item">
        <div class="layer-item-head">
          <label class="layer-name">
            <input type="checkbox" id="tg-hillshade" ${t.hillshade ? 'checked' : ''}/>
            <span>Hillshade</span>
          </label>
        </div>
        <div class="layer-desc">GPU-shaded relief computed from your downloaded elevation data.</div>
        <div class="opacity-row">
          <span class="small muted">intensity</span>
          <input type="range" id="tg-hillshade-intensity" min="10" max="100"
                 value="${Math.round(t.hillshadeIntensity * 100)}"/>
          <span class="opacity-val mono" id="tg-hillshade-val">${Math.round(t.hillshadeIntensity * 100)}%</span>
        </div>
      </div>
      <label class="toggle-row">
        <span class="toggle-label">3D terrain
          <span class="hint">tilt with right-click drag · needs downloaded terrain</span>
        </span>
        <input type="checkbox" id="tg-3d" ${t.threeD ? 'checked' : ''}/>
      </label>
      <label class="toggle-row">
        <span class="toggle-label">Online relief preview
          <span class="hint">pre-rendered USGS relief where you have no terrain yet</span>
        </span>
        <input type="checkbox" id="tg-preview" ${t.preview ? 'checked' : ''}/>
      </label>
      <div id="terrain-summary" class="terrain-summary"></div>`;

    thost.querySelector('#tg-hillshade').addEventListener('change', (e) => {
      PM.map.setTerrainHillshade(e.target.checked);
      PM.status && PM.status.setMode(PM.state.currentMode);
    });
    const intensity = thost.querySelector('#tg-hillshade-intensity');
    intensity.addEventListener('input', (e) => {
      const v = parseInt(e.target.value, 10) / 100;
      PM.map.setHillshadeIntensity(v);
      thost.querySelector('#tg-hillshade-val').textContent = `${e.target.value}%`;
    });
    thost.querySelector('#tg-3d').addEventListener('change', (e) => PM.map.set3D(e.target.checked));
    thost.querySelector('#tg-preview').addEventListener('change', (e) =>
      PM.map.setPreviewRelief(e.target.checked)
    );

    refreshTerrainSummary();

    // ---- reference layers (from provider config) ----
    const rhost = document.getElementById('reference-layers');
    rhost.innerHTML = '';
    const order = PM.REFERENCE_ORDER.slice().reverse(); // topo above imagery in panel
    for (const id of order) {
      const layer = provider.referenceLayers[id];
      if (!layer) continue;
      const st = PM.state.reference[id];
      const item = document.createElement('div');
      item.className = 'layer-item';
      item.dataset.layer = id;
      item.innerHTML = `
        <div class="layer-item-head">
          <label class="layer-name">
            <input type="checkbox" class="ref-toggle" ${st.on ? 'checked' : ''}/>
            <span>${layer.label}</span>
          </label>
        </div>
        <div class="layer-desc">${layer.description}</div>
        <div class="opacity-row">
          <span class="small muted">opacity</span>
          <input type="range" class="ref-opacity" min="0" max="100"
                 value="${Math.round(st.opacity * 100)}"/>
          <span class="opacity-val mono">${Math.round(st.opacity * 100)}%</span>
        </div>`;
      item.querySelector('.ref-toggle').addEventListener('change', (e) => {
        PM.map.setReferenceVisible(id, e.target.checked);
        PM.status && PM.status.setMode(PM.state.currentMode);
      });
      const range = item.querySelector('.ref-opacity');
      const valEl = item.querySelector('.opacity-val');
      range.addEventListener('input', (e) => {
        PM.map.setReferenceOpacity(id, parseInt(e.target.value, 10) / 100);
        valEl.textContent = `${e.target.value}%`;
      });
      rhost.appendChild(item);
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

  // What terrain does the user actually have? (shown inside the panel)
  async function refreshTerrainSummary() {
    const el = document.getElementById('terrain-summary');
    if (!el) return;
    try {
      const s = await window.ProspectorAPI.getTerrainStatus();
      if (!s.areas.length) {
        el.innerHTML = `No terrain downloaded yet — <a href="#" id="terrain-get-link">get terrain for an area</a>.`;
        const link = el.querySelector('#terrain-get-link');
        if (link)
          link.addEventListener('click', (e) => {
            e.preventDefault();
            PM.download.open('terrain');
          });
      } else {
        const best = Math.min(...s.areas.map((a) => a.resolutionM));
        el.textContent =
          `${s.areas.length} area${s.areas.length === 1 ? '' : 's'} · best ${best} m` +
          `${s.areas.some((a) => a.lidarDerived) ? ' lidar' : ''} · ` +
          `${PM.fmt.bytes(s.demBytes)} terrain tiles`;
      }
    } catch (_) {
      el.textContent = '';
    }
  }

  // Re-sync checkboxes after programmatic changes (keyboard shortcuts).
  function refresh() {
    const hs = document.getElementById('tg-hillshade');
    if (hs) hs.checked = !!PM.state.terrain.hillshade;
    const td = document.getElementById('tg-3d');
    if (td) td.checked = !!PM.state.terrain.threeD;
    document.querySelectorAll('#reference-layers .layer-item').forEach((item) => {
      const id = item.dataset.layer;
      const cb = item.querySelector('.ref-toggle');
      if (cb && PM.state.reference[id]) cb.checked = !!PM.state.reference[id].on;
    });
  }

  function toggle() {
    document.getElementById('layer-panel').classList.toggle('hidden');
  }

  PM.layers = { build, refresh, toggle, refreshTerrainSummary };
})();
