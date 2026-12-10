#!/usr/bin/env bun
/**
 * Reports the recorded publisher page fixtures that are due for re-recording
 * (`src/tests/case-law/page-fixtures.ts`) and exits 1 when any is, so the
 * nightly run alerts.
 * Owner: case-law ingestion. Re-record with
 * `bun apps/api/src/tests/case-law/update-adapter-fixtures.ts`.
 */

import {
  loadPageFixtures,
  PAGE_FIXTURE_MAX_AGE_DAYS,
  stalePageFixtures,
} from "@/api/tests/case-law/page-fixtures";

const stale = stalePageFixtures(await loadPageFixtures(), new Date());

if (stale.length === 0) {
  console.log(
    `Every page fixture is younger than ${PAGE_FIXTURE_MAX_AGE_DAYS} days.`,
  );
} else {
  for (const { filename, adapter, ageDays } of stale) {
    console.log(
      `::error file=apps/api/src/handlers/case-law/ingestion/adapters/__fixtures__/${filename}::${adapter}: recorded ${ageDays} days ago (limit ${PAGE_FIXTURE_MAX_AGE_DAYS}). Re-record with bun apps/api/src/tests/case-law/update-adapter-fixtures.ts`,
    );
  }
  process.exitCode = 1;
}
