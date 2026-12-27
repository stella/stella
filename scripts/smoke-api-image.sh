#!/usr/bin/env bash
set -euo pipefail

# Disposable release-artifact rehearsal. Never reads repository .env files.
if [[ $# != 1 && $# != 3 ]] || [[ -z "$1" || "$1" == -* ]]; then
  echo "Usage: bash scripts/smoke-api-image.sh <local-image-reference> [--subnet <IPv4-CIDR>]" >&2
  echo "Local POSTGRES_IMAGE and REDIS_IMAGE overrides accept image tags or digests." >&2
  exit 2
fi
image_ref=$1
network_args=(--internal)
if [[ $# == 3 ]]; then
  if [[ "$2" != --subnet || ! "$3" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})/(3[0-2]|[12]?[0-9])$ ]]; then
    echo "Expected --subnet followed by an IPv4 CIDR." >&2
    exit 2
  fi
  for octet in "${BASH_REMATCH[@]:1:4}"; do
    if (( 10#$octet > 255 )); then
      echo "Subnet IPv4 octets must be between 0 and 255." >&2
      exit 2
    fi
  done
  network_args+=(--subnet "$3")
fi
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
image_id=$(docker image inspect --format '{{.Id}}' "$image_ref")
run_id="stella-startup-$(openssl rand -hex 8)"
network="$run_id-net"
postgres="$run_id-postgres"
legacy_postgres="$run_id-legacy-postgres"
redis="$run_id-redis"
api="$run_id-api"
probe="$run_id-probe"
owner_label=stella.release-smoke.owner
network_created=false
smoke_tmp=$(mktemp -d)
cleanup() {
  status=$?
  trap - EXIT INT TERM
  # A run cut short mid-migrate has not printed its log yet.
  if [[ "$status" != 0 && -s "$smoke_tmp/migrate.log" ]]; then
    cat "$smoke_tmp/migrate.log"
  fi
  rm -rf "$smoke_tmp"
  for name in "$probe" "$api" "$redis" "$postgres" "$legacy_postgres"; do
    if [[ "$(docker inspect --format '{{ index .Config.Labels "stella.release-smoke.owner" }}' "$name" 2>/dev/null || true)" == "$run_id" ]]; then
      if [[ "$status" != 0 ]]; then
        docker logs --tail 30 "$name" 2>&1 || true
      fi
      if ! docker rm --force --volumes "$name" >/dev/null; then
        printf 'Failed to remove smoke container %s\n' "$name" >&2
        status=1
      fi
    fi
  done
  if [[ "$network_created" == true && "$(docker network inspect --format '{{ index .Labels "stella.release-smoke.owner" }}' "$network" 2>/dev/null || true)" == "$run_id" ]]; then
    if ! docker network rm "$network" >/dev/null; then
      printf 'Failed to remove smoke network %s\n' "$network" >&2
      status=1
    fi
  fi
  printf 'Smoke cleanup finished (exit %s). Cleanup targets only this run\047s disposable resources.\n' "$status"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

postgres_image=${POSTGRES_IMAGE:-postgres:18.7@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579}
redis_image=${REDIS_IMAGE:-redis:8@sha256:1f88291b4c57bdf249f02eb085a8669889b2d2954e91d4de5118a5da6b78dd53}
# CI prepares both images before logging out of the registry.
if [[ "${CI:-}" != true ]]; then
  prepared=$(bun "$repo/scripts/ci-service-images.ts" --pull-local-images "$postgres_image" "$redis_image")
  {
    IFS= read -r postgres_image
    IFS= read -r redis_image
  } <<< "$prepared"
fi

# Internal bridge: no production access and no host ports or host networking.
# Optional local escape hatch for a Docker daemon with exhausted default pools.
docker network create "${network_args[@]}" --label "$owner_label=$run_id" "$network" >/dev/null
network_created=true
# The data directory is tmpfs, so a restart re-initializes the cluster: start
# with the development image's settings rather than configuring by restart.
docker create --pull=never --name "$postgres" --network "$network" --network-alias smoke-postgres \
  --tmpfs /var/lib/postgresql:rw,size=1g \
  --label "$owner_label=$run_id" \
  --env POSTGRES_USER=postgres --env POSTGRES_PASSWORD=smoke-only --env POSTGRES_DB=stella \
  "$postgres_image" postgres -c config_file=/etc/postgresql/server.conf >/dev/null
docker cp "$repo/docker/postgres/server.conf" "$postgres:/etc/postgresql/server.conf"
docker cp "$repo/docker/postgres/prod-parity.conf" "$postgres:/etc/postgresql/prod-parity.conf"
docker start "$postgres" >/dev/null
# The upgrade fixture retains initdb's superuser and existing application objects.
docker create --pull=never --name "$legacy_postgres" --network "$network" \
  --network-alias smoke-legacy-postgres.railway.internal \
  --tmpfs /var/lib/postgresql:rw,size=1g --label "$owner_label=$run_id" \
  --env POSTGRES_USER=postgres --env POSTGRES_PASSWORD=smoke-only --env POSTGRES_DB=stella \
  "$postgres_image" postgres -c config_file=/etc/postgresql/server.conf >/dev/null
docker cp "$repo/docker/postgres/server.conf" "$legacy_postgres:/etc/postgresql/server.conf"
docker cp "$repo/docker/postgres/prod-parity.conf" "$legacy_postgres:/etc/postgresql/prod-parity.conf"
docker start "$legacy_postgres" >/dev/null
docker run --pull=never --detach --name "$redis" --network "container:$postgres" \
  --label "$owner_label=$run_id" \
  "$redis_image" >/dev/null
ready=false
for ((attempt=0; attempt<60; attempt++)); do
  if docker exec "$postgres" pg_isready -h 127.0.0.1 -U postgres -d stella >/dev/null 2>&1 \
    && docker exec "$legacy_postgres" pg_isready -h 127.0.0.1 -U postgres -d stella >/dev/null 2>&1 \
    && [[ "$(docker exec "$redis" redis-cli ping 2>/dev/null || true)" == PONG ]]; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == true ]] || { echo 'Disposable database/cache did not become ready.' >&2; exit 1; }

database_owner=postgres
psql_smoke() {
  docker exec -i "$postgres" psql -U "$database_owner" -d stella -v ON_ERROR_STOP=1 "$@"
}
run_probe() {
  docker run --pull=never --rm --name "$probe" --label "$owner_label=$run_id" --network "$network" "$@"
}
# Every migration step logs a line, so a migrate run is bounded by its
# progress, not by a wall clock: it stops only after this many seconds
# without new output. The longest quiet stretch of a passing run on a CI
# runner is under 10 s.
migrate_quiet_limit_seconds=90
# A stopped run is a failure even where the caller expects migrate to refuse.
migrate_stalled_exit=124
migrate() {
  # Non-RDS database: online index builds must not wait on EBS metrics or a
  # wall-clock busy window.
  local database_url=${1:-postgres://$database_owner:smoke-only@smoke-postgres:5432/stella}
  local log="$smoke_tmp/migrate.log" pid status=0 size seen=-1 quiet=0
  : > "$log"
  run_probe --env DEPLOY_ENVIRONMENT=development --env "DATABASE_URL=$database_url" \
    --env DB_LOAD_GATE_EBS_SIGNAL=disabled --env 'DB_LOAD_GATE_BUSY_WINDOWS=[]' \
    "$image_id" bun /app/apps/api/src/db/migrate.js > "$log" 2>&1 &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    sleep 1
    size=$(wc -c < "$log")
    if (( size != seen )); then
      seen=$size
      quiet=0
    elif (( ++quiet >= migrate_quiet_limit_seconds )); then
      cat "$log"
      rm -f "$log"
      printf 'migrate wrote nothing for %s s; stopping it.\n' "$migrate_quiet_limit_seconds" >&2
      docker rm --force "$probe" >/dev/null 2>&1 || true
      kill "$pid" 2>/dev/null || true
      wait "$pid" || true
      return "$migrate_stalled_exit"
    fi
  done
  wait "$pid" || status=$?
  cat "$log"
  rm -f "$log"
  return "$status"
}

printf 'Testing immutable local image %s (%s)\n' "$image_ref" "$image_id"
api_env=(
  --env DEPLOY_ENVIRONMENT=development
  --env BETTER_AUTH_SECRET=release-smoke-secret-at-least-32-chars
  --env BETTER_AUTH_URL=http://localhost:3001
  --env "CONTENT_ENCRYPTION_KEY=$(openssl rand -hex 32)"
  --env EMAIL_PROVIDER=smtp --env FRONTEND_URL=http://localhost:3000
  --env GOOGLE_GENERATIVE_AI_API_KEY=release-smoke
  --env GOTENBERG_PASSWORD=smoke --env GOTENBERG_URL=http://127.0.0.1:3000 --env GOTENBERG_USERNAME=smoke
  --env POSTHOG_HOST=http://127.0.0.1:9999 --env POSTHOG_KEY=phc_
  --env REDIS_URL=redis://127.0.0.1:6379
  --env S3_BUCKET=stella-smoke --env S3_ENDPOINT=http://127.0.0.1:9000 --env S3_REGION=us-east-1
  --env SMTP_HOST=127.0.0.1 --env SMTP_PORT=1025
  --env TRANSACTIONAL_EMAIL_FROM=noreply@example.invalid --env USE_MOCK_AI=false
)
bash "$repo/scripts/configure-test-postgres.sh" "$postgres" postgres
migrate
echo 'PASS: fresh database migrations'
legacy_database_url=postgres://postgres:smoke-only@smoke-legacy-postgres.railway.internal:5432/stella
psql_legacy() {
  docker exec -i "$legacy_postgres" psql -U postgres -d stella -v ON_ERROR_STOP=1 "$@"
}
# Force host password authentication ahead of initdb's loopback trust entries.
# Rewrite as the server user: init.sql later rewrites the same file from SQL.
docker exec -i --user postgres "$legacy_postgres" sh -se <<'SH'
hba="$PGDATA/pg_hba.conf"
{ printf 'host all all 0.0.0.0/0 md5\nhost all all ::/0 md5\n'; cat "$hba"; } > "$hba.password-smoke"
mv "$hba.password-smoke" "$hba"
SH
psql_legacy <<'SQL'
SELECT pg_reload_conf();
SET password_encryption = 'md5';
ALTER ROLE postgres PASSWORD 'smoke-only';
SQL
[[ "$(psql_legacy -tAc "SELECT starts_with(rolpassword, 'md5') FROM pg_authid WHERE rolname = current_user")" == t ]]
# A wrong password must fail; otherwise a trust entry would make the regression vacuous.
if docker exec --env PGPASSWORD=wrong-smoke-password "$legacy_postgres" \
  psql -X -h 127.0.0.1 -U postgres -d stella -v ON_ERROR_STOP=1 -c 'SELECT 1' >/dev/null 2>&1; then
  echo 'FAIL: database host connection did not require a password' >&2
  exit 1
fi
# Apply the deployed migration bundle while the upgrade fixture is a superuser.
migrate "$legacy_database_url"
privileged_exit=0
privileged_output=$(docker run --pull=never --rm --name "$probe" --label "$owner_label=$run_id" \
  --network "container:$postgres" "${api_env[@]}" \
  --env "DATABASE_URL=$legacy_database_url" \
  "$image_id" timeout 30 bun --aot-program-file /app/server.aot 2>&1) || privileged_exit=$?
if [[ "$privileged_exit" == 0 || "$privileged_exit" == 124 \
  || "$privileged_output" != *'Database login requires NOSUPERUSER NOBYPASSRLS role attributes.'* ]]; then
  printf 'FAIL: privileged database login did not fail startup\n%s\n' "$privileged_output" >&2
  exit 1
fi
echo 'PASS: privileged database login refuses API startup'
# The Railway guide uses this bundled SQL on an existing database, then switches its URL.
docker cp "$repo/docker/postgres/init.sql" "$legacy_postgres:/docker-entrypoint-initdb.d/init.sql"
docker exec "$legacy_postgres" psql -X -h /var/run/postgresql -U postgres -d stella \
  -v ON_ERROR_STOP=1 -v owner=postgres -v renamed_owner=stella_owner \
  -f /docker-entrypoint-initdb.d/init.sql
[[ "$(docker exec --env PGPASSWORD=smoke-only "$legacy_postgres" \
  psql -X -h 127.0.0.1 -U stella_owner -d stella -v ON_ERROR_STOP=1 \
  -tAc 'SELECT current_user')" == stella_owner ]]
[[ "$(docker exec --user postgres "$legacy_postgres" \
  psql -X -U stella_maintenance -d stella -v ON_ERROR_STOP=1 -qtAc \
  "SET ROLE stella_bootstrap; SELECT starts_with(rolpassword, 'SCRAM-SHA-256$') FROM pg_authid WHERE rolname = 'stella_owner'")" == t ]]
echo 'PASS: MD5 owner cutover retains password-authenticated access'
[[ "$(docker exec "$legacy_postgres" psql -U stella_owner -d stella -tAc \
  'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')" == 'f|f' ]]
[[ "$(docker exec "$legacy_postgres" psql -U stella_owner -d stella -tAc \
  "SELECT pg_has_role(current_user, 'stella_public_sanctions_reader', 'SET')")" == t ]]
legacy_database_url=postgres://stella_owner:smoke-only@smoke-legacy-postgres.railway.internal:5432/stella
migrate "$legacy_database_url"
echo 'PASS: migrated database owner cutover'
psql_smoke -c 'CREATE TABLE drizzle.__migration_history_smoke_backup AS SELECT * FROM drizzle.__drizzle_migrations ORDER BY id DESC LIMIT 2' >/dev/null
[[ "$(psql_smoke -tAc 'SELECT count(*) FROM drizzle.__migration_history_smoke_backup')" == 2 ]]
[[ "$(psql_smoke -tAc "WITH corrupted AS (UPDATE drizzle.__drizzle_migrations AS migration SET hash = repeat('0', 64) FROM drizzle.__migration_history_smoke_backup AS backup WHERE migration.id = (SELECT min(id) FROM drizzle.__migration_history_smoke_backup) AND migration.id = backup.id RETURNING 1) SELECT count(*) FROM corrupted")" == 1 ]]
migration_exit=0
migration_output=$(migrate 2>&1) || migration_exit=$?
printf '%s\n' "$migration_output"
[[ "$migration_exit" == 0 && "$migration_output" == *'"event":"migrate.stale_bundle_noop"'* ]] || {
  echo 'Hash mismatch without pending SQL did not take the approved no-op path.' >&2
  exit 1
}
[[ "$(psql_smoke -tAc "WITH deleted AS (DELETE FROM drizzle.__drizzle_migrations WHERE id = (SELECT max(id) FROM drizzle.__migration_history_smoke_backup) RETURNING 1) SELECT count(*) FROM deleted")" == 1 ]]
migration_exit=0
migration_output=$(migrate 2>&1) || migration_exit=$?
printf '%s\n' "$migration_output"
[[ "$migration_exit" != 0 && "$migration_exit" != "$migrate_stalled_exit" && "$migration_output" == *'"event":"migrate.stale_bundle_refused"'* ]] || {
  echo 'Migration did not refuse inconsistent history with pending SQL.' >&2
  exit 1
}
[[ "$(psql_smoke -tAc "SELECT count(*) FROM drizzle.__drizzle_migrations WHERE id = (SELECT max(id) FROM drizzle.__migration_history_smoke_backup)")" == 0 ]] || {
  echo 'Migration changed the pending receipt despite refusing the bundle.' >&2
  exit 1
}
[[ "$(psql_smoke -tAc "WITH restored AS (UPDATE drizzle.__drizzle_migrations AS migration SET hash = backup.hash FROM drizzle.__migration_history_smoke_backup AS backup WHERE migration.id = backup.id AND migration.hash = repeat('0', 64) RETURNING 1) SELECT count(*) FROM restored")" == 1 ]]
[[ "$(psql_smoke -tAc "WITH restored AS (INSERT INTO drizzle.__drizzle_migrations SELECT * FROM drizzle.__migration_history_smoke_backup WHERE id = (SELECT max(id) FROM drizzle.__migration_history_smoke_backup) RETURNING 1) SELECT count(*) FROM restored")" == 1 ]]
psql_smoke -c 'DROP TABLE drizzle.__migration_history_smoke_backup' >/dev/null
migrate
echo 'PASS: stale bundle refused with pending SQL and restored history accepted'

docker run --pull=never --detach --name "$api" --label "$owner_label=$run_id" --network "container:$postgres" \
  "${api_env[@]}" --env "DATABASE_URL=$legacy_database_url" \
  "$image_id" >/dev/null
ready=false
for ((attempt=0; attempt<60; attempt++)); do
  if docker exec "$api" bun -e 'const r = await fetch("http://127.0.0.1:3001/live"); process.exit(r.ok ? 0 : 1)' >/dev/null 2>&1 \
    && docker logs "$api" 2>&1 | grep -F '"message":"scheduler.started"' >/dev/null; then
    ready=true
    break
  fi
  if [[ "$(docker inspect --format '{{.State.Running}}' "$api")" != true ]]; then
    break
  fi
  sleep 2
done
if [[ "$ready" != true ]]; then
  docker logs "$api"
  echo 'API did not reach /live plus scheduler.started.' >&2
  exit 1
fi
echo 'PASS: API /live and scheduler.started'
docker exec "$api" bun -e 'const r = await fetch("http://127.0.0.1:3001/health"); process.exit(r.status === 200 ? 0 : 1)'
echo 'PASS: API /health after database owner cutover'

output=$(run_probe "$image_id" timeout 20 /app/collab 2>&1 || true)
if grep -qiE 'cannot (find|resolve) (module|package)' <<< "$output" \
  || ! grep -q 'Invalid environment variables' <<< "$output"; then
  printf 'FAIL: collab did not reach environment validation\n%s\n' "$output" >&2
  exit 1
fi
echo 'PASS: collab reached environment validation'

for entrypoint in /app/document-processing-worker.js /app/file-derivative-worker.js /app/backfill-case-law-slugs.js /app/backfill-document-citations.js /app/complete-sk-us-raw.js /app/load-bulk-case-law-part.js /app/link-source-twins.js /app/sk-court-index-report.js /app/sk-court-index-load.js /app/link-superseded-index-decisions.js /app/import-cz-us-roster.js /app/review-account.js /app/partner-oauth-client.js; do
  output=$(run_probe "$image_id" timeout 20 bun "$entrypoint" 2>&1 || true)
  if grep -qiE 'cannot (find|resolve) (module|package)' <<< "$output" \
    || ! grep -q 'Invalid environment variables' <<< "$output"; then
    printf 'FAIL: %s did not reach environment validation\n%s\n' "$entrypoint" "$output" >&2
    exit 1
  fi
  printf 'PASS: %s reached environment validation\n' "$entrypoint"
done
for entrypoint in /app/better-auth-migration-audit.js /app/better-auth-microsoft-identity-map.js /app/better-auth-17-backfill.js /app/database-census.js /app/better-auth-sign-in-replay.js; do
  output=$(run_probe "$image_id" timeout 20 bun "$entrypoint" 2>&1 || true)
  if grep -qiE 'cannot (find|resolve) (module|package)' <<< "$output" \
    || ! grep -q '"code":"invalid-arguments"' <<< "$output"; then
    printf 'FAIL: %s did not reach command validation\n%s\n' "$entrypoint" "$output" >&2
    exit 1
  fi
  printf 'PASS: %s reached command validation\n' "$entrypoint"
done
run_probe "$image_id" timeout 20 bun /app/reread.js --help
echo 'PASS: reread help'
run_probe "$image_id" timeout 20 bun /app/legal-atlas.js list
echo 'PASS: legal-atlas list'
run_probe "$image_id" test -f /tmp/image-smoke-ok
echo 'PASS: final image carries runtime-asset-smoke success marker'
echo 'PASS: full local release smoke'
