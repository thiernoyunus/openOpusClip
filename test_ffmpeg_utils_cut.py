import subprocess

import ffmpeg_utils


def test_new_cuts_can_be_joined_to_cuts_from_older_versions(tmp_path, monkeypatch):
    """Extend copies the streams, so both must have the same h264 header."""
    monkeypatch.setattr(ffmpeg_utils.platform, "system", lambda: "Linux")
    older = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p",
             "-g", "15", "-keyint_min", "15", "-sc_threshold", "0"]
    headers = set()
    for name, args in ("old", older), ("new", ffmpeg_utils.video_codec_args("intermediate", keyframe_interval=15)):
        out = str(tmp_path / f"{name}.mp4")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=1",
                        *args, out], check=True)
        headers.add(subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_data_hash", "md5",
             "-show_entries", "stream=extradata_hash", "-of", "csv=p=0", out],
            capture_output=True, text=True, check=True).stdout.strip())
    assert len(headers) == 1 and headers != {""}
