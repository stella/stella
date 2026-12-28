import { panic } from "better-result";
import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { ExtractionWarnings } from "@stll/api-contract/case-law-extraction-warnings";
import type { DecisionJudgeInput } from "@stll/case-law-ingestion-core/ingestion-types";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import { storedDecisionSharedTextRuleEpoch } from "@/api/db/case-law-parsed-input-state";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { refreshIdentifiersOfHostsTx } from "@/api/handlers/case-law/decision-identifier-claims-persistence";
import { refreshCaseLawDecisionSlugsTx } from "@/api/handlers/case-law/decisions/slug-backfill";
import {
  type DecisionDocketColumns,
  decisionDocketColumns,
  incomingDocketColumns,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import type { NewDecisionRowColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-columns";
import {
  extendWrittenDecisions,
  settledDecisionColumns,
  type SettledDecisionProof,
  type SettledDecisionRow,
} from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import { storedObservationPrecedes } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import {
  relinkJudgesToDecisionCourtTx,
  replaceJudgesOfDecisions,
} from "@/api/handlers/case-law/judges/decision-judges";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  type DecisionAnchorMove,
  writeDecisionAnchorMovesTx,
} from "@/api/lib/case-law/decision-anchor-redirects";
import {
  type DecisionResolutionWriteTransaction,
  writeDecisionResolution,
} from "@/api/lib/case-law/decision-resolution-write";
import { loadableDecisionSql } from "@/api/lib/case-law/loadable-decision";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import { incomingRows } from "@/api/lib/db/incoming-rows";
import {
  claimStagedCaseLawCorpusUploadsTx,
  settleClaimedCaseLawCorpusUploadsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  type ActiveCorpusProjectionSourceLock,
  CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";
import type { StagedCorpusWrite } from "@/api/lib/legal-search/corpus-pack-batch";
import type {
  CorpusPayloadColumns,
  WriteCorpusResult,
} from "@/api/lib/legal-search/corpus-storage";

/** A stored decision and everything its replacement writes over it. */
export type SettledDecisionReplacement = {
  /** The new row, under the stored decision's own id. */
  row: SettledDecisionRow["row"] & {
    parserVersion: number;
    sourceHashVersion: number;
    sourceObservationOrder: bigint;
    /** Empty for a document read without any: the stored row's do not stay. */
    extractionWarnings: ExtractionWarnings;
  };
  payload: SettledDecisionRow["payload"];
  /**
   * Where the document lives: in the pack staged for it, or in the files the
   * row already points at, which then hold the same document and the raw
   * envelope `row.sourceRawS3Key` names.
   */
  corpus:
    | { type: "staged"; staged: StagedCorpusWrite }
    | {
        type: "stored";
        written: WriteCorpusResult;
        fulltextBytes: number | null;
      };
  proof: SettledDecisionProof;
  /** The document the replacement was planned against. */
  storedContentHash: string | null;
  /** False when only the parser's version is new: the row is not modified. */
  contentChanged: boolean;
  /** Where its anchors go, or null when the new document is the stored one. */
  anchorMove: DecisionAnchorMove | null;
  /** The identifiers the observation states, or null when they are stored. */
  identifiers:
    | Parameters<typeof refreshIdentifiersOfHostsTx>[1][number]["identifiers"]
    | null;
  judges: ReplacementJudges;
};

/** What a replacement does about the decision's judges. */
export type ReplacementJudges =
  /** They are stored already, under the court the row keeps. */
  | { type: "kept" }
  | { type: "stated"; judges: readonly DecisionJudgeInput[] }
  /**
   * The court changed and the observation names no judges. The stored names
   * are the decision's own and stay, as in the online refresh; only which
   * roster entry each one is depends on the court, so that is looked up again.
   */
  | { type: "court-changed" };

type ReplaceSettledDecisionsResult =
  | { type: "replaced" }
  /** Cleanup took this many of the staged reservations first. */
  | { type: "reservations-lapsed"; decisions: number }
  /** These rows are no longer what the replacement was planned against. */
  | { type: "rows-moved"; decisionIds: readonly SafeId<"caseLawDecision">[] };

type ReplacingTransaction = DecisionResolutionWriteTransaction<
  CitationGraphTransaction<Transaction, "exclusive">
>;

/**
 * What an observation states of a decision that a replacement leaves as it
 * is: the document it is keyed by, with the fallback identity such a row
 * never has, and the registry of a court whose citations are graph rows,
 * which the caller does not admit.
 */
export type ReplacementKeptColumn = Extract<
  keyof NewDecisionRowColumns,
  "sourceDocumentId" | `fallback${string}` | `nss${string}`
>;

type ReplacedColumn =
  | Exclude<
      keyof NewDecisionRowColumns,
      keyof DecisionDocketColumns | ReplacementKeptColumn
    >
  | keyof CorpusPayloadColumns;

const documentOf = ({ corpus }: SettledDecisionReplacement) =>
  corpus.type === "staged" ? corpus.staged : corpus;

/**
 * Every column a replacement writes from its record, in the write of its row.
 * The saved state a restore writes back is read through these columns too, so
 * one a replacement gains is saved and restored with it.
 */
export const REPLACED_ROW_COLUMNS = {
  caseNumber: caseLawDecisions.caseNumber,
  caseNumberType: caseLawDecisions.caseNumberType,
  citationKey: caseLawDecisions.citationKey,
  docketFamilyKey: caseLawDecisions.docketFamilyKey,
  sheetNumber: caseLawDecisions.sheetNumber,
  ecli: caseLawDecisions.ecli,
  court: caseLawDecisions.court,
  courtId: caseLawDecisions.courtId,
  country: caseLawDecisions.country,
  language: caseLawDecisions.language,
  languageGroupKey: caseLawDecisions.languageGroupKey,
  decisionDate: caseLawDecisions.decisionDate,
  decisionType: caseLawDecisions.decisionType,
  sourceUrl: caseLawDecisions.sourceUrl,
  documentUrl: caseLawDecisions.documentUrl,
  metadata: caseLawDecisions.metadata,
  parserVersion: caseLawDecisions.parserVersion,
  citationExtractionVersion: caseLawDecisions.citationExtractionVersion,
  sourceRawContentType: caseLawDecisions.sourceRawContentType,
  sourceRawPartPresence: caseLawDecisions.sourceRawPartPresence,
  sourceHash: caseLawDecisions.sourceHash,
  sourceHashVersion: caseLawDecisions.sourceHashVersion,
  sourceObservationHash: caseLawDecisions.sourceObservationHash,
  fulltext: caseLawDecisions.fulltext,
  sections: caseLawDecisions.sections,
  documentAst: caseLawDecisions.documentAst,
  extractionWarnings: caseLawDecisions.extractionWarnings,
  sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
  sourceObservedAt: caseLawDecisions.sourceObservedAt,
  sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
  textS3Key: caseLawDecisions.textS3Key,
  normalizedS3Key: caseLawDecisions.normalizedS3Key,
  astS3Key: caseLawDecisions.astS3Key,
  contentHash: caseLawDecisions.contentHash,
  fulltextBytes: caseLawDecisions.fulltextBytes,
} as const;

/** What each replacement writes or is fenced by, as the column it is read as. */
const REPLACEMENT_COLUMNS = {
  id: caseLawDecisions.id,
  sourceDocumentId: caseLawDecisions.sourceDocumentId,
  /** The document the stored row must still hold. */
  storedContentHash: caseLawDecisions.contentHash,
  /** The shared text rules the replacement was read under. */
  sharedTextRuleEpoch: caseLawDecisions.sharedTextRuleEpoch,
  ...REPLACED_ROW_COLUMNS,
} as const;

/** A column the observation has no value for is null, never left out. */
const replacementValues = (
  replacement: SettledDecisionReplacement,
  mode: CorpusStorageMode,
) => {
  const { row, payload, proof, storedContentHash } = replacement;
  const { written, fulltextBytes } = documentOf(replacement);
  const settled = {
    ...payload,
    ...settledDecisionColumns({
      written,
      fulltextBytes,
      mode,
      proof: null,
      projectedAtInsert: false,
    }),
  };
  return {
    id: row.id,
    sourceDocumentId: row.sourceDocumentId,
    storedContentHash,
    sharedTextRuleEpoch: proof.sharedTextRuleEpoch ?? null,
    ...decisionDocketColumns(row),
    sheetNumber: row.sheetNumber ?? null,
    ecli: row.ecli ?? null,
    court: row.court,
    courtId: row.courtId ?? null,
    country: row.country,
    language: row.language,
    languageGroupKey: row.languageGroupKey ?? null,
    decisionDate: row.decisionDate ?? null,
    decisionType: row.decisionType ?? null,
    sourceUrl: row.sourceUrl ?? null,
    documentUrl: row.documentUrl ?? null,
    metadata: row.metadata ?? null,
    parserVersion: row.parserVersion,
    citationExtractionVersion: row.citationExtractionVersion ?? null,
    sourceRawContentType: row.sourceRawContentType ?? null,
    sourceRawPartPresence: row.sourceRawPartPresence ?? null,
    sourceHash: row.sourceHash ?? null,
    sourceHashVersion: row.sourceHashVersion,
    sourceObservationHash: row.sourceObservationHash ?? null,
    fulltext: settled.fulltext,
    sections: settled.sections,
    documentAst: settled.documentAst,
    extractionWarnings: row.extractionWarnings,
    sourceRawS3Key: row.sourceRawS3Key ?? null,
    sourceObservedAt: row.sourceObservedAt ?? null,
    sourceObservationOrder: row.sourceObservationOrder,
    textS3Key: settled.textS3Key,
    normalizedS3Key: settled.normalizedS3Key,
    astS3Key: settled.astS3Key,
    contentHash: settled.contentHash,
    fulltextBytes,
  };
};

/**
 * Replace, in one statement, each row that is still the settled, published
 * one its replacement was planned against and that no newer reading wrote.
 * Returns the rows it replaced. The mirror stays settled, which the fence
 * requires, and a row keeps its projection epoch, which its reconciliation
 * moves.
 */
const replaceRowsTx = async (
  tx: ReplacingTransaction,
  {
    sourceId,
    replacements,
    mode,
  }: {
    sourceId: SafeId<"caseLawSource">;
    replacements: readonly SettledDecisionReplacement[];
    mode: CorpusStorageMode;
  },
): Promise<ReadonlySet<SafeId<"caseLawDecision">>> => {
  const { relation, column } = incomingRows({
    alias: "incoming",
    columns: REPLACEMENT_COLUMNS,
    rows: replacements.map((replacement) =>
      replacementValues(replacement, mode),
    ),
  });
  const modified = replacements.flatMap(({ row, contentChanged }) =>
    contentChanged ? [row.id] : [],
  );
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  const replaced = await tx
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
      } satisfies Record<ReplacedColumn, SQL>),
      extractionWarnings: column("extractionWarnings"),
      sourceRaw: null,
      sourceRawS3Key: column("sourceRawS3Key"),
      sourceObservedAt: column("sourceObservedAt"),
      sourceObservationOrder: column("sourceObservationOrder"),
      textS3Key: column("textS3Key"),
      normalizedS3Key: column("normalizedS3Key"),
      astS3Key: column("astS3Key"),
      contentHash: column("contentHash"),
      fulltextBytes: column("fulltextBytes"),
      // As the online refresh: a row reads as modified only when what it
      // says changed, not when a newer parser read the same.
      updatedAt: sql`CASE WHEN ${inArray(caseLawDecisions.id, modified)}
        THEN now() ELSE ${caseLawDecisions.updatedAt} END`,
    } satisfies Record<
      keyof typeof REPLACED_ROW_COLUMNS | "sourceRaw" | "updatedAt",
      SQL | null
    >)
    .from(relation)
    .where(
      and(
        eq(caseLawDecisions.id, column("id")),
        eq(caseLawDecisions.sourceId, sourceId),
        eq(caseLawDecisions.sourceDocumentId, column("sourceDocumentId")),
        isNull(caseLawDecisions.redactedAt),
        isNull(caseLawDecisions.textWithdrawnAt),
        loadableDecisionSql(),
        eq(
          caseLawDecisions.corpusMirrorStatus,
          CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
        ),
        sql`${caseLawDecisions.contentHash} IS NOT DISTINCT FROM ${column("storedContentHash")}`,
        or(
          isNull(caseLawDecisions.parserVersion),
          lte(caseLawDecisions.parserVersion, column("parserVersion")),
        ),
        lte(
          storedDecisionSharedTextRuleEpoch(
            caseLawDecisions.sharedTextRuleEpoch,
          ),
          storedDecisionSharedTextRuleEpoch(column("sharedTextRuleEpoch")),
        ),
        storedObservationPrecedes({ order: column("sourceObservationOrder") }),
      ),
    )
    .returning({
      id: caseLawDecisions.id,
      caseNumber: caseLawDecisions.caseNumber,
      slug: caseLawDecisions.slug,
    });
  await refreshCaseLawDecisionSlugsTx(tx, replaced);
  return new Set(replaced.map(({ id }) => id));
};

