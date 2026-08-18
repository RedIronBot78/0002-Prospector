/*
 * run-all.js — runs every offline test with the right runtime:
 *   plain Node        → tile-coords, terrain-catalog, terrain-downloader
 *   Electron-as-Node  → terrain-processor (needs better-sqlite3's Electron ABI)
 *
 * The live end-to-end acquisition test (test/terrain-smoke.js) is NOT run here
 * because it downloads real USGS data; run it explicitly when wanted:
 *   node_modules/.bin/electron test/terrain-smoke.js
 */
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const root = path.resolve(__dirname, '..');
const electron = require('electron'); // resolves to the binary path under Node

const suites = [
  { cmd: process.execPath, args: [path.join(root, 'test', 'tile-coords.test.js')] },
  { cmd: process.execPath, args: [path.join(root, 'test', 'terrain-catalog.test.js')] },
  { cmd: process.execPath, args: [path.join(root, 'test', 'terrain-downloader.test.js')] },
  {
    cmd: electron,
    args: [path.join(root, 'test', 'terrain-processor.test.js')],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  },
];

let failed = 0;
for (const s of suites) {
  const name = path.basename(s.args[0]);
  console.log(`\n=== ${name} ===`);
  const res = spawnSync(s.cmd, s.args, {
    stdio: 'inherit',
    env: { ...process.env, ...(s.env || {}) },
  });
  if (res.status !== 0) {
    failed++;
    console.error(`*** ${name} FAILED (exit ${res.status})`);
  }
}

if (failed) {
  console.error(`\n${failed} suite(s) failed.`);
  process.exit(1);
}
console.log('\nAll test suites passed.');
