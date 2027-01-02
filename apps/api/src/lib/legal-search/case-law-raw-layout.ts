import { panic, Result } from "better-result";
import { and, asc, eq, gt, sql } from "drizzle-orm";

import {
  decodeSourceRawEnvelopeObjects,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { checkedPayloadReader } from "@/api/lib/case-law/checked-payload-reader";
import {
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawStoredRaw,
} from "@/api/lib/case-law/payload-read-admission";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import {
  movedPackDecisionIds,
  packPointerChange,
  recordCorpusPackRefsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  enqueueCaseLawRawSweepTx,
  rawSweepSettleAfter,
} from "@/api/lib/legal-search/case-law-raw-sweeps";
import {
  classifyCaseLawRawKey,
  copyRawObject,
  homeRawPayloadObjects,
  isUnmovableRawObjectError,
  openRawSourceWriteWindow,
  RAW_KEY_OWNERSHIP,
  RAW_SOURCE_FAMILY,
  rawDocumentPayloadKey,
  rawSourcePayloadKey,
  standingRawObjectMismatch,
  writeCaseLawRawPayload,
} from "@/api/lib/legal-search/raw-source-storage";
import type {
  RawDocumentOwner,
  RawObjectCopy,
  RawSourceWriteWindow,
} from "@/api/lib/legal-search/raw-source-storage";
import { headS3ObjectWithSignal } from "@/api/lib/s3";

/**
 * Every decision's raw pointer, reconciled against the per-decision layout.
 *
 * Before raw keys were per decision, a payload and the files it names were
 * stored once per source under their digest, so two decisions served the
 * same bytes shared one object and neither could be erased without the
 * other. A decision still in that layout gets its own copy here: its files,
 * then its payload naming them at their new address, then its pointer,
 * compare-and-set on the pointer it was read with. Nothing is deleted: the
 * source-wide objects stay until nothing live names that layout, which the
 * operator's legacy sweep proves before it deletes them.
 *
 * A decision already in its own prefix is checked instead: its payload is
 * stored, and every file its envelope names is its own and stored. That is
 * the projection census for raw storage from the row side; the object side,
 * objects no live row owns, is `case-law-raw-census.ts`.
 * Packs are accounted for by the corpus pack owner.
 *
 * Every write is created only if absent at an address derived from the
 * bytes, and the pointer only moves from the key it was read with, so a
 * page replayed from any point converges on the same state.
 */

export const RAW_LAYOUT_MODE = {
  /** Read and report what applying would do; write nothing. */
  PLAN: "plan",
  APPLY: "apply",
} as const;

type RawLayoutMode = (typeof RAW_LAYOUT_MODE)[keyof typeof RAW_LAYOUT_MODE];

/** What became of one decision a page read. */
export const RAW_LAYOUT_ROW_OUTCOME = {
  /** In its own prefix with everything it names stored, or holding no raw. */
  CURRENT: "current",
  /** The corpus pack owner accounts for the bytes at this address. */
  PACKED: "packed",
  /** Moved into its own prefix (or, in a plan, would be). */
  MIGRATED: "migrated",
  /** Erased, or repointed by a writer, between the read and the move. */
  OVERTAKEN: "overtaken",
  /**
   * What the row names cannot be told or cannot be moved. In any prefix: its
   * payload is not the one its key names, or is too large to read; for the
   * legacy sweep also a payload whose key names no digest, and a withdrawn
   * decision's that cannot be read or names a file outside its prefix.
   * Outside its own prefix: the payload is not stored, a file it names is
   * absent or does not match its digest, or other bytes already stand at an
   * address it would move to. Nothing is overwritten and the pointer stays,
   * and the row keeps its source's older objects from being swept until it is
   * re-observed or repaired.
   */
  UNMOVABLE: "unmovable",
  /**
   * In its own prefix, but its payload or a file it names is not stored. What
   * an absent payload named cannot be told, and an older object may be what
   * it can be restored from, so it blocks the legacy sweep too.
   */
  DANGLING: "dangling",
  /** Failed in a way a later attempt may not; reported and tried next pass. */
  RETRY: "retry",
} as const;

type RawLayoutRowOutcome =
  (typeof RAW_LAYOUT_ROW_OUTCOME)[keyof typeof RAW_LAYOUT_ROW_OUTCOME];

type RawLayoutRow = {
  id: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  sourceRawS3Key: string | null;
  sourceRawContentType: string | null;
  redactedAt: Date | null;
  textWithdrawnAt: Date | null;
};

const RAW_LAYOUT_IO_TIMEOUT_MS = 60_000;

const RAW_LAYOUT_ROW_COLUMNS = {
  id: caseLawDecisions.id,
  sourceId: caseLawDecisions.sourceId,
  sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
  sourceRawContentType: caseLawDecisions.sourceRawContentType,
  redactedAt: caseLawDecisions.redactedAt,
  textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
};

/**
 * A payload's bytes as the text an envelope is, or as bytes when they are
 * not text. Only read for the files it names: a payload that names none is
 * stored again as the exact bytes it was read as.
 */
const payloadText = (bytes: Uint8Array): Uint8Array | string =>
  Result.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => null,
  }).unwrapOr(null) ?? bytes;

