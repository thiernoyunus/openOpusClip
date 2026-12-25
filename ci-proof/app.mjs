// The whole installed app, started like a user does: does its window's page come up, and what does the app say?
import { EXE, WIN, WORK, check, say, end, isUp, wait, stop, fs, path, spawn, spawnSync } from './lib.mjs';
const data = path.join(WORK, 'Profil Zoë 日本');
fs.mkdirSync(path.join(data, 'pycache', '0.0.1', 'vieux'), { recursive: true });
const times = [];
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
  await stop(p);
  if (!WIN) spawnSync('pkill', ['-f', EXE.slice(0, -'/MacOS/openOpusClip'.length)]);
  for (let k = 0; k < 100 && (await isUp('http://127.0.0.1:8000/api/config')); k++) await wait(200);
  if (!page) break;
}
const kept = fs.existsSync(path.join(data, 'pycache')) ? fs.readdirSync(path.join(data, 'pycache')) : [];
check('saved files of another version removed, own ones kept', kept.length === 1 && kept[0] !== '0.0.1', kept.join());
say(`Whole installed app, start to window: ${times.map((x) => x.toFixed(1)).join(' / ')} s`);
end();
