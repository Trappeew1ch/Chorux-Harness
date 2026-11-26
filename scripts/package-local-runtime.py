"""Create a signed payload for a Chorux launcher with the matching embedded public key."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("server", type=Path)
parser.add_argument("ui", type=Path)
parser.add_argument("output", type=Path)
parser.add_argument("--key", type=Path, default=Path.home() / "Library/Application Support/Chorux Signing/key.pem")
args = parser.parse_args()

if not args.server.is_file() or not (args.ui / "index.html").is_file():
    parser.error("Build the sidecar and desktop UI first.")
if not args.key.is_file():
    parser.error("The key matching the launcher's public key is required.")
if args.output.exists():
    parser.error("Choose a new output directory.")
args.output.parent.mkdir(parents=True, exist_ok=True)
os.umask(0o077)

with tempfile.TemporaryDirectory(prefix=".chorux-payload-", dir=args.output.parent) as temporary:
    payload = Path(temporary) / "runtime"
    payload.mkdir()
    server = payload / "chorux-server"
    shutil.copy2(args.server, server)
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", "--identifier", "app.chorux.desktop.agent", str(server)], check=True)
    shutil.copytree(args.ui, payload / "ui", symlinks=True)
    files = {}
    for path in sorted(payload.rglob("*")):
        if path.is_symlink():
            raise SystemExit("Runtime payloads must contain regular files and directories.")
        if path.is_file():
            digest = hashlib.sha256()
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            files[path.relative_to(payload).as_posix()] = digest.hexdigest()
    manifest = payload / "runtime.json"
    manifest.write_text(json.dumps(files, indent=2) + "\n", encoding="utf-8")
    subprocess.run(["/usr/bin/openssl", "dgst", "-sha256", "-sign", str(args.key), "-out", str(payload / "runtime.sig"), str(manifest)], check=True)
    payload.rename(args.output)

print(args.output)
