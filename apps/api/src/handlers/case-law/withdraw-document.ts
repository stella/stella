import { panic, Result } from "better-result";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
/**
 * Take back the document a decision holds, without tombstoning the row.
 *
 * Separate from `erasure.ts` on purpose. A redaction is a takedown: it
 * marks the row erased for good, and every later pass — the replay
 * included — steps over it. This takes only the document: the row keeps
 * its identity and metadata, and after a parse outcome a parser fix may
 * still turn its stored payload into a document again (`DOCUMENT_REMOVAL`).
 * So here the row gives its corpus objects up and the holds on them are
 * recorded in one commit, and only then are they deleted: a row that takes a
 * document again never names an object on its way out.
 */

import { chunk } from "@stll/concurrency/chunk";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransactionAfter,
} from "@/api/lib/case-law/citation-graph-transaction";
import { readDecisionIdsWithRetiredTx } from "@/api/lib/case-law/decision-alias";
import { writeDecisionResolution } from "@/api/lib/case-law/decision-resolution-write";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import { withdrawCaseLawTextCopiesTx } from "@/api/lib/case-law/dropped-copies";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { clearRereadPriorStateForDecisionsTx } from "@/api/lib/case-law/reread-store";
import {
  lockCaseLawDecisionRows,
  lockCaseLawDecisionRowsForRemoval,
} from "@/api/lib/db/aggregate-lock";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { cancelCaseLawCorpusUploadIntents } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { removeDecisionFromIndex } from "@/api/lib/legal-search/case-law-search-index";
import {
  CorpusObjectNotDeletedError,
  isHoldableCorpusAddress,
  lockCorpusAddressesTx,
  recordCorpusAddressHoldsTx,
  sendRecordedCorpusDeletes,
} from "@/api/lib/legal-search/corpus-address-holds";
import { recordCorpusWithdrawalAuditEvent } from "@/api/lib/legal-search/corpus-index-job-audit";
import {
  lockActiveCorpusProjectionSourceTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { TRIMMED_CORPUS_PAYLOAD_COLUMNS } from "@/api/lib/legal-search/corpus-storage";
import { writeCaseLawWithdrawalTombstonesTx } from "@/api/lib/legal-search/corpus-tombstones";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

import { lockRemovalProjectionSubjectsTx } from "./erasure";
import { clearMarkedDecisionTx, REMOVAL_PAGE } from "./removal-stores";

/**
 * Why a decision's document leaves its row. Named apart on purpose: only
 * the first two withdraw the document from publication, and only those set
 * `text_withdrawn_at`, which only the end its own owner builds may clear
 * (`OwnWithdrawalEnd` in pipeline/types.ts).
 *
 * - `supplement-erased`: a supplement composed into the decision was
 *   erased (`supplement-erasure.ts`), so the document that composed it is
 *   withdrawn from publication.
 * - `supplement-absorbed`: a standalone supplement joined its judgment
 *   (`supplement-absorption.ts`); its text is published there, not here.
 * - `parse-yielded-no-document`: a replay re-parsed the stored raw and
 *   found no document (`replay.ts`). A parse outcome, not a publication
 *   withdrawal: the column stays clear and the stored raw is kept, so a
 *   later parser fix replays the row and restores what it finds.
 */
export const DOCUMENT_REMOVAL = {
  SUPPLEMENT_ERASED: "supplement-erased",
  SUPPLEMENT_ABSORBED: "supplement-absorbed",
  PARSE_YIELDED_NO_DOCUMENT: "parse-yielded-no-document",
} as const;

export type DocumentRemoval =
  (typeof DOCUMENT_REMOVAL)[keyof typeof DOCUMENT_REMOVAL];

/** Whether the removal withdraws the document from publication. */
const withdrawsFromPublication = (removal: DocumentRemoval): boolean => {
  switch (removal) {
    case DOCUMENT_REMOVAL.SUPPLEMENT_ERASED:
    case DOCUMENT_REMOVAL.SUPPLEMENT_ABSORBED:
      return true;
    case DOCUMENT_REMOVAL.PARSE_YIELDED_NO_DOCUMENT:
      return false;
    default:
      removal satisfies never;
      return panic("Unhandled document removal");
  }
};

type WithdrawalTransaction = Parameters<Parameters<ScopedDb>[0]>[0];

/**
 * The withdrawal from publication a mark leaves the row under, as an exact
 * token: written by this mark (`joined: false`), or the one the row already
 * carried, which this mark joined without moving it (`joined: true`).
 */
type WithdrawalMark = {
  joined: boolean;
  since: TimestampCasToken;
};

type WithdrawInput = {
  decisionId: SafeId<"caseLawDecision">;
  removal: DocumentRemoval;
  /**
   * Runs in the mark's own transaction: the owner records its hold on the
   * row there (`withdrawal-hold-store.ts`), so no mark exists that no hold
   * names.
   */
  recordMark?:
    | ((
        tx: WithdrawalTransaction,
        mark: WithdrawalMark,
      ) => Promise<void> | void)
    | undefined;
  /**
   * Why the document is being taken back, recorded verbatim on the audit
   * row. The caller states it because only the caller knows: the row
   * itself cannot say what its payload re-parsed to.
   */
  reason: string;
  scopedDb: ScopedDb;
  /** Test seam; production asks the corpus bucket to delete them. */
  sendDeletes?: typeof sendRecordedCorpusDeletes;
};

/**
 * The owner's claim to the row, asked in the mark's own transaction under the
 * row lock and before the mark: no write can move the row between this read
 * and the mark, so a claim that holds here still holds when the mark commits.
 * `false` refuses the mark, and nothing is marked or held.
 */
export type OwnsWithdrawnRow = (tx: WithdrawalTransaction) => Promise<boolean>;

/** What a mark admission decides: `null` admits the mark. */
type MarkAdmission<Refused> = (
  tx: WithdrawalTransaction,
) => Promise<Refused | null>;

const admitEveryMark: MarkAdmission<never> = async () =>
  await Promise.resolve(null);

/** The owner's claim to the row had ended at the mark; nothing was written. */
type MarkRefused = { type: "refused" };

export type WithdrawCaseLawDecisionDocumentOutcome =
  | { type: "not-found" }
  /**
   * The row keeps its identity and metadata and names no document. A corpus
   * object the store has not deleted yet is held until it is gone
   * (`corpus-address-holds.ts`); nothing names it.
   */
  | { type: "withdrawn" }
  /**
   * The row names an object no hold can take, so nothing may delete it and at
   * most the withdrawal mark was written: the row keeps its document (shown
   * to no reader after a withdrawal from publication, still served after a
   * parse outcome).
   */
  | { type: "corpus-objects-remain"; error: unknown }
  /**
   * The row changed between the first step and the emptying: another
   * withdrawal, a write that ended this one, or a settlement that moved its
   * corpus pointers. The emptying wrote nothing and nothing was deleted; a
   * caller that still wants the document gone starts again from the first
   * step.
   */
  | { type: "superseded" };

/** What the writing transaction settled. */
type WithdrawalWrite =
  | { type: "written" }
  /** No such row, or none the projection knows: nothing to withdraw. */
  | { type: "missing" }
  /** The row no longer carries what the first step read; nothing written. */
  | { type: "superseded" }
  /** The fence itself failed, which says nothing about the row. */
  | { type: "lock-failed"; cause: unknown };

type CorpusPointers = {
  textS3Key: string | null;
  normalizedS3Key: string | null;
  astS3Key: string | null;
};

/**
 * What the first step read, and what the emptying requires the row to still
 * carry: the withdrawal it is under, as an exact token (the mark's own
 * instant for a withdrawal from publication, the one read for a parse
 * outcome), and the corpus pointers whose objects this attempt gives up.
 */
type WithdrawalStart = {
  pointers: WithdrawalPointers;
  withdrawn: TimestampCasToken | null;
};

const CORPUS_POINTER_FIELDS = [
  "textS3Key",
  "normalizedS3Key", // gitleaks:allow -- a column name, not a secret
  "astS3Key",
] as const satisfies readonly (keyof CorpusPointers)[];

/** One after the other, each with the limit of one object. */
const DELETES_TIMEOUT_MS =
  CORPUS_POINTER_FIELDS.length * LIMITS.corpusObjectIoTimeoutMs;

const sameCorpusPointers = (a: CorpusPointers, b: CorpusPointers): boolean =>
  CORPUS_POINTER_FIELDS.every((field) => a[field] === b[field]);

/**
 * The whole objects among them. A packed member is denied instead: its pack
 * holds other decisions' payloads.
 */
const standaloneKeys = (pointers: CorpusPointers): string[] =>
  CORPUS_POINTER_FIELDS.flatMap((field) => {
    const address = pointers[field];
    return address !== null && parseCorpusLocation(address).type === "object"
      ? [address]
      : [];
  });

/**
 * Take back a decision's stored document, keeping the decision, for one of
 * the reasons in `DOCUMENT_REMOVAL`.
 *
 * A parse outcome is the case this began with: the row's text is what a
 * parser derived, and a parser fix can decide that what it once derived was
 * never a document — a page the publisher served where a decision would be,
 * say. Re-parsing that row produces no result at all, so the pipeline has
 * nothing to write over it and the text would stand indefinitely.
 *
 * Not a redaction, and deliberately not `redactCaseLawDecision`: a
 * redaction is a tombstone, and a tombstoned row is excluded from every
 * later replay, so the same publisher serving the real document later
 * could never restore it. Here the identity, the metadata and the stored
 * raw payload stay exactly as they are, and only the derived document
 * goes. Nulling the content hash is what the projection reads: its
 * descriptor turns a row with no hash into an erase for every generation.
 *
 * For a withdrawal from publication (`DOCUMENT_REMOVAL`) the first write is
 * the mark `text_withdrawn_at`, committed with its owner's hold and nothing
 * else: every reader asks it
 * (`lib/case-law/decision-text-availability.ts`), so the text is withdrawn
 * from that moment, whatever later step stops. A parse outcome marks
 * nothing: its text is served until the row is emptied, as before.
 *
 * The emptying writes only over the row as the first step read it, the same
 * withdrawal and the same pointers, so a document or a settlement that lands
 * in between is never emptied unread (`superseded`). A document that lands
 * there gives up the copies it replaces itself
 * (`giveUpWithdrawnCorpusCopyTx`), as the next attempt reads only what the
 * row names by then. The emptying commit holds the objects the row stops
 * naming and denies the packed ones, and the deletes are sent after it. A
 * delete that fails, or that its sender never got to, is sent again from its
 * hold, so it changes nothing about the outcome. Deleting first would leave a
 * window where the row names objects that are gone, and a write that finds the
 * same document again in that window keeps the row as it is.
 */
/**
 * A withdrawal starts at its first mark, and a mark on a row that already
 * carries one joins it: the instant never moves while the row is withdrawn.
 * Every owner that holds the row then names the same withdrawal, so an end
 * built by any of them matches it, and no owner's record is orphaned by
 * another's mark.
 */
const firstWithdrawalInstant = sql<Date>`clock_timestamp()`;

/**
 * The withdrawal's first write, before any stored copy is touched and
 * committed with only its owner's hold: from here every reader treats the text as
 * withdrawn, so a withdrawal that stops at any later step is already in
 * force. Returns the mark's instant and the row's corpus pointers, `missing`
 * when there is no such decision, or `refused` when the admission, asked
 * under the row lock before the mark, refuses it: then nothing is written.
 */
const markTextWithdrawn = async <Refused>(
  scopedDb: ScopedDb,
  decisionId: SafeId<"caseLawDecision">,
  recordMark: WithdrawInput["recordMark"],
  admitMark: MarkAdmission<Refused>,
): Promise<Result<StartRead<Refused>, DatabaseError>> => {
  const mark = replayWrite(caseLawDecisions, {
    textWithdrawnAt: firstWithdrawalInstant,
  });
  const marked = await scopedDb(async (tx): Promise<MarkStep<Refused>> => {
    // Held to commit: a joined withdrawal cannot end between this read and
    // the owner's record of it.
    await lockCaseLawDecisionRows({ tx, decisionIds: [decisionId] });
    const row = (
      await tx
        .select({
          previous: timestampCasToken(caseLawDecisions.textWithdrawnAt),
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId))
        .limit(1)
    ).at(0);
    if (row === undefined) {
      return { type: "missing" };
    }
    const refusal = await admitMark(tx);
    if (refusal !== null) {
      return { type: "refused", refusal };
    }
    const since =
      row.previous ??
      // audit: skip — reader fence; the audit row lands with the emptying, so a withdrawal stopped after the mark has the mark as its only record until a later run completes it
      (
        await tx
          .update(caseLawDecisions)
          .set(mark.set)
          .where(
            and(
              mark.setWhere,
              eq(caseLawDecisions.id, decisionId),
              isNull(caseLawDecisions.textWithdrawnAt),
            ),
          )
          .returning({
            since: timestampCasToken(caseLawDecisions.textWithdrawnAt),
          })
      ).at(0)?.since ??
      null;
    // Under the row lock nothing else marks between the read and the write.
    if (since === null) {
      return { type: "contended" };
    }
    await recordMark?.(tx, { joined: row.previous !== null, since });
    const withdrawnIds = await readDecisionIdsWithRetiredTx(tx, decisionId);
    await clearRereadPriorStateForDecisionsTx(tx, {
      decisionIds: withdrawnIds,
      reason: "withdrawn",
    });
    const pointers = await selectCorpusPointers(tx, withdrawnIds);
    return { type: "marked", pointers, since };
  });
  switch (marked.type) {
    case "marked":
      return Result.ok({
        type: "start",
        start: { pointers: marked.pointers, withdrawn: marked.since },
      });
    case "missing":
    case "refused":
      return Result.ok(marked);
    case "contended":
      return Result.err(
        new DatabaseError({
          message: `Another withdrawal of case-law decision ${decisionId} was marked at the same time; retry`,
        }),
      );
    default:
      marked satisfies never;
      return panic("Unhandled withdrawal mark");
  }
};

/** What the mark's transaction did. */
type MarkStep<Refused> =
  | { type: "marked"; pointers: WithdrawalPointers; since: TimestampCasToken }
  | { type: "missing" }
  | { type: "refused"; refusal: Refused }
  | { type: "contended" };

/** Where a withdrawal starts from, or why it does not start. */
type StartRead<Refused> =
  | { type: "start"; start: WithdrawalStart }
  | { type: "missing" }
  | { type: "refused"; refusal: Refused };

/** The row as it stands, for a removal that marks nothing first. */
const readWithdrawalStart = async (
  scopedDb: ScopedDb,
  decisionId: SafeId<"caseLawDecision">,
): Promise<WithdrawalStart | undefined> =>
  await scopedDb(async (tx) => {
    const pointers = await selectCorpusPointers(tx, [decisionId]);
    const decision = pointers.at(0);
    return decision && { pointers, withdrawn: decision.withdrawn };
  });

type WithdrawalPointers = Awaited<ReturnType<typeof selectCorpusPointers>>;

const selectCorpusPointers = async (
  tx: WithdrawalTransaction,
  ids: readonly SafeId<"caseLawDecision">[],
) =>
  await tx
    .select({
      id: caseLawDecisions.id,
      withdrawn: timestampCasToken(caseLawDecisions.textWithdrawnAt),
      textS3Key: caseLawDecisions.textS3Key,
      normalizedS3Key: caseLawDecisions.normalizedS3Key,
      astS3Key: caseLawDecisions.astS3Key,
    })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, ids))
    .orderBy(caseLawDecisions.id)
    .limit(ids.length);