/** After the rows: the judge owner keys judges to the court a row names now. */
const replaceJudgesTx = async (
  tx: ReplacingTransaction,
  replacements: readonly SettledDecisionReplacement[],
): Promise<void> => {
  await replaceJudgesOfDecisions(
    tx,
    replacements.flatMap(({ row, judges }) =>
      judges.type === "stated"
        ? [{ decisionId: row.id, judges: judges.judges }]
        : [],
    ),
  );
  await relinkJudgesToDecisionCourtTx(
    tx,
    replacements.flatMap(({ row, judges }) =>
      judges.type === "court-changed" ? [row.id] : [],
    ),
  );
};

/** What a row was parsed from, which a replacement records in a second write. */
export const REPLACED_PROOF_COLUMNS = {
  parsedSourceHash: caseLawDecisions.parsedSourceHash,
  parsedSourceHashVersion: caseLawDecisions.parsedSourceHashVersion,
  parsedSourceRawS3Key: caseLawDecisions.parsedSourceRawS3Key,
  sharedTextRuleEpoch: caseLawDecisions.sharedTextRuleEpoch,
  sharedTextRuleVersions: caseLawDecisions.sharedTextRuleVersions,
  sharedTextRuleEvidence: caseLawDecisions.sharedTextRuleEvidence,
} as const;

