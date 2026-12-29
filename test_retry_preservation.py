"""Retry must never remove or replace a failed project's saved work."""

import asyncio
import contextlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx

import app
import ffmpeg_utils
import main

fcntl = ffmpeg_utils.fcntl  # None on Windows


class RetryTestCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.output = Path(self.temp.name)
        self.job_id = "retry-test"
        self.folder = self.output / self.job_id
        self.folder.mkdir()
        self.source = self.folder / "episode.mp4"
        self.source.write_bytes(b"original video")
        self.transcript = self.folder / "resume_transcript.json"
        self.transcript.write_text('{"segments": []}')
        (self.folder / "resume.json").write_text(json.dumps({
            "input_video": str(self.source),
            "video_title": "episode",
            "input_owned": True,
            "transcript": self.transcript.name,
        }))
        self.job = {
            "status": "failed", "logs": ["failed"], "result": None,
            "retry_spec": {"input_args": ["-u", "https://example.test/video"],
                           "option_args": [], "transcription_engine": "whisper"},
        }
        app.jobs[self.job_id] = self.job
        self.addCleanup(app.jobs.pop, self.job_id, None)
        self.queue = asyncio.Queue()
        for p in (
            patch.object(app, "OUTPUT_DIR", str(self.output)),
            patch.object(app, "job_queue", self.queue),
            patch.object(app, "_request_ai", return_value=app.llm.build_settings(api_key="test")),
        ):
            p.start()
            self.addCleanup(p.stop)

    def contents(self):
        """The project's files, without the claim that runs leave there on Windows."""
        return {p.name: p.read_bytes() for p in self.folder.iterdir()
                if p.name != ffmpeg_utils.RUN_LOCK_FILE}

    def request_retry(self):
        async def request():
            transport = httpx.ASGITransport(app=app.app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                return await client.post(f"/api/jobs/{self.job_id}/retry")
        return asyncio.run(request())


class RetryPreservationTests(RetryTestCase):
    def test_saved_clip_and_edits_remain_recoverable_after_restart(self):
        framing = {"editedAt": "2026-12-08", "textOverlays": [{"text": "My edit"}]}
        saved = {
            "episode_clip_1.mp4": b"finished clip",
            "episode_clip_1_source.mp4": b"editor source",
            "episode_clip_1.framing.json": json.dumps(framing).encode(),
            "episode_clip_1_render.mp4": b"edited export",
            "clip_0_asset_12345678.png": b"overlay",
            "episode_metadata.json": b'{"shorts": [{"start": 1, "end": 2}]}',
        }
        for name, content in saved.items():
            (self.folder / name).write_bytes(content)
        self.job["result"] = {"clips": [{
            "video_url": f"/videos/{self.job_id}/episode_clip_1_render.mp4",
            "framing_url": f"/videos/{self.job_id}/episode_clip_1.framing.json",
        }]}
        app._persist_result(self.job_id)
        before = self.contents()

        response = self.request_retry()
        self.assertEqual(response.status_code, 409)
        self.assertIn(str(self.folder), response.json()["detail"])
        self.assertIn("start a new project", response.json()["detail"])
        self.assertEqual(self.job["status"], "failed")
        self.assertTrue(self.queue.empty())
        self.assertEqual(before, self.contents())

        # Rehydrate as a fresh server would, and read the actual saved edit
        # from the address the editor loads it from.
        app.jobs.pop(self.job_id)

        async def read_saved_project():
            transport = httpx.ASGITransport(app=app.app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                status = await client.get(f"/api/status/{self.job_id}")
                clip = status.json()["result"]["clips"][0]
                edit = await client.get(clip["framing_url"])
                video = await client.get(clip["video_url"])
                return status, edit, video

        video_mount = next(route for route in app.app.routes if getattr(route, "path", None) == "/videos")
        with patch.object(video_mount.app, "all_directories", [str(self.output)]):
            status, edit, video = asyncio.run(read_saved_project())
        self.assertEqual(status.status_code, 200)
        self.assertEqual(status.json()["result"], self.job["result"])
        self.assertEqual(edit.status_code, 200)
        self.assertEqual(edit.json(), framing)
        self.assertEqual(video.status_code, 200)
        self.assertEqual(video.content, b"edited export")

    def test_any_possible_saved_output_blocks_retry_even_without_a_result(self):
        for name in (
            "episode_metadata.json", "episode_clip_1.mp4",
            "episode_clip_1_source.mp4", "episode_clip_1.framing.json",
            "clip_0_music.mp3", "clip_0_asset_12345678.png", "original.mp4",
            "a-custom-render.mp4",
        ):
            with self.subTest(name=name):
                path = self.folder / name
                path.write_bytes(b"keep me")
                response = self.request_retry()
                self.assertEqual(response.status_code, 409)
                self.assertEqual(path.read_bytes(), b"keep me")
                self.assertEqual(self.job["status"], "failed")
                self.assertTrue(self.queue.empty())
                path.unlink()

    def test_result_snapshot_and_unreadable_snapshot_are_protected(self):
        snapshot = self.folder / "result.json"
        for content in ('{"result":{"clips":[{"title":"saved"}]}}', '{broken'):
            with self.subTest(content=content):
                snapshot.write_text(content)
                response = self.request_retry()
                self.assertEqual(response.status_code, 409)
                self.assertEqual(snapshot.read_text(), content)
                self.assertTrue(self.queue.empty())

    def test_a_broken_off_download_does_not_block_retry(self):
        for name in ("Episode.f137.mp4.part", "Episode.f137.mp4.ytdl", "Episode.f140.m4a",
                     "Episode.f137.mp4.part-Frag12", "Episode_metadata.json.tmp"):
            (self.folder / name).write_bytes(b"half a video")
        self.assertFalse(app._retry_has_saved_data(str(self.folder), self.job))

    def test_input_named_like_a_clip_is_not_used_as_a_safe_exception(self):
        risky = self.folder / "episode_clip_1.mp4"
        self.source.rename(risky)
        (self.folder / "resume.json").write_text(json.dumps({
            "input_video": str(risky), "transcript": self.transcript.name,
        }))
        response = self.request_retry()
        self.assertEqual(response.status_code, 409)
        self.assertEqual(risky.read_bytes(), b"original video")
        self.assertTrue(self.queue.empty())

    def test_retry_without_saved_output_still_reuses_source_and_transcript(self):
        app._persist_result(self.job_id)
        snapshot = (self.folder / "result.json").read_bytes()
        debug = self.folder / "ai_reply_attempt_1.txt"
        debug.write_text("previous failed reply")
        response = self.request_retry()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["retry_from"], "analyze")
        self.assertEqual(self.job["status"], "queued")
        self.assertEqual(self.queue.get_nowait(), self.job_id)
        self.assertIn(str(self.source), self.job["cmd"])
        self.assertIn(str(self.transcript), self.job["cmd"])
        self.assertEqual((self.folder / "result.json").read_bytes(), snapshot)
        self.assertEqual(debug.read_text(), "previous failed reply")

    def test_failed_directory_check_blocks_retry(self):
        with patch.object(app.os, "listdir", side_effect=OSError("not readable")):
            response = self.request_retry()
        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.job["status"], "failed")
        self.assertTrue(self.queue.empty())


