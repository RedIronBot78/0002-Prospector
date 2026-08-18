/*
 * main.js — Electron main process entry point.
 * =============================================================================
 * Responsibilities:
 *   - Register the privileged ptiles:// scheme BEFORE app ready.
 *   - Verify the userData path is writable (clear native dialog if not).
 *   - Initialize logger, prospector.db, and the tiles/ directory.
 *   - Register the ptiles:// protocol handler and all IPC handlers.
 *   - Create the BrowserWindow (dark background floor — never a white flash).
 * ============================================================================
 */
'use strict';

const { app, BrowserWindow, protocol, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');

const log = require('./logger');
const db = require('./db');
const mbtiles = require('./mbtiles');
const tileProtocol = require('./tile-protocol');
const terrainManager = require('./terrain-manager');
const terrainElevation = require('./terrain-elevation');
const ipc = require('./ipc');

let mainWindow = null;

// ---------------------------------------------------------------------------
// 1. Register the custom scheme as privileged. MUST run before app `ready`.
//    standard+secure+supportFetchAPI lets MapLibre fetch tiles over ptiles://
//    with normal fetch semantics and no mixed-content / CSP friction.
// ---------------------------------------------------------------------------
protocol.registerSchemesAsPrivileged([
  {
    scheme: tileProtocol.SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

// Single-instance lock so two windows don't fight over the SQLite files.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.whenReady().then(onReady).catch((e) => fatal('Startup failed', e));
}

function userDataWritable() {
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-test');
    fs.writeFileSync(probe, String(Date.now()));
    fs.unlinkSync(probe);
    return true;
  } catch (e) {
    return e;
  }
}

function onReady() {
  const userData = app.getPath('userData');

  // Detect an unwritable userData path and show a clear native error.
  const writable = userDataWritable();
  if (writable !== true) {
    dialog.showErrorBox(
      'ProspectorMap — cannot start',
      'The application data folder is not writable:\n\n' +
        userData +
        '\n\nProspectorMap stores its map cache and settings there. ' +
        'Please check folder permissions or free disk space, then relaunch.\n\n' +
        'Details: ' +
        (writable && writable.message ? writable.message : 'unknown error')
    );
    app.quit();
    return;
  }

  // Initialize storage subsystems.
  log.init(userData);
  log.info('userData = ' + userData);
  try {
    db.init(userData);
    mbtiles.init(path.join(userData, 'tiles'));
    terrainManager.init(userData);
  } catch (e) {
    fatal('Failed to initialize local storage', e);
    return;
  }

  // One-time migration: hillshade used to be cached as pre-rendered image
  // tiles. Terrain now comes from source elevation data, so the old cache is
  // dead weight — reclaim the disk.
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      const legacy = path.join(userData, 'tiles', 'usgs-hillshade.mbtiles' + suffix);
      if (fs.existsSync(legacy)) {
        fs.rmSync(legacy, { force: true });
        log.info('[migrate] removed legacy pre-rendered hillshade cache ' + legacy);
      }
    }
  } catch (e) {
    log.warn('[migrate] legacy hillshade cleanup failed', e);
  }

  // Register the ptiles:// handler (after ready). Never throws to the map.
  protocol.handle(tileProtocol.SCHEME, (request) => tileProtocol.handle(request));

  // Register all IPC channels.
  ipc.register(() => mainWindow);

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0d0d0d', // dark floor — no white flash, ever
    show: false,
    title: 'ProspectorMap',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload needs require() for ipcRenderer bridge
      spellcheck: false,
    },
  });

  // Show only once content is painted, to avoid any flash of unstyled/blank.
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    // Smoke-test hook: when PM_SMOKE is set, auto-quit after the UI paints so a
    // launch can be verified non-interactively. No effect in normal use.
    if (process.env.PM_SMOKE) {
      setTimeout(async () => {
        if (process.env.PM_SMOKE_CAPTURE) {
          try {
            if (process.env.PM_SMOKE_JS) {
              const res = await mainWindow.webContents.executeJavaScript(process.env.PM_SMOKE_JS);
              log.info('[smoke] JS result: ' + JSON.stringify(res));
              // let tiles fetch + the compositor repaint before grabbing a frame
              await new Promise((r) => setTimeout(r, Number(process.env.PM_SMOKE_JS_DELAY || 2500)));
            }
            const img = await mainWindow.webContents.capturePage();
            fs.writeFileSync(process.env.PM_SMOKE_CAPTURE, img.toPNG());
            log.info('[smoke] captured page -> ' + process.env.PM_SMOKE_CAPTURE);
          } catch (e) {
            log.error('[smoke] capture failed', e);
          }
        }
        log.info('[smoke] UI painted; auto-quitting');
        app.quit();
      }, Number(process.env.PM_SMOKE_MS || 7000));
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Open external links (e.g. data attributions) in the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    log.error('[main] renderer process gone', details);
  });

  // Surface renderer console warnings/errors into the app log (helps support
  // and diagnostics; the renderer otherwise has no file access).
  mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2) {
      log.warn(`[renderer] ${message} (${sourceId}:${line})`);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function fatal(title, err) {
  try {
    log.error('[main] FATAL: ' + title, err);
  } catch (_) {
    /* ignore */
  }
  try {
    dialog.showErrorBox('ProspectorMap — ' + title, (err && err.stack) || String(err));
  } catch (_) {
    /* ignore */
  }
  app.quit();
}

app.on('window-all-closed', () => {
  // Standard: quit on all platforms except macOS.
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  try {
    terrainElevation.closeAll();
    mbtiles.closeAll();
    db.close();
  } catch (_) {
    /* ignore */
  }
});

process.on('uncaughtException', (e) => log.error('[main] uncaughtException', e));
process.on('unhandledRejection', (e) => log.error('[main] unhandledRejection', e));
