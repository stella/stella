/**
 * The statements `normalize-case-numbers.ts` runs, separated from the script
 * that runs them.
 *
 * An operator script is a module with a side effect at the top level, so
 * nothing can import it and nothing in CI ever executes its SQL. A multi-CTE
 * statement assembled by hand in such a file is unreviewable in the only way
 * that counts: a missing comma between two CTEs is a syntax error the database
 * rejects on the first invocation and no test ever sees. Keeping the SQL here,
 * where a database test can execute it, is what closes that gap.
 */

import { panic } from "better-result";
import { and, isNotNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { refreshCaseLawDecisionSlugTx } from "@/api/handlers/case-law/decisions/slug-backfill";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Trailing `-<digits>` on a docket that already carries a year — the same
 * shape `splitCaseReference` applies at ingest, expressed in SQL so a batch is
 * one statement. The year is what keeps references that merely end in a number
 * (`0T/42/2019`) from being split.
 *
 * The optional space on either side of the dash mirrors the split's, and has
 * to: rows stored before the ingest read the spaced form carry it in
 * `case_number`, and a pattern the ingest accepts but the backfill does not
 * leaves exactly those rows behind. Group 1 ends on a digit, so the docket
 * this writes back carries no trailing space.
 */
export const SHEET_PATTERN = String.raw`^(.*/\d{2,4}) ?- ?(\d+)$`;

/** How many rows carry a sheet number, and how many of them can be split. */
export const sheetNumberSurveyStatement = (): SQL => sql`
  SELECT
    count(*) FILTER (WHERE source_document_id IS NOT NULL)::int AS ready,
    count(*) FILTER (WHERE source_document_id IS NULL)::int AS blocked
  FROM case_law_decisions
  WHERE case_number ~ ${SHEET_PATTERN}
`;

/**
 * Split one bounded batch of dockets.
 *
 * Clearing a decision's key changes who answers its old key, so the batch is a
 * resolution write: the citations resolved to these decisions are decided
 * again in the same transaction, and those keyed on the key they lose (an
 * ambiguous one among them, which one candidate leaving makes unique) are
 * queued with it for the key reopen drain. The key backfill that follows
 * announces the new key.
 */
export const normalizeSheetNumbersTx = async (
  tx: CitationGraphTransaction<Transaction>,
  limit: number,
): Promise<{ normalized: number; reopened: number }> => {
  const batch = (
    await tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        and(
          sql`${caseLawDecisions.caseNumber} ~ ${SHEET_PATTERN}`,
          isNotNull(caseLawDecisions.sourceDocumentId),
        ),
      )
      .limit(limit)
  ).map(({ id }) => id);
  if (batch.length === 0) {
    return { normalized: 0, reopened: 0 };
  }
  const written = await writeDecisionResolution(
    tx,
    batch,
    async (rowTx) => {
      const returned = new Map(
        executedRows(
          // audit: skip — operator normalization of public case-law dockets
          await rowTx.execute(sql`
        UPDATE case_law_decisions d
        SET case_number = regexp_replace(d.case_number, ${SHEET_PATTERN}, ${String.raw`\1`}),
            sheet_number = regexp_replace(d.case_number, ${SHEET_PATTERN}, ${String.raw`\2`}),
            citation_key = NULL,
            docket_family_key = NULL
        WHERE d.id IN (${sql.join(
          batch.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
          AND d.source_document_id IS NOT NULL
          AND d.case_number ~ ${SHEET_PATTERN}
        RETURNING d.id, d.case_number, d.slug
      `),
        ).map((row) => {
          if (!isRecord(row)) {
            return panic("Expected a normalized case-law decision");
          }
          const { id, case_number: caseNumber, slug } = row;
          if (
            typeof id !== "string" ||
            typeof caseNumber !== "string" ||
            (slug !== null && typeof slug !== "string")
          ) {
            return panic(
              "Normalized case-law decision has invalid slug inputs",
            );
          }
          return [id, { caseNumber, slug }] as const;
        }),
      );
      const rows = [];
      for (const id of batch) {
        const row = returned.get(id);
        if (row !== undefined) {
          // db-await-in-loop: each updated decision allocates against the unique slug index.
          await refreshCaseLawDecisionSlugTx(rowTx, { id, ...row });
          rows.push({ id });
        }
      }
      return { value: rows.length, written: writtenDecisions(rows) };
    },
    { countedInputs: "kept" },
  );
  return {
    normalized: written.value,
    reopened: written.reopened.reopened,
  };
};
