"""Export a translated video again, redoing only the parts whose subtitles changed.

Burning subtitles into a long video means encoding every frame, which takes
minutes. After fixing one subtitle, all but a few seconds of the new video are
the same as in the last export. So each export leaves a small note next to the
video saying what it was made from. The next one compares notes, encodes only
the stretches that changed and copies the rest from the earlier file.

A stretch always starts and ends where the encoder began afresh (a keyframe),
so it can be swapped without touching its neighbours. Anything unusual returns
False, and the caller encodes the whole video as before.
"""

import glob
import json
import os

NOTE_SUFFIX = ".burn.json"
MAX_REDO = 0.5  # above this share of the video, a full encode is as good


def stamp(path):
    """Changes whenever the file does."""
    st = os.stat(path)
    return [os.path.basename(path), st.st_size, st.st_mtime_ns]


def save_note(out_path, video, recipe, ass):
    """Remember what an export was made from. `recipe` is every setting that
    affects the picture or sound; `ass` is the subtitle file that was drawn."""
    path = os.path.splitext(out_path)[0] + NOTE_SUFFIX
    try:
        note = {"export": stamp(out_path), "video": stamp(video), "recipe": recipe, "ass": ass}
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(note, f, ensure_ascii=False)
        os.replace(path + ".tmp", path)
    except OSError as e:
        print(f"⚠️ Could not save the export note: {e}")


def _seconds(stamp):
    h, m, s = stamp.split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


def _groups(ass):
    """(everything but the lines, {(start, end, lines)}). Lines that overlap in
    time push each other around on screen, so they count as one."""
    head, _, body = ass.partition("Dialogue:")
    groups = []
    lines = [line for line in ("Dialogue:" + body).split("\n") if line.startswith("Dialogue:")]
    timed = [(*(_seconds(t) for t in line.split(",", 3)[1:3]), line) for line in lines]
    for start, end, line in sorted(timed, key=lambda x: x[0]):
        if groups and start < groups[-1][1]:
            groups[-1][1] = max(groups[-1][1], end)
            groups[-1][2].append(line)
        else:
            groups.append([start, end, [line]])
    return head, {(s, e, tuple(ls)) for s, e, ls in groups}


def _changes(old_ass, new_ass):
    """(changed (start, end) times, times of overlapping lines), or None when
    the look itself changed."""
    old_head, old = _groups(old_ass)
    new_head, new = _groups(new_ass)
    if old_head != new_head:
        return None
    return sorted((s, e) for s, e, _ in old ^ new), [(s, e) for s, e, ls in old | new if len(ls) > 1]


def _best_note(out_path, video, recipe, ass):
    """The usable earlier export with the least to redo: (path, changes, overlaps)."""
    source, best = stamp(video), None
    for path in glob.glob(os.path.join(glob.escape(os.path.dirname(out_path) or "."), "*" + NOTE_SUFFIX)):
        try:
            with open(path, encoding="utf-8") as f:
                note = json.load(f)
            export = os.path.join(os.path.dirname(path), note["export"][0])
            if (note["video"] != source or note["recipe"] != recipe or note["export"] != stamp(export)
                    or os.path.abspath(export) == os.path.abspath(out_path)):  # can't read and write one file
                continue
            found = _changes(note["ass"], ass)
        except (OSError, ValueError, KeyError, IndexError, TypeError):
            continue
        if found is None:
            continue
        cost = sum(e - s for s, e in found[0])
        if best is None or cost < best[0]:
            best = (cost, export, *found)
    return best and best[1:]


def _stretches(changes, overlaps, times, keys):
    """Turn changed times into [first, last) frame numbers that start and end on
    keyframes. `times` are the frame times in order, `keys` keyframe numbers."""
    spans = []
    for start, end in changes:
        # A hair of slack, so rounding can only make a stretch longer.
        a = max((k for k in keys if times[k] <= start - 0.02), default=keys[0])
        while a != keys[0] and any(s <= times[a] < e for s, e in overlaps):
            a = keys[keys.index(a) - 1]
        b = min((k for k in keys if times[k] >= end + 0.02), default=len(times))
        if spans and a <= spans[-1][1]:
            spans[-1][1] = max(spans[-1][1], b)
        else:
            spans.append([a, b])
    return spans


def reburn(video, out_path, recipe, ass, offset, encode, on_progress=None):
    """Write out_path by reusing an earlier export. True when it worked.

    offset: where the export starts in the video, in seconds.
    encode(path, seek, count, on_frames): encode `count` frames of the
    video from `seek` seconds in, keeping the picture's own clock, into `path`.
    """
    found = _best_note(out_path, video, recipe, ass)
    if not found:
        return False
    import av  # installed with faster-whisper; slow to load, so only when used

    export, changes, overlaps = found
    pieces = []
    try:
        with av.open(export) as old:
            stream = old.streams.video[0]
            packets = [(p.pts, p.is_keyframe) for p in old.demux(stream) if p.size]
            extradata, base = stream.codec_context.extradata, stream.time_base
        pts = [p for p, _ in packets]
        keys = [i for i, (_, key) in enumerate(packets) if key]
        if not keys or keys[0] != 0 or any(p < pts[k] for k, n in zip(keys, keys[1:] + [len(pts)]) for p in pts[k:n]):
            return False
        times = [float(p * base) for p in sorted(pts)]
        spans = _stretches(changes, overlaps, times, keys)
        total = sum(b - a for a, b in spans)
        if total > MAX_REDO * len(pts):
            return False

        done = 0
        swap = {}  # packet number -> replacement packet
        for n, (a, b) in enumerate(spans):
            piece = f"{os.path.splitext(out_path)[0]}.part{n}.mp4"
            pieces.append(piece)
            # Aim between two frames, so rounding can't pick the wrong one.
            seek = max(0.0, offset + (times[a] - (times[a] - times[a - 1]) / 2 if a else 0.0))
            encode(piece, seek, b - a, lambda frames, at=done: on_progress and on_progress((at + frames) / total * 0.95))
            done += b - a
            with av.open(piece) as new:
                s = new.streams.video[0]
                fresh = [p for p in new.demux(s) if p.size]
                same_setup = s.codec_context.extradata == extradata and s.time_base == base
            if not same_setup or len(fresh) != b - a:
                return False
            shift = pts[a] - fresh[0].pts
            # The piece must show the same frames at the same times.
            if abs(shift * base) > 0.002 or sorted(p.pts + shift for p in fresh) != sorted(pts[a:b]):
                return False
            for i, p in enumerate(fresh, a):
                p.pts += shift
                swap[i] = p

        with av.open(export) as old, av.open(out_path, "w", options={"movflags": "+faststart"}) as out:
            streams = [old.streams.video[0], *old.streams.audio]
            to = {s.index: out.add_stream_from_template(s) for s in streams}
            for s in streams:
                to[s.index].metadata.update(s.metadata)
            out.metadata.update(old.metadata)
            out.set_chapters(old.chapters())
            i = 0
            for p in old.demux(streams):
                if not p.size:
                    continue
                target = to[p.stream.index]
                if p.stream.type == "video":
                    if i in swap:
                        new = swap.pop(i)
                        new.dts = p.dts
                        if new.pts < new.dts:
                            return False
                        p = new
                    i += 1
                p.stream = target
                out.mux(p)
        return i == len(pts) and not swap
    finally:
        for piece in pieces:
            if os.path.exists(piece):
                os.remove(piece)
