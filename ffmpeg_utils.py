import json
import os
import platform
import subprocess
try:
    import fcntl
except ImportError:
    fcntl = None  # Windows
    import msvcrt

# Windows cannot lock a folder, so a run locks this file inside it.
RUN_LOCK_FILE = '.run.lock'


def lock_folder(folder):
    """Claim a project folder for one run. Returns a handle that holds the claim
    until it is closed or this process ends (also by a crash), or None while
    another process holds it."""
    try:
        handle = os.open(folder, os.O_RDONLY) if fcntl else \
            os.open(os.path.join(folder, RUN_LOCK_FILE), os.O_RDWR | os.O_CREAT)
    except OSError:
        return None
    try:
        if fcntl:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        else:
            msvcrt.locking(handle, msvcrt.LK_NBLCK, 1)
    except OSError as e:
        if not fcntl or isinstance(e, BlockingIOError):
            os.close(handle)
            return None
        # A network disk without locks: carry on, as without this check.
    return handle


def video_codec_args(quality='intermediate', keyframe_interval=None):
    """ffmpeg video-encoder args, HW-accelerated on macOS.

    Uses VideoToolbox (h264_videotoolbox) on Darwin for a 3-10x speedup over
    libx264, unless OPENSHORTS_HWACCEL=0. Falls back to libx264 elsewhere.

    quality: 'final' (delivery) or 'intermediate' (cuts/edits, default).
    keyframe_interval: force a GOP size for dense keyframes (editor seek).
    """
    use_hw = platform.system() == 'Darwin' and os.environ.get('OPENSHORTS_HWACCEL', '1') != '0'
    # yuv420p keeps output universally playable (browsers/QuickTime). Encoding
    # from bgr24 rawvideo, ffmpeg can otherwise pick yuv444p → black/unplayable.
    if use_hw:
        # VideoToolbox is bitrate-driven, not CRF; these track the old CRF quality.
        args = ['-c:v', 'h264_videotoolbox', '-b:v', '12M' if quality == 'final' else '8M',
                '-pix_fmt', 'yuv420p']
        if keyframe_interval:
            args += ['-g', str(keyframe_interval)]
        return args
    # ponytail: CPU fallback. At veryfast/crf17 a final looks the same as the old
    # medium/crf18 (within 0.5 dB, ~10-18% bigger) for under half the CPU.
    # Every clip gets an intermediate, so these skip more: half the CPU of
    # veryfast/crf16 for the same quality (within 0.2 dB, 15-40% bigger).
    if quality == 'final':
        args = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p']
    else:
        args = ['-c:v', 'libx264', '-preset', 'superfast', '-crf', '17', '-pix_fmt', 'yuv420p',
                '-x264-params', 'aq-mode=0:subme=0:partitions=none:b-adapt=0']
    if keyframe_interval:
        args += ['-g', str(keyframe_interval), '-keyint_min', str(keyframe_interval), '-sc_threshold', '0']
    return args


def write_concat_list(list_path, paths):
    """Write the file list ffmpeg's concat demuxer reads."""
    with open(list_path, 'w', encoding='utf-8') as f:
        for path in paths:
            # Paths are single-quoted, so escape any quote in a folder or title.
            quoted = os.path.abspath(path).replace("'", "'\\''")
            f.write(f"file '{quoted}'\n")


def concat_command(list_path, out_path, reencode=False):
    """ffmpeg command that joins the listed videos, copying the streams unless
    reencode is set (for parts whose streams don't match). Neither way may add
    a frame: saved framing counts them, and by default ffmpeg fills the few
    milliseconds before the first one."""
    codecs = ([*video_codec_args('intermediate', keyframe_interval=15), '-fps_mode', 'passthrough', '-c:a', 'aac']
              if reencode else ['-c', 'copy'])
    return ['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', list_path, *codecs, out_path]


def same_h264_settings(a, b):
    """Can these videos be joined without re-encoding? Clips cut by an older
    version were encoded differently, and not every player copes with a change
    halfway. VideoToolbox (macOS) was never changed."""
    if 'libx264' not in video_codec_args():
        return True

    def settings(path):
        return subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_data_hash", "md5",
             "-show_entries", "stream=extradata_hash", "-of", "csv=p=0", path],
            capture_output=True, text=True).stdout.strip()
    return settings(a) == settings(b)


def ffprobe_json(path):
    """Run ffprobe and return the parsed JSON (streams + format), or {} on error."""
    try:
        out = subprocess.check_output([
            "ffprobe", "-v", "quiet", "-print_format", "json",
            "-show_streams", "-show_format", path,
        ], stderr=subprocess.DEVNULL)
        return json.loads(out.decode("utf-8", "replace"))
    except (subprocess.CalledProcessError, OSError, ValueError):
        return {}


def media_duration(path):
    """Length in seconds, or None when it can't be read."""
    try:
        return float(ffprobe_json(path)["format"]["duration"])
    except (KeyError, TypeError, ValueError):
        return None


def sound_peaks(path, buckets):
    """The loudest point (0..1) of each of `buckets` equal parts of a file's
    sound, read piece by piece. [] when it has no sound.

    Looks at every 16th sample of the first channel, like the browser code in
    useMediaStrips.js it stands in for.
    """
    import numpy as np  # only needed here; keeps the server's start quick

    info = ffprobe_json(path)
    track = next((s for s in info.get('streams', []) if s.get('codec_type') == 'audio'), None)
    if not track:
        return []
    seconds = float(track.get('duration') or info.get('format', {}).get('duration') or 0)
    if seconds <= 0:  # a live recording, say: without its length the parts can't be placed
        raise ValueError(f'The length of {path} is not known')
    per = max(1, int(seconds * int(track['sample_rate'])) // buckets)
    peaks = []
    with subprocess.Popen([
        'ffmpeg', '-v', 'error', '-nostdin', '-vn', '-i', path, '-map', '0:a:0',
        '-af', 'pan=mono|c0=c0', '-f', 'f32le', '-',
    ], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        for _ in range(buckets):
            part = np.frombuffer(proc.stdout.read(per * 4), dtype='<f4')
            if not part.size:
                break
            peaks.append(float(np.abs(part[::16]).max()))
        proc.kill()  # at most a rounding rest is left
    if not peaks:
        raise ValueError(f'Could not read the sound of {path}')
    return peaks + [0.0] * (buckets - len(peaks))  # the sound ended early
