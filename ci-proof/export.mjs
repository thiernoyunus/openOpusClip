// #261: the same clips exported by the installed app, old way and new way.
import { WIN, WORK, check, say, end, service, wait, bin, fs, path, os, execFileSync, spawnSync } from './lib.mjs';

const D = path.join(WORK, 'Profil export 日本');
const job = path.join(D, 'output', 'job');
fs.mkdirSync(job, { recursive: true });
const keep = path.resolve('ci-proof/out');
fs.mkdirSync(keep, { recursive: true });
const S = 20, FPS = 30, N = S * FPS;
execFileSync(bin('ffmpeg'), ['-v', 'error', '-y',
  '-f', 'lavfi', '-i', `gradients=s=1920x1080:r=30:d=${S}:speed=0.03:n=5:seed=7`,
  '-f', 'lavfi', '-i', `testsrc2=s=800x450:r=30:d=${S}`,
  '-f', 'lavfi', '-i', `sine=f=330:d=${S}:r=48000`,
  '-filter_complex', "[0][1]overlay=x='560+300*sin(t)':y='315+150*cos(t*0.7)',noise=alls=4:allf=t,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v];[2]tremolo=f=3,aformat=channel_layouts=stereo[a]",
  '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16',
  '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-c:a', 'aac', '-b:a', '192k', path.join(job, 'src.mp4')], { stdio: 'inherit' });

execFileSync(bin('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=523:d=7:r=44100', '-af', 'tremolo=f=5', path.join(job, 'music.mp3')]);
execFileSync(bin('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=400x300', '-frames:v', '1', path.join(job, 'pic.png')]);
const words = 'this is a real export with captions on screen the whole time'.split(' ');
const body = (layouts, { style = {}, hook = false } = {}) => {
  const per = N / layouts.length;
  return {
    jobId: 'job', clipIndex: 0,
    props: {
      videoUrl: '', durationInFrames: N, fps: FPS, width: 1080, height: 1920, effects: null, sourceVideoUrl: '/videos/job/src.mp4',
      hook: hook ? { text: 'Watch what happens next', position: 'top', size: 'M', entranceAnimation: 'spring', displayDurationSec: 4 } : null,
      subtitles: {
        captions: Array.from({ length: S * 3 }, (_, i) => ({ text: words[i % words.length], startMs: i * 333, endMs: i * 333 + 320 })), position: 'bottom',
        style: { fontFamily: 'Arial', fontSize: 52, fontColor: '#FFFFFF', highlightColor: '#FFDD00', borderColor: '#000000', borderWidth: 3, bgColor: '#000000', bgOpacity: 0, animation: 'pop', ...style },
      },
      framing: {
        version: 3, source: { file: 'src.mp4', fps: FPS, width: 1920, height: 1080, durationFrames: N }, faceTracks: [],
        clips: layouts.map((l, i) => ({
          id: 'c' + i, sourceStart: i * per, sourceEnd: (i + 1) * per, layout: l === 'pan' ? 'fill' : l, trackedFaceIds: [], manualCrop: null,
          cameraKeyframes: l === 'pan' ? Array.from({ length: Math.ceil(N / 5) }, (_, k) => ({ frame: k * 5, x: 0.34 + 0.2 * Math.sin(k / 12), y: 0, w: 0.31640625, h: 1 })) : [],
        })),
      },
    },
  };
};
const CLIPS = {
  'captions and hook, full screen': body(['fill'], { hook: true }),
  'blurred background': body(['fit']),
  'moving camera': body(['pan']),
  'cuts between layouts': body(['fill', 'split', 'fit', 'pan'], { hook: true }),
};
// #280: what the fast way learned.
const edit = (layouts, change, opt) => { const b = body(layouts, opt); change(b.props); return b; };
CLIPS['music'] = edit(['fill'], (p) => { p.framing.music = { url: '/videos/job/music.mp3', volume: 0.3, originalVolume: 0.8 }; });
CLIPS['image on top'] = edit(['fill', 'fit'], (p) => { p.framing.overlays = [{ id: 'o', kind: 'image', url: '/videos/job/pic.png', startFrame: 60, endFrame: 300, x: 0.3, y: 0.2, w: 0.4, h: 0.2 }]; });
CLIPS['square'] = edit(['pan'], (p) => { p.height = 1080; });
CLIPS['landscape'] = edit(['fill'], (p) => { p.width = 1920; p.height = 1080; });
const temps = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('openshorts-render-'));

