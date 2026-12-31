// Client-side project history.
// Projects are kept on the server until you delete them (JOB_RETENTION_SECONDS
// defaults to permanent), so we just persist lightweight metadata in
// localStorage to power the "Recent projects" grid on the homepage.
// A missing project in a server response does not prove its files are gone:
// the server may be having trouble reading them, or looking in another folder.

import { readJson, writeJson } from './storage.js';

const KEY = 'openshorts_projects';
const MAX = 30;

export function getProjects() {
  const list = readJson(KEY, []);
  return Array.isArray(list) ? list : [];
}

function save(list) {
  const kept = list.slice(0, MAX);
  writeJson(KEY, kept);
  return kept;
}

export function addProject({ id, title, type, model, thumb, src, startedAt, kind }) {
  const list = getProjects().filter((p) => p.id !== id);
  const entry = {
    id,
    title: title || 'Untitled project',
    type: type || 'url',
    model: model || 'base',
    src: src || null,
    thumb: thumb || null,
    status: 'processing',
    createdAt: startedAt || Date.now(),
    cost: null,
    clipCount: 0,
    // 'trailer' for Podcast Trailer jobs, else undefined (normal clip jobs).
    kind: kind || undefined,
  };
  return save([entry, ...list]);
}

// A project belongs to the Podcast Trailer page when tagged kind:'trailer'.
// The title-prefix fallback catches trailers created before `kind` existed.
export function isTrailerProject(p) {
  return p?.kind === 'trailer' || (p?.title || '').startsWith('Trailer ·');
}

// A project belongs to the Translate page when tagged kind:'translate'.
export function isTranslateProject(p) {
  return p?.kind === 'translate';
}

// A project belongs to the Edit Styles page when tagged kind:'style'.
export function isStyleProject(p) {
  return p?.kind === 'style';
}

// Projects owned by a tool page (Trailer, Translate, Edit Styles), not the Clip Generator.
export function isToolProject(p) {
  return isTrailerProject(p) || isTranslateProject(p) || isStyleProject(p);
}

export function updateProject(id, patch) {
  const list = getProjects();
  const i = list.findIndex((p) => p.id === id);
  if (i < 0) return list;
  list[i] = { ...list[i], ...patch };
  return save(list);
}

export function removeProject(id) {
  return save(getProjects().filter((p) => p.id !== id));
}

// Asked when the project folder was already gone, e.g. deleted in Finder.
export const MISSING_FOLDER_PROMPT = 'This project\'s folder is already gone (it may have been deleted outside the app, for example in Finder). Remove its card from the list?';

// Keep the card unless the server confirms it removed the project folder.
// When the server finds no folder at all, `onMissing` decides whether to drop
// the card anyway (a missing folder can also mean the server is looking in
// the wrong place, so the person confirms). Returns null when they say no.
export async function deleteProject(apiUrl, id, { onMissing } = {}) {
  const res = await fetch(apiUrl(`/api/jobs/${encodeURIComponent(id)}`), { method: 'DELETE' });
  if (!res.ok) {
    const error = new Error(`Project deletion failed (${res.status})`);
    error.status = res.status;
    throw error;
  }
  const result = await res.json();
  if (result?.success === true && result?.removed !== true && result?.missing === true && onMissing) {
    return (await onMissing()) ? removeProject(id) : null;
  }
  if (result?.success !== true || result?.removed !== true) {
    throw new Error('Could not confirm that the project folder was deleted');
  }
  return removeProject(id);
}

// Processing checklist, driven by the backend's explicit stage markers
// (main.py report_stage -> "OPENSHORTS_STAGE:<name>:start|done"). The rows
// follow the order the pipeline really runs in. Cutting and reframing happen
// per clip, interleaved, so they share one row. Model download only shows up
// when transcription.py has to fetch a model ("OPENSHORTS_MODEL_DOWNLOAD").
// Before the first marker every row is pending.
const STAGES = [
  { key: 'download', label: 'Loading video' },
  { key: 'model', label: 'Downloading transcription model (first use only)', optional: true },
  { key: 'transcribe', label: 'Transcribing audio' },
  { key: 'analyze', label: 'Finding the best moments', clipsOnly: true },
  { key: 'translate', label: 'Translating subtitles', translateOnly: true },
  { key: 'extract', label: 'Cutting and reframing clips', clipsOnly: true },
  { key: 'finalize', label: 'Finalizing' },
];
// What two of the steps do in an Edit Styles job.
const STYLE_LABELS = { analyze: 'Planning the edit', extract: 'Cutting you out of the background' };
const STAGE_RE = /OPENSHORTS_STAGE:([a-z]+):(start|done)/i;
const MODEL_RE = /OPENSHORTS_MODEL_DOWNLOAD:(start|done)/i;

