#!/usr/bin/env bash
set -euo pipefail

services=()
images=()
variables=()
for selection in \
  postgres:POSTGRES_IMAGE \
  postgres-clean:POSTGRES_CLEAN_IMAGE \
  dev_seed_postgres:DEV_SEED_POSTGRES_IMAGE \
  redis:REDIS_IMAGE \
  valkey:VALKEY_IMAGE \
  dev_seed_rustfs:DEV_SEED_RUSTFS_IMAGE; do
  variable=${selection#*:}
  if [[ -n "${!variable:-}" ]]; then
    services+=("${selection%%:*}")
    images+=("${!variable}")
    variables+=("$variable")
  fi
done
if (( ${#services[@]} == 0 )); then
  echo '::error::No test service images were selected' >&2
  exit 1
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
compose_file="$script_dir/../../.github/ci-test-services.yml"
prepared=$(bun "$script_dir/../ci-service-images.ts" --pull-images "${images[@]}")
{
  for variable in "${variables[@]}"; do
    IFS= read -r image
    export "$variable=$image"
  done
} <<< "$prepared"
docker compose -f "$compose_file" up --pull never --wait --wait-timeout 60 "${services[@]}"
for index in "${!services[@]}"; do
  service=${services[index]}
  variable=${variables[index]}
  id=$(docker compose -f "$compose_file" ps --quiet --no-trunc "$service")
  [[ "$id" =~ ^[a-f0-9]{64}$ ]]
  printf '%s=%s\n%s_image=%s\n' "$service" "$id" "$service" "${!variable}" >> "$GITHUB_OUTPUT"
done
