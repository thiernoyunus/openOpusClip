"""Self-checks for tolerant clip-reply parsing and Retry from a failed stage.

Run: .venv/bin/python test_resume_and_reply_shapes.py
"""
import asyncio
import json
import os
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

import app
import main

CLIP = {"start": 10, "end": 40, "video_title_for_youtube_short": "t"}


def test_reply_shapes_are_accepted():
    shapes = [
        json.dumps({"shorts": [CLIP]}),
        json.dumps([CLIP]),                                  # bare list (the reported failure)
        json.dumps({"clips": [CLIP]}),                       # renamed key
        json.dumps({"result": {"shorts": [CLIP]}}),          # wrapped one level down
        json.dumps([{"shorts": [CLIP]}]),                    # list around the object
        "```json\n" + json.dumps({"shorts": [CLIP]}) + "\n```",
        "Here are the clips:\n" + json.dumps({"shorts": [CLIP]}) + "\nHope it helps!",
        "<think>hmm</think>" + json.dumps({"shorts": [CLIP]}),
    ]
    for text in shapes:
        out = main.parse_clip_response(text)
        assert out["shorts"] == [{**CLIP, "start": 10.0, "end": 40.0}], text


def test_bad_clips_are_dropped_and_empty_is_an_error():
    bad = [{"start": "x", "end": 3}, {"start": 5, "end": 2}, {"start": 50}, {"start": "NaN", "end": 40}, "junk"]
    out = main.parse_clip_response(json.dumps({"shorts": [CLIP] + bad}))
    assert len(out["shorts"]) == 1
    for text in ("[]", '{"error": "no"}', '"just a string"'):
        try:
            main.parse_clip_response(text)
        except main.ReplyShapeError:
            pass
        else:
            raise AssertionError(text)


def test_bad_reply_is_retried_and_saved():
    replies = iter(['{"oops": 1}', json.dumps([CLIP])])

    class FakeModels:
        def generate_content(self, **_kwargs):
            return SimpleNamespace(text=next(replies), usage_metadata=None)

    class FakeClient:
        def __init__(self, api_key):
            self.models = FakeModels()

    with tempfile.TemporaryDirectory() as debug_dir:
        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"}):
            with patch.object(main.llm.genai, "Client", FakeClient):
                out = main.get_viral_clips({"segments": [], "text": ""}, 60, max_retries=3, debug_dir=debug_dir)
        assert out["shorts"][0]["start"] == 10.0
        with open(os.path.join(debug_dir, "ai_reply_attempt_1.txt")) as f:
            assert f.read() == '{"oops": 1}'


def test_clips_past_the_end_of_the_video_are_cut_off_or_dropped():
    shorts = [{"start": 5.0, "end": 25.0}, {"start": 100.0, "end": 120.0}, {"start": 19.9, "end": 40.0}]
    assert main._clips_inside_video({"shorts": shorts}, 20.0)["shorts"] == [{"start": 5.0, "end": 20.0}]
    try:
        main._clips_inside_video({"shorts": shorts[1:]}, 20.0)
    except main.ReplyShapeError:
        pass
    else:
        raise AssertionError("no clip left must ask the model again")


def _with_output_dir(fn):
    previous = app.OUTPUT_DIR, app.UPLOAD_DIR
    with tempfile.TemporaryDirectory() as out, tempfile.TemporaryDirectory() as up:
        app.OUTPUT_DIR, app.UPLOAD_DIR = out, up
        try:
            fn(out, up)
        finally:
            app.OUTPUT_DIR, app.UPLOAD_DIR = previous


