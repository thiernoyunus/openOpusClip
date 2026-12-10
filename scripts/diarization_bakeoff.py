"""Throwaway: compare "who spoke which sentence" methods on a real podcast.

Not used by the app. Reproduces docs/research/speaker-labelling-bakeoff.md.

Methods
  pyannote   pyannote speaker-diarization-community-1 on the whole episode
             (needs a Hugging Face token; terms accepted on the model page)
  earshot    Earshot-style: one WeSpeaker voice fingerprint per sentence,
             each matched to the closest known voice (cosine >= 0.42) or a new one
  earshot-k  same fingerprints, grouped into a known number of speakers
  earshot-auto same fingerprints, no head-count: scraps dropped, rest join nearest voice
  soniox     the app's current path (Soniox cloud), if SONIOX_API_KEY is set
             and a Soniox transcript JSON is passed with --soniox

Inputs
  --wav       16 kHz mono wav of the whole episode
  --whisper   transcript JSON with word timings (mlx_whisper/whisper format)
  --key       answer key: [{"start","end","text","speaker"}] for the hand-checked
              windows (sentences outside the key are labelled but not scored)
  --onnx      voxceleb_resnet34_LM.onnx from Wespeaker/wespeaker-voxceleb-resnet34-LM

Score = % of answer-key sentences whose label matches, after the best
one-to-one renaming of each method's speaker names onto the key's names.

Run (pyannote env has torch + torchaudio + onnxruntime + pyannote.audio>=4):
  python -I scripts/diarization_bakeoff.py --wav cyber.wav --whisper cyber.whisper.json \
      --key cyber.key.json --onnx voxceleb_resnet34_LM.onnx --speakers 2 --out results.json
"""
import argparse
import json
import time

import numpy as np

SENT_END = ('.', '?', '!')
GAP_S = 1.0          # a silence this long also ends a sentence
MATCH_COS = 0.42     # Earshot's threshold
MIN_EMB_S = 0.5      # shorter sentences are padded with surrounding audio


def sentences_from_whisper(tr):
    """Words -> sentences, split on . ? ! or a pause of GAP_S."""
    words = [w for seg in tr['segments'] for w in seg.get('words', [])]
    out, cur = [], []
    for i, w in enumerate(words):
        cur.append(w)
        nxt = words[i + 1] if i + 1 < len(words) else None
        if nxt is None or w['word'].strip().endswith(SENT_END) or nxt['start'] - w['end'] >= GAP_S:
            out.append({'start': cur[0]['start'], 'end': cur[-1]['end'],
                        'text': ''.join(x['word'] for x in cur).strip()})
            cur = []
    return out


def embed_sentences(wav, sents, onnx_path):
    import onnxruntime as ort
    import torch
    import torchaudio.compliance.kaldi as kaldi
    sess = ort.InferenceSession(onnx_path)
    sr, embs = 16000, []
    for s in sents:
        a, b = s['start'], s['end']
        if b - a < MIN_EMB_S:
            mid = (a + b) / 2
            a, b = max(0, mid - MIN_EMB_S / 2), mid + MIN_EMB_S / 2
        chunk = torch.from_numpy(wav[int(a * sr):int(b * sr)]).float().unsqueeze(0) * 32768
        if chunk.shape[1] < 400:
            embs.append(np.zeros(256, dtype=np.float32))
            continue
        f = kaldi.fbank(chunk, num_mel_bins=80, frame_length=25, frame_shift=10,
                        dither=0.0, sample_frequency=sr, window_type='hamming')
        f = f - f.mean(0)  # mean normalisation, as WeSpeaker does
        e = sess.run(None, {'feats': f.unsqueeze(0).numpy()})[0][0]
        embs.append(e / (np.linalg.norm(e) + 1e-9))
    return np.stack(embs)


def greedy_match(embs):
    """Earshot: closest known voice if cosine >= MATCH_COS, else a new voice."""
    cents, labels = [], []
    for e in embs:
        sims = [float(e @ (c / np.linalg.norm(c))) for c in cents]
        if sims and max(sims) >= MATCH_COS:
            k = int(np.argmax(sims))
            cents[k] = cents[k] + e
        else:
            k = len(cents)
            cents.append(e.copy())
        labels.append(f'V{k}')
    return labels


