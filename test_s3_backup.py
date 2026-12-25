"""upload_job_artifacts: only send videos the bucket does not already hold."""
import os

import pytest

import s3_uploader


class FakeS3:
    def __init__(self):
        self.objects = {}
        self.uploads = []
        self.fail_upload = set()
        self.fail_head = False
        self.on_upload = None

    def head_object(self, Bucket, Key):
        if self.fail_head:
            raise RuntimeError("403")
        body, metadata = self.objects[Key]  # KeyError stands in for a 404
        return {"ContentLength": len(body), "Metadata": metadata}

    def upload_file(self, path, bucket, key, ExtraArgs=None):
        name = key.split("/")[-1]
        self.uploads.append(name)
        if name in self.fail_upload:
            raise RuntimeError("upload failed")
        if self.on_upload:
            hook, self.on_upload = self.on_upload, None
            hook(path)
        with open(path, "rb") as f:
            self.objects[key] = (f.read(), (ExtraArgs or {}).get("Metadata", {}))


@pytest.fixture
def s3(monkeypatch):
    fake = FakeS3()
    fake.clients = 0

    def client():
        fake.clients += 1
        return fake

    monkeypatch.setattr(s3_uploader, "_s3_client", client)
    return fake


@pytest.fixture
def job(tmp_path):
    (tmp_path / "a.mp4").write_bytes(b"aaaa")
    (tmp_path / "b.mp4").write_bytes(b"bbbb")
    (tmp_path / "meta.json").write_text("{}")
    (tmp_path / "temp_x.mp4").write_bytes(b"x")
    return tmp_path


def run(s3, job):
    s3.uploads.clear()
    s3_uploader.upload_job_artifacts(str(job), "job")
    return sorted(s3.uploads)


ALL = ["a.mp4", "b.mp4", "meta.json"]


def test_first_run_uploads_all_with_one_client(s3, job):
    assert run(s3, job) == ALL
    assert s3.clients == 1


def test_second_run_uploads_only_json(s3, job):
    run(s3, job)
    assert run(s3, job) == ["meta.json"]


def test_changed_file_of_same_size_is_uploaded(s3, job):
    run(s3, job)
    stat = os.stat(job / "a.mp4")
    (job / "a.mp4").write_bytes(b"AAAA")
    os.utime(job / "a.mp4", ns=(stat.st_atime_ns, stat.st_mtime_ns))
    assert run(s3, job) == ["a.mp4", "meta.json"]
    assert s3.objects["job/a.mp4"][0] == b"AAAA"


def test_head_error_uploads(s3, job):
    run(s3, job)
    s3.fail_head = True
    assert run(s3, job) == ALL


def test_backup_without_hash_or_with_other_size_is_uploaded(s3, job):
    run(s3, job)
    s3.objects["job/a.mp4"] = (b"aaaa", {})
    s3.objects["job/b.mp4"] = (b"bb", s3.objects["job/b.mp4"][1])
    assert run(s3, job) == ALL


@pytest.mark.parametrize("bad", ALL)
def test_one_failing_upload_does_not_stop_the_others(s3, job, bad):
    s3.fail_upload = {bad}
    assert run(s3, job) == ALL
    assert sorted(s3.objects) == [f"job/{n}" for n in ALL if n != bad]


def test_file_changing_during_upload_leaves_no_wrong_hash(s3, job):
    (job / "b.mp4").unlink()
    (job / "meta.json").unlink()

    def rewrite(path):
        with open(path, "wb") as f:
            f.write(b"changed")

    s3.on_upload = rewrite
    assert run(s3, job) == ["a.mp4", "a.mp4"]
    assert s3.objects["job/a.mp4"] == (b"changed", {})
    # Even back at the original bytes, the stale backup is not trusted.
    (job / "a.mp4").write_bytes(b"aaaa")
    assert run(s3, job) == ["a.mp4"]
    assert s3.objects["job/a.mp4"][0] == b"aaaa"


def test_no_credentials_is_a_silent_no_op(job, monkeypatch, capsys):
    monkeypatch.setattr(s3_uploader, "_s3_client", lambda: None)
    s3_uploader.upload_job_artifacts(str(job), "job")
    assert capsys.readouterr().out == ""
