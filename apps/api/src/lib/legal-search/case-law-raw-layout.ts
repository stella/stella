import { panic, Result } from "better-result";
import { and, asc, eq, gt, sql } from "drizzle-orm";

import {
  decodeSourceRawEnvelope,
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
  legacyCaseLawRawPrefix,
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
import { digestNamedByKey } from "@/api/lib/legal-search/stored-payload-digest";
import { headS3ObjectWithSignal } from "@/api/lib/s3";
import { isRecord } from "@/api/lib/type-guards";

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
   * legacy sweep also a payload whose key names no digest, an envelope that
   * does not read back whole, one in a pack that may name files, and one kept
   * in the row or held by a withdrawn decision that cannot be read or names a
   * file outside the decision's prefix.
   * Outside its own prefix: the payload is not stored, a file it names is
   * absent or does not match its digest, or other bytes already stand at an
   * address it would move to. Nothing is overwritten and the pointer stays,
   * and the row keeps its source's older objects from being swept until it is
   * re-observed or repaired.
   */
  UNMOVABLE: "unmovable",
  /**
   * In its own prefix, but its payload or a file it names is not stored, or a
   * file is stored with another length than stated (for the legacy sweep, with
   * other bytes). What an absent payload named cannot be told, and an older
   * object may be what it can be restored from, so it blocks the legacy sweep
   * too.
   */
  DANGLING: "dangling",
  /** Failed in a way a later attempt may not; reported and tried next pass. */
  RETRY: "retry",
} as const;

type RawLayoutRowOutcome =
  (typeof RAW_LAYOUT_ROW_OUTCOME)[keyof typeof RAW_LAYOUT_ROW_OUTCOME];

/** What a payload inside a pack, which no page opens, counts as. */
export const PACKED_PAYLOADS = {
  /** The pack owner's to account for. */
  DELEGATED: "delegated",
  /** May name files, as far as the legacy sweep can tell. */
  UNPROVEN: "unproven",
} as const;

export type PackedPayloads =
  (typeof PACKED_PAYLOADS)[keyof typeof PACKED_PAYLOADS];

type RawLayoutRow = {
  id: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  /** Whether the row holds a payload's text itself, beside or without a key. */
  keepsRawInline: boolean;
  sourceRawS3Key: string | null;
  sourceRawContentType: string | null;
  redactedAt: Date | null;
  textWithdrawnAt: Date | null;
};

const RAW_LAYOUT_IO_TIMEOUT_MS = 60_000;

