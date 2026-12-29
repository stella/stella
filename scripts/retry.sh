#!/usr/bin/env bash
set -euo pipefail

# Runs a command until it succeeds or the attempt budget is exhausted.
# Every wrapped command must be idempotent, because a retry repeats work a
# failed attempt may already have done. GitHub API commands use gh-retry.sh
# to classify HTTP failures before repeating an operation.
#
# Keep this bash 3.2 compatible (no mapfile, no associative arrays): macOS and
# Windows runners invoke it.

attempts="${RETRY_ATTEMPTS:-3}"
delays_seconds="${RETRY_DELAYS_SECONDS:-15 45}"
# A caller that tolerates the failure (continue-on-error) sets `warning`.
failure_level="${RETRY_FAILURE_LEVEL:-error}"
# Exit codes that are an answer, not a failure (`git ls-remote --exit-code`
# exits 2 for an absent ref): returned at once, without a retry.
passthrough_codes="${RETRY_PASSTHROUGH_EXIT_CODES:-}"
# When set, only these exit codes repeat (a runtime crash, such as 134 for
# SIGABRT); any other failure is the command's answer and returns at once.
only_codes="${RETRY_ONLY_EXIT_CODES:-}"
# When set, an attempt still running after this many seconds is stopped with
# every process it started and counts as a failure to retry, whatever the exit
# code lists say. Git has no connect deadline of its own: http.lowSpeedTime
# does not cover a stalled TLS handshake, and curl waits five minutes for one.
attempt_timeout="${RETRY_ATTEMPT_TIMEOUT_SECONDS:-}"
# How long a stopped attempt may take to clean up (git removes its lock files)
# before it is killed. The retry envelope test reads the first.
STOP_GRACE_SECONDS=5
# The same on a signal to this script. A bounded command in a nested retry.sh
# has a process group this one cannot see, so each level waits less than the one
# around it and has stopped its own command before it is killed itself. The
# innermost level kills at once, so a deeper one could not stop its command.
nesting="${RETRY_NESTING:-0}"
signal_graces=(4 1 -1)
TIMED_OUT_STATUS=124

