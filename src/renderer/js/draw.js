/* =============================================================================
 * draw.js — "draw area" mode: drag a rectangle to define a download bbox.
 * This is the PRIMARY download entry point. On release we show the rectangle,
 * stash the bbox, and open the Download panel pre-filled with the drawn extent.
 * ========================================================================== */
'use strict';

(function () {
  let map = null;
  let active = false;
  let dragging = false;
  let start = null; // {lng,lat}

  const SRC = 'src-draw';
  const FILL = PM.LAYERS.DRAW_AREA + '-fill';
  const LINE = PM.LAYERS.DRAW_AREA;

  function ensureLayers() {
    if (!map.getSource(SRC)) {
      map.addSource(SRC, { type: 'geojson', data: emptyFC() });
      map.addLayer({
        id: FILL,
        type: 'fill',
        source: SRC,
        paint: { 'fill-color': '#c8a84b', 'fill-opacity': 0.12 },
      });
      map.addLayer({
        id: LINE,
        type: 'line',
        source: SRC,
        paint: { 'line-color': '#c8a84b', 'line-width': 1.6, 'line-dasharray': [2, 1] },
      });
    }
  }

  function emptyFC() {
    return { type: 'FeatureCollection', features: [] };
  }

  function rectFeature(a, b) {
    const w = Math.min(a.lng, b.lng);
    const e = Math.max(a.lng, b.lng);
    const s = Math.min(a.lat, b.lat);
    const n = Math.max(a.lat, b.lat);
    return {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]],
          },
        },
      ],
    };
  }

  function bboxFrom(a, b) {
    return {
      west: Math.min(a.lng, b.lng),
      east: Math.max(a.lng, b.lng),
      south: Math.min(a.lat, b.lat),
      north: Math.max(a.lat, b.lat),
    };
  }

  function enter() {
    if (!map) map = PM.map.instance;
    ensureLayers();
    active = true;
    PM.state.drawMode = true;
    document.getElementById('map').classList.add('draw-mode');
    map.dragPan.disable();
    map.getSource(SRC).setData(emptyFC());
    PM.status && PM.status.setMode('draw-area');
    PM.status && PM.status.toast('Draw a rectangle: drag on the map');
  }

  function exit(clear = true) {
    active = false;
    dragging = false;
    PM.state.drawMode = false;
    document.getElementById('map').classList.remove('draw-mode');
    if (map) {
      map.dragPan.enable();
      if (clear && map.getSource(SRC)) map.getSource(SRC).setData(emptyFC());
    }
    PM.status && PM.status.setMode(PM.state.currentMode);
  }

  function onMouseDown(e) {
    if (!active) return;
    dragging = true;
    start = e.lngLat;
  }
  function onMouseMove(e) {
    if (!active || !dragging) return;
    map.getSource(SRC).setData(rectFeature(start, e.lngLat));
  }
  function onMouseUp(e) {
    if (!active || !dragging) return;
    dragging = false;
    const bbox = bboxFrom(start, e.lngLat);
    // ignore accidental clicks (zero-area)
    if (Math.abs(bbox.east - bbox.west) < 1e-4 || Math.abs(bbox.north - bbox.south) < 1e-4) {
      map.getSource(SRC).setData(emptyFC());
      return;
    }
    PM.state.lastDrawnBbox = bbox;
    map.getSource(SRC).setData(rectFeature(start, e.lngLat));
    exit(false); // keep the rectangle visible
    if (PM.download) PM.download.openForDrawnArea(bbox);
  }

  function clearRect() {
    if (map && map.getSource(SRC)) map.getSource(SRC).setData(emptyFC());
  }

  function init() {
    map = PM.map.instance;
    map.on('mousedown', onMouseDown);
    map.on('mousemove', onMouseMove);
    map.on('mouseup', onMouseUp);
  }

  PM.draw = { init, enter, exit, clearRect, isActive: () => active };
})();
