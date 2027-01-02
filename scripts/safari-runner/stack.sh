#!/usr/bin/env bash
# The services of docker-compose.yml on a macOS runner, which has no Docker:
# the same versions, settings and made-up credentials.
set -euo pipefail

work=${RUNNER_TEMP:?}/stack
postgres=$(brew --prefix postgresql@18)/bin
mkdir -p "$work/storage"

postgres_version=$("$postgres/postgres" --version)
valkey_version=$(valkey-server --version | cut -d ' ' -f 1-3)
echo "$postgres_version, $valkey_version"
if [[ "$postgres_version" != *" 18.7 "* || "$valkey_version" != *"v=9.2.2" ]]; then
  echo "::error::expected PostgreSQL 18.7 and Valkey 9.2.2, as in docker-compose.yml"
  exit 1
fi

printf 'postgres' >"$work/password"
"$postgres/initdb" --pgdata="$work/postgres" --username=postgres \
  --auth-local=trust --auth-host=scram-sha-256 --pwfile="$work/password" \
  --encoding=UTF8 --locale=en_US.UTF-8 >"$work/initdb.log"
printf "listen_addresses = '127.0.0.1,::1'\nunix_socket_directories = '%s'\ninclude = '%s'\n" \
  "$work" "$PWD/docker/postgres/prod-parity.conf" >>"$work/postgres/postgresql.conf"
"$postgres/pg_ctl" --pgdata="$work/postgres" --log="$work/postgres.log" --wait start >/dev/null
"$postgres/createdb" --host="$work" --username=postgres stella
"$postgres/psql" --host="$work" --username=postgres --dbname=stella \
  --set=ON_ERROR_STOP=1 --quiet --file=docker/postgres/init.sql >"$work/init.log"

valkey-server --port 6379 --bind 127.0.0.1 ::1 --save '' --daemonize yes \
  --logfile "$work/valkey.log" >/dev/null

RUSTFS_ACCESS_KEY=stella-rustfs-dev RUSTFS_SECRET_KEY=stella-rustfs-dev-secret \
  RUSTFS_CONSOLE_ENABLE=false RUSTFS_ADDRESS=":9000" \
  RUSTFS_CORS_ALLOWED_ORIGINS="*" RUSTFS_OBS_LOGGER_LEVEL=error \
  nohup "$RUNNER_TEMP/rustfs/rustfs" "$work/storage" >"$work/rustfs.log" 2>&1 &

bash scripts/safari-runner/wait-for.sh http 9000 /health
export AWS_ACCESS_KEY_ID=stella-rustfs-dev AWS_SECRET_ACCESS_KEY=stella-rustfs-dev-secret
export AWS_DEFAULT_REGION=us-east-1 AWS_ENDPOINT_URL=http://localhost:9000
for bucket in stella stella-legal-corpus stella-quickwit-09; do
  aws s3 mb "s3://$bucket" >/dev/null
done
echo "services ready"
