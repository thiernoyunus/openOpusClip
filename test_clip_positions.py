"""A clip is addressed by its position in the metadata, so its place in the
project's list must match it while other clips are still being made."""
import asyncio
import json
import os
from unittest.mock import patch

import pytest
from fastapi import HTTPException

import app


@pytest.fixture
def folder(tmp_path):
    """A project where only the second of three clips has been made."""
    out = tmp_path / "job"
    out.mkdir()
    (out / "v_metadata.json").write_text(json.dumps({"shorts": [{"start": i, "end": i + 1} for i in range(3)]}))
    (out / "v_clip_1_source.mp4").write_bytes(b"being made")
    (out / "v_clip_2.mp4").write_bytes(b"done")
    with patch.object(app, "OUTPUT_DIR", str(tmp_path)), \
            patch.dict(app.jobs, {"job": {"status": "processing", "logs": [], "created_at": 5}}):
        app._publish_ready_clips("job", str(out))
        yield out


def test_unfinished_clips_keep_their_place(folder):
    clips = app.jobs["job"]["result"]["clips"]
    assert clips[0] == clips[2] == {"pending": True}
    assert clips[1]["video_url"].endswith("v_clip_2.mp4")


def test_deleting_a_finished_clip_leaves_the_others(folder):
    asyncio.run(app.delete_clip("job", 1))
    assert (folder / "v_clip_1_source.mp4").exists()
    assert not (folder / "v_clip_2.mp4").exists()
    shorts = json.loads((folder / "v_metadata.json").read_text())["shorts"]
    assert [bool(s.get("deleted")) for s in shorts] == [False, True, False]


def test_a_failed_project_saved_without_gaps_gets_them_back(folder):
    (folder / "result.json").write_text(json.dumps({"status": "failed", "result": {"clips": [{"start": 1}]}}))
    clips = app._load_persisted_result("job")["result"]["clips"]
    assert [bool(c.get("pending")) for c in clips] == [True, False, True]


def test_an_unfinished_clip_cannot_be_deleted(folder):
    with pytest.raises(HTTPException) as error:
        asyncio.run(app.delete_clip("job", 0))
    assert error.value.status_code == 409


def test_a_failed_delete_record_keeps_the_files(folder):
    with patch.object(app, "_write_json", side_effect=OSError("disk full")), pytest.raises(HTTPException):
        asyncio.run(app.delete_clip("job", 1))
    assert (folder / "v_clip_2.mp4").exists()


def test_deleting_from_a_project_loaded_from_disk_keeps_its_date(folder):
    app._persist_result("job")
    app.jobs.pop("job")
    asyncio.run(app.delete_clip("job", 1))
    assert json.loads((folder / "result.json").read_text())["created_at"] == 5


def test_a_second_extend_of_the_same_clip_is_refused(folder):
    (folder / "original.mp4").write_bytes(b"x")
    (folder / "v_clip_2_source.mp4").write_bytes(b"x")
    pending = {"t": {"status": "pending", "created_at": 1e12, "clip": ("job", 1)}}
    with patch.dict(app.extend_tasks, pending, clear=True), \
            patch.object(app, "_probe_media", return_value={"duration": 100}), \
            pytest.raises(HTTPException) as error:
        asyncio.run(app.extend_clip("job", 1, app.ExtendClipRequest(start_sec=1, end_sec=2), None, None))
    assert error.value.status_code == 409


def test_cleanup_keeps_an_upload_its_job_still_needs(tmp_path):
    for name in ("waiting.mp4", "old.mp4"):
        (tmp_path / name).write_bytes(b"x")
        os.utime(tmp_path / name, (0, 0))
    job = {"status": "queued", "retry_spec": {"upload_path": str(tmp_path / "waiting.mp4")}}
    with patch.object(app, "UPLOAD_DIR", str(tmp_path)), patch.dict(app.jobs, {"job": job}):
        app._prune_uploads(1e9)
    assert os.listdir(tmp_path) == ["waiting.mp4"]


def test_apply_render_stamps_the_edits_that_were_rendered(folder):
    """Edits saved while the export rendered must not count as rendered."""
    (folder / "v_clip_2.framing.json").write_text(json.dumps({"editedAt": "saved-during-render"}))
    req = app.ApplyRenderRequest(job_id="job", clip_index=1, filename="v_clip_2.mp4", edited_at="exported")
    assert asyncio.run(app.apply_render(req))["rendered_edited_at"] == "exported"
    shorts = json.loads((folder / "v_metadata.json").read_text())["shorts"]
    assert shorts[1]["rendered_edited_at"] == "exported"
