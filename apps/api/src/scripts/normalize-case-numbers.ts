import { runScriptWithErrorOutput } from "@stll/errors/script-error";
/**
 * Move the sheet number out of `case_number` into `sheet_number`.
 *
 * Some sources publish the docket with the sheet number within the court file
 * appended (`11 C 153/2025-28`). A citation names the docket alone, so while
 * the sheet stays on the case number nothing matches it, and one case appears
 * as a separate reference per sheet.
 *
 * **Ordering.** A row whose `source_document_id` is still NULL is identified by
 * its case number, so rewriting that number would collapse distinct rows onto
 * one key. Such rows are skipped, which makes this safe to run at any time and
 * makes `backfill-source-document-ids.ts` its prerequisite rather than a
 * assumption. Run that first; re-run this afterwards to pick up the rest.
 *
 * `citation_key` is cleared in the same statement, since it derives from the
 * case number and would otherwise keep pointing at the un-normalized form. The
 * citations resolved to those decisions are decided again with it, and those
 * keyed on that form are queued for the key reopen drain.
 *
 * Idempotent: a row already split no longer matches the pattern.
 *
 *   bun apps/api/src/scripts/normalize-case-numbers.ts
 *   bun apps/api/src/scripts/normalize-case-numbers.ts --dry-run
 */

import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import {
  normalizeSheetNumbersTx,
  sheetNumberSurveyStatement,
} from "@/api/scripts/normalize-case-numbers-sql";

// A writing run holds the maintenance lane before its first statement: operator
// passes over the case-law tables serialize there instead of deadlocking on row
// locks. The survey is one statement that only reads, so it takes no lane.
export const runSheetNumberNormalization = async (
  argv: readonly string[],
): Promise<void> => {
  const BATCH = 2000;
  const DRY_RUN = argv.includes("--dry-run");
  const { rootDb } = DRY_RUN
    ? await openCaseLawReadOnlySession({
        reads: { listedFor: "src/scripts/normalize-case-numbers.ts" },
      })
    : await enterCaseLawMaintenanceLane();

  const firstNumber = (result: unknown, key: string): number => {
    const row = executedRows(result).at(0);
    return isRecord(row) && typeof row[key] === "number" ? row[key] : 0;
  };

  if (DRY_RUN) {
    const counts = await rootDb.execute(sheetNumberSurveyStatement());
    console.info(
      `carry a sheet number: ${firstNumber(counts, "ready").toLocaleString()} ready, ` +
        `${firstNumber(counts, "blocked").toLocaleString()} still identified by case number (run the id backfill first)`,
    );
    process.exit(0);
  }

  let normalized = 0;
  let reopened = 0;

  while (true) {
    // The graph lock, then the statement, in one transaction. This changes what
    // decisions are citable, so it is a graph mutation like any other: without
    // the lock a resolver batch holding a snapshot from before the key was
    // cleared can commit a `resolved` edge to a decision that no longer carries
    // that key, and nothing revisits it.
    // db-await-in-loop: bounded batch per iteration under the graph lock
    const result = await runExclusiveCitationGraphTransaction(
      rootDb.transaction.bind(rootDb),
      async (tx) => await normalizeSheetNumbersTx(tx, BATCH),
    );
    if (result.normalized === 0) {
      break;
    }
    normalized += result.normalized;
    reopened += result.reopened;
    console.info(`${normalized.toLocaleString()} normalized`);
  }

  console.info(
    `done, ${normalized.toLocaleString()} rows normalized, ` +
      `${reopened.toLocaleString()} citations reopened. ` +
      "Re-run backfill-citation-keys.ts to refill decision citation_key and docket_family_key.",
  );

  process.exit(0);
};

if (import.meta.main) {
  await runScriptWithErrorOutput(
    async () => await runSheetNumberNormalization(process.argv.slice(2)),
  );
}
