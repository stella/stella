#!/usr/bin/env bash
set -euo pipefail

# GitHub response traces stay in a private directory: they contain credentials
# and payloads. Only HTTP status/retry metadata may leave that directory.
# bash 3.2 is required by macOS and Windows release runners.
#
# When GH_RETRY_STATUS_FILE is set, a failed command writes that metadata to it
# as "<HTTP status, 0 without a response> <Retry-After seconds or -1>", so a
# caller can reconcile a write that is not safe to repeat blindly.

if (($# == 0)); then
  echo 'usage: gh-retry.sh <gh subcommand> [args...]' >&2
  exit 2
fi
case "$1" in
  public-get)
    # No arbitrary URL, flags, query or redirect. Only stable release metadata.
    release_path='^repos/[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9_][a-zA-Z0-9_.-]*/releases/tags/v[0-9]+[.][0-9]+[.][0-9]+$'
    if (($# != 2)) || [[ ! "$2" =~ $release_path ]]; then
      echo 'usage: gh-retry.sh public-get repos/OWNER/REPO/releases/tags/vMAJOR.MINOR.PATCH' >&2
      exit 2
    fi
    ;;
  resume-artifact)
    # Completes FILE, the first part of a workflow artifact's archive, in
    # place: each attempt asks only for the bytes that are missing. The caller
    # bounds the transfer and checks the archive's digest.
    archive_path='^repos/[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9_][a-zA-Z0-9_.-]*/actions/artifacts/[0-9]+/zip$'
    if (($# != 3)) || [[ ! "$2" =~ $archive_path || ! -f "$3" || -z "${GH_TOKEN:-}" ]]; then
      echo 'usage: GH_TOKEN=... gh-retry.sh resume-artifact repos/OWNER/REPO/actions/artifacts/ID/zip FILE' >&2
      exit 2
    fi
    ;;
  api | run | release) ;;
  *) exec gh "$@" ;;
esac

umask 077
scratch=$(mktemp -d)
command_pid=''
watchdog=''
# A repeated stop signal must not disturb the cleanup. Bash reports a TERM that
# is already pending when its trap becomes '' (ignore), so the trap stays a
# no-op command. Unlike an ignored signal, a caught one ends a wait early and
# ends the commands a cleanup starts: those steps repeat until they are done.
hold_stop_signals() {
  trap ':' TERM INT
  trap - EXIT
}
# A TERM that lands just before the watchdog's `wait` blocks is handled only once
# its timer ends. Ending the timer itself needs no trap. The watchdog records the
# timer before it looks for the stop file, so one of the two always sees the other.
stop_watchdog_timer() {
  local timer_pid=''
  : >"$scratch/stop-watchdog"
  { read -r timer_pid <"$scratch/watchdog-timer"; } 2>/dev/null || true
  [[ -z "$timer_pid" ]] || kill -KILL "$timer_pid" 2>/dev/null || true
}
stop_owned_jobs() {
  hold_stop_signals
  local owned_jobs pid status
  # A startup TERM can be lost while GNU Bash initializes subshell traps.
  if ((BASH_SUBSHELL > 0)); then
    : >"$scratch/stop-watchdog"
  else
    stop_watchdog_timer
  fi
  # Capture jobs before PID assignment too; cancellation can arrive after fork.
  until owned_jobs=$(jobs -p); do :; done
  for pid in $owned_jobs; do
    if ((BASH_SUBSHELL > 0)); then
      # The disposable timer can lose TERM before exec too; it owns no cleanup.
      kill -KILL "$pid" 2>/dev/null || true
    else
      kill "$pid" 2>/dev/null || true
    fi
  done
  for pid in $owned_jobs; do
    # A repeated signal ends the wait before the job does. 127 says the job is
    # already collected, so its id may belong to another process by now.
    status=0
    wait "$pid" 2>/dev/null || status=$?
    while ((status != 127)) && kill -0 "$pid" 2>/dev/null; do
      status=0
      wait "$pid" 2>/dev/null || status=$?
    done
  done
}
cleanup() {
  # Early watchdog termination can run the inherited EXIT trap on GNU Bash.
  # Only the owning shell may remove response files or terminate commands.
  ((BASH_SUBSHELL == 0)) || return 0
  hold_stop_signals
  stop_owned_jobs
  local status=143
  while ((status > 128)); do
    status=0
    # Only rm's own errors are shown, not bash's report of a stopped rm.
    { rm -rf "$scratch" 2>&3 || status=$?; } 3>&2 2>/dev/null
  done
}
report_status() {
  [[ -z "${GH_RETRY_STATUS_FILE:-}" ]] || printf '%s %s\n' "$1" "$2" >"$GH_RETRY_STATUS_FILE"
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

args=("$@")
retryable=false
transport_retryable=false
response_retryable=false
method=GET
explicit_method=''
endpoint=''
query=''
stdin_needed=false
paginated=false
exit_status=false
# Consume option values as values; filenames after -- are never flags.
for ((i = 1; i < ${#args[@]}; i += 1)); do
  arg="${args[i]}"
  case "$arg" in
    --)
      [[ -n "$endpoint" ]] || endpoint="${args[i + 1]:-}"
      break
      ;;
    --method | -X)
      i=$((i + 1))
      explicit_method="${args[i]:-}"
      ;;
    --method=*) explicit_method="${arg#*=}" ;;
    -X?*) explicit_method="${arg#-X}" ;;
    --input)
      method=POST
      i=$((i + 1))
      [[ "${args[i]:-}" != - ]] || stdin_needed=true
      ;;
    --input=*)
      method=POST
      [[ "$arg" != --input=- ]] || stdin_needed=true
      ;;
    --paginate) paginated=true ;;
    --exit-status) exit_status=true ;;
    --exit-status=*)
      case "${arg#*=}" in
        1 | t | T | TRUE | true | True) exit_status=true ;;
        0 | f | F | FALSE | false | False) exit_status=false ;;
        *) exit_status=false ;;
      esac
      ;;
    -f | -F | --field | --raw-field)
      flag="$arg"
      method=POST
      i=$((i + 1))
      value="${args[i]:-}"
      [[ "$value" != query=* ]] || query="${value#query=}"
      if [[ "$flag" == -F || "$flag" == --field ]] && [[ "$value" == *@- ]]; then stdin_needed=true; fi
      ;;
    --field=* | --raw-field=* | -f?* | -F?*)
      method=POST
      case "$arg" in
        --field=* | --raw-field=*) value="${arg#*=}" ;;
        *) value="${arg:2}" ;;
      esac
      [[ "$value" != query=* ]] || query="${value#query=}"
      if [[ "$arg" == --field=* || "$arg" == -F?* ]] && [[ "$value" == *@- ]]; then stdin_needed=true; fi
      ;;
    --jq | -q | --header | -H | --hostname | --cache | --template | -t | --preview | -p) i=$((i + 1)) ;;
    -*) ;;
    *) [[ -n "$endpoint" ]] || endpoint="$arg" ;;
  esac
