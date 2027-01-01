#!/usr/bin/env bash
#
# Rehearse this checkout's database upgrade the way a promotion runs it.
#
# A fresh-database migration proves a migration is correct on an empty table
# and nothing about how it behaves on a corpus-sized one. This script starts
# from the schema the promoted release actually serves (its published API
# image applies it), fills the registered high-volume tables with
# scale-shaped rows, then follows a deploy's order under a wall-clock budget:
#
#   1. `migrate --online=finalized`: this checkout's schema migrations and
#      the finalized online entries, the work a deploy does before its
#      rollout.
#   2. The promoted release's own image boots against that database:
#      production keeps serving that release, and replaces its tasks, until
#      the candidate rolls out, and a promotion that fails after its
#      migrations leaves it serving indefinitely, so what a deploy runs
#      before its rollout must leave the previous release able to start.
#   3. This checkout's own image rolls out against that database and keeps
#      serving, its scheduler running, as a deploy's rollout leaves it.
#   4. The pending online drain (`db:drain-pending-online`) builds the
#      pending online entries beside it: a deploy starts the drain only once
#      its rollout is accepted, when no task of the previous release is left
#      and the new release's scheduler runs the workers a pending repair's
#      admission waits on (the population fold the decision gate reads).
#      The rollout stops when the drain ends.
#
# It then runs the full migrate entrypoint to prove the deploy and its drain
# left a fixed point with every registered online repair checked, checks that
# the migrated schema matches schema.ts, and boots this checkout.
#
# Inputs (environment):
#   DATABASE_URL                       an EMPTY database (refused otherwise);
#                                      every row written to it is disposable
#   REHEARSAL_BASE_REF                 stable tag to upgrade from (vX.Y.Z):
#                                      the release the deployment serves.
#                                      Required; CI asks production for it
#                                      (scripts/migration-rehearsal-base.ts)
#   REHEARSAL_BASE_IMAGE_REPOSITORY    default ghcr.io/stella/stella-api
#   REHEARSAL_BASE_DATABASE_URL        DATABASE_URL as seen from inside the
#                                      base image's container; default
#                                      DATABASE_URL (Linux host network)
#   REHEARSAL_DECISIONS                decisions to seed; the other tables
#                                      are fixed multiples (see
#                                      apps/api/src/scripts/seed-migration-rehearsal-plan.ts)
#   REHEARSAL_MIGRATE_BUDGET_SECONDS   default 900; the deploy's migrate and
#                                      its drain share one budget, the full
#                                      rerun has another
#   REHEARSAL_WRITER_GAP_BUDGET_SECONDS
#                                      longest a contending writer session
#                                      may go without a commit during the
#                                      upgrade, drain and rerun; default 60
#
# The upgrade, the drain and the rerun run against a writer that keeps short
# transactions open on the corpus tables, the way production's ingestion and
# projection workers do: DDL that needs ACCESS EXCLUSIVE on those tables has
# to win a gap between writer transactions, and a single short lock wait does
# not. The writer records every commit, and the upgrade fails when any of its
# sessions went longer than the writer gap budget without one: an upgrade
# that keeps corpus writers out for minutes stalls production's workers for
# minutes even when it finishes within its own budget. Exits non-zero when
# the database is not empty, the base schema cannot be applied, the seed
# fails, the upgrade or the drain fails or outruns the budget they share, the
# promoted release, or this checkout at its rollout, does not reach readiness
# against the database the deploy's migrate produced (the error names its
# refusing startup check and the migrations this checkout applied), the
# rollout exits during the drain, corpus writers were kept out for longer
# than the writer gap budget, the rerun changes the applied migrations, a
# CHECK constraint's validity, or the rows an online repair rewrites, or the
# schema drifts from schema.ts.
#
# The base image is pulled only when it is not already present, so a caller
# that pulled it with credentials this script never sees (CI does, before it
# drops them) can run without registry access.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
base_ref="${REHEARSAL_BASE_REF:-}"
image_repository="${REHEARSAL_BASE_IMAGE_REPOSITORY:-ghcr.io/stella/stella-api}"
base_database_url="${REHEARSAL_BASE_DATABASE_URL:-$DATABASE_URL}"
decisions="${REHEARSAL_DECISIONS:-}"
budget="${REHEARSAL_MIGRATE_BUDGET_SECONDS:-900}"
writer_gap_budget="${REHEARSAL_WRITER_GAP_BUDGET_SECONDS:-60}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
stable_tag='^v[0-9]+\.[0-9]+\.[0-9]+$'