/**
 * The first step: the mark for a withdrawal from publication, which its
 * admission may refuse, and the row as it stands for a parse outcome, which
 * marks nothing and so has nothing to refuse.
 */
const readStart = async <Refused>(
  {
    decisionId,
    removal,
    recordMark,
    scopedDb,
  }: Pick<WithdrawInput, "decisionId" | "removal" | "recordMark" | "scopedDb">,
  admitMark: MarkAdmission<Refused>,
): Promise<Result<StartRead<Refused>, DatabaseError>> => {
  if (withdrawsFromPublication(removal)) {
    return await markTextWithdrawn(scopedDb, decisionId, recordMark, admitMark);
  }
  const start = await readWithdrawalStart(scopedDb, decisionId);
  const read: StartRead<Refused> =
    start === undefined ? { type: "missing" } : { type: "start", start };
  return Result.ok(read);
};

type EmptyRowOptions = {
  decisionId: SafeId<"caseLawDecision">;
  removal: DocumentRemoval;
  /** The row's whole objects, which the same commit puts on hold. */
  objects: readonly string[];
  reason: string;
  scopedDb: ScopedDb;
  start: WithdrawalStart;
};

/**
 * Empty the row over exactly what the first step read, and hold or deny every
 * corpus address it stops naming. The addresses are locked first, as
 * everything that removes one does (`CASE_LAW_CORPUS_LOCK_ORDER`).
 */