/** Whether the store holds the key; any other failure is raised. */
const isStored = async (key: string, signal: AbortSignal): Promise<boolean> =>
  (await headS3ObjectWithSignal(key, signal)) !== null;

/** Largest payload read into this process to find the files it names. */
const RAW_ENVELOPE_READ_MAX_BYTES = 64 * 1024 * 1024;

type ReconcileRawRowOptions = {
  scopedDb: ScopedDb;
  /** The decision as its page read it. */
  pageRow: RawLayoutRow;
  mode: RawLayoutMode;
  /**
   * Read every payload for the files it names, not only those recorded as
   * envelopes. What the legacy sweep's census asks; the recurring walk reads
   * envelopes, the only payloads a writer names files in.
   */
  readEveryPayload: boolean;
  /** The caller's cancellation, which every object-storage call follows. */
  signal: AbortSignal;
};

type RawRowReconciliation = {
  outcome: RawLayoutRowOutcome;
  copies: number;
  /** The stored object to repair, where the outcome is about one. */
  detail?: string;
};

/**
 * The row to judge. A plan writes nothing, so it judges the one its page read:
 * each read of its own would wait for the database load again.
 */
const rowToReconcile = async ({
  scopedDb,
  pageRow,
  mode,
}: Pick<ReconcileRawRowOptions, "scopedDb" | "pageRow" | "mode">): Promise<
  RawLayoutRow | undefined
> =>
  mode === RAW_LAYOUT_MODE.PLAN
    ? pageRow
    : await scopedDb(async (tx) =>
        (
          await tx
            .select(RAW_LAYOUT_ROW_COLUMNS)
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, pageRow.id))
        ).at(0),
      );

type ReadRowPayloadOptions = {
  row: Pick<RawLayoutRow, "id" | "redactedAt" | "textWithdrawnAt">;
  storedKey: string;
  /** Whether the payload is in the decision's own prefix. */
  own: boolean;
  readEveryPayload: boolean;
  signal: AbortSignal;
};

type RowPayload =
  | { type: "read"; bytes: Uint8Array }
  | { type: "settled"; reconciliation: RawRowReconciliation };

/** The row's payload as it was stored, or what reading it settles the row as. */
const readRowPayload = async ({
  row,
  storedKey,
  own,
  readEveryPayload,
  signal,
}: ReadRowPayloadOptions): Promise<RowPayload> => {
  const settled = (
    outcome: RawLayoutRowOutcome,
    detail?: string,
  ): RowPayload => ({
    type: "settled",
    reconciliation: {
      outcome,
      copies: 0,
      ...(detail === undefined ? {} : { detail }),
    },
  });
  const payload = checkedPayloadReader(
    async (key) =>
      await readAdmittedCaseLawStoredRaw(
        caseLawPayloadOwnerFromRow({
          decisionId: row.id,
          generation: storedKey,
          redactedAt: row.redactedAt,
          textWithdrawnAt: row.textWithdrawnAt,
        }),
        key,
        RAW_ENVELOPE_READ_MAX_BYTES,
        signal,
      ),
  );
  const read = await payload.read(storedKey);
  const mismatch = payload.mismatch();
  if (mismatch !== null) {
    // Only bytes that match their key say which files the row names, so
    // these are neither stored again nor counted as current.
    return settled(RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE, mismatch);
  }
  if (Result.isError(read)) {
    return settled(RAW_LAYOUT_ROW_OUTCOME.RETRY);
  }
  if (read.value === null) {
    return settled(
      own ? RAW_LAYOUT_ROW_OUTCOME.DANGLING : RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE,
      `${storedKey} is not stored`,
    );
  }
  if (readEveryPayload && payload.unnamed() !== undefined) {
    // Nothing says whether these are the bytes that were stored.
    return settled(
      RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE,
      `${storedKey} names no digest to check its bytes by`,
    );
  }
  return { type: "read", bytes: read.value };
};