const RAW_LAYOUT_ROW_COLUMNS = {
  id: caseLawDecisions.id,
  sourceId: caseLawDecisions.sourceId,
  keepsRawInline: sql<boolean>`${caseLawDecisions.sourceRaw} IS NOT NULL`,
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
  packedPayloads: PackedPayloads;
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

/** The files a payload names; one that is not text names none. */
const namedFiles = (text: Uint8Array | string) =>
  Object.values(
    typeof text === "string" ? decodeSourceRawEnvelopeObjects(text) : {},
  );

/**
 * Whether every file an envelope names, all its decision's own, is stored with
 * the length the envelope states.
 */
const checkOwnFiles = async (
  text: Uint8Array | string,
  signal: AbortSignal,
): Promise<RawRowReconciliation> => {
  const broken = (
    await Promise.all(
      namedFiles(text).map(async ({ location, byteLength }) => {
        const head = await headS3ObjectWithSignal(location, signal);
        if (head === null) {
          return [`${location} is not stored`];
        }
        return head.contentLength === byteLength
          ? []
          : [
              `${location} holds ${String(head.contentLength)} bytes, not the ${String(byteLength)} its payload states`,
            ];
      }),
    )
  ).flat();
  return broken.length === 0
    ? { outcome: RAW_LAYOUT_ROW_OUTCOME.CURRENT, copies: 0 }
    : {
        outcome: RAW_LAYOUT_ROW_OUTCOME.DANGLING,
        copies: 0,
        detail: broken.join("; "),
      };
};

const unmovable = (detail: string): RawRowReconciliation => ({
  outcome: RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE,
  copies: 0,
  detail,
});

/** One row's or file's share of a pass, under the caller's cancellation. */
const rowSignal = (cancelled: AbortSignal): AbortSignal =>
  AbortSignal.any([cancelled, AbortSignal.timeout(RAW_LAYOUT_IO_TIMEOUT_MS)]);

/**
 * Whether a payload is an envelope that does not read back whole: the shared
 * decoder answers "no files" for one, and the legacy sweep must not.
 */
const isBrokenEnvelope = (
  text: Uint8Array | string,
  contentType: string | null,
): boolean => {
  const isDeclared =
    contentType?.startsWith(SOURCE_RAW_ENVELOPE_CONTENT_TYPE) === true;
  if (typeof text !== "string") {
    return isDeclared;
  }
  const value = Result.try({
    try: (): unknown => JSON.parse(text),
    catch: () => null,
  }).unwrapOr(null);
  if (!isRecord(value)) {
    return isDeclared;
  }
  const { version, parts, objects } = value;
  if (
    !isDeclared &&
    (version === undefined || (parts === undefined && objects === undefined))
  ) {
    return false;
  }
  return (
    decodeSourceRawEnvelope(text) === null ||
    (objects !== undefined &&
      (!isRecord(objects) ||
        Object.keys(objects).length !== namedFiles(text).length))
  );
};

type NamedOutsideOptions = {
  /** What holds the payload, as the operator finds it. */
  place: string;
  text: Uint8Array | string;
  contentType: string | null;
  owner: RawDocumentOwner;
};

/** Why a payload may name a file outside its owner's prefix, or null. */
const namedOutside = ({
  place,
  text,
  contentType,
  owner,
}: NamedOutsideOptions): string | null => {
  if (isBrokenEnvelope(text, contentType)) {
    return `${place} is an envelope that cannot be read whole`;
  }
  const homing = homeRawPayloadObjects({ payload: text, owner });
  if (Result.isError(homing)) {
    return `${place}: ${homing.error.message}`;
  }
  const { copies } = homing.value;
  return copies.length === 0
    ? null
    : `${place} names ${copies.map(({ fromKey }) => fromKey).join(", ")}`;
};

type CensusOwnFilesOptions = {
  row: Pick<RawLayoutRow, "id" | "redactedAt">;
  text: Uint8Array | string;
  owner: RawDocumentOwner;
  cancelled: AbortSignal;
};

/**
 * {@link checkOwnFiles} for the legacy sweep, which deletes the source-wide
 * copy of a file. While that copy stands, the decision's own is read and
 * compared with its digest: damaged, it is restored from the other. Without
 * one the sweep takes nothing from the file, so it is not read.
 */
const censusOwnFiles = async ({
  row,
  text,
  owner,
  cancelled,
}: CensusOwnFilesOptions): Promise<RawRowReconciliation> => {
  const stored = await checkOwnFiles(text, rowSignal(cancelled));
  if (stored.outcome !== RAW_LAYOUT_ROW_OUTCOME.CURRENT) {
    return stored;
  }
  for (const { location, sha256 } of namedFiles(text)) {
    const signal = rowSignal(cancelled);
    if (digestNamedByKey(location) !== sha256) {
      return unmovable(`${location} is not named by the digest stated for it`);
    }
    if (
      await isStored(
        `${legacyCaseLawRawPrefix(owner.sourceId)}${sha256}`,
        signal,
      )
    ) {
      const read = await readRowPayload({
        row: { ...row, textWithdrawnAt: null },
        storedKey: location,
        own: true,
        readEveryPayload: true,
        signal,
      });
      if (read.type === "settled") {
        const { outcome, detail } = read.reconciliation;
        return {
          outcome:
            outcome === RAW_LAYOUT_ROW_OUTCOME.RETRY
              ? outcome
              : RAW_LAYOUT_ROW_OUTCOME.DANGLING,
          copies: 0,
          detail: detail ?? `${location} could not be read`,
        };
      }
    }
  }
  return stored;
};

type CensusHeldPayloadOptions = {
  /** The decision whose prefix the payload lies in. */
  row: Pick<RawLayoutRow, "id" | "redactedAt">;
  storedKey: string;
  contentType: string | null;
  owner: RawDocumentOwner;
  /** The caller's cancellation. */
  signal: AbortSignal;
};

/**
 * What a payload no pass moves names, for the legacy sweep: a withdrawn
 * decision's, or one a publisher document holds. The row can be rebuilt from
 * it, so the objects it names are still needed. It is read for those names
 * alone; whatever is not proven to be the decision's own is not current.
 */
export const censusHeldPayload = async ({
  row,
  storedKey,
  contentType,
  owner,
  signal: cancelled,
}: CensusHeldPayloadOptions): Promise<RawRowReconciliation> => {
  const read = await readRowPayload({
    row: { ...row, textWithdrawnAt: null },
    storedKey,
    own: true,
    readEveryPayload: true,
    signal: rowSignal(cancelled),
  });
  if (read.type === "settled") {
    return unmovable(
      read.reconciliation.detail ?? `${storedKey} could not be read`,
    );
  }
  const text = payloadText(read.bytes);
  const outside = namedOutside({ place: storedKey, text, contentType, owner });
  return outside === null
    ? await censusOwnFiles({ row, text, owner, cancelled })
    : unmovable(outside);
};

/** Why a payload kept in the row itself blocks the legacy sweep, or null. */
const inlinePayloadRefusal = async (
  scopedDb: ScopedDb,
  row: RawLayoutRow,
  owner: RawDocumentOwner,
): Promise<string | null> => {
  const stored = (
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            text: sql<
              string | null
            >`CASE WHEN octet_length(${caseLawDecisions.sourceRaw}) <= ${RAW_ENVELOPE_READ_MAX_BYTES} THEN ${caseLawDecisions.sourceRaw} END`,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, row.id)),
    )
  ).at(0);
  const text = stored?.text ?? null;
  const place = "The payload kept in the row";
  return text === null
    ? `${place} is gone or too large to read`
    : namedOutside({
        place,
        text,
        contentType: row.sourceRawContentType,
        owner,
      });
};

