/* =============================================================================
 * map.js — MapLibre setup, terrain + reference layers, public extension API.
 * =============================================================================
 * Layer model (see constants.js PM.LAYERS for the authoritative z-order):
 *
 *   REFERENCE (topo, imagery): a PAIR of raster layers each —
 *     remote-<id>  online live tiles (fallback, lowest priority)
 *     local-<id>   cached tiles via the offline ptiles:// protocol (on top)
 *
 *   TERRAIN: one raster-dem source (ptiles://terrain-dem, terrarium-encoded,
 *     built locally from downloaded USGS elevation data) drives BOTH the GPU
 *     hillshade layer and 3D terrain — different views of the same ground.
 *     A live pre-rendered relief raster ('preview-relief') sits underneath as
 *     an online-only stand-in for areas without local terrain.
 *
 * Because ptiles:// returns 204 on a miss, uncached areas fall through to the
 * online layers when connected, and stay dark offline — never a broken tile.
 * ========================================================================== */
'use strict';

(function () {
  let map = null;

  const TERRAIN_SRC = 'src-terrain-dem';
  const TERRAIN_EXAGGERATION = 1.15;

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
      maxZoom: 17, // z17 ≈ 1 m/px at mid-latitudes — matches 1 m lidar DEMs
      maxPitch: 75,
      dragRotate: true, // right-click / ctrl-drag rotates & pitches into 3D
      pitchWithRotate: true,
      attributionControl: false,
      fadeDuration: 80,
    });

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
  // Reference layers: cached-local over live-remote raster pairs.
  // ---------------------------------------------------------------------------
  function addReferenceLayers(provider) {
    for (const id of PM.REFERENCE_ORDER) {
      const layer = provider.referenceLayers[id];
      if (!layer) continue;

      const remoteSrc = `src-remote-${id}`;
      const localSrc = `src-local-${id}`;

      if (!map.getSource(remoteSrc)) {
        map.addSource(remoteSrc, {
          type: 'raster',
          tiles: [layer.urlTemplate],
          tileSize: 256,
          minzoom: layer.minZoom || 0,
          maxzoom: layer.maxZoom || 16,
        });
      }
      if (!map.getSource(localSrc)) {
        map.addSource(localSrc, {
          type: 'raster',
          tiles: [`ptiles://${provider.id}-${id}/{z}/{x}/{y}`],
          tileSize: 256,
          minzoom: 0,
          maxzoom: layer.maxZoom || 16,
        });
      }

      const st = PM.state.reference[id];
      const visible = !!(st && st.on);
      const opacity = st ? st.opacity : 1;

      map.addLayer({
        id: `remote-${id}`,
        type: 'raster',
        source: remoteSrc,
        layout: { visibility: visible && PM.state.onlineFallback ? 'visible' : 'none' },
        paint: { 'raster-opacity': opacity, 'raster-fade-duration': 120 },
      });
      map.addLayer({
        id: `local-${id}`,
        type: 'raster',
        source: localSrc,
        layout: { visibility: visible ? 'visible' : 'none' },
        paint: { 'raster-opacity': opacity, 'raster-fade-duration': 120 },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Terrain: preview relief (online) under local raster-dem hillshade.
  //
  // The raster-dem source is only created when local terrain actually exists,
  // and is bounded to the ground we hold. Requesting DEM tiles we don't have is
  // not harmless: MapLibre would need a miss response for each, and a bounded
  // source simply never asks. refreshTerrainSource() rebuilds it after an
  // acquisition so newly-downloaded ground appears immediately.
  // ---------------------------------------------------------------------------
  function unionBounds(areas) {
    if (!areas || !areas.length) return null;
    return areas.reduce(
      (acc, a) =>
        acc
          ? {
              west: Math.min(acc.west, a.bbox.west),
              south: Math.min(acc.south, a.bbox.south),
              east: Math.max(acc.east, a.bbox.east),
              north: Math.max(acc.north, a.bbox.north),
            }
          : { ...a.bbox },
      null
    );
  }

  function buildTerrainSource(status) {
    const b = unionBounds(status && status.areas);
    if (!b) return false;

    const t = PM.state.terrain;
    map.addSource(TERRAIN_SRC, {
      type: 'raster-dem',
      tiles: ['ptiles://terrain-dem/{z}/{x}/{y}'],
      tileSize: 256,
      encoding: 'terrarium',
      minzoom: PM.TERRAIN_MIN_ZOOM,
      maxzoom: 17,
      bounds: [b.west, b.south, b.east, b.north],
    });
    map.addLayer(
      {
        id: PM.LAYERS.TERRAIN_HILLSHADE,
        type: 'hillshade',
        source: TERRAIN_SRC,
        layout: { visibility: t.hillshade ? 'visible' : 'none' },
        paint: {
          'hillshade-exaggeration': t.hillshadeIntensity,
          'hillshade-shadow-color': '#000000',
          'hillshade-highlight-color': '#ffffff',
          'hillshade-accent-color': '#000000',
        },
      },
      map.getLayer(PM.VECTOR_ANCHOR) ? PM.VECTOR_ANCHOR : undefined
    );
    return true;
  }

  // Rebuild the terrain source/layer against current holdings.
  async function refreshTerrainSource() {
    const status = await window.ProspectorAPI.getTerrainStatus();
    const was3D = PM.state.terrain.threeD;
    if (was3D) map.setTerrain(null); // release the source before removing it
    if (map.getLayer(PM.LAYERS.TERRAIN_HILLSHADE)) map.removeLayer(PM.LAYERS.TERRAIN_HILLSHADE);
    if (map.getSource(TERRAIN_SRC)) map.removeSource(TERRAIN_SRC);
    const built = buildTerrainSource(status);
    if (built && was3D) {
      map.setTerrain({ source: TERRAIN_SRC, exaggeration: TERRAIN_EXAGGERATION });
    } else if (!built) {
      PM.state.terrain.threeD = false;
    }
    return built;
  }

  function addTerrainLayers(provider, terrainStatus) {
    const t = PM.state.terrain;

    if (provider.terrainPreviewUrlTemplate && !map.getSource('src-preview-relief')) {
      map.addSource('src-preview-relief', {
        type: 'raster',
        tiles: [provider.terrainPreviewUrlTemplate],
        tileSize: 256,
        minzoom: 0,
        maxzoom: 16,
      });
      map.addLayer({
        id: PM.LAYERS.PREVIEW_RELIEF,
        type: 'raster',
        source: 'src-preview-relief',
        layout: { visibility: t.preview ? 'visible' : 'none' },
        paint: { 'raster-opacity': 1, 'raster-fade-duration': 120 },
      });
    }

    /* -------------------------------------------------------------------------
     * LAYER EXTENSION POINT — vector-overlay anchor.
     * An invisible placeholder layer named PM.LAYERS.WAYPOINTS marks the top of
     * the terrain stack. Extension modules call
     *   window.ProspectorMap.addVectorLayer(id, geojson, style)
     * which inserts BEFORE this anchor, so overlays land above terrain but below
     * user waypoints — without any module editing core files. See DEVELOPER.md.
     * ----------------------------------------------------------------------- */
    if (!map.getSource('src-user-features')) {
      map.addSource('src-user-features', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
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

    // Finally the DEM source itself (inserted below the waypoint anchor).
    buildTerrainSource(terrainStatus);
  }

  // ---- terrain view controls ----------------------------------------------
  function setTerrainHillshade(on) {
    PM.state.terrain.hillshade = on;
    if (map.getLayer(PM.LAYERS.TERRAIN_HILLSHADE)) {
      map.setLayoutProperty(PM.LAYERS.TERRAIN_HILLSHADE, 'visibility', on ? 'visible' : 'none');
    }
    if (on) PM.state.currentMode = 'terrain';
  }

  function setHillshadeIntensity(v) {
    PM.state.terrain.hillshadeIntensity = v;
    if (map.getLayer(PM.LAYERS.TERRAIN_HILLSHADE)) {
      map.setPaintProperty(PM.LAYERS.TERRAIN_HILLSHADE, 'hillshade-exaggeration', v);
    }
  }

  function setPreviewRelief(on) {
    PM.state.terrain.preview = on;
    if (map.getLayer(PM.LAYERS.PREVIEW_RELIEF)) {
      map.setLayoutProperty(PM.LAYERS.PREVIEW_RELIEF, 'visibility', on ? 'visible' : 'none');
    }
  }

  function set3D(on) {
    // 3D needs the local elevation source; without downloaded terrain there is
    // nothing to drape the camera over.
    if (on && !map.getSource(TERRAIN_SRC)) {
      PM.state.terrain.threeD = false;
      if (PM.status) PM.status.toast('Download terrain for this area first');
      return false;
    }
    PM.state.terrain.threeD = on;
    if (on) {
      map.setTerrain({ source: TERRAIN_SRC, exaggeration: TERRAIN_EXAGGERATION });
      if (map.getPitch() < 30) map.easeTo({ pitch: 55, duration: 600 });
    } else {
      map.setTerrain(null);
      map.easeTo({ pitch: 0, duration: 400 });
    }
    return on;
  }

  // ---- reference view controls --------------------------------------------
  function setReferenceVisible(id, visible) {
    if (!PM.state.reference[id]) return;
    PM.state.reference[id].on = visible;
    if (map.getLayer(`local-${id}`))
      map.setLayoutProperty(`local-${id}`, 'visibility', visible ? 'visible' : 'none');
    if (map.getLayer(`remote-${id}`))
      map.setLayoutProperty(
        `remote-${id}`,
        'visibility',
        visible && PM.state.onlineFallback ? 'visible' : 'none'
      );
    if (visible) PM.state.currentMode = id;
  }

  function setReferenceOpacity(id, value) {
    if (!PM.state.reference[id]) return;
    PM.state.reference[id].opacity = value;
    for (const layerId of [`local-${id}`, `remote-${id}`]) {
      if (map.getLayer(layerId)) map.setPaintProperty(layerId, 'raster-opacity', value);
    }
  }

  function setOnlineFallback(enabled) {
    PM.state.onlineFallback = enabled;
    for (const id of PM.REFERENCE_ORDER) {
      if (map.getLayer(`remote-${id}`)) {
        const visible = enabled && PM.state.reference[id].on;
        map.setLayoutProperty(`remote-${id}`, 'visibility', visible ? 'visible' : 'none');
      }
    }
  }

  // Cycle the headline view: terrain -> topo -> imagery.
  function cycleMode() {
    const order = ['terrain', 'topo', 'imagery'];
    const next = order[(order.indexOf(PM.state.currentMode) + 1) % order.length];
    setTerrainHillshade(next === 'terrain');
    setPreviewRelief(next === 'terrain' ? PM.state.terrain.preview : false);
    for (const id of PM.REFERENCE_ORDER) setReferenceVisible(id, next === id);
    PM.state.currentMode = next;
    if (PM.layers && PM.layers.refresh) PM.layers.refresh();
    return next;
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

  function getBounds() {
    const b = map.getBounds();
    return { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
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
            : lyr.type === 'hillshade'
            ? 'hillshade-exaggeration'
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

      getCurrentBounds: getBounds,

      setTerrain3D: set3D,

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
    addReferenceLayers,
    addTerrainLayers,
    refreshTerrainSource,
    setTerrainHillshade,
    setHillshadeIntensity,
    setPreviewRelief,
    set3D,
    setReferenceVisible,
    setReferenceOpacity,
    setOnlineFallback,
    cycleMode,
    resetNorthPitch,
    resetToRegion,
    getBounds,
  };
})();
