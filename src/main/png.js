/*
 * png.js — minimal dependency-free PNG encoder (Node zlib for IDAT).
 * =============================================================================
 * Encodes 8-bit RGB or RGBA buffers with filter type 0. Used by the terrain
 * processor (terrarium raster-dem tiles are RGB PNGs) and the icon build
 * script. Deliberately tiny: we never need decoding, palettes, or interlace.
 * ============================================================================
 */
'use strict';

const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Encode a PNG.
 * @param {Uint8Array|Buffer} pixels  packed samples, length = w*h*channels
 * @param {number} width
 * @param {number} height
 * @param {object} [opts]  { channels: 3|4 (default 4), level: zlib level }
 * @returns {Buffer}
 */
function encodePng(pixels, width, height, opts = {}) {
  const channels = opts.channels || 4;
  const level = opts.level != null ? opts.level : 6;
  if (pixels.length !== width * height * channels) {
    throw new Error(
      `png: pixel buffer length ${pixels.length} != ${width}x${height}x${channels}`
    );
  }

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 3 ? 2 : 6; // color type: 2=RGB, 6=RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace

  // Raw scanlines, each prefixed with filter byte 0.
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  const src = Buffer.isBuffer(pixels) ? pixels : Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    src.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const idat = zlib.deflateSync(raw, { level });

  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

module.exports = { encodePng };
