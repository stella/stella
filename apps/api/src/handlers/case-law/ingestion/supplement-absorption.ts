import { panic, Result } from "better-result";
/**
 * Take a supplement's standalone decision row out of the corpus once its
 * judgment holds it.
 *
 * A supplement is stored as a decision of its own while no judgment matches
 * it (so its text stays readable), and every row SAOS reasons were stored as
 * before supplements existed is one too. When the judgment composes the
 * supplement, that row is the same text standing beside it: a second search
 * hit, a second holder of the judgment's docket that leaves citations of the
 * judgment ambiguous, and a second copy of every citation the reasons make.
 *
 * The row is absorbed rather than deleted. Deleting a decision cascades into
 * rows this worker cannot see, a workspace's links to the decision among
 * them, so the row keeps its id and publisher identity and loses what makes
 * it a decision: its document (withdrawn through the corpus stores), its
 * citations, its identifiers and docket key (so the resolver no longer
 * weighs it as a holder), its judges, and its publication (it carries the
 * unpublished marker every public read excludes). The metadata names the
 * judgment it was absorbed into.
 *
 * Its raw prefix goes too: the payload is the supplement's, which the
 * judgment now owns (`rehomeSupplementRaw`), and nothing names the row's
 * own copy once its pointer is cleared.
 *
 * Idempotent and re-entrant: an absorbed row absorbs to itself, and a run
 * that stopped between the withdrawal and the row write finishes on the
 * next call. The mark that withdraws the row records the absorption's hold
 * in its own transaction (`withdrawal-hold-store.ts`); a hold still pending
 * because a run stopped is worked by its own retry
 * (`supplement-absorption-retry.ts`).
 * Should the supplement lose its judgment again, the supplement's next
 * ingest writes the row as a decision and every one of these reverts.
 */
import { and, eq, isNull, ne } from "drizzle-orm";

