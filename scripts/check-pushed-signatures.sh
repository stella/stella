#!/usr/bin/env bash
# Refuse a push that would publish an unsigned commit, or one signed by a key
# GitHub does not know. The main branch accepts only verified commits, and a
# pull request carrying an unverified one reports every check green while it
# can never merge, so the push is the place to say so. Runs from the pre-push
# hook, which hands every ref update on stdin as
# `<local-ref> <local-oid> <remote-ref> <remote-oid>`. Commits on a
# remote-tracking ref are already published, so a branch that merged main
# checks its own commits, not main's.
#
# A signed commit must be signed by a key on the GitHub account `gh` is signed
# in as: its SSH signing keys or its GPG keys, read from GitHub's public key
# listings. SIGNING_KEYS_DIR names a directory holding `ssh` (one public key
# per line) and `gpg` (one key ID per line) instead. Without either source the
# key check is skipped with a note; the merge queue still refuses the commit.
set -euo pipefail

zero_oid="0000000000000000000000000000000000000000"
unsigned=()
unknown_key=()

if [[ -t 0 ]]; then
  echo "signatures: run from the pre-push hook, which supplies the ref updates." >&2
  exit 0
fi

gh_retry_script="${GH_RETRY_SCRIPT:-$(dirname "${BASH_SOURCE[0]}")/gh-retry.sh}"
work=$(mktemp -d)
trap 'rm -rf "${work}"' EXIT

login=""
# The account `gh` is signed in as. A token in the environment, or another
# host, can make that differ from the user name `gh` stores, so ask GitHub.
load_login() {
  [[ -n "${login}" ]] && return 0
  command -v gh >/dev/null 2>&1 || return 1
  login=$(bash "${gh_retry_script}" api user --jq .login 2>/dev/null) || return 1
  [[ -n "${login}" ]]
}

# The SSH keys GitHub verifies against, as an allowed-signers file. Returns 1
# when they cannot be read.
load_ssh_keys() {
  local ssh_keys
  if [[ -n "${SIGNING_KEYS_DIR:-}" ]]; then
    ssh_keys=$(cat "${SIGNING_KEYS_DIR}/ssh" 2>/dev/null || true)
  else
    load_login || return 1
    ssh_keys=$(bash "${gh_retry_script}" api --paginate "users/${login}/ssh_signing_keys" --jq '.[].key' 2>/dev/null) || return 1
  fi
  : > "${work}/allowed_signers"
  while read -r key; do
    [[ -z "${key}" ]] && continue
    printf '* namespaces="git" %s\n' "${key}" >> "${work}/allowed_signers"
  done <<< "${ssh_keys}"
}

# The GPG key IDs GitHub verifies against. Returns 1 when they cannot be read.
load_gpg_ids() {
  local gpg_ids
  if [[ -n "${SIGNING_KEYS_DIR:-}" ]]; then
    gpg_ids=$(cat "${SIGNING_KEYS_DIR}/gpg" 2>/dev/null || true)
  else
    load_login || return 1
    gpg_ids=$(bash "${gh_retry_script}" api --paginate "users/${login}/gpg_keys" --jq '.[] | .key_id, .subkeys[].key_id' 2>/dev/null) || return 1
  fi
  tr '[:lower:]' '[:upper:]' <<< "${gpg_ids}" | sed '/^$/d' > "${work}/gpg_ids"
}

# Each kind is read only when a commit is signed with it.
ssh_loaded=unknown
gpg_loaded=unknown
# Whether `commit`'s signature is by a registered key.
signed_by_registered_key() {
  local commit=$1
  if git cat-file commit "${commit}" | awk '/^$/ { exit 1 } /^gpgsig(-sha256)? -----BEGIN SSH SIGNATURE-----/ { found = 1; exit 0 } END { exit !found }'; then
    if [[ "${ssh_loaded}" == unknown ]]; then
      if load_ssh_keys; then ssh_loaded=yes; else ssh_loaded=no; fi
    fi
    [[ "${ssh_loaded}" == no ]] && return 0
    git -c gpg.ssh.allowedSignersFile="${work}/allowed_signers" \
      verify-commit "${commit}" >/dev/null 2>&1
    return
  fi
  if [[ "${gpg_loaded}" == unknown ]]; then
    if load_gpg_ids; then gpg_loaded=yes; else gpg_loaded=no; fi
  fi
  [[ "${gpg_loaded}" == no ]] && return 0
  # A registered key ID on a bad, expired or uncheckable signature proves
  # nothing: GitHub verifies the signature too.
  local status key_id
  status=$(git log -n 1 --format=%G? "${commit}" 2>/dev/null)
  [[ "${status}" == G || "${status}" == U ]] || return 1
  key_id=$(git log -n 1 --format=%GK "${commit}" 2>/dev/null | tr '[:lower:]' '[:upper:]')
  [[ -n "${key_id}" ]] && grep -qx -- "${key_id}" "${work}/gpg_ids"
}

while read -r local_ref local_oid remote_ref remote_oid; do
  [[ -z "${local_ref:-}" ]] && continue
  # Deleting a remote ref publishes no commits.
  [[ "${local_oid}" == "${zero_oid}" ]] && continue
  range=("${local_oid}")
  if [[ "${remote_oid}" != "${zero_oid}" ]] &&
    git cat-file -e "${remote_oid}^{commit}" 2>/dev/null; then
    range+=("^${remote_oid}")
  fi
  # A process substitution would drop the listing's exit status, and a listing
  # that failed would read as nothing to sign.
  if ! commits=$(git rev-list "${range[@]}" --not --remotes); then
    echo "error: cannot list the commits ${local_ref} would publish at ${local_oid}; run \`git fetch origin\`, then push again." >&2
    exit 1
  fi
  while read -r commit; do
    [[ -z "${commit}" ]] && continue
    # The header ends at the first blank line; the message cannot fake one.
    if ! git cat-file commit "${commit}" | awk '/^$/ { exit 1 } /^gpgsig(-sha256)? / { found = 1; exit 0 } END { exit !found }'; then
      unsigned+=("${commit}")
    elif ! signed_by_registered_key "${commit}"; then
      unknown_key+=("${commit}")
    fi
  done <<< "${commits}"
done

if [[ "${ssh_loaded}" == no || "${gpg_loaded}" == no ]]; then
  echo "signatures: could not read the signing keys on your GitHub account (gh); skipped the key check." >&2
fi

status=0
if [[ ${#unsigned[@]} -gt 0 ]]; then
  echo "error: the push would publish unsigned commits, which main never accepts:" >&2
  for commit in "${unsigned[@]}"; do
    git log -n 1 --format='  %h %s' "${commit}" >&2
  done
  echo "Sign them (commit.gpgsign) and rewrite those commits before pushing." >&2
  status=1
fi
if [[ ${#unknown_key[@]} -gt 0 ]]; then
  echo "error: the push would publish commits signed by a key your GitHub account does not list, which main never accepts:" >&2
  for commit in "${unknown_key[@]}"; do
    git log -n 1 --format='  %h %s' "${commit}" >&2
  done
  echo "Register the key as a signing key on GitHub, or set user.signingkey to a registered one, then rewrite those commits." >&2
  status=1
fi
exit "${status}"
