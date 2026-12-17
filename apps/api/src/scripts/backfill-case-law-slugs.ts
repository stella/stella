/**
 * Backfill: assign a unique public slug to every case_law_decisions row
 * that predates slug-at-ingest. Run once before launching the public
 * case-law reader in an environment; safe to re-run (it only processes
 * rows whose `slug` is still null) and resumable (keyset by id).
 *
 *   bun run src/scripts/backfill-case-law-slugs.ts
 *
 * With --refresh-stale it also moves every slug that no longer matches its
 * docket; the old slug stays the decision's retired slug, so its links still
 * resolve. Count first with count-stale-case-law-slugs.ts.
 *
 *   bun run src/scripts/backfill-case-law-slugs.ts --refresh-stale
 *
 * Slug assignment reuses the same helper the ingestion pipeline and the
 * dev seed use, so there is a single source of truth for the slug algorithm.
 */
import { parseArgs } from "node:util";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { backfillCaseLawSlugs } from "@/api/handlers/case-law/decisions/slug-backfill";
import { enterCaseLawMaintenanceLane } from "@/api/lib/case-law/maintenance-lane";

// Hold the maintenance lane before the first statement: operator passes over
// the case-law tables serialize here instead of deadlocking on row locks.
await runScriptWithErrorOutput(async () => {
  const { values } = parseArgs({
    options: { "refresh-stale": { type: "boolean", default: false } },
  });
  const mode = values["refresh-stale"] ? "refresh-stale" : "unallocated";
  const { ingestionDb } = await enterCaseLawMaintenanceLane();

  console.log(`=== BACKFILL CASE-LAW SLUGS (${mode}) ===`);

  const { written, failed } = await backfillCaseLawSlugs(ingestionDb, mode);

  console.log(`Done. Wrote ${written} slugs, ${failed} failed.`);

  // Non-zero on partial failure: the launch checklist treats this run as
  // green only when every decision has a slug.
  process.exit(failed === 0 ? 0 : 1);
});