class FinishClipsTests(RetryTestCase):
    """A failed job whose clips were chosen: Retry makes only the missing ones."""

    def setUp(self):
        super().setUp()
        self.shorts = [{"start": n * 10, "end": n * 10 + 5} for n in range(4)]
        self.write_metadata()
        for number in (1, 2, 4):
            self.finish(number)
        p = patch.object(app, "media_duration", side_effect=lambda path: 5.0 if Path(path).read_bytes() == b"whole" else None)
        p.start()
        self.addCleanup(p.stop)

    def write_metadata(self):
        (self.folder / "episode_metadata.json").write_text(json.dumps({
            "shorts": self.shorts, "transcript": {"segments": []}}))

    def finish(self, number):
        for suffix in (".mp4", "_source.mp4"):
            (self.folder / f"episode_clip_{number}{suffix}").write_bytes(b"whole")
        (self.folder / f"episode_clip_{number}.framing.json").write_text('{"segments": [{"id": "seg-0"}]}')

    def assert_makes(self, numbers):
        before = self.contents()
        response = self.request_retry()
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["retry_from"], "clips")
        cmd = self.job["cmd"]
        self.assertEqual(cmd[cmd.index("--clip-numbers") + 1], numbers)
        self.assertEqual(cmd[cmd.index("--finish-clips") + 1], str(self.folder / "episode_metadata.json"))
        self.assertEqual(before, self.contents())

    def assert_refused(self):
        before = self.contents()
        response = self.request_retry()
        self.assertEqual(response.status_code, 409)
        self.assertEqual(before, self.contents())
        self.assertEqual(self.job["status"], "failed")
        self.assertTrue(self.queue.empty())

    def test_makes_only_the_missing_clip_and_keeps_showing_the_others(self):
        self.job["result"] = {"clips": [{"title": "one"}]}
        self.assert_makes("3")
        self.assertEqual(self.job["result"], {"clips": [{"title": "one"}]})

    def test_half_made_files_do_not_count_as_a_clip(self):
        for suffix in app._UNFINISHED_CLIP_FILES:
            (self.folder / f"episode_clip_3{suffix}").write_bytes(b"whole")
        self.assert_makes("3")

    def test_deleted_clips_are_not_made_again(self):
        self.shorts[2]["deleted"] = True
        self.write_metadata()
        self.assert_makes("")

    def test_edited_and_rendered_clips_are_left_out(self):
        self.shorts[0]["video_url"] = "/videos/retry-test/episode_clip_1_render.mp4"
        self.write_metadata()
        (self.folder / "episode_clip_1_render.mp4").write_bytes(b"render")
        (self.folder / "clip_0_music.mp3").write_bytes(b"music")
        # What the editor saves: "clips", no "segments".
        (self.folder / "episode_clip_2.framing.json").write_text(
            '{"version": 3, "editedAt": "2026-12-26", "clips": [{"id": "clip-0"}]}')
        self.assert_makes("3")

    def test_job_options_stay_the_same(self):
        self.job["retry_spec"]["option_args"] = ["--aspect-ratio", "1:1", "--translate-clips"]
        self.assert_makes("3")
        self.assertIn("--translate-clips", self.job["cmd"])
        self.assertIn("1:1", self.job["cmd"])

    def test_anything_unclear_is_refused(self):
        framing = "episode_clip_1.framing.json"
        for name, content in (
            ("episode_clip_1.mp4", b"half"), ("episode_clip_1_source.mp4", b"half"),
            (framing, b"{broken"), (framing, b"{}"),
            ("episode_clip_3_render.mp4", b"render of an unfinished clip"),
            ("episode_metadata.json", b"{broken"), ("other_metadata.json", b"{}"),
        ):
            with self.subTest(name=name, content=content):
                path = self.folder / name
                saved = path.read_bytes() if path.exists() else None
                path.write_bytes(content)
                self.assert_refused()
                path.unlink() if saved is None else path.write_bytes(saved)
        self.shorts[2]["video_url"] = "/videos/retry-test/mine.mp4"
        self.write_metadata()
        self.assert_refused()

    def test_source_that_a_clip_would_overwrite_is_refused(self):
        self.source.rename(self.folder / "episode_clip_3.mp4")
        main.write_resume_checkpoint(str(self.folder), input_video=str(self.folder / "episode_clip_3.mp4"))
        self.assert_refused()

    def test_trailer_and_translate_projects_are_still_refused(self):
        for mode in ("trailer", "translate"):
            self.job["retry_spec"]["option_args"] = ["--mode", mode]
            self.assert_refused()

    def stop_app(self, **snapshot):
        """The server is gone while the job runs; a new one starts."""
        self.job.update({"status": "processing", **snapshot})
        app._persist_result(self.job_id)
        app.jobs.pop(self.job_id)
        return app._load_persisted_result(self.job_id)

    def test_project_stopped_with_the_app_can_be_retried(self):
        upload = self.output / "uploads" / "talk.mp4"
        upload.parent.mkdir()
        self.source.rename(upload)
        self.source = self.folder / "talk.mp4"
        main.write_resume_checkpoint(str(self.folder), input_video=str(upload), input_owned=False)
        self.job["retry_spec"]["upload_path"] = str(upload)
        with patch.object(app, "UPLOAD_DIR", str(upload.parent)):
            # Not opened for a long time: the upload is still needed.
            self.job["status"] = "processing"
            app._persist_result(self.job_id)
            app.jobs.pop(self.job_id)
            app._prune_uploads(os.path.getmtime(upload) + 10 * app.UPLOAD_RETENTION_SECONDS)
            self.assertTrue(upload.exists())
            snap = app._load_persisted_result(self.job_id)
        self.assertEqual(snap["status"], "failed")
        self.assertEqual([bool(c.get("pending")) for c in snap["result"]["clips"]], [False, False, True, False])
        self.assertTrue(self.source.exists())
        self.job = app.jobs[self.job_id] = app._job_from_snapshot(snap)
        self.assert_makes("3")

    def test_project_that_was_just_finished_when_the_app_stopped_is_complete(self):
        self.finish(3)
        main.clear_resume_checkpoint(str(self.folder))
        self.assertEqual(self.stop_app()["status"], "completed")

    def test_finished_project_that_was_making_more_clips_stays_complete(self):
        self.assertEqual(self.stop_app(retry_spec=None, result={"clips": []})["status"], "completed")

    def test_nothing_is_touched_while_an_old_run_still_works(self):
        for windows in (False, True):
            with self.subTest(windows=windows), (fake_windows() if windows else contextlib.nullcontext()):
                run = ffmpeg_utils.lock_folder(str(self.folder))
                try:
                    self.assertIsNone(ffmpeg_utils.lock_folder(str(self.folder)))
                    self.assert_refused()
                    self.assertIsNone(self.stop_app())
                finally:
                    os.close(run)
                snap = app._load_persisted_result(self.job_id)
                self.assertEqual(snap["status"], "failed")
                self.job = app.jobs[self.job_id] = app._job_from_snapshot(snap)
        self.assert_makes("3")
        self.assertIn("--claim-folder", self.job["cmd"])

    def test_second_run_stops_before_it_writes_anything(self):
        before = self.contents()
        run = ffmpeg_utils.lock_folder(str(self.folder))
        try:
            second = subprocess.run(
                [sys.executable, "main.py", "--claim-folder", "-i", str(self.source), "-o", str(self.folder),
                 "--finish-clips", str(self.folder / "episode_metadata.json"), "--clip-numbers", "3"],
                capture_output=True, text=True, cwd=os.path.dirname(os.path.abspath(main.__file__)))
        finally:
            os.close(run)
        self.assertEqual(second.returncode, 2, second.stderr[-500:])
        self.assertIn("still being worked on", second.stdout)
        self.assertEqual(before, self.contents())

    def test_file_damaged_by_a_power_cut_is_refused(self):
        for name in ("episode_clip_1.framing.json", "episode_metadata.json", "episode_clip_2.mp4"):
            with self.subTest(name=name):
                path = self.folder / name
                saved = path.read_bytes()
                path.write_bytes(b"")
                self.assert_refused()
                path.write_bytes(saved)

    def test_finished_job_without_clip_choices_can_still_be_retried(self):
        (self.folder / "episode_metadata.json").unlink()
        self.job["status"] = "queued"
        asyncio.run(app.run_job(self.job_id, {"cmd": [sys.executable, "-c", ""], "env": dict(os.environ),
                                              "output_dir": str(self.folder)}))
        self.assertEqual(self.job["failure_code"], "metadata_missing")
        self.assertTrue(self.job["retry_spec"])