log() {
  printf '==> %s\n' "$*"
}

fail() {
  echo "::error::$*" >&2
  exit 1
}

# Epoch milliseconds on the clock the contender stamps its commits with.
now_ms() {
  bun -e 'console.log(Date.now())'
}

if [[ -z "$base_ref" ]]; then
  fail "Set REHEARSAL_BASE_REF to the stable release tag the deployment serves (vX.Y.Z)."
fi
if [[ ! "$base_ref" =~ $stable_tag ]]; then
  fail "Could not resolve a stable base release to upgrade from (got '${base_ref}')."
fi
base_image="${image_repository}:${base_ref}"
log "Base release: ${base_ref}"
log "Refusing anything but an empty database"
bun "$repo_root/scripts/migration-rehearsal-db.ts" assert-empty

# Install cleanup before allocating any owned resources.
runtime_dir=""
contender_pid=""
compose_project=""
base_container=""
served_container=""
rollout_container=""
checkout_container=""
checkout_image=""
compose_files=()
stop_contender() {
  if [[ -n "$contender_pid" ]]; then
    kill "$contender_pid" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$contender_pid" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL "$contender_pid" 2>/dev/null || true
    wait "$contender_pid" 2>/dev/null || true
    contender_pid=""
  fi
}
cleanup() {
  local status=$?
  trap - EXIT
  stop_contender
  for name in "$base_container" "$served_container" "$rollout_container" "$checkout_container"; do
    [[ -n "$name" ]] || continue
    if ((status != 0)); then
      timeout --foreground --kill-after=5 10 docker logs "$name" >&2 || true
    fi
    timeout --foreground --kill-after=5 15 docker rm -f "$name" >/dev/null 2>&1 || true
  done
  if [[ -n "$compose_project" && -f "$runtime_dir/compose.json" ]]; then
    if ((status != 0)); then
      timeout --foreground --kill-after=5 10 docker compose "${compose_files[@]}" -p "$compose_project" --profile dev logs >&2 || true
    fi
    timeout --foreground --kill-after=5 30 docker compose "${compose_files[@]}" -p "$compose_project" --profile dev down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
  if [[ -n "$checkout_image" ]]; then
    timeout --foreground --kill-after=5 15 docker image rm "$checkout_image" >/dev/null 2>&1 || true
  fi
  [[ -z "$runtime_dir" ]] || rm -rf "$runtime_dir"
  exit "$status"
}
trap cleanup EXIT
runtime_dir="$(mktemp -d)"
chmod 700 "$runtime_dir"
run_id="rehearsal-$(basename "$runtime_dir" | tr '[:upper:].' '[:lower:]-')"
compose_project="$run_id"
base_container="${run_id}-base"
served_container="${run_id}-served"
rollout_container="${run_id}-rollout"
checkout_container="${run_id}-candidate"
checkout_image="stella-api-migration-rehearsal:${run_id}"
repair_report="$runtime_dir/repairs.jsonl"
contender_log="$runtime_dir/contender.log"
ledger_before="$runtime_dir/ledger-before.txt"
ledger_after="$runtime_dir/ledger-after.txt"
tooling="${REHEARSAL_CI_TOOLING:-$repo_root}"
compose_files=(-f "$repo_root/docker-compose.yml" -f "$runtime_dir/compose.json" -f "$runtime_dir/credentials.json")

