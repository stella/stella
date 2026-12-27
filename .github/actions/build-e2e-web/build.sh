#!/usr/bin/env bash
# Builds the checkout in the working directory with the feature flags the
# production browser checks use. The startup bundle gates build a merge base
# with it too (scripts/ci/web-startup-bundle-gates.sh), so both sides of their
# comparison share these flags.
set -euo pipefail
export VITE_AUTH_GOOGLE=true
export VITE_AUTH_MICROSOFT=true
export VITE_FEATURE_INBOX=true
export VITE_PUBLIC_KNOWLEDGE_ENABLED=true
export VITE_PUBLIC_LAW_ENABLED=true
export VITE_WORKFLOWS_ENABLED=true
bun --filter @stll/web build
