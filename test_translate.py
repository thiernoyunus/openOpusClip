"""Checks for translate.py: subtitle events, line breaks, timing, files."""

import json
import os
import subprocess
import tempfile
import threading
from types import SimpleNamespace

import httpx
import pytest

import reburn
import translate as tr


def _transcript(words):
    """words: list of (text, start, end)."""
    return {"language": "ar", "segments": [{"words": [
        {"word": w, "start": s, "end": e} for w, s, e in words]}]}


class _FakeModels:
    def __init__(self, reply_for):
        self.reply_for = reply_for
        self.prompts = []

    def generate_content(self, model, contents, config=None):
        self.prompts.append(contents)
        events = json.loads(contents.split("Events to translate (JSON):\n", 1)[1].split("\n\nReply", 1)[0])

        class R:
            text = json.dumps({"events": [{"id": e["id"], "text": self.reply_for(e)} for e in events]})
        return R()


class _FakeClient:
    def __init__(self, reply_for):
        self.models = _FakeModels(reply_for)


def test_events_break_on_sentences_and_pauses():
    t = _transcript([
        ("بسم", 0.0, 0.4), ("الله", 0.4, 0.8), ("الرحمن", 0.8, 1.3), ("الرحيم.", 1.3, 1.9),
        ("الحمد", 2.0, 2.4), ("لله", 2.4, 2.8),
        ("رب", 4.0, 4.3), ("العالمين", 4.3, 5.0),  # after a 1.2 s pause
    ])
    ev = tr.segment_events(t)
    assert [e["source"] for e in ev] == ["بسم الله الرحمن الرحيم.", "الحمد لله", "رب العالمين"]
    assert ev[0]["start"] == 0.0 and ev[0]["end"] == 1.9


def test_long_speech_is_split_to_readable_events():
    words = [(f"word{i}", i * 0.3, i * 0.3 + 0.25) for i in range(60)]
    ev = tr.segment_events(_transcript(words))
    assert len(ev) > 1
    assert all(len(e["source"]) <= 2 * tr.MAX_LINE for e in ev)
    assert all(e["end"] - e["start"] <= 6.5 for e in ev)


def test_wrap_two_lines_at_natural_points():
    text = "The Prophet said that whoever believes in Allah should speak good or stay silent"
    out = tr.wrap(text)
    lines = out.split("\n")
    assert len(lines) == 2 and all(len(l) <= tr.MAX_LINE for l in lines)
    assert not lines[0].lower().endswith((" the", " a", " in"))
    assert tr.wrap("Short line.") == "Short line."
    # Prefers breaking after punctuation.
    assert tr.wrap("He came to the masjid early, and he prayed two rak'ahs before.").split("\n")[0].endswith(",")


def test_timing_rules():
    cues = [
        {"start": 0.0, "end": 0.3, "text": "Yes."},  # too short
        {"start": 0.6, "end": 2.0, "text": "Then he said this"},  # 0.3 s gap before
        {"start": 2.2, "end": 12.0, "text": "A very long one"},  # too long, small gap before
    ]
    tr.fix_timing(cues, duration=20)
    # Too short, so it runs on until 2 frames before the next subtitle.
    assert abs(cues[0]["end"] - (cues[1]["start"] - tr.MIN_GAP)) < 1e-3
    # A gap under half a second is closed to 2 frames.
    assert abs(cues[2]["start"] - cues[1]["end"] - tr.MIN_GAP) < 1e-3
    assert cues[2]["end"] - cues[2]["start"] <= tr.MAX_DURATION + 1e-6


def test_translate_keeps_one_translation_per_event():
    t = _transcript([("قال", 0, 0.5), ("النبي.", 0.5, 1.2), ("صلى", 2.5, 3.0), ("الله", 3.0, 3.4)])
    ev = tr.segment_events(t)
    client = _FakeClient(lambda e: f"EN({e['source']})")
    tr.translate_events(ev, client, "m", source="Arabic", target="English", log=lambda *_: None)
    assert [e["text"] for e in ev] == ["EN(قال النبي.)", "EN(صلى الله)"]
    assert "Arabic" in client.models.prompts[0] and "English" in client.models.prompts[0]


