"""Install built packages in fresh projects, outside the source tree."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import venv

ROOT = Path(__file__).resolve().parents[1]


def run(argv, cwd, env=None):
    subprocess.run([str(value) for value in argv], cwd=cwd, env=env, check=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--node", default="node")
    args = parser.parse_args()
    wheels = list((ROOT / "artifacts/python").glob("*.whl"))
    tarballs = list((ROOT / "artifacts/npm").glob("*.tgz"))
    if len(wheels) != 1 or len(tarballs) != 1:
        raise SystemExit("Build exactly one wheel and one npm tarball first.")
    manifest = json.loads((ROOT / "artifacts/manifest.json").read_text())
    for record in manifest["artifacts"]:
        artifact = ROOT / "artifacts" / record["file"]
        data = artifact.read_bytes()
        if len(data) != record["bytes"] or hashlib.sha256(data).hexdigest() != record["sha256"]:
            raise SystemExit(f"Artifact integrity mismatch: {record['file']}")
    env = {key: value for key, value in os.environ.items() if key not in {"PYTHONPATH", "PYTHONHOME", "NODE_PATH"}}
    with tempfile.TemporaryDirectory(prefix="llm-core-install-") as directory:
        temp = Path(directory)
        venv.EnvBuilder(with_pip=True).create(temp / "python")
        python = temp / "python" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        run([python, "-m", "pip", "install", "--disable-pip-version-check", wheels[0]], temp, env)
        pycheck = """
from pathlib import Path
import sys
import llm_core
from llm_core import normalize_http_error, select_candidates
assert str(Path(llm_core.__file__).resolve()).startswith(str(Path(sys.prefix).resolve()))
assert normalize_http_error(429).code == 'rate_limit'
assert callable(select_candidates)
print('PASS: Python wheel imports from fresh virtual environment')
"""
        run([python, "-I", "-c", pycheck], temp, env)
        node_project = temp / "node"
        node_project.mkdir()
        (node_project / "package.json").write_text(json.dumps({"name": "llm-core-install-smoke", "private": True, "type": "module"}))
        run(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", tarballs[0]], node_project, env)
        jscheck = """
import { normalizeHttpError, selectCandidates } from '@mindsurfer7/llm-core';
if (normalizeHttpError(429).code !== 'rate_limit' || typeof selectCandidates !== 'function') throw new Error('Invalid package');
console.log('PASS: npm tarball imports from fresh project with install scripts disabled');
"""
        run([args.node, "--input-type=module", "-e", jscheck], node_project, env)


if __name__ == "__main__":
    main()
