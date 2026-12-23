#!/usr/bin/env bun
/**
 * Reports the recorded publisher page fixtures that are due for re-recording
 * (`src/tests/case-law/page-fixtures.ts`) and exits 1 when any is, so the
 * daily `case-law-fixture-freshness.yml` run alerts.
 * Owner: case-law ingestion. Re-record with
 * `bun apps/api/src/tests/case-law/update-adapter-fixtures.ts`.
 */

import {
  loadPageFixtures,
  PAGE_FIXTURE_MAX_AGE_DAYS,
  pageFixtureAlerts,
} from "@/api/tests/case-law/page-fixtures";

const alerts = pageFixtureAlerts(await loadPageFixtures(), new Date());

if (alerts.length === 0) {
  console.log(`No publisher page is due for refresh.`);
} else {
  for (const { filename, adapter, ageDays, level } of alerts) {
    console.log(
      `::${level} file=apps/api/src/handlers/case-law/ingestion/adapters/__fixtures__/${filename}::${adapter}: recorded ${ageDays} days ago (limit ${PAGE_FIXTURE_MAX_AGE_DAYS}). Re-record with bun apps/api/src/tests/case-law/update-adapter-fixtures.ts --adapter ${adapter}`,
    );
    if (level === "error") {
      process.exitCode = 1;
    }
  }
}
