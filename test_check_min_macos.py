"""The Mac build must stop when a library needs a newer macOS than promised."""
import importlib.util
import re
import struct
from pathlib import Path

ROOT = Path(__file__).parent
spec = importlib.util.spec_from_file_location("check_min_macos", ROOT / "scripts/desktop/check-min-macos.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


def library(major, minor=0):
    version = struct.pack("<6I", check.LC_BUILD_VERSION, 24, 1, major << 16 | minor << 8, major << 16, 0)
    other = struct.pack("<4I", 0x1B, 16, 0, 0)  # an unrelated command comes first
    return b"\xcf\xfa\xed\xfe" + struct.pack("<7I", check.CPU["arm64"], 0, 6, 2, 40, 0, 0) + other + version


def universal(intel, arm):
    head = b"\xca\xfe\xba\xbe" + struct.pack(">I", 2)
    head += struct.pack(">5I", check.CPU["x64"], 0, 48, len(intel), 0)
    head += struct.pack(">5I", check.CPU["arm64"], 0, 48 + len(intel), len(arm), 0)
    return head + intel + arm


def test_finds_only_libraries_made_for_a_newer_macos(tmp_path):
    (tmp_path / "mlx").mkdir()
    (tmp_path / "mlx/libmlx.dylib").write_bytes(library(27))
    (tmp_path / "mlx/link.dylib").symlink_to("libmlx.dylib")
    (tmp_path / "old.so").write_bytes(library(11))
    (tmp_path / "point-release.so").write_bytes(library(14, 5))
    (tmp_path / "both.so").write_bytes(universal(library(11), library(15)))
    (tmp_path / "Some.class").write_bytes(b"\xca\xfe\xba\xbe\x00\x00\x00\x34" + bytes(40))
    (tmp_path / "notes.txt").write_text("hi")
    assert check.too_new(tmp_path, 14, "arm64") == [("both.so", 15), ("mlx/libmlx.dylib", 27)]


def test_a_universal_library_is_judged_by_the_part_this_mac_loads(tmp_path):
    (tmp_path / "both.so").write_bytes(universal(library(27), library(11)))
    assert check.too_new(tmp_path, 14, "arm64") == []
    assert check.too_new(tmp_path, 14, "x64") == [("both.so", 27)]


def test_build_uses_the_macos_the_app_promises():
    build = (ROOT / "scripts/desktop/build-stage.sh").read_text()
    promised = re.search(r"minimumSystemVersion: '(\d+)", (ROOT / "electron/electron-builder.js").read_text())[1]
    assert f'MIN_MACOS="{promised}"' in build