const render = async (b, during) => {
  const t = Date.now();
  const { renderId } = await (await fetch('http://127.0.0.1:3100/render', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
  let last = -1;
  for (;;) {
    await wait(150);
    const s = await (await fetch('http://127.0.0.1:3100/render/' + renderId)).json();
    if (during && s.progress >= 30) { during(); during = null; }
    if (s.status === 'error') throw new Error(s.error);
    if (s.status === 'done') return { s: (Date.now() - t) / 1000, file: s.outputUrl };
    if (s.progress !== last) last = s.progress;
    if (Date.now() - t > 900000) throw new Error('export did not finish');
  }
};
const facts = (f) => {
  const p = JSON.parse(execFileSync(bin('ffprobe'), ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', f]));
  const v = p.streams.find((s) => s.codec_type === 'video'), a = p.streams.find((s) => s.codec_type === 'audio');
  return { frames: +v.nb_read_frames, size: `${v.width}x${v.height}`, fps: v.r_frame_rate, colour: [v.pix_fmt, v.color_range, v.color_space].join(), v: +v.duration, a: +a.duration };
};
const ssim = (a, b) => {
  const r = spawnSync(bin('ffmpeg'), ['-hide_banner', '-nostats', '-i', a, '-i', b, '-lavfi', 'ssim=stats_file=ssim.txt', '-an', '-f', 'null', '-'], { cwd: keep, encoding: 'utf8' });
  if (r.status) throw new Error(r.stderr);
  const all = fs.readFileSync(path.join(keep, 'ssim.txt'), 'utf8').trim().split('\n').map((l) => +l.match(/All:([\d.]+)/)[1]);
  return { mean: all.reduce((x, y) => x + y) / all.length, min: Math.min(...all), at: all.indexOf(Math.min(...all)) };
};
const session = async (env, work) => {
  const a = await service('renderer', D, env);
  try { await work(a); } catch (e) { console.log(a.log().slice(-5000)); throw e; } finally { await a.close(); }
};
const old = {}, fast = {};
const first = Object.keys(CLIPS)[0];
await session({ RENDER_FAST_EXPORT: '0' }, async () => {
  await render(CLIPS[first]); // warm up
  for (const [n, b] of Object.entries(CLIPS)) old[n] = await render(b);
});
const killAll = (name) => () => {
  const r = WIN ? spawnSync('taskkill', ['/F', '/IM', name + '.exe'], { encoding: 'utf8' }) : spawnSync('pkill', ['-9', '-x', name], { encoding: 'utf8' });
  console.log(`   killed ${name}:`, r.status, (r.stdout || r.stderr || '').trim().split('\n').length);
};
const back = {};
await session({}, async (a) => {
  await render(CLIPS[first]);
  for (const [n, b] of Object.entries(CLIPS)) {
    fs.rmSync(path.join(job, 'remotion_0.reuse.json'), { force: true });
    const from = a.log().length;
    fast[n] = await render(b);
    const l = a.log().slice(from);
    check(`${n}: took the new way`, /\[fast-export\] \d+ of \d+ frames made/.test(l), (l.match(/(normal export:|not possible)[^]*?\n[^]*?\n/) || [''])[0]);
  }
  for (const [n, during, b] of [
    ['ffmpeg killed halfway', killAll('ffmpeg'), CLIPS[first]],
    ['browser killed halfway', killAll('chrome-headless-shell'), CLIPS[first]],
    ['style the new way cannot do', null, body(['fill'], { style: { template: 'blend-difference' } })],
  ]) {
    fs.rmSync(path.join(job, 'remotion_0.reuse.json'), { force: true });
    const from = a.log().length;
    back[n] = await render(b, during);
    const l = a.log().slice(from);
    check(`${n}: old way took over`, /fast export not possible|normal export: blend/.test(l) && facts(back[n].file).frames === N, `${back[n].s.toFixed(1)} s; ${(l.match(/not possible[^\n]*\n?[^\n]*|normal export:[^\n]*/) || [''])[0].slice(0, 200)}`);
  }
  // #281: exporting again.
  const again = (change) => { const b = structuredClone(CLIPS['music']); change(b.props); return b; };
  const base = await render(CLIPS['music']);
  check('nothing changed: at once', base.s < 3, base.s.toFixed(1) + ' s');
  say(`\n### Export again, music clip\n| Change | Again | In full | Similarity mean / worst |\n|---|---|---|---|\n| nothing | ${base.s.toFixed(1)} s | ${fast['music'].s.toFixed(1)} s | same file |`);
  for (const [n, change] of [
    ['one word', (p) => { p.subtitles.captions[50].text = 'Zebra!'; }],
    ['volume', (p) => { p.subtitles.captions[50].text = 'Zebra!'; p.framing.music.originalVolume = 0.4; }],
    ['end trimmed', (p) => { p.framing.clips[0].sourceEnd -= 45; p.durationInFrames -= 45; }],
  ]) {
    const from = a.log().length;
    const q = await render(again(change));
    const l = a.log().slice(from);
    const m = l.match(/(\d+) of (\d+) frames made/);
    const note = path.join(path.dirname(q.file), 'remotion_0.reuse.json');
    const quick = path.join(keep, 'quick.mp4');
    fs.copyFileSync(q.file, quick);
    fs.rmSync(note);
    const f = await render(again(change));
    const s = ssim(quick, f.file), x = facts(quick), y = facts(f.file);
    say(`| ${n} (${m?.[0]}) | ${q.s.toFixed(1)} s | ${f.s.toFixed(1)} s | ${s.mean.toFixed(4)} / ${s.min.toFixed(4)} |`);
    check(`again, ${n}: copied most, same result`, m && +m[1] < +m[2] * 0.7 && !/could not/.test(l) && x.frames === y.frames && Math.abs(x.a - y.a) < 0.05 && s.min > 0.97, JSON.stringify([m?.[0], x, y, s]) + (l.match(/could not[^\n]*\n?[^\n]*/) || [''])[0]);
  }
  await wait(1000);
  check('no temporary folders left', temps().length === 0, temps().join());
  if (process.env.SHOW_LOG) console.log(a.log().slice(-4000));
});
say(`\n### #261 20 s clips, 1080x1920 (${process.platform} ${process.arch}, ${os.cpus().length} cores ${os.cpus()[0].model})\n| Clip | Before | After | | Frames | Similarity mean / worst frame | MB before / after |\n|---|---|---|---|---|---|---|`);
for (const n of Object.keys(CLIPS)) {
  const o = facts(old[n].file), f = facts(fast[n].file), q = ssim(fast[n].file, old[n].file);
  const mb = (x) => (fs.statSync(x.file).size / 1e6).toFixed(1);
  say(`| ${n} | ${old[n].s.toFixed(1)} s | ${fast[n].s.toFixed(1)} s | ${(old[n].s / fast[n].s).toFixed(1)}x | ${o.frames} / ${f.frames} | ${q.mean.toFixed(4)} / ${q.min.toFixed(4)} (#${q.at}) | ${mb(old[n])} / ${mb(fast[n])} |`);
  check(`${n}: same frames, size, rate, colours, sound length`, o.frames === N && f.frames === N && o.size === f.size && o.fps === f.fps && o.colour === f.colour && Math.abs(o.a - f.a) < 0.1, JSON.stringify([o, f]));
  check(`${n}: looks the same`, q.mean > 0.97 && q.min > 0.94, JSON.stringify(q));
  check(`${n}: faster`, fast[n].s < old[n].s);
}
const q = ssim(back['ffmpeg killed halfway'].file, old[first].file);
check('export after a failure equals the old export', q.mean > 0.998 && q.min > 0.99, JSON.stringify(q));
say(`\nAfter a forced failure halfway: ${back['ffmpeg killed halfway'].s.toFixed(1)} s (ffmpeg killed), ${back['browser killed halfway'].s.toFixed(1)} s (browser killed); similarity to the old export ${q.mean.toFixed(4)}`);
let i = 0;
for (const n of Object.keys(CLIPS)) { fs.copyFileSync(old[n].file, path.join(keep, `${i}-old.mp4`)); fs.copyFileSync(fast[n].file, path.join(keep, `${i++}-new.mp4`)); }
end();
