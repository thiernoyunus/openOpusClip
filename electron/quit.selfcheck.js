// Quitting must let the page save its last edit before the backend is stopped.
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');

const windows = [];
// What the page answers when asked whether it can close: false means unsaved.
let pageAnswers = () => true;
class FakeWindow extends EventEmitter {
  constructor() {
    super();
    this.webContents = Object.assign(new EventEmitter(), {
      executeJavaScript: async () => pageAnswers(),
      setWindowOpenHandler() {},
    });
    windows.push(this);
  }
  isDestroyed() { return false; }
  loadURL() {}
  static getAllWindows() { return windows; }
}

let quits = 0;
let backendUp = false;
const prompts = [];
const app = Object.assign(new EventEmitter(), {
  isPackaged: false,
  getPath: () => '/tmp/openopusclip-quit-selfcheck',
  getVersion: () => 'selfcheck',
  quit() { quits += 1; },
  requestSingleInstanceLock: () => true,
  setName() {},
  whenReady: async () => {},
});
const child = () => Object.assign(new EventEmitter(), {
  stdout: new EventEmitter(), stderr: new EventEmitter(), pid: undefined,
});
const children = [];

const fakes = {
  electron: {
    app,
    BrowserWindow: FakeWindow,
    dialog: { showErrorBox() {}, showMessageBox: async (_win, options) => { prompts.push(options); return { response: 0 }; } },
    ipcMain: { handle() {} },
    Menu: { buildFromTemplate: (items) => items, setApplicationMenu() {} },
  },
  'electron-updater': { autoUpdater: new EventEmitter() },
  './telemetry': { createTelemetry: () => ({ capture: async () => true, shutdown: async () => {} }) },
  fs: { ...require('node:fs'), existsSync: () => true, mkdirSync() {} },
  child_process: { spawn: () => { children.push(child()); return children.at(-1); } },
  http: {
    get(_url, _options, onResponse) {
      setImmediate(() => onResponse({ resume() {}, statusCode: backendUp ? 200 : 503 }));
      return new EventEmitter();
    },
    request: (_url, _options, onResponse) => Object.assign(new EventEmitter(), {
      setTimeout() {},
      end() {
        const response = Object.assign(new EventEmitter(), { resume() {}, statusCode: 200 });
        onResponse(response);
        setImmediate(() => response.emit('end'));
      },
    }),
  },
};
const originalLoad = Module._load;
Module._load = function patchedLoad(request, ...rest) {
  return fakes[request] || originalLoad.call(this, request, ...rest);
};
process.resourcesPath = '/tmp/openopusclip-quit-selfcheck/resources';
require('./main');
Module._load = originalLoad;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const requestQuit = () => {
  let prevented = false;
  app.emit('before-quit', { preventDefault() { prevented = true; } });
  return prevented;
};

async function main() {
  await sleep(50);
  assert.equal(children.length, 2);
  app.emit('activate'); // a click on the dock icon while the backend starts
  backendUp = true;
  await sleep(1200);
  assert.equal(windows.length, 1, 'startup must open exactly one window');

  // A reload is refused through the same event as a close; it must not quit.
  const { webContents } = windows[0];
  webContents.emit('will-prevent-unload', { preventDefault() { assert.fail('unsaved edits were dropped'); } });
  assert.equal(quits, 0);
  windows[0].emit('close');
  webContents.emit('will-prevent-unload', { preventDefault() { assert.fail('unsaved edits were dropped'); } });
  assert.equal(quits, 1, 'closing with an unsaved edit must go through the normal quit');

  // A save that keeps failing: the person decides, and staying cancels the quit.
  pageAnswers = () => false;
  assert.equal(requestQuit(), true);
  await sleep(5500);
  assert.equal(prompts.length, 1);
  assert.equal(quits, 1, 'choosing to stay must keep the app open');

  // A save that succeeds on the third look.
  let asked = 0;
  pageAnswers = () => { asked += 1; return asked >= 3; };
  assert.equal(requestQuit(), true, 'the quit must be possible again after staying');
  await sleep(50);
  assert.equal(requestQuit(), true, 'a second quit must not skip the running save');
  assert.equal(quits, 1);
  await sleep(1000);
  assert.equal(asked, 3);
  assert.equal(prompts.length, 1);
  assert.equal(quits, 2);
  assert.equal(requestQuit(), false, 'the final quit must go through');
  let forced = false;
  webContents.emit('will-prevent-unload', { preventDefault() { forced = true; } });
  assert.equal(forced, true, 'once quitting, the page can no longer hold the window open');
  console.log('quit self-check passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
