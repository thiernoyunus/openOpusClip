// Broadcast subtitle rules (Netflix Timed Text Style Guide + BBC guidelines),
// mirrored from translate.py so the editor can warn while you type.

export const RULES = {
  maxLine: 42,     // characters per line
  maxLines: 2,
  maxCps: 20,      // reading speed, characters per second
  minDuration: 5 / 6,
  maxDuration: 7,
  minGap: 2 / 25,  // 2 frames between subtitles
};

export const plain = (text) => String(text || '').replace(/\s+/g, ' ').trim();

export function cps(cue) {
  const dur = Math.max(0.001, cue.end - cue.start);
  return plain(cue.text).length / dur;
}

// The rules a subtitle breaks, in words.
export function issues(cue) {
  const lines = String(cue.text || '').split('\n');
  const out = [];
  if (lines.length > RULES.maxLines) out.push(`More than ${RULES.maxLines} lines`);
  const longest = Math.max(0, ...lines.map((l) => l.length));
  if (longest > RULES.maxLine) out.push(`Line over ${RULES.maxLine} characters`);
  const dur = cue.end - cue.start;
  if (cps(cue) > RULES.maxCps) out.push('Too fast to read');
  if (dur < RULES.minDuration - 0.001) out.push('On screen too briefly');
  if (dur > RULES.maxDuration + 0.001) out.push(`Longer than ${RULES.maxDuration} s`);
  if (!plain(cue.text)) out.push('No translation');
  return out;
}

// Same line-break scoring as translate.py wrap().
const SENT_END = /[.!?؟۔…]['"”’)\]]*$/;
const SOFT_END = /[,;:،؛\-–—]['"”’)\]]*$/;
const NO_BREAK_AFTER = new Set(['a', 'an', 'the', 'my', 'your', 'his', 'her', 'its', 'our', 'their', 'this', 'that',
  'these', 'those', 'to', 'of', 'mr.', 'mrs.', 'dr.', 'shaykh', 'sheikh', 'imam', 'very', 'so', 'not', 'no', 'will', 'would', 'can', 'could', 'should', 'must', 'is',
  'are', 'was', 'were', 'be', 'has', 'have', 'had', 'do', 'does', 'did', 'i', 'we', 'you', 'he', 'she', 'they', 'it',
  'le', 'la', 'les', 'un', 'une', 'des', 'el', 'los',
  'in', 'on', 'at', 'for', 'from', 'with', 'by', 'into', 'upon', 'and', 'or', 'but']);
const BREAK_BEFORE = new Set(['and', 'but', 'or', 'nor', 'so', 'yet', 'because', 'when', 'while', 'if', 'unless',
  'although', 'though', 'that', 'which', 'who', 'whom', 'whose', 'where', 'until', 'in', 'on', 'at', 'for', 'from',
  'with', 'without', 'about', 'into', 'upon', 'after', 'before', 'by', 'through', 'between', 'against', 'like', 'than', 'as']);
const bare = (w) => w.toLowerCase().replace(/^["'“”‘’(]+|["'“”‘’(]+$/g, '');

export function wrap(text) {
  const { maxLine } = RULES;
  const t = plain(text);
  if (t.length <= maxLine) return t;
  const words = t.split(' ');
  if (words.length < 2) return t;
  let best = null;
  for (let k = 1; k < words.length; k += 1) {
    const left = words.slice(0, k);
    const right = words.slice(k);
    const a = left.join(' ');
    const b = right.join(' ');
    let score = (Math.max(0, a.length - maxLine) + Math.max(0, b.length - maxLine)) * 10;
    const diff = a.length - b.length;
    score += Math.abs(diff) * (diff > 0 ? 1 : 0.6);
    const last = left[left.length - 1];
    if (SENT_END.test(last)) score -= 30;
    else if (SOFT_END.test(last)) score -= 18;
    if (BREAK_BEFORE.has(bare(right[0]))) score -= 8;
    if (NO_BREAK_AFTER.has(bare(last))) score += 14;
    if (left.length <= 2 && a.length < 12) score += 10;
    if (!best || score < best.score) best = { score, k };
  }
  return `${words.slice(0, best.k).join(' ')}\n${words.slice(best.k).join(' ')}`;
}

// Split text in two at a share (0..1) of its words.
function splitWords(text, share) {
  const words = plain(text).split(' ').filter(Boolean);
  if (words.length < 2) return [plain(text), ''];
  const k = Math.min(words.length - 1, Math.max(1, Math.round(words.length * share)));
  return [words.slice(0, k).join(' '), words.slice(k).join(' ')];
}

// Splits a subtitle at a time. Returns null when it is too short to hold two
// parts of 0.2 s each with the gap between them.
export function splitCue(cue, at) {
  if (cue.end - cue.start < 0.4 + RULES.minGap) return null;
  const half = RULES.minGap / 2;
  const t = Math.min(cue.end - 0.2 - half, Math.max(cue.start + 0.2 + half, at));
  const share = (t - cue.start) / (cue.end - cue.start);
  const [a, b] = splitWords(cue.text, share);
  const [sa, sb] = splitWords(cue.source, share);
  return [
    { ...cue, end: +(t - RULES.minGap / 2).toFixed(3), text: wrap(a), source: sa },
    { ...cue, uid: newUid(), start: +(t + RULES.minGap / 2).toFixed(3), text: wrap(b), source: sb },
  ];
}

export function mergeCues(a, b) {
  return {
    ...a,
    start: Math.min(a.start, b.start),
    end: Math.max(a.end, b.end),
    text: wrap(`${plain(a.text)} ${plain(b.text)}`),
    source: plain(`${a.source || ''} ${b.source || ''}`),
  };
}

// Matches typed text in a subtitle as it reads: a space also matches the break
// between its two lines.
export const findPattern = (text, flags = 'i') => new RegExp(
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), flags,
);

export function replaceText(text, find, replacement) {
  // A function, because "$" has a special meaning in a replacement string.
  const next = text.replace(findPattern(find, 'gi'), () => replacement);
  return next === text ? text : wrap(next);
}

let uidCounter = 0;
export const newUid = () => `c${Date.now().toString(36)}${(uidCounter += 1)}`;

export function fmtTime(t, withMs = true) {
  const v = Math.max(0, Number(t) || 0);
  const h = Math.floor(v / 3600);
  const m = Math.floor((v % 3600) / 60);
  const s = Math.floor(v % 60);
  const ms = Math.round((v - Math.floor(v)) * 1000) % 1000;
  const base = `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s).padStart(2, '0')}`;
  return withMs ? `${base}.${String(ms).padStart(3, '0')}` : base;
}

// "1:02.5", "62.5", "0:01:02.500" -> seconds; null if unreadable.
export function parseTime(str) {
  const parts = String(str || '').trim().replace(',', '.').split(':');
  if (!parts.length || parts.some((p) => p === '' || Number.isNaN(Number(p)))) return null;
  return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
}
