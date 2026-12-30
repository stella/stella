import { panic } from "better-result";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { chunk as chunkItems } from "@stll/concurrency/chunk";

import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisionAnchorRedirects,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { restoreIdentifiersOfHostsTx } from "@/api/handlers/case-law/decision-identifier-claims-persistence";
import { refreshCaseLawDecisionSlugsTx } from "@/api/handlers/case-law/decisions/slug-backfill";
import {
  type DecisionDocketColumns,
  incomingDocketColumns,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import {
  PRIOR_ROW_COLUMNS,
  readDecisionsHoldingStateTx,
} from "@/api/handlers/case-law/ingestion/pipeline/prior-decision-state";
import type { REPLACED_ROW_COLUMNS } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-replacer";
import { extendWrittenDecisions } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import { storedObservationPrecedes } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { restoreJudgesOfDecisionsTx } from "@/api/handlers/case-law/judges/decision-judges";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  addDecisionAnchorMovesTx,
  type DecisionAnchorMove,
} from "@/api/lib/case-law/decision-anchor-redirects";
import {
  type DecisionResolutionWriteTransaction,
  writeDecisionResolution,
} from "@/api/lib/case-law/decision-resolution-write";
import { loadableDecisionSql } from "@/api/lib/case-law/loadable-decision";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  savedDecisionId,
  type SavedDecisionState,
  savedRows,
  savedSatelliteInsert,
  savedSatelliteRows,
} from "@/api/lib/case-law/saved-decision-state";
import { recordCorpusPackRefsTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  type ActiveCorpusProjectionSourceLock,
  CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";

/** A decision's saved state, with what its return writes beside the row. */
export type SettledDecisionRestoration = SavedDecisionState & {
  /** The saved document, as the write extension reads it. */
  payload: Parameters<typeof extendWrittenDecisions>[1][number]["payload"];
  redirects:
    | { type: "kept" }
    /**
     * The document changes back. The move takes the anchors only the document
     * in between holds; null where either document has none to read.
     */
    | { type: "restored"; move: DecisionAnchorMove | null };
};

type RestoreSettledDecisionsResult =
  | { type: "restored" }
  /** These rows are no longer what the restoration was planned against. */
  | { type: "rows-moved"; decisionIds: readonly SafeId<"caseLawDecision">[] }
  /** These rows took their saved state and hold something else. */
  | { type: "rows-differ"; decisionIds: readonly SafeId<"caseLawDecision">[] };

type RestoringTransaction = DecisionResolutionWriteTransaction<
  CitationGraphTransaction<Transaction, "exclusive">
>;

/** What a replacement writes beside the docket, under the order of its own. */
type RestoredColumn = Exclude<
  keyof typeof REPLACED_ROW_COLUMNS,
  keyof DecisionDocketColumns | "sourceObservationOrder"
>;

/**
 * Write each saved row back, in one statement, over a settled, published one
 * that no newer observation wrote. Every saved column returns as it was but
 * the observation order: a restoration is the newest observation of its
 * decision, and the rows' fence takes no older one.
 */
const restoreRowsTx = async (
  tx: RestoringTransaction,
  {
    sourceId,
    order,
    states,
  }: {
    sourceId: SafeId<"caseLawSource">;
    order: bigint;
    states: readonly SavedDecisionState[];
  },
): Promise<ReadonlySet<SafeId<"caseLawDecision">>> => {
  const { relation, column } = savedRows(states, PRIOR_ROW_COLUMNS);
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  const restored = await tx
    .update(caseLawDecisions)
    .set({
      ...incomingDocketColumns(column),
      ...({
        sheetNumber: column("sheetNumber"),
        ecli: column("ecli"),
        court: column("court"),
        courtId: column("courtId"),
        country: column("country"),
        language: column("language"),
        languageGroupKey: column("languageGroupKey"),
        decisionDate: column("decisionDate"),
        decisionType: column("decisionType"),
        sourceUrl: column("sourceUrl"),
        documentUrl: column("documentUrl"),
        metadata: column("metadata"),
        parserVersion: column("parserVersion"),
        citationExtractionVersion: column("citationExtractionVersion"),
        sourceRawContentType: column("sourceRawContentType"),
        sourceRawPartPresence: column("sourceRawPartPresence"),
        sourceHash: column("sourceHash"),
        sourceHashVersion: column("sourceHashVersion"),
        sourceObservationHash: column("sourceObservationHash"),
        fulltext: column("fulltext"),
        sections: column("sections"),
        documentAst: column("documentAst"),
        extractionWarnings: column("extractionWarnings"),
        sourceRawS3Key: column("sourceRawS3Key"),
        sourceObservedAt: column("sourceObservedAt"),
        textS3Key: column("textS3Key"),
        normalizedS3Key: column("normalizedS3Key"),
        astS3Key: column("astS3Key"),
        contentHash: column("contentHash"),
        fulltextBytes: column("fulltextBytes"),
      } satisfies Record<RestoredColumn, SQL>),
      sourceRaw: column("sourceRaw"),
      sourceObservationOrder: sql`${order}::bigint`,
      updatedAt: sql`now()`,
    })
    .from(relation)
    .where(
      and(
        eq(caseLawDecisions.id, savedDecisionId),
        eq(caseLawDecisions.sourceId, sourceId),
        isNull(caseLawDecisions.redactedAt),
        isNull(caseLawDecisions.textWithdrawnAt),
        loadableDecisionSql(),
        eq(
          caseLawDecisions.corpusMirrorStatus,
          CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
        ),
        storedObservationPrecedes({ order }),
      ),
    )
    .returning({
      id: caseLawDecisions.id,
      caseNumber: caseLawDecisions.caseNumber,
      slug: caseLawDecisions.slug,
    });
  await refreshCaseLawDecisionSlugsTx(tx, restored);
  return new Set(restored.map(({ id }) => id));
};

/**
 * In a second write, as a replacement records its own: the first clears it.
 * A saved proof column left out here fails the caller's read-back.
 */
const restoreProofsTx = async (
  tx: Pick<Transaction, "update">,
  states: readonly SavedDecisionState[],
): Promise<void> => {
  const { relation, column } = savedRows(states, PRIOR_ROW_COLUMNS);
  const write = replayWrite(caseLawDecisions, {
    parsedSourceHash: column("parsedSourceHash"),
    parsedSourceHashVersion: column("parsedSourceHashVersion"),
    parsedSourceRawS3Key: column("parsedSourceRawS3Key"),
    sharedTextRuleEpoch: column("sharedTextRuleEpoch"),
    sharedTextRuleVersions: column("sharedTextRuleVersions"),
    sharedTextRuleEvidence: column("sharedTextRuleEvidence"),
    updatedAt: sql`${caseLawDecisions.updatedAt}`,
  });
  // audit: skip — metadata-only public corpus parse proof
  await tx
    .update(caseLawDecisions)
    .set(write.set)
    .from(relation)
    .where(and(write.setWhere, eq(caseLawDecisions.id, savedDecisionId)));
};

/**
 * Write each decision's saved redirects back as its saved document returns,
 * and add where the anchors only the document in between held go. Each move
 * was planned from that document to the returning one, so none of its
 * anchors is one the returning document holds. A saved redirect wins over a
 * move of the same anchor.
 */
const restoreAnchorRedirectsTx = async (
  tx: Pick<Transaction, "execute">,
  states: readonly SavedDecisionState[],
  moves: readonly DecisionAnchorMove[],
): Promise<void> => {
  if (states.length === 0) {
    return;
  }
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  await tx.execute(sql`
    DELETE FROM ${caseLawDecisionAnchorRedirects}
    WHERE ${inArray(
      caseLawDecisionAnchorRedirects.decisionId,
      states.map(({ decisionId }) => decisionId),
    )}
  `);
  const { relation } = savedSatelliteRows(states, "redirects");
  const { columns, values } = savedSatelliteInsert("redirects");
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  await tx.execute(sql`
    INSERT INTO ${caseLawDecisionAnchorRedirects} (${columns})
    SELECT ${values} FROM ${relation}
  `);
  await addDecisionAnchorMovesTx(tx, moves);
};

/**
 * Write saved states back over what `replaceSettledDecisions` made of them,
 * in the caller's exclusive graph transaction, which holds the rows with
 * their neighbours' (`lockCaseLawDecisionRowsForRemoval`), the locks of every
 * object address a state names, and the answer that readers serve them all.
 *
 * Each row holds its saved state again when this returns `restored`, every
 * column but the observation order: the rows are read back and compared, and
 * `rows-differ` names those a trigger wrote otherwise. What others added
 * since the replacement stays: identifiers they declared, and the redirects
 * from anchors only the document in between held.
 *
 * Any other answer leaves work half done: the caller aborts its transaction.
 */
export const restoreSettledDecisions = async ({
  tx,
  sourceId,
  projectionLock,
  order,
  restorations,
  signal,
}: {
  tx: CitationGraphTransaction<Transaction, "exclusive">;
  /** The source every row belongs to. */
  sourceId: SafeId<"caseLawSource">;
  /** That source's projection lock, or null when no projection is active. */
  projectionLock: ActiveCorpusProjectionSourceLock | null;
  /** The restoration's own observation order. */
  order: bigint;
  restorations: readonly SettledDecisionRestoration[];
  signal?: AbortSignal;
}): Promise<RestoreSettledDecisionsResult> => {
  const ordered = restorations.toSorted((left, right) =>
    left.decisionId < right.decisionId ? -1 : 1,
  );
  const decisionIds = ordered.map(({ decisionId }) => decisionId);
  if (new Set(decisionIds).size !== decisionIds.length) {
    panic("A restoration chunk names a decision twice");
  }
  if (ordered.length === 0) {
    return { type: "restored" };
  }
  const { value: moved } = await writeDecisionResolution(
    tx,
    decisionIds,
    async (rowTx) => {
      const written = await restoreRowsTx(rowTx, {
        sourceId,
        order,
        states: ordered,
      });
      const missed = decisionIds.filter((id) => !written.has(id));
      if (missed.length > 0) {
        return { value: missed, written };
      }
      const referenced = await recordCorpusPackRefsTx(rowTx, decisionIds);
      if (referenced.type === "refused") {
        return panic(
          `${referenced.refused.length} restored addresses are refused, which the caller asks before it restores`,
        );
      }
      await restoreIdentifiersOfHostsTx(rowTx, ordered);
      await restoreJudgesOfDecisionsTx(rowTx, ordered);
      return { value: missed, written };
    },
    // As a replacement: the walk decides the citations this reopens.
    { holderReopen: "keep-links" },
  );
  if (moved.length > 0) {
    return { type: "rows-moved", decisionIds: moved };
  }
  await restoreAnchorRedirectsTx(
    tx,
    ordered.filter(({ redirects }) => redirects.type === "restored"),
    ordered.flatMap(({ redirects }) =>
      redirects.type === "restored" && redirects.move !== null
        ? [redirects.move]
        : [],
    ),
  );
  await extendWrittenDecisions(tx, ordered, signal);
  if (projectionLock !== null) {
    for (const batch of chunkItems(
      decisionIds,
      CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
    )) {
      await synchronizeLockedCaseLawProjectionBatchTx(tx, {
        lock: projectionLock,
        sourceId,
        decisionIds: batch,
      });
    }
  }
  await restoreProofsTx(tx, ordered);
  const holding = await readDecisionsHoldingStateTx(tx, ordered);
  const differing = decisionIds.filter((id) => !holding.has(id));
  return differing.length === 0
    ? { type: "restored" }
    : { type: "rows-differ", decisionIds: differing };
};