import type { DecisionSupplementKind } from "@stll/case-law-ingestion-core/decision-supplement-kind";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawCitations,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSupplements,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { observationStillOwns } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { replaceDecisionJudges } from "@/api/handlers/case-law/judges/decision-judges";
import {
  DOCUMENT_REMOVAL,
  withdrawOwnedCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import type { OwnsWithdrawnRow } from "@/api/handlers/case-law/withdraw-document";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  decisionAbsorptionSql,
  metadataWithDecisionAbsorption,
  readDecisionAbsorption,
} from "@/api/lib/case-law/decision-absorption";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import type { DatabaseError } from "@/api/lib/errors/tagged-errors";
import {
  movedPackDecisionIds,
  packPointerChange,
  recordCorpusPackRefsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import {
  classifyCaseLawRawKey,
  copyRawObject,
  deleteRawKeys,
  eraseRawDocument,
  isRawCopyTargetMismatch,
  isUnmovableRawObjectError,
  openRawSourceWriteWindow,
  RAW_KEY_OWNERSHIP,
  RAW_SOURCE_FAMILY,
  rawDocumentPayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import type { RawObjectCopyFailure } from "@/api/lib/legal-search/raw-source-storage";
import {
  WITHDRAWAL_HOLD_OWNER,
  WITHDRAWAL_HOLD_STATE,
} from "@/api/lib/legal-search/withdrawal-hold-state";
import {
  markAbsorptionHoldAbsorbedTx,
  readAbsorptionHoldTx,
  recordWithdrawalHoldTx,
  releaseOtherAbsorptionHoldsTx,
} from "@/api/lib/legal-search/withdrawal-hold-store";
import type { WithdrawalHoldOwnerRef } from "@/api/lib/legal-search/withdrawal-hold-store";
import { headS3ObjectWithSignal } from "@/api/lib/s3";

/** Bound on the object-storage calls one supplement's raw move makes. */
const SUPPLEMENT_RAW_IO_TIMEOUT_MS = 60_000;

const SHA256_HEX = /^[0-9a-f]{64}$/u;

type RehomeSupplementRawOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  sourceDocumentId: string;
  judgmentId: SafeId<"caseLawDecision">;
};

/**
 * Put a merged supplement's stored payload under the judgment that holds it,
 * so the judgment's erasure reaches it by the judgment's own prefix.
 *
 * The object is copied under the same digest, the row's pointer moves
 * compare-and-set on the key it was read with, and a copy an earlier
 * judgment held is deleted: a correction that moved the supplement leaves
 * nothing of it under its former owner. A copy under the supplement's own
 * standalone row is removed with that row's absorption, and one in the
 * source-wide older layout is shared and left to the legacy sweep. A packed
 * address stays on the supplement so erasure can tombstone it with that row.
 * An absent standalone object leaves the pointer clear until the next observation.
 * Other bytes already at the new address are a failure: the pointer stays, and
 * so does the copy it names.
 */
export const rehomeSupplementRaw = async ({
  scopedDb,
  sourceId,
  sourceDocumentId,
  judgmentId,
}: RehomeSupplementRawOptions): Promise<Result<void, RawObjectCopyFailure>> => {
  // Opened before the read that proves the judgment live; see
  // `openRawSourceWriteWindow`.
  const window = openRawSourceWriteWindow();
  const read = await scopedDb(async (tx) => ({
    pointer: (
      await tx
        .select({
          key: caseLawDecisionSupplements.sourceRawS3Key,
          contentType: caseLawDecisionSupplements.sourceRawContentType,
        })
        .from(caseLawDecisionSupplements)
        .where(
          and(
            eq(caseLawDecisionSupplements.sourceId, sourceId),
            eq(caseLawDecisionSupplements.sourceDocumentId, sourceDocumentId),
            eq(caseLawDecisionSupplements.decisionId, judgmentId),
          ),
        )
        .limit(1)
    ).at(0),
    judgmentLive:
      (
        await tx
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.id, judgmentId),
              isNull(caseLawDecisions.redactedAt),
            ),
          )
          .limit(1)
      ).length > 0,
    standaloneId: (
      await tx
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            eq(caseLawDecisions.sourceDocumentId, sourceDocumentId),
            ne(caseLawDecisions.id, judgmentId),
          ),
        )
        .limit(1)
    ).at(0)?.id,
  }));
  const from = read.pointer?.key ?? null;
  if (from === null || !read.judgmentLive) {
    return Result.ok(undefined);
  }
  const owner = {
    family: RAW_SOURCE_FAMILY.CASE_LAW,
    sourceId,
    documentId: judgmentId,
  } as const;
  const ownership = classifyCaseLawRawKey(from, owner);
  if (
    ownership === RAW_KEY_OWNERSHIP.OWN ||
    ownership === RAW_KEY_OWNERSHIP.PACKED
  ) {
    return Result.ok(undefined);
  }
  const signal = AbortSignal.timeout(SUPPLEMENT_RAW_IO_TIMEOUT_MS);
  const movePointer = async (to: string | null): Promise<void> => {
    await scopedDb(async (tx) => {
      // audit: skip — storage-layout maintenance; the supplement is unchanged
      const write = replayWrite(
        caseLawDecisionSupplements,
        {
          sourceRawS3Key: to,
          sourceRawContentType: to === null ? null : read.pointer?.contentType,
        },
        {
          modifiedAt: {
            column: caseLawDecisionSupplements.updatedAt,
            value: new Date(),
          },
        },
      );
      await tx
        .update(caseLawDecisionSupplements)
        .set(write.set)
        .where(
          and(
            write.setWhere,
            and(
              eq(caseLawDecisionSupplements.sourceId, sourceId),
              eq(caseLawDecisionSupplements.sourceDocumentId, sourceDocumentId),
              eq(caseLawDecisionSupplements.sourceRawS3Key, from),
            ),
          ),
        );
    });
  };
  const digest = from.slice(from.lastIndexOf("/") + 1);
  const head = SHA256_HEX.test(digest)
    ? await headS3ObjectWithSignal(from, signal)
    : null;
  const byteLength = head?.contentLength ?? null;
  if (byteLength === null) {
    await movePointer(null);
    return Result.ok(undefined);
  }
  const to = rawDocumentPayloadKey(owner, digest);
  const copied = await copyRawObject({
    copy: {
      fromKey: from,
      ref: {
        location: to,
        sha256: digest,
        contentType:
          read.pointer?.contentType ??
          head?.contentType ??
          "application/octet-stream",
        byteLength,
      },
    },
    owner,
    window,
    signal,
  });
  if (Result.isError(copied)) {
    if (
      !isUnmovableRawObjectError(copied.error) ||
      isRawCopyTargetMismatch(copied.error)
    ) {
      return copied;
    }
    await movePointer(null);
    return Result.ok(undefined);
  }
  await movePointer(to);
  const formerJudgmentCopy =
    from.startsWith(
      `${RAW_SOURCE_FAMILY.CASE_LAW}/raw/${sourceId}/documents/`,
    ) &&
    (read.standaloneId === undefined ||
      classifyCaseLawRawKey(from, {
        sourceId,
        documentId: read.standaloneId,
      }) !== RAW_KEY_OWNERSHIP.OWN);
  if (formerJudgmentCopy) {
    await deleteRawKeys([from], signal);
  }
  return Result.ok(undefined);
};

