#!/usr/bin/env bash
# Bootstrap or refresh a git worktree quickly with minimal disk/fsevents churn.
#
# - Reuses existing node_modules when bun.lock's SHA-256 matches the local stamp.
# - On macOS APFS, copy-on-write clones node_modules (and .claude/mcp/node_modules)
#   from the primary worktree before running a delta-only frozen install.
# - Skips heavy postinstall codegen by default (--ignore-scripts); pass
#   --with-generate when you want `bun run generate` immediately.
#
# Usage:
#   bun run setup:worktree [--with-generate]
set -euo pipefail

WITH_GENERATE=0
for arg in "$@"; do
  case "$arg" in
    --with-generate)
      WITH_GENERATE=1
      ;;
    -h|--help)
      printf 'Usage: %s [--with-generate]\n' "$0"
      exit 0
      ;;
    *)
      printf 'setup-worktree: ERROR: unknown argument: %s (expected --with-generate)\n' "$arg" >&2
      exit 2
      ;;
  esac
done

WORKTREE_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$WORKTREE_ROOT"

fail() {
  printf 'setup-worktree: ERROR: %s\n' "$1" >&2
  exit 1
}

command -v bun >/dev/null 2>&1 || fail "bun is not on PATH. Install bun or add ~/.bun/bin to PATH, then rerun: bun run setup:worktree"
command -v git >/dev/null 2>&1 || fail "git is not on PATH."

lock_sha256() {
  local file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  else
    bun -e 'const h = new Bun.CryptoHasher("sha256"); h.update(await Bun.file(process.argv[1]).bytes()); console.log(h.digest("hex"));' "$file"
  fi
}

run_bun_install() {
  local dir="$1"
  local cmd=(bun install --cwd "$dir" --frozen-lockfile --ignore-scripts)
  if command -v throttle >/dev/null 2>&1; then
    throttle run -- "${cmd[@]}"
  else
    "${cmd[@]}"
  fi
}

resolve_primary_worktree() {
  local common_dir
  common_dir="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  if [[ -z "$common_dir" ]]; then
    return 0
  fi
  if [[ "$(basename "$common_dir")" == ".git" ]]; then
    dirname "$common_dir"
  fi
}

apfs_clone_dir() {
  local src="$1"
  local dst="$2"
  if [[ "$(uname -s)" != "Darwin" ]]; then
    return 1
  fi
  if [[ ! -d "$src" || -e "$dst" ]]; then
    return 1
  fi
  if cp -cR "$src" "$dst" 2>/dev/null; then
    return 0
  fi
  rm -rf "$dst" 2>/dev/null || true
  return 1
}

PRIMARY_ROOT="$(resolve_primary_worktree || true)"
if [[ -n "$PRIMARY_ROOT" && "$PRIMARY_ROOT" == "$WORKTREE_ROOT" ]]; then
  PRIMARY_ROOT=""
fi

root_lock="$WORKTREE_ROOT/bun.lock"
[[ -f "$root_lock" ]] || fail "bun.lock not found in $WORKTREE_ROOT"
root_lock_hash="$(lock_sha256 "$root_lock")"
root_stamp="$WORKTREE_ROOT/node_modules/.stella-bun-lock.sha256"

if [[ -d "$WORKTREE_ROOT/node_modules" && -f "$root_stamp" && "$(cat "$root_stamp")" == "$root_lock_hash" ]]; then
  printf '✓ root node_modules already matches bun.lock (%s)\n' "${root_lock_hash:0:12}"
