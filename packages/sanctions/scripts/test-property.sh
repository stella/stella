#!/usr/bin/env bash
set -euo pipefail

property_suites=(
  src/compact-screening.property.test.ts
  src/name-match.property.test.ts
  src/flood-screening.test.ts
  src/screening-work-bound.test.ts
)

# package.json passes the preload flag, the suites it selected and `--`;
# everything after that is the caller's.
runner_args=("$1" "$2")
shift 2
selection=()
while (($# > 0)) && [[ "$1" != -- ]]; do
  selection+=("$1")
  shift
done
if (($# == 0)); then
  echo "The property selection must end with --" >&2
  exit 2
fi
shift

options=()
files=()
while (($# > 0)); do
  case "$1" in
    -t | --test-name-pattern | --timeout | --reporter | --reporter-outfile)
      if (($# < 2)); then
        echo "$1 needs a value" >&2
        exit 2
      fi
      options+=("$1" "$2")
      shift 2
      ;;
    -*)
      options+=("$1")
      shift
      ;;
    *)
      if [[ "$1" != *.test.ts || ! -f "$1" ]]; then
        echo "Not a test file: $1 (write an option's value as --option=value)" >&2
        exit 2
      fi
      # Bun reads a bare relative path as a name filter, not as a file.
      case "$1" in
        /*) files+=("$1") ;;
        *) files+=("./${1#./}") ;;
      esac
      shift
      ;;
  esac
done

if ((${#files[@]} > 0)); then
  exec bun test "${runner_args[@]}" ${options[@]+"${options[@]}"} "${files[@]}"
fi

selected_suites=()
while IFS= read -r suite; do
  selected_suites+=("$suite")
done < <(printf '%s\n' ${selection[@]+"${selection[@]}"} | sort)
expected_suites=()
while IFS= read -r suite; do
  expected_suites+=("$suite")
done < <(printf '%s\n' "${property_suites[@]}" | sort)
if [[ "${selected_suites[*]}" != "${expected_suites[*]}" ]]; then
  echo "Property selector does not match the explicit suite list" >&2
  exit 1
fi

# An option such as -t may leave a suite without tests, so the suites share one
# run and Bun fails when none of them has any.
if ((${#options[@]} > 0)); then
  exec bun test "${runner_args[@]}" "${options[@]}" "${property_suites[@]/#/./}"
fi

output="$(mktemp)"
trap 'rm -f "$output"' EXIT

for suite in "${property_suites[@]}"; do
  : >"$output"
  bun test "${runner_args[@]}" "$suite" 2>&1 | tee "$output"
  if ! grep -Eq '^[[:space:]]*[1-9][0-9]* pass$' "$output"; then
    echo "Property suite reported zero passing tests: $suite" >&2
    exit 1
  fi
done
