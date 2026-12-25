"""Zernio reads share one connection; writes never do."""

import asyncio
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

import httpx

import app


class _Stub(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        super().setup()
        self.served = 0
        self.server.connections += 1

    def _reply(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.server.seen.append((self.command, self.headers.get("Authorization"), self.headers.get("Cookie")))
        if self.served >= self.server.max_per_connection:
            # Same as an idle connection dying just as we reuse it: no reply at all.
            self.close_connection = True
            return
        self.served += 1
        body = b'{"ok": true}'
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Set-Cookie", "session=secret; Path=/")
        self.end_headers()
        self.wfile.write(body)
        if self.server.close_after_reply:
            self.close_connection = True  # without announcing it

    do_GET = do_POST = do_PUT = do_DELETE = _reply

    def log_message(self, *args):
        pass


class ZernioConnectionTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Stub)
        self.server.daemon_threads = True
        self.server.connections = 0
        self.server.seen = []
        self.server.max_per_connection = 1000
        self.server.close_after_reply = False
        threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        p = patch.object(app, "ZERNIO_API", f"http://127.0.0.1:{self.server.server_port}")
        p.start()
        self.addCleanup(p.stop)

    def run_calls(self, *calls, pause=0):
        """Run (method, key) calls in order on one new event loop, then close like the app does."""
        async def go():
            try:
                for i, (method, key) in enumerate(calls):
                    if i and pause:
                        await asyncio.sleep(pause)
                    self.assertEqual(await app._zernio_request(method, "/x", key), {"ok": True})
            finally:
                await app._close_zernio_client()
        asyncio.run(go())

    def test_reads_reuse_one_connection(self):
        self.run_calls(("GET", "a"), ("GET", "a"))
        self.assertEqual(self.server.connections, 1)

    def test_each_key_sends_its_own_header_and_no_cookies(self):
        self.run_calls(("GET", "a"), ("GET", "b"))
        self.assertEqual(self.server.connections, 1)
        self.assertEqual(self.server.seen, [("GET", "Bearer a", None), ("GET", "Bearer b", None)])

    def test_every_write_uses_a_fresh_connection(self):
        self.run_calls(("GET", "a"), ("POST", "a"), ("PUT", "a"), ("DELETE", "a"), ("GET", "a"))
        self.assertEqual(self.server.connections, 4)  # one shared by the reads, one per write

    def test_read_survives_server_closing_the_idle_connection(self):
        self.server.close_after_reply = True
        self.run_calls(("GET", "a"), ("GET", "a"), pause=0.1)
        self.assertEqual(self.server.connections, 2)

    def test_read_is_retried_once_when_the_reused_connection_dies(self):
        self.server.max_per_connection = 1
        self.run_calls(("GET", "a"), ("GET", "a"))
        self.assertEqual(self.server.connections, 2)
        self.assertEqual(len(self.server.seen), 3)

    def test_failed_write_is_never_sent_twice(self):
        self.server.max_per_connection = 0
        with self.assertRaises(httpx.RemoteProtocolError):
            self.run_calls(("POST", "a"))
        self.assertEqual(len(self.server.seen), 1)

    def test_works_on_a_new_event_loop_without_closing_first(self):
        for _ in range(2):
            asyncio.run(app._zernio_request("GET", "/x", "a"))
        self.assertEqual(self.server.connections, 2)
        asyncio.run(app._close_zernio_client())  # other loop's client: dropped, no error
        self.assertIsNone(app._zernio_client)

    def test_app_shutdown_closes_the_client(self):
        async def go():
            with patch.object(app, "_start_whisper_worker"), patch.object(app, "_stop_whisper_worker"):
                async with app.lifespan(app.app):
                    await app._zernio_request("GET", "/x", "a")
                    client = app._zernio_client
            self.assertTrue(client.is_closed)
        asyncio.run(go())


if __name__ == "__main__":
    unittest.main()
