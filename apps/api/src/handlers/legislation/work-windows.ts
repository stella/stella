import { panic } from "better-result";
import { and, asc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import { legislationDocuments } from "@/api/db/schema";
import type { WorkWindow } from "@/api/handlers/legislation/version-windows";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import {
  eligibleExpression,
  isDated,
  legislationVersionRef,
} from "@/api/lib/legal-search/legislation-validity-window";
import { SYSTEM_AUDIT_CHANGED_IDS_MAX } from "@/api/lib/system-audit/actors";

/**
 * The versions of one Work and language a single write reads at most: no more
 * than one audit row names, so every set it closes fits that row.
 */
const WORK_WINDOWS_MAX = SYSTEM_AUDIT_CHANGED_IDS_MAX;

/**
 * Where a row records that its closing date is its successor's start rather
 * than one its publisher stated. The two are told apart because only the first
 * moves when a version between them arrives.
 */
const SUPERSEDED_ON = "supersededOn";

export type StoredWorkWindow = WorkWindow & {
  id: SafeId<"legislationDocument">;
};

/** Whether `validTo` is the close `metadata` records as a successor's start. */
export const isClosedBySuccessor = (
  metadata: Record<string, unknown> | undefined,
  validTo: string | null,
): boolean => validTo !== null && metadata?.[SUPERSEDED_ON] === validTo;

/** `metadata` with the successor's start recorded where that closed the window. */
export const withSuccessorClose = (
  metadata: Record<string, unknown>,
  window: WorkWindow | null,
): Record<string, unknown> =>
  window?.closedBySuccessor === true
    ? { ...metadata, [SUPERSEDED_ON]: window.validTo }
    : metadata;

/** `metadata` without that record, for a row whose window is stated anew. */
export const withoutSuccessorClose = ({
  [SUPERSEDED_ON]: _closedOn,
  ...metadata
}: Record<string, unknown>): Record<string, unknown> => metadata;

/** The same record for a stored row, whose other metadata stays as it is. */
export const storedWithSuccessorClose = (validTo: SQL): SQL =>
  sql`coalesce(${legislationDocuments.metadata}, '{}'::jsonb) || jsonb_build_object(${sql.raw(`'${SUPERSEDED_ON}'`)}, ${validTo})`;

/**
 * Every dated version of the Work that can apply. Read under the Work's lock,
 * which every writer that moves a window holds, so what it says stays true
 * until the transaction ends.
 */
export const readWorkWindowsTx = async (
  tx: Transaction,
  work: Pick<LegislationDocumentInput, "sourceId" | "eli" | "language">,
): Promise<StoredWorkWindow[]> => {
  const read = await readBounded(
    tx
      .select({
        id: legislationDocuments.id,
        validFrom: legislationDocuments.versionValidFrom,
        validTo: legislationDocuments.versionValidTo,
        supersededOn: sql<
          string | null
        >`${legislationDocuments.metadata}->>${sql.raw(`'${SUPERSEDED_ON}'`)}`,
      })
      .from(legislationDocuments)
      .where(
        and(
          eq(legislationDocuments.sourceId, work.sourceId),
          eq(legislationDocuments.eli, work.eli),
          eq(legislationDocuments.language, work.language),
          isDated(legislationVersionRef(legislationDocuments)),
          eligibleExpression(legislationVersionRef(legislationDocuments)),
        ),
      )
      .orderBy(
        asc(legislationDocuments.versionValidFrom),
        asc(legislationDocuments.id),
      ),
    WORK_WINDOWS_MAX,
  );
  if (read.type === "overflow") {
    return panic("A legislation Work has more versions than one write reads", {
      eli: work.eli,
      cap: read.cap,
    });
  }
  return read.rows.flatMap(({ id, validFrom, validTo, supersededOn }) =>
    validFrom === null
      ? []
      : [
          {
            id,
            validFrom,
            validTo,
            closedBySuccessor: validTo !== null && supersededOn === validTo,
          },
        ],
  );
};