@contextlib.contextmanager
def fake_windows():
    """Windows has no fcntl; its msvcrt.locking is played by a lock on the file.
    On Windows itself nothing is faked."""
    if not fcntl:
        yield
        return

    def locking(handle, _mode, _size):
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise PermissionError(13, "Permission denied") from None

    with patch.object(ffmpeg_utils, "fcntl", None), \
            patch.object(ffmpeg_utils, "msvcrt", SimpleNamespace(locking=locking, LK_NBLCK=2), create=True):
        yield


def test_failed_join_leaves_no_clip_and_captions_never_replace_an_edit(tmp_path):
    clip = tmp_path / "a_clip_1.mp4"

    def ffmpeg(command, label, *_args, **_kwargs):
        Path(command[-1]).write_bytes(b"half")
        if label.startswith("Merging"):
            raise main.PipelineFailure("finalize", "disk_full", "full")

    with patch.object(main, "run_logged_command", ffmpeg):
        with unittest.TestCase().assertRaises(main.PipelineFailure):
            main.add_audio_and_save("in.mp4", "v.mp4", str(tmp_path / "a.aac"), str(clip), 30, False, 0, 1)
    assert not clip.exists()

    framing = tmp_path / "a_clip_1.framing.json"
    for edited in ({"editedAt": "2026-12-26"}, {"captionsInitialized": True, "subtitles": None}):
        framing.write_text(json.dumps(edited))
        main.inject_translated_subtitles(str(framing), [])
        assert json.loads(framing.read_text()) == edited


