#!/usr/bin/env bash
# Checkout-based checks share one snapshot. Signatures and secrets separately
# inspect the full ref stream, including tags and older commits.
set -eu

# Only the unconditional changeset hook announces skipped snapshots.
report=false
if [[ $1 == --report ]]; then
  report=true
  shift
fi

if [[ -n ${CI:-} && ${CI} != false ]] || [[ -t 0 ]]; then
  exec "$@"
fi

seen=false
check=false
while read -r _ oid destination _; do
  seen=true
  [[ $destination == refs/heads/* && ! $oid =~ ^0+$ ]] || continue
  if [[ $oid == "$(git rev-parse --verify HEAD)" ]]; then
    check=true
  elif git merge-base --is-ancestor "$oid" HEAD; then
    if "$report"; then
      echo "$destination: older commit than the checkout, checked by CI only" >&2
    fi
  else
    echo "$destination: pushed commit is not checked out here, push from its checkout" >&2
    exit 1
  fi
done

# Preserve manual hook runs with no ref input.
if ! "$seen" || "$check"; then
  exec "$@"
fi
