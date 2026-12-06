"""Build reviewable npm/Python artifacts and their integrity manifest."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / "artifacts"
for folder in (DEST / "npm", DEST / "python"):
    folder.mkdir(parents=True, exist_ok=True)
subprocess.run(["npm", "run", "build"], cwd=ROOT, check=True)
subprocess.run(["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", str(DEST / "npm")], cwd=ROOT, check=True)
subprocess.run([sys.executable, "-m", "build", "--wheel", "--sdist", "--outdir", str(DEST / "python"), "packages/python"], cwd=ROOT, check=True)
files = []
for path in sorted(DEST.rglob("*")):
    if path.is_file() and path.name != "manifest.json":
        data = path.read_bytes()
        files.append({"file": str(path.relative_to(DEST)), "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
manifest = {"version": json.loads((ROOT / "package.json").read_text())["version"], "artifacts": files}
(DEST / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(json.dumps(manifest, indent=2))
