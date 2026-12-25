// #252: hand-over of a big local file in the installed app.
import { WIN, WORK, check, say, end, launch, sha, wait, median, bin, fs, path, execFileSync, spawnSync } from './lib.mjs';

const D = path.join(WORK, 'Profil upload 日本');
const up = path.join(D, 'uploads');
const mk = (f, mb) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  spawnSync(process.execPath, ['-e', `const fs=require('fs'),c=require('crypto');const fd=fs.openSync(process.argv[1],'w');for(let i=0;i<${mb};i+=8)fs.writeSync(fd,c.randomBytes(8<<20));fs.fsyncSync(fd)`, f], { stdio: 'inherit' });
  return f;
};
const big = mk(path.join(WORK, "Épisode 日本 🎬 'n°1' & 100%.mp4"), 1024);
const a = await launch(D);
const { page } = a;
await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<input type=file id=zz>'));
const free = () => { const s = fs.statfsSync(D); return (s.bavail * s.bsize) / 1e6; };
const clear = () => { for (const n of fs.readdirSync(up)) fs.rmSync(path.join(up, n), { force: true }); };
const settle = async (id) => {
  for (let i = 0; i < 120; i++) {
    const s = await page.evaluate(async (id) => (await fetch('/api/status/' + id)).json(), id);
    if (!['queued', 'processing'].includes(s.status)) return s;
    await wait(500);
  }
  return { status: 'still running' };
};
const go = async (file, how) => {
  await page.setInputFiles('#zz', file);
  const f0 = free();
  const r = await page.evaluate(async (how) => {
    const f = document.getElementById('zz').files[0], t = performance.now();
    const token = how === 'upload' ? null : await window.openOpusFiles.handOver(f);
    const copied = performance.now() - t;
    const b = new FormData();
    b.append(token ? 'local_file' : 'file', token || f);
    b.append('acknowledged', 'true');
    const res = await fetch('/api/process', { method: 'POST', headers: { 'X-Gemini-Key': 'x' }, body: b });
    return { token: !!token, status: res.status, s: (performance.now() - t) / 1000, copied, job: (await res.json()).job_id };
  }, how);
  r.used = f0 - free();
  r.name = fs.readdirSync(up).find((n) => n.startsWith(r.job));
  return r;
};

const safe = await page.evaluate(async () => {
  const h = (x) => window.openOpusFiles.handOver(x).catch(() => 'refused');
  return {
    fake: await h(new File(['x'], '/etc/passwd')), path: await h('/etc/passwd'),
    noSecret: (await fetch('/api/local-file', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '/etc/passwd' }) })).status,
  };
});
check('page cannot name files itself', (safe.fake === null || safe.fake === 'refused') && safe.path === 'refused' && safe.noSecret === 403, JSON.stringify(safe));

const want = sha(big);
const t = { upload: [], copy: [] }, disk = { upload: [], copy: [] };
for (let i = 0; i < 3; i++) for (const how of ['upload', 'copy']) {
  const r = await go(big, how);
  check(`${how} ${i + 1}: accepted, right way, same bytes`, r.status === 200 && r.token === (how === 'copy') && sha(path.join(up, r.name)) === want, `${r.s.toFixed(2)} s, ${r.used.toFixed(0)} MB, ${r.name}`);
  t[how].push(r.s); disk[how].push(r.used);
  const s = await settle(r.job);
  if (!i) console.log('   job:', s.status, JSON.stringify(s.logs || s).slice(-600));
  await wait(500); clear();
}
check('original untouched', sha(big) === want);
check('copy is faster', median(t.copy) < median(t.upload));
say(`\n### #252 1 GB file, click to queued (${process.platform} ${process.arch})\n| | Before (upload) | After (hand-over) |\n|---|---|---|\n| Seconds, 3 runs | ${t.upload.map((x) => x.toFixed(2)).join(' / ')} | ${t.copy.map((x) => x.toFixed(2)).join(' / ')} |\n| Disk space taken afterwards, MB | ${disk.upload.map(Math.round).join(' / ')} | ${disk.copy.map(Math.round).join(' / ')} |`);

// Other places a file can come from.
const places = [];
if (WIN) {
  const small = mk(path.join(WORK, 'réseau', 'clip é 日本.mp4'), 16);
  places.push(['network path', '\\\\localhost\\' + small.replace(':', '$')]);
  execFileSync('subst', ['X:', path.dirname(small)]);
  places.push(['other drive letter', 'X:\\' + path.basename(small)]);
  const ro = mk(path.join(WORK, 'read only é.mp4'), 16);
  execFileSync('attrib', ['+R', ro]);
  places.push(['read-only file', ro]);
} else {
  execFileSync('hdiutil', ['create', '-size', '200m', '-fs', 'ExFAT', '-volname', 'DISQUE', '-attach', path.join(WORK, 'd.dmg')], { stdio: 'inherit' });
  places.push(['external drive (ExFAT)', mk('/Volumes/DISQUE/clip é 日本.mp4', 16)]);
  const lock = mk(path.join(WORK, 'verrouillé é.mp4'), 16);
  execFileSync('chflags', ['uchg', lock]);
  places.push(['file locked in Finder', lock]);
  places.push(['Downloads', mk(path.join(process.env.HOME, 'Downloads', 'clip é.mp4'), 16)]);
}
for (const [name, f] of places) {
  const r = await go(f, 'copy');
  const mine = path.join(up, r.name);
  check(name, r.token && r.status === 200 && sha(mine) === sha(f), `${r.s.toFixed(2)} s`);
  await settle(r.job); await wait(500);
  fs.rmSync(mine, { force: true });
  check(name + ': our copy can be deleted, original stays', !fs.existsSync(mine) && fs.existsSync(f));
}
// A file that disappears after it was picked.
const gone = mk(path.join(WORK, 'parti.mp4'), 8);
await page.setInputFiles('#zz', gone);
fs.rmSync(gone);
clear();
check('deleted after picking: no hand-over, nothing left', (await page.evaluate(() => window.openOpusFiles.handOver(document.getElementById('zz').files[0]))) === null && fs.readdirSync(up).length === 0);

// A real video: the job really starts on the copy.
const vid = path.join(WORK, 'vidéo réelle 日本.mp4');
execFileSync(bin('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=8', '-f', 'lavfi', '-i', 'sine=d=8', '-pix_fmt', 'yuv420p', vid]);
const r = await go(vid, 'copy');
const s = await settle(r.job);
const text = JSON.stringify(s);
console.log('   real video job:', s.status, text.slice(-1500));
check('job got past loading and read the copied video', r.token && !/ModuleNotFound|No such file|UnicodeEncode/.test(text) && /ranscri/.test(text));
await a.close();
end();
