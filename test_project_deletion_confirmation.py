"""A project card must only be removed when its folder was actually deleted."""
import asyncio
import tempfile
from pathlib import Path
from unittest.mock import patch

import app


def test_delete_reports_whether_the_folder_was_removed():
    with tempfile.TemporaryDirectory() as root:
        folder = Path(root) / "delete-test"
        folder.mkdir()
        (folder / "clip.mp4").write_bytes(b"saved clip")
        with patch.object(app, "OUTPUT_DIR", root), patch.object(app, "kill_job_process", return_value=False):
            with patch.object(app.shutil, "rmtree"):
                result = asyncio.run(app.delete_job("delete-test"))
            assert result["removed"] is False
            assert (folder / "clip.mp4").read_bytes() == b"saved clip"
            result = asyncio.run(app.delete_job("delete-test"))
            assert result["removed"] is True
            assert not folder.exists()


if __name__ == "__main__":
    test_delete_reports_whether_the_folder_was_removed()
    print("project deletion confirmation passed")
