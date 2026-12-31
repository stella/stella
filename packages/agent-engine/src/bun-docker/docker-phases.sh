#!/usr/bin/env bash
# CI diagnostics only. Never print commands, environment, labels or journal text.
set -uo pipefail
until_time=$(date +%s.%N)
network=${AGENT_ENGINE_DOCKER_NETWORK:?}
image=${AGENT_ENGINE_DOCKER_IMAGE:?}

if [[ $1 == slow ]]; then
  echo "Docker client: Bun process $PPID (Engine API over Unix socket)"
  ps -p "$PPID" -o pid=,stat=,etime=
  ps -o pid=,stat=,etime=,comm= --ppid "$PPID" | awk '$4=="docker" {print "docker CLI running", $1, $2, $3; n++} END {if(!n) print "No docker CLI child running"}'
  df -h /
  cat /proc/loadavg
  timeout 3 docker ps -a --filter "network=$network" --format '{{.ID}} {{.State}}'
  mapfile -t ids < <(timeout 3 docker ps -aq --filter "network=$network")
  if ((${#ids[@]})); then
    timeout 3 docker inspect --format '{{.Id}} {{.State.Status}} pid={{.State.Pid}} started={{.State.StartedAt}}' "${ids[@]}"
  fi
  # Only aggregate priorities, even when the daemon logged a request body.
  timeout 3 journalctl -u docker.service --since '60 seconds ago' -o json --no-pager |
    jq -r '.PRIORITY | select(test("^[0-7]$"))' | sort | uniq -c | awk '{print "docker journal priority", $2, "count", $1}'
fi

# The provider creates the workspace in its first exec. Identify it by
# ordinal, never by printing Docker's exec action (which includes argv).
# The canary runs the same image, but its first exec is a health check.
canary=$(timeout 2 docker inspect --format '{{.Id}}' "${NETWORK_CANARY_CONTAINER:?}")
timeout 4 docker events --since 60s --until "$until_time" --filter type=container --filter "image=$image" \
  --format '{{.TimeNano}} {{.Actor.ID}} {{index (split (printf "%s" .Action) ":") 0}}' |
  awk -v mode="$1" -v canary="$canary" '
    {
      id=substr($2,1,12)
      if (mode=="slow" && $3 ~ /^[a-z_]+$/) print "docker event", $1, id, $3
      if ($2==canary) next
      if ($3=="exec_create") start[id]=$1
      if ($3=="exec_die" && start[id] && ++count[id]==1)
        printf "Docker %s mkdir: %.1f ms\n", id, ($1-start[id])/1000000
    }'
