// The whole installed app, started like a user does: does its window's page come up, and what does the app say?
import { EXE, WIN, WORK, check, say, end, isUp, wait, stop, fs, path, spawn, spawnSync } from './lib.mjs';
const data = path.join(WORK, 'Profil Zoë 日本');
fs.mkdirSync(path.join(data, 'pycache', '0.0.1', 'vieux'), { recursive: true });
const times = [];
// The real hand-over of a picked file: file field -> preload -> app -> backend.
async function handOver(url) {
  const ws = new WebSocket(url), waiting = new Map();
  await new Promise((r, no) => { ws.onopen = r; ws.onerror = no; });
  ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d); };
  let n = 0;
  const cdp = (method, params = {}) => new Promise((r) => { waiting.set(++n, (d) => r(d.result ?? d)); ws.send(JSON.stringify({ id: n, method, params })); });
  const run = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) console.log('   page error:', JSON.stringify(r.exceptionDetails).slice(0, 600));
    return r.exceptionDetails ? undefined : r.result?.value;
  };
  while ((await run('document.readyState')) !== 'complete' || !(await run('!!document.getElementById("root")?.children.length'))) await wait(100);
  const file = path.join(WORK, "Épisode 日本 🎬 'n°1' & 50%.mp4");
  fs.writeFileSync(file, Buffer.alloc(5e6, 'vidéo'));
  await run(`document.body.insertAdjacentHTML('beforeend', '<input type=file id=zz>')`);
  const { root } = await cdp('DOM.getDocument');
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: root.nodeId, selector: '#zz' });
  await cdp('DOM.setFileInputFiles', { nodeId, files: [file] });
  const r = await run(`(async () => {
    const h = (x) => window.openOpusFiles.handOver(x).catch(() => 'refused');
    const f = document.getElementById('zz').files[0], token = await h(f);
    const b = new FormData(); b.append('local_file', token); b.append('acknowledged', 'true');
    const res = await fetch('/api/process', { method: 'POST', headers: { 'X-Gemini-Key': 'x' }, body: b });
    return { name: f.name, token: typeof token === 'string' && token !== 'refused' && !token.includes('mp4'), status: res.status, job: (await res.json()).job_id,
      fake: await h(new File(['x'], '/etc/passwd')), path: await h('/etc/passwd'),
      noSecret: (await fetch('/api/local-file', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '/etc/passwd' }) })).status };
  })()`);
  const up = path.join(data, 'uploads'), mine = fs.readdirSync(up).find((x) => x.startsWith(r?.job));
  check('picked file handed over by the real app, same bytes', r?.token && r.status === 200 && mine && fs.readFileSync(path.join(up, mine)).equals(fs.readFileSync(file)), JSON.stringify(r) + ' ' + mine);
  check('page cannot name files itself', [null, 'refused'].includes(r?.fake) && r?.path === 'refused' && r?.noSecret === 403);
  ws.close();
}
for (let i = 0; i < 3; i++) {
  const t = Date.now();
  const p = spawn(EXE, ['--user-data-dir=' + data, '--remote-debugging-port=9333'], { stdio: ['ignore', 'pipe', 'pipe'], detached: !WIN, env: { ...process.env, OPENSHORTS_WHISPER_WORKER: '0' } });
  let log = '', page;
  p.stdout.on('data', (d) => (log += d));
  p.stderr.on('data', (d) => (log += d));
  while (!page && Date.now() - t < 100000 && p.exitCode === null) {
    page = await fetch('http://127.0.0.1:9333/json', { signal: AbortSignal.timeout(3000) }).then((r) => r.json()).then((l) => l.find((x) => x.url.startsWith('http://127.0.0.1:8000')), () => null);
    await wait(100);
  }
  times.push((Date.now() - t) / 1000);
  check(`start ${i + 1}: window open on the app's page`, !!page, times[i].toFixed(1) + ' s ' + (page?.title || ''));
  if (!page) {
    console.log('exit', p.exitCode, 'backend up', await isUp('http://127.0.0.1:8000/api/config'), 'renderer up', await isUp('http://127.0.0.1:3100/health'), '\n' + log.slice(-6000));
    if (WIN) console.log(spawnSync('tasklist', ['/v', '/fo', 'csv', '/fi', 'imagename eq openOpusClip.exe'], { encoding: 'utf8' }).stdout);
  }
  if (page && i === 2) await handOver(page.webSocketDebuggerUrl);
  await stop(p);
  if (!WIN) spawnSync('pkill', ['-f', EXE.slice(0, -'/MacOS/openOpusClip'.length)]);
  for (let k = 0; k < 100 && (await isUp('http://127.0.0.1:8000/api/config')); k++) await wait(200);
  if (!page) break;
}
const kept = fs.existsSync(path.join(data, 'pycache')) ? fs.readdirSync(path.join(data, 'pycache')) : [];
check('saved files of another version removed, own ones kept', kept.length === 1 && kept[0] !== '0.0.1', kept.join());
say(`Whole installed app, start to window: ${times.map((x) => x.toFixed(1)).join(' / ')} s`);
end();
