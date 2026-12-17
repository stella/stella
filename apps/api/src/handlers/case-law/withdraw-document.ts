import { panic, Result } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";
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

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import { runTransactionAfter } from "@/api/lib/db/fenced-transaction";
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
  CorpusIndexProjectionSubjectMissingError,
  lockActiveCorpusProjectionSourceTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { TRIMMED_CORPUS_PAYLOAD_COLUMNS } from "@/api/lib/legal-search/corpus-storage";
import { writeCaseLawWithdrawalTombstonesTx } from "@/api/lib/legal-search/corpus-tombstones";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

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
 * What decides whether a mark is written, asked in the mark's own transaction
 * under its row locks and before the mark: no write can move a locked row
 * between this read and the mark, so what admits a mark here still holds when
 * the mark commits.
 */
export type MarkAdmission<Refused> = {
  /**
   * The other decisions the answer depends on, read before the lock: they are
   * locked with the row, in one statement.
   */
  alsoLock: (
    tx: WithdrawalTransaction,
  ) => Promise<readonly SafeId<"caseLawDecision">[]>;
  /**
   * `null` admits the mark; anything else refuses it, with nothing marked or
   * held. `alsoLocked` is what `alsoLock` named, locked now.
   */
  refusal: (
    tx: WithdrawalTransaction,
    alsoLocked: readonly SafeId<"caseLawDecision">[],
  ) => Promise<Refused | null>;
};

const ADMIT_EVERY_MARK: MarkAdmission<never> = {
  alsoLock: async () => await Promise.resolve([]),
  refusal: async () => await Promise.resolve(null),
};

/** The owner's claim was refused at the mark; nothing was written. */
type MarkRefused<Reason> = { type: "refused"; reason: Reason };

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
  pointers: CorpusPointers;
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
 * under the row locks before the mark, refuses it: then nothing is written.
 */
const markTextWithdrawn = async <Refused>(
  scopedDb: ScopedDb,
  decisionId: SafeId<"caseLawDecision">,
  recordMark: WithdrawInput["recordMark"],
  admission: MarkAdmission<Refused>,
): Promise<Result<StartRead<Refused>, DatabaseError>> => {
  const mark = replayWrite(caseLawDecisions, {
    textWithdrawnAt: firstWithdrawalInstant,
  });
  const marked = await scopedDb(async (tx): Promise<MarkStep<Refused>> => {
    const alsoLocked = await admission.alsoLock(tx);
    // Held to commit: a joined withdrawal cannot end between this read and
    // the owner's record of it.
    await lockCaseLawDecisionRows({
      tx,
      decisionIds: [...new Set([decisionId, ...alsoLocked])],
    });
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
    const refusal = await admission.refusal(tx, alsoLocked);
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
    const pointers = await selectCorpusPointers(tx, decisionId);
    return pointers === undefined
      ? { type: "missing" }
      : { type: "marked", pointers, since };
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

/**
 * Withdraw a row and take it out of publication in one write, with every
 * stored copy of its document kept, and answer the withdrawal's instant: the
 * first mark's, when the row was withdrawn before. The caller holds the row
 * and its citation neighbours (`lockCaseLawDecisionRowsForRemoval`), records
 * who owns the withdrawal, and audits it.
 */
export const withdrawKeepingDocumentTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  decisionId: SafeId<"caseLawDecision">,
): Promise<TimestampCasToken> => {
  const write = replayWrite(
    caseLawDecisions,
    {
      textWithdrawnAt: sql`COALESCE(${caseLawDecisions.textWithdrawnAt}, ${firstWithdrawalInstant})`,
      metadata: metadataMarkedListingOnly(caseLawDecisions.metadata),
    },
    {
      modifiedAt: { column: caseLawDecisions.updatedAt, value: new Date() },
    },
  );
  const { value: since } = await writeDecisionResolution(
    tx,
    [decisionId],
    async (rowTx) => {
      // audit: skip — the caller records it in case_law_index_jobs, in this transaction
      await rowTx
        .update(caseLawDecisions)
        .set(write.set)
        .where(and(write.setWhere, eq(caseLawDecisions.id, decisionId)));
      // Read back: a row that already says so is not written again.
      const rows = await rowTx
        .select({
          id: caseLawDecisions.id,
          since: timestampCasToken(caseLawDecisions.textWithdrawnAt),
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId))
        .limit(1);
      return { value: rows.at(0)?.since, written: writtenDecisions(rows) };
    },
    { reopenReason: "supplement-absorbed" },
  );
  return since ?? panic(`Locked decision ${decisionId} was not withdrawn`);
};

/** What the mark's transaction did. */
type MarkStep<Refused> =
  | { type: "marked"; pointers: CorpusPointers; since: TimestampCasToken }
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
    const row = (
      await tx
        .select({
          withdrawn: timestampCasToken(caseLawDecisions.textWithdrawnAt),
          textS3Key: caseLawDecisions.textS3Key,
          normalizedS3Key: caseLawDecisions.normalizedS3Key,
          astS3Key: caseLawDecisions.astS3Key,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId))
        .limit(1)
    ).at(0);
    return row === undefined
      ? undefined
      : { pointers: corpusPointersOf(row), withdrawn: row.withdrawn };
  });

