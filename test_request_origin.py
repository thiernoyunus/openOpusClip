"""Other websites open in the same browser must not be able to control the app."""
import asyncio
from unittest.mock import patch

import httpx

import app


def _delete(client_address="127.0.0.1", **headers):
    async def send():
        transport = httpx.ASGITransport(app=app.app, client=(client_address, 1))
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
            return await client.delete("/api/jobs/no-such-project/clips/0", headers=headers)
    return asyncio.run(send()).status_code


def test_other_websites_cannot_change_anything():
    assert _delete(origin="https://evil.example") == 403
    assert _delete(origin="null") == 403


def test_the_apps_own_pages_and_tools_still_can():
    assert _delete() == 404  # scripts and the MCP server send no Origin
    assert _delete(origin="http://127.0.0.1:8000") == 404
    proxied = {"origin": "http://localhost:5175", "x-forwarded-host": "localhost:5175"}
    assert _delete(**proxied) == 404
    with patch.object(app, "ALLOWED_ORIGINS", ["https://clips.example.com"]):
        assert _delete(origin="https://clips.example.com") == 404


def test_the_chatgpt_sign_in_stays_on_this_computer():
    async def status(address):
        transport = httpx.ASGITransport(app=app.app, client=(address, 1))
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return (await client.get("/api/ai/chatgpt/status")).status_code
    with patch.dict("os.environ"):
        app.os.environ.pop("CHATGPT_ALLOW_REMOTE", None)
        assert asyncio.run(status("192.168.1.20")) == 403
        assert asyncio.run(status("127.0.0.1")) == 200
