#!/usr/bin/env python3
"""Extract cache data without granting a producer access to the runner filesystem."""

import gzip
import os
from pathlib import Path, PurePosixPath
import subprocess
import sys
import tarfile

if "-xf" not in sys.argv:
    os.execv("/usr/bin/tar", ["tar", *sys.argv[1:]])

archive = sys.argv[sys.argv.index("-xf") + 1]
destination = Path(os.environ["DSP_CACHE_DESTINATION"]).resolve()
if "--use-compress-program" in sys.argv:
    # The pinned cache action uses zstd on Ubuntu. Never execute archive input.
    process = subprocess.Popen(["/usr/bin/unzstd", "--long=30", "-c", archive], stdout=subprocess.PIPE)
    source = process.stdout
else:
    process = None
    source = gzip.open(archive, "rb")

try:
    with source, tarfile.open(fileobj=source, mode="r|") as cache:
        for member in cache:
            path = PurePosixPath(member.name)
            if path.is_absolute() or ".." in path.parts or not (member.isfile() or member.isdir()):
                raise ValueError(f"Unsafe cache member: {member.name}")
            cache.extract(member, path=destination, filter="data")
finally:
    if process is not None and process.wait() != 0:
        raise ValueError("Cache decompression failed")
