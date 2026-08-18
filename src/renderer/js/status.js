/* =============================================================================
 * status.js — bottom status bar live readout + transient toasts.
 * Cursor lat/lng, elevation (debounced provider lookup), zoom, bearing, pitch,
 * and the active layer mode.
 * ========================================================================== */
'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  let map = null;
  let elevTimer = null;
  let lastElevKey = '';
  let toastTimer = null;

  function setMode(mode) {
    $('stat-mode').textContent = mode;
  }

  function toast(msg, ms = 2600) {
    const el = $('stat-toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  function updateCamera() {
    $('stat-zoom').textContent = map.getZoom().toFixed(2);
    $('stat-bearing').textContent = Math.round(((map.getBearing() % 360) + 360) % 360) + '°';
    $('stat-pitch').textContent = Math.round(map.getPitch()) + '°';
  }

  function onMouseMove(e) {
    const { lng, lat } = e.lngLat;
    $('stat-lat').textContent = PM.fmt.coord(lat);
    $('stat-lng').textContent = PM.fmt.coord(lng);

    // Debounced elevation lookup (provider-aware, ~300ms idle).
    clearTimeout(elevTimer);
    elevTimer = setTimeout(() => fetchElevation(lat, lng), 300);
  }

  function onMouseOut() {
    $('stat-lat').textContent = '--';
    $('stat-lng').textContent = '--';
    $('stat-elev').textContent = '--';
  }

  async function fetchElevation(lat, lng) {
    const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    if (key === lastElevKey) return;
    lastElevKey = key;
    try {
      const v = await window.ProspectorAPI.getElevation(lat, lng, PM.state.activeProviderId);
      // Guard against a stale response after the cursor moved on.
      if (key !== lastElevKey) return;
      $('stat-elev').textContent = v == null ? '--' : `${Math.round(v).toLocaleString()} ft`;
    } catch (_) {
      $('stat-elev').textContent = '--';
    }
  }

  function init() {
    map = PM.map.instance;
    map.on('mousemove', onMouseMove);
    map.getCanvas().addEventListener('mouseout', onMouseOut);
    map.on('move', updateCamera);
    map.on('rotate', updateCamera);
    map.on('pitch', updateCamera);
    map.on('zoom', updateCamera);
    updateCamera();
    setMode(PM.state.currentMode);
  }

  PM.status = { init, setMode, toast };
})();