/** Module-private, so only this module constructs an `AbsorptionWithdrawalEnd`. */
const ABSORPTION_WITHDRAWAL: unique symbol = Symbol("absorptionWithdrawalEnd");

/**
 * Lets the documented revert of an absorbed row (the supplement written as a
 * decision of its own again, `keepSupplementStandalone`) end the withdrawal
 * an absorption holds on that row and no other: the instant its hold names
 * (`OwnWithdrawalEnd` in pipeline/types.ts).
 */
export type AbsorptionWithdrawalEnd = {
  readonly [ABSORPTION_WITHDRAWAL]: true;
  readonly decisionId: SafeId<"caseLawDecision">;
  readonly since: TimestampCasToken;
  readonly owner: WithdrawalHoldOwnerRef;
};

/**
 * The end of the withdrawal an absorption holds on this row, read from the
 * absorption's own hold at the instant the row is withdrawn at; none when no
 * absorption holds it there.
 */
export const absorptionWithdrawalEnd = async (
  scopedDb: ScopedDb,
  rowId: SafeId<"caseLawDecision">,
): Promise<AbsorptionWithdrawalEnd | undefined> => {
  const hold = await scopedDb(
    async (tx) => await readAbsorptionHoldTx(tx, rowId),
  );
  return hold === undefined
    ? undefined
    : {
        [ABSORPTION_WITHDRAWAL]: true,
        decisionId: rowId,
        since: hold.since,
        owner: {
          ownerKind: hold.ownerKind,
          ownerDecisionId: hold.ownerDecisionId,
        },
      };
};

/**
 * How many times an absorption marks the row again when the emptying finds
 * it changed after the mark, before it leaves the row to its hold's retry.
 */
const ABSORPTION_WITHDRAWAL_ATTEMPTS = 3;

export type AbsorbStandaloneSupplementRowOutcome =
  /** No decision row carries the supplement's id: nothing stands beside it. */
  | { type: "absent" }
  /** The row is absorbed into the judgment, now or by an earlier call. */
  | { type: "absorbed"; decisionId: SafeId<"caseLawDecision"> }
  /** A redaction is a takedown and stays exactly as it is. */
  | { type: "redacted"; decisionId: SafeId<"caseLawDecision"> }
  /** A later observation wrote the row; that observation settles it. */
  | { type: "superseded"; decisionId: SafeId<"caseLawDecision"> }
  /** A corpus object outlived its delete; the row keeps its document. */
  | { type: "withdraw-incomplete"; decisionId: SafeId<"caseLawDecision"> }
  /** A raw object outlived its delete; the row keeps its raw pointer. */
  | {
      type: "raw-incomplete";
      decisionId: SafeId<"caseLawDecision">;
      error: unknown;
    };

type AbsorbStandaloneSupplementRowOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  kind: DecisionSupplementKind;
  sourceDocumentId: string;
  judgmentId: SafeId<"caseLawDecision">;
  /**
   * The source observation the absorption writes as. The row's publisher
   * hash is part of what it clears, and every write of that hash advances
   * the row's observation order.
   */
  observationOrder: bigint;
  /** Test seam; production withdraws through the corpus stores. */
  withdraw?: typeof withdrawOwnedCaseLawDecisionDocument;
  eraseRaw?: typeof eraseRawDocument;
};

type AbsorptionWithdrawal =
  | { type: "withdrawn"; since: TimestampCasToken }
  | Extract<
      AbsorbStandaloneSupplementRowOutcome,
      { type: "absent" | "superseded" | "withdraw-incomplete" }
    >;

/**
 * The absorption's claim to the row: its observation still owns it. Asked in
 * the mark's own transaction under the row lock (`OwnsWithdrawnRow`), so a
 * later observation cannot take the row over between this read and the mark.
 */
const absorptionOwnsRow =
  (
    rowId: SafeId<"caseLawDecision">,
    observationOrder: bigint,
  ): OwnsWithdrawnRow =>
  async (tx) => {
    const owner = (
      await tx
        .select({
          sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, rowId))
        .limit(1)
    ).at(0);
    return owner !== undefined && observationStillOwns(owner, observationOrder);
  };

/**
 * Withdraw the row's document from the absorption's mark, marking again when
 * the emptying finds the row changed after the mark, as the erasure does
 * (`supplement-erasure.ts`). Each mark asks the absorption's claim to the row
 * in its own transaction: a later observation that took the row over refuses
 * it and ends the attempts (`superseded`), with nothing that mark would have
 * written. The
 * attempt limit leaves the row standing (`withdraw-incomplete`), withdrawn
 * under the absorption's hold, which its retry works: only an absorption's
 * revert ends it.
 */
