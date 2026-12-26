import errno
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient
from starlette.datastructures import UploadFile
import app


class StorageTests(unittest.TestCase):
    def test_upload(self):
        client = TestClient(app.app)
        with tempfile.TemporaryDirectory() as root, patch.multiple(app, UPLOAD_DIR=root, OUTPUT_DIR=root):
            with patch.object(app.shutil, 'disk_usage', return_value=SimpleNamespace(free=164*1024**2)):
                response = client.get(f'/api/process/space?size={100*1024**2}')
                self.assertEqual(response.status_code, 507)
                self.assertIn('164 MiB', response.text)
            for mode in ('normal', 'trailer'):
                with patch.object(UploadFile, 'read', side_effect=[b'partial', OSError(errno.ENOSPC, 'full')]):
                    response = client.post('/api/process', files={'file': ('test.mp4', b'data')},
                                           data={'mode': mode, 'acknowledged': 'true'}, headers={'X-AI-Key': 'test'})
                    self.assertEqual(response.status_code, 507, response.text)
                    self.assertEqual(list(Path(root).iterdir()), [])
            with patch.object(UploadFile, 'write', side_effect=OSError(errno.ENOSPC, 'full')):
                self.assertEqual(client.post('/api/process', files={'file': ('v.mp4', b'abc')},
                                             headers={'X-AI-Key': 'test'}).status_code, 507)

    def test_worker(self):
        for line, expected in [('OSError: [Errno 28] No space left on device', 'disk_full'),
                               ('PermissionError: [Errno 13] Permission denied', 'process_exit')]:
            job = {'logs': [line]}
            app._set_job_failure(job, exit_code=1)
            self.assertEqual(job['failure_code'], expected)
            self.assertEqual('Free up disk space' in job['logs'][-1], expected == 'disk_full')
