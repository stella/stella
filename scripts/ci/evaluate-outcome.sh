#!/usr/bin/env bash
# The verdict of the required ci-result check. ci.yml runs this file from the
# checkout of the workflow revision, never from the tree under test, and passes
# every input as an environment value or a file in RUNNER_TEMP.
set -eo pipefail

# The run's own record of which jobs it required. Every job this
# step waits on except ci-plan is either required, with its
# conclusion, or not required. `required_jobs` is the set each
# verdict branch below evaluates; it stays empty when the step
# decides before any branch requires a job. The record is written on
# every exit, so its verdict is this step's exit status.
RECORDED_NEEDS=""
required_jobs='[]'
reused_from_run_id=""
# Set by each exit that passes without evaluating any job.
pass_through_reason=""
record_required_jobs() {
  local status=$1 depth=${SUITE_DEPTH:-} record
  if [[ "${PR_DEPTH_ONLY:-false}" == true ]]; then
    depth=pr-depth
  elif [[ "${HEAVY_ONLY:-false}" == true ]]; then
    depth=heavy
  elif [[ "${QUEUE_DEPTH:-full}" == thin ]]; then
    depth=thin
  fi
  record=$(jq -ce --argjson required "$required_jobs" --arg status "$status" \
    --arg event "${EVENT:-}" --arg head "${HEAD_SHA:-}" --arg base "${BASE_SHA:-}" \
    --arg run "${GITHUB_RUN_ID:-}" --arg attempt "${GITHUB_RUN_ATTEMPT:-}" \
    --arg depth "$depth" --arg profile "${COVERAGE_PROFILE:-}" --arg reused "$reused_from_run_id" \
    --arg pass_through "$pass_through_reason" '
    def nonempty: if . == "" then null else . end;
    def count: if test("^[1-9][0-9]*$") then tonumber else null end;
    . as $needs
    # The verdict also evaluates every job that failed, timed out or
    # was cancelled (a verified supersession may accept a cancelled
    # one), whichever branch decided it and whatever it decided.
    | ($required + [to_entries[] | select(.key != "ci-plan")
        | select(.value.result == "failure" or .value.result == "timed_out" or .value.result == "cancelled")
        | .key] | unique) as $counted
    | {version: 1, event: $event,
      head_sha: ($head | nonempty), base_sha: ($base | nonempty),
      run_id: ($run | count), run_attempt: ($attempt | count),
      depth: ($depth | nonempty), coverage_profile: ($profile | nonempty),
      reused_from_run_id: ($reused | count),
      basis: (if $pass_through == "" then "evaluated" else "pass_through" end),
      pass_through_reason: ($pass_through | nonempty),
      required: [$counted[] | {job: ., conclusion: ($needs[.].result // "missing")}],
      not_required: ([keys[] | select(. != "ci-plan")] - $counted),
      verdict: (if $status == "0" then "success" else "failure" end)}' <<< "$RECORDED_NEEDS") || return 1
  echo "required_summary=$record" >> "${GITHUB_OUTPUT:-}"
}
# Install this before reading inputs so an evaluator failure still
# has a record.
trap 'status=$?; record_required_jobs "$status" || echo "::error::The required-jobs record could not be written."' EXIT
# Every job in `needs`, so a job added there is evaluated without a
# hand-kept list; the planner tests require every job to be in
# `needs`. The previous step wrote job results and plan outputs.
NEEDS=$(cat "$RUNNER_TEMP/ci-result-needs.json")
RECORDED_NEEDS="$NEEDS"
PLAN_FILE="$RUNNER_TEMP/ci-result-plan.json"
PLAN=$(cat "$PLAN_FILE")
# The required-jobs record a CI run uploaded, checked against its id.
code_run_record() {
  local run=$1 dir
  dir=$(mktemp -d)
  bash "$GH_RETRY_SCRIPT" run download "$run" -R "$REPO" -n ci-required-summary -D "$dir" > /dev/null || return 1
  jq -ce --argjson run "$run" 'select(.version == 1 and .run_id == $run)' "$dir/ci-required-summary.json"
}
# What a code run's record proves about this head: only an evaluated
# success of every required job is evidence. A pass-through run
# (superseded, enqueued, draft) evaluated nothing; a reuse points at
# the run that did.
record_evidence() {
  jq -r --arg head "$HEAD_SHA" '
    if .head_sha != $head then "invalid head \(.head_sha)"
    elif .basis == "evaluated" then
      (if .verdict == "success" and (.required | length) > 0 and all(.required[]; .conclusion == "success")
        then "evaluated-success" else "evaluated-failure" end)
    elif .basis == "pass_through" and .verdict == "success"
      and (.pass_through_reason == "reused" or .pass_through_reason == "metadata" or .pass_through_reason == "enqueued")
      and (.reused_from_run_id | type) == "number"
      then "reused \(.reused_from_run_id)"
    elif .basis == "pass_through" then "pass-through \(.pass_through_reason // "unknown")"
    else "invalid basis" end'
}
# Only runs older than this one: a newer metadata run of the head waits
# on this run's concurrency group, and a newer code run reports its
# own ci-result, so waiting on either would only wait out the deadline.
mirror_metadata_code_run() {
  local poll_seconds=30 max_wait_seconds=2700 waited=0 runs candidates candidate run_status jobs plan_name result status attempt record evidence evidence_run running passed_through=""
  while true; do
    runs=$(bash "$GH_RETRY_SCRIPT" api --paginate --slurp "repos/$REPO/actions/workflows/ci.yml/runs?event=pull_request&head_sha=$HEAD_SHA&per_page=100") || {
      echo "::error::Metadata mirror could not list CI code runs."
      return 1
    }
    # GitHub links no pull request to a run from a fork, so a fork run
    # counts when it ran this head from the pull request's own branch.
    candidates=$(jq -cr --argjson current "$GITHUB_RUN_ID" --argjson pr "$PR_NUMBER" --arg head "$HEAD_SHA" \
      --arg head_repo "${HEAD_REPO_ID:-}" --arg head_ref "${HEAD_REF:-}" '
      [.[].workflow_runs[]
        | select(.id < $current and .head_sha == $head)
        | select(any(.pull_requests[]?; .number == $pr)
            or ((.pull_requests // [] | length) == 0 and $head_repo != "" and $head_ref != ""
              and (.head_repository.id | tostring) == $head_repo and .head_branch == $head_ref))]
      | sort_by(.run_number, .id) | reverse | .[]
      | select(.status | type == "string")
      | "\(.id) \(.status)"
      ' <<< "$runs") || {
      echo "::error::Metadata mirror received invalid CI run data."
      return 1
    }
    running=false
    while read -r candidate run_status; do
      [[ -n "$candidate" ]] || continue
      jobs=$(bash "$GH_RETRY_SCRIPT" api --paginate --slurp "repos/$REPO/actions/runs/$candidate/jobs?per_page=100") || {
        echo "::error::Metadata mirror could not inspect code run $candidate."
        return 1
      }
      plan_name=$(jq -er '[.[].jobs[] | select(.name == "ci-plan" or .name == "ci-metadata-plan") | .name] | first // ""' <<< "$jobs") || return 1
      # Historical metadata runs used a distinct result name; new
      # runs carry the classification on their ci-plan job.
      if [[ "$plan_name" == ci-metadata-plan ]] || jq -e 'any(.[].jobs[]; .name == "ci-metadata-result")' <<< "$jobs" >/dev/null; then
        continue
      fi
      # GitHub lists a job only once it is queued: a queued run has
      # no ci-plan yet and a running one no ci-result yet. Either may
      # be the code run, so the mirror waits for it to report.
      if [[ "$plan_name" != ci-plan ]]; then
        if [[ "$run_status" != completed ]]; then
          running=true
          break
        fi
        continue
      fi
      result=$(jq -cr '[.[].jobs[] | select(.name == "ci-result")] | sort_by(.id) | last' <<< "$jobs") || return 1
      if [[ "$result" == null ]]; then
        if [[ "$run_status" != completed ]]; then
          running=true
          break
        fi
        echo "::error::Code run $candidate completed without a ci-result job."
        return 1
      fi
      status=$(jq -er '.status | select(type == "string")' <<< "$result") || return 1
      if [[ "$status" != completed ]]; then
        running=true
        break
      fi
      # The record decides, never the ci-result conclusion: a run
      # that passed through succeeds without evaluating its jobs.
      attempt=$(jq -er '.run_attempt | select(type == "number")' <<< "$result") || return 1
      evidence_run="$candidate"
      for _ in 1 2 3; do
        # A run a reuse names is held to the same bar: its latest
        # attempt completed and wrote the record.
        if [[ "$evidence_run" != "$candidate" ]]; then
          jobs=$(bash "$GH_RETRY_SCRIPT" api --paginate --slurp "repos/$REPO/actions/runs/$evidence_run/jobs?per_page=100") || return 1
          result=$(jq -cr '[.[].jobs[] | select(.name == "ci-result")] | sort_by(.id) | last' <<< "$jobs") || return 1
          if [[ "$result" == null ]] || ! jq -e '.status == "completed"' <<< "$result" > /dev/null; then
            echo "::error::Metadata mirror: run $evidence_run, which run $candidate reused, has no completed ci-result. Re-run CI run $candidate to evaluate head $HEAD_SHA."
            return 1
          fi
          attempt=$(jq -er '.run_attempt | select(type == "number")' <<< "$result") || return 1
        fi
        record=$(code_run_record "$evidence_run") || {
          echo "::error::Metadata mirror: run $evidence_run has no readable required-jobs record. Re-run CI run $candidate to evaluate head $HEAD_SHA."
          return 1
        }
        if ! jq -e --argjson attempt "$attempt" '.run_attempt == $attempt' <<< "$record" > /dev/null; then
          echo "::error::Metadata mirror: the record of run $evidence_run is not from its latest attempt ($attempt). Re-run CI run $candidate to evaluate head $HEAD_SHA."
          return 1
        fi
        evidence=$(record_evidence <<< "$record") || return 1
        [[ "$evidence" == reused\ * ]] || break
        evidence_run="${evidence#reused }"
      done
      case "$evidence" in
        evaluated-success)
          echo "Metadata mirror: run $evidence_run evaluated every required job of head $HEAD_SHA successfully."
          pass_through_reason=metadata
          reused_from_run_id="$evidence_run"
          return 0
          ;;
        pass-through\ *)
          # An older code run of this head may still have evaluated it.
          echo "Metadata mirror: code run $candidate evaluated nothing (${evidence#pass-through }); checking older code runs."
          passed_through="${passed_through:-$candidate}"
          continue
          ;;
        *)
          echo "::error::Metadata mirror: run $evidence_run is no evidence for head $HEAD_SHA (${evidence:-unreadable})."
          return 1
          ;;
      esac
    done <<< "$candidates"
    if [[ "$running" == false ]]; then
      if [[ -n "$passed_through" ]]; then
        echo "::error::Metadata mirror: no code run evaluated head $HEAD_SHA. Re-run CI run $passed_through to evaluate it."
        return 1
      fi
      # ci-plan runs a head's suites itself when it has no earlier
      # code run, so a mirror starts only after one was created.
      echo "::error::Metadata mirror: no code run exists for pull request $PR_NUMBER at head $HEAD_SHA."
      return 1
    fi
    if ((waited >= max_wait_seconds)); then
      echo "::error::Metadata mirror: timed out after 45 min waiting for a code run of head $HEAD_SHA to report. Re-run that code run, or push."
      return 1
    fi
    sleep "$poll_seconds"
    waited=$((waited + poll_seconds))
  done
}
if [[ "$EVENT" == pull_request && "$METADATA_ONLY" == true ]]; then
  mirror_metadata_code_run
  exit $?
fi
# Queue-only suites a proven merge group may skip; the rest stay required.
heavy_skippable='[]'
if [[ "$EVENT" == merge_group && "${HEAVY_PROOF:-}" == false ]]; then
  heavy_skippable=$(jq -cn --argjson heavy "$HEAVY_PROOF_JOBS" --argjson keep "$MERGE_GROUP_HEAVY_KEEP" '$heavy - $keep') || exit 1
  echo "Queue-only suites proven by armed pull request run ${ARMED_PROOF_SOURCE_RUN_ID:-unknown}; this group skips them." >> "$GITHUB_STEP_SUMMARY"
fi
if [[ "$QUEUE_DEPTH" == thin ]]; then
  THIN_JOBS=$(jq -cn --argjson thin "$THIN_JOBS" --argjson required "$QUEUE_REQUIRED_JOBS" '$thin + $required | unique') || exit 1
fi
if [[ "$COVERAGE_PROFILE" == pilot-fast-v1 ]]; then
  FAST_REQUIRED="$PILOT_FAST_JOBS"
fi
# Select the current carrier after profile overrides: manual fast
# runs require the standalone job too. The inactive alias contributes
# neither a result nor reusable completion evidence.
if [[ "$EVENT" == pull_request ]]; then
  quick_checks_job=pr-heavy-gate
  NEEDS=$(jq -ce 'del(."ci-quick-checks")' <<< "$NEEDS") || exit 1
else
  quick_checks_job=ci-quick-checks
  NEEDS=$(jq -ce 'del(."pr-heavy-gate")' <<< "$NEEDS") || exit 1
fi
FAST_REQUIRED=$(jq -cn --argjson required "$FAST_REQUIRED" --arg active "$quick_checks_job" '$required - ["ci-quick-checks", "pr-heavy-gate"] + [$active] | unique') || exit 1
# The Postgres opt-in runs the service suites on the pull request once
# armed, with the other queue-only suites; an unarmed push skips them.
if [[ "$EVENT" == pull_request && "${HEAVY_PROOF:-}" == true ]] && jq -e '.postgres_pr_required == "true"' <<< "$PLAN" >/dev/null; then
  FAST_REQUIRED=$(jq -cn --argjson required "$FAST_REQUIRED" '$required + ["service-suites", "postgres-service-suites"] | unique') || exit 1
fi
# ci-plan proved this head only merges the base into one whose run
# passed with the same patch id, so the heavy suites skip by design.
if [[ "$EVENT" == pull_request && "${PR_HEAVY_SUITES:-}" == reused ]]; then
  if [[ ! "${PR_HEAVY_SOURCE_RUN_ID:-}" =~ ^[1-9][0-9]*$ || ! "${PR_HEAVY_SOURCE_SHA:-}" =~ ^[0-9a-f]{40}$ ]] ||
    ! jq -e 'type == "array" and length > 0 and all(.[]; type == "string")' <<< "$PR_HEAVY_JOBS" > /dev/null; then
    echo "::error::Invalid heavy-suite reuse evidence."
    exit 1
  fi
  FAST_REQUIRED=$(jq -cn --argjson required "$FAST_REQUIRED" --argjson heavy "$PR_HEAVY_JOBS" '$required - $heavy') || exit 1
  heavy_reason="Heavy suites skipped: this head only merges the base into $PR_HEAVY_SOURCE_SHA, whose run $PR_HEAVY_SOURCE_RUN_ID passed with the same patch id; the merge queue re-certifies the combination."
  echo "$heavy_reason"
  printf '%s\n' "$heavy_reason" >> "$GITHUB_STEP_SUMMARY"
fi
if [[ "$QUEUE_VALIDATION" == true && "$EVENT" == pull_request && "$PR_ACTION" == enqueued ]] &&
  jq -e 'all(.[]; .result == "success" or .result == "skipped")' <<< "$NEEDS" >/dev/null; then
  # Keep a direct reference to the evaluated record: repeated queue
  # entries must not bury the head's proof behind pass-through runs.
  mirror_metadata_code_run || exit $?
  echo "Queued tree validation belongs to merge_group; head evidence comes from run $reused_from_run_id."
  pass_through_reason=enqueued
  exit 0
fi
# Read failure and timeout evidence before any early aggregation exit.
cancelled_jobs=""
cancelled_by=""
superseded_in_group=false
# The concurrency group a newer code run of this pull request or
# branch waits on; metadata runs wait on their own group.
case "$EVENT" in
  pull_request) code_group="${GITHUB_WORKFLOW:-}-pr-${PR_NUMBER:-}" ;;
  workflow_dispatch) code_group="${GITHUB_WORKFLOW:-}-ci-dispatch-${GITHUB_REF:-}" ;;
  *) code_group="" ;;