const PROOF_COLUMNS = {
  id: caseLawDecisions.id,
  ...REPLACED_PROOF_COLUMNS,
} as const;

/**
 * Record what the replaced payloads were parsed from, in one statement. The
 * rows' mutation trigger clears the proof of a row whose input or payload
 * changed, so it cannot travel in the write that replaces them.
 */
const recordProofsTx = async (
  tx: Pick<Transaction, "update">,
  replacements: readonly SettledDecisionReplacement[],
): Promise<void> => {
  const { relation, column } = incomingRows({
    alias: "proof",
    columns: PROOF_COLUMNS,
    rows: replacements.map(({ row, proof }) => ({
      id: row.id,
      parsedSourceHash: proof.parsedSourceHash ?? null,
      parsedSourceHashVersion: proof.parsedSourceHashVersion ?? null,
      parsedSourceRawS3Key: proof.parsedSourceRawS3Key ?? null,
      sharedTextRuleEpoch: proof.sharedTextRuleEpoch ?? null,
      sharedTextRuleVersions: proof.sharedTextRuleVersions ?? null,
      sharedTextRuleEvidence: proof.sharedTextRuleEvidence ?? null,
    })),
  });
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
    .where(and(write.setWhere, eq(caseLawDecisions.id, column("id"))));
};

