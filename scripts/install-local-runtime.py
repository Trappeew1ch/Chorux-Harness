"""Install a signed local Chorux payload while preserving the macOS launcher identity."""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time
import urllib.request

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("payload", type=Path)
parser.add_argument("--launcher", type=Path, help="Install the launcher with the matching key once.")
args = parser.parse_args()

app = Path("/Applications/Chorux.app")
app_data = Path.home() / "Library/Application Support/app.chorux.desktop"
runtime = app_data / "runtime"
backup_root = Path.home() / "Library/Application Support/Chorux Backups"
base = "http://127.0.0.1:4317"
executables = {
    str(app / "Contents/MacOS/chorux-desktop"),
    str(app / "Contents/MacOS/chorux-server"),
    str(runtime / "chorux-server"),
}

def get(path):
    with urllib.request.urlopen(base + path, timeout=2) as response:
        return response.read()

def process_ids():
    output = subprocess.check_output(["/bin/ps", "-axo", "pid=,comm="], text=True)
    result = {}
    for line in output.splitlines():
        parts = line.strip().split(maxsplit=1)
        if len(parts) == 2 and parts[1] in executables:
            result[parts[1]] = int(parts[0])
    return result

def assert_idle():
    sessions = json.loads(get("/api/sessions"))
    if any(session.get("status") in ("working", "attention") for session in sessions):
        raise RuntimeError("Chorux has active sessions. Left it running.")
    listeners = subprocess.run(["/usr/sbin/lsof", "-tiTCP:4317", "-sTCP:LISTEN"], capture_output=True, text=True)
    if not set(listeners.stdout.split()) & {str(pid) for pid in process_ids().values()}:
        raise RuntimeError("The live server was not recognized as the installed Chorux. Left it running.")

def stop():
    for _, pid in sorted(process_ids().items()):
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            continue
    deadline = time.monotonic() + 8
    while process_ids() and time.monotonic() < deadline:
        time.sleep(.15)
    if process_ids():
        raise RuntimeError("Chorux did not shut down cleanly.")

def launch():
    subprocess.run(["/usr/bin/open", "-a", str(app)], check=True)

def verify():
    expected = (args.payload / "ui/index.html").read_bytes()
    until = time.monotonic() + 40
    while time.monotonic() < until:
        try:
            if str(runtime / "chorux-server") in process_ids() and get("/") == expected:
                return
        except OSError:
            pass
        time.sleep(.3)
    raise RuntimeError("Chorux did not start the signed runtime.")

if not app.is_dir() or not (args.payload / "runtime.sig").is_file():
    parser.error("Expected an installed Chorux and a signed payload.")
if args.launcher:
    subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(args.launcher)], check=True)
else:
    # The native app is unchanged across routine payload updates.
    bundle = subprocess.check_output(["/usr/bin/plutil", "-extract", "ChoruxLocalRuntimeEnabled", "raw",
                                      str(app / "Contents/Info.plist")], text=True)
    if bundle.strip() != "true":
        parser.error("Install a local-runtime launcher first.")

assert_idle()
stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
backup_root.mkdir(exist_ok=True, mode=0o700)
backup_app = backup_root / f"Chorux-{stamp}.app"
backup_runtime = backup_root / f"Runtime-{stamp}"
if backup_app.exists() or backup_runtime.exists():
    raise SystemExit("The backup path already exists.")

with tempfile.TemporaryDirectory(prefix=".chorux-update-", dir=app_data) as temporary:
    stage = Path(temporary)
    staged_runtime = stage / "runtime"
    shutil.copytree(args.payload, staged_runtime)
    staged_app = stage / "Chorux.app"
    if args.launcher:
        subprocess.run(["/usr/bin/ditto", str(args.launcher), str(staged_app)], check=True)
        subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(staged_app)], check=True)
    assert_idle()
    replaced_runtime = False
    replaced_app = False
    try:
        stop()
        if args.launcher:
            app.rename(backup_app)
            replaced_app = True
            staged_app.rename(app)
        if runtime.exists():
            runtime.rename(backup_runtime)
        staged_runtime.rename(runtime)
        replaced_runtime = True
        launch()
        verify()
    except Exception:
        # A failure before shutting down also leaves the original app intact.
        stop()
        if replaced_runtime and runtime.exists():
            runtime.rename(stage / "rejected-runtime")
        if backup_runtime.exists():
            backup_runtime.rename(runtime)
        if replaced_app:
            if app.exists():
                app.rename(stage / "rejected-app")
            backup_app.rename(app)
        launch()
        raise

print("Chorux restarted with its verified local runtime.")
