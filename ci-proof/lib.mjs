// Shared bits for proving the packaged app on Windows and macOS runners.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const { pythonCacheEnv } = createRequire(import.meta.url)('../electron/python-cache.js');

export const WIN = process.platform === 'win32';
export const APP = process.env.PROOF_APP; // install folder (.app on macOS)
export const EXE = WIN ? path.join(APP, 'openOpusClip.exe') : path.join(APP, 'Contents/MacOS/openOpusClip');
export const RES = path.join(APP, WIN ? 'resources' : 'Contents/Resources', 'stage');
export const PY = WIN ? path.join(RES, 'python/python.exe') : path.join(RES, 'python/bin/python3');
export const bin = (n) => path.join(RES, 'bin', n + (WIN ? '.exe' : ''));
export const WORK = process.env.PROOF_WORK; // has spaces and non-English letters
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha = (f) => {
  const h = crypto.createHash('sha256'), b = Buffer.alloc(8 << 20), fd = fs.openSync(f, 'r');
  for (let n; (n = fs.readSync(fd, b)); ) h.update(b.subarray(0, n));
  fs.closeSync(fd);
  return h.digest('hex');
};
let failed = 0;
export const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`);
  if (!ok) failed++;
};
export const say = (line) => {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + '\n');
};
export const end = () => { console.log(failed ? `${failed} FAILED` : 'ALL PASSED'); process.exit(failed ? 1 : 0); };
/** Every file with size and date, to show that nothing inside the app changed. */
export const snapshot = (root) => {
  const out = new Map();
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { const s = fs.lstatSync(p); out.set(p, s.size + ':' + s.mtimeMs); }
    }
  })(root);
  return out;
};
export const changed = (a, b) => [
  ...[...b].filter(([k, v]) => a.get(k) !== v).map(([k]) => k),
  ...[...a.keys()].filter((k) => !b.has(k)),
];
export const isUp = async (url) => { try { return (await fetch(url, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };

const portFree = async (url) => { for (let i = 0; i < 100 && (await isUp(url)); i++) await wait(200); };
const stop = async (p) => {
  const gone = p.exitCode !== null || p.signalCode ? null : new Promise((r) => p.once('exit', r));
  if (WIN) spawnSync('taskkill', ['/T', '/F', '/PID', String(p.pid)]);
  else { try { process.kill(-p.pid, 'SIGKILL'); } catch { p.kill('SIGKILL'); } }
  await gone;
};
/** One of the installed app's two services, started with the command and settings electron/main.js uses. */
export async function service(kind, data, env = {}, cwd) {
  for (const d of ['output', 'uploads', 'hf-cache', 'bin']) fs.mkdirSync(path.join(data, d), { recursive: true });
  const chrome = path.join(RES, 'chrome-headless-shell');
  const shell = path.join(chrome, fs.readdirSync(chrome).find((n) => n.startsWith('chrome-headless-shell-')), 'chrome-headless-shell' + (WIN ? '.exe' : ''));
  const s = kind === 'backend'
    ? { url: 'http://127.0.0.1:8000/api/config', cmd: PY, args: ['-m', 'uvicorn', 'app:app', '--host', '127.0.0.1', '--port', '8000'], cwd: path.join(RES, 'backend'), env: {
        PATH: [path.join(RES, 'bin'), path.join(data, 'bin'), process.env.PATH].join(path.delimiter),
        ...pythonCacheEnv({ userData: data, version: '9.9.9', resources: RES }),
        OPENSHORTS_OUTPUT_DIR: path.join(data, 'output'), OPENSHORTS_UPLOAD_DIR: path.join(data, 'uploads'), HF_HOME: path.join(data, 'hf-cache'),
        RENDER_SERVICE_URL: 'http://127.0.0.1:3100', OPENSHORTS_WHISPER_WORKER: '0', PYTHONUTF8: '1' } }
    : { url: 'http://127.0.0.1:3100/health', cmd: EXE, args: [path.join(RES, 'render-service', 'dist', 'server.js')], cwd: path.join(RES, 'render-service'), env: {
        ELECTRON_RUN_AS_NODE: '1', PORT: '3100', OUTPUT_DIR: path.join(data, 'output'),
        REMOTION_PREBUILT_BUNDLE: path.join(RES, 'remotion-bundle'), REMOTION_BROWSER_EXECUTABLE: shell } };
  const p = spawn(s.cmd, s.args, { cwd: cwd || s.cwd, env: { ...process.env, ...s.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !WIN });
  let log = '';
  p.stdout.on('data', (d) => (log += d));
  p.stderr.on('data', (d) => (log += d));
  for (const t = Date.now(); !(await isUp(s.url)); await wait(50)) {
    if (p.exitCode !== null || Date.now() - t > 180000) { console.log(log.slice(-5000)); await stop(p); throw new Error(`${kind} did not start: ${p.exitCode}`); }
  }
  return { log: () => log, async close() { await stop(p); await portFree(s.url); } };
}
export const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
export { fs, path, os, execFileSync, spawn, spawnSync, stop };
