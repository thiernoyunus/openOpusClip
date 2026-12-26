"""PRs #272, #273 and #274 on a real machine. usage: round3.py <main checkout> <PRs checkout> <part>"""
import glob, json, os, platform, re, shutil, subprocess, sys, time

MAIN, NEW, PART = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2]), sys.argv[3]
W = os.path.abspath("Vidéos de Zoë"); os.makedirs(W, exist_ok=True)
BAD = []
def check(name, ok, note=""):
    print(("PASS " if ok else "FAIL ") + name, note, flush=True)
    if not ok: BAD.append(name)
def ff(*a): subprocess.run(["ffmpeg", "-v", "error", "-y", *a], check=True)
def out(*a): return subprocess.run(a, check=True, capture_output=True, text=True, encoding="utf-8").stdout
AUDIO = os.path.join(W, "speech.wav")
if not os.path.exists(AUDIO):
    ff("-i", "jfk.flac", "-af", "apad=pad_dur=1", "-ac", "1", "-ar", "16000", AUDIO)

def reburn():
    sys.path.insert(0, NEW)
    import translate as t
    src = os.path.join(W, "talk.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30000/1001", "-stream_loop", "-1", "-i", AUDIO, "-t", "120",
       "-vf", "noise=alls=6:allf=t", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", src)
    cues = [{"start": i * 4 + .3, "end": i * 4 + 3.7, "text": f"Subtitle number {i} für Zoë", "source": "x"} for i in range(30)]
    edited = [dict(c) for c in cues]; edited[15]["text"] = "A corrected line"
    for aspect in ("original", "9:16"):
        d = os.path.join(W, "a" + aspect.replace(":", "")); e = d + "_full"
        for x in (d, e): shutil.rmtree(x, ignore_errors=True); os.makedirs(x)
        T = []
        for cs, f in ((cues, d + "/one.mp4"), (edited, d + "/two.mp4"), (edited, e + "/two.mp4")):
            a = time.time(); t.burn(src, cs, os.path.normpath(f), aspect=aspect); T.append(time.time() - a)
        print(f"{aspect}: first {T[0]:.1f}s, second {T[1]:.1f}s, second done in full {T[2]:.1f}s")
        check(f"{aspect} second export is faster", T[1] < T[2] / 2)
        A, B = d + "/two.mp4", e + "/two.mp4"
        pts = lambda f: sorted(out("ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "packet=pts", "-of", "csv=p=0", f).split())
        check(f"{aspect} same frame times", pts(A) == pts(B), f"{len(pts(A))} frames")
        md = lambda f: out("ffmpeg", "-v", "error", "-i", f, "-map", "0:a", "-f", "md5", "-")
        check(f"{aspect} same sound", md(A) == md(B))
        log = subprocess.run(["ffmpeg", "-i", A, "-i", B, "-lavfi", "[0:v][1:v]psnr", "-f", "null", "-"], capture_output=True, text=True, encoding="utf-8", errors="replace").stderr
        worst = re.findall(r"PSNR.*min:(\S+)", log)[-1]
        check(f"{aspect} picture", worst == "inf" or float(worst) > 35, f"worst PSNR {worst}")
        if sys.platform == "darwin":
            r = subprocess.run(["swift", os.path.join(os.path.dirname(os.path.abspath(__file__)), "apple.swift"), A, B], capture_output=True, text=True)
            check(f"{aspect} Apple's own player engine", r.returncode == 0, r.stdout.strip() + r.stderr[-600:])

def model():
    code = """
import sys,time; sys.path.insert(0,sys.argv[1]); import transcription as t
a=time.time(); t.ensure_model_downloaded('faster-whisper','base'); t._load_faster_whisper('base','cpu','int8'); print('SECONDS',round(time.time()-a,1))
if t.resolve_backend()=='mlx-whisper':
    a=time.time(); t.ensure_model_downloaded('mlx-whisper','base'); r=t._transcribe_mlx_whisper(sys.argv[2],'base'); print('MLX',round(time.time()-a,1),r['text'][:60])
"""
    def go(repo, **env):
        a = time.time()
        try:
            p = subprocess.run([sys.executable, "-c", code, repo, AUDIO], env={**os.environ, "PYTHONUTF8": "1", **env}, capture_output=True, text=True, encoding="utf-8", timeout=400)
            txt = p.stdout + (p.stderr[-800:] if p.returncode else "")
        except subprocess.TimeoutExpired: return None, "stopped after 400 s"
        return p.returncode, " | ".join(l for l in txt.splitlines() if re.match("SECONDS|MLX|.*Downloading|.*Error", l)) + f" (whole {time.time()-a:.0f}s)"
    blocked = {"HF_ENDPOINT": "http://10.255.255.1"}
    print("first use:", *go(NEW)); print("next, normal connection:", *go(NEW))
    rc, s = go(NEW, **blocked); check("site blocked, new", rc == 0 and "Downloading" not in s, s)
    print("site blocked, main:", *go(MAIN, **blocked))

def trim():
    v = os.path.join(W, "long.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30", "-stream_loop", "-1", "-i", AUDIO, "-t", "1200", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", v)
    words = {}
    for name, repo in (("main", MAIN), ("new", NEW)):
        o = os.path.join(W, "o_" + name); shutil.rmtree(o, ignore_errors=True); os.makedirs(o)
        a = time.time()
        p = subprocess.run([sys.executable, "-u", "main.py", "-i", v, "-o", o, "--skip-analysis", "--trim-start", "600", "--trim-end", "660", "--whisper-model", "base"],
                           cwd=repo, env={**os.environ, "PYTHONUTF8": "1"}, capture_output=True, text=True, encoding="utf-8")
        sec = time.time() - a
        m = glob.glob(o + "/*_metadata.json")
        check(f"trim {name} ran", p.returncode == 0 and bool(m), f"{sec:.0f}s" + ("" if p.returncode == 0 else p.stdout[-1500:] + p.stderr[-1500:]))
        if not m: continue
        tr = json.load(open(m[0], encoding="utf-8"))["transcript"]
        words[name] = [(re.sub(r"\W", "", w["word"].lower()), w["start"]) for s in tr["segments"] for w in s["words"] if 600 <= w["start"] and w["end"] <= 660]
        print(name, "partial:", tr.get("partial"), "words in the trim:", len(words[name]))
    a, b = words.get("main", []), words.get("new", [])
    import difflib
    ops = difflib.SequenceMatcher(None, [w for w, _ in a], [w for w, _ in b], autojunk=False).get_matching_blocks()
    same = sum(m.size for m in ops); gap = sorted(abs(a[m.a+i][1] - b[m.b+i][1]) for m in ops for i in range(m.size))
    check("trim words agree", same >= .85 * max(len(a), 1), f"{same} of {len(a)}, new has {len(b)}, median time gap {gap[len(gap)//2] if gap else None}")

print(platform.platform(), platform.machine(), os.cpu_count(), "cores")
{"reburn": reburn, "model": model, "trim": trim}[PART]()
sys.exit(bool(BAD))