const corpusPointersOf = ({
  textS3Key,
  normalizedS3Key,
  astS3Key,
}: CorpusPointers): CorpusPointers => ({
  textS3Key,
  normalizedS3Key,
  astS3Key,
});

const selectCorpusPointers = async (
  tx: WithdrawalTransaction,
  decisionId: SafeId<"caseLawDecision">,
): Promise<CorpusPointers | undefined> =>
  (
    await tx
      .select({
        textS3Key: caseLawDecisions.textS3Key,
        normalizedS3Key: caseLawDecisions.normalizedS3Key,
        astS3Key: caseLawDecisions.astS3Key,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decisionId))
      .limit(1)
  ).at(0);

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
  admission: MarkAdmission<Refused>,
): Promise<Result<StartRead<Refused>, DatabaseError>> => {
  if (withdrawsFromPublication(removal)) {
    return await markTextWithdrawn(scopedDb, decisionId, recordMark, admission);
  }
  const start = await readWithdrawalStart(scopedDb, decisionId);
  const read: StartRead<Refused> =
    start === undefined ? { type: "missing" } : { type: "start", start };
  return Result.ok(read);
};

type EmptyRowOptions = {
  decisionId: SafeId<"caseLawDecision">;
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
  objects,
  reason,
  scopedDb,
  start,
}: EmptyRowOptions): Promise<WithdrawalWrite> => {
  const { pointers } = start;
  const lockObjects = async (tx: WithdrawalTransaction) =>
    await lockCorpusAddressesTx(tx, objects);
  const emptyRowTx = async (
    tx: WithdrawalTransaction,
  ): Promise<WithdrawalWrite> => {
    const sourceLock = await Result.tryPromise({
      try: async () =>
        await lockActiveCorpusProjectionSourceTx(tx, {
          family: "case_law",
          entityId: decisionId,
        }),
      catch: (cause) => cause,
    });
    if (Result.isError(sourceLock)) {
      // A subject the projection does not know is the row not being there,
      // which is an answer. Anything else — a lock timeout, a dropped
      // connection — says nothing about the row, and is carried back so the
      // caller can hold its place and try again.
      return sourceLock.error instanceof
        CorpusIndexProjectionSubjectMissingError
        ? { type: "missing" }
        : { type: "lock-failed", cause: sourceLock.error };
    }
    await lockCaseLawDecisionRows({ tx, decisionIds: [decisionId] });
    const decision = (
      await tx
        .select({
          withdrawn: timestampCasToken(caseLawDecisions.textWithdrawnAt),
          textS3Key: caseLawDecisions.textS3Key,
          normalizedS3Key: caseLawDecisions.normalizedS3Key,
          astS3Key: caseLawDecisions.astS3Key,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId))
        .limit(1)
    ).at(0);
    if (decision === undefined) {
      return { type: "missing" };
    }
    // Under the row lock: the row still carries the withdrawal and the
    // pointers the first step read, or this attempt writes nothing.
    if (
      decision.withdrawn !== start.withdrawn ||
      !sameCorpusPointers(corpusPointersOf(decision), pointers)
    ) {
      return { type: "superseded" };
    }

    const write = replayWrite(caseLawDecisions, {
      corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      ...TRIMMED_CORPUS_PAYLOAD_COLUMNS,
      contentHash: null,
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
    });
    await tx
      .update(caseLawDecisions)
      .set(write.set)
      .where(and(write.setWhere, eq(caseLawDecisions.id, decisionId)));
    // A mirror write already in flight would otherwise settle the payload
    // back onto the row it was just taken off. The upload cleanup removes what
    // it has stored, once the transfer can no longer land.
    const cancelledIntents = await cancelCaseLawCorpusUploadIntents({
      decisionIds: [decisionId],
      tx,
    });
    await recordCorpusAddressHoldsTx(tx, objects);
    await writeCaseLawWithdrawalTombstonesTx(tx, {
      decisionId,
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
    if (sourceLock.value !== null) {
      await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
        lock: sourceLock.value,
        subject: { family: "case_law", entityId: decisionId },
      });
    }
    // The audit row and the columns it describes are written together, so
    // a withdrawal cannot land without a record of why. It follows the
    // desired-state write, so its instant follows every copy reserved before
    // the withdrawal reached the state (`recordCorpusWithdrawalAuditEvent`).
    await recordCorpusWithdrawalAuditEvent(tx, {
      decisionId,
      reason,
    });
    await runDecisionWriteExtension(tx, decisionId);
    return { type: "written" };
  };
  return await runTransactionAfter(scopedDb, lockObjects, emptyRowTx);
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
  admission: MarkAdmission<Refused>,
): Promise<
  Result<
    WithdrawCaseLawDecisionDocumentOutcome | MarkRefused<Refused>,
    DatabaseError
  >
