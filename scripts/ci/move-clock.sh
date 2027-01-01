#!/usr/bin/env bash
# Moves the clock of a disposable test machine by CLOCK_DAYS, or puts it back.
set -euo pipefail

days=${CLOCK_DAYS:-0}
[[ "$days" =~ ^[0-9]+$ && "${CI:-}" == true ]] || exit 1
((days > 0)) || exit 0
marker=/tmp/clock-moved
case "${1:?forward or back}" in
  forward)
    sudo timedatectl set-ntp false || true
    sudo systemctl stop chrony systemd-timesyncd 2>/dev/null || true
    sudo date -s "@$(($(date +%s) + days * 86400))"
    touch "$marker"
    ;;
  back)
    [[ -e "$marker" ]] || exit 0
    sudo date -s "@$(($(date +%s) - days * 86400))"
    rm "$marker"
    ;;
  *) exit 1 ;;
esac
date
