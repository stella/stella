#!/usr/bin/env bash
# Install the pinned bootstrap tool without changing the runner's Python.
set -euo pipefail
venv="${RUNNER_TEMP:?}/stella-uv"
python3 -m venv "$venv"
"$venv/bin/python" -m pip install --disable-pip-version-check --only-binary=:all: --no-deps -r tools/python/requirements.txt
echo "$venv/bin" >> "${GITHUB_PATH:?}"