// app.py appends a "Generate more clips" run to the first run's log, so the
// earlier stages must not count towards it.
const MORE_CLIPS_LINE = 'Generating more clips...';

// What the user should hear when a run has ended, or null when the clips speak
// for themselves: a "Generate more clips" run that fell short (its last log line,
// written by app.py _more_clips_summary), or main.py's 📦 lines (a part of the video
// that could not be searched, clips left out because the disk is nearly full).
export function clipsNotice(logs) {
  const start = (logs || []).lastIndexOf(MORE_CLIPS_LINE);
  const run = (logs || []).slice(start + 1).map(String);
  const last = run.at(-1) || '';
  if (start >= 0 && !/^Added \d+ new (clip|trailer)\(s\)\.$/.test(last)) return last;
  return run.filter((line) => line.startsWith('📦 ')).map((line) => line.slice(3)).join(' ') || null;
}

// Why nothing seems to happen: the job is waiting for the AI or the internet and
// goes on by itself. null when it isn't waiting.
export function waitingNotice(logs) {
  const last = String((logs || []).at(-1) || '');
  if (!/Trying again in \d+s/.test(last)) return null;
  return last.includes('📡')
    ? 'The internet connection was lost. The app keeps trying and goes on by itself.'
    : 'The AI is busy right now. The app keeps trying and goes on by itself.';
}

function scanLogs(allLogs) {
  const logs = (allLogs || []).slice((allLogs || []).lastIndexOf(MORE_CLIPS_LINE) + 1);
  const started = new Set();
  const done = new Set();
  let reframed = 0;
  let openReframes = 0;
  for (const raw of logs) {
    const line = String(raw || '');
    const m = line.match(STAGE_RE);
    if (m) {
      const key = m[1].toLowerCase();
      const state = m[2].toLowerCase();
      if (key === 'reframe') {
        // Reframing runs once per clip inside the cutting step (trailers
        // reframe once, right after cutting): it keeps that row open.
        if (state === 'done') {
          reframed += 1;
          openReframes = Math.max(0, openReframes - 1);
        } else {
          openReframes += 1;
          started.add('extract');
        }
        continue;
      }
      (state === 'done' ? done : started).add(key);
      continue;
    }
    const mm = line.match(MODEL_RE);
    if (mm) {
      (mm[1].toLowerCase() === 'done' ? done : started).add('model');
    }
  }
  if (openReframes > 0) done.delete('extract');
  // The model download runs inside the transcribe step (after its start
  // marker): until it finishes, it is the step in progress.
  if (started.has('model') && !done.has('model')) started.delete('transcribe');
  return { started, done, reframed };
}

// The rows to show, each with a state: done | active | pending | skipped |
// failed. `status` is the job status ('complete' | 'error' | anything else).
export function stagesFromLogs(logs, status) {
  const { started, done, reframed } = scanLogs(logs);
  // Translate jobs announce themselves (OPENSHORTS_MODE:translate): they have
  // no clip steps, and a translate step instead.
  const translating = (logs || []).some((l) => String(l || '').includes('OPENSHORTS_MODE:translate'));
  const styling = (logs || []).some((l) => String(l || '').includes('OPENSHORTS_MODE:style'));
  const rows = STAGES
    .filter((s) => !s.optional || started.has(s.key))
    // Clip jobs with "Translate captions" on also run the translate step.
    .filter((s) => (translating ? !s.clipsOnly : !s.translateOnly || started.has(s.key)))
    .map((s) => ({ ...s, label: (styling && STYLE_LABELS[s.key]) || s.label }));

  // The furthest row the job has touched.
  let reached = -1;
  rows.forEach((r, i) => { if (started.has(r.key) || done.has(r.key)) reached = i; });
  rows.forEach((r, i) => {
    const touched = started.has(r.key) || done.has(r.key);
    if (status === 'complete') r.state = touched || reached < 0 ? 'done' : 'skipped';
    else if (done.has(r.key)) r.state = 'done';
    else if (i < reached) r.state = touched ? 'done' : 'skipped';
    else if (i === reached) r.state = status === 'error' ? 'failed' : 'active';
    else r.state = 'pending';
  });
  // Between steps (one finished, the next not started yet): the next row is
  // the one in progress, or the one that broke.
  if (status !== 'complete' && reached >= 0 && rows[reached].state === 'done' && rows[reached + 1]) {
    rows[reached + 1].state = status === 'error' ? 'failed' : 'active';
  }
  const clips = rows.find((r) => r.key === 'extract');
  if (clips && !styling && reframed > 0 && clips.state === 'active') {
    clips.label = `${clips.label} (${reframed} done)`;
  }
  return rows;
}