def test_srt_vtt_and_range():
    cues = [{"id": 1, "start": 1.0, "end": 2.5, "source": "س", "text": "Line one\nline two"},
            {"id": 2, "start": 61.2, "end": 63.0, "source": "ص", "text": "Later"}]
    srt = tr.to_srt(cues)
    assert "1\n00:00:01,000 --> 00:00:02,500\nLine one\nline two\n" in srt
    assert "00:01:01,200 --> 00:01:03,000" in srt
    assert tr.to_vtt(cues).startswith("WEBVTT")
    assert "س\nLine one" in tr.to_srt(cues, include_source=True)
    ranged = tr.to_srt(cues, start=60, end=62)
    assert "Later" in ranged and "Line one" not in ranged and "00:00:01,200 --> 00:00:02,000" in ranged


def test_burn_writes_video():
    # A Windows user folder can hold any of these characters.
    with tempfile.TemporaryDirectory(prefix="O'Brien, [a]; ") as d:
        src = os.path.join(d, "in.mp4")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=640x360:d=1",
                        "-f", "lavfi", "-i", "sine=d=1", "-shortest", "-pix_fmt", "yuv420p", src], check=True)
        cues = [{"start": 0.2, "end": 0.8, "source": "بسم الله", "text": "In the name of Allah"}]
        for aspect, show in (("original", False), ("9:16", True)):
            out = os.path.join(d, f"out_{aspect.replace(':', 'x')}.mp4")
            tr.burn(src, cues, out, style="bbc", aspect=aspect, show_source=show, start=0.3, end=0.7)
            w, h = tr.probe_size(out)
            assert (w, h) == ((640, 360) if aspect == "original" else (1080, 1920))


def test_burn_reshapes_an_odd_sized_video():
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, "in.mp4")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=426x240:r=10:d=0.5",
                        "-vf", "format=yuv444p,crop=425:239:exact=1", src], check=True)
        assert tr.probe_size(src) == (425, 239)
        for aspect, size in tr.ASPECTS.items():
            if not size:
                continue
            out = os.path.join(d, f"out_{aspect.replace(':', 'x')}.mp4")
            tr.burn(src, [], out, aspect=aspect)
            assert tr.probe_size(out) == size
            sar = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                  "stream=sample_aspect_ratio", "-of", "csv=p=0", out],
                                 capture_output=True, text=True, check=True).stdout.strip()
            num, den = map(int, sar.split(":"))
            assert abs(num / den - 1) < 0.001, aspect  # square pixels (bar rounding)


def _frame_hashes(path, stream):
    return subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-map", stream, "-f", "framemd5", "-"],
                          capture_output=True, text=True, check=True).stdout.splitlines()


def _packet_times(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts",
                          "-of", "csv=p=0", path], capture_output=True, text=True, check=True).stdout
    return sorted(int(x.strip(",")) for x in out.split())


def _exports(d, edit, start=None, end=None, **second):
    """Export, edit the subtitles, export again. Returns (again, a full export
    of the same edit, whether the second one encoded the whole video)."""
    src = os.path.join(d, "in.mp4")
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30000/1001:d=40",
                    "-f", "lavfi", "-i", "sine=d=40", "-shortest", "-preset", "ultrafast",
                    "-pix_fmt", "yuv420p", src], check=True)
    cues = [{"start": i * 2 + 0.1, "end": i * 2 + 1.9, "source": "", "text": f"Subtitle {i}"} for i in range(20)]
    os.makedirs(os.path.join(d, "full"))
    tr.burn(src, cues, os.path.join(d, "one.mp4"), start=start, end=end)
    edit(d, cues)
    tr.burn(src, cues, os.path.join(d, "full", "two.mp4"), start=start, end=end, **second)
    runs, real = [], tr._run_ffmpeg
    tr._run_ffmpeg = lambda args, *a: (runs.append(args), real(args, *a))
    try:
        tr.burn(src, cues, os.path.join(d, "two.mp4"), start=start, end=end, **second)
    finally:
        tr._run_ffmpeg = real
    assert not [n for n in os.listdir(d) if ".part" in n or n.endswith(".tmp")]
    return os.path.join(d, "two.mp4"), os.path.join(d, "full", "two.mp4"), any("-frames:v" not in r for r in runs)


