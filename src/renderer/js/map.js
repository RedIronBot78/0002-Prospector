/* =============================================================================
 * map.js — MapLibre setup, terrain raster layers, and the public extension API.
 * =============================================================================
 * Layer model (see constants.js PM.LAYERS for the authoritative z-order):
 *   For each terrain mode we add a PAIR of raster layers:
 *     remote-<mode>  online live tiles (fallback, lowest priority)
 *     local-<mode>   cached tiles via the offline ptiles:// protocol (on top)
 *   Because the local protocol returns 204 on a miss, uncached areas fall
 *   through to the remote layer when the online fallback is enabled, and are
 *   simply blank when offline — the map never shows a broken tile.
 * ========================================================================== */
'use strict';

(function () {
  let map = null;

  // Minimal inline dark style — just a dark background. All real layers are
  // added at runtime. Guarantees we never flash a white/blank map.
  function baseStyle() {
    return {
      version: 8,
      name: 'prospector-dark',
      sources: {},
      layers: [
        {
          id: PM.LAYERS.BACKGROUND,
          type: 'background',
          paint: { 'background-color': '#0d0d0d' },
        },
      ],
    };
  }

  function init(region) {
    const center = (region && region.defaultCenter) || [-111.9, 34.5];
    const zoom = (region && region.defaultZoom) || 7;

    map = new maplibregl.Map({
      container: 'map',
      style: baseStyle(),
      center,
      zoom,
      minZoom: 5,
      maxZoom: 16,
      maxPitch: 75,
      dragRotate: true, // right-click / ctrl-drag rotates & pitches into 3D
      pitchWithRotate: true,
      attributionControl: false,
      fadeDuration: 80,
    });

    // Controls — kept to the corners so the map stays the hero.
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'imperial' }), 'bottom-left');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
    map.addControl(
      new maplibregl.AttributionControl({
        compact: true,
        customAttribution:
          'Terrain & imagery: USGS / The National Map · Geocoding: © OpenStreetMap',
      }),
      'bottom-right'
    );

    PM.map.instance = map;

    return new Promise((resolve) => {
      map.on('load', () => {
        buildExtensionApi();
        resolve(map);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Build the local+remote raster layer pairs from provider config.
  // ---------------------------------------------------------------------------
  function addTerrainLayers(provider) {
    const providerId = provider.id;

    for (const mode of PM.TERRAIN_ORDER) {
      const layer = provider.tileLayers[mode];
      if (!layer) continue;

      const remoteSrc = `src-remote-${mode}`;
      const localSrc = `src-local-${mode}`;
      const remoteId = `remote-${mode}`;
      const localId = `local-${mode}`;

      // Remote (online) fallback source — uses the provider URL template
      // directly; {z}/{y}/{x} order is honored by MapLibre token replacement.
      if (!map.getSource(remoteSrc)) {
        map.addSource(remoteSrc, {
          type: 'raster',
          tiles: [layer.urlTemplate],
          tileSize: 256,
          minzoom: layer.minZoom || 0,
          maxzoom: layer.maxZoom || 16,
          attribution: '',
        });
      }
      // Local (offline) source — served from our privileged ptiles:// protocol.
      if (!map.getSource(localSrc)) {
        map.addSource(localSrc, {
          type: 'raster',
          tiles: [`ptiles://${providerId}-${mode}/{z}/{x}/{y}`],
          tileSize: 256,
          minzoom: 0,
          maxzoom: layer.maxZoom || 16,
        });
      }

      const visible = !!PM.state.layerVisible[mode];
      const opacity = PM.state.layerOpacity[mode];

      if (!map.getLayer(remoteId)) {
        map.addLayer({
          id: remoteId,
          type: 'raster',
          source: remoteSrc,
          layout: { visibility: visible && PM.state.onlineFallback ? 'visible' : 'none' },
          paint: { 'raster-opacity': opacity, 'raster-fade-duration': 120 },
        });
      }
      if (!map.getLayer(localId)) {
        map.addLayer({
          id: localId,
          type: 'raster',
          source: localSrc,
          layout: { visibility: visible ? 'visible' : 'none' },
          paint: { 'raster-opacity': opacity, 'raster-fade-duration': 120 },
        });
      }
    }

    /* -------------------------------------------------------------------------
     * LAYER EXTENSION POINT — vector-overlay anchor.
     * We add an invisible placeholder layer named PM.LAYERS.WAYPOINTS at the top
     * of the terrain stack. Extension modules call
     *   window.ProspectorMap.addVectorLayer(id, geojson, style)
     * which inserts BEFORE this anchor, so overlays land above terrain but below
     * user waypoints — without any module editing core files. See DEVELOPER.md.
     * ----------------------------------------------------------------------- */
    if (!map.getSource('src-user-features')) {
      map.addSource('src-user-features', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
    }
    if (!map.getLayer(PM.LAYERS.WAYPOINTS)) {
      map.addLayer({
        id: PM.LAYERS.WAYPOINTS,
        type: 'circle',
        source: 'src-user-features',
        paint: {
          'circle-radius': 5,
          'circle-color': '#c8a84b',
          'circle-stroke-color': '#1a1400',
          'circle-stroke-width': 2,
        },
      });
    }
  }

  // ---- terrain visibility / opacity (used by the layer panel) --------------
  function setTerrainVisible(mode, visible) {
    PM.state.layerVisible[mode] = visible;
    const localId = `local-${mode}`;
    const remoteId = `remote-${mode}`;
    if (map.getLayer(localId))
      map.setLayoutProperty(localId, 'visibility', visible ? 'visible' : 'none');
    if (map.getLayer(remoteId))
      map.setLayoutProperty(
        remoteId,
        'visibility',
        visible && PM.state.onlineFallback ? 'visible' : 'none'
      );
    if (visible) PM.state.currentMode = mode;
  }

  function setTerrainOpacity(mode, value) {
    PM.state.layerOpacity[mode] = value;
    for (const id of [`local-${mode}`, `remote-${mode}`]) {
      if (map.getLayer(id)) map.setPaintProperty(id, 'raster-opacity', value);
    }
  }

  function setOnlineFallback(enabled) {
    PM.state.onlineFallback = enabled;
    for (const mode of PM.TERRAIN_ORDER) {
      const remoteId = `remote-${mode}`;
      if (map.getLayer(remoteId)) {
        const visible = enabled && PM.state.layerVisible[mode];
        map.setLayoutProperty(remoteId, 'visibility', visible ? 'visible' : 'none');
      }
    }
  }

  // Cycle the single "headline" mode (exclusive): hillshade -> topo -> imagery.
  function cycleMode() {
    const order = PM.TERRAIN_ORDER.slice().reverse(); // hillshade, topo, imagery
    const idx = order.indexOf(PM.state.currentMode);
    const next = order[(idx + 1) % order.length];
    for (const mode of PM.TERRAIN_ORDER) setTerrainVisible(mode, mode === next);
    PM.state.currentMode = next;
    if (PM.layers && PM.layers.refresh) PM.layers.refresh();
    return next;
  }

  function toggleMode(mode) {
    setTerrainVisible(mode, !PM.state.layerVisible[mode]);
    if (PM.layers && PM.layers.refresh) PM.layers.refresh();
  }

  // ---- camera helpers ------------------------------------------------------
  function resetNorthPitch() {
    map.easeTo({ bearing: 0, pitch: 0, duration: 400 });
  }
  function resetToRegion() {
    const r = PM.state.activeRegion;
    if (!r) return;
    map.easeTo({
      center: r.defaultCenter,
      zoom: r.defaultZoom,
      bearing: 0,
      pitch: 0,
      duration: 600,
    });
  }

  // ===========================================================================
  // PUBLIC EXTENSION API — window.ProspectorMap
  // Documented surface for future modules (claims, waypoints, imports). Adding
  // features goes through THIS object; core files stay untouched.
  // ===========================================================================
  function buildExtensionApi() {
    window.ProspectorMap = {
      instance: map,
      LAYERS: PM.LAYERS,

      /**
       * Add a GeoJSON vector layer above terrain (below user waypoints by
       * default). `style` is { type, paint, layout } where type is one of
       * 'fill' | 'line' | 'circle' | 'symbol'.
       */
      addVectorLayer(id, geojson, style = {}, beforeId) {
        const srcId = `${id}-src`;
        if (map.getSource(srcId)) map.removeSource(srcId);
        map.addSource(srcId, { type: 'geojson', data: geojson });
        const type = style.type || 'line';
        const layer = { id, type, source: srcId };
        if (style.paint) layer.paint = style.paint;
        if (style.layout) layer.layout = style.layout;
        const anchor =
          beforeId || (map.getLayer(PM.VECTOR_ANCHOR) ? PM.VECTOR_ANCHOR : undefined);
        map.addLayer(layer, anchor);
        return id;
      },

      removeLayer(id) {
        if (map.getLayer(id)) map.removeLayer(id);
        const srcId = `${id}-src`;
        if (map.getSource(srcId)) map.removeSource(srcId);
      },

      setLayerVisibility(id, visible) {
        if (map.getLayer(id))
          map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
      },

      setLayerOpacity(id, value) {
        const lyr = map.getLayer(id);
        if (!lyr) return;
        const prop =
          lyr.type === 'raster'
            ? 'raster-opacity'
            : lyr.type === 'fill'
            ? 'fill-opacity'
            : lyr.type === 'circle'
            ? 'circle-opacity'
            : lyr.type === 'symbol'
            ? 'icon-opacity'
            : 'line-opacity';
        map.setPaintProperty(id, prop, value);
      },

      flyTo(lngLat, zoom) {
        map.flyTo({ center: lngLat, zoom: zoom != null ? zoom : map.getZoom() });
      },

      getCurrentBounds() {
        const b = map.getBounds();
        return { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
      },

      enterDrawAreaMode() {
        if (PM.draw) PM.draw.enter();
      },
      exitDrawAreaMode() {
        if (PM.draw) PM.draw.exit();
      },
    };
  }

  // expose to other renderer modules
  PM.map = {
    instance: null,
    init,
    addTerrainLayers,
    setTerrainVisible,
    setTerrainOpacity,
    setOnlineFallback,
    cycleMode,
    toggleMode,
    resetNorthPitch,
    resetToRegion,
    getBounds: () => {
      const b = map.getBounds();
      return { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
    },
  };
})();