// "1h 4m", "3m 12s" or "45s"; null when the time is unknown.
export function formatJobDuration(seconds) {
  if (seconds == null || Number.isNaN(Number(seconds))) return null;
  const total = Math.max(0, Math.round(Number(seconds)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

// Short label for the step in progress (project cards, Trailer page).
export function phaseFromLogs(logs) {
  if (!logs || logs.length === 0) return 'Starting up';
  const active = stagesFromLogs(logs).find((r) => r.state === 'active');
  return active ? active.label : 'Processing';
}

// A short, friendly fallback title from the submit payload.
export function titleFromPayload(data) {
  if (!data) return 'Untitled project';
  if (data.type === 'file') return data.payload?.name || 'Uploaded video';
  const url = String(data.payload || '');
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '') + u.pathname.slice(0, 24);
  } catch {
    return url.slice(0, 40) || 'YouTube video';
  }
}

// Extract a YouTube video id from any common URL/string form.
export function youtubeId(str) {
  if (!str) return null;
  const m = String(str).match(/(?:youtu\.be\/|[?&]v=|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

// A cover-image URL for a string (YouTube only); null otherwise.
export function coverFromString(str) {
  const id = youtubeId(str);
  return id ? `https://img.youtube.com/vi/${id}/hqdefault.jpg` : null;
}

// Cover for a submit payload at submit time (YouTube URL only here; files are
// handled by captureVideoFrame).
export function thumbFromPayload(data) {
  if (!data || data.type !== 'url') return null;
  return coverFromString(data.payload);
}

// Resolve the real video title. YouTube oEmbed needs no API key and is
// CORS-enabled; falls back to null so callers keep their fallback title.
async function fetchVideoTitle(data) {
  if (!data || data.type === 'file') return null;
  const url = String(data.payload || '');
  if (!youtubeId(url)) return null;
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`);
    if (res.ok) {
      const j = await res.json();
      return j.title || null;
    }
  } catch {
    // CORS / offline / non-embeddable — keep fallback
  }
  return null;
}

// Fill in a new card once it can be read: the real video title and, for an
// uploaded file, a cover frame. `onChange` gets the updated project list.
export function fillProjectDetails(id, source, onChange) {
  fetchVideoTitle(source).then((title) => {
    const project = getProjects().find((p) => p.id === id);
    if (!title || !project) return;
    // The prefix is what marks trailers made before `kind` existed.
    const full = isTrailerProject(project) ? `Trailer · ${title}` : title;
    if (full !== project.title) onChange(updateProject(id, { title: full }));
  });
  if (source.type === 'file') {
    captureVideoFrame(source.payload).then((thumb) => { if (thumb) onChange(updateProject(id, { thumb })); });
  }
}

// Average brightness (0-255) and contrast of what's drawn on `canvas`,
// read from a tiny copy so it stays cheap.
function frameStats(source, w, h) {
  const c = document.createElement('canvas');
  c.width = 32;
  c.height = 18;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h, 0, 0, 32, 18);
  const { data } = ctx.getImageData(0, 0, 32, 18);
  let sum = 0;
  let sq = 0;
  const n = data.length / 4;
  for (let i = 0; i < data.length; i += 4) {
    const y = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    sum += y;
    sq += y * y;
  }
  const mean = sum / n;
  return { mean, std: Math.sqrt(Math.max(0, sq / n - mean * mean)) };
}

// A frame is good enough as a cover when it's neither near-black (fade-in,
// dark intro) nor one flat colour (title card).
const GOOD_MEAN = 70;
const GOOD_STD = 30;

// Grab a cover frame out of a video (a local File, or a URL on this app's
// server) and return a small JPEG dataURL. Tries a few points through the
// video and keeps the first bright, detailed one, else the brightest, so
// uploads don't end up with a black thumbnail from a fade-in.
function captureVideoFrame(fileOrUrl) {
  return new Promise((resolve) => {
    let finished = false;
    let objectUrl = null;
    const video = document.createElement('video');
    const done = (value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      try { video.load(); } catch { /* ignore */ }
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      resolve(value);
    };
    const timer = setTimeout(() => done(best?.dataUrl || null), 20000);
    let best = null;
    let times = [];
    let step = 0;
    try {
      const src = typeof fileOrUrl === 'string' ? fileOrUrl : (objectUrl = URL.createObjectURL(fileOrUrl));
      video.preload = 'auto';
      video.muted = true;
      video.playsInline = true;
      video.crossOrigin = 'anonymous';
      video.src = src;
      video.onloadedmetadata = () => {
        const d = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 2;
        times = [0.15, 0.3, 0.45, 0.6, 0.75, 0.05].map((f) => Math.min(d - 0.05, Math.max(0, d * f)));
        video.currentTime = times[0];
      };
      video.onseeked = () => {
        try {
          const vw = video.videoWidth || 480;
          const vh = video.videoHeight || 270;
          const { mean, std } = frameStats(video, vw, vh);
          const score = Math.min(mean, 140) + std;
          if (!best || score > best.score) {
            const scale = Math.min(1, 480 / vw);
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(vw * scale);
            canvas.height = Math.round(vh * scale);
            canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
            best = { score, dataUrl: canvas.toDataURL('image/jpeg', 0.7) };
          }
          if (mean >= GOOD_MEAN && std >= GOOD_STD) return done(best.dataUrl);
        } catch {
          return done(best?.dataUrl || null);
        }
        step += 1;
        if (step < times.length) video.currentTime = times[step];
        else done(best?.dataUrl || null);
      };
      video.onerror = () => done(best?.dataUrl || null);
    } catch {
      done(null);
    }
  });
}

// True when a saved cover image is almost black (old uploads got a frame from
// the first second, often a fade-in). Resolves false if it can't be read.
export function isDarkImage(src) {
  return new Promise((resolve) => {
    if (!src || !String(src).startsWith('data:')) return resolve(false);
    const img = new Image();
    img.onload = () => {
      try { resolve(frameStats(img, img.naturalWidth, img.naturalHeight).mean < 40); }
      catch { resolve(false); }
    };
    img.onerror = () => resolve(false);
    img.src = src;
  });
}

// How far along a running job is, 0..1, for the thumbnail fill. Each step
// counts by roughly how long it takes; the step in progress counts half.
const STAGE_WEIGHT = { download: 1, model: 1, transcribe: 3, analyze: 2, translate: 3, extract: 4, finalize: 0.5 };
export function progressFromLogs(logs, status) {
  if (status === 'complete' || status === 'completed') return 1;
  if (!logs || logs.length === 0) return 0.03;
  const rows = stagesFromLogs(logs, status);
  let total = 0;
  let got = 0;
  for (const r of rows) {
    const w = STAGE_WEIGHT[r.key] || 1;
    total += w;
    if (r.state === 'done' || r.state === 'skipped') got += w;
    else if (r.state === 'active') got += w / 2;
  }
  return total ? Math.max(0.03, Math.min(0.97, got / total)) : 0.03;
}

// Give uploaded-video projects a proper cover: when the saved one is missing
// or nearly black, take a frame from the project's first clip (its wide,
// un-cropped source) on the server. YouTube projects keep their YouTube cover.
export async function repairDarkThumbnails(apiUrl, filter = () => true) {
  let changed = false;
  for (const p of getProjects()) {
    if (!filter(p)) continue;
    if (p.status !== 'complete' && p.status !== 'completed') continue;
    if (coverFromString(p.src || p.title) && !p.thumb) continue;
    if (p.thumb && !(await isDarkImage(p.thumb))) continue;
    try {
      const res = await fetch(apiUrl(`/api/status/${p.id}`));
      if (!res.ok) continue;
      const data = await res.json();
      const clip = data?.result?.clips?.[0];
      const src = clip?.source_url || clip?.video_url;
      if (!src) continue;
      const thumb = await captureVideoFrame(apiUrl(src));
      if (thumb && !(await isDarkImage(thumb))) {
        updateProject(p.id, { thumb });
        changed = true;
      }
    } catch { /* leave this one as it is */ }
  }
  return changed ? getProjects() : null;
}