def test_second_export_redoes_only_what_changed():
    def fix_a_typo(d, cues):
        cues[10]["text"] = "Corrected"

    for start, end in ((None, None), (3.21, 37.0)):
        with tempfile.TemporaryDirectory() as d:
            again, full, from_zero = _exports(d, fix_a_typo, start, end)
            assert not from_zero
            assert _packet_times(again) == _packet_times(full)
            assert _frame_hashes(again, "0:a") == _frame_hashes(full, "0:a")
            # Same picture as a full export, frame by frame (a subtitle that
            # switched one frame early or late would score far below this).
            log = os.path.join(d, "ssim.log")
            subprocess.run(["ffmpeg", "-v", "error", "-i", again, "-i", full, "-lavfi", "ssim=stats_file=ssim.log",
                            "-f", "null", "-"], check=True, cwd=d)  # a Windows path would need escaping
            with open(log) as f:
                scores = [float(line.split("All:")[1].split()[0]) for line in f]
            assert len(scores) == len(_packet_times(full)) and min(scores) > 0.97, min(scores)


def test_second_export_starts_over_when_it_must(monkeypatch):
    runs = []

    def no_ffmpeg(args, *_):
        runs.append("part" if "-frames:v" in args else "whole")
        raise RuntimeError("stopped")

    with tempfile.TemporaryDirectory() as d:
        src, one = os.path.join(d, "in.mp4"), os.path.join(d, "one.mp4")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=20", src], check=True)
        cues = [{"start": i * 2 + 0.1, "end": i * 2 + 1.9, "source": "", "text": f"Subtitle {i}"} for i in range(10)]
        tr.burn(src, cues, one)
        typo = [*cues[:5], {**cues[5], "text": "Corrected"}, *cues[6:]]
        monkeypatch.setattr(tr, "_run_ffmpeg", no_ffmpeg)

        def tried(cues=typo, out="two.mp4", **options):
            runs.clear()
            with pytest.raises(RuntimeError, match="stopped"):
                tr.burn(src, cues, os.path.join(d, out), **options)
            return runs

        # One typo: redo a part, and the whole video when that part fails.
        assert tried() == ["part", "whole"]
        assert tried(style="bbc") == ["whole"]
        assert tried(position="top") == ["whole"]
        assert tried(aspect="1:1") == ["whole"]
        assert tried(end=15) == ["whole"]
        assert tried(out="one.mp4") == ["whole"]  # over the earlier export itself
        assert tried([{**c, "text": c["text"] + "!"} for c in cues]) == ["whole"]
        kept = os.stat(src)
        os.utime(src, (1, 1))  # another video in its place
        assert tried() == ["whole"]
        os.utime(src, ns=(kept.st_atime_ns, kept.st_mtime_ns))
        os.truncate(one, 1000)
        assert tried() == ["whole"]
        os.remove(one)
        assert tried() == ["whole"]


def test_third_export_builds_on_the_second():
    def two_rounds(d, cues):
        cues[4]["end"] -= 0.5
        tr.burn(os.path.join(d, "in.mp4"), cues, os.path.join(d, "one_b.mp4"))
        del cues[12]

    with tempfile.TemporaryDirectory() as d:
        again, full, from_zero = _exports(d, two_rounds)
        assert not from_zero
        assert _packet_times(again) == _packet_times(full)
        assert _frame_hashes(again, "0:a") == _frame_hashes(full, "0:a")


def test_uneven_frame_rate_is_not_reused():
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, "in.mp4")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2",
                        "-vf", "select='lt(n,20)+mod(n,3)'", "-fps_mode", "vfr", src], check=True)
        assert tr._clock(src)[2] is False


def test_changed_subtitles_are_found():
    def ass(*lines):
        return "head\n" + "".join(f"Dialogue: 0,0:00:0{a}.00,0:00:0{b}.00,Main,,0,0,0,,{t}\n" for a, b, t in lines)

    base = ass((1, 2, "one"), (3, 5, "two"), (4, 6, "three"))
    assert reburn._changes(base, base) == ([], [(3, 6)])
    assert reburn._changes(base, ass((1, 2, "one"), (3, 5, "two"), (4, 6, "3")))[0] == [(3, 6), (3, 6)]
    # The same two lines the other way round stack differently on screen.
    assert reburn._changes(ass((1, 2, "a"), (1, 2, "b")), ass((1, 2, "b"), (1, 2, "a")))[0]
    assert reburn._changes(base, base.replace("head", "bigger")) is None
    # A stretch may not start while lines overlap: their places depend on
    # which came first. Keyframes at 0, 4 and 8 s; one frame a second.
    assert reburn._stretches([(5, 6)], [(3, 6)], [float(i) for i in range(12)], [0, 4, 8]) == [[0, 8]]