def test_translated_clip_left_without_captions_gets_them_on_retry(tmp_path):
    """An older version added the captions after the last clip, so a run that was
    stopped before that left finished clips without them."""
    source = tmp_path / "talk.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=s=64x36:d=1", str(source)], check=True)
    cues = [{"start": 0.0, "end": 1.0, "text": "Bonjour"}]
    folder = tmp_path / "job"
    folder.mkdir()
    metadata = folder / "talk_metadata.json"
    metadata.write_text(json.dumps({
        "shorts": [{"start": 0, "end": 1, "translation": {"cues": cues}}] * 2, "transcript": {"segments": []}}))
    framing = [folder / f"talk_clip_{n}.framing.json" for n in (1, 2)]
    framing[0].write_text(json.dumps({"segments": [1], "editedAt": "2026-12-26"}))
    framing[1].write_text(json.dumps({"segments": [1]}))
    run = subprocess.run(
        [sys.executable, "main.py", "-i", str(source), "-o", str(folder), "--translate-clips",
         "--target-language", "French", "--finish-clips", str(metadata), "--clip-numbers", ""],
        capture_output=True, text=True, encoding="utf-8", errors="replace", env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        cwd=os.path.dirname(os.path.abspath(main.__file__)))
    assert run.returncode == 0, run.stdout[-800:] + run.stderr[-800:]
    assert json.loads(framing[0].read_text()) == {"segments": [1], "editedAt": "2026-12-26"}
    captions = json.loads(framing[1].read_text())["subtitles"]["captions"]
    assert "Bonjour" in json.dumps(captions)