def test_retry_point_follows_saved_files():
    def run(out, _up):
        job_id = "t-retry-point"
        d = os.path.join(out, job_id)
        os.makedirs(d)
        job = {"status": "failed", "retry_spec": {"input_args": ["-u", "https://x"], "option_args": []}}
        assert app._retry_point(job_id, job) == "download"
        video = os.path.join(d, "Episode.mp4")
        open(video, "w").close()
        main.write_resume_checkpoint(d, input_video=video, video_title="Episode", input_owned=True)
        assert app._retry_point(job_id, job) == "transcribe"
        with open(os.path.join(d, main.RESUME_TRANSCRIPT_FILE), "w") as f:
            json.dump({"segments": [], "text": ""}, f)
        main.write_resume_checkpoint(d, transcript=main.RESUME_TRANSCRIPT_FILE)
        assert app._retry_point(job_id, job) == "analyze"
        # A path outside the job folder is never trusted.
        main.write_resume_checkpoint(d, input_video="/etc/passwd")
        assert app._retry_point(job_id, job) == "download"
        job["retry_spec"]["input_args"] = ["-i", "/gone.mp4"]
        assert app._retry_point(job_id, job) is None
    _with_output_dir(run)


def test_failed_upload_is_kept_and_retry_reuses_transcript():
    def run(out, up):
        job_id = "t-retry-upload"
        d = os.path.join(out, job_id)
        os.makedirs(d)
        upload = os.path.join(up, f"{job_id}_talk.mp4")
        open(upload, "w").close()
        main.write_resume_checkpoint(d, input_video=upload, video_title="talk", input_owned=False)
        with open(os.path.join(d, main.RESUME_TRANSCRIPT_FILE), "w") as f:
            json.dump({"segments": [], "text": ""}, f)
        main.write_resume_checkpoint(d, transcript=main.RESUME_TRANSCRIPT_FILE)
        app.jobs[job_id] = {
            "status": "failed", "logs": [], "created_at": 1,
            "retry_spec": {
                "input_args": ["-i", upload],
                "option_args": ["--whisper-model", "base", "--aspect-ratio", "9:16"],
                "transcription_engine": "whisper",
                "upload_path": upload,
            },
        }
        try:
            app._keep_source_for_retry(job_id)
            kept = os.path.join(d, os.path.basename(upload))
            assert os.path.isfile(kept) and not os.path.exists(upload)
            assert app._retry_point(job_id, app.jobs[job_id]) == "analyze"

            request = SimpleNamespace(headers={"X-Gemini-Key": "k"})
            with patch.object(app, "_request_ai", lambda _r: main.llm.build_settings(api_key="k")), \
                    patch.object(app, "job_queue", asyncio.Queue()):
                res = asyncio.run(app.retry_job(job_id, request))
            assert res["retry_from"] == "analyze"
            cmd = app.jobs[job_id]["cmd"]
            assert cmd[cmd.index("-i") + 1] == os.path.abspath(kept)
            assert cmd[cmd.index("--transcript-file") + 1].endswith(main.RESUME_TRANSCRIPT_FILE)
            assert "--input-owned" in cmd and cmd[cmd.index("--video-title") + 1] == "talk"
            assert cmd[-2:] == ["-o", d] and "--whisper-model" in cmd
            assert app.jobs[job_id]["status"] == "queued"
            # Inputs remain available when no saved clips are at risk.
            assert os.path.isfile(kept)
        finally:
            app.jobs.pop(job_id, None)
    _with_output_dir(run)


def test_retry_spec_survives_project_list_rehydration():
    def run(out, _up):
        job_id = "t-retry-rehydrate"
        os.makedirs(os.path.join(out, job_id))
        spec = {"input_args": ["-u", "https://x"], "option_args": []}
        app.jobs[job_id] = {"status": "failed", "result": None, "retry_spec": spec}
        try:
            app._persist_result(job_id)
            app.jobs.pop(job_id)
            asyncio.run(app.get_all_status())
            assert app.jobs[job_id]["retry_spec"] == spec
            assert app._retry_point(job_id, app.jobs[job_id]) == "download"
        finally:
            app.jobs.pop(job_id, None)
    _with_output_dir(run)


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_"):
            fn()
            print(f"  ok  {name}")
    print("test_resume_and_reply_shapes: all assertions passed")
