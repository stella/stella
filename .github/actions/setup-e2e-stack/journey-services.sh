#!/usr/bin/env bash
# The parts of the stack that only some journeys need. Each caller names what
# its journeys use; nothing here starts by default.
#
#   journey-services.sh compose <service>...      Compose services to start
#   journey-services.sh prepare <service>...      data and models, before the API
#   journey-services.sh environment <service>...  settings for the API and workers
#   journey-services.sh start <service>...        processes beside the API
set -euo pipefail

command=${1:?A command is required}
shift
workspace=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)

ocr_models=/tmp/ocr-models
usage_secret=/tmp/usage-provider-secret
usage_plans=$workspace/apps/web/e2e/core/flagged/usage-plans.json

api_script() {
  (cd "$workspace/apps/api" && NODE_ENV=development STELLA_LOCAL_DEV=1 bun "$@")
}

# The log line proves the worker took its queue; a live process alone does not.
start_worker() {
  local name=$1 started=$2
  local log=/tmp/$name.log
  (
    cd "$workspace/apps/api"
    NODE_ENV=development STELLA_LOCAL_DEV=1 \
      nohup bun "src/scripts/$name.ts" > "$log" 2>&1 &
    echo $! > "/tmp/$name.pid"
  )
  for i in {1..60}; do
    if grep -Fq "$started" "$log"; then
      echo "$name up after ${i}s"
      return 0
    fi
    kill -0 "$(cat "/tmp/$name.pid")" 2> /dev/null || break
    sleep 1
  done
  echo "::error::$name never took its queue"
  tail -200 "$log" || true
  return 1
}

for service in "$@"; do
  case "$command:$service" in
    # PDF copies and thumbnails of uploaded and saved documents.
    compose:pdf) echo gotenberg ;;
    prepare:pdf | environment:pdf) ;;
    start:pdf) start_worker file-derivative-worker file_derivative.worker_started ;;

    # Text of scanned documents. Requests wait for the next batch; five minutes
    # is the shortest interval the API accepts.
    compose:ocr) ;;
    prepare:ocr) api_script src/scripts/fetch-ocr-models.ts "$ocr_models" ;;
    environment:ocr)
      echo "DOCUMENT_OCR_BATCH_INTERVAL_MINUTES=5"
      echo "DOCUMENT_OCR_MODEL_DIR=$ocr_models"
      ;;
    start:ocr) start_worker document-processing-worker document_processing.worker_started ;;

    # Several people in one document. The web build also needs
    # VITE_FEATURE_FOLIO_COLLAB=true and VITE_COLLAB_URL=ws://localhost:3002.
    compose:collab | prepare:collab) ;;
    environment:collab)
      echo "STELLA_COLLAB_SERVICE_TOKEN=local-collab-service-token-at-least-32-chars"
      ;;
    start:collab)
      (
        cd "$workspace"
        NODE_ENV=development STELLA_LOCAL_DEV=1 \
          STELLA_API_URL=http://localhost:3001 \
          STELLA_COLLAB_MODE=single-process STELLA_COLLAB_PORT=3002 \
          nohup bun apps/collab/src/index.ts > /tmp/collab.log 2>&1 &
        echo $! > /tmp/collab.pid
      )
      bash "$workspace/scripts/ci/wait-for-collab-server.sh"
      ;;

    # SharePoint, still off for every organization until it turns it on. The
    # API asks a stand-in for Microsoft on port 4010, which the journey starts;
    # see the action's API step.
    compose:sharepoint | prepare:sharepoint | start:sharepoint) ;;
    environment:sharepoint)
      echo "FEATURE_SHAREPOINT=true"
      echo "FEATURE_SHAREPOINT_SYNC=true"
      echo "MICROSOFT_AUTH_CLIENT_ID=local-microsoft"
      echo "MICROSOFT_AUTH_CLIENT_SECRET=local-microsoft"
      echo "MICROSOFT_AUTH_TENANT_ID=00000000-0000-0000-0000-000000000000"
      ;;

    # Decisions and statutes, searchable through Postgres. The seeds also write
    # the search rows, so nothing has to be indexed afterwards. Opening a
    # decision asks the mock model for its analysis.
    compose:legal) ;;
    prepare:legal)
      api_script scripts/seed-legislation.ts
      api_script scripts/seed-case-law.ts
      ;;
    environment:legal)
      echo "FEATURE_PUBLIC_LAW=true"
      echo "CASE_LAW_DERIVED_AI=on"
      ;;
    start:legal) ;;

    # Outgoing mail, readable at http://127.0.0.1:8025/api/v1/messages, and a
    # domain for the addresses that take mail into a matter.
    compose:mail) echo mailpit ;;
    prepare:mail | start:mail) ;;
    environment:mail) echo "INBOUND_MAIL_DOMAIN=inbound.example.test" ;;

    # The features that are off by default. The API also grants them to the
    # seeded organization, and answers for the catalogue's skills on GitHub; see
    # the action's API step.
    compose:features | prepare:features) ;;
    environment:features)
      api_script scripts/journey-feature-flags.ts
      echo "MCP_WEB_HANDOFF_MINT_ENABLED=true"
      ;;
    start:features) ;;

    # A plan to subscribe to, and a payment provider whose events the journeys
    # sign with a secret made for this run. The web build also needs
    # VITE_FEATURE_USAGE=true.
    compose:usage | start:usage) ;;
    prepare:usage)
      secret=$(openssl rand -hex 32)
      echo "::add-mask::$secret"
      (umask 077 && echo "$secret" > "$usage_secret")
      STELLA_USAGE_POLICY_SEEDS=$(tr -d '\n' < "$usage_plans") \
        api_script scripts/seed-usage-policies.ts
      ;;
    environment:usage)
      echo "FEATURE_USAGE=true"
      echo "HOSTED_USAGE_WEBHOOK_SECRET=$(cat "$usage_secret")"
      echo "STELLA_USAGE_POLICY_SEEDS=$(tr -d '\n' < "$usage_plans")"
      ;;

    # Recordings and dictation. No speech model is reachable, so the API's
    # preload answers in the provider's place; see the action's API step.
    compose:speech | prepare:speech | start:speech) ;;
    environment:speech) echo "OPENROUTER_API_KEY=test-transcription-key" ;;
    # A company register with one made-up company. The API answers for it in
    # its own process; see the action's API step.
    compose:registry | prepare:registry | environment:registry | start:registry) ;;

    *)
      echo "::error::Unknown journey service or command: $command $service" >&2
      exit 1
      ;;
  esac
done
