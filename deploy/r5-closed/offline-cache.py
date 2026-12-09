import base64
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path


repository, revision, source, target = sys.argv[1:]
source, target = Path(source), Path(target)
locks = (
    "package-lock.json",
    "tools/r0-identity/package-lock.json",
    "apps/server/package-lock.json",
    "apps/worker/package-lock.json",
    "apps/web/package-lock.json",
)


def cache_path(directory, digest):
    return Path(directory, digest[:2], digest[2:4], digest[4:])


def copy(relative):
    if (source / relative).is_file() and not (target / relative).exists():
        (target / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source / relative, target / relative)


for lock in locks:
    data = json.loads(subprocess.check_output(["git", "-C", repository, "show", f"{revision}:{lock}"]))
    for package in data["packages"].values():
        integrity = package.get("integrity", "")
        for item in integrity.split():
            algorithm, _, encoded = item.partition("-")
            digest = base64.b64decode(encoded + "=" * (-len(encoded) % 4)).hex()
            copy(cache_path(f"content-v2/{algorithm}", digest))
        url = package.get("resolved", "")
        if url.startswith("https://registry.npmjs.org/"):
            digest = hashlib.sha256(f"make-fetch-happen:request-cache:{url}".encode()).hexdigest()
            copy(cache_path("index-v5", digest))