prepare_dependencies() {
  set -euo pipefail
  bun "$tooling/scripts/ci-service-images.ts" --pull-compose "$repo_root/docker-compose.yml" rustfs gotenberg rustfs-setup >"$runtime_dir/compose.json"
  # Releases refuse the development example credentials in strict runtime
  # mode, so this run's object store gets its own.
  bun -e 'const [access, secret] = [crypto.randomUUID(), crypto.randomUUID()].map((id) => id.replaceAll("-", "")); console.log(JSON.stringify({ services: { rustfs: { environment: { RUSTFS_ACCESS_KEY: access, RUSTFS_SECRET_KEY: secret } }, "rustfs-setup": { environment: { AWS_ACCESS_KEY_ID: access, AWS_SECRET_ACCESS_KEY: secret } } } }))' >"$runtime_dir/credentials.json"
  docker compose "${compose_files[@]}" -p "$compose_project" --profile dev up --pull never -d --wait --wait-timeout 60 rustfs gotenberg
  docker compose "${compose_files[@]}" -p "$compose_project" --profile dev run --pull never --rm --no-deps rustfs-setup
  # Derive credentials from the service definition instead of a second catalog.
  docker compose "${compose_files[@]}" -p "$compose_project" --profile dev config --format json >"$runtime_dir/services.json"
  bun "$tooling/scripts/ci-service-images.ts" --pull "$repo_root/apps/api/Dockerfile"
  bun "$tooling/scripts/ci-service-images.ts" --build "$repo_root/apps/api/Dockerfile" -- \
    --progress=plain --file "$repo_root/apps/api/Dockerfile" \
    --build-arg "STELLA_VERSION=$(tr -d '[:space:]' <"$repo_root/VERSION")" \
    --build-arg "STELLA_COMMIT_SHA=$(git -C "$repo_root" rev-parse HEAD)" \
    --tag "$checkout_image" "$repo_root"
  if ! docker image inspect "$base_image" >/dev/null 2>&1; then
    bash "$tooling/scripts/retry.sh" docker pull --quiet "$base_image"
  fi
}

# Preparation shares one wall-clock cap, including all pulls and the build.
log "Preparing readiness dependencies and the candidate image (360s)"
timeout --foreground --kill-after=5 360 bash -c "$(declare -p tooling repo_root runtime_dir compose_files compose_project checkout_image base_image); $(declare -f prepare_dependencies); prepare_dependencies"

content_encryption_key="$(openssl rand -hex 32)"
s3_access_key="$(bun -e 'const c = await Bun.file(process.argv[1]).json(); const key = c.services.rustfs.environment.RUSTFS_ACCESS_KEY; if (typeof key !== "string" || !key) throw new TypeError("Missing RustFS access key"); process.stdout.write(key)' "$runtime_dir/services.json")"
s3_secret_key="$(bun -e 'const c = await Bun.file(process.argv[1]).json(); const key = c.services.rustfs.environment.RUSTFS_SECRET_KEY; if (typeof key !== "string" || !key) throw new TypeError("Missing RustFS secret key"); process.stdout.write(key)' "$runtime_dir/services.json")"

