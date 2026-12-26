import json
import os
import platform
import subprocess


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
    # ponytail: CPU fallback. veryfast for both: at crf17 a final looks the same
    # as the old medium/crf18 (within 0.5 dB, ~10-18% bigger) for under half the CPU.
    if quality == 'final':
        args = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p']
    else:
        args = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p']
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
    reencode is set (the fallback for parts whose streams don't match)."""
    codecs = ([*video_codec_args('intermediate', keyframe_interval=15), '-c:a', 'aac']
              if reencode else ['-c', 'copy'])
    return ['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', list_path, *codecs, out_path]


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
