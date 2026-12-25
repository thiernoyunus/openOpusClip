// Shared bits for proving the packaged app on Windows and macOS runners.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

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

/** Starts the installed app the way a user does and hands back its window. */
export async function launch(userData, env = {}) {
  const { _electron } = await import('playwright');
  const t = Date.now();
  const app = await _electron.launch({
    executablePath: EXE, args: ['--user-data-dir=' + userData], timeout: 120000,
    env: { ...process.env, OPENSHORTS_WHISPER_WORKER: '0', ...env },
  });
  let log = '';
  app.process().stdout.on('data', (d) => (log += d));
  app.process().stderr.on('data', (d) => (log += d));
  const page = await app.firstWindow({ timeout: 120000 });
  const opened = (Date.now() - t) / 1000;
  await page.waitForLoadState();
  return {
    app, page, opened, log: () => log,
    async close() {
      await Promise.race([app.close(), wait(20000)]);
      for (let i = 0; i < 100 && ((await isUp('http://127.0.0.1:8000/api/config')) || (await isUp('http://127.0.0.1:3100/health'))); i++) await wait(200);
    },
  };
}
export const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
export { fs, path, os, execFileSync, spawnSync };
