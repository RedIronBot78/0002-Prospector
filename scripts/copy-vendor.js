#!/usr/bin/env node
/*
 * copy-vendor.js
 * -----------------------------------------------------------------------------
 * Copies the MapLibre GL JS distribution out of node_modules into
 * src/renderer/vendor/ so the renderer can load it locally (never from a CDN).
 * Bundling locally keeps the app fully offline and avoids production CSP issues.
 *
 * Runs automatically on postinstall and before `start` / `dist`.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const srcDir = path.join(root, 'node_modules', 'maplibre-gl', 'dist');
const outDir = path.join(root, 'src', 'renderer', 'vendor');

const files = ['maplibre-gl.js', 'maplibre-gl.css'];

function main() {
  if (!fs.existsSync(srcDir)) {
    console.warn(
      '[copy-vendor] maplibre-gl not found in node_modules yet — skipping. ' +
        'It will be copied after `npm install` completes.'
    );
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of files) {
    const from = path.join(srcDir, f);
    const to = path.join(outDir, f);
    if (!fs.existsSync(from)) {
      console.warn(`[copy-vendor] missing ${from} — skipping`);
      continue;
    }
    fs.copyFileSync(from, to);
    console.log(`[copy-vendor] ${f} -> src/renderer/vendor/`);
  }
}

main();
