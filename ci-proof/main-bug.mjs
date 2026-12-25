// Not one of the three PRs: does a job ever start on Windows with main's own backend files and settings?
import { WORK, RES, say, end, service, wait, fs, path, execFileSync } from './lib.mjs';
const dir = path.join(WORK, 'backend-main');
await fs.promises.cp(path.join(RES, 'backend'), dir, { recursive: true });
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.py'))) fs.writeFileSync(path.join(dir, f), execFileSync('git', ['show', `origin/main:${f}`], { maxBuffer: 1e8 }));
for (const [name, env] of [['as it is on main', { PYTHONUTF8: '' }], ['with PYTHONUTF8=1', { PYTHONUTF8: '1' }]]) {
  let result;
  try {
    // The speech worker on, as in the real app.
    const a = await service('backend', path.join(WORK, 'main-' + (env.PYTHONUTF8 || 0)), { OPENSHORTS_WHISPER_WORKER: '1', ...env }, dir);
    const b = new FormData();
    b.append('file', new Blob([Buffer.alloc(1e5)]), 'x.mp4');
    b.append('acknowledged', 'true');
    const { job_id } = await (await fetch('http://127.0.0.1:8000/api/process', { method: 'POST', headers: { 'X-Gemini-Key': 'x' }, body: b })).json();
    for (let i = 0; i < 30; i++) {
      result = (await (await fetch('http://127.0.0.1:8000/api/status/' + job_id)).json()).status;
      if (result !== 'queued') break;
      await wait(1000);
    }
    console.log(a.log().split('\n').filter((l) => /UnicodeEncode|Queue Worker/.test(l)).slice(0, 6).join('\n'));
    await a.close();
  } catch (e) { result = e.message; }
  say(`Backend of main, ${name}: job is "${result}" after at most 30 s`);
}
end();