else
  cloned_exact=0
  if [[ "$(uname -s)" == "Darwin" && -n "$PRIMARY_ROOT" && -d "$PRIMARY_ROOT/node_modules" && ! -d "$WORKTREE_ROOT/node_modules" ]]; then
    printf '→ cloning node_modules via APFS from %s\n' "$PRIMARY_ROOT"
    if apfs_clone_dir "$PRIMARY_ROOT/node_modules" "$WORKTREE_ROOT/node_modules"; then
      if [[ -f "$PRIMARY_ROOT/bun.lock" && "$(lock_sha256 "$PRIMARY_ROOT/bun.lock")" == "$root_lock_hash" ]]; then
        cloned_exact=1
      fi
    else
      printf '  (APFS clone unavailable on this volume; falling back to bun install)\n'
    fi
  fi

  if [[ "$cloned_exact" -eq 1 ]]; then
    printf '→ verifying workspace links (bun.lock matches primary worktree)\n'
    run_bun_install "$WORKTREE_ROOT" || fail "bun install --frozen-lockfile failed after APFS clone. Run: bun install --frozen-lockfile"
  else
    printf '→ bun install --frozen-lockfile --ignore-scripts\n'
    run_bun_install "$WORKTREE_ROOT" || fail "bun install --frozen-lockfile failed. Check bun.lock or network access, then rerun: bun run setup:worktree"
  fi
  printf '%s\n' "$root_lock_hash" > "$root_stamp"
fi

mcp_dir="$WORKTREE_ROOT/.claude/mcp"
mcp_lock="$mcp_dir/bun.lock"
if [[ -f "$mcp_lock" ]]; then
  mcp_lock_hash="$(lock_sha256 "$mcp_lock")"
  mcp_stamp="$mcp_dir/node_modules/.stella-bun-lock.sha256"
  if [[ -d "$mcp_dir/node_modules" && -f "$mcp_stamp" && "$(cat "$mcp_stamp")" == "$mcp_lock_hash" ]]; then
    printf '✓ .claude/mcp/node_modules already matches bun.lock (%s)\n' "${mcp_lock_hash:0:12}"
  else
    if [[ -n "$PRIMARY_ROOT" && -d "$PRIMARY_ROOT/.claude/mcp/node_modules" && ! -d "$mcp_dir/node_modules" ]]; then
      if apfs_clone_dir "$PRIMARY_ROOT/.claude/mcp/node_modules" "$mcp_dir/node_modules"; then
        if [[ -f "$PRIMARY_ROOT/.claude/mcp/bun.lock" && "$(lock_sha256 "$PRIMARY_ROOT/.claude/mcp/bun.lock")" == "$mcp_lock_hash" ]]; then
          printf '%s\n' "$mcp_lock_hash" > "$mcp_stamp"
          printf '✓ cloned .claude/mcp/node_modules via APFS\n'
        fi
      fi
    fi
    if [[ ! -f "$mcp_stamp" || "$(cat "$mcp_stamp")" != "$mcp_lock_hash" ]]; then
      printf '→ syncing .claude/mcp dependencies\n'
      run_bun_install "$mcp_dir" || fail "failed to install .claude/mcp dependencies. Run: bun run setup:mcp"
      printf '%s\n' "$mcp_lock_hash" > "$mcp_stamp"
    fi
  fi
fi

if [[ ! -e "$WORKTREE_ROOT/.ai/shared/.git" ]]; then
  printf '→ git submodule update --init .ai/shared\n'
  git submodule update --init .ai/shared 2>/dev/null || \
    printf '  (skipped: .ai/shared submodule unavailable in this checkout)\n'
fi

if [[ "$WITH_GENERATE" -eq 1 ]]; then
  printf '→ bun run generate\n'
  bun run generate || fail "bun run generate failed. Inspect the output above and rerun: bun run generate"
fi

# Configure the 3-way key-level JSON merge driver for i18n-source-lock.json in shared .git/config.
git config merge.i18n-source-lock.name "3-way key-level JSON merge for i18n-source-lock.json" 2>/dev/null || true
git config merge.i18n-source-lock.driver "bun packages/scripts/src/merge-i18n-source-lock.ts %O %A %B" 2>/dev/null || true

printf '✓ worktree ready (run `bun run generate` if you need generated web/api sources)\n'
