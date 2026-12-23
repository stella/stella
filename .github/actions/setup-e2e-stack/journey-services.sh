#!/usr/bin/env bash
# The parts of the stack that only some journeys need. Each caller names what
# its journeys use; nothing here starts by default.
#
#   journey-services.sh compose <service>...      Compose services to start
#   journey-services.sh environment <service>...  settings for the API and workers
#   journey-services.sh start <service>...        processes beside the API
set -euo pipefail

command=${1:?A command is required}
shift
workspace=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)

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
    environment:pdf) ;;
    start:pdf) start_worker file-derivative-worker file_derivative.worker_started ;;

    # Outgoing mail, readable at http://127.0.0.1:8025/api/v1/messages.
    compose:mail) echo mailpit ;;
    environment:mail | start:mail) ;;

    # Every feature a deployment can turn on. The API also grants them to the
    # seeded organization; see the action's API step.
    compose:features) ;;
    environment:features)
      (
        cd "$workspace/apps/api"
        NODE_ENV=development STELLA_LOCAL_DEV=1 bun scripts/journey-feature-flags.ts
      )
      ;;
    start:features) ;;

    *)
      echo "::error::Unknown journey service or command: $command $service" >&2
      exit 1
      ;;
  esac
done