const emptyWithdrawnRow = async ({
  decisionId,
  removal,
  objects,
  reason,
  scopedDb,
  start,
}: EmptyRowOptions): Promise<WithdrawalWrite> => {
  const { pointers: snapshot } = start;
  const lockObjects = async (tx: WithdrawalTransaction) =>
    await lockCorpusAddressesTx(tx, objects);
  const emptyRowTx = async (
    tx: ExclusiveCitationGraphTransaction<WithdrawalTransaction>,
  ): Promise<WithdrawalWrite> => {
    const group = withdrawsFromPublication(removal)
      ? await readDecisionIdsWithRetiredTx(tx, decisionId)
      : [decisionId];
    const locked = await lockRemovalProjectionSubjectsTx(
      tx,
      group.toSorted(),
      lockActiveCorpusProjectionSourceTx,
    );
    if (locked.type === "lock-failed") {
      return locked;
    }
    const withdrawnIds = locked.subjects.map(({ subject }) => subject.entityId);
    if (!withdrawnIds.includes(decisionId)) {
      return { type: "missing" };
    }
    await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds: withdrawnIds });
    const current = await selectCorpusPointers(tx, withdrawnIds);
    const decision = current.find((row) => row.id === decisionId);
    if (!decision) {
      return { type: "missing" };
    }
    // The address locks cover only the snapshot. A new member or a
    // settlement on any alias requires taking those locks again.
    if (
      decision.withdrawn !== start.withdrawn ||
      current.length !== snapshot.length ||
      current.some((row, index) => {
        const prior = snapshot.at(index);
        return (
          prior?.id !== row.id ||
          prior.withdrawn !== row.withdrawn ||
          !sameCorpusPointers(row, prior)
        );
      })
    ) {
      return { type: "superseded" };
    }

    if (withdrawsFromPublication(removal)) {
      await writeDecisionResolution(tx, withdrawnIds, async (rowTx) => {
        for (const id of withdrawnIds) {
          // db-await-in-loop: aliases share the canonical withdrawal.
          await clearMarkedDecisionTx(rowTx, id, "withdrawal");
        }
        return { value: undefined, written: new Set(withdrawnIds) };
      });
    }
    const write = replayWrite(caseLawDecisions, {
      corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      ...TRIMMED_CORPUS_PAYLOAD_COLUMNS,
      contentHash: null,
      // Derived from the text, so it goes with it.
      analysis: null,
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
    });
    for (const page of chunk(objects, REMOVAL_PAGE)) {
      // db-await-in-loop: one bounded insert per page, under the address locks.
      await recordCorpusAddressHoldsTx(tx, page);
    }
    for (const pointers of current) {
      const { id } = pointers;
      // db-await-in-loop: each alias releases only its own fenced addresses.
      await tx
        .update(caseLawDecisions)
        .set(write.set)
        .where(and(write.setWhere, eq(caseLawDecisions.id, id)));
      // A mirror write already in flight would otherwise settle the payload
      // back onto the row it was just taken off. The upload cleanup removes what
      // it has stored, once the transfer can no longer land.
      // db-await-in-loop: reservations belong to one member.
      const cancelledIntents = await cancelCaseLawCorpusUploadIntents({
        decisionIds: [id],
        tx,
      });

      // db-await-in-loop: attribute each packed member to its owner.
      await writeCaseLawWithdrawalTombstonesTx(tx, {
        decisionId: id,
        addresses: [
          pointers.textS3Key,
          pointers.normalizedS3Key,
          pointers.astS3Key,
          ...cancelledIntents.flatMap(({ textKey, sectionsKey, astKey }) => [
            textKey,
            sectionsKey,
            astKey,
          ]),
        ],
      });
    }
    if (withdrawsFromPublication(removal)) {
      // The dropped-copy owner expands the canonical id to all retired ids.
      await withdrawCaseLawTextCopiesTx(tx, decisionId);
    }
    await clearRereadPriorStateForDecisionsTx(tx, {
      decisionIds: group,
      reason: "withdrawn",
    });
    for (const { sourceLock, subject } of locked.subjects) {
      if (sourceLock !== null) {
        // db-await-in-loop: each subject uses its own projection fence.
        await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
          lock: sourceLock,
          subject,
        });
      }
    }
    // The audit row and the columns it describes are written together, so
    // a withdrawal cannot land without a record of why. It follows the
    // desired-state write, so its instant follows every copy reserved before
    // the withdrawal reached the state (`recordCorpusWithdrawalAuditEvent`).
    for (const page of chunk(withdrawnIds, REMOVAL_PAGE)) {
      // db-await-in-loop: audit the group in bounded inserts.
      await recordCorpusWithdrawalAuditEvent(tx, { decisionId: page, reason });
    }
    await runDecisionWriteExtension(tx, decisionId);
    return { type: "written" };
  };
  return await runExclusiveCitationGraphTransactionAfter(
    scopedDb,
    lockObjects,
    emptyRowTx,
  );
};

