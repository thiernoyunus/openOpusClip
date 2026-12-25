from unittest.mock import patch

import s3_uploader


def test_full_source_video_is_not_backed_up(tmp_path):
    for name in ("original.mp4", "talk_clip_1.mp4", "talk_clip_1_source.mp4", "talk_metadata.json"):
        (tmp_path / name).write_bytes(b"x")
    with patch.object(s3_uploader, "upload_file_to_s3") as upload:
        s3_uploader.upload_job_artifacts(str(tmp_path), "job")
    assert {c.args[2] for c in upload.call_args_list} == {
        "job/talk_clip_1.mp4", "job/talk_clip_1_source.mp4", "job/talk_metadata.json"}