> => {
  const read = await readStart(
    { decisionId, removal, recordMark, scopedDb },
    admission,
  );
  if (Result.isError(read)) {
    return read;
  }
  if (read.value.type === "missing") {
    return Result.ok({ type: "not-found" });
  }
  if (read.value.type === "refused") {
    return Result.ok({ type: "refused", reason: read.value.refusal });
  }
  const { start } = read.value;
  const objects = standaloneKeys(start.pointers);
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
): Promise<Result<WithdrawCaseLawDecisionDocumentOutcome, DatabaseError>> => {
  const outcome = await withdrawDocument(input, ADMIT_EVERY_MARK);
  if (Result.isError(outcome)) {
    return outcome;
  }
  return outcome.value.type === "refused"
    ? panic("An admission that admits every mark refused one")
    : Result.ok(outcome.value);
};

/** The removals that mark the row first, and so can be refused there. */
type PublicationRemoval =
  | typeof DOCUMENT_REMOVAL.SUPPLEMENT_ERASED
  | typeof DOCUMENT_REMOVAL.SUPPLEMENT_ABSORBED;

/**
 * A withdrawal from publication whose owner's claim to the row is part of
 * the mark: `claim` is asked in the mark's transaction, under its row locks,
 * and a claim that does not hold refuses the mark (`refused`, with the
 * reason), with nothing marked or held. Only a withdrawal from publication
 * marks, so only one takes an owner's claim.
 */
export const withdrawOwnedCaseLawDecisionDocument = async <Reason>({
  claim,
  ...input
}: Omit<WithdrawInput, "removal"> & {
  removal: PublicationRemoval;
  claim: MarkAdmission<Reason>;
}): Promise<
  Result<
    WithdrawCaseLawDecisionDocumentOutcome | MarkRefused<Reason>,
    DatabaseError
  >
> => await withdrawDocument(input, claim);