/**
 * Replace stored decisions settled, in the caller's exclusive graph
 * transaction, which holds their rows with their neighbours'
 * (`lockCaseLawDecisionRowsForRemoval`): the document and every column its
 * parser wrote, the identifiers and judges that differ, the anchors the
 * old document held, the desired states and the parse proof. What others
 * hold on to stays: the row's id, old links, the citations and links into it,
 * and identifiers declared by anyone but this source.
 *
 * A new document is staged under an active reservation for its stored id;
 * the claim, the new pack references and the end of the reservation commit
 * with the row, and the old pack's references go with them. A document whose
 * stored files are the new ones keeps them and their references.
 * `writeDecisionResolution` reads what citations resolve on before and after
 * the whole chunk and reopens only what moved.
 *
 * Anything but `replaced` leaves work half done: the caller aborts its
 * transaction.
 *
 * Citations and reviews are not written: the caller admits only
 * jurisdictions whose citations are annotations of the document, and
 * observations that state no review.
 */
export const replaceSettledDecisions = async ({
  tx,
  sourceId,
  projectionLock,
  replacements,
  mode,
  signal,
}: {
  tx: CitationGraphTransaction<Transaction, "exclusive">;
  /** The source every row belongs to. */
  sourceId: SafeId<"caseLawSource">;
  /** That source's projection lock, or null when no projection is active. */
  projectionLock: ActiveCorpusProjectionSourceLock | null;
  replacements: readonly SettledDecisionReplacement[];
  mode: CorpusStorageMode;
  signal?: AbortSignal;
}): Promise<ReplaceSettledDecisionsResult> => {
  if (replacements.some(({ row }) => row.sourceId !== sourceId)) {
    panic("A replacement chunk names a decision of another source");
  }
  const ordered = replacements.toSorted((left, right) =>
    left.row.id < right.row.id ? -1 : 1,
  );
  const decisionIds = ordered.map(({ row }) => row.id);
  if (new Set(decisionIds).size !== decisionIds.length) {
    panic("A replacement chunk names a decision twice");
  }
  if (ordered.length === 0) {
    return { type: "replaced" };
  }
  const claims = ordered.flatMap(({ row, corpus }) =>
    corpus.type === "staged"
      ? [
          {
            decisionId: row.id,
            intentId: corpus.staged.intentId,
            written: corpus.staged.written,
          },
        ]
      : [],
  );
  const claimed = await claimStagedCaseLawCorpusUploadsTx(tx, claims);
  if (claimed.size !== claims.length) {
    return {
      type: "reservations-lapsed",
      decisions: claims.length - claimed.size,
    };
  }
  const { value: moved } = await writeDecisionResolution(
    tx,
    decisionIds,
    async (rowTx) => {
      const written = await replaceRowsTx(rowTx, {
        sourceId,
        replacements: ordered,
        mode,
      });
      const missed = decisionIds.filter((id) => !written.has(id));
      if (missed.length > 0) {
        return { value: missed, written };
      }
      await settleClaimedCaseLawCorpusUploadsTx(rowTx, claims);
      await refreshIdentifiersOfHostsTx(
        rowTx,
        ordered.flatMap(({ row, identifiers }) =>
          identifiers === null ? [] : [{ decisionId: row.id, identifiers }],
        ),
      );
      await replaceJudgesTx(rowTx, ordered);
      return { value: missed, written };
    },
    // Settling a citation here could lock the decision it moves to, which the
    // page's ordered lock does not hold; the walk decides them instead.
    { holderReopen: "keep-links" },
  );
  if (moved.length > 0) {
    return { type: "rows-moved", decisionIds: moved };
  }
  await writeDecisionAnchorMovesTx(
    tx,
    ordered.flatMap(({ anchorMove }) =>
      anchorMove === null ? [] : [anchorMove],
    ),
  );
  await extendWrittenDecisions(
    tx,
    ordered.map((replacement) => ({
      decisionId: replacement.row.id,
      payload: {
        text: replacement.payload.fulltext,
        sections: replacement.payload.sections,
        ast: replacement.payload.documentAst,
        contentHash: documentOf(replacement).written.contentHash,
      },
    })),
    signal,
  );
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
  await recordProofsTx(tx, ordered);
  return { type: "replaced" };
};
