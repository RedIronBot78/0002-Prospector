/*
 * png-read.js — minimal PNG reader for tests (filter-0 RGB, as our encoder
 * writes). Decodes a terrarium tile back to elevations for verification.
 */
'use strict';

const zlib = require('zlib');
const assert = require('assert');

function readPng(buf) {
  assert.ok(buf[0] === 0x89 && buf[1] === 0x50, 'not a PNG');
  let off = 8;
  let w = 0;
  let h = 0;
  let channels = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      assert.strictEqual(data[8], 8, 'bit depth 8');
      channels = data[9] === 2 ? 3 : data[9] === 6 ? 4 : 0;
      assert.ok(channels, 'RGB or RGBA only');
    } else if (type === 'IDAT') idat.push(data);
    off += 12 + len;
    if (type === 'IEND') break;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const px = Buffer.alloc(w * h * channels);
  for (let y = 0; y < h; y++) {
    assert.strictEqual(raw[y * (stride + 1)], 0, 'filter byte 0');
    raw.copy(px, y * stride, y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
  }
  return { w, h, channels, px };
}

/** Elevation (m) at pixel (x, y) of a terrarium-encoded tile buffer. */
function terrariumAt(png, x, y) {
  const i = (y * png.w + x) * png.channels;
  return png.px[i] * 256 + png.px[i + 1] + png.px[i + 2] / 256 - 32768;
}

module.exports = { readPng, terrariumAt };
