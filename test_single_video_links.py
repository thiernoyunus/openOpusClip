from unittest.mock import patch

import pytest

import main


def _lookup_options():
    """The options download_youtube_video hands to yt-dlp for its first lookup."""
    seen = {}

    class Stop(Exception):
        pass

    def capture(opts):
        seen.update(opts)
        raise Stop

    with patch.object(main.yt_dlp, "YoutubeDL", capture), pytest.raises(Stop):
        main.download_youtube_video("https://www.youtube.com/watch?v=x&list=y")
    return seen


def test_link_from_a_playlist_downloads_only_that_video():
    assert _lookup_options()["noplaylist"] is True