def test_missing_translations_are_asked_again():
    t = _transcript([("قال", 0, 0.5), ("النبي.", 0.5, 1.2), ("صلى", 2.5, 3.0), ("الله", 3.0, 3.4)])
    ev = tr.segment_events(t)
    calls = []

    class Models:
        def generate_content(self, model, contents, config=None):
            ids = [e["id"] for e in json.loads(contents.split("Events to translate (JSON):\n", 1)[1].split("\n\nReply", 1)[0])]
            calls.append(ids)

            class R:
                # First reply skips the second subtitle.
                text = json.dumps({"events": [{"id": i, "text": f"T{i}"} for i in ids[:1]]})
            return R()

    class Client:
        models = Models()

    tr.translate_events(ev, Client(), "m", log=lambda *_: None)
    assert [e["text"] for e in ev] == ["T0", "T1"] and calls == [[0, 1], [1]]


def test_translation_fails_when_lines_stay_missing():
    ev = [{"start": 0, "end": 1, "source": "a"}]
    try:
        tr.translate_events(ev, _FakeClient(lambda e: ""), "m", log=lambda *_: None)
    except RuntimeError:
        return
    raise AssertionError("an empty reply must not pass as a translation")


def _scripted(monkeypatch, *steps):
    """A client that plays steps in order (an exception to raise, or how many
    of the asked lines to answer; None = not JSON). Returns (client, calls, sleeps)."""
    steps, calls, sleeps = list(steps), [], []
    monkeypatch.setattr(tr.time, "sleep", sleeps.append)

    class Models:
        def generate_content(self, model, contents, config=None):
            ids = [e["id"] for e in json.loads(contents.split("Events to translate (JSON):\n", 1)[1].split("\n\nReply", 1)[0])]
            calls.append(ids)
            step = steps.pop(0)
            if isinstance(step, Exception):
                raise step

            class R:
                text = "not json" if step is None else json.dumps(
                    {"events": [{"id": i, "text": f"T{i}"} for i in ids[:step]]})
            return R()

    class Client:
        models = Models()

    return Client(), calls, sleeps


def _events(n=2):
    return [{"start": i, "end": i + 1, "source": "a"} for i in range(n)]


def _translate(client, ev, **kw):
    return tr.translate_events(ev, client, "m", log=lambda *_: None, **kw)


def test_rate_limit_waits_as_told_then_asks_only_for_missing_lines(monkeypatch):
    client, calls, sleeps = _scripted(monkeypatch, 1, RuntimeError("429 quota, retry in 20s"), 9)
    ev = _translate(client, _events())
    assert [e["text"] for e in ev] == ["T0", "T1"]
    assert calls == [[0, 1], [1], [1]] and sleeps == [21]


def test_a_busy_model_is_waited_for_until_the_time_is_up(monkeypatch):
    busy = RuntimeError("503 overloaded")
    client, calls, sleeps = _scripted(monkeypatch, *[busy] * 5, 9)
    ev = _translate(client, _events())
    assert ev[0]["text"] and sleeps == [5, 10, 20, 40, 60]
    client, calls, sleeps = _scripted(monkeypatch, *[busy] * 9)
    with pytest.raises(RuntimeError) as caught:
        _translate(client, _events())
    assert caught.value is busy and sum(sleeps) == 195


@pytest.mark.parametrize("error", [
    RuntimeError("502 ChatGPT stopped early"),
    httpx.ReadTimeout("The read operation timed out"),
])
def test_temporary_errors_back_off_and_do_not_wait_after_the_last_try(monkeypatch, error):
    client, calls, sleeps = _scripted(monkeypatch, error, error, error)
    with pytest.raises(type(error)) as caught:
        _translate(client, _events())
    assert caught.value is error and len(calls) == 3 and sleeps == [5, 10]


def test_bad_key_stops_at_once_with_the_original_error(monkeypatch):
    error = RuntimeError("401 OpenAI error: invalid api key")
    client, calls, sleeps = _scripted(monkeypatch, error)
    with pytest.raises(RuntimeError) as caught:
        _translate(client, _events())
    assert caught.value is error and len(calls) == 1 and sleeps == []


