// Client-side project history.
// Projects are kept on the server until you delete them (JOB_RETENTION_SECONDS
// defaults to permanent), so we just persist lightweight metadata in
// localStorage to power the "Recent projects" grid on the homepage — the
// server (via openProject's pollJob check) is the only source of truth for
// whether a project actually still exists. A card stuck on 'processing' (e.g.
// the tab closed before the job finished) stays that way until you click it —
// don't guess it's gone here.

const KEY = 'openshorts_projects';
const MAX = 30;
// One-time migration flag: browsers that used the app before the fix above
// could have projects PERMANENTLY saved as 'expired' by the old buggy
// getProjects() (e.g. via a later updateProject() call baking that guess
// into storage). Downgrade those back to 'processing' exactly once so a
// click re-validates them for real, instead of trusting a stale guess forever.
const MIGRATION_KEY = 'openshorts_projects_migrated_v1';

function migrateStaleExpired(list) {
  if (localStorage.getItem(MIGRATION_KEY)) return list;
  try { localStorage.setItem(MIGRATION_KEY, '1'); } catch { /* ignore */ }
  let changed = false;
  const migrated = list.map((p) => {
    if (p.status === 'expired') { changed = true; return { ...p, status: 'processing' }; }
    return p;
  });
  return changed ? save(migrated) : list;
}

export function getProjects() {
  try {
    const raw = localStorage.getItem(KEY);
    const list = raw ? JSON.parse(raw) : [];
    return migrateStaleExpired(Array.isArray(list) ? list : []);
  } catch {
    return [];
  }
}

function save(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX)));
  } catch {
    // localStorage full or unavailable — ignore
  }
  return list.slice(0, MAX);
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

// Processing checklist, driven by the backend's explicit stage markers
// (main.py report_stage -> "OPENSHORTS_STAGE:<name>:start|done"). The rows
// follow the order the pipeline really runs in. Cutting and reframing happen
// per clip, interleaved, so they share one row. Model download only shows up
// when transcription.py has to fetch a model ("OPENSHORTS_MODEL_DOWNLOAD").
const STAGES = [
  { key: 'download', label: 'Loading video', re: /(download|fetch|yt-dlp|ingest)/i },
  { key: 'model', label: 'Downloading transcription model (first use only)', optional: true },
  { key: 'transcribe', label: 'Transcribing audio', re: /(transcrib|whisper|cohere|word-level)/i },
  { key: 'analyze', label: 'Finding the best moments', re: /(gemini|analy|viral|moment|curation)/i },
  { key: 'extract', label: 'Cutting and reframing clips', re: /(ffmpeg|extract|cut|clip|crop|reframe|track|mediapipe|yolo|scene)/i },
  { key: 'finalize', label: 'Finalizing', re: /(subtitle|caption|render|compil|upload|s3|total execution)/i },
];
const STAGE_RE = /OPENSHORTS_STAGE:([a-z]+):(start|done)/i;
const MODEL_RE = /OPENSHORTS_MODEL_DOWNLOAD:(start|done)/i;
const DISK_FULL_RE = /^💾\s*(.+)$/u;

function scanLogs(logs) {
  const started = new Set();
  const done = new Set();
  let reframed = 0;
  let openReframes = 0;
  let explicit = false;
  for (const raw of logs || []) {
    const line = String(raw || '');
    const m = line.match(STAGE_RE);
    if (m) {
      explicit = true;
      let key = m[1].toLowerCase();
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
      explicit = true;
      (mm[1].toLowerCase() === 'done' ? done : started).add('model');
    }
  }
  if (openReframes > 0) done.delete('extract');
  // The model download runs inside the transcribe step (after its start
  // marker): until it finishes, it is the step in progress.
  if (started.has('model') && !done.has('model')) started.delete('transcribe');
  return { started, done, reframed, explicit };
}

// The rows to show, each with a state: done | active | pending | skipped |
// failed. `status` is the job status ('complete' | 'error' | anything else).
export function stagesFromLogs(logs, status) {
  const { started, done, reframed, explicit } = scanLogs(logs);
  const rows = STAGES.filter((s) => !s.optional || started.has(s.key)).map((s) => ({ ...s }));

  if (!explicit) {
    // Old jobs without markers: fall back to keyword matching on log lines.
    let reached = -1;
    for (const line of logs || []) {
      rows.forEach((r, i) => { if (r.re && r.re.test(line || '') && i > reached) reached = i; });
    }
    rows.forEach((r, i) => {
      r.state = status === 'complete' || i < reached ? 'done'
        : i === reached ? (status === 'error' ? 'failed' : 'active') : 'pending';
    });
    return rows;
  }

  // The furthest row the job has touched.
  let reached = -1;
  rows.forEach((r, i) => { if (started.has(r.key) || done.has(r.key)) reached = i; });
  rows.forEach((r, i) => {
    const touched = started.has(r.key) || done.has(r.key);
    if (status === 'complete') r.state = touched ? 'done' : 'skipped';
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
  if (clips && reframed > 0 && clips.state === 'active') {
    clips.label = `${clips.label} (${reframed} done)`;
  }
  return rows;
}

// A plain-language reason when the job failed for a known cause (today: not
// enough disk space for a model download), else null.
// Only the error that actually stopped the job: walking back from the end,
// a later failure with another code, or a switch to a backup engine after a
// disk-space warning, means the warning isn't why the job stopped.
const FAILURE_CODE_RE = /OPENSHORTS_FAILURE:[a-z]+:([a-z0-9_]+)/;
const FALLBACK_RE = /falling back to/i;
export function friendlyFailureFromLogs(logs) {
  for (let i = (logs || []).length - 1; i >= 0; i--) {
    const line = String(logs[i] || '');
    const code = line.match(FAILURE_CODE_RE);
    if (code && code[1] !== 'disk_full') return null;
    if (FALLBACK_RE.test(line)) return null;
    const m = line.match(DISK_FULL_RE);
    if (m) return m[1];
  }
  return null;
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
  const m = String(str).match(/(?:youtu\.be\/|[?&]v=|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/);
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
export async function fetchVideoTitle(data) {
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

// Grab a single frame from a local video File and return a small JPEG dataURL.
export function captureVideoFrame(file) {
  return new Promise((resolve) => {
    try {
      const url = URL.createObjectURL(file);
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.muted = true;
      video.src = url;
      const cleanup = () => URL.revokeObjectURL(url);
      video.onloadeddata = () => {
        try { video.currentTime = Math.min(1, (video.duration || 2) / 2); } catch { /* */ }
      };
      video.onseeked = () => {
        try {
          const w = video.videoWidth || 480;
          const scale = Math.min(1, 480 / w);
          const canvas = document.createElement('canvas');
          canvas.width = w * scale;
          canvas.height = (video.videoHeight || 270) * scale;
          canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.6);
          cleanup();
          resolve(dataUrl);
        } catch { cleanup(); resolve(null); }
      };
      video.onerror = () => { cleanup(); resolve(null); };
    } catch {
      resolve(null);
    }
  });
}
