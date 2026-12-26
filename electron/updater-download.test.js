// Run with: node --test electron/updater-download.test.js
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const { test } = require('node:test');

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('only one update attempt runs, and failures appear after its progress window closes', async () => {
  let menu;
  let offerResolve;
  let rejectDownload;
  let checks = 0;
  let downloads = 0;
  const errors = [];
  const captured = [];
  const huds = [];
  const parent = { getBounds: () => ({ x: 0, y: 0, width: 900 }), setProgressBar() {} };
  class FakeWindow extends EventEmitter {
    constructor() { super(); this.webContents = { executeJavaScript: async () => {} }; huds.push(this); }
    isDestroyed() { return !!this.destroyed; }
    loadURL() {}
    setPosition() {}
    show() {}
    close() { this.closeCalls = (this.closeCalls || 0) + 1; }
    finishClose() { this.destroyed = true; this.emit('closed'); }
    static getAllWindows() { return [parent]; }
  }
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: false, getPath: () => '/tmp/update-test', getVersion: () => '1.0.24',
    quit() {}, requestSingleInstanceLock: () => true, setName() {}, whenReady: async () => {} });
  const autoUpdater = new EventEmitter();
  Object.assign(autoUpdater, { checkForUpdates() { checks++; return Promise.resolve(); },
    downloadUpdate() { downloads++; return new Promise((_resolve, reject) => { rejectDownload = reject; }); } });
  const originalLoad = Module._load;
  const originalResources = process.resourcesPath;
  process.resourcesPath = '/tmp/update-test/resources';
  const realFs = require('node:fs');
  Module._load = function(request, parentModule, isMain) {
    if (request === 'electron') return { app, BrowserWindow: FakeWindow,
      dialog: { showMessageBox: () => new Promise((resolve) => { offerResolve = resolve; }),
        showErrorBox: (title, message) => errors.push({ title, message }) },
      ipcMain: { handle() {} }, Menu: { buildFromTemplate: (items) => items, setApplicationMenu: (items) => { menu = items; } } };
    if (request === 'electron-updater') return { autoUpdater };
    if (request === './telemetry') return { createTelemetry: () => ({ capture: (...args) => captured.push(args), getContext() {}, shutdown: async () => {} }) };
    if (request === 'fs') return { ...realFs, existsSync: () => true };
    if (request === 'http') return { get: () => Object.assign(new EventEmitter(), { setTimeout() {} }) };
    return originalLoad.call(this, request, parentModule, isMain);
  };
  try { require('./main'); } finally { Module._load = originalLoad; process.resourcesPath = originalResources; }
  await tick();
  const check = menu.flatMap((item) => item.submenu || []).find((item) => item.label === 'Check for Updates…').click;

  autoUpdater.emit('update-available', { version: 'next' });
  autoUpdater.emit('update-available', { version: 'next' });
  check();
  assert.equal(checks, 0);
  offerResolve({ response: 0 });
  await tick();
  assert.equal(downloads, 1);
  assert.equal(huds.length, 1);
  autoUpdater.emit('update-available', { version: 'next' });
  check();
  assert.equal(checks, 0);
  assert.equal(huds.length, 1);

  const failure = Object.assign(new Error('download failed'), { code: 'ENOENT' });
  autoUpdater.emit('error', failure);
  rejectDownload(failure);
  await tick();
  assert.equal(huds[0].closeCalls, 1);
  assert.equal(errors.length, 0, 'the error must wait until the progress window has closed');
  check();
  assert.equal(checks, 0);
  huds[0].finishClose();
  await tick();
  assert.equal(errors.length, 1);
  assert.match(errors[0].title, /could not be downloaded/);
  assert.match(errors[0].message, /Check for Updates again/);
  assert.match(errors[0].message, /github.com\/thiernoyunus\/openOpusClip\/releases/);
  assert.equal(captured.filter(([event]) => event === 'desktop_updater_failed').length, 1);
  check();
  assert.equal(checks, 1, 'a new check is allowed after the error is dismissed');

  autoUpdater.emit('error', new Error('offline'));
  await tick();
  assert.equal(errors.length, 2, 'a check the person asked for must say that it failed');
  assert.match(errors[1].title, /Could not check for updates/);
});