def test_bad_json_is_asked_again_without_waiting(monkeypatch):
    client, calls, sleeps = _scripted(monkeypatch, None, 9)
    _translate(client, _events())
    assert len(calls) == 2 and sleeps == []


def test_interactive_calls_never_wait_past_their_cap(monkeypatch):
    cap = tr.INTERACTIVE_MAX_WAIT
    # A long wait fails right away; short ones add up to at most the cap.
    client, calls, sleeps = _scripted(monkeypatch, RuntimeError("429 retry in 20s"))
    with pytest.raises(RuntimeError, match="429"):
        _translate(client, _events(), max_wait=cap)
    assert len(calls) == 1 and sleeps == []
    client, calls, sleeps = _scripted(monkeypatch, *[RuntimeError("429 retry in 2s")] * 2)
    with pytest.raises(RuntimeError, match="429"):
        tr.translate_clip(_transcript([("a.", 0, 1)]), 0, 1, client, "m", log=lambda *_: None, max_wait=cap)
    assert len(calls) == 2 and sum(sleeps) == 3 <= cap


def test_app_calls_use_the_interactive_cap():
    # Both places a person waits on (retranslate a line, extend a clip).
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "app.py"), encoding="utf-8") as f:
        assert f.read().count("max_wait=translate_mod.INTERACTIVE_MAX_WAIT") == 2


class _BusyClient:
    """Answers every event, or only one request at a time with refuse_parallel."""
    def __init__(self, base_url=None, refuse_parallel=False):
        self.lock, self.now, self.peak, self.prompts = threading.Lock(), 0, 0, []
        self.models, self.settings = self, SimpleNamespace(base_url=base_url)
        self.refuse_parallel = refuse_parallel

    def generate_content(self, model, contents, config=None):
        with self.lock:
            self.now += 1
            self.peak = max(self.peak, self.now)
            busy = self.refuse_parallel and self.now > 1
            self.prompts.append(contents)
        threading.Event().wait(0.03)
        with self.lock:
            self.now -= 1
        if busy:
            raise RuntimeError("429 rate limit")
        ids = [e["id"] for e in json.loads(contents.split("Events to translate (JSON):\n", 1)[1].split("\n\nReply", 1)[0])]
        return SimpleNamespace(text=json.dumps({"events": [{"id": i, "text": f"T{i}"} for i in ids]}))


def test_long_translation_runs_side_by_side_and_keeps_order():
    client = _BusyClient()
    ev = _translate(client, _events(1000))
    assert [e["text"] for e in ev] == [f"T{i}" for i in range(1000)]
    assert 1 < client.peak <= tr.PARALLEL_CALLS
    # Every later batch is shown finished translations, so terms stay the same.
    assert all('"translation": "T' in p for p in client.prompts[1:])


def test_local_model_gets_one_request_at_a_time():
    client = _BusyClient(base_url="http://localhost:11434/v1")
    _translate(client, _events(300))
    assert client.peak == 1


def test_provider_that_refuses_parallel_requests_still_finishes(monkeypatch):
    monkeypatch.setattr(tr.time, "sleep", lambda s: None)
    ev = _translate(_BusyClient(refuse_parallel=True), _events(1000))
    assert [e["text"] for e in ev] == [f"T{i}" for i in range(1000)]


def test_a_lasting_failure_stops_the_queued_requests():
    client, real = _BusyClient(), _BusyClient.generate_content

    def fail_second_batch(model, contents, config=None):
        if '"id": 60,' in contents:
            raise RuntimeError("401 bad key")
        return real(client, model, contents, config)

    client.generate_content = fail_second_batch
    with pytest.raises(RuntimeError, match="401"):
        _translate(client, _events(3000))
    assert len(client.prompts) < 20  # of 50


def test_a_stop_ends_the_side_by_side_requests():
    client, stop = _BusyClient(), threading.Event()

    def log(message):
        if "Translated 60/" in message:  # the first batch is in, the rest is about to start
            stop.set()

    with pytest.raises(tr.Stopped):
        tr.translate_events(_events(3000), client, "m", log=log, stop=stop)
    assert len(client.prompts) == 1


if __name__ == "__main__":  # without this, `python test_translate.py` "passes" having run nothing
    raise SystemExit(pytest.main([__file__]))