api_env=(
  --env "DATABASE_URL=${base_database_url}"
  --env "BETTER_AUTH_SECRET=migration-rehearsal-secret-at-least-32-characters"
  --env "BETTER_AUTH_URL=http://127.0.0.1:3001"
  --env "CONTENT_ENCRYPTION_KEY=${content_encryption_key}"
  --env "EMAIL_PROVIDER=smtp"
  --env "FRONTEND_URL=http://127.0.0.1:3000"
  --env "GOTENBERG_PASSWORD=migration-rehearsal"
  --env "GOTENBERG_URL=http://127.0.0.1:3003"
  --env "GOTENBERG_USERNAME=migration-rehearsal"
  --env "REDIS_URL=redis://127.0.0.1:6379"
  --env "S3_BUCKET=stella"
  --env "S3_CREDENTIALS_PROVIDER=env"
  --env "S3_ACCESS_KEY_ID=${s3_access_key}"
  --env "S3_SECRET_ACCESS_KEY=${s3_secret_key}"
  --env "S3_ENDPOINT=http://127.0.0.1:9000"
  --env "S3_REGION=us-east-1"
  --env "SMTP_HOST=127.0.0.1"
  --env "SMTP_PORT=1025"
  --env "TRANSACTIONAL_EMAIL_FROM=noreply@example.com"
  # The release's scheduler runs its maintenance behind the same admission
  # as this script's migrate and drain; left unset, the gate holds it all.
  --env DB_LOAD_GATE_EBS_SIGNAL
  --env DB_LOAD_GATE_BUSY_WINDOWS
)

boot_api() {
  set -euo pipefail
  local image="$1" name="$2"
  docker run --pull=never -d --name "$name" --network host "${api_env[@]}" "$image" >/dev/null
  while true; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$name")" == true ]] || return 1
    # Readiness belongs to an owned process that registered its real scheduler.
    if docker logs "$name" 2>&1 | grep -F '"message":"scheduler.started"' >/dev/null &&
      curl --connect-timeout 2 --max-time 5 -fsS http://127.0.0.1:3001/ready >/dev/null &&
      [[ "$(docker inspect -f '{{.State.Running}}' "$name")" == true ]]; then
      return 0
    fi
    sleep 1
  done
}

# Boots an API image and leaves it serving once ready. An optional third
# argument names a function that is handed the failed container's log file
# and may fail with a more specific explanation.
start_until_ready() {
  local image="$1" name="$2" explain="${3:-}"
  if ! timeout --foreground --kill-after=5 120 bash -c "$(declare -p api_env); $(declare -f boot_api); boot_api \"\$1\" \"\$2\"" _ "$image" "$name"; then
    timeout --foreground --kill-after=5 10 docker logs "$name" >"$runtime_dir/$name.log" 2>&1 || true
    cat "$runtime_dir/$name.log" >&2
    [[ -z "$explain" ]] || "$explain" "$runtime_dir/$name.log"
    fail "API image ${image} exited or did not answer /ready with its scheduler within 120s."
  fi
}

stop_api() {
  timeout --foreground --kill-after=5 15 docker stop --time 10 "$1" >/dev/null
  timeout --foreground --kill-after=5 15 docker rm -f "$1" >/dev/null
}

# Boots an API image to readiness, then stops it.
boot_until_ready() {
  start_until_ready "$@"
  stop_api "$2"
}

log "Applying the base schema from ${base_image}"
docker run --pull=never --rm --network host \
  --env "DATABASE_URL=${base_database_url}" \
  --env DB_LOAD_GATE_EBS_SIGNAL --env DB_LOAD_GATE_BUSY_WINDOWS \
  "$base_image" \
  bun /app/apps/api/src/db/migrate.js

log "Booting the running base release before target fixtures"
boot_until_ready "$base_image" "$base_container"
bun "$repo_root/scripts/migration-rehearsal-db.ts" ledger >"$ledger_before"

seed_args=()
if [[ -n "$decisions" ]]; then
  seed_args+=(--decisions "$decisions")
fi
log "Seeding scale-shaped rows"
seed_started="$(date +%s)"
# Expand the optional flag vector only when it has entries under nounset.
(cd "$repo_root/apps/api" && bun run src/scripts/seed-migration-rehearsal.ts ${seed_args[@]+"${seed_args[@]}"})
seed_seconds=$(($(date +%s) - seed_started))

