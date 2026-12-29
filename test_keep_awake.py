"""The computer stays awake exactly while a job runs."""
import asyncio

import pytest

import keep_awake


@pytest.fixture
def calls(monkeypatch):
    log = []

    def hold():
        log.append("awake")
        return lambda: log.append("may sleep")
    monkeypatch.setattr(keep_awake.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(keep_awake, "_hold_mac", hold)
    return log


def test_overlapping_jobs_share_one_hold(calls):
    async def job(slots, seconds):
        async with slots:
            await asyncio.sleep(seconds)

    async def run():
        slots = keep_awake.Semaphore(2)
        await asyncio.gather(job(slots, 0.01), job(slots, 0.03), job(slots, 0.01))
    asyncio.run(run())
    assert calls == ["awake", "may sleep"]


def test_failed_and_waiting_jobs_do_not_keep_it_awake(calls):
    async def run():
        slots = keep_awake.Semaphore(1)
        await slots.acquire()
        waiting = asyncio.create_task(slots.acquire())
        await asyncio.sleep(0)
        waiting.cancel()  # a job cancelled while it waits for its turn
        await asyncio.gather(waiting, return_exceptions=True)
        slots.release()
    asyncio.run(run())

    @keep_awake.while_running()
    def export():
        raise ValueError("broken video")
    with pytest.raises(ValueError):
        export()
    assert calls == ["awake", "may sleep"] * 2


def test_a_job_runs_even_when_the_hold_fails(monkeypatch):
    def broken():
        raise FileNotFoundError("caffeinate")
    monkeypatch.setattr(keep_awake.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(keep_awake, "_hold_mac", broken)
    with keep_awake.while_running():
        ran = True
    assert ran and keep_awake._holders == 0


def test_the_job_queue_uses_it():
    import app
    assert isinstance(app.concurrency_semaphore, keep_awake.Semaphore)