const withdrawDocument = async <Refused>(
  {
    decisionId,
    removal,
    recordMark,
    reason,
    scopedDb,
    sendDeletes = sendRecordedCorpusDeletes,
  }: WithdrawInput,
  admitMark: MarkAdmission<Refused>,
): Promise<
  Result<WithdrawCaseLawDecisionDocumentOutcome | Refused, DatabaseError>
> => {
  const read = await readStart(
    { decisionId, removal, recordMark, scopedDb },
    admitMark,
  );
  if (Result.isError(read)) {
    return read;
  }
  if (read.value.type === "missing") {
    return Result.ok({ type: "not-found" });
  }
  if (read.value.type === "refused") {
    return Result.ok(read.value.refusal);
  }
  const { start } = read.value;
  const objects = [...new Set(start.pointers.flatMap(standaloneKeys))];
  const reportRemaining = (error: unknown) => {
    captureError(
      error,
      handlerErrorContext(
        "caselaw.withdrawCaseLawDecisionDocument.corpusErasure_error",
        {
          decisionId,
          step: "withdrawCaseLawDecisionDocument.deleteCorpusDocument",
        },
      ),
    );
  };
  const unholdable = objects.find((key) => !isHoldableCorpusAddress(key));
  if (unholdable !== undefined) {
    const error = new CorpusObjectNotDeletedError({
      message: `${unholdable} is not the key of a corpus object`,
      address: unholdable,
    });
    reportRemaining(error);
    return Result.ok({ type: "corpus-objects-remain", error });
  }

  const written = await emptyWithdrawnRow({
    decisionId,
    removal,
    objects,
    reason,
    scopedDb,
    start,
  });
  if (written.type === "lock-failed") {
    return Result.err(
      new DatabaseError({
        message: `Case-law withdrawal could not fence ${decisionId}`,
        cause: written.cause,
      }),
    );
  }
  if (written.type === "missing") {
    return Result.ok({ type: "not-found" });
  }
  if (written.type === "superseded") {
    return Result.ok({ type: "superseded" });
  }

  await removeDecisionFromIndex(decisionId, scopedDb);

  // The row is done with them: what fails here is finished from the holds.
  const deletes = await sendDeletes({
    addresses: objects,
    scopedDb,
    signal: AbortSignal.timeout(DELETES_TIMEOUT_MS),
  });
  for (const { sent } of deletes) {
    if (Result.isError(sent)) {
      reportRemaining(sent.error);
    }
  }
  return Result.ok({ type: "withdrawn" });
};

