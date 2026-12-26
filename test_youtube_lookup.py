"""Checks that a YouTube download looks the video up once, not twice.

A fake extractor points yt-dlp at small ffmpeg-made files on a local web server,
so the real format picking, downloading and merging run without YouTube.
"""
import functools
import http.server
import os
import subprocess
import threading

import pytest
import yt_dlp
from yt_dlp.extractor.common import InfoExtractor
from yt_dlp.utils import LazyList

import main

URL = "fake:video"
RealYDL = yt_dlp.YoutubeDL


class _Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


@pytest.fixture(scope="module")
def media(tmp_path_factory):
    root = tmp_path_factory.mktemp("media")
    ff = ["ffmpeg", "-v", "error", "-y"]
    video = ["-f", "lavfi", "-i", "testsrc=s=128x72:d=1:r=10"]
    audio = ["-f", "lavfi", "-i", "sine=d=1"]
    subprocess.run([*ff, *video, *audio, "-shortest", root / "single.mp4"], check=True)
    subprocess.run([*ff, *video, root / "video.mp4"], check=True)
    subprocess.run([*ff, *audio, root / "audio.m4a"], check=True)
    subprocess.run([*ff, "-i", root / "single.mp4", "-c", "copy", "-f", "hls", root / "hls.m3u8"], check=True)
    server = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), functools.partial(_Handler, directory=str(root)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()
    server.server_close()


def _formats(base):
    av = {"vcodec": "avc1", "acodec": "mp4a", "ext": "mp4"}
    return {
        "hls": {**av, "format_id": "hls", "url": f"{base}/hls.m3u8", "protocol": "m3u8_native", "height": 720},
        "video": {**av, "format_id": "video", "url": f"{base}/video.mp4", "acodec": "none", "height": 1080},
        "video-small": {**av, "format_id": "video-small", "url": f"{base}/video.mp4", "acodec": "none", "height": 360},
        "audio": {"format_id": "audio", "url": f"{base}/audio.m4a", "ext": "m4a", "vcodec": "none", "acodec": "mp4a"},
        "single": {**av, "format_id": "single", "url": f"{base}/single.mp4", "height": 360},
    }


@pytest.fixture
def run(monkeypatch, tmp_path):
    """Run download_youtube_video against scripted lookups; the last one repeats."""
    for name in ("YOUTUBE_COOKIES", "YOUTUBE_COOKIES_FILE", "YOUTUBE_COOKIES_FROM_BROWSER"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("YTDLP_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setattr(main.time, "sleep", lambda _: None)

    def _run(*results):
        seen = {"lookups": 0, "formats": None}

        class FakeIE(InfoExtractor):
            _VALID_URL = r"fake:.*"

            def _real_extract(self, url):
                result = results[min(seen["lookups"], len(results) - 1)]
                seen["lookups"] += 1
                return result()

        class FakeYDL(RealYDL):
            def __init__(self, params):
                super().__init__({**params, "proxy": ""}, auto_init=False)
                self.add_info_extractor(FakeIE())

            def process_info(self, info):
                seen["formats"] = info["format_id"]
                return super().process_info(info)

        monkeypatch.setattr(main.yt_dlp, "YoutubeDL", FakeYDL)
        out = tmp_path / f"out{len(os.listdir(tmp_path))}"
        out.mkdir()
        seen["error"] = None
        try:
            path, seen["title"] = main.download_youtube_video(URL, str(out))
            seen["size"] = os.path.getsize(path)
        except Exception as e:
            seen["error"] = e
        return seen

    return _run


def _video(formats):
    return lambda: {"id": "x", "title": "My video", "formats": [dict(f) for f in formats]}


@pytest.mark.parametrize("names,expected", [
    (["hls", "video", "audio", "single"], "hls"),
    (["single", "video-small", "video", "audio"], "video+audio"),
    (["single"], "single"),
])
def test_one_lookup_and_same_format_as_a_full_second_lookup(run, media, monkeypatch, names, expected):
    lookup = _video([_formats(media)[n] for n in names])
    new = run(lookup)
    monkeypatch.setattr(main, "_download_reusing_lookup",
                        lambda ydl, url, info: ydl.extract_info(url, download=True))
    old = run(lookup)
    assert new["error"] is None and old["error"] is None
    assert (new["lookups"], old["lookups"]) == (1, 2)
    assert new["formats"] == old["formats"] == expected
    assert new["size"] == old["size"] > 0
    assert new["title"] == old["title"] == "My_video"


def test_dead_link_gets_one_fresh_lookup(run, media):
    good = _formats(media)["single"]
    dead = {**good, "url": f"{media}/gone.mp4"}
    seen = run(_video([dead]), _video([good]))
    assert seen["error"] is None and seen["lookups"] == 2 and seen["size"] > 0

    seen = run(_video([dead]))
    assert isinstance(seen["error"], yt_dlp.utils.DownloadError)
    assert seen["lookups"] == 2


def test_local_ffmpeg_failure_is_not_looked_up_again(run, media, monkeypatch):
    def broken(self, info):
        raise yt_dlp.utils.PostProcessingError("ffmpeg broke")

    monkeypatch.setattr(yt_dlp.postprocessor.FFmpegMergerPP, "run", broken)
    formats = _formats(media)
    seen = run(_video([formats["video"], formats["audio"]]))
    assert "ffmpeg broke" in str(seen["error"]) and seen["lookups"] == 1


def test_new_upload_hls_is_still_tested_before_it_is_picked(run, media):
    """yt-dlp marks fresh uploads' HLS as untested; a broken one must be skipped."""
    formats = _formats(media)
    broken = {**formats["hls"], "url": f"{media}/gone.m3u8", "__needs_testing": True}
    seen = run(_video([broken, formats["video"], formats["audio"]]))
    assert seen["error"] is None
    assert seen["formats"] == "video+audio" and seen["lookups"] == 1


class _RecordingYDL:
    def __init__(self):
        self.calls = []

    def extract_info(self, url, download):
        self.calls.append((url, download))
        return "fresh"


@pytest.mark.parametrize("info", [
    {"_type": "playlist", "entries": []},
    {"entries": []},
    {"_type": "video", "formats": [{"fragments": lambda ctx: []}]},  # live generator
    {"_type": "video", "live_status": "post_live", "formats": [{"fragments": LazyList(iter([]))}]},
])
def test_playlists_and_live_generators_keep_the_full_lookup(info):
    ydl = _RecordingYDL()
    assert main._download_reusing_lookup(ydl, URL, info) == "fresh"
    assert ydl.calls == [(URL, True)]


def test_failed_lookup_leaves_no_cookie_file(run, monkeypatch, tmp_path):
    monkeypatch.setattr(main.tempfile, "tempdir", str(tmp_path))

    def private():
        raise yt_dlp.utils.ExtractorError("Private video", expected=True)

    monkeypatch.delenv("YOUTUBE_COOKIES_FILE", raising=False)
    monkeypatch.setenv("YOUTUBE_COOKIES", "# Netscape HTTP Cookie File\n")
    seen = run(private)
    assert "Private video" in str(seen["error"])
    assert not list(tmp_path.glob("openshorts_youtube_cookies_*"))


def test_error_text_names_a_block_only_when_youtube_said_so():
    assert "too many requests" not in main._youtube_download_error_message("Private video.")
    assert "Private video." in main._youtube_download_error_message("Private video.")
    assert "too many requests" in main._youtube_download_error_message("HTTP Error 429: Too Many Requests")


def test_long_titles_in_any_script_fit_a_file_name(tmp_path):
    name = main.sanitize_filename("日本語" * 40)
    (tmp_path / f"{name}_clip_12.framing.json.tmp").touch()  # 255 bytes at most
    assert name and set(name) <= set("日本語")
