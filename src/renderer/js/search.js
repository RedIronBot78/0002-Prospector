/* =============================================================================
 * search.js — top-bar location search.
 * Accepts either a "lat, lng" pair (fly straight there) or a place query
 * (routed through the provider's geocoder, results in a dropdown).
 * ========================================================================== */
'use strict';

(function () {
  const input = () => document.getElementById('search-input');
  const dd = () => document.getElementById('search-results');
  let debounceTimer = null;
  let lastResults = [];

  // Parse "34.5, -111.9" / "34.5 -111.9" -> {lat,lng} or null.
  function parseLatLng(text) {
    const m = text.trim().match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/);
    if (!m) return null;
    const lat = parseFloat(m[1]);
    const lng = parseFloat(m[2]);
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    return { lat, lng };
  }

  function hide() {
    dd().classList.add('hidden');
    dd().innerHTML = '';
  }

  function showEmpty(msg) {
    dd().innerHTML = `<div class="dropdown-empty">${msg}</div>`;
    dd().classList.remove('hidden');
  }

  function renderResults(results) {
    lastResults = results;
    if (!results.length) return showEmpty('No matches');
    dd().innerHTML = results
      .map(
        (r, i) =>
          `<div class="dropdown-item" data-i="${i}">${escapeHtml(r.name)}</div>`
      )
      .join('');
    dd().classList.remove('hidden');
    dd()
      .querySelectorAll('.dropdown-item')
      .forEach((el) =>
        el.addEventListener('click', () => {
          const r = results[parseInt(el.dataset.i, 10)];
          flyToResult(r);
        })
      );
  }

  function flyToResult(r) {
    window.ProspectorMap.flyTo([r.lon, r.lat], 12);
    hide();
    input().blur();
  }

  async function runQuery(text) {
    // 1) direct lat,lng
    const ll = parseLatLng(text);
    if (ll) {
      window.ProspectorMap.flyTo([ll.lng, ll.lat], 13);
      hide();
      return;
    }
    // 2) geocode
    if (text.trim().length < 3) return hide();
    showEmpty('Searching…');
    try {
      const results = await window.ProspectorAPI.searchLocation(text, PM.state.activeProviderId);
      renderResults(results || []);
    } catch (_) {
      showEmpty('Search unavailable');
    }
  }

  function init() {
    const el = input();
    el.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      const text = el.value;
      // lat,lng resolves live; place queries are debounced to be a good citizen.
      if (parseLatLng(text)) return;
      debounceTimer = setTimeout(() => runQuery(text), 450);
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        clearTimeout(debounceTimer);
        if (lastResults.length && !parseLatLng(el.value)) flyToResult(lastResults[0]);
        else runQuery(el.value);
      } else if (e.key === 'Escape') {
        hide();
        el.blur();
      }
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.search-wrap')) hide();
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  PM.search = { init };
})();
