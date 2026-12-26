#!/usr/bin/env bash
set -euo pipefail

DETEKT_VERSION="1.23.8"
DETEKT_SHA256="2ce2ff952e150baf28a29cda70a363b0340b3e81a55f43e51ec5edffc3d066c1"

KTLINT_VERSION="2.0.0"
KTLINT_SHA256="863fb449dff3d682a28eef9d00efec86e7da80228a413a11d235eda7472478e5"

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

verify_sha256() {
  local file="$1"
  local expected="$2"
  local actual
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  else
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  fi
  if [ "$actual" != "$expected" ]; then
    echo "SHA-256 mismatch for ${file}: expected ${expected}, got ${actual}" >&2
    rm -f "$file"
    return 1
  fi
}

download_pinned() {
  local url="$1"
  local dest="$2"
  local sha256="$3"
  if [ ! -f "$dest" ]; then
    mkdir -p "$(dirname "$dest")"
    curl --fail --silent --show-error --location --retry 3 --output "$dest" "$url"
  fi
  verify_sha256 "$dest" "$sha256"
}

if ! command -v java >/dev/null 2>&1; then
  echo "java is required to run detekt and ktlint." >&2
  exit 1
fi

cache_dir="${XDG_CACHE_HOME:-${HOME}/.cache}/stella-kotlin-lint"

if [ -n "${DETEKT_JAR:-}" ] && [ -f "${DETEKT_JAR}" ]; then
  detekt_jar="${DETEKT_JAR}"
else
  detekt_jar="${cache_dir}/detekt-cli-${DETEKT_VERSION}-all.jar"
  download_pinned \
    "https://github.com/detekt/detekt/releases/download/v${DETEKT_VERSION}/detekt-cli-${DETEKT_VERSION}-all.jar" \
    "$detekt_jar" \
    "$DETEKT_SHA256"
fi

if [ -n "${KTLINT_BIN:-}" ] && [ -x "${KTLINT_BIN}" ]; then
  ktlint_bin="${KTLINT_BIN}"
else
  ktlint_bin="${cache_dir}/ktlint-${KTLINT_VERSION}"
  download_pinned \
    "https://github.com/pinterest/ktlint/releases/download/${KTLINT_VERSION}/ktlint" \
    "$ktlint_bin" \
    "$KTLINT_SHA256"
  chmod +x "$ktlint_bin"
fi

kotlin_files=()
while IFS= read -r file; do
  [ -n "$file" ] && kotlin_files+=("$file")
done < <(git ls-files 'apps/mobile/modules/*.kt')

if [ "${#kotlin_files[@]}" -eq 0 ]; then
  echo "No tracked Kotlin files found under apps/mobile/modules." >&2
  exit 1
fi

echo "Checking ${#kotlin_files[@]} tracked Kotlin files:"
printf '  %s\n' "${kotlin_files[@]}"

status=0
echo "Running ktlint v${KTLINT_VERSION} (read-only)..."
if ! "$ktlint_bin" "${kotlin_files[@]}"; then
  status=1
fi

kotlin_csv="$(IFS=,; echo "${kotlin_files[*]}")"
echo "Running detekt v${DETEKT_VERSION}..."
if ! java -jar "$detekt_jar" --build-upon-default-config --config apps/mobile/detekt.yml --input "$kotlin_csv"; then
  status=1
fi

exit "$status"