export const withdrawCaseLawDecisionDocument = async (
  input: WithdrawInput,
): Promise<Result<WithdrawCaseLawDecisionDocumentOutcome, DatabaseError>> =>
  await withdrawDocument(input, admitEveryMark);

/** The removals that mark the row first, and so can be refused there. */
type PublicationRemoval =
  | typeof DOCUMENT_REMOVAL.SUPPLEMENT_ERASED
  | typeof DOCUMENT_REMOVAL.SUPPLEMENT_ABSORBED;

/**
 * A withdrawal from publication whose owner's claim to the row is part of
 * the mark: `ownsRow` is asked in the mark's transaction, under its row lock,
 * and a claim that has ended refuses the mark (`refused`), with nothing
 * marked or held. Only a withdrawal from publication marks, so only one takes
 * an owner's claim.
 */
export const withdrawOwnedCaseLawDecisionDocument = async ({
  ownsRow,
  ...input
}: Omit<WithdrawInput, "removal"> & {
  removal: PublicationRemoval;
  ownsRow: OwnsWithdrawnRow;
}): Promise<
  Result<WithdrawCaseLawDecisionDocumentOutcome | MarkRefused, DatabaseError>
> =>
  await withdrawDocument(input, async (tx): Promise<MarkRefused | null> =>
    (await ownsRow(tx)) ? null : { type: "refused" },
  );
