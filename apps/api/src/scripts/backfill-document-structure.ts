/**
 * Request the structure of every current file whose understanding record has
 * none at the current builder version: the history the processing run never
 * recorded, because it predates the record.
 *
 * Each batch runs the structure census under the backfill runtime's load
 * gate and checkpoint, so the walk is rate-capped and resumes where it
 * stopped. It only inserts `structure` processing runs; the document
 * processing worker builds them, handing at most `STRUCTURE_DISPATCH_LIMIT`
 * to its queue per reconciliation tick. A file whose record is current is
 * skipped without a run, and its bytes are never read.
 *
 *   bun run src/scripts/backfill-document-structure.ts
 */
import { runBackfillPass } from "@stll/db-load-gate/backfill-pass";
import { Temporal } from "@stll/time";

import { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import { openMaintenanceDb } from "@/api/lib/db/maintenance-db";
import { censusDocumentStructurePage } from "@/api/lib/document-understanding/structure-census";
import { brandPersistedFieldId } from "@/api/lib/safe-id-boundaries";
import { backfillEntrypoints } from "@/api/scripts/backfill-entrypoint";

const plan = backfillEntrypoints["document-structure"]({
  args: process.argv.slice(2),
  environment: process.env,
});
/** Versions this recent are still in their upload's own processing. */
const SETTLE_DELAY_MS = 5 * 60 * 1000;

const db = openMaintenanceDb({ readOnly: false });
const runtime = plan.open((options) =>
  createScriptBackfillRuntime({ ...options, db }),
);

console.log("=== BACKFILL DOCUMENT STRUCTURE ===");
console.log(`Field batch size: ${plan.initialSize}`);

let scanned = 0;
let requested = 0;
let batches = 0;
try {
  const pass = await runBackfillPass({
    step: async () =>
      await runtime.step(async ({ tx, size, cursor }) => {
        const page = await censusDocumentStructurePage({
          afterFieldId: cursor === null ? null : brandPersistedFieldId(cursor),
          db: tx,
          settledBefore: new Date(
            Temporal.Now.instant().epochMilliseconds - SETTLE_DELAY_MS,
          ),
          size,
        });
        return {
          cursor: page.nextCursor ?? cursor,
          done: page.scanned < size,
          value: page,
        };
      }),
    onBatch: ({ value: page }) => {
      scanned += page.scanned;
      requested += page.runIds.length;
      batches += 1;
      console.log(
        `[batch ${batches}] scanned=${page.scanned} requested=${page.runIds.length} ` +
          `total_scanned=${scanned} total_requested=${requested} ` +
          `cursor=${page.nextCursor ?? "<end>"}`,
      );
    },
    sleep: Bun.sleep,
  });
  if (pass.isErr()) {
    throw pass.error;
  }
} finally {
  await runtime.close();
}

console.log(
  `Done. Scanned ${scanned} file fields, requested ${requested} structure runs.`,
);