# The writer must hold its locks before the upgrade starts, and must still
# be running when it ends: an upgrade that ran without contention proves
# nothing about lock waits.
log "Starting the contending writer"
bun "$repo_root/scripts/migration-rehearsal-db.ts" contend >"$contender_log" 2>&1 &
contender_pid=$!
assert_contender_alive() {
  if ! kill -0 "$contender_pid" 2>/dev/null; then
    cat "$contender_log"
    fail "The contending writer exited: $1"
  fi
}
for _ in $(seq 1 120); do
  if grep -q "contending: locks held" "$contender_log"; then
    break
  fi
  assert_contender_alive "before it held its locks."
  sleep 0.5
done
grep -q "contending: locks held" "$contender_log" ||
  fail "The contending writer did not report holding its locks within 60s."

log "Upgrading to this checkout as a deploy does, with migrate --online=finalized (budget ${budget}s)"
window_started_ms="$(now_ms)"
upgrade_started="$(date +%s)"
if ! (cd "$repo_root/apps/api" && timeout --foreground "$budget" bun run src/db/migrate.ts --online=finalized); then
  upgrade_seconds=$(($(date +%s) - upgrade_started))
  if ((upgrade_seconds >= budget)); then
    fail "The upgrade did not finish within ${budget}s on a scale-shaped database."
  fi
  fail "The upgrade failed on a scale-shaped database after ${upgrade_seconds}s."
fi
upgrade_seconds=$(($(date +%s) - upgrade_started))

explain_served_refusal() {
  local explanation
  explanation="$(bun "$repo_root/scripts/migration-rehearsal-startup-refusal.ts" "$1" "$ledger_before" "$ledger_after")" ||
    explanation="its log could not be classified (see above)"
  fail "The promoted release ${base_ref} cannot boot against the database this checkout's upgrade produced: ${explanation}. Production keeps serving ${base_ref} until this release rolls out, so what a deploy runs before its rollout (schema migrations and finalized online entries) must stay compatible with ${base_ref}'s startup checks: expand in this release, contract in a later one or in a pending online entry."
}

# Before the drain: a deploy builds pending online entries only after its
# rollout, so the promoted release never starts against them.
log "Booting the promoted release ${base_ref} against the upgraded database"
bun "$repo_root/scripts/migration-rehearsal-db.ts" ledger >"$ledger_after"
boot_until_ready "$base_image" "$served_container" explain_served_refusal

explain_rollout_refusal() {
  local explanation
  explanation="$(bun "$repo_root/scripts/migration-rehearsal-startup-refusal.ts" "$1" "$ledger_before" "$ledger_after")" ||
    explanation="its log could not be classified (see above)"
  fail "This checkout cannot boot against the database its deploy's migrate leaves at the rollout, before the pending online drain: ${explanation}. A deploy rolls this release out before it builds pending online entries, so its startup checks may require only what migrate --online=finalized completes."
}

# The drain's units wait on workers only a running release's scheduler runs,
# so the release a deploy has rolled out serves for as long as the drain runs.
log "Rolling out this checkout against the upgraded database, as a deploy does before its drain"
start_until_ready "$checkout_image" "$rollout_container" explain_rollout_refusal
assert_rollout_alive() {
  local running
  running="$(timeout --foreground --kill-after=5 10 docker inspect -f '{{.State.Running}}' "$rollout_container" 2>/dev/null)" || running=""
  if [[ "$running" != true ]]; then
    fail "This checkout's rolled-out release exited $1 (its log follows)."
  fi
}
assert_contender_alive "before the pending online drain, so the drain would run without contention."

# The deploy's migrate and its drain together are the upgrade, so the drain
# gets what the migrate left of the upgrade's budget.
drain_budget=$((budget - upgrade_seconds))
if ((drain_budget <= 0)); then
  fail "The upgrade left none of its ${budget}s budget for the pending online drain."
