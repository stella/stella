import { inArray, sql } from "drizzle-orm";
import type { Column, SQL } from "drizzle-orm";
import { isPgView } from "drizzle-orm/pg-core";

import {
  caseLawDecisionAliases,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { citationTextRevisionFingerprintSql } from "@/api/lib/case-law/citation-text-revision";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";

/**
 * Whether a decision's text, and everything derived from it, may be served.
 * The one place that reads `text_withdrawn_at` and `redacted_at` for that
 * question: a reader of the text asks this owner, never the columns.
 *
 * - `shown`: the text may be read and served.
 * - `withdrawn`: the publisher's document was taken back
 *   (`handlers/case-law/withdraw-document.ts`); only the decision's identity
 *   and the fact of the withdrawal may be served.
 * - `redacted`: the decision was taken down (`redact.ts`); a redaction wins
 *   over a withdrawal.
 *
 * The source licence (`decisionTextWithheldReason`) is a separate question,
 * asked per audience where the text is sent.
 */
type DecisionTextAvailability =
  | { type: "shown" }
  | { type: "retired" }
  | { type: "withdrawn"; since: Date }
  | { type: "redacted"; since: Date };

/** The row columns the answer is read from; select them with the text. */
export type DecisionTextAvailabilityColumns = {
  redactedAt: Date | null;
  textWithdrawnAt: Date | null;
  retired?: boolean;
  retiredAt?: Date | null;
};

const SHOWN: DecisionTextAvailability = Object.freeze({ type: "shown" });

/** The answer for a row that already carries its availability columns. */
const decisionTextAvailabilityOf = ({
  redactedAt,
  textWithdrawnAt,
  retired,
  retiredAt,
}: DecisionTextAvailabilityColumns): DecisionTextAvailability => {
  if (redactedAt !== null) {
    return { type: "redacted", since: redactedAt };
  }
  if (textWithdrawnAt !== null) {
    return { type: "withdrawn", since: textWithdrawnAt };
  }
  return retired || retiredAt ? { type: "retired" } : SHOWN;
};

/** Whether a row's text may be served. */
export const decisionTextShown = (row: DecisionTextAvailabilityColumns) =>
  decisionTextAvailabilityOf(row).type === "shown";

type AvailabilityTable = {
  redactedAt: Column;
  textWithdrawnAt: Column;
};

/** The columns to add to a select that reads a decision's text. */
const storedTextSelection = <T extends AvailabilityTable>(
  table: T,
): Pick<T, keyof AvailabilityTable> => ({
  redactedAt: table.redactedAt,
  textWithdrawnAt: table.textWithdrawnAt,
});

/** Maintenance can inspect the stored copy independently of publication. */
export const decisionTextReadableSql = (table: AvailabilityTable) =>
  sql<boolean>`(${table.redactedAt} IS NULL AND ${table.textWithdrawnAt} IS NULL)`;

type ReaderTable = AvailabilityTable & { id: Column };

// Only alias triggers move retired_at. Membership also covers rows awaiting
// backfill, and is readable through the public role without base-table access.
// Comparing a resolved UUID with the row ID makes PostgreSQL estimate a
// rare equality and scan past the replay cursor. Probe membership by key.
const currentCopySql = ({ id }: ReaderTable) =>
  sql<boolean>`coalesce((SELECT false FROM ${caseLawDecisionAliases}
    WHERE ${caseLawDecisionAliases.retiredDecisionId} = ${id}), true)`;

export const decisionTextAvailabilitySelection = <T extends ReaderTable>(
  table: T,
) => ({
  ...storedTextSelection(table),
  ...(isPgView(table)
    ? { retired: sql<boolean>`NOT (${currentCopySql(table)})`.mapWith(Boolean) }
    : {}),
});

export const decisionTextShownSql = (table: ReaderTable) =>
  sql<boolean>`(${decisionTextReadableSql(table)} AND ${currentCopySql(table)})`;

/** `value` while the decision's text is shown, NULL otherwise: for SQL read from the text. */
export const whileDecisionTextShownSql = <T>(
  table: ReaderTable,
  value: SQL<T>,
): SQL<T | null> =>
  sql<T | null>`CASE WHEN ${decisionTextShownSql(table)} THEN ${value} END`;

/**
 * Whether sentences cut from the decision's document (the provision citation
 * rows) may be served: the text is shown, and the row still holds the
 * document they were cut from. Those rows are written outside this
 * repository and carry no tie to that document, so a row emptied because its
 * stored bytes yield no document keeps them; this keeps them unserved until
 * a document is written onto the row again.
 */
export const extractedSentencesShownSql = (
  table: ReaderTable & Parameters<typeof rowHoldsDocumentFor>[0],
): SQL =>
  sql`(${decisionTextShownSql(table)} AND ${rowHoldsDocumentFor(table)})`;

/**
 * The publisher metadata a reader may serve: all of it while the text is
 * shown; none while it is not, since a headnote, summary or keyword list is
 * read from the text. The decision's identity lives in its own columns.
 */
export const shownDecisionMetadata = <Metadata>(
  row: DecisionTextAvailabilityColumns & { metadata: Metadata },
): Metadata | null => (decisionTextShown(row) ? row.metadata : null);

/**
 * The revision of a decision's text: changes whenever a new document or new
 * sections are written onto the row. Select it with the text it names.
 */
export const decisionTextRevisionSql = (table: {
  contentHash: Column;
  sections: Column;
}) =>
  citationTextRevisionFingerprintSql({
    contentHash: table.contentHash,
    sections: table.sections,
  });

export type DecisionTextState = {
  availability: DecisionTextAvailability;
  revision: string;
};

/**
 * The current availability and revision of published decisions, one read.
 * A decision missing from the result is not published.
 */
export const readDecisionTextStates = async (
  tx: CaseLawPublicReadTransaction,
  ids: readonly SafeId<"caseLawDecision">[],
): Promise<ReadonlyMap<SafeId<"caseLawDecision">, DecisionTextState>> => {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({
      id: publishedCaseLawDecisions.id,
      revision: decisionTextRevisionSql(publishedCaseLawDecisions),
      ...decisionTextAvailabilitySelection(publishedCaseLawDecisions),
    })
    .from(publishedCaseLawDecisions)
    .where(inArray(publishedCaseLawDecisions.id, [...ids]));
  return new Map(
    rows.map((row) => [
      row.id,
      {
        availability: decisionTextAvailabilityOf(row),
        revision: row.revision,
      },
    ]),
  );
};