done
[[ -z "$explicit_method" ]] || method="$explicit_method"
case "${args[0]}" in
  public-get | resume-artifact) retryable=true ;;
  api)
    if [[ "$method" == GET || "$method" == HEAD ]]; then
      retryable=true
      transport_retryable=true
      response_retryable=true
    elif [[ "$endpoint" == graphql && "$query" =~ ^[[:space:]]*(query[[:space:]\(\{]|\{) && ! "$query" =~ (^|[^[:alnum:]_])mutation([^[:alnum:]_]|$) ]]; then
      # GraphQL queries use POST transport, but do not mutate repository state.
      retryable=true
      response_retryable=true
    fi
    ;;
  run)
    if [[ "${args[1]:-}" == list || "${args[1]:-}" == view || "${args[1]:-}" == watch || "${args[1]:-}" == download ]]; then
      retryable=true
      transport_retryable=true
      [[ "$exit_status" == true ]] || response_retryable=true
    fi
    ;;
  release)
    case "${args[1]:-}" in
      view | download)
        retryable=true
        transport_retryable=true
        response_retryable=true
        ;;
      upload)
        # Replacing assets by name is the only admitted write. Partial uploads
        # are replaced; creation, dispatch, status rows and mutations run once.
        for arg in "${args[@]}"; do
          [[ "$arg" != -- ]] || break
          case "$arg" in
            --clobber | --clobber=true) retryable=true ;;
            --clobber=false) retryable=false ;;
          esac
        done
        ;;
    esac
    ;;
esac

# GH_RETRY_RELEASE_EXISTS=1 states that the release a view or an upload
# names was created earlier in this run, so "not found" is a
# lookup that has not caught up (gh resolves a draft through a fallback query
# that can fail on its own), not an answer. Only then does not-found recover,
# with longer bounded waits; every other caller keeps the 60-second policy.
max_attempts=4
budget=60
release_exists=false
if [[ "${GH_RETRY_RELEASE_EXISTS:-}" == 1 && "${args[0]}" == release ]]; then
  case "${args[1]:-}" in
    view | upload)
      release_exists=true
      max_attempts=5
      budget=150
      ;;
  esac