def join_nearest(embs, sub, groups, keep):
    """Average each kept group of `sub`, then every sentence joins the closest one."""
    cents = np.stack([sub[groups == v].mean(0) for v in keep])
    cents /= np.linalg.norm(cents, axis=1, keepdims=True)
    return [f'S{c}' for c in np.argmax(embs @ cents.T, axis=1)]


def cluster_k(embs, k, durs, min_s=2.0):
    """Group fingerprints into exactly k voices. Voices are built from sentences of
    min_s+ seconds only (short ones give shaky fingerprints that form junk groups),
    then every sentence joins the closest voice."""
    from scipy.cluster.hierarchy import fcluster, linkage
    long_ = np.array(durs) >= min_s
    z = linkage(embs[long_], method='average', metric='cosine')
    groups = fcluster(z, k, criterion='maxclust')
    return join_nearest(embs, embs[long_], groups, sorted(set(groups)))


def auto_voices(embs, durs, min_share=0.05, min_s=2.0):
    """No head-count: Earshot's matching on 2s+ sentences, drop groups holding under
    min_share of them (scraps), then every sentence joins the closest kept voice."""
    long_ = np.array(durs) >= min_s
    g = np.array(greedy_match(embs[long_]))
    keep = [v for v in set(g) if (g == v).mean() >= min_share]
    return join_nearest(embs, embs[long_], g, keep)


def label_by_overlap(sents, turns):
    """turns: [(start, end, speaker)] -> each sentence gets the most-overlapping speaker."""
    labels = []
    for s in sents:
        ov = {}
        for a, b, spk in turns:
            o = min(b, s['end']) - max(a, s['start'])
            if o > 0 or a <= s['start'] <= b:  # zero-length sentence: speaker at that instant
                ov[spk] = ov.get(spk, 0) + max(o, 1e-9)
        labels.append(max(ov, key=ov.get) if ov else '?')
    return labels


def run_pyannote(wav_path, k):
    import os
    import torch
    from pyannote.audio import Pipeline
    pipe = Pipeline.from_pretrained('pyannote/speaker-diarization-community-1',
                                    token=os.environ.get('HF_TOKEN', True))
    if torch.backends.mps.is_available():
        pipe.to(torch.device('mps'))
    out = pipe(wav_path, num_speakers=k) if k else pipe(wav_path)
    ann = getattr(out, 'speaker_diarization', out)
    return [(t.start, t.end, spk) for t, _, spk in ann.itertracks(yield_label=True)]


def soniox_turns(path):
    """Soniox token list (as the app receives it) -> speaker turns."""
    toks = json.load(open(path))
    toks = toks.get('tokens', toks) if isinstance(toks, dict) else toks
    return [(t['start_ms'] / 1000, t['end_ms'] / 1000, t.get('speaker', '?')) for t in toks]


def score(key, sents, labels):
    """Best one-to-one renaming of method labels onto key labels, then % right."""
    from scipy.optimize import linear_sum_assignment
    got = label_by_overlap(key, [(s['start'], s['end'], l) for s, l in zip(sents, labels)])
    ks, ms = sorted({x['speaker'] for x in key}), sorted(set(got))
    m = np.zeros((len(ms), len(ks)))
    for x, g in zip(key, got):
        m[ms.index(g), ks.index(x['speaker'])] += 1
    r, c = linear_sum_assignment(-m)
    rename = {ms[i]: ks[j] for i, j in zip(r, c)}
    right = [rename.get(g) == x['speaker'] for x, g in zip(key, got)]
    return 100 * sum(right) / len(right), [(x['start'], x['text'], x['speaker'], rename.get(g, g))
                                            for x, g, ok in zip(key, got, right) if not ok]