fi
# A drain that only waits ends on its own before the budget kills it, so it
# names every unit it waits for.
drain_within=$((drain_budget > 60 ? drain_budget - 30 : (drain_budget + 1) / 2))
log "Draining the pending online entries beside the rollout, as a deploy does once its rollout is accepted (remaining budget ${drain_budget}s)"
drain_started="$(date +%s)"
if ! (cd "$repo_root/apps/api" && timeout --foreground "$drain_budget" bun run src/scripts/drain-pending-online-units.ts "--within-seconds=${drain_within}"); then
  drain_seconds=$(($(date +%s) - drain_started))
  assert_rollout_alive "during the pending online drain, so the workers the drain waits on stopped"
  if ((drain_seconds >= drain_budget)); then
    fail "The pending online drain did not finish within the ${drain_budget}s the upgrade left of its ${budget}s budget on a scale-shaped database."
  fi
  fail "The pending online drain failed on a scale-shaped database after ${drain_seconds}s; each unit it set aside is named in an online.pending_unit_blocked line above."
fi
drain_seconds=$(($(date +%s) - drain_started))
assert_rollout_alive "during the pending online drain"
# The rerun proves a fixed point, so no scheduler may write beside it.
stop_api "$rollout_container"

log "Rerunning the upgrade in full: the deploy and its drain must leave a fixed point"
state_before="$(bun "$repo_root/scripts/migration-rehearsal-db.ts" digest)"
rerun_started="$(date +%s)"
(cd "$repo_root/apps/api" && timeout --foreground "$budget" bun run src/db/migrate.ts --rehearsal-online-repair-report "$repair_report") ||
  fail "Rerunning the full migrate entrypoint on an upgraded and drained database failed."
rerun_seconds=$(($(date +%s) - rerun_started))
state_after="$(bun "$repo_root/scripts/migration-rehearsal-db.ts" digest)"
if [[ "$state_before" != "$state_after" ]]; then
  printf 'before: %s\nafter:  %s\n' "$state_before" "$state_after"
  fail "Rerunning the full migrate entrypoint changed the database: the deploy's migrate and its drain did not leave a fixed point."
fi

log "Checking the actual online repair census and attempts"
(cd "$repo_root/apps/api" && bun run src/scripts/assert-online-migration-rehearsal.ts "$repair_report")
assert_contender_alive "during the upgrade, so part of it ran without contention."
window_ended_ms="$(now_ms)"
stop_contender

log "Checking how long corpus writers were kept out (budget ${writer_gap_budget}s)"
writer_gap="$(bun "$repo_root/scripts/migration-rehearsal-writer-gap.ts" \
  "$contender_log" "$window_started_ms" "$window_ended_ms" "$writer_gap_budget")" ||
  fail "Corpus writers were kept out for longer than ${writer_gap_budget}s during the upgrade (see the error above)."

log "Checking the migrated schema against schema.ts"
parity_output="$(cd "$repo_root/apps/api" && bun --bun drizzle-kit push --explain 2>&1)" || true
if ! grep -q "No changes detected" <<<"$parity_output"; then
  printf '%s\n' "$parity_output"
  fail "The upgraded schema does not match schema.ts."
fi

log "Booting this checkout after migration proofs and writer completion"
boot_until_ready "$checkout_image" "$checkout_container"

{
  echo "### Migration upgrade rehearsal"
  echo
  echo "| Step | Result |"
  echo "| --- | --- |"
  echo "| Base release | \`${base_ref}\` |"
  echo "| Seed | ${seed_seconds}s |"
  echo "| Upgrade (\`migrate --online=finalized\`) | ${upgrade_seconds}s of ${budget}s, against a contending writer |"
  echo "| \`${base_ref}\` after the upgrade, before the drain | ready |"
  echo "| This checkout rolled out before the drain | ready, serving with its scheduler until the drain ended |"
  echo "| Pending online drain | ${drain_seconds}s of the remaining ${drain_budget}s, beside the rollout and against a contending writer |"
  echo "| Full rerun | ${rerun_seconds}s, state unchanged |"
  echo "| Writer max gap | ${writer_gap} |"
  echo "| Schema parity | no changes detected |"
} | tee -a "$summary"