elif [[ "${args[0]}" == resume-artifact ]]; then
  # A slow transfer may drop late; the caller's own deadline ends it sooner.
  budget=600
fi

if [[ "$stdin_needed" == true ]]; then
  cat >"$scratch/input"
else
  # Do not consume a caller's loop input merely because it invoked gh.
  : >"$scratch/input"
fi

# Downloads are isolated per attempt. A partial archive extraction never
# changes the destination, and the next attempt starts with an empty directory.
destination=''
clobber=false
if [[ "${args[0]}" == run || "${args[0]}" == release ]] && [[ "${args[1]:-}" == download ]]; then
  destination=.
  has_directory=false
  for ((i = 2; i < ${#args[@]}; i += 1)); do
    case "${args[i]}" in
      --) break ;;
      # A named output file is written in place and would keep a failed
      # attempt's partial bytes; downloads go through --dir only.
      -O | -O* | --output | --output=*)
        echo "GitHub downloads through the retry helper use --dir; --output is not supported" >&2
        exit 2
        ;;
      -p | --pattern | -n | --name | -R | --repo) i=$((i + 1)) ;;
      -D | --dir)
        destination="${args[i + 1]}"
        args[i + 1]="$scratch/download"
        has_directory=true
        i=$((i + 1))
        ;;
      --dir=*)
        destination="${args[i]#*=}"
        args[i]="--dir=$scratch/download"
        has_directory=true
        ;;
      --clobber | --clobber=true) clobber=true ;;
      --clobber=false) clobber=false ;;
    esac
  done
  [[ "$has_directory" == true ]] || args=("${args[@]:0:2}" --dir "$scratch/download" "${args[@]:2}")
fi

