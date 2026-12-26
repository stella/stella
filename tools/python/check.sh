#!/usr/bin/env bash
# Run from the repository root with the uv version in requirements.txt.
set -euo pipefail
export UV_PROJECT_ENVIRONMENT="${UV_PROJECT_ENVIRONMENT:-.venv}"
uv sync --locked --no-build
# Type-check against the same dependency versions used by the exporter.
uv export --color never --locked --script packages/deadlines/scripts/export-holidays.py |
  uv pip install --python "$UV_PROJECT_ENVIRONMENT/bin/python" --only-binary=:all: --require-hashes -r -
"$UV_PROJECT_ENVIRONMENT/bin/ruff" check
"$UV_PROJECT_ENVIRONMENT/bin/ruff" format --check
"$UV_PROJECT_ENVIRONMENT/bin/ty" check --python "$UV_PROJECT_ENVIRONMENT/bin/python"