esac
runner_lost_jobs='[]'
if jq -e 'any(.[]; .result == "cancelled" or .result == "failure" or .result == "timed_out")' <<< "$NEEDS" > /dev/null; then
  cancelled_jobs=$(bash "$GH_RETRY_SCRIPT" api --paginate --slurp "repos/$REPO/actions/runs/$GITHUB_RUN_ID/attempts/$GITHUB_RUN_ATTEMPT/jobs?per_page=100") || {
    echo "::error::Cancelled CI job failed-step lookup was unavailable."
    exit 1
  }
  runner_lost_jobs=$(jq -c '[.[].jobs[]
    | select(.conclusion == "failure"
        and (any((.steps // [])[]; .conclusion == "failure") | not)
        and all((.steps // [])[]; (.status // "completed") == "completed")
        and (((.steps // []) | length) == 0 or any((.steps // [])[]; .conclusion == "cancelled")))
    | .name] | unique' <<< "$cancelled_jobs") || exit 1
  # Job deadlines can appear as cancelled or failure in needs.
  # Inspect runner annotations before a generic cancellation masks them.
  while IFS=$'\t' read -r job_name conclusion url; do
    if [[ "$conclusion" == timed_out ]]; then
      echo "::error::CI job timed out: $job_name"
      exit 1
    fi
    [[ "$url" != missing ]] || continue
    [[ "$url" == "https://api.github.com/repos/$REPO/check-runs/"* ]] || exit 1
    annotations=$(bash "$GH_RETRY_SCRIPT" api --paginate --slurp "$url/annotations?per_page=100") || {
      echo "::error::CI job timeout lookup was unavailable: $job_name"
      exit 1
    }
    timed_out=$(jq -r 'flatten | any(.[]; (.message // "") | (contains("has exceeded the maximum execution time") or test("^The action .* has timed out after [0-9]+ minutes[.]$")))' <<< "$annotations") || {
      echo "::error::CI job timeout annotations were invalid: $job_name"
      exit 1
    }
    if [[ "$timed_out" == true ]]; then
      echo "::error::CI job timed out: $job_name"
      exit 1
    fi
    # A cancel through the API or the UI (a capacity yield, a
    # person) names its actor; cancel-in-progress names the group.
    cancel_actor=$(jq -r 'flatten | [.[] | (.message // "") | (capture("^The run was canceled (forcefully )?by @(?<actor>[^ ]+)[.]$") | .actor)] | first // ""' <<< "$annotations") || {
      echo "::error::CI job cancel annotations were invalid: $job_name"
      exit 1
    }
    if [[ -n "$cancel_actor" ]]; then
      cancelled_by="@$cancel_actor ($job_name)"
    fi
    if [[ -n "$code_group" ]] && jq -e --arg group "$code_group" 'flatten | any(.[]; (.message // "") == "Canceling since a higher priority waiting request for \($group) exists")' <<< "$annotations" > /dev/null; then
      superseded_in_group=true
    fi
  done < <(jq -r '
    .[].jobs[] | select(.conclusion == "cancelled" or .conclusion == "failure" or .conclusion == "timed_out")
    | [.name, .conclusion, (.check_run_url // "missing")] | @tsv
    ' <<< "$cancelled_jobs")
  # A failed job hands its run's cancellation off and keeps its
  # failure conclusion (its cancel step succeeded), or a separate
  # -cancel job ends the merge group after it; a job the run's
  # cancellation reached first ends cancelled. Each names the
  # failed step that ended the run.
  failed_steps=$(jq -r --arg event "$EVENT" '
    ($event == "merge_group"
      and any(.[].jobs[]; (.name | endswith("-cancel")) and .conclusion != "skipped")) as $cancelled_after_job
    | .[].jobs[]
    | select(.conclusion == "cancelled"
        or (.conclusion == "failure"
          and ($cancelled_after_job
            or any((.steps // [])[]; .name == "Cancel merge group after failure in this job" and .conclusion == "success"))))
    | . as $job
    | (.steps // [])[] | select(.conclusion == "failure")
    | "\($job.name) / \(.number): \(.name) (\($job.html_url))"
    | gsub("%"; "%25") | gsub("\r"; "%0D") | gsub("\n"; "%0A")
    ' <<< "$cancelled_jobs")
  if [[ -n "$failed_steps" ]]; then
    failure_summary="Merge group failed: ${failed_steps//$'\n'/; }. Other jobs were cancelled to free runners."
    echo "$failure_summary"
    printf '%s\n' "$failure_summary" >> "$GITHUB_STEP_SUMMARY"
    while IFS= read -r failed_step; do
      echo "::error::CI job failed: $failed_step"
    done <<< "$failed_steps"
    exit 1
  fi
fi
report_required_runner_losses() {
  local names
  names=$(jq -r --argjson required "$required_jobs" --argjson lost "$runner_lost_jobs" '
    . as $needs | $required[] | . as $job
    | select(($lost | index($job)) and $needs[$job].result == "failure")
    ' <<< "$NEEDS") || return 1
  [[ -n "$names" ]] || return 0
  while IFS= read -r job_name; do
    echo "::error::$job_name: the runner was lost before any step failed. A first-attempt pull request run whose only failure is a lost runner re-runs its failed jobs once automatically; otherwise re-run the failed jobs."
  done <<< "$names"
}
if [[ "${HEAVY_ONLY:-false}" == true ]]; then
  # No main run may turn a cancellation into successful supersession.
  # Keep only the derived heavy set; thin jobs intentionally skipped,
  # and their folded suites are not expected either.
  NEEDS=$(jq -ce --argjson heavy "$HEAVY_JOBS" '
    with_entries(select(.key as $job | $job == "ci-plan" or ($heavy | index($job))))
    ' <<< "$NEEDS")
  if jq -e 'any(.[]; .result == "cancelled")' <<< "$NEEDS" > /dev/null; then
    echo "::error::Main heavy suites were cancelled."
    exit 1
  fi
fi
# A job cancelled by cancel-in-progress names this run's code
# concurrency group. Queued jobs may have no annotation: then a
# newer code run proves supersession. Either way no cancelled job
# may have timed out or been cancelled by an actor. Every API lookup
# fails closed.
cancelled_dependencies_were_superseded() {
  local current workflow created runs newer candidate jobs superseder=""
  if [[ -n "$cancelled_by" ]]; then
    echo "::error::CI jobs were cancelled by $cancelled_by, not by a newer run; this run evaluated nothing. Re-run this run to evaluate the head."
    return 1
  fi
  if [[ "$superseded_in_group" == true ]]; then
    jq -e 'any(.[].jobs[]; .conclusion == "cancelled")' <<< "$cancelled_jobs" > /dev/null
    return
  fi
  current=$(bash "$GH_RETRY_SCRIPT" api "repos/$REPO/actions/runs/$GITHUB_RUN_ID") || return 1
  workflow=$(jq -er '.workflow_id | select(type == "number")' <<< "$current") || return 1
  created=$(jq -er '.created_at | select(type == "string" and length > 0) | @uri' <<< "$current") || return 1
  runs=$(bash "$GH_RETRY_SCRIPT" api --paginate --slurp "repos/$REPO/actions/workflows/$workflow/runs?event=$EVENT&created=%3E%3D$created&per_page=100") || return 1
  newer=$(jq -r --argjson current "$current" --arg event "$EVENT" --arg pr "$PR_NUMBER" '
    .[].workflow_runs[]
    | select(.workflow_id == $current.workflow_id and .name == $current.name and .event == $event
      and .id > $current.id and .run_number > $current.run_number
      and .created_at >= $current.created_at
      and (if $event == "workflow_dispatch" then .head_branch == $current.head_branch
        elif $event == "pull_request" then any(.pull_requests[]; (.number | tostring) == $pr)
        else false end))
    | .id
    ' <<< "$runs") || return 1
  # A metadata run has its own concurrency group and never cancels
  # a code run, so only a run with a ci-plan job supersedes; a run
  # that lists no job yet proves nothing.
  while read -r candidate; do
    [[ -n "$candidate" ]] || continue
    jobs=$(bash "$GH_RETRY_SCRIPT" api --paginate --slurp "repos/$REPO/actions/runs/$candidate/jobs?per_page=100") || return 1
    if jq -e 'any(.[].jobs[]; .name == "ci-plan")' <<< "$jobs" > /dev/null; then
      superseder="$candidate"
      break
    fi
  done <<< "$newer"
  [[ -n "$superseder" ]] || return 1
  # Timeout annotations were checked before aggregation above.
  jq -e 'any(.[].jobs[]; .conclusion == "cancelled")' <<< "$cancelled_jobs" > /dev/null
}

# The plan skips a draft pull request, and every job with it. The
# event's draft flag can be stale: a push to a draft followed by
# marking it ready leaves a draft run beside the ready one (draft
# runs have their own concurrency group, so they never cancel it).
# So the skip passes only while the pull request is still a draft;
# a ready one has to run its checks, and re-running this run
# replays the draft event, so it can never run them.
if [[ "$PLAN_RESULT" == "skipped" ]]; then
  draft=""
  if [[ "$EVENT" == "pull_request" ]]; then
    draft="$(bash "$GH_RETRY_SCRIPT" api "repos/$REPO/pulls/$PR_NUMBER" --jq .draft)"
  fi
  if [[ "$draft" == "true" ]]; then
    echo "CI plan skipped for a draft pull request. Passing."
    pass_through_reason=draft
    exit 0
  fi
  echo "::error::CI plan was skipped because this run started while the pull request was a draft. Re-running this run cannot start CI: the run started by marking it ready proves this head. If that run is missing or failed, push a commit, or mark the pull request as draft and ready again, to start a fresh run."
  exit 1
fi

# Only a pull request or a manual run is ever superseded by a newer
# run; a cancelled merge group certifies nothing.
if [[ "$PLAN_RESULT" == "cancelled" && "$EVENT" != "merge_group" && "${HEAD_REF:-}" != "changeset-release/main" ]]; then
  if jq -e 'all(.[]; .result == "success" or .result == "skipped" or .result == "cancelled")' <<< "$NEEDS" > /dev/null && cancelled_dependencies_were_superseded; then
    echo "CI run was superseded by a newer run (cancel-in-progress). Passing."
    pass_through_reason=superseded
    exit 0
  fi
  echo "::error::CI planning was cancelled without verified supersession."
  exit 1
fi

if [[ "$PLAN_RESULT" != "success" ]]; then
  echo "::error::CI planning did not succeed ($PLAN_RESULT)."
  exit 1
fi

if [[ "$TRUSTED" != "true" ]]; then
  echo "::error::CI did not run: the merge group failed the trust check; see the ci-plan job for the reason."
  exit 1
fi

if [[ "${PR_DEPTH_ONLY:-false}" == true ]]; then
  required_jobs=$(jq -c --argjson required "$PR_DEPTH_JOBS" '[keys[] | select(. as $job | $required | index($job))]' <<< "$NEEDS") || exit 1
  violations=$(jq -r --argjson required "$required_jobs" '[to_entries[] | select(.key as $job | $required | index($job)) | select(.value.result != "success") | "\(.key) (\(.value.result))"] | join(", ")' <<< "$NEEDS")
  if [[ -n "$violations" || $(jq 'length' <<< "$PR_DEPTH_JOBS") -eq 0 ]]; then
    echo "::error::Main PR-depth checks did not succeed: $violations"
    exit 1
  fi
  echo "All derived PR-depth checks succeeded."
  exit 0
fi

if [[ "$QUEUE_DEPTH" == thin && "$EVENT" != merge_group ]]; then
  echo "::error::Thin queue depth is valid only for merge_group."
  exit 1
fi
if [[ "$QUEUE_DEPTH" == thin ]] && ! jq -e 'type == "array" and length > 0 and all(.[]; type == "string")' <<< "$THIN_JOBS" > /dev/null; then
  echo "::error::Thin queue has no derived required job set."
  exit 1
fi
armed_delta=false
if [[ "${ARMED_DELTA:-}" == true ]]; then
  # Only the queue-only suites ran; the reused run passed the rest.
  if [[ "$EVENT" != pull_request || "${HEAVY_PROOF:-}" != true || "$SUITE_DEPTH" != fast || ! "${NORMAL_SOURCE_RUN_ID:-}" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::Invalid armed delta: no reusable normal evidence."
    exit 1
  fi
  armed_delta=true
  reused_from_run_id="$NORMAL_SOURCE_RUN_ID"
  echo "Normal suites reused from run ${NORMAL_SOURCE_RUN_ID}; this run proves the queue-only suites." >> "$GITHUB_STEP_SUMMARY"
fi
if [[ "${RUN_REQUIRED:-true}" == false && "$armed_delta" != true ]]; then
  if [[ "$EVENT" != pull_request || ! "$COMPLETED_RUN_ID" =~ ^[1-9][0-9]*$ ]] || ! jq -e 'all(.[]; .result == "success" or .result == "skipped")' <<< "$NEEDS" > /dev/null; then
    echo "::error::Invalid completed-depth reuse or unexpected dependency outcome."
    exit 1
  fi
  reused_from_run_id="$COMPLETED_RUN_ID"
  reuse_reason="Not re-tested: run $COMPLETED_RUN_ID already passed this head at this depth; the merge queue validates it on the current base."
  echo "$reuse_reason"
  printf '%s\n' "$reuse_reason" >> "$GITHUB_STEP_SUMMARY"
  pass_through_reason=reused
  exit 0
fi
if [[ "$EVENT" == merge_group && "${PR_DEPTH_REUSED:-false}" == true ]]; then
  if [[ ! "${PR_DEPTH_SOURCE_RUN_ID:-}" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::Invalid PR-depth evidence source."
    exit 1
  fi
  echo "PR-depth evidence recorded from run ${PR_DEPTH_SOURCE_RUN_ID}; queued checks remain required." >> "$GITHUB_STEP_SUMMARY"
fi
case "$SUITE_DEPTH" in
  full)
    # Planned checks must succeed. The derived queue list includes
    # every code gate; only reasoned non-code exceptions may skip.
    # A thin queue requires only its derived jobs; others may skip.
    required_jobs=$(jq -c --slurpfile plans "$PLAN_FILE" --argjson scopes "$JOB_SCOPES" --arg queue "${QUEUE_DEPTH:-full}" --argjson thin "${THIN_JOBS:-[]}" --argjson skippable "$heavy_skippable" '
      [keys[] | select(. != "ci-plan") | . as $job
        | select(($skippable | index($job) | not) and ($queue != "thin" or ($thin | index($job))) and ($scopes | has($job))
          and ($scopes[$job] == null or $plans[0][$scopes[$job]] == "true"))]' <<< "$NEEDS") || exit 1
    report_required_runner_losses || exit 1
    violations=$(jq -r --argjson required "$required_jobs" --argjson scopes "$JOB_SCOPES" --arg queue "${QUEUE_DEPTH:-full}" --argjson thin "${THIN_JOBS:-[]}" '
      [to_entries[] | select(.key != "ci-plan") | .key as $job | .value.result as $result
        | if ($required | index($job)) then
            (if $result == "success" then empty else "\($job) (planned, \($result))" end)
          elif ($queue != "thin" or ($thin | index($job))) and ($scopes | has($job) | not) then "\($job) (no entry in JOB_SCOPES)"
          elif $result == "success" or $result == "skipped" then empty
          else "\($job) (\($result))"
          end]
      | join(", ")' <<< "$NEEDS")
    folded_violations=$(jq -r --slurpfile plans "$PLAN_FILE" --argjson suites "$FOLDED_SUITES" --argjson skippable "$heavy_skippable" '
      . as $needs
      | [$suites | to_entries[] | .key as $job | select($skippable | index($job) | not) | .value | to_entries[]
        | select(($needs | has($job)) and $plans[0][.value] == "true") | .key as $suite
        | ($needs[$job].outputs[$suite] // "missing") as $result
        | select($result != "success") | "\($suite) (planned, \($result))"]
      | join(", ")' <<< "$NEEDS")
    violations="${violations}${violations:+${folded_violations:+, }}${folded_violations}"
    if [[ -n "$violations" ]]; then
      echo "::error::CI checks did not succeed: $violations"
      exit 1
    fi
    ;;
  fast)
    # Only an unlabelled pull request or a manual run plans `fast`:
    # its heavy suites skip by design. A cancelled dependency can
    # also mean a timeout; verify a newer run and reject timeout annotations.
    # Fast-required jobs must run when their scope is planned;
    # scope-less jobs are always planned; arming adds the queue-only ones.
    fast_scopes=$(jq -cn --argjson full "$JOB_SCOPES" --argjson fast "$FAST_JOB_SCOPES" '$full + $fast')
    armed_scopes=""
    if [[ "$EVENT" == pull_request && "${HEAVY_PROOF:-}" == true ]]; then
      # The queue-only suites, at the scope a merge group gives them.
      armed_scopes=$(jq -cn --argjson scopes "$fast_scopes" --argjson full "$JOB_SCOPES" --argjson heavy "$HEAVY_PROOF_JOBS" '
        $scopes + ($full | with_entries(select(.key as $job | $heavy | index($job))))') || exit 1
      if [[ "$armed_delta" == true ]]; then
        FAST_REQUIRED="$HEAVY_PROOF_JOBS"
      else
        FAST_REQUIRED=$(jq -cn --argjson required "$FAST_REQUIRED" --argjson heavy "$HEAVY_PROOF_JOBS" '$required + $heavy | unique') || exit 1
      fi
      fast_scopes="$armed_scopes"
    fi
    # Armed proof reuses normal suites, never the current carrier's
    # time-dependent checks. Keep its heavy-proof scope separate.
    required_jobs=$(jq -c --slurpfile plans "$PLAN_FILE" --argjson scopes "$fast_scopes" --argjson required "$FAST_REQUIRED" --arg current "$quick_checks_job" '
      [keys[] | . as $job | select($job == $current or ($required | index($job)))
        | select($scopes[$job] == null or $plans[0][$scopes[$job]] == "true")]' <<< "$NEEDS") || exit 1
    report_required_runner_losses || exit 1
    if [[ "$EVENT" == "merge_group" ]]; then
      echo "::error::$EVENT run planned suite depth 'fast'; the heavy suites must run."
      exit 1
    fi
    # A failure stands even when a sibling job was cancelled.
    failed=$(jq -r '[to_entries[] | select(.value.result as $r | ["success", "skipped", "cancelled"] | index($r) | not) | "\(.key) (\(.value.result))"] | join(", ")' <<< "$NEEDS")
    if [[ -n "$failed" ]]; then
      # Plain text: the failure digest below annotates each failed
      # step, and this step's exit is annotated by the runner.
      echo "CI checks failed: $failed"
      exit 1
    fi
    if [[ "$EVENT" == pull_request && "${HEAVY_PROOF:-}" == true ]]; then
      folded_violations=$(jq -r --slurpfile plans "$PLAN_FILE" --argjson suites "$FOLDED_SUITES" '
        . as $needs
        | [$suites | to_entries[] | .key as $job | select($needs[$job].result == "success") | .value | to_entries[]
          | select($plans[0][.value] == "true") | .key as $suite
          | ($needs[$job].outputs[$suite] // "missing") as $result
          | select($result != "success") | "\($suite) (planned, \($result))"]
        | join(", ")' <<< "$NEEDS")
      if [[ -n "$folded_violations" ]]; then
        echo "::error::CI checks did not succeed: $folded_violations"
        exit 1
      fi
    fi
    skipped=$(jq -r --argjson required "$required_jobs" '
      [to_entries[] | .key as $job | select($required | index($job))
        | select(.value.result == "skipped")
        | "\($job) (planned, skipped)"]
      | join(", ")' <<< "$NEEDS")
    if [[ -n "$skipped" ]]; then
      echo "::error::CI checks did not run: $skipped"
      exit 1
    fi
    cancelled=$(jq -r '[to_entries[] | select(.value.result == "cancelled") | .key] | join(", ")' <<< "$NEEDS")
    if [[ -n "$cancelled" ]]; then
      if ! cancelled_dependencies_were_superseded; then
        echo "::error::CI jobs were cancelled without verified supersession: $cancelled"
        exit 1
      fi
      echo "CI run was superseded by a newer run (cancel-in-progress): $cancelled. Passing."
      pass_through_reason=superseded
    fi
    ;;
  *)
    echo "::error::CI plan produced no suite depth ('$SUITE_DEPTH')."
    exit 1
    ;;
esac
# Completion evidence lets a later unchanged-head run skip every
# suite, so only a run that planned and ran them records it: every
# planned job succeeded and no job was cancelled or failed. A run
# that passed as superseded never completed its suite.
if [[ "$EVENT" == pull_request && ("${RUN_REQUIRED:-}" == true || "${ARMED_DELTA:-}" == true) ]]; then
  # This list owns both validation and jq argument construction. An
  # evidence input therefore cannot bypass either side of the boundary.
  evidence_inputs=(
    "PLAN_FILE:plans:json-object-file" "JOB_SCOPES:job_scopes:json-object" "FAST_JOB_SCOPES:fast_scopes:json-object"
    "FAST_REQUIRED:fast_required:json-array" "NEEDS:needs:json-object" "PR_DEPTH_JOBS:pr_depth:json-array"
    "COMPLETION_MARKER:marker:nonempty" "GITHUB_RUN_ID:run:positive-integer" "GITHUB_RUN_ATTEMPT:attempt:positive-integer"
    "PR_NUMBER:pr:positive-integer" "HEAD_REPO_ID:repo:positive-integer" "HEAD_SHA:head:hex40" "BASE_SHA:base:hex40"
    "SUITE_DEPTH:depth:suite-depth" "COVERAGE_PROFILE:profile:nonempty" "PATCH_ID:patch:hex40" "WORKFLOW_VERSION:workflow:hex40"
    "PLAN_CONFIG:plan_config:hex64" "TESTED_TREE:tested_tree:hex40" "WORKFLOW_TREE:workflow_tree:hex40"
    "HEAVY_PROOF:heavy_proof:boolean" "HEAVY_PROOF_JOBS:heavy_jobs:json-array" "ARMED_DELTA:armed_delta:boolean"
    "NORMAL_SOURCE_RUN_ID:normal_source:optional-positive-integer"
  )
  evidence_args=()
  invalid_evidence_input=""
  for evidence_input in "${evidence_inputs[@]}"; do
    IFS=: read -r input_name jq_name input_kind <<< "$evidence_input"
    input_value="${!input_name-}"
    input_valid=true
    case "$input_kind" in
      json-object-file) [[ -r "$input_value" ]] && jq -se 'length == 1 and (.[0] | type == "object")' "$input_value" > /dev/null 2>&1 ;;
      json-array) jq -se 'length == 1 and (.[0] | type == "array")' <<< "$input_value" > /dev/null 2>&1 ;;
      json-object) jq -se 'length == 1 and (.[0] | type == "object")' <<< "$input_value" > /dev/null 2>&1 ;;
      positive-integer) [[ "$input_value" =~ ^[1-9][0-9]*$ ]] ;;
      optional-positive-integer) [[ -z "$input_value" || "$input_value" =~ ^[1-9][0-9]*$ ]] ;;
      boolean) [[ "$input_value" == true || "$input_value" == false ]] ;;
      hex40) [[ "$input_value" =~ ^[0-9a-f]{40}$ ]] ;;
      hex64) [[ "$input_value" =~ ^[0-9a-f]{64}$ ]] ;;
      suite-depth) [[ "$input_value" == fast || "$input_value" == full ]] ;;
      nonempty) [[ -n "$input_value" ]] ;;
      *) false ;;
    esac || input_valid=false
    if [[ "$input_valid" != true ]]; then
      echo "::error::Invalid or missing completion evidence input: $input_name."
      echo "Completion evidence was skipped because $input_name is missing or malformed."
      invalid_evidence_input="$input_name"
      break
    fi
    if [[ "$input_kind" == json-object-file ]]; then
      evidence_args+=(--slurpfile "$jq_name" "$input_value")
    elif [[ "$input_kind" == json-* ]]; then
      evidence_args+=(--argjson "$jq_name" "$input_value")
    else
      evidence_args+=(--arg "$jq_name" "$input_value")
    fi
  done
  if [[ -n "$invalid_evidence_input" ]]; then
    evidence=""
  else
    evidence=$(jq -nce "${evidence_args[@]}" '
    ($needs | with_entries(.value = .value.result)) as $jobs
    | (if $depth == "full" then $job_scopes else ($job_scopes + $fast_scopes)
        + (if $heavy_proof == "true" then ($job_scopes | with_entries(select(.key as $job | $heavy_jobs | index($job)))) else {} end) end) as $scopes
    | (if $depth == "full" then ($job_scopes | keys)
        elif $armed_delta == "true" then $heavy_jobs
        elif $heavy_proof == "true" then ($fast_required + $heavy_jobs | unique)
        else $fast_required end) as $required
    | ([$required[] | select($scopes[.] == null or $plans[0][$scopes[.]] == "true")] | unique) as $planned
    | select(($jobs | length) > 1 and $jobs["ci-plan"] == "success"
      and all($jobs[]; . == "success" or . == "skipped")
      and ($planned | length) > 0
      and all($planned[]; . as $job | $jobs[$job] == "success")
      and ($head | test("^[0-9a-f]{40}$")) and ($base | test("^[0-9a-f]{40}$")))
    | {version: 7, tested_tree: $tested_tree, workflow_tree: $workflow_tree, marker: $marker, event: "pull_request", plan_config: $plan_config,
      run_id: ($run | tonumber), run_attempt: ($attempt | tonumber),
      pr_number: ($pr | tonumber), head_repo_id: ($repo | tonumber),
      head_sha: $head, base_sha: $base, patch_id: $patch, workflow_version: $workflow, pr_depth_jobs: $pr_depth, suite_depth: $depth,
      heavy_proof: ($heavy_proof == "true"),
      normal_source_run_id: (if $normal_source == "" then null else ($normal_source | tonumber) end),
      coverage_profile: (if $profile == "" then "normal-v1" else $profile end),
      planned: $planned, jobs: $jobs}') || evidence=""
  fi
  if [[ -n "$evidence" ]]; then
    echo "evidence=$evidence" >> "$GITHUB_OUTPUT"
    echo "evidence_sha256=$(printf '%s' "$evidence" | sha256sum | awk '{ print $1 }')" >> "$GITHUB_OUTPUT"
  elif [[ -z "$invalid_evidence_input" ]]; then
    echo "Not every planned CI job succeeded in this run; recording no completion evidence."
  fi
fi
