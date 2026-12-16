# shellcheck shell=bash
# Sets `bridge_files`, the files that define the desktop bridge surface. Sourced
# from the repository root by check-bridge-version.sh, which requires a version
# bump when one of them changes, and by fix-bridge-version.sh, which makes it.
bridge_files=(
  apps/desktop/src-tauri/src/bridge.rs
  apps/desktop/src-tauri/src/commands.rs
  apps/desktop/src-tauri/src/types.rs
  apps/desktop/src/shared/rpc.gen.ts
  apps/desktop/src/shared/rpc.ts
  packages/api-contract/src/desktop-edit-file-types.ts
)

# The modules the bridge calls are part of its surface: how account.rs
# authorizes a request, or what the session manager reports, is what the web
# app sees. Reading them from bridge.rs keeps a newly called module covered.
bridge_source=apps/desktop/src-tauri/src/bridge.rs
if [[ -f "$bridge_source" ]]; then
  while IFS= read -r module; do
    for candidate in "apps/desktop/src-tauri/src/$module.rs" "apps/desktop/src-tauri/src/$module"; do
      if [[ -e "$candidate" ]]; then
        bridge_files+=("$candidate")
      fi
    done
  done < <(grep -oE 'crate::[a-z_]+' "$bridge_source" | sed 's/^crate:://' | sort -u)
fi