if [[ $# -eq 0 ]]; then
  echo "usage: retry.sh <command> [args...]" >&2
  exit 2
fi

if [[ "$failure_level" != error && "$failure_level" != warning ]]; then
  echo "RETRY_FAILURE_LEVEL must be error or warning" >&2
  exit 2
fi

# Workflow command data escaping, so the command text cannot end the
# annotation or start another workflow command.
command_text="$*"
command_text="${command_text//%/%25}"
command_text="${command_text//$'\r'/%0D}"
command_text="${command_text//$'\n'/%0A}"

if [[ ! "$attempts" =~ ^[1-9][0-9]*$ ]]; then
  echo "RETRY_ATTEMPTS must be a positive integer" >&2
  exit 2
fi

delays=()
read -ra delays <<<"$delays_seconds"

if ((${#delays[@]} == 0)); then
  echo "RETRY_DELAYS_SECONDS must be a space-separated list of non-negative integers" >&2
  exit 2
fi

if [[ -n "$attempt_timeout" && ! "$attempt_timeout" =~ ^[1-9][0-9]*$ ]]; then
  echo "RETRY_ATTEMPT_TIMEOUT_SECONDS must be a positive integer" >&2
  exit 2
fi

if [[ -n "$attempt_timeout" && ! "$nesting" =~ ^[0-2]$ ]]; then
  echo "retry.sh: attempt deadlines nest at most ${#signal_graces[@]} deep; remove an outer retry.sh or its RETRY_ATTEMPT_TIMEOUT_SECONDS" >&2
  exit 2
fi

passthrough=()
read -ra passthrough <<<"$passthrough_codes"
for code in ${passthrough[@]+"${passthrough[@]}"}; do
  if [[ ! "$code" =~ ^[1-9][0-9]*$ ]]; then
    echo "RETRY_PASSTHROUGH_EXIT_CODES must be a space-separated list of positive integers" >&2
    exit 2
  fi
done

only=()
read -ra only <<<"$only_codes"
for code in ${only[@]+"${only[@]}"}; do
  if [[ ! "$code" =~ ^[1-9][0-9]*$ ]]; then
    echo "RETRY_ONLY_EXIT_CODES must be a space-separated list of positive integers" >&2
    exit 2
  fi
done

if ((${#passthrough[@]} > 0 && ${#only[@]} > 0)); then
  echo "set RETRY_PASSTHROUGH_EXIT_CODES or RETRY_ONLY_EXIT_CODES, not both" >&2
  exit 2
fi

for delay in "${delays[@]}"; do
  if [[ ! "$delay" =~ ^[0-9]+$ ]]; then
    echo "RETRY_DELAYS_SECONDS must be a space-separated list of non-negative integers" >&2
    exit 2
  fi
done

# Stops a process group: first politely, then for good.
stop_group() {
  local group="$1" grace="$2" started="$SECONDS"
  kill -TERM -- "-$group" 2>/dev/null || true
  while kill -0 -- "-$group" 2>/dev/null && ((SECONDS - started <= grace)); do
    # A signal to this script's group can end the pause early.
    { sleep 0.1; } 2>/dev/null || true
  done
  if kill -0 -- "-$group" 2>/dev/null; then
    kill -KILL -- "-$group" 2>/dev/null || true
  fi
}

# Asks this shell's job table, not the process table: an exited command is
# reaped at once, and another process can take its ID.
attempt_is_running() {
  [[ -n "$(
    jobs -pr
    jobs -ps
  )" ]]
}

# A bounded attempt has its own process group, so a signal sent to this shell
# alone does not reach it.
attempt_group=""
forward_signal() {
  local group groups
  # Not '': bash reports a signal already pending when its trap becomes that.
  trap ':' TERM INT HUP
  # A signal can arrive after the fork and before the assignment, and a
  # repeated one can end the substitution.
  groups=$attempt_group
  if [[ -z "$groups" ]]; then
    until groups=$(jobs -p); do :; done
  fi
  for group in $groups; do
    stop_group "$group" "${signal_graces[nesting]}"
  done
  exit "$1"
}

timed_out=false
run_attempt() {
  timed_out=false
  if [[ -z "$attempt_timeout" ]]; then
    "$@"
    return
  fi

  local started="$SECONDS" status=0
  attempt_group=""
  trap 'forward_signal 129' HUP
  trap 'forward_signal 130' INT
  trap 'forward_signal 143' TERM
  # Job control gives the command a process group of its own, which holds
  # what it starts (git runs git-remote-https), without coreutils timeout.
  set -m
  RETRY_NESTING=$((nesting + 1)) "$@" &
  attempt_group=$!
  set +m
  while attempt_is_running; do
    if ((SECONDS - started > attempt_timeout)); then
      timed_out=true
      stop_group "$attempt_group" "$STOP_GRACE_SECONDS"
      break
    fi
    sleep 0.2
  done
  wait "$attempt_group" 2>/dev/null || status=$?
  attempt_group=""
  # Between attempts a signal ends this shell at once, as without a deadline.
  trap - TERM INT HUP
  if [[ "$timed_out" == true ]]; then
    return "$TIMED_OUT_STATUS"
  fi
  return "$status"
}

# Each retry prints one plain line; the outcome is reported once, as a single
# annotation, so a log never carries one banner per attempt. All of it goes to
# stderr: callers capture the command's stdout, which carries only its own.
for ((attempt = 1; attempt <= attempts; attempt += 1)); do
  if run_attempt "$@"; then
    if ((attempt > 1)); then
      echo "::warning::$command_text succeeded on attempt $attempt/$attempts" >&2
    fi
    exit 0
  else
    status=$?
  fi
  outcome="exit $status"
  answer_codes=(${passthrough[@]+"${passthrough[@]}"})
  retry_codes=(${only[@]+"${only[@]}"})
  if [[ "$timed_out" == true ]]; then
    outcome="timed out after ${attempt_timeout}s"
    answer_codes=()
    retry_codes=()
  fi

  for code in ${answer_codes[@]+"${answer_codes[@]}"}; do
    if ((status == code)); then
      exit "$status"
    fi
  done

  if ((${#retry_codes[@]} > 0)); then
    retryable=false
    for code in "${retry_codes[@]}"; do
      if ((status == code)); then
        retryable=true
      fi
    done
    if [[ "$retryable" == false ]]; then
      exit "$status"
    fi
  fi

  if ((attempt == attempts)); then
    if ((attempts > 1)); then
      echo "::$failure_level::$command_text failed after $attempts attempts ($outcome)" >&2
    fi
    exit "$status"
  fi

  # The last delay repeats once the list is shorter than the attempt budget.
  index=$((attempt < ${#delays[@]} ? attempt : ${#delays[@]}))
  delay="${delays[index - 1]}"

  echo "retry.sh: attempt $attempt/$attempts failed ($outcome); retrying in ${delay}s: $command_text" >&2
  sleep "$delay"
done
