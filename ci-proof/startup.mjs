// #243: start of the backend and of a job, before/after, with the installed app's own Python.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { APP, RES, PY, WIN, WORK, check, say, end, snapshot, changed, isUp, wait, median, launch, fs, path, execFileSync, spawnSync } from './lib.mjs';
const { pythonCacheEnv, clearPythonCache } = createRequire(import.meta.url)('../electron/python-cache.js');

const userData = path.join(WORK, 'données démarrage');
const cache = path.join(userData, 'pycache');
const NEW = path.join(RES, 'backend');
// The same backend with main's Python files, kept outside the app.
const OLD = path.join(WORK, 'backend-avant');
fs.cpSync(NEW, OLD, { recursive: true });
for (const f of fs.readdirSync(OLD).filter((f) => f.endsWith('.py')))
  fs.writeFileSync(path.join(OLD, f), execFileSync('git', ['show', `origin/main:${f}`], { maxBuffer: 1e8 }));

const base = { ...process.env, OPENSHORTS_WHISPER_WORKER: '0', OPENSHORTS_OUTPUT_DIR: path.join(WORK, 'o'), OPENSHORTS_UPLOAD_DIR: path.join(WORK, 'u') };
const before = { ...base, PYTHONDONTWRITEBYTECODE: '1' };
const after = { ...base, ...pythonCacheEnv({ userData, version: '9.9.9', resources: RES }) };
const backend = async (cwd, env, port) => {
  const t = Date.now();
  const p = spawn(PY, ['-m', 'uvicorn', 'app:app', '--host', '127.0.0.1', '--port', String(port)], { cwd, env, stdio: 'ignore', windowsHide: true });
  while (!(await isUp(`http://127.0.0.1:${port}/api/config`))) {
    if (p.exitCode !== null || Date.now() - t > 120000) throw new Error('backend did not start: ' + p.exitCode);
    await wait(20);
  }
  const s = (Date.now() - t) / 1000;
  const gone = new Promise((r) => p.once('exit', r));
  p.kill('SIGKILL');
  await gone;
  return s;
};
const py = (cwd, env, code) => {
  const t = Date.now();
  const r = spawnSync(PY, ['-c', code], { cwd, env, encoding: 'utf8' });
  if (r.status) throw new Error(r.stderr);
  return (Date.now() - t) / 1000;
};
const LIBS = 'import mediapipe; from ultralytics import YOLO; import faster_whisper';

const start = snapshot(APP);
let port = 8100;
await backend(OLD, before, port++); // fill the disk cache for both
py(OLD, before, 'import main;' + LIBS);
const rows = [];
const three = async (f) => { const a = []; for (let i = 0; i < 3; i++) a.push(await f()); return a; };
const f1 = (a) => a.map((x) => x.toFixed(2)).join(' / ');
for (const [name, run] of [
  ['Backend answers', (cwd, env) => backend(cwd, env, port++)],
  ['Job start (import main.py)', (cwd, env) => py(cwd, env, 'import main')],
  ['Same plus Google library', (cwd, env) => py(cwd, env, 'import main; from google import genai')],
  ['Video and speech libraries', (cwd, env) => py(cwd, env, LIBS)],
]) {
  const old = await three(() => run(OLD, before));
  clearPythonCache({ userData });
  check('cache cleared', !fs.existsSync(cache));
  const cold = await run(NEW, after);
  const warm = await three(() => run(NEW, after));
  rows.push([name, f1(old), cold.toFixed(2), f1(warm)]);
  check(name + ' is faster once saved', median(warm) < median(old));
}
say(`\n### #243 start times (${process.platform} ${process.arch}), seconds\n| | Before (3 runs) | First run | After (3 runs) |\n|---|---|---|---|`);
for (const r of rows) say(`| ${r.join(' | ')} |`);

// What ended up on disk, and whether every module that loaded could be saved.
clearPythonCache({ userData });
const loaded = JSON.parse(spawnSync(PY, ['-c', `import app, main; ${LIBS}; from google import genai
import sys, json; print(json.dumps([m.__file__ for m in list(sys.modules.values()) if (getattr(m,'__file__',None) or '').endswith('.py') and getattr(m,'__cached__',None)]))`], { cwd: NEW, env: after, encoding: 'utf8' }).stdout.trim().split('\n').pop());
const saved = snapshot(cache);
const mb = [...saved.values()].reduce((n, v) => n + +v.split(':')[0], 0) / 1e6;
say(`\nSaved files: ${saved.size} (${mb.toFixed(0)} MB) for ${loaded.length} loaded modules; longest saved path ${Math.max(...[...saved.keys()].map((k) => k.length))} characters`);
check('almost everything could be saved', saved.size > loaded.length * 0.9, `${saved.size}/${loaded.length}`);

// Killed again and again while the cache is being written: it must still start.
clearPythonCache({ userData });
for (const ms of [150, 300, 500, 800, 1200]) {
  const p = spawn(PY, ['-c', 'import app, main'], { cwd: NEW, env: after, stdio: 'ignore' });
  await wait(ms);
  p.kill('SIGKILL');
  await wait(100);
}
check('starts after being killed five times mid-write', (await backend(NEW, after, port++)) > 0);
// Two at once on an empty cache, as when a job starts right after the app.
clearPythonCache({ userData });
check('two starts at once on an empty cache', (await Promise.all([backend(NEW, after, port++), backend(NEW, after, port++)])).length === 2);
let diff = changed(start, snapshot(APP));
check('nothing written inside the installed app', diff.length === 0, diff.slice(0, 3).join());

// The real installed app: first start, then again.
const appData = path.join(WORK, 'Profil Zoë 日本');
fs.mkdirSync(path.join(appData, 'pycache', '0.0.1', 'vieux'), { recursive: true });
const opens = [];
for (let i = 0; i < 3; i++) {
  const a = await launch(appData);
  opens.push(a.opened);
  check(`app start ${i + 1} shows the page`, (await a.page.title()).length > 0, a.opened.toFixed(2) + ' s');
  await a.close();
}
const kept = fs.readdirSync(path.join(appData, 'pycache'));
check('cache of another version removed, own one kept', kept.length === 1 && kept[0] !== '0.0.1', kept.join());
say(`Installed app, start to window: ${f1(opens)} s`);
diff = changed(start, snapshot(APP));
check('nothing written inside the installed app after real starts', diff.length === 0, diff.slice(0, 3).join());
if (!WIN) check('macOS signature still valid', spawnSync('codesign', ['--verify', '--deep', '--strict', APP]).status === 0);
end();
