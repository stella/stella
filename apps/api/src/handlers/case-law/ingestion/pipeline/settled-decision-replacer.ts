import { panic } from "better-result";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";

import type { DecisionJudgeInput } from "@stll/case-law-ingestion-core/ingestion-types";
import { SHARED_TEXT_RULE_CURRENT_EPOCH } from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import type { ReplacedBlockAnchor } from "@stll/legal-ast/anchor-redirects";
import {
  CitationDocument,
  isDocumentAstInAnyBlockOrder,
} from "@stll/legal-ast/document-ast";

import { storedDecisionSharedTextRuleEpoch } from "@/api/db/case-law-parsed-input-state";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { refreshHostDecisionIdentifiersTx } from "@/api/handlers/case-law/decision-identifier-claims-persistence";
import {
  type DecisionDocketColumns,
  decisionDocketColumns,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import type { NewDecisionRowColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-columns";
import {
  settledDecisionColumns,
  type SettledDecisionProof,
  type SettledDecisionRow,
} from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import { storedObservationPrecedes } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { replaceDecisionJudges } from "@/api/handlers/case-law/judges/decision-judges";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { writeDecisionAnchorRedirectsTx } from "@/api/lib/case-law/decision-anchor-redirects";
import {
  type DecisionResolutionWriteTransaction,
  writeDecisionResolution,
} from "@/api/lib/case-law/decision-resolution-write";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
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
    sourceObservationOrder: bigint;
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
  /** Its anchors, or null when the new document is the stored one. */
  replacedAnchors: readonly ReplacedBlockAnchor[] | null;
  /** The identifiers the observation states, or null when they are stored. */
  identifiers:
    | Parameters<typeof refreshHostDecisionIdentifiersTx>[1]["identifiers"]
    | null;
  /** The judges it states, or null when they are stored or it states none. */
  judges: readonly DecisionJudgeInput[] | null;
};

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
 * Replace one row if it is still the settled, published one the replacement
 * was planned against and no newer reading wrote it. A column the
 * observation has no value for is written null, never left as it was. The
 * mirror stays settled, which the fence requires, and the row keeps its
 * projection epoch, which its reconciliation moves.
 */
const replaceRowTx = async (
  tx: ReplacingTransaction,
  replacement: SettledDecisionReplacement,
  mode: CorpusStorageMode,
): Promise<boolean> => {
  const { row, payload, storedContentHash, contentChanged } = replacement;
  const { written, fulltextBytes } = documentOf(replacement);
  const { extractionWarnings = [] } = row;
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
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  const updated = await tx
    .update(caseLawDecisions)
    .set({
      ...decisionDocketColumns(row),
      ...({
        sheetNumber: row.sheetNumber ?? null,
        ecli: row.ecli ?? null,
        court: row.court,
        courtId: row.courtId ?? null,
        country: row.country,
        language: row.language,
        languageGroupKey: row.languageGroupKey,
        decisionDate: row.decisionDate ?? null,
        decisionType: row.decisionType ?? null,
        sourceUrl: row.sourceUrl ?? null,
        documentUrl: row.documentUrl ?? null,
        metadata: row.metadata,
        parserVersion: row.parserVersion,
        citationExtractionVersion: row.citationExtractionVersion,
        sourceRawContentType: row.sourceRawContentType ?? null,
        sourceRawPartPresence: row.sourceRawPartPresence ?? null,
        sourceHash: row.sourceHash,
        sourceHashVersion: row.sourceHashVersion,
        sourceObservationHash: row.sourceObservationHash,
        fulltext: settled.fulltext,
        sections: settled.sections,
        documentAst: settled.documentAst,
      } satisfies Record<ReplacedColumn, unknown>),
      extractionWarnings,
      sourceRaw: null,
      sourceRawS3Key: row.sourceRawS3Key,
      sourceObservedAt: row.sourceObservedAt,
      sourceObservationOrder: row.sourceObservationOrder,
      textS3Key: settled.textS3Key,
      normalizedS3Key: settled.normalizedS3Key,
      astS3Key: settled.astS3Key,
      contentHash: settled.contentHash,
      fulltextBytes,
      // As the online refresh: a row reads as modified only when what it
      // says changed, not when a newer parser read the same.
      updatedAt: contentChanged
        ? sql`now()`
        : sql`${caseLawDecisions.updatedAt}`,
    })
    .where(
      and(
        eq(caseLawDecisions.id, row.id),
        eq(caseLawDecisions.sourceId, row.sourceId),
        eq(caseLawDecisions.sourceDocumentId, row.sourceDocumentId),
        isNull(caseLawDecisions.redactedAt),
        isNull(caseLawDecisions.textWithdrawnAt),
        isNull(caseLawDecisions.retiredAt),
        eq(
          caseLawDecisions.corpusMirrorStatus,
          CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
        ),
        sql`${caseLawDecisions.contentHash} IS NOT DISTINCT FROM ${storedContentHash}`,
        or(
          isNull(caseLawDecisions.parserVersion),
          lte(caseLawDecisions.parserVersion, row.parserVersion),
        ),
        lte(
          storedDecisionSharedTextRuleEpoch(
            caseLawDecisions.sharedTextRuleEpoch,
          ),
          SHARED_TEXT_RULE_CURRENT_EPOCH,
        ),
        storedObservationPrecedes({ order: row.sourceObservationOrder }),
      ),
    )
    .returning({ id: caseLawDecisions.id });
  return updated.length === 1;
};

/**
 * Record what the replaced payload was parsed from. The row's mutation
 * trigger clears the proof of a row whose input or payload changed, so a
 * replacement writes it after, as the online refresh does.
 */
const recordProofTx = async (
  tx: Pick<Transaction, "update">,
  { row, proof }: SettledDecisionReplacement,
): Promise<void> => {
  const write = replayWrite(caseLawDecisions, {
    parsedSourceHash: proof.parsedSourceHash,
    parsedSourceHashVersion: proof.parsedSourceHashVersion,
    parsedSourceRawS3Key: proof.parsedSourceRawS3Key,
    sharedTextRuleEpoch: proof.sharedTextRuleEpoch,
    sharedTextRuleVersions: proof.sharedTextRuleVersions,
    sharedTextRuleEvidence: proof.sharedTextRuleEvidence,
    updatedAt: sql`${caseLawDecisions.updatedAt}`,
  });
  // audit: skip — metadata-only public corpus parse proof
  await tx
    .update(caseLawDecisions)
    .set(write.set)
    .where(and(write.setWhere, eq(caseLawDecisions.id, row.id)));
};

/**
 * Replace stored decisions settled, in the caller's exclusive graph
 * transaction, which holds their row locks: the document and every column
 * its parser wrote, the identifiers and judges that differ, the anchors the
 * old document held, the desired states and the parse proof. What others
 * hold on to stays: the row's id and slug, the citations and links into it,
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
      const written = new Set<SafeId<"caseLawDecision">>();
      for (const replacement of ordered) {
        // db-await-in-loop: each row carries its own columns and its own fence.
        if (await replaceRowTx(rowTx, replacement, mode)) {
          written.add(replacement.row.id);
        }
      }
      const missed = decisionIds.filter((id) => !written.has(id));
      if (missed.length > 0) {
        return { value: missed, written };
      }
      await settleClaimedCaseLawCorpusUploadsTx(rowTx, claims);
      for (const { row, identifiers, judges } of ordered) {
        if (identifiers !== null) {
          // db-await-in-loop: the identifier owner reconciles one decision's claims per call.
          await refreshHostDecisionIdentifiersTx(rowTx, {
            decisionId: row.id,
            identifiers,
          });
        }
        if (judges !== null) {
          // db-await-in-loop: the judge owner keys each decision's judges against its court's roster.
          await replaceDecisionJudges(rowTx, { decisionId: row.id, judges });
        }
      }
      return { value: missed, written };
    },
  );
  if (moved.length > 0) {
    return { type: "rows-moved", decisionIds: moved };
  }
  for (const replacement of ordered) {
    const { row, payload, replacedAnchors } = replacement;
    if (
      replacedAnchors !== null &&
      isDocumentAstInAnyBlockOrder(payload.documentAst)
    ) {
      // db-await-in-loop: the redirect owner carries one decision's stored redirects per call.
      await writeDecisionAnchorRedirectsTx(tx, {
        decisionId: row.id,
        replaced: replacedAnchors,
        current: new CitationDocument(payload.documentAst),
      });
    }
    // db-await-in-loop: the write extension contract takes one decision per call, each under its own savepoint and deadline.
    await runDecisionWriteExtension(tx, row.id, {
      payload: {
        text: payload.fulltext,
        sections: payload.sections,
        ast: payload.documentAst,
        contentHash: documentOf(replacement).written.contentHash,
      },
      ...(signal === undefined ? {} : { signal }),
    });
  }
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
  for (const replacement of ordered) {
    // db-await-in-loop: each decision's proof names its own raw object.
    await recordProofTx(tx, replacement);
  }
  return { type: "replaced" };
};
