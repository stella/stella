/**
 * Compare the Slovak Supreme Administrative Court's decision index with the
 * held decisions and write one outcome per index record to a local file.
 * Stores nothing in the database.
 *
 *   bun /app/sk-court-index-report.js --prefix operator-output/<folder>/ [--walk]
 *   bun run src/scripts/sk-court-index-report.ts --dir <folder> [--walk]
 *
 * `--walk` requests the index, one gated page at a time, and saves the run to
 * `run.json` after each page, so an interrupted walk continues where it
 * stopped. Without it only a finished run is read. The report goes to
 * `report.json` beside it. `--prefix` keeps both in the legal-corpus bucket,
 * where the load's own task finds them; `--dir` keeps them in a folder. A run
 * that ended incomplete writes no report; remove its `run.json` to start again.
 */
import { Result } from "better-result";
import { parseArgs } from "node:util";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { createSkCollectionConnector } from "@/api/handlers/case-law/ingestion/adapters/sk-collections";
import {
  nextSkCourtIndexPage,
  reportSkCourtIndex,
} from "@/api/handlers/case-law/ingestion/adapters/sk-court-index";
import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { readSkCourtIndexHeldDecisions } from "@/api/lib/case-law/sk-court-index-held";
import type { SkCourtIndexRun } from "@/api/lib/legal-search/sk-collection-enrichment";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";
import {
  loadSkCourtIndexRun,
  openSkCourtIndexRunStore,
  requireCompleteSkCourtIndexRun,
  SK_COURT_INDEX_RUN_FILES,
  SkCourtIndexRunError,
  type SkCourtIndexRunStore,
} from "@/api/scripts/sk-court-index-run-file";

const walk = async (
  start: SkCourtIndexRun,
  store: SkCourtIndexRunStore,
): Promise<Result<SkCourtIndexRun, SkCourtIndexRunError>> => {
  const connector = createSkCollectionConnector({ status: "enabled" });
  let run = start;
  while (nextSkCourtIndexPage(run) !== null) {
    const read = await connector.readIndexPage({ run });
    if (read.isErr()) {
      return Result.err(
        new SkCourtIndexRunError({ message: read.error.message }),
      );
    }
    if (read.value.status !== "advanced") {
      return Result.err(
        new SkCourtIndexRunError({
          message: `The index was not read: ${read.value.status}`,
        }),
      );
    }
    run = read.value.run;
    await store.writeJson(SK_COURT_INDEX_RUN_FILES.RUN, run);
  }
  return Result.ok(run);
};

registerSharedPublisherGate();

await runScriptWithErrorOutput(async () => {
  const { values } = parseArgs({
    options: {
      dir: { type: "string" },
      prefix: { type: "string" },
      walk: { type: "boolean", default: false },
    },
  });
  const store = openSkCourtIndexRunStore(values);
  const saved = await loadSkCourtIndexRun(store);
  const walked = values.walk ? await walk(saved, store) : Result.ok(saved);
  if (walked.isErr()) {
    throw walked.error;
  }
  const run = requireCompleteSkCourtIndexRun(walked.value);
  const { ingestionDb } = await openCaseLawReadOnlySession();
  const held = await ingestionDb(
    async (tx) => await readSkCourtIndexHeldDecisions(tx, run.entries),
  );
  await store.writeJson(
    SK_COURT_INDEX_RUN_FILES.REPORT,
    reportSkCourtIndex(run, held),
  );
  // The read-only handle leaves pooled connections open.
  process.exit(0);
});
