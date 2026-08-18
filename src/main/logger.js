/*
 * logger.js — append-only event/error log.
 * -----------------------------------------------------------------------------
 * Writes to <userData>/prospectormap.log. Never throws to its caller; a logging
 * failure must not be able to crash the app.
 */
'use strict';

const fs = require('fs');
const path = require('path');

let logPath = null;
let stream = null;

function init(userDataPath) {
  try {
    logPath = path.join(userDataPath, 'prospectormap.log');
    stream = fs.createWriteStream(logPath, { flags: 'a' });
    write('info', `--- ProspectorMap session started ${new Date().toISOString()} ---`);
  } catch (e) {
    // As a last resort fall back to console; logging must never be fatal.
    // eslint-disable-next-line no-console
    console.error('[logger] failed to initialize log file:', e);
  }
}

function write(level, message, extra) {
  const line =
    `${new Date().toISOString()} [${level.toUpperCase()}] ${message}` +
    (extra !== undefined ? ` ${safeStringify(extra)}` : '') +
    '\n';
  try {
    if (stream) stream.write(line);
    else process.stdout.write(line);
  } catch (_) {
    /* swallow */
  }
}

function safeStringify(v) {
  try {
    if (v instanceof Error) return `${v.message} ${v.stack || ''}`;
    return typeof v === 'string' ? v : JSON.stringify(v);
  } catch (_) {
    return String(v);
  }
}

module.exports = {
  init,
  getLogPath: () => logPath,
  info: (m, e) => write('info', m, e),
  warn: (m, e) => write('warn', m, e),
  error: (m, e) => write('error', m, e),
  debug: (m, e) => write('debug', m, e),
};