const withdrawFromAbsorptionMark = async ({
  rowId,
  judgmentId,
  reason,
  observationOrder,
  scopedDb,
  withdraw,
}: {
  rowId: SafeId<"caseLawDecision">;
  judgmentId: SafeId<"caseLawDecision">;
  reason: string;
  observationOrder: bigint;
  scopedDb: ScopedDb;
  withdraw: typeof withdrawOwnedCaseLawDecisionDocument;
}): Promise<Result<AbsorptionWithdrawal, DatabaseError>> => {
  const ownsRow = absorptionOwnsRow(rowId, observationOrder);
  for (
    let attempt = 1;
    attempt <= ABSORPTION_WITHDRAWAL_ATTEMPTS;
    attempt += 1
  ) {
    const marked: { since: TimestampCasToken | null } = { since: null };
    const withdrawn = await withdraw({
      decisionId: rowId,
      removal: DOCUMENT_REMOVAL.SUPPLEMENT_ABSORBED,
      reason,
      scopedDb,
      ownsRow,
      recordMark: async (tx, { since }) => {
        await recordWithdrawalHoldTx(tx, {
          key: {
            decisionId: rowId,
            ownerKind: WITHDRAWAL_HOLD_OWNER.ABSORPTION,
            ownerDecisionId: judgmentId,
          },
          since,
          state: WITHDRAWAL_HOLD_STATE.PENDING,
          now: new Date(),
        });
        marked.since = since;
      },
    });
    if (Result.isError(withdrawn)) {
      return withdrawn;
    }
    switch (withdrawn.value.type) {
      case "not-found":
        return Result.ok({ type: "absent" });
      case "refused":
        return Result.ok({ type: "superseded", decisionId: rowId });
      case "corpus-objects-remain":
        return Result.ok({ type: "withdraw-incomplete", decisionId: rowId });
      case "superseded":
        continue;
      case "withdrawn":
        return marked.since === null
          ? panic("A withdrawal from publication returned without its mark")
          : Result.ok({ type: "withdrawn", since: marked.since });
      default: {
        withdrawn.value satisfies never;
        return panic(
          `Unhandled withdrawal: ${JSON.stringify(withdrawn.value)}`,
        );
      }
    }
  }
  return Result.ok({ type: "withdraw-incomplete", decisionId: rowId });
};

/**
 * The absorbed row's own writes: it leaves its docket and identities, keeps
 * no judges or publisher hash, and records the judgment it went into.
 */
const absorbDecisionRowTx = async (
  tx: DecisionResolutionWriteTransaction<
    ExclusiveCitationGraphTransaction<Transaction>
  >,
  {
    decisionId,
    judgmentId,
    kind,
    sourceDocumentId,
    observationOrder,
  }: {
    decisionId: SafeId<"caseLawDecision">;
    judgmentId: SafeId<"caseLawDecision">;
    kind: DecisionSupplementKind;
    sourceDocumentId: string;
    observationOrder: bigint;
  },
): Promise<void> => {
  // audit: skip — background case-law ingestion; public case-law data
  await tx
    .delete(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, decisionId));
  await replaceDecisionJudges(tx, { decisionId, judges: [] });
  const write = replayWrite(
    caseLawDecisions,
    {
      citationKey: null,
      docketFamilyKey: null,
      sourceHash: null,
      sourceObservationOrder: observationOrder,
      sourceRawS3Key: null,
      sourceRawContentType: null,
      metadata: metadataWithDecisionAbsorption(
        metadataMarkedListingOnly(caseLawDecisions.metadata),
        { decisionId: judgmentId, kind, sourceDocumentId },
      ),
    },
    {
      modifiedAt: { column: caseLawDecisions.updatedAt, value: new Date() },
    },
  );
  const updated = await tx
    .update(caseLawDecisions)
    .set(write.set)
    .where(and(write.setWhere, eq(caseLawDecisions.id, decisionId)))
    .returning(packPointerChange);
  await recordCorpusPackRefsTx(tx, movedPackDecisionIds(updated));
};

export const absorbStandaloneSupplementRow = async ({
  scopedDb,
  sourceId,
  kind,
  sourceDocumentId,
  judgmentId,
  observationOrder,
  withdraw = withdrawOwnedCaseLawDecisionDocument,
  eraseRaw = eraseRawDocument,
}: AbsorbStandaloneSupplementRowOptions): Promise<
  Result<AbsorbStandaloneSupplementRowOutcome, DatabaseError>