def mouth_hints(video, sents, windows, fps=10):
    """Answer-key helper, independent of the audio: for a side-by-side video call,
    how much the LEFT vs RIGHT person's lips move during each sentence.
    Returns {sentence index: (left, right)} as lip-gap wobble (std / face height)."""
    import cv2
    from mediapipe.python.solutions.face_mesh import FaceMesh
    cap = cv2.VideoCapture(video)
    meshes = {'L': FaceMesh(max_num_faces=1), 'R': FaceMesh(max_num_faces=1)}
    gaps = {'L': [], 'R': []}  # (t, gap)
    for a, b in windows:
        t = a
        while t < b:
            cap.set(cv2.CAP_PROP_POS_MSEC, t * 1000)
            ok, frame = cap.read()
            if not ok:
                break
            w = frame.shape[1] // 2
            for side, img in (('L', frame[:, :w]), ('R', frame[:, w:])):
                r = meshes[side].process(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
                if r.multi_face_landmarks:
                    p = r.multi_face_landmarks[0].landmark
                    gaps[side].append((t, abs(p[13].y - p[14].y) / (abs(p[10].y - p[152].y) + 1e-6)))
            t += 1 / fps
    out = {}
    for i, s in enumerate(sents):
        if not any(a <= s['start'] < b for a, b in windows):
            continue
        v = {k: [g for t, g in gaps[k] if s['start'] <= t <= s['end']] for k in gaps}
        out[i] = tuple(round(float(np.std(v[k])) * 100, 2) if len(v[k]) > 2 else None for k in ('L', 'R'))
    return out


def demo():
    key = [{'start': 0, 'end': 1, 'text': 'a', 'speaker': 'HOST'},
           {'start': 1, 'end': 2, 'text': 'b', 'speaker': 'GUEST'},
           {'start': 2, 'end': 3, 'text': 'c', 'speaker': 'HOST'}]
    sents = [dict(k) for k in key]
    assert score(key, sents, ['X', 'Y', 'X'])[0] == 100  # names don't matter
    assert round(score(key, sents, ['X', 'X', 'X'])[0]) == 67
    zero = [dict(k) for k in key]
    zero[2].update(start=2.5, end=2.5)  # zero-length "Yep" keeps its predicted label
    assert score(zero, zero, ['X', 'Y', 'X'])[0] == 100
    words = {'segments': [{'words': [{'word': ' Hi.', 'start': 0, 'end': .3},
                                     {'word': ' Yes', 'start': .4, 'end': .6},
                                     {'word': ' ok', 'start': 2, 'end': 2.2}]}]}
    assert [s['text'] for s in sentences_from_whisper(words)] == ['Hi.', 'Yes', 'ok']
    print('demo ok')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--wav')
    ap.add_argument('--whisper')
    ap.add_argument('--key')
    ap.add_argument('--onnx')
    ap.add_argument('--speakers', type=int, default=0)
    ap.add_argument('--methods', default='earshot,earshot-k,pyannote')
    ap.add_argument('--soniox')
    ap.add_argument('--out', default='bakeoff_results.json')
    ap.add_argument('--demo', action='store_true')
    a = ap.parse_args()
    if a.demo:
        return demo()

    import soundfile as sf
    wav, _ = sf.read(a.wav, dtype='float32')
    dur = len(wav) / 16000
    sents = sentences_from_whisper(json.load(open(a.whisper)))
    key = json.load(open(a.key))
    res = {}

    methods = a.methods.split(',')
    if any(m.startswith('earshot') for m in methods):
        t = time.time()
        embs = embed_sentences(wav, sents, a.onnx)
        t_emb = time.time() - t
        if 'earshot' in methods:
            res['earshot'] = (greedy_match(embs), t_emb)
        if 'earshot-auto' in methods:
            res['earshot-auto'] = (auto_voices(embs, [s['end'] - s['start'] for s in sents]), t_emb)
        if 'earshot-k' in methods and a.speakers:
            res['earshot-k'] = (cluster_k(embs, a.speakers, [s['end'] - s['start'] for s in sents]), t_emb)
    if 'pyannote' in methods:
        t = time.time()
        turns = run_pyannote(a.wav, a.speakers)
        res['pyannote'] = (label_by_overlap(sents, turns), time.time() - t)
        json.dump(turns, open(a.out + '.pyannote_turns.json', 'w'))
    if a.soniox:
        res['soniox'] = (label_by_overlap(sents, soniox_turns(a.soniox)), None)

    report = {}
    windows = sorted({x.get('window', 'all') for x in key})
    for name, (labels, secs) in res.items():
        acc, wrong = score(key, sents, labels)
        per_win = {w: round(score([x for x in key if x.get('window', 'all') == w], sents, labels)[0], 1)
                   for w in windows}
        report[name] = {'percent_right': round(acc, 1), 'per_window': per_win,
                        'voices_found': len(set(labels)),
                        'seconds': round(secs, 1) if secs else None,
                        'x_realtime': round(dur / secs, 1) if secs else None,
                        'wrong': wrong, 'labels': labels}
        print(f"{name:10s} {acc:5.1f}% right  {per_win}  voices={len(set(labels))}  "
              f"time={report[name]['seconds']}s")
    json.dump(report, open(a.out, 'w'), indent=1)


if __name__ == '__main__':
    main()
