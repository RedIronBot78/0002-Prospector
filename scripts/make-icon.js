#!/usr/bin/env node
/*
 * make-icon.js
 * -----------------------------------------------------------------------------
 * Generates a placeholder application icon with ZERO external dependencies.
 *
 * Produces:
 *   build/icon.png  (256x256 RGBA, also handy for docs / Linux)
 *   build/icon.ico  (PNG-in-ICO container — valid for electron-builder on Win)
 *
 * The artwork is a simple field-tool mark: a dark rounded tile with a gold
 * topo-style chevron stack and a center pin — generic to all prospecting, not
 * tied to any single mineral. Replace build/icon.* with real art anytime; the
 * build only depends on the files existing.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 256;
const outDir = path.resolve(__dirname, '..', 'build');

// ---- palette (matches the app design tokens) ------------------------------
const BG = [13, 13, 13]; // #0d0d0d
const SURFACE = [36, 36, 36]; // #242424
const GOLD = [200, 168, 75]; // #c8a84b
const GOLD_HI = [212, 184, 102]; // #d4b866

// ---------------------------------------------------------------------------
// Pixel buffer helpers
// ---------------------------------------------------------------------------
function makeCanvas(w, h) {
  return { w, h, data: Buffer.alloc(w * h * 4, 0) };
}

function setPx(cv, x, y, [r, g, b], a = 255) {
  if (x < 0 || y < 0 || x >= cv.w || y >= cv.h) return;
  const i = (y * cv.w + x) * 4;
  // simple source-over alpha blend onto existing pixel
  const sa = a / 255;
  const da = cv.data[i + 3] / 255;
  const oa = sa + da * (1 - sa);
  if (oa === 0) return;
  for (let c = 0; c < 3; c++) {
    const sc = [r, g, b][c];
    const dc = cv.data[i + c];
    cv.data[i + c] = Math.round((sc * sa + dc * da * (1 - sa)) / oa);
  }
  cv.data[i + 3] = Math.round(oa * 255);
}

function fillRoundedRect(cv, x0, y0, x1, y1, radius, color) {
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      // rounded-corner test
      let inside = true;
      const corners = [
        [x0 + radius, y0 + radius],
        [x1 - radius, y0 + radius],
        [x0 + radius, y1 - radius],
        [x1 - radius, y1 - radius],
      ];
      if (x < x0 + radius && y < y0 + radius) inside = dist(x, y, corners[0]) <= radius;
      else if (x >= x1 - radius && y < y0 + radius) inside = dist(x, y, corners[1]) <= radius;
      else if (x < x0 + radius && y >= y1 - radius) inside = dist(x, y, corners[2]) <= radius;
      else if (x >= x1 - radius && y >= y1 - radius) inside = dist(x, y, corners[3]) <= radius;
      if (inside) setPx(cv, x, y, color);
    }
  }
}

function dist(x, y, [cx, cy]) {
  return Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
}

// Stroke a thick chevron (V opening downward) used to suggest topo contours.
function chevron(cv, cy, halfWidth, thickness, color) {
  const cx = SIZE / 2;
  for (let dx = -halfWidth; dx <= halfWidth; dx++) {
    const x = Math.round(cx + dx);
    const y = Math.round(cy + Math.abs(dx) * 0.55);
    for (let t = 0; t < thickness; t++) setPx(cv, x, y + t, color);
  }
}

function filledCircle(cv, cx, cy, r, color) {
  for (let y = cy - r; y <= cy + r; y++) {
    for (let x = cx - r; x <= cx + r; x++) {
      if (dist(x, y, [cx, cy]) <= r) setPx(cv, Math.round(x), Math.round(y), color);
    }
  }
}

// ---------------------------------------------------------------------------
// Compose the artwork
// ---------------------------------------------------------------------------
function draw() {
  const cv = makeCanvas(SIZE, SIZE);
  fillRoundedRect(cv, 8, 8, SIZE - 8, SIZE - 8, 44, SURFACE);
  fillRoundedRect(cv, 16, 16, SIZE - 16, SIZE - 16, 38, BG);

  // stacked contour chevrons
  chevron(cv, 96, 86, 7, GOLD);
  chevron(cv, 132, 86, 7, GOLD_HI);
  chevron(cv, 168, 86, 7, GOLD);

  // center locator pin
  filledCircle(cv, SIZE / 2, 118, 16, GOLD_HI);
  filledCircle(cv, SIZE / 2, 118, 7, BG);
  return cv;
}

// ---------------------------------------------------------------------------
// PNG encoder (RGBA, 8-bit, no filtering) — zlib for IDAT
// ---------------------------------------------------------------------------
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

function encodePng(cv) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(cv.w, 0);
  ihdr.writeUInt32BE(cv.h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // raw scanlines with filter byte 0
  const stride = cv.w * 4;
  const raw = Buffer.alloc((stride + 1) * cv.h);
  for (let y = 0; y < cv.h; y++) {
    raw[y * (stride + 1)] = 0;
    cv.data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// ICO container wrapping a single 256x256 PNG (Vista+ PNG-in-ICO)
// ---------------------------------------------------------------------------
function encodeIco(pngBuf) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = icon
  header.writeUInt16LE(1, 4); // image count

  const entry = Buffer.alloc(16);
  entry[0] = 0; // width 0 => 256
  entry[1] = 0; // height 0 => 256
  entry[2] = 0; // palette
  entry[3] = 0; // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(pngBuf.length, 8); // size
  entry.writeUInt32LE(6 + 16, 12); // offset

  return Buffer.concat([header, entry, pngBuf]);
}

function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const cv = draw();
  const png = encodePng(cv);
  fs.writeFileSync(path.join(outDir, 'icon.png'), png);
  fs.writeFileSync(path.join(outDir, 'icon.ico'), encodeIco(png));
  console.log('[make-icon] wrote build/icon.png and build/icon.ico');
}

main();