started=$SECONDS
for ((attempt = 1; attempt <= max_attempts; attempt += 1)); do
  if [[ -n "$destination" ]]; then
    rm -rf "$scratch/download"
    mkdir "$scratch/download"
  fi
  # REST requests and recovery share a wall budget (60 seconds by default). High-level
  # first attempts keep their normal lifetime (watching/uploading artifacts).
  rm -f "$scratch/stop-watchdog" "$scratch/watchdog-timer"
  if [[ "${args[0]}" == public-get ]]; then
    # -q must be first: never load credentials or extra flags from .curlrc.
    curl -q --silent --proto '=https' --suppress-connect-headers --dump-header - \
      --output "$scratch/output" "https://api.github.com/$endpoint" \
      <"$scratch/input" >"$scratch/headers" 2>"$scratch/trace" &
  elif [[ "${args[0]}" == resume-artifact ]]; then
    # The API redirects each request to a new signed storage URL, which curl
    # asks without the token. The URL stays in the private headers file.
    printf 'Authorization: Bearer %s\n' "$GH_TOKEN" >"$scratch/authorization"
    curl -q --silent --fail --location --proto '=https' --connect-timeout 10 \
      --header "@$scratch/authorization" --continue-at - --dump-header "$scratch/headers" \
      --output "${args[2]}" "https://api.github.com/$endpoint" \
      <"$scratch/input" >"$scratch/output" 2>"$scratch/trace" &
  else
    GH_DEBUG=api gh "${args[@]}" <"$scratch/input" >"$scratch/output" 2>"$scratch/trace" &
  fi
  command_pid=$!
  watchdog=''
  if ((attempt > 1)) || [[ "${args[0]}" == api || "${args[0]}" == public-get ]]; then
    remaining=$((budget - SECONDS + started))
    ((remaining > 0)) || remaining=1
    (
      # Own the timer before forking, including the window before $! is saved.
      trap stop_owned_jobs EXIT
      trap 'stop_owned_jobs; exit 0' TERM INT
      sleep "$remaining" &
      timer=$!
      printf '%s\n' "$timer" >"$scratch/watchdog-timer"
      [[ ! -e "$scratch/stop-watchdog" ]] || exit 0
      wait "$timer" 2>/dev/null || true
      # The timer is collected: its number may soon name another process.
      : >"$scratch/watchdog-timer"
      [[ ! -e "$scratch/stop-watchdog" ]] || exit 0
      : >"$scratch/deadline"
      kill "$command_pid" 2>/dev/null || true
    ) </dev/null >/dev/null 2>&1 &
    watchdog=$!
  fi
  if wait "$command_pid"; then status=0; else status=$?; fi
  command_pid=''
  if [[ -n "$watchdog" ]]; then
    stop_watchdog_timer
    kill "$watchdog" 2>/dev/null || true
    wait "$watchdog" 2>/dev/null || true
    watchdog=''
  fi
  if [[ -e "$scratch/deadline" ]]; then
    echo "GitHub retry budget exhausted on attempt $attempt/$max_attempts" >&2
    report_status 0 -1
    exit 124
  fi
  if [[ "${args[0]}" == public-get ]] && ((status == 0)); then
    # Only complete responses can establish a 404. Feed response headers
    # through the same status and Retry-After handling as gh.
    if ! awk '/^HTTP\// { code=$2 } END { exit (code+0 != 200) }' "$scratch/headers"; then
      sed 's/^/< /' "$scratch/headers" >"$scratch/trace"
      status=22
    fi
  fi
  if [[ "${args[0]}" == resume-artifact ]] && ((status == 22)); then
    sed 's/^/< /' "$scratch/headers" >"$scratch/trace"
  fi
  if ((status == 0)); then
    if [[ -n "$destination" ]]; then
      if [[ "${args[0]}" == release && "$clobber" == false ]]; then
        while IFS= read -r file; do
          if [[ -e "$destination/${file#"$scratch/download/"}" ]]; then
            echo 'GitHub download destination already contains an asset; use --clobber to replace it' >&2
            exit 1
          fi
        done < <(find "$scratch/download" -type f)
      fi
      mkdir -p "$destination"
      cp -R "$scratch/download/." "$destination/"
    fi
    cat "$scratch/output"
    exit 0
  fi
  # A high-level command can finish another request after one failed.
  # Normalize each response before selecting recovery and its largest delay.
  http=0
  permanent=0
  transient_http=0
  successful_http=0
  retry_after=-1
  last_http=0
  last_after=-1
  while read -r response_http response_after; do
    if [[ "$response_after" =~ ^[0-9]+$ ]]; then
      # Strip decimal padding before Bash arithmetic; large waits exceed the budget.
      response_after="${response_after#"${response_after%%[!0]*}"}"
      if ((${#response_after} > 3)); then
        response_after=$budget
      else
        response_after=$((10#${response_after:-0}))
        ((response_after <= budget)) || response_after=$budget
      fi
    fi
    if [[ "$response_after" != -1 && ! "$response_after" =~ ^[0-9]+$ ]]; then
      # Retry-After accepts seconds or an HTTP date. GNU and BSD date differ.
      if epoch=$(LC_ALL=C date -u -d "$response_after" +%s 2>/dev/null) ||
        epoch=$(LC_ALL=C date -j -u -f '%a, %d %b %Y %H:%M:%S GMT' "$response_after" +%s 2>/dev/null); then
        response_after=$((epoch - $(date +%s)))
        ((response_after >= 0)) || response_after=0
      else
        response_after=-1
      fi
    fi
    http=$response_http
    last_http=$response_http
    last_after=$response_after
    if ((http >= 500 && http <= 599 || http == 429 || http == 403 && response_after >= 0)); then
      transient_http=$http
      ((response_after <= retry_after)) || retry_after=$response_after
    elif ((http >= 400 && http <= 499)); then
      if ((permanent == 0 || permanent == 404)); then
        permanent=$http
      fi
    elif ((http >= 200 && http <= 299)); then
      successful_http=$http
    fi
  done < <(awk '
    BEGIN { after=-1 }
    /^\* Request to / { if (status) print status, after; status=0; after=-1 }
    /^< HTTP\/[0-9.]+ [0-9]+/ { if (status) print status, after; status=$3; after=-1 }
    tolower($0) ~ /^< retry-after:/ { after=$0; sub(/^<[^:]*: */, "", after); sub(/\r$/, "", after) }
    /^gh:.*\(HTTP [0-9][0-9][0-9]\)/ {
      native=$0; sub(/^.*\(HTTP /, "", native); sub(/\).*$/, "", native)
      if (native+0 != status) { if (status) print status, after; status=native+0; after=-1 }
    }
    END { print status+0, after }
  ' "$scratch/trace")
  if [[ "$paginated" == true && "$method" == GET ]]; then
    # Only the last response belongs to the page whose processing failed.
    # An absent status means gh failed between requesting and parsing that page.
    http=$last_http
    retry_after=$last_after
    permanent=0
    transient_http=0
  elif ((permanent > 0)); then
    http=$permanent
  elif ((transient_http > 0)); then
    http=$transient_http
  elif ((successful_http > 0)); then
    http=$successful_http
  fi
  failure="HTTP $http"
  transient=false
  forward_output=false
  if ((permanent == 0 && (http >= 500 && http <= 599 || http == 429 || http == 403 && retry_after >= 0))); then
    transient=true
  elif ((http >= 200 && http <= 299)); then
    if [[ "$response_retryable" == true ]]; then
      # Classify the response that made gh fail, not stdout from earlier pages.
      # Typed GraphQL errors are definitive refusals and reach the caller;
      # decoding failures and other incomplete diagnostics remain retryable.
      if awk '
        { body = body $0 "\n" }
        END {
          if (body ~ /"errors"[[:space:]]*:/ &&
              (body ~ /"type"[[:space:]]*:/ ||
               body ~ /"extensions"[[:space:]]*:[[:space:]]*\{[^}]*"code"[[:space:]]*:/)) exit 1
          compact = body
          gsub(/[[:space:]]/, "", compact)
          if (compact == "" || compact !~ /^(\{.*\}|\[.*\])$/) exit 0
          lower = tolower(body)
          transient = lower ~ /(internal server error|service unavailable|bad gateway|gateway timeout|timed out|timeout|couldn.t respond to your request in time|something went wrong while executing your query)/
          exit !transient
        }
      ' "$scratch/trace"; then
        # gh can fail while decoding a successful response, including a later
        # page of a paginated read. Repeating a read cannot duplicate a write.
        transient=true
      else
        forward_output=true
      fi
    else
      failure="HTTP $http (operation is not safe to retry)"
    fi
  elif [[ "${args[0]}" == resume-artifact ]] && ((status == 33)); then
    # The server ignored the range, so the archive starts again.
    : >"${args[2]}"
    failure="range not served"
    transient=true
  elif [[ "${args[0]}" == public-get || "${args[0]}" == resume-artifact ]] &&
    [[ "$status" =~ ^(5|6|7|18|28|52|55|56)$ ]]; then
    failure="transport error"
    transient=true
  elif ((http == 0)) && [[ "$transport_retryable" == true ]] && awk '
    # Match Go transport errors logged by gh, not headers, payloads or decoder
    # failures mentioning EOF. Unknown non-HTTP failures stay single-shot.
    {
      line=tolower($0); sub(/^\* /, "", line)
      network = line ~ /^((get|head|post|patch|put|delete) +"https?:\/\/[^"]+": |(read|write|dial|lookup) +|net\/http: |(unexpected )?eof[[:space:]]*$)/
      if (network && line ~ /(^|: )(connection reset( by peer)?|i\/o timeout|tls handshake timeout|no such host|(unexpected )?eof|connection refused)[[:space:]]*$/) found=1
    }
    END { exit !found }
  ' "$scratch/trace"; then
    # POST queries and clobber uploads retain their HTTP-status policy, but
    # a missing response can hide a completed write; never replay it.
    failure="transport error"
    transient=true
  fi
  if [[ "$release_exists" == true && "$transient" != true ]] &&
    ((permanent == 0 || permanent == 404)) &&
    { ((http == 404)) || grep -qx 'release not found' "$scratch/trace"; }; then
    failure="release not found yet"
    transient=true
  fi
  echo "GitHub command failed: $failure, attempt $attempt/$max_attempts (exit $status)" >&2
  if [[ "$retryable" != true || "$transient" != true ]] || ((attempt == max_attempts)); then
    # Traces are never forwarded: URLs, request bodies and even native error
    # messages can contain credentials. Exit codes and status remain observable.
    [[ "$forward_output" != true ]] || cat "$scratch/output"
    report_status "$http" "$retry_after"
    exit "$status"
  fi
  delay=$((2 ** (attempt - 1) + RANDOM % 3))
  [[ "$release_exists" != true ]] || delay=$((10 * attempt))
  ((retry_after <= delay)) || delay=$retry_after
  if ((SECONDS - started + delay >= budget)); then
    echo 'GitHub retry budget exhausted' >&2
    report_status "$http" "$retry_after"
    exit "$status"
  fi
  echo "Retrying GitHub $failure after attempt $attempt/$max_attempts in ${delay}s" >&2
  sleep "$delay"
done