/** Whether every file an envelope names, all its decision's own, is stored. */
const checkOwnFiles = async (
  text: Uint8Array | string,
  signal: AbortSignal,
): Promise<RawRowReconciliation> => {
  const named = Object.values(
    typeof text === "string" ? decodeSourceRawEnvelopeObjects(text) : {},
  );
  const absent = (
    await Promise.all(
      named.map(async ({ location }) =>
        (await isStored(location, signal)) ? [] : [location],
      ),
    )
  ).flat();
  return absent.length === 0
    ? { outcome: RAW_LAYOUT_ROW_OUTCOME.CURRENT, copies: 0 }
    : {
        outcome: RAW_LAYOUT_ROW_OUTCOME.DANGLING,
        copies: 0,
        detail: `${absent.join(", ")} is not stored`,
      };
};

type CensusWithdrawnRowOptions = {
  row: RawLayoutRow;
  storedKey: string;
  owner: RawDocumentOwner;
  signal: AbortSignal;
};

/**
 * What a withdrawn decision's payload names, for the legacy sweep: the
 * decision can be rebuilt from it, so the objects it names are still needed.
 * It is read for those names alone, and nothing moves it, so whatever is not
 * proven to be the decision's own is reported as unmovable.
 */
const censusWithdrawnRow = async ({
  row,
  storedKey,
  owner,
  signal,
}: CensusWithdrawnRowOptions): Promise<RawRowReconciliation> => {
  const unmovable = (detail: string): RawRowReconciliation => ({
    outcome: RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE,
    copies: 0,
    detail,
  });
  const read = await readRowPayload({
    row: { ...row, textWithdrawnAt: null },
    storedKey,
    own: true,
    readEveryPayload: true,
    signal,
  });
  if (read.type === "settled") {
    return unmovable(
      read.reconciliation.detail ?? `${storedKey} could not be read`,
    );
  }
  const text = payloadText(read.bytes);
  const homing = homeRawPayloadObjects({ payload: text, owner });
  if (Result.isError(homing)) {
    return unmovable(homing.error.message);
  }
  const { copies } = homing.value;
  return copies.length === 0
    ? await checkOwnFiles(text, signal)
    : unmovable(
        `${storedKey} names ${copies.map(({ fromKey }) => fromKey).join(", ")}`,
      );
};

