"""Keep the computer from falling asleep while a job runs.

A laptop goes to sleep after a few minutes without a key press, and every job
stops until someone comes back. The screen may still turn off, and closing the
lid still puts the computer to sleep.
"""
import asyncio
import contextlib
import ctypes
import os
import platform
import subprocess
import threading

_lock = threading.Lock()
_holders = 0
_let_sleep = None  # undoes the current hold


def _hold_mac():
    # -i: no idle sleep. -w: ends by itself if this process dies.
    process = subprocess.Popen(["/usr/bin/caffeinate", "-i", "-w", str(os.getpid())])

    def undo():
        process.terminate()
        process.wait(timeout=5)
    return undo


def _hold_windows():
    # Windows ties the request to the thread that made it, so one thread makes it,
    # waits, and takes it back.
    done = threading.Event()

    def hold():
        continuous, system_required = 0x80000000, 0x00000001
        ctypes.windll.kernel32.SetThreadExecutionState(ctypes.c_uint(continuous | system_required))
        done.wait()
        ctypes.windll.kernel32.SetThreadExecutionState(ctypes.c_uint(continuous))
    threading.Thread(target=hold, daemon=True).start()
    return done.set


def acquire():
    global _holders, _let_sleep
    with _lock:
        _holders += 1
        if _holders > 1:
            return
        hold = {"Darwin": _hold_mac, "Windows": _hold_windows}.get(platform.system())
        try:
            _let_sleep = hold and hold()
        except Exception as e:  # never stop a job over this
            print(f"⚠️ Could not keep the computer awake: {e}")


def release():
    global _holders, _let_sleep
    with _lock:
        _holders -= 1
        if _holders or not _let_sleep:
            return
        undo, _let_sleep = _let_sleep, None
        try:
            undo()
        except Exception as e:
            print(f"⚠️ Could not let the computer sleep again: {e}")


@contextlib.contextmanager
def while_running():
    """Use as `with while_running():` or as a decorator on a worker function."""
    acquire()
    try:
        yield
    finally:
        release()


class Semaphore(asyncio.Semaphore):
    """The job slots: the computer stays awake while any slot is taken."""

    async def acquire(self):
        await super().acquire()
        acquire()
        return True

    def release(self):
        release()
        super().release()
