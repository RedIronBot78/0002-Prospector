/*
 * synth-dem.js — synthesize small DEM GeoTIFFs in memory for offline tests.
 * elevFn(nativeX, nativeY) returns metres (native = UTM metres or lng/lat).
 */
'use strict';

const { writeArrayBuffer } = require('geotiff');

async function makeDem({ width, height, originX, originY, res, epsg, geographic = false, elevFn }) {
  const data = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      // pixel-center native coordinates (row 0 = north/top edge)
      const x = originX + (col + 0.5) * res;
      const y = originY - (row + 0.5) * res;
      data[row * width + col] = elevFn(x, y);
    }
  }
  const meta = {
    width,
    height,
    ModelPixelScale: [res, res, 0],
    ModelTiepoint: [0, 0, 0, originX, originY, 0],
    SampleFormat: [3],
    BitsPerSample: [32],
    GTModelTypeGeoKey: geographic ? 2 : 1,
    GTRasterTypeGeoKey: 1,
  };
  if (geographic) meta.GeographicTypeGeoKey = epsg;
  else meta.ProjectedCSTypeGeoKey = epsg;
  const ab = await writeArrayBuffer(data, meta);
  return Buffer.from(ab);
}

/** 10 m UTM-12N plane: elevation linear in easting/northing (exactly
 *  reproducible through bilinear sampling). Covers ~5.1 km near Prescott. */
function utmPlane() {
  return {
    width: 512,
    height: 512,
    originX: 370000,
    originY: 3790000,
    res: 10,
    epsg: 26912,
    geographic: false,
    elevFn: (x, y) => 1000 + 0.01 * (x - 370000) + 0.005 * (y - 3785000),
  };
}

/** ~10 m geographic (NAD83) plane over the same general area. */
function geoPlane() {
  return {
    width: 512,
    height: 512,
    originX: -112.42,
    originY: 34.28,
    res: 0.0001, // ≈ 9-11 m
    epsg: 4269,
    geographic: true,
    elevFn: (lng, lat) => 800 + 5000 * (lng + 112.42) + 8000 * (34.28 - lat),
  };
}

module.exports = { makeDem, utmPlane, geoPlane };