> => {
  const row = (
    await scopedDb((tx) =>
      tx
        .select({
          id: caseLawDecisions.id,
          redactedAt: caseLawDecisions.redactedAt,
          absorption: decisionAbsorptionSql(caseLawDecisions.metadata),
          contentHash: caseLawDecisions.contentHash,
          citationKey: caseLawDecisions.citationKey,
          sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
          sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
        })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            eq(caseLawDecisions.sourceDocumentId, sourceDocumentId),
            ne(caseLawDecisions.id, judgmentId),
          ),
        )
        .limit(1),
    )
  ).at(0);
  if (row === undefined) {
    return Result.ok({ type: "absent" });
  }
  if (row.redactedAt !== null) {
    return Result.ok({ type: "redacted", decisionId: row.id });
  }
  if (
    readDecisionAbsorption(row.absorption)?.decisionId === judgmentId &&
    row.contentHash === null &&
    row.citationKey === null &&
    row.sourceRawS3Key === null
  ) {
    return Result.ok({ type: "absorbed", decisionId: row.id });
  }
  if (!observationStillOwns(row, observationOrder)) {
    return Result.ok({ type: "superseded", decisionId: row.id });
  }

  const withdrawn = await withdrawFromAbsorptionMark({
    rowId: row.id,
    judgmentId,
    reason: `${kind} ${sourceDocumentId} absorbed into decision ${judgmentId}`,
    observationOrder,
    scopedDb,
    withdraw,
  });
  if (Result.isError(withdrawn)) {
    return withdrawn;
  }
  if (withdrawn.value.type !== "withdrawn") {
    return Result.ok(withdrawn.value);
  }
  const { since } = withdrawn.value;

  // Deleted before the pointer is cleared, so a run that stops between the
  // two finds the pointer and deletes again.
  const rawErased = await Result.tryPromise({
    try: async () =>
      await eraseRaw({
        family: RAW_SOURCE_FAMILY.CASE_LAW,
        sourceId,
        documentId: row.id,
        signal: AbortSignal.timeout(SUPPLEMENT_RAW_IO_TIMEOUT_MS),
      }),
    catch: (cause) => cause,
  });
  const rawError = ((): unknown => {
    if (Result.isError(rawErased)) {
      return rawErased.error;
    }
    return Result.isError(rawErased.value) ? rawErased.value.error : null;
  })();
  if (rawError !== null) {
    return Result.ok({
      type: "raw-incomplete",
      decisionId: row.id,
      error: rawError,
    });
  }

  const written = await runExclusiveCitationGraphTransaction(
    scopedDb,
    async (tx) => {
      // The row leaves publication: its neighbours are locked with it.
      await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds: [row.id] });
      const locked = (
        await tx
          .select({
            citationKey: caseLawDecisions.citationKey,
            sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, row.id))
          .limit(1)
      ).at(0);
      if (locked === undefined) {
        return "written";
      }
      // The row is locked above, so this read is the mark the write lands on.
      const mark = (
        await tx
          .select({
            withdrawn: timestampCasToken(caseLawDecisions.textWithdrawnAt),
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, row.id))
          .limit(1)
      ).at(0);
      // The absorption completes only over the mark its hold names.
      if (
        !observationStillOwns(locked, observationOrder) ||
        mark?.withdrawn !== since
      ) {
        return "superseded";
      }
      // audit: skip — background case-law ingestion; public case-law data
      await tx
        .delete(caseLawCitations)
        .where(eq(caseLawCitations.citingDecisionId, row.id));
      // The row leaves its docket and identities under its resolution write,
      // which decides again what pointed here and what the docket's other
      // holders now answer alone; the rest wait, hidden, for the host reopen
      // drain.
      await writeDecisionResolution(
        tx,
        [row.id],
        async (rowTx) => {
          await absorbDecisionRowTx(rowTx, {
            decisionId: row.id,
            judgmentId,
            kind,
            sourceDocumentId,
            observationOrder,
          });
          return { value: undefined, written: writtenDecisions([row]) };
        },
        { reopenReason: "supplement-absorbed" },
      );
      // The hold is the record the revert reads; an absorption into another
      // judgment the supplement left holds the row no longer.
      const hold = {
        decisionId: row.id,
        ownerKind: WITHDRAWAL_HOLD_OWNER.ABSORPTION,
        ownerDecisionId: judgmentId,
      };
      await markAbsorptionHoldAbsorbedTx(tx, hold);
      await releaseOtherAbsorptionHoldsTx(tx, hold);
      return "written";
    },
  );
  if (written === "superseded") {
    return Result.ok({ type: "superseded", decisionId: row.id });
  }
  return Result.ok({ type: "absorbed", decisionId: row.id });
};