/** Reconcile one decision's raw pointer with the per-decision layout. */
const reconcileRawRow = async ({
  scopedDb,
  pageRow,
  mode,
  readEveryPayload,
  signal: cancelled,
}: ReconcileRawRowOptions): Promise<RawRowReconciliation> => {
  // Opened before the read that proves the decision live, per decision, so
  // a slow page never starts a write outside the window of its own read:
  // see `RAW_SOURCE_WRITE_WINDOW_MS`.
  const window = openRawSourceWriteWindow();
  const row = await rowToReconcile({ scopedDb, pageRow, mode });
  const isUnredacted = row?.redactedAt === null;
  if (
    !isUnredacted ||
    (row.textWithdrawnAt !== null && !readEveryPayload) ||
    row.sourceRawS3Key === null
  ) {
    return { outcome: RAW_LAYOUT_ROW_OUTCOME.CURRENT, copies: 0 };
  }
  const storedKey = row.sourceRawS3Key;
  const owner = {
    family: RAW_SOURCE_FAMILY.CASE_LAW,
    sourceId: row.sourceId,
    documentId: row.id,
  } as const;
  const ownership = classifyCaseLawRawKey(storedKey, owner);
  if (ownership === RAW_KEY_OWNERSHIP.PACKED) {
    return { outcome: RAW_LAYOUT_ROW_OUTCOME.PACKED, copies: 0 };
  }
  const own = ownership === RAW_KEY_OWNERSHIP.OWN;
  const signal = AbortSignal.any([
    cancelled,
    AbortSignal.timeout(RAW_LAYOUT_IO_TIMEOUT_MS),
  ]);
  if (row.textWithdrawnAt !== null) {
    return own
      ? await censusWithdrawnRow({ row, storedKey, owner, signal })
      : {
          outcome: RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE,
          copies: 0,
          detail: `${storedKey} is outside the withdrawn decision's prefix`,
        };
  }

  const head = await headS3ObjectWithSignal(storedKey, signal);
  if (head === null) {
    return {
      outcome: own
        ? RAW_LAYOUT_ROW_OUTCOME.DANGLING
        : RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE,
      copies: 0,
      detail: `${storedKey} is not stored`,
    };
  }
  // Only an envelope names files; a writer stores one under the envelope's
  // media type. The legacy sweep's census reads every payload regardless.
  const envelope =
    head.contentType?.startsWith(SOURCE_RAW_ENVELOPE_CONTENT_TYPE) === true;
  const readable =
    head.contentLength !== null &&
    head.contentLength <= RAW_ENVELOPE_READ_MAX_BYTES;
  if (!envelope && !readEveryPayload) {
    return own
      ? { outcome: RAW_LAYOUT_ROW_OUTCOME.CURRENT, copies: 0 }
      : await movePayload({
          scopedDb,
          row,
          mode,
          window,
          storedKey,
          owner,
          signal,
          plan: {
            type: "copy",
            byteLength: head.contentLength ?? -1,
            contentType: head.contentType ?? "application/octet-stream",
          },
        });
  }
  if (!readable) {
    // A payload too large to read may name anything; the census cannot
    // vouch for it, so it blocks the legacy sweep like any unmoved row.
    return { outcome: RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE, copies: 0 };
  }

  const read = await readRowPayload({
    row,
    storedKey,
    own,
    readEveryPayload,
    signal,
  });
  if (read.type === "settled") {
    return read.reconciliation;
  }
  const storedBytes = read.bytes;
  const text = payloadText(storedBytes);
  const homing = homeRawPayloadObjects({ payload: text, owner });
  if (Result.isError(homing)) {
    return { outcome: RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE, copies: 0 };
  }
  const { copies } = homing.value;

  if (own && copies.length === 0) {
    // Everything it names is its own: the census question is whether it is
    // all stored.
    return await checkOwnFiles(text, signal);
  }
  if (!envelope && copies.length === 0 && !own) {
    // Read only for the census: it names nothing, so it moves as bytes.
    return await movePayload({
      scopedDb,
      row,
      mode,
      window,
      storedKey,
      owner,
      signal,
      plan: {
        type: "copy",
        byteLength: storedBytes.byteLength,
        contentType: head.contentType ?? "application/octet-stream",
      },
    });
  }
  return await movePayload({
    scopedDb,
    row,
    mode,
    window,
    storedKey,
    owner,
    signal,
    plan: {
      type: "write",
      payload: copies.length === 0 ? storedBytes : homing.value.payload,
      copies,
    },
  });
};

type MovePayloadOptions = {
  scopedDb: ScopedDb;
  row: RawLayoutRow;
  mode: RawLayoutMode;
  window: RawSourceWriteWindow;
  storedKey: string;
  owner: RawDocumentOwner & { family: typeof RAW_SOURCE_FAMILY.CASE_LAW };
  signal: AbortSignal;
  plan:
    | {
        /**
         * A payload that names no files, copied server-side under the same
         * digest: it is never read into this process.
         */
        type: "copy";
        byteLength: number;
        contentType: string;
      }
    | {
        /** An envelope rewritten to name its files' new addresses. */
        type: "write";
        payload: Uint8Array | string;
        copies: RawObjectCopy[];
      };
};

/**
 * Put a decision's payload, and every file it names, under its own prefix,
 * then move its pointer compare-and-set on the key it was read with.
 */
