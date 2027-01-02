#!/usr/bin/env bash
# Waits up to two minutes until a server of this job answers on a port.
# Usage: wait-for.sh <http|https> <port> <path>
set -euo pipefail

for _ in {1..120}; do
  if [[ "$1" == https ]]; then
    curl --connect-timeout 2 --max-time 5 --silent --fail --output /dev/null "https://localhost:$2$3" && exit 0
  else
    curl --connect-timeout 2 --max-time 5 --silent --fail --output /dev/null "http://localhost:$2$3" && exit 0
  fi
  sleep 1
done
echo "::error::no answer from $1 port $2"
exit 1