type CensusUnmovedOptions = Pick<
  ReconcileRawRowOptions,
  "scopedDb" | "packedPayloads" | "signal"
> & { row: RawLayoutRow; owner: RawDocumentOwner };

/**
 * What the legacy sweep settles of a decision that no pass moves or checks: a
 * payload kept in the row, one in a pack, and a withdrawn decision's. Null
 * leaves the row to the checks every pass makes.
 */
const censusUnmoved = async ({
  scopedDb,
  packedPayloads,
  signal,
  row,
  owner,
}: CensusUnmovedOptions): Promise<RawRowReconciliation | null> => {
  if (row.keepsRawInline) {
    const refusal = await inlinePayloadRefusal(scopedDb, row, owner);
    if (refusal !== null) {
      return unmovable(refusal);
    }
  }
  const storedKey = row.sourceRawS3Key;
  if (storedKey === null) {
    return null;
  }
  const ownership = classifyCaseLawRawKey(storedKey, owner);
  if (ownership === RAW_KEY_OWNERSHIP.PACKED) {
    return packedPayloads === PACKED_PAYLOADS.DELEGATED
      ? null
      : unmovable(`${storedKey} is in a pack, and may name files`);
  }
  if (row.textWithdrawnAt === null) {
    return null;
  }
  return ownership === RAW_KEY_OWNERSHIP.OWN
    ? await censusHeldPayload({
        row,
        storedKey,
        contentType: row.sourceRawContentType,
        owner,
        signal,
      })
    : unmovable(`${storedKey} is outside the withdrawn decision's prefix`);
};

/** Reconcile one decision's raw pointer with the per-decision layout. */
const reconcileRawRow = async ({
  scopedDb,
  pageRow,
  mode,
  readEveryPayload,
  packedPayloads,
  signal: cancelled,
}: ReconcileRawRowOptions): Promise<RawRowReconciliation> => {
  // Opened before the read that proves the decision live, per decision, so
  // a slow page never starts a write outside the window of its own read:
  // see `RAW_SOURCE_WRITE_WINDOW_MS`.
  const window = openRawSourceWriteWindow();
  const row = await rowToReconcile({ scopedDb, pageRow, mode });
  const isUnredacted = row?.redactedAt === null;
  if (!isUnredacted || (row.textWithdrawnAt !== null && !readEveryPayload)) {
    return { outcome: RAW_LAYOUT_ROW_OUTCOME.CURRENT, copies: 0 };
  }
  const owner = {
    family: RAW_SOURCE_FAMILY.CASE_LAW,
    sourceId: row.sourceId,
    documentId: row.id,
  } as const;
  const settled = readEveryPayload
    ? await censusUnmoved({
        scopedDb,
        packedPayloads,
        signal: cancelled,
        row,
        owner,
      })
    : null;
  if (settled !== null) {
    return settled;
  }
  const storedKey = row.sourceRawS3Key;
  if (storedKey === null) {
    return { outcome: RAW_LAYOUT_ROW_OUTCOME.CURRENT, copies: 0 };
  }
  const ownership = classifyCaseLawRawKey(storedKey, owner);
  if (ownership === RAW_KEY_OWNERSHIP.PACKED) {
    return { outcome: RAW_LAYOUT_ROW_OUTCOME.PACKED, copies: 0 };
  }
  const own = ownership === RAW_KEY_OWNERSHIP.OWN;
  const signal = rowSignal(cancelled);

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
  const copiedAs = head.contentType ?? "application/octet-stream";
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
            contentType: copiedAs,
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
  if (
    readEveryPayload &&
    isBrokenEnvelope(text, head.contentType ?? row.sourceRawContentType)
  ) {
    return unmovable(`${storedKey} is an envelope that cannot be read whole`);
  }
  const homing = homeRawPayloadObjects({ payload: text, owner });
  if (Result.isError(homing)) {
    return { outcome: RAW_LAYOUT_ROW_OUTCOME.UNMOVABLE, copies: 0 };
  }
  const { copies } = homing.value;

  if (own && copies.length === 0) {
    // Everything it names is its own: the census question is whether it is
    // all stored.
    return readEveryPayload
      ? await censusOwnFiles({ row, text, owner, cancelled })
      : await checkOwnFiles(text, signal);
  }
  if (!envelope && copies.length === 0) {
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
        contentType: copiedAs,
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
  packedPayloads?: PackedPayloads;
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
  packedPayloads = PACKED_PAYLOADS.DELEGATED,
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
          packedPayloads,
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
