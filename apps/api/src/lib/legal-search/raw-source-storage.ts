import { panic, Result, TaggedError } from "better-result";

import {
  decodeSourceRawEnvelopeObjects,
  withSourceRawObjects,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  SourceRawObjectRef,
  SourceRawObjects,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { envBase } from "@/api/env-base";
import type { SafeId } from "@/api/lib/branded-types";
import {
  checkedPayloadReader,
  isStoredPayloadMismatch,
} from "@/api/lib/case-law/checked-payload-reader";
import {
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawStoredRaw,
} from "@/api/lib/case-law/payload-read-admission";
import {
  formatCorpusLocation,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import {
  rawDocumentPrefix,
  sourceBinaryKey,
  sourceBinaryRef,
} from "@/api/lib/legal-search/raw-source-address";
import type {
  RawDocumentOwner,
  SourceBinaryInput,
} from "@/api/lib/legal-search/raw-source-address";
import { RAW_SOURCE_FAMILY } from "@/api/lib/legal-search/raw-source-family";
import {
  digestNamedByKey,
  SHA256_HEX,
} from "@/api/lib/legal-search/stored-payload-digest";
import {
  readStoredRawFromS3,
  StoredRawBudgetError,
} from "@/api/lib/legal-search/stored-raw";
import { emitRawSourceStoredMetric } from "@/api/lib/observability/request-metrics";
import {
  copyReplayS3Object,
  createS3ObjectIfAbsent,
  deleteS3ObjectWithSignal,
  headS3ObjectWithSignal,
  listS3ObjectKeys,
  S3_OBJECT_CREATE_STATUS,
  writeS3ObjectWithRetry,
} from "@/api/lib/s3";
import { copyObject, S3PresignError } from "@/api/lib/s3-presign";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

export {
  rawDocumentPrefix,
  sourceBinaryRef,
} from "@/api/lib/legal-search/raw-source-address";
export type { RawDocumentOwner } from "@/api/lib/legal-search/raw-source-address";
export { RAW_SOURCE_FAMILY } from "@/api/lib/legal-search/raw-source-family";

/**
 * Where a publisher's response is kept, for both corpus families.
 *
 * One implementation rather than one per family: the rule ("store the bytes
 * the publisher served under a key that is their own hash, and never PUT
 * bytes the key already holds") is the same for a decision and for a
 * statute, and a second copy of it would drift the moment either side
 * changed its skip condition. Where the key lives is the difference: a
 * decision's payloads and files live under a prefix of its own, so erasing
 * one decision is deleting one prefix and nothing another decision holds.
 */

/** Payloads sit apart from files, so neither can take the other's key. */
const PAYLOADS_SEGMENT = "payloads/";

/**
 * Whose raw payload is being written. A decision's is its own; a statute's
 * is still addressed per source, since nothing erases one.
 */
export type RawSourcePayloadOwner =
  | {
      family:
        | typeof RAW_SOURCE_FAMILY.LEGISLATION
        | typeof RAW_SOURCE_FAMILY.SOFT_LAW;
      sourceId: string;
    }
  | (RawDocumentOwner & { family: typeof RAW_SOURCE_FAMILY.CASE_LAW });

/** A document's payload key for a payload of this digest. */
export const rawDocumentPayloadKey = (
  owner: RawDocumentOwner,
  sha256: string,
): string => `${rawDocumentPrefix(owner)}${PAYLOADS_SEGMENT}${sha256}`;

/** Where one payload lives: its own digest, under its owner's prefix. */
export const rawSourcePayloadKey = ({
  owner,
  data,
}: {
  owner: RawSourcePayloadOwner;
  data: Uint8Array | string;
}): string => {
  switch (owner.family) {
    case RAW_SOURCE_FAMILY.CASE_LAW:
      return rawDocumentPayloadKey(owner, hashSha256Hex(data));
    case RAW_SOURCE_FAMILY.LEGISLATION:
    case RAW_SOURCE_FAMILY.SOFT_LAW:
      return `${owner.family}/raw/${owner.sourceId}/${hashSha256Hex(data)}`;
    default:
      owner satisfies never;
      return panic(`Unhandled raw source owner ${String(owner)}`);
  }
};

/**
 * How long after a writer last saw its document live it may still start a
 * raw write.
 *
 * An erasure cannot wait for writes it does not know about, and a write
 * outside a transaction cannot be fenced by one. So every writer checks the
 * row before it writes, starts no write once this window has closed, and an
 * erasure sweeps the document's prefix again once every write that could
 * have started before it is over; see {@link RAW_SOURCE_ERASURE_SETTLE_MS}.
 */
const RAW_SOURCE_WRITE_WINDOW_MS = 10 * 60 * 1000;

/**
 * When an erasure's last sweep may run: past the write window, plus far more
 * than one bounded write takes (a few attempts of seconds each), so a write
 * that started inside the window has landed or failed by then.
 */
export const RAW_SOURCE_ERASURE_SETTLE_MS = 6 * RAW_SOURCE_WRITE_WINDOW_MS;

class RawSourceWriteWindowClosedError extends TaggedError(
  "RawSourceWriteWindowClosedError",
)<{ message: string }> {}

/** The deadline a writer's raw writes must start by. */
export type RawSourceUploadAdmission = {
  beforeUpload: (key: string) => Promise<void>;
  onCreated: (key: string) => void;
  onAttached?: () => void;
};

export type RawSourceWriteWindow = {
  readonly closesAtMs: number;
  readonly admission?: RawSourceUploadAdmission | undefined;
};

/**
 * Open before the read that proves the document live, so every write it
 * guards starts within the window of that read.
 */
export const openRawSourceWriteWindow = (
  admission?: RawSourceUploadAdmission,
): RawSourceWriteWindow => ({
  closesAtMs:
    Temporal.Now.instant().epochMilliseconds + RAW_SOURCE_WRITE_WINDOW_MS,
  admission,
});

/** Whether a write may still start in this window. */
const checkWriteWindow = (
  window: RawSourceWriteWindow,
): Result<void, RawSourceWriteWindowClosedError> =>
  Temporal.Now.instant().epochMilliseconds >= window.closesAtMs
    ? Result.err(
        new RawSourceWriteWindowClosedError({
          message: "Raw source write window closed before the write started",
        }),
      )
    : Result.ok(undefined);

type RawSourcePayloadWrite = {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  data: Uint8Array | string;
  contentType: string;
  /** The raw-payload key the row already records, or null for none. */
  storedKey: string | null;
  /** The content type recorded with that key. */
  storedContentType: string | null;
};

export type WriteRawSourcePayloadOptions = RawSourcePayloadWrite & {
  owner: Extract<
    RawSourcePayloadOwner,
    {
      family:
        | typeof RAW_SOURCE_FAMILY.LEGISLATION
        | typeof RAW_SOURCE_FAMILY.SOFT_LAW;
    }
  >;
};

export type WriteCaseLawRawPayloadOptions = RawSourcePayloadWrite & {
  owner: Extract<
    RawSourcePayloadOwner,
    { family: typeof RAW_SOURCE_FAMILY.CASE_LAW }
  >;
  window: RawSourceWriteWindow;
};

/** PUT one payload under its key, unless the key already holds it. */
const putRawSourcePayload = async ({
  owner,
  key,
  data,
  contentType,
  storedKey,
  signal,
  s3Policy,
  admission,
}: Omit<RawSourcePayloadWrite, "storedContentType"> & {
  admission?: RawSourceUploadAdmission | undefined;
  owner: RawSourcePayloadOwner;
  key: string;
}): Promise<"written" | "existing"> => {
  signal?.throwIfAborted();
  if (key !== storedKey) {
    const status = await createS3ObjectIfAbsent({
      contentType,
      data,
      key,
      ...(signal === undefined ? {} : { signal }),
      ...(s3Policy === undefined ? {} : { s3Policy }),
    });
    switch (status) {
      case S3_OBJECT_CREATE_STATUS.EXISTING:
        return "existing";
      case S3_OBJECT_CREATE_STATUS.WRITTEN:
        admission?.onCreated(key);
        break;
      default:
        status satisfies never;
        panic(`Unhandled raw object write status: ${String(status)}`);
    }
  } else {
    await writeS3ObjectWithRetry(
      {
        contentType,
        data,
        key,
        ...(signal === undefined ? {} : { signal }),
        ...(s3Policy === undefined ? {} : { s3Policy }),
      },
      { type: "public-corpus" },
    );
  }
  emitRawSourceStoredMetric({
    family: owner.family,
    sourceId: owner.sourceId,
    kind: "payload",
    bytes: typeof data === "string" ? Buffer.byteLength(data) : data.byteLength,
  });
  return "written";
};

/**
 * Store one publisher payload and return its object key.
 *
 * The write is retried: failing here holds the ingestion cursor, so letting
 * one transient transport failure through stalls the whole source until the
 * next attempt happens to succeed. The key is the payload's own hash, so a
 * key the row already records names an object with these exact bytes and is
 * not written at all, and any other key is created only if absent: a replay,
 * a late-landing retry or a concurrent writer of the same bytes adds no
 * version. An object already standing at an unrecorded key is compared once
 * before the key is returned. A changed content type on the recorded key still
 * re-uploads: it is stored on the object, not derivable from the key.
 */
export const writeRawSourcePayload = async ({
  owner,
  data,
  contentType,
  storedKey,
  storedContentType,
  signal,
  s3Policy,
}: WriteRawSourcePayloadOptions): Promise<string> => {
  const key = rawSourcePayloadKey({ owner, data });
  if (key !== storedKey || contentType !== storedContentType) {
    const status = await putRawSourcePayload({
      owner,
      key,
      data,
      contentType,
      storedKey,
      ...(signal === undefined ? {} : { signal }),
      ...(s3Policy === undefined ? {} : { s3Policy }),
    });
    if (status === "existing") {
      const byteLength =
        typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
      const verified = await verifyStandingRawObject({
        key,
        byteLength,
        signal,
        s3Policy,
      });
      if (Result.isError(verified)) {
        return await Promise.reject(verified.error);
      }
    }
  }
  return key;
};

/** The seam a caller injects in tests, in place of the object-storage write. */
export type WriteRawSourcePayload = typeof writeRawSourcePayload;

/**
 * {@link writeRawSourcePayload} for a decision's payload, which lives under
 * the decision's own prefix and so is written only inside the window of the
 * read that proved the decision live. A closed window is an error, and no
 * write starts. An existing object at an unrecorded key is compared before
 * the key is returned.
 */
export const writeCaseLawRawPayload = async ({
  owner,
  window,
  data,
  contentType,
  storedKey,
  storedContentType,
  signal,
  s3Policy,
}: WriteCaseLawRawPayloadOptions): Promise<
  Result<
    string,
    | RawSourceWriteWindowClosedError
    | RawSourceObjectCopyError
    | StoredRawReadError
  >
> => {
  const key = rawSourcePayloadKey({ owner, data });
  if (key === storedKey && contentType === storedContentType) {
    return Result.ok(key);
  }
  if (window.admission !== undefined) {
    await window.admission.beforeUpload(key);
    signal?.throwIfAborted();
  }
  const open = checkWriteWindow(window);
  if (Result.isError(open)) {
    return open;
  }
  const status = await putRawSourcePayload({
    owner,
    key,
    data,
    contentType,
    storedKey,
    admission: window.admission,
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
  });
  if (status === "existing") {
    const byteLength =
      typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
    const verified = await verifyStandingCaseLawObject({
      key,
      byteLength,
      owner,
      window,
      signal,
      s3Policy,
    });
    if (Result.isError(verified)) {
      return verified;
    }
  }
  return Result.ok(key);
};

/**
 * Store one publisher file, and answer the reference the envelope names it by.
 *
 * Content-addressed within its document and created only if absent, so
 * observing the same file again, by a crawl, a replay or a concurrent
 * worker, writes nothing. An existing object at that address is compared once
 * before the reference is returned.
 */
export const writeSourceBinary = async ({
  window,
  signal,
  s3Policy,
  ...input
}: SourceBinaryInput & {
  window: RawSourceWriteWindow;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
}): Promise<
  Result<
    SourceRawObjectRef,
    | RawSourceWriteWindowClosedError
    | RawSourceObjectCopyError
    | StoredRawReadError
  >
> => {
  signal?.throwIfAborted();
  const ref = sourceBinaryRef(input);
  const location = parseCorpusLocation(ref.location);
  if (location.type !== "object") {
    return panic(`Unexpected source binary location ${ref.location}`);
  }
  if (window.admission !== undefined) {
    await window.admission.beforeUpload(location.key);
    signal?.throwIfAborted();
  }
  const open = checkWriteWindow(window);
  if (Result.isError(open)) {
    return open;
  }
  const status = await createS3ObjectIfAbsent({
    contentType: input.contentType,
    data: input.bytes,
    key: location.key,
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
  });
  switch (status) {
    case S3_OBJECT_CREATE_STATUS.WRITTEN:
      window.admission?.onCreated(location.key);
      emitRawSourceStoredMetric({
        family: input.family,
        sourceId: input.sourceId,
        kind: "document",
        bytes: input.bytes.byteLength,
      });
      break;
    case S3_OBJECT_CREATE_STATUS.EXISTING: {
      const verified =
        input.family === RAW_SOURCE_FAMILY.CASE_LAW
          ? await verifyStandingCaseLawObject({
              key: location.key,
              byteLength: input.bytes.byteLength,
              owner: {
                family: input.family,
                sourceId: input.sourceId,
                documentId: input.documentId,
              },
              window,
              signal,
              s3Policy,
            })
          : await verifyStandingRawObject({
              key: location.key,
              byteLength: input.bytes.byteLength,
              signal,
              s3Policy,
            });
      if (Result.isError(verified)) {
        return verified;
      }
      break;
    }
    default:
      status satisfies never;
      return panic(`Unhandled raw object write status: ${String(status)}`);
  }
  return Result.ok(ref);
};

/** Where a stored raw key sits relative to one decision. */
export const RAW_KEY_OWNERSHIP = {
  /** Under the decision's own prefix. */
  OWN: "own",
  /**
   * The source-wide, content-addressed layout every key had before keys
   * were per decision. Such an object may be shared with another decision.
   */
  LEGACY: "legacy",
  /** A member managed by the corpus pack owner. */
  PACKED: "packed",
  /** Anything else: another decision's prefix or another source. */
  FOREIGN: "foreign",
} as const;

export type RawKeyOwnership =
  (typeof RAW_KEY_OWNERSHIP)[keyof typeof RAW_KEY_OWNERSHIP];

export const isRawDocumentPayloadKey = (
  key: string,
  owner: RawDocumentOwner,
): boolean => {
  const prefix = rawDocumentPayloadKey(owner, "");
  return key.startsWith(prefix) && SHA256_HEX.test(key.slice(prefix.length));
};

/** Where a source's objects in the older, source-wide layout sit. */
export const legacyCaseLawRawPrefix = (sourceId: string): string =>
  `${RAW_SOURCE_FAMILY.CASE_LAW}/raw/${sourceId}/`;

/** A key of the source-wide layout: a digest directly under the source. */
export const isLegacyCaseLawRawKey = (key: string, sourceId: string): boolean =>
  key.startsWith(legacyCaseLawRawPrefix(sourceId)) &&
  SHA256_HEX.test(key.slice(legacyCaseLawRawPrefix(sourceId).length));

const UUID_PATTERN = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const CASE_LAW_RAW_PAYLOAD_KEY = new RegExp(
  `^${rawDocumentPayloadKey(
    {
      family: RAW_SOURCE_FAMILY.CASE_LAW,
      sourceId: UUID_PATTERN,
      documentId: `(?<documentId>${UUID_PATTERN})`,
    },
    "[0-9a-f]{64}",
  )}$`,
  "u",
);

/**
 * The decision whose prefix a payload's key lies under, whatever its source;
 * null for a key of any other form. A file a payload names is another form:
 * no row points at one.
 */
export const caseLawRawPayloadOwnerId = (
  key: string,
): SafeId<"caseLawDecision"> | null => {
  const id = CASE_LAW_RAW_PAYLOAD_KEY.exec(key)?.groups?.["documentId"];
  return id === undefined ? null : brandPersistedCaseLawDecisionId(id);
};

export const classifyCaseLawRawKey = (
  key: string,
  owner: Omit<RawDocumentOwner, "family">,
): RawKeyOwnership => {
  if (parseCorpusLocation(key).type === "packed") {
    return RAW_KEY_OWNERSHIP.PACKED;
  }
  if (
    key.startsWith(
      rawDocumentPrefix({ ...owner, family: RAW_SOURCE_FAMILY.CASE_LAW }),
    )
  ) {
    return RAW_KEY_OWNERSHIP.OWN;
  }
  return isLegacyCaseLawRawKey(key, owner.sourceId)
    ? RAW_KEY_OWNERSHIP.LEGACY
    : RAW_KEY_OWNERSHIP.FOREIGN;
};

/** One file an envelope names from outside its document, to be copied in. */
export type RawObjectCopy = {
  fromKey: string;
  /** The reference the envelope names the copy by. */
  ref: SourceRawObjectRef;
};

export type HomedRawPayload = {
  payload: Uint8Array | string;
  copies: RawObjectCopy[];
};

class RawSourceObjectUnhomeableError extends TaggedError(
  "RawSourceObjectUnhomeableError",
)<{ message: string; location: string }> {}

/**
 * The payload a decision stores, with every file it names addressed under
 * the decision's own prefix, and the copies that make those addresses true.
 *
 * An envelope that arrives already naming files, rather than with the bytes
 * of them, is one read back from storage: a replay, or a row written before
 * files were per decision. Stored as it came, it would name files another
 * decision's erasure could remove, and its own erasure could not. Pure: the
 * new address is a function of the digest the reference already states, so
 * whether anything needs copying is known before any read.
 */
export const homeRawPayloadObjects = ({
  payload,
  owner,
}: {
  payload: Uint8Array | string;
  owner: RawDocumentOwner;
}): Result<HomedRawPayload, RawSourceObjectUnhomeableError> => {
  if (typeof payload !== "string") {
    return Result.ok({ payload, copies: [] });
  }
  const named = Object.entries(decodeSourceRawEnvelopeObjects(payload));
  const copies: RawObjectCopy[] = [];
  const homedEntries = new Map<string, SourceRawObjectRef>();
  for (const [part, ref] of named) {
    // Packed references cannot be rehomed, even when the address is
    // malformed. Refuse them before parsing the address for ownership.
    const packed = ref.location.startsWith("pack:");
    if (
      !packed &&
      classifyCaseLawRawKey(ref.location, owner) === RAW_KEY_OWNERSHIP.OWN
    ) {
      homedEntries.set(part, ref);
      continue;
    }
    if (packed || !SHA256_HEX.test(ref.sha256)) {
      return Result.err(
        new RawSourceObjectUnhomeableError({
          message: `Envelope names a file that cannot be copied: ${ref.location}`,
          location: ref.location,
        }),
      );
    }
    const own = {
      ...ref,
      location: formatCorpusLocation({
        type: "object",
        key: sourceBinaryKey(owner, ref.sha256),
      }),
    };
    homedEntries.set(part, own);
    copies.push({ fromKey: ref.location, ref: own });
  }
  return Result.ok(
    copies.length === 0
      ? { payload, copies }
      : {
          payload: withSourceRawObjects(
            payload,
            Object.fromEntries(homedEntries) satisfies SourceRawObjects,
          ),
          copies,
        },
  );
};

class RawSourceObjectCopyError extends TaggedError("RawSourceObjectCopyError")<{
  message: string;
  fromKey: string;
  /** The standing destination key when `side === "target"`. */
  targetKey?: string;
  /** Which object is not the bytes the envelope states. */
  side: "source" | "target";
}> {}

/**
 * The copy's source is absent, or it or an object already at the target is
 * not the bytes the envelope states: no later attempt copies it either, as
 * opposed to a transport failure.
 */
export const isUnmovableRawObjectError = (error: unknown): boolean =>
  error instanceof RawSourceObjectCopyError ||
  error instanceof RawSourceObjectUnhomeableError;

/**
 * Whether a write or copy was refused for what stands at its target. Its
 * source is then intact, and a caller keeps naming it.
 */
export const isRawCopyTargetMismatch = (error: unknown): boolean =>
  error instanceof RawSourceObjectCopyError && error.side === "target";

/** The standing target key refused by a target mismatch, or null. */
export const rawCopyTargetMismatchKey = (
  value: Result<unknown, unknown>,
): string | null =>
  Result.isError(value) &&
  value.error instanceof RawSourceObjectCopyError &&
  value.error.side === "target"
    ? (value.error.targetKey ?? value.error.fromKey)
    : null;

/**
 * Why a copy did not happen: it cannot be made (see
 * {@link isUnmovableRawObjectError}), the write window closed, or the
 * server-side copy or bounded read failed.
 */
export type RawObjectCopyFailure =
  | RawSourceObjectCopyError
  | RawSourceWriteWindowClosedError
  | S3PresignError
  | StoredRawReadError;

/** Why storing a decision's raw payload and its files did not happen. */
export type RawSourceWriteFailure =
  RawSourceObjectUnhomeableError | RawObjectCopyFailure;

/** Largest object a copy reads to check its bytes against its digest. */
const RAW_COPY_VERIFY_MAX_BYTES = 64 * 1024 * 1024;
/** Wall-clock bound when comparing an existing standing object on write. */
const RAW_STANDING_VERIFY_TIMEOUT_MS = 60_000;

type StandingRawObjectOptions = {
  key: string;
  owner: RawDocumentOwner;
  window: RawSourceWriteWindow;
  signal: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions | undefined;
};

/**
 * Why an object that stands at an address is not the one its digest names,
 * or null when it is. One read.
 */
const standingRawObjectMismatch = async ({
  key,
  owner,
  window,
  signal,
  s3Policy,
}: StandingRawObjectOptions): Promise<
  Result<string | null, StoredRawReadError>
> => {
  const standing = checkedPayloadReader(
    async (asked) =>
      await readAdmittedCaseLawStoredRaw(
        caseLawPayloadOwnerFromSelection({
          decisionId: owner.documentId,
          generation: String(window.closesAtMs),
        }),
        asked,
        RAW_COPY_VERIFY_MAX_BYTES,
        signal,
        s3Policy,
      ),
  );
  const read = await standing.read(key);
  const mismatch = standing.mismatch();
  if (mismatch !== null) {
    return Result.ok(mismatch);
  }
  if (Result.isError(read)) {
    return StoredRawBudgetError.is(read.error.cause)
      ? Result.ok(`${key} holds more bytes than the payload states`)
      : Result.err(read.error);
  }
  return Result.ok(
    read.value === null ? `${key} was removed while it was compared` : null,
  );
};

const verifyStandingCaseLawObject = async ({
  key,
  byteLength,
  owner,
  window,
  signal,
  s3Policy,
}: {
  key: string;
  byteLength: number;
  owner: RawDocumentOwner;
  window: RawSourceWriteWindow;
  signal?: AbortSignal | undefined;
  s3Policy?: S3CredentialRefreshOptions | undefined;
}): Promise<Result<void, RawSourceObjectCopyError | StoredRawReadError>> => {
  const verifySignal =
    signal ?? AbortSignal.timeout(RAW_STANDING_VERIFY_TIMEOUT_MS);
  if (byteLength > RAW_COPY_VERIFY_MAX_BYTES) {
    const standing = await headS3ObjectWithSignal(key, verifySignal, s3Policy);
    if (standing === null || standing.contentLength !== byteLength) {
      return Result.err(
        new RawSourceObjectCopyError({
          message: `${key} holds another length than the payload states`,
          fromKey: key,
          targetKey: key,
          side: "target",
        }),
      );
    }
    return Result.ok(undefined);
  }
  const mismatch = await standingRawObjectMismatch({
    key,
    owner,
    window,
    signal: verifySignal,
    s3Policy,
  });
  if (Result.isError(mismatch)) {
    return mismatch;
  }
  return mismatch.value === null
    ? Result.ok(undefined)
    : Result.err(
        new RawSourceObjectCopyError({
          message: mismatch.value,
          fromKey: key,
          targetKey: key,
          side: "target",
        }),
      );
};

const verifyStandingRawObject = async ({
  key,
  byteLength,
  signal,
  s3Policy,
}: {
  key: string;
  byteLength: number;
  signal?: AbortSignal | undefined;
  s3Policy?: S3CredentialRefreshOptions | undefined;
}): Promise<Result<void, RawSourceObjectCopyError | StoredRawReadError>> => {
  const verifySignal =
    signal ?? AbortSignal.timeout(RAW_STANDING_VERIFY_TIMEOUT_MS);
  if (byteLength > RAW_COPY_VERIFY_MAX_BYTES) {
    const standing = await headS3ObjectWithSignal(key, verifySignal, s3Policy);
    if (standing === null || standing.contentLength !== byteLength) {
      return Result.err(
        new RawSourceObjectCopyError({
          message: `${key} holds another length than the payload states`,
          fromKey: key,
          targetKey: key,
          side: "target",
        }),
      );
    }
    return Result.ok(undefined);
  }
  const standing = checkedPayloadReader(
    async (asked) =>
      await readStoredRawFromS3(
        asked,
        RAW_COPY_VERIFY_MAX_BYTES,
        verifySignal,
        s3Policy,
      ),
  );
  const read = await standing.read(key);
  const mismatch = standing.mismatch();
  if (mismatch !== null) {
    return Result.err(
      new RawSourceObjectCopyError({
        message: mismatch,
        fromKey: key,
        targetKey: key,
        side: "target",
      }),
    );
  }
  if (Result.isError(read)) {
    return StoredRawBudgetError.is(read.error.cause)
      ? Result.err(
          new RawSourceObjectCopyError({
            message: `${key} holds more bytes than the payload states`,
            fromKey: key,
            targetKey: key,
            side: "target",
          }),
        )
      : Result.err(read.error);
  }
  return read.value === null
    ? Result.err(
        new RawSourceObjectCopyError({
          message: `${key} was removed while it was compared`,
          fromKey: key,
          targetKey: key,
          side: "target",
        }),
      )
    : Result.ok(undefined);
};

/**
 * Copy one object into its document.
 *
 * The source is addressed by its own digest. A source whose name is not the
 * digest the reference states, whose length or bytes are not the ones it
 * states, or that is not stored at all cannot be copied, on this attempt or
 * any later one. The bytes are checked by reading them, up to a bound; a
 * larger object is copied server-side and trusted by its name. An object
 * already at the destination is not copied again and never overwritten: it is
 * read once, under the same bound, and refused when it is not the bytes its
 * name states.
 */
export const copyRawObject = async ({
  copy: { fromKey, ref },
  owner,
  window,
  signal,
  s3Policy,
}: {
  copy: RawObjectCopy;
  owner: RawDocumentOwner;
  window: RawSourceWriteWindow;
  signal: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
}): Promise<Result<void, RawObjectCopyFailure>> => {
  const uncopyable = (message: string) =>
    Result.err(
      new RawSourceObjectCopyError({ message, fromKey, side: "source" }),
    );
  const targetRefused = (message: string, targetKey: string) =>
    Result.err(
      new RawSourceObjectCopyError({
        message,
        fromKey,
        targetKey,
        side: "target",
      }),
    );
  if (digestNamedByKey(fromKey) !== ref.sha256) {
    return uncopyable(`A copy source is not named by its digest: ${fromKey}`);
  }
  const source = await headS3ObjectWithSignal(fromKey, signal, s3Policy);
  if (source === null || source.contentLength !== ref.byteLength) {
    return uncopyable(
      `A copy source is not stored as its reference states: ${fromKey}`,
    );
  }
  const location = parseCorpusLocation(ref.location);
  if (location.type !== "object") {
    return panic(`Unexpected raw object location ${ref.location}`);
  }
  const standing = await headS3ObjectWithSignal(location.key, signal, s3Policy);
  if (standing !== null) {
    if (standing.contentLength !== ref.byteLength) {
      return targetRefused(
        `${location.key} holds another length than its reference states`,
        location.key,
      );
    }
    if (ref.byteLength > RAW_COPY_VERIFY_MAX_BYTES) {
      return Result.ok(undefined);
    }
    const mismatch = await standingRawObjectMismatch({
      key: location.key,
      owner,
      window,
      signal,
      s3Policy,
    });
    if (Result.isError(mismatch)) {
      return mismatch;
    }
    return mismatch.value === null
      ? Result.ok(undefined)
      : targetRefused(mismatch.value, location.key);
  }
  const admit = async () => {
    await window.admission?.beforeUpload(location.key);
    signal.throwIfAborted();
  };
  if (ref.byteLength > RAW_COPY_VERIFY_MAX_BYTES) {
    // Too large to hold here: copied server-side, trusted by its name.
    if (window.admission !== undefined) {
      await admit();
    }
    const open = checkWriteWindow(window);
    if (Result.isError(open)) {
      return open;
    }
    if (s3Policy === undefined) {
      const copied = await copyObject(fromKey, location.key);
      if (copied.isOk()) {
        window.admission?.onCreated(location.key);
      }
      return copied;
    }
    const copied = await Result.tryPromise({
      try: async () =>
        await copyReplayS3Object({
          sourceKey: fromKey,
          destinationKey: location.key,
          s3Policy,
          signal,
        }),
      catch: (cause) =>
        new S3PresignError({ message: "Failed to copy object", cause }),
    });
    if (copied.isOk()) {
      window.admission?.onCreated(location.key);
    }
    return copied;
  }
  const openForRead = checkWriteWindow(window);
  if (Result.isError(openForRead)) {
    return openForRead;
  }
  // The key was proven above to name the reference's digest.
  const read = await checkedPayloadReader(
    async (key) =>
      await readAdmittedCaseLawStoredRaw(
        caseLawPayloadOwnerFromSelection({
          decisionId: owner.documentId,
          generation: String(window.closesAtMs),
        }),
        key,
        RAW_COPY_VERIFY_MAX_BYTES,
        signal,
        s3Policy,
      ),
  ).read(fromKey);
  if (Result.isError(read)) {
    return isStoredPayloadMismatch(read.error)
      ? uncopyable(read.error.message)
      : read;
  }
  const bytes = read.value;
  if (bytes === null || bytes.byteLength !== ref.byteLength) {
    return uncopyable(
      `A copy source does not hold the bytes its name states: ${fromKey}`,
    );
  }
  if (window.admission !== undefined) {
    await admit();
  }
  const open = checkWriteWindow(window);
  if (Result.isError(open)) {
    return open;
  }
  const status = await createS3ObjectIfAbsent({
    contentType: ref.contentType,
    data: bytes,
    key: location.key,
    ...(s3Policy === undefined ? {} : { signal, s3Policy }),
  });
  if (status === S3_OBJECT_CREATE_STATUS.WRITTEN) {
    window.admission?.onCreated(location.key);
  } else {
    const verified = await verifyStandingCaseLawObject({
      key: location.key,
      byteLength: ref.byteLength,
      owner,
      window,
      signal,
      s3Policy,
    });
    if (Result.isError(verified)) {
      return verified;
    }
  }
  return Result.ok(undefined);
};

export class RawDocumentErasureIncompleteError extends TaggedError(
  "RawDocumentErasureIncompleteError",
)<{ message: string; prefix: string; cause?: unknown }> {}

/** Deletes an erasure keeps in flight at once. */
const RAW_DELETE_CONCURRENCY = 8;

/** Delete keys, a bounded number at a time. Deleting an absent key succeeds. */
export const deleteRawKeys = async (
  keys: readonly string[],
  signal: AbortSignal,
): Promise<void> => {
  if (keys.length === 0) {
    return;
  }
  await Promise.all(
    keys
      .slice(0, RAW_DELETE_CONCURRENCY)
      .map(async (key) => await deleteS3ObjectWithSignal(key, signal)),
  );
  await deleteRawKeys(keys.slice(RAW_DELETE_CONCURRENCY), signal);
};

/** Keys one listing round of an erasure deletes. */
const RAW_ERASE_PAGE = 100;
/** Rounds before an erasure gives up and stays a retry target. */
const RAW_ERASE_MAX_ROUNDS = 10;

/**
 * Delete every raw object one document owns: its payloads, including those
 * an earlier observation stored and a later one replaced, and its files.
 *
 * The caller keeps a failed listing, failed delete, or prefix that outlasts
 * the round bound as a retry target.
 */
export const eraseRawDocument = async ({
  signal,
  ...owner
}: RawDocumentOwner & { signal: AbortSignal }): Promise<
  Result<void, RawDocumentErasureIncompleteError>
> => {
  const prefix = rawDocumentPrefix(owner);
  const eraseRound = async (
    round: number,
  ): Promise<Result<void, RawDocumentErasureIncompleteError>> => {
    const listing = await listS3ObjectKeys({
      bucket: envBase.S3_BUCKET,
      prefix,
      maxKeys: RAW_ERASE_PAGE,
      signal,
    });
    if (listing.isErr()) {
      return Result.err(
        new RawDocumentErasureIncompleteError({
          message: listing.error.message,
          prefix,
          cause: listing.error,
        }),
      );
    }
    const keys = listing.value;
    await deleteRawKeys(keys, signal);
    if (keys.length <= RAW_ERASE_PAGE) {
      return Result.ok(undefined);
    }
    if (round >= RAW_ERASE_MAX_ROUNDS) {
      return Result.err(
        new RawDocumentErasureIncompleteError({
          message: `Raw objects remain under ${prefix}`,
          prefix,
        }),
      );
    }
    return await eraseRound(round + 1);
  };
  return await eraseRound(1);
};
