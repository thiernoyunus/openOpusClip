"""Retry must never remove or replace a failed project's saved work."""

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

import app


class RetryPreservationTests(unittest.TestCase):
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

    def request_retry(self):
        async def request():
            transport = httpx.ASGITransport(app=app.app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                return await client.post(f"/api/jobs/{self.job_id}/retry")
        return asyncio.run(request())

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
        before = {p.name: p.read_bytes() for p in self.folder.iterdir()}

        response = self.request_retry()
        self.assertEqual(response.status_code, 409)
        self.assertIn(str(self.folder), response.json()["detail"])
        self.assertIn("start a new project", response.json()["detail"])
        self.assertEqual(self.job["status"], "failed")
        self.assertTrue(self.queue.empty())
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.folder.iterdir()})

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
                     "Episode.f137.mp4.part-Frag12"):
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


if __name__ == "__main__":
    unittest.main()