const movePayload = async ({
  scopedDb,
  row,
  mode,
  window,
  storedKey,
  owner,
  signal,
  plan,
}: MovePayloadOptions): Promise<RawRowReconciliation> => {
  const digest = storedKey.slice(storedKey.lastIndexOf("/") + 1);
  const copies =
    plan.type === "write"
      ? plan.copies
      : [
          {
            fromKey: storedKey,
            ref: {
              location: rawDocumentPayloadKey(owner, digest),
              sha256: digest,
              contentType: plan.contentType,
              byteLength: plan.byteLength,
            },
          },
        ];
  if (mode === RAW_LAYOUT_MODE.PLAN) {
    const sources = await Promise.all(
      copies.map(async ({ fromKey }) => await isStored(fromKey, signal)),
    );
    return {
      outcome: sources.every(Boolean)
        ? RAW_LAYOUT_ROW_OUTCOME.MIGRATED
        : RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE,
      copies: copies.length,
    };
  }

  for (const copy of copies) {
    const copied = await copyRawObject({ copy, owner, window, signal });
    if (Result.isError(copied)) {
      // A source no attempt can copy is reported as such; anything else, a
      // closed window or a failed server-side copy, is tried again.
      return isUnmovableRawObjectError(copied.error)
        ? {
            outcome: RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE,
            copies: 0,
            detail: copied.error.message,
          }
        : { outcome: RAW_LAYOUT_ROW_OUTCOME.RETRY, copies: 0 };
    }
  }
  // Set by the write itself, so a payload it created costs no further request.
  const payloadWrite = { created: false };
  const written =
    plan.type === "copy"
      ? Result.ok(rawDocumentPayloadKey(owner, digest))
      : await writeCaseLawRawPayload({
          owner,
          window: {
            ...window,
            admission: {
              beforeUpload: async (key) =>
                await window.admission?.beforeUpload(key),
              onCreated: (key) => {
                payloadWrite.created = true;
                window.admission?.onCreated(key);
              },
            },
          },
          data: plan.payload,
          contentType: row.sourceRawContentType ?? "application/octet-stream",
          storedKey,
          storedContentType: row.sourceRawContentType,
        });
  if (Result.isError(written)) {
    return { outcome: RAW_LAYOUT_ROW_OUTCOME.RETRY, copies: 0 };
  }
  const writtenKey = written.value;
  if (
    plan.type === "write" &&
    writtenKey !== rawSourcePayloadKey({ owner, data: plan.payload })
  ) {
    return panic("Raw layout wrote a payload under an unexpected key");
  }
  if (plan.type === "write" && !payloadWrite.created) {
    // Something already stood there and was left as it is: the pointer moves
    // to it only if it is this payload.
    const mismatch = await standingRawObjectMismatch({
      key: writtenKey,
      owner,
      window,
      signal,
    });
    if (Result.isError(mismatch)) {
      return { outcome: RAW_LAYOUT_ROW_OUTCOME.RETRY, copies: 0 };
    }
    if (mismatch.value !== null) {
      return {
        outcome: RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE,
        copies: 0,
        detail: mismatch.value,
      };
    }
  }

  const moved = await scopedDb(async (tx) => {
    await lockCaseLawDecisionRows({ tx, decisionIds: [row.id] });
    const current = (
      await tx
        .select({
          sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
          redactedAt: caseLawDecisions.redactedAt,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, row.id))
        .limit(1)
    ).at(0);
    const stillUnredacted = current?.redactedAt === null;
    if (!stillUnredacted) {
      // Erased or removed while this ran: what was just written under its
      // prefix may have landed after the erasure's sweep.
      await enqueueCaseLawRawSweepTx(tx, {
        decisionId: row.id,
        sourceId: row.sourceId,
        firstAttemptAt: new Date(),
        settleAfter: rawSweepSettleAfter(),
      });
      return false;
    }
    if (current.sourceRawS3Key !== storedKey) {
      // A writer moved the pointer; what this wrote sits under the
      // decision's own prefix, which its erasure reaches.
      return false;
    }
    // audit: skip — storage-layout maintenance; the row's content is unchanged
    const repointed = await tx
      .update(caseLawDecisions)
      .set({
        sourceRawS3Key: writtenKey,
        updatedAt: sql`${caseLawDecisions.updatedAt}`,
      })
      .where(eq(caseLawDecisions.id, row.id))
      .returning(packPointerChange);
    await recordCorpusPackRefsTx(tx, movedPackDecisionIds(repointed));
    return true;
  });
  return {
    outcome: moved
      ? RAW_LAYOUT_ROW_OUTCOME.MIGRATED
      : RAW_LAYOUT_ROW_OUTCOME.OVERTAKEN,
    copies: copies.length,
  };
};

type ReportedRawLayoutOutcome =
  | typeof RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE
  | typeof RAW_LAYOUT_ROW_OUTCOME.DANGLING
  | typeof RAW_LAYOUT_ROW_OUTCOME.RETRY;

