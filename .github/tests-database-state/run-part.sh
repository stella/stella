#!/usr/bin/env bash
# Runs one part of the test files and seals one report. Says and exits the
# same whatever the tests did; fails only when there is no report.
set -u

here=.github/tests-database-state
output=$(mktemp -d)
{
  selected=$(bun -e '
    import {
      encodePlanFileList,
      encodePostgresTestSelection,
    } from "./scripts/plan-output-codec.ts";
    const parts = await Bun.file(process.argv[1]).json();
    const { engine, files } = parts[Number(process.argv[2])];
    process.stdout.write(
      engine === "postgres"
        ? encodePostgresTestSelection({ mode: "selected", files })
        : encodePlanFileList(files),
    );
  ' "$here/parts.json" "$PART")
  # Nothing the runner writes may reach a summary or an annotation.
  unset GITHUB_STEP_SUMMARY GITHUB_OUTPUT GITHUB_ACTIONS
  junit=(--reporter=junit "--reporter-outfile=$output/junit.xml")
  started=$SECONDS
  if [ -z "$selected" ]; then
    echo "no selection"
    result=125
  elif [ "$ENGINE" = postgres ]; then
    DATABASE_URL=postgres://stella_owner:stella@127.0.0.1:5432/stella \
      REDIS_URL=redis://127.0.0.1:6379 \
      CI_POSTGRES_TEST_SELECTION_ENCODED=$selected \
      timeout 17m bun run --cwd apps/api test:postgres "${junit[@]}"
    result=$?
  else
    API_TEST_FILES_ENCODED=$selected \
      timeout 17m bun run --cwd apps/api test "${junit[@]}"
    result=$?
  fi
  cp -R apps/api/.cache/refusal-watch "$output/lines"
  bun "$here/balance.ts" "$here/parts.json" "$PART" "$output" \
    "$result" "$((SECONDS - started))"
} > "$output/output.log" 2>&1
if tar -czf "$output.tgz" -C "$output" . > /dev/null 2>&1 &&
  openssl cms -encrypt -aes256 -binary -outform DER \
    -in "$output.tgz" -out "$REPORT" "$here/report.crt" > /dev/null 2>&1; then
  echo "report written"
else
  echo "no report"
  exit 1
fi
