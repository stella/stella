/**
 * Compare the Slovak Supreme Administrative Court's decision index with the
 * held decisions and write one outcome per index record to a local file.
 * Stores nothing in the database.
 *
 *   bun run src/scripts/sk-court-index-report.ts \
 *     --state <run.json> --out <report.json> [--walk]
 *
 * `--walk` requests the index, one gated page at a time, and saves the run to
 * `--state` after each page, so an interrupted walk continues where it
 * stopped. Without it only a finished `--state` is read. A run that ended
 * incomplete writes no report; remove its state file to start again.
 */
import { Result, TaggedError } from "better-result";
import { rename } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

// Registers the shared publisher budget every request below reserves from.
import "@/api/lib/rate-limit/publisher-request-gate";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { createSkCollectionConnector } from "@/api/handlers/case-law/ingestion/adapters/sk-collections";
import {
  nextSkCourtIndexPage,
  readSavedSkCourtIndexRun,
  reportSkCourtIndex,
  startSkCourtIndexRun,
} from "@/api/handlers/case-law/ingestion/adapters/sk-court-index";
import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { readSkCourtIndexHeldDecisions } from "@/api/lib/case-law/sk-court-index-held";
import type { SkCourtIndexRun } from "@/api/lib/legal-search/sk-collection-enrichment";

class SkCourtIndexReportError extends TaggedError("SkCourtIndexReportError")<{
  message: string;
}> {}

/** Replaces the file whole, so a stopped process leaves the previous state. */
const writeJson = async (file: string, value: unknown) => {
  const partial = `${file}.partial`;
  await Bun.write(partial, `${JSON.stringify(value, null, 2)}\n`);
  await rename(partial, file);
};

const loadRun = async (statePath: string): Promise<SkCourtIndexRun> => {
  const file = Bun.file(statePath);
  if (!(await file.exists())) {
    return startSkCourtIndexRun();
  }
  const run = readSavedSkCourtIndexRun(await file.json());
  if (run === undefined) {
    throw new SkCourtIndexReportError({
      message: `${statePath} is not a consistent saved run; remove it to start again`,
    });
  }
  return run;
};

const walk = async (
  start: SkCourtIndexRun,
  statePath: string,
): Promise<Result<SkCourtIndexRun, SkCourtIndexReportError>> => {
  const connector = createSkCollectionConnector({ status: "enabled" });
  let run = start;
  while (nextSkCourtIndexPage(run) !== null) {
    const read = await connector.readIndexPage({ run });
    if (read.isErr()) {
      return Result.err(
        new SkCourtIndexReportError({ message: read.error.message }),
      );
    }
    if (read.value.status !== "advanced") {
      return Result.err(
        new SkCourtIndexReportError({
          message: `The index was not read: ${read.value.status}`,
        }),
      );
    }
    run = read.value.run;
    await writeJson(statePath, run);
  }
  return Result.ok(run);
};

await runScriptWithErrorOutput(async () => {
  const { values } = parseArgs({
    options: {
      state: { type: "string" },
      out: { type: "string" },
      walk: { type: "boolean", default: false },
    },
  });
  const { state, out } = values;
  if (state === undefined || out === undefined) {
    throw new SkCourtIndexReportError({
      message: "Both --state and --out are required",
    });
  }
  if (path.resolve(state) === path.resolve(out)) {
    throw new SkCourtIndexReportError({
      message: "--state and --out must be different files",
    });
  }
  const saved = await loadRun(state);
  const walked = values.walk ? await walk(saved, state) : Result.ok(saved);
  if (walked.isErr()) {
    throw walked.error;
  }
  const run = walked.value;
  if (run.status !== "complete") {
    throw new SkCourtIndexReportError({
      message:
        run.status === "incomplete"
          ? `The run is incomplete: ${run.defect} on page ${run.page} (${run.pass})`
          : `The run is ${run.status}; pass --walk to continue it`,
    });
  }
  const { ingestionDb } = await openCaseLawReadOnlySession();
  const held = await ingestionDb(
    async (tx) => await readSkCourtIndexHeldDecisions(tx, run.entries),
  );
  const report = reportSkCourtIndex(run, held);
  await writeJson(out, report);
  await Bun.write(
    Bun.stdout,
    `${JSON.stringify({ total: report.total, counts: report.counts })}\n`,
  );
  // The read-only handle leaves pooled connections open.
  process.exit(0);
});