export type RawLayoutPageResult = {
  /** Resume after this id; null once the table is walked to its end. */
  resumeAfter: SafeId<"caseLawDecision"> | null;
  counts: Record<RawLayoutRowOutcome, number> & { copies: number };
  /** Decisions the page reported, for the operator. */
  reported: {
    decisionId: SafeId<"caseLawDecision">;
    outcome: ReportedRawLayoutOutcome;
    /** The stored object to repair, where the outcome is about one. */
    detail?: string;
  }[];
};

type ReconcileRawLayoutPageOptions = {
  scopedDb: ScopedDb;
  cursor: SafeId<"caseLawDecision"> | null;
  limit: number;
  mode: RawLayoutMode;
  /** Restrict the walk to one source: the census before a legacy sweep. */
  sourceId?: SafeId<"caseLawSource">;
  readEveryPayload?: boolean;
  /**
   * Cancels the page between decisions and every object-storage call within
   * one, so a page never outlives the run that started it.
   */
  signal: AbortSignal;
};

/**
 * One page of the decisions table in id order. A decision that fails is
 * reported and passed, not waited on: one that fails every time would
 * otherwise hold every decision after it. The recurring walk wraps, so it
 * is tried again on the next pass, and the legacy sweep's census refuses
 * while any decision of its source still fails.
 */
export const reconcileCaseLawRawLayoutPage = async ({
  scopedDb,
  cursor,
  limit,
  mode,
  sourceId,
  readEveryPayload = false,
  signal,
}: ReconcileRawLayoutPageOptions): Promise<RawLayoutPageResult> => {
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .select(RAW_LAYOUT_ROW_COLUMNS)
        .from(caseLawDecisions)
        .where(
          and(
            cursor === null ? undefined : gt(caseLawDecisions.id, cursor),
            sourceId === undefined
              ? undefined
              : eq(caseLawDecisions.sourceId, sourceId),
          ),
        )
        .orderBy(asc(caseLawDecisions.id))
        .limit(limit),
  );
  const counts: RawLayoutPageResult["counts"] = {
    current: 0,
    packed: 0,
    migrated: 0,
    overtaken: 0,
    unmovable: 0,
    dangling: 0,
    retry: 0,
    copies: 0,
  };
  const reported: RawLayoutPageResult["reported"] = [];
  const reconcile = async (pageRow: RawLayoutRow) =>
    await Result.tryPromise({
      try: async () =>
        await reconcileRawRow({
          scopedDb,
          pageRow,
          mode,
          readEveryPayload,
          signal,
        }),
      catch: (cause) => cause,
    });
  for (const row of rows) {
    // A cancelled page reports nothing: the checkpoint stays where it was
    // and the next run starts the page again.
    signal.throwIfAborted();
    // In id order, so the checkpoint can stop before a decision to retry.
    const reconciled = await reconcile(row);
    const { outcome, copies, detail }: RawRowReconciliation = Result.isError(
      reconciled,
    )
      ? { outcome: RAW_LAYOUT_ROW_OUTCOME.RETRY, copies: 0 }
      : reconciled.value;
    switch (outcome) {
      case RAW_LAYOUT_ROW_OUTCOME.CURRENT:
        counts.current += 1;
        break;
      case RAW_LAYOUT_ROW_OUTCOME.PACKED:
        counts.packed += 1;
        break;
      case RAW_LAYOUT_ROW_OUTCOME.MIGRATED:
        counts.migrated += 1;
        break;
      case RAW_LAYOUT_ROW_OUTCOME.OVERTAKEN:
        counts.overtaken += 1;
        break;
      case RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE:
        counts.unmovable += 1;
        break;
      case RAW_LAYOUT_ROW_OUTCOME.DANGLING:
        counts.dangling += 1;
        break;
      case RAW_LAYOUT_ROW_OUTCOME.RETRY:
        counts.retry += 1;
        break;
    }
    counts.copies += copies;
    if (
      outcome === RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE ||
      outcome === RAW_LAYOUT_ROW_OUTCOME.DANGLING ||
      outcome === RAW_LAYOUT_ROW_OUTCOME.RETRY
    ) {
      reported.push({
        decisionId: row.id,
        outcome,
        ...(detail === undefined ? {} : { detail }),
      });
    }
  }
  signal.throwIfAborted();
  return {
    resumeAfter: rows.length < limit ? null : (rows.at(-1)?.id ?? null),
    counts,
    reported,
  };
};
