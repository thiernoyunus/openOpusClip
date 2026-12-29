"""List native libraries that need a newer macOS than the app promises.

Usage: check-min-macos.py <folder> <major version> <arm64|x64>
Exits 1 and prints the files when any library was built for a newer macOS.
Point releases are allowed: MediaPipe is labelled 14.5 and works on macOS 14.
"""
import os
import struct
import sys

CPU = {"arm64": 0x0100000C, "x64": 0x01000007}
LC_VERSION_MIN_MACOSX = 0x24
LC_BUILD_VERSION = 0x32


def min_macos(data, arch):
    """Major macOS version a Mach-O file needs, or None if it doesn't say."""
    if data[:4] == b"\xca\xfe\xba\xbe":  # several architectures in one file
        parts = struct.unpack(">I", data[4:8])[0]
        if parts > 20:  # a Java class file starts with the same four bytes
            return None
        slices = [struct.unpack(">5I", data[8 + 20 * i:28 + 20 * i]) for i in range(parts)]
        # Only the part for this kind of Mac is ever loaded.
        return next((min_macos(data[s[2]:s[2] + s[3]], arch) for s in slices if s[0] == CPU[arch]), None)
    if data[:4] != b"\xcf\xfa\xed\xfe":
        return None
    position = 32
    for _ in range(struct.unpack("<I", data[16:20])[0]):
        command, size = struct.unpack("<II", data[position:position + 8])
        if command == LC_BUILD_VERSION:
            return struct.unpack("<I", data[position + 12:position + 16])[0] >> 16
        if command == LC_VERSION_MIN_MACOSX:
            return struct.unpack("<I", data[position + 8:position + 12])[0] >> 16
        position += size
    return None


def too_new(folder, limit, arch):
    found = []
    for root, _, names in os.walk(folder):
        for name in names:
            path = os.path.join(root, name)
            if os.path.islink(path):
                continue
            with open(path, "rb") as f:
                if f.read(4) not in (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe"):
                    continue
                f.seek(0)
                needs = min_macos(f.read(), arch)
            if needs and needs > limit:
                found.append((os.path.relpath(path, folder), needs))
    return sorted(found)


if __name__ == "__main__":
    bad = too_new(sys.argv[1], int(sys.argv[2]), sys.argv[3])
    for path, needs in bad:
        print(f"needs macOS {needs}: {path}", file=sys.stderr)
    sys.exit(1 if bad else 0)
