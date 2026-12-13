#!/usr/bin/env python3
import os
import posixpath
import shutil
import stat
import sys
import zipfile

if len(sys.argv) != 3:
    raise SystemExit("Usage: ci-cache-zip.py <archive.zip> <destination>")

archive_path = sys.argv[1]
destination = os.path.realpath(sys.argv[2])
os.makedirs(destination, exist_ok=True)

with zipfile.ZipFile(archive_path, "r") as archive:
    for info in archive.infolist():
        name = info.filename
        if not name or "\\" in name or "\x00" in name or name.startswith("/"):
            raise SystemExit(f"Unsafe artifact member: {name!r}")
        normalized = posixpath.normpath(name)
        parts = normalized.split("/")
        if normalized in ("", ".") or ".." in parts:
            raise SystemExit(f"Unsafe artifact member: {name!r}")
        mode = info.external_attr >> 16
        file_type = stat.S_IFMT(mode)
        if file_type == stat.S_IFLNK:
            raise SystemExit(f"Symlink artifact member rejected: {name!r}")
        if file_type not in (0, stat.S_IFREG, stat.S_IFDIR):
            raise SystemExit(f"Special artifact member rejected: {name!r}")
        target = os.path.realpath(os.path.join(destination, *parts))
        if target != destination and not target.startswith(destination + os.sep):
            raise SystemExit(f"Unsafe artifact target: {name!r}")
        if info.is_dir():
            os.makedirs(target, exist_ok=True)
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with archive.open(info, "r") as source, open(target, "wb") as out:
            shutil.copyfileobj(source, out)
