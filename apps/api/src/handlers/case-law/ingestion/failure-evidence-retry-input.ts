import { panic, Result } from "better-result";
import * as v from "valibot";

import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  type IngestionItem,
  type IngestionResult,
  type SourceAdapter,
  STORED_RAW_REPARSE_REJECTION,
  type StoredRawReparseInput,
  type StoredRawReparseRejection,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { PlainTextError } from "@stll/case-law-ingestion-core/plain-text";
import { isPlainTextQuarantineSourceDocumentId } from "@stll/case-law-ingestion-core/plain-text-assembly";
import type { SharedTextRuleId } from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import {
  decodeSourceRawEnvelope,
  decodeSourceRawEnvelopeObjects,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  type SourceRawObjectRef,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import { sha256Hex } from "@stll/sha256/bun";

import { isRecord } from "@/api/lib/type-guards";

import { planCourtListenerRecord } from "./adapters/courtlistener/plan";
import { COURTLISTENER_RECORD_VERSION } from "./adapters/courtlistener/record";
import {
  FAILURE_EVIDENCE_VERSION,
  type IngestionFailureEvidence,
} from "./pipeline/failure-evidence";
import { plainTextRefusalOf } from "./plain-text-refusal";

const SHA256 = /^[\da-f]{64}$/u;

const optionalText = v.optional(v.string());
const sidecar = v.strictObject({
  bytes: v.string(),
  contentType: v.pipe(v.string(), v.nonEmpty()),
});

// The parser receives row hints, never the rejected fulltext, AST or sections.
const retainedDecision = v.object({
  caseNumber: v.string(),
  caseNumberIsPlaceholder: v.optional(v.boolean()),
  plainTextOutcome: v.optional(
    v.object({ type: v.picklist(["accepted", "item_build_failed"]) }),
  ),
  sourceDocumentId: optionalText,
  language: v.pipe(v.string(), v.nonEmpty()),
  court: v.string(),
  ecli: optionalText,
  decisionDate: optionalText,
  decisionType: optionalText,
  sourceUrl: optionalText,
  documentUrl: optionalText,
  metadata: v.record(v.string(), v.unknown()),
  sourceRaw: optionalText,
  sourceRawBytes: optionalText,
  sourceRawObjects: v.optional(v.record(v.string(), sidecar)),
  sourceRawContentType: optionalText,
});

const retainedRecord = v.variant("type", [
  v.strictObject({ type: v.literal("decision"), decision: retainedDecision }),
  v.strictObject({
    type: v.literal("supplement"),
    supplement: v.object({ document: retainedDecision }),
  }),
  v.object({ type: v.literal("rejected") }),
  v.object({ type: v.literal("withdrawn") }),
]);

const evidenceEnvelope = v.strictObject({
  version: v.literal(FAILURE_EVIDENCE_VERSION),
  record: v.unknown(),
});

type RetainedRaw = Pick<
  IngestionResult,
  "sourceRaw" | "sourceRawBytes" | "sourceRawObjects" | "sourceRawContentType"
>;

type PreparedFailureEvidenceRetryInput = {
  type: "ready";
  input: StoredRawReparseInput;
  retained: RetainedRaw;
  decodedBytes: number;
};

export type FailureEvidenceRetryInputHold =
  | "missing-input"
  | "unsupported-input"
  | "malformed-input"
  | "digest-mismatch"
  | "input-too-large"
  | "identity-mismatch"
  | "withdrawn";

type HeldFailureEvidenceRetryInput = {
  type: "held";
  reason: FailureEvidenceRetryInputHold;
};

type ReadyFailureEvidenceRetryInput = PreparedFailureEvidenceRetryInput & {
  sourceKey: string;
};
type PreparedFailureEvidence =
  PreparedFailureEvidenceRetryInput | HeldFailureEvidenceRetryInput;
type FailureEvidenceRetryInput =
  ReadyFailureEvidenceRetryInput | HeldFailureEvidenceRetryInput;

type DecodeFailureEvidenceRetryInputOptions = Pick<
  IngestionFailureEvidence,
  "payload" | "payloadHash" | "sourceDocumentId"
> & {
  sourceKey: string;
};

type FailureEvidenceRetryInputLimits = {
  maxEncodedBytes: number;
  maxDecodedBytes: number;
};

const held = (
  reason: FailureEvidenceRetryInputHold,
): HeldFailureEvidenceRetryInput => ({ type: "held", reason });

const withinByteLimit = (text: string, limit: number): boolean =>
  text.length <= limit && Buffer.byteLength(text, "utf-8") <= limit;

const readBase64 = (value: string, remaining: number) => {
  if (value.length % 4 !== 0) {
    return Result.err(held("malformed-input"));
  }
  let padding = 0;
  if (value.endsWith("==")) {
    padding = 2;
  } else if (value.endsWith("=")) {
    padding = 1;
  }
  const size = (value.length / 4) * 3 - padding;
  if (size > remaining) {
    return Result.err(held("input-too-large"));
  }
  const bytes = Buffer.from(value, "base64");
  return bytes.length === size && bytes.toString("base64") === value
    ? Result.ok(bytes)
    : Result.err(held("malformed-input"));
};

const parseJson = (text: string) =>
  Result.try({
    try: (): unknown => JSON.parse(text),
    catch: () => held("malformed-input"),
  });

type RetainedDecision = v.InferOutput<typeof retainedDecision>;

const rowHints = (decision: RetainedDecision) => ({
  caseNumber: decision.caseNumber,
  sourceDocumentId: decision.sourceDocumentId ?? null,
  language: decision.language,
  court: decision.court,
  ecli: decision.ecli ?? null,
  decisionDate: decision.decisionDate ?? null,
  decisionType: decision.decisionType ?? null,
  sourceUrl: decision.sourceUrl ?? null,
  documentUrl: decision.documentUrl ?? null,
  metadata:
    decision.plainTextOutcome?.type === "item_build_failed"
      ? {}
      : decision.metadata,
});

type RetainedSidecars = NonNullable<RetainedRaw["sourceRawObjects"]>;

const prepareRetainedEnvelope = (
  decision: RetainedDecision,
  raw: string,
  maxDecodedBytes: number,
): PreparedFailureEvidence => {
  const parts = decodeSourceRawEnvelope(raw);
  if (parts === null) {
    return held("malformed-input");
  }
  const parsed = parseJson(raw);
  if (parsed.isErr()) {
    return parsed.error;
  }
  if (!isRecord(parsed.value)) {
    return held("malformed-input");
  }
  const declared = decodeSourceRawEnvelopeObjects(raw);
  const objectRefs = parsed.value["objects"];
  if (
    objectRefs !== undefined &&
    (!isRecord(objectRefs) ||
      Object.keys(objectRefs).length !== Object.keys(declared).length)
  ) {
    return held("malformed-input");
  }
  const rawByteLength = Buffer.byteLength(raw, "utf-8");
  let retainedBytes = 0;
  const captured = new Map<string, RetainedSidecars[string]>();
  const referenceEntries: [string, SourceRawObjectRef][] = [];
  const resolvedBytes = new Map<string, Uint8Array>();
  for (const [part, object] of Object.entries(
    decision.sourceRawObjects ?? {},
  )) {
    const bytes = readBase64(
      object.bytes,
      maxDecodedBytes - rawByteLength - retainedBytes,
    );
    if (bytes.isErr()) {
      return bytes.error;
    }
    retainedBytes += bytes.value.byteLength;
    const sha256 = sha256Hex(bytes.value);
    const ref = Object.hasOwn(declared, part) ? declared[part] : undefined;
    if (
      ref !== undefined &&
      (ref.sha256 !== sha256 ||
        ref.byteLength !== bytes.value.byteLength ||
        ref.contentType !== object.contentType)
    ) {
      return held("digest-mismatch");
    }
    // Local references have no corpus or publisher address.
    const location = `retained:${sha256}`;
    referenceEntries.push([
      part,
      {
        location,
        sha256,
        byteLength: bytes.value.byteLength,
        contentType: object.contentType,
      },
    ]);
    resolvedBytes.set(location, bytes.value);
    captured.set(part, { bytes: bytes.value, contentType: object.contentType });
  }
  if (Object.keys(declared).some((part) => !captured.has(part))) {
    return held("missing-input");
  }
  const canonicalRaw =
    Object.keys(declared).length === 0 ? raw : encodeSourceRawEnvelope(parts);
  const parserRaw =
    captured.size === 0
      ? raw
      : encodeSourceRawEnvelope(parts, Object.fromEntries(referenceEntries));
  const decodedBytes = Buffer.byteLength(parserRaw, "utf-8") + retainedBytes;
  if (decodedBytes > maxDecodedBytes) {
    return held("input-too-large");
  }
  return {
    type: "ready",
    decodedBytes,
    input: {
      ...rowHints(decision),
      raw: new TextEncoder().encode(parserRaw),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      // The admitted capture owns both the rewritten envelope and its local
      // sidecars. Parser arguments cannot reach a storage client.
      readObject: async (location) =>
        await Promise.resolve(Result.ok(resolvedBytes.get(location) ?? null)),
    },
    retained: {
      sourceRaw: canonicalRaw,
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      ...(captured.size === 0
        ? {}
        : { sourceRawObjects: Object.fromEntries(captured) }),
    },
  };
};

const prepareRetainedDecision = (
  decision: RetainedDecision,
  expectedSourceDocumentId: string | null,
  maxDecodedBytes: number,
): PreparedFailureEvidence => {
  const hints = rowHints(decision);
  if (
    expectedSourceDocumentId !== null &&
    expectedSourceDocumentId !== hints.sourceDocumentId
  ) {
    return held("identity-mismatch");
  }
  if (
    (hints.sourceDocumentId !== null &&
      isPlainTextQuarantineSourceDocumentId(hints.sourceDocumentId)) ||
    (hints.sourceDocumentId === null && decision.caseNumberIsPlaceholder)
  ) {
    return held("unsupported-input");
  }
  const contentType = decision.sourceRawContentType ?? null;
  const hasSidecars = Object.keys(decision.sourceRawObjects ?? {}).length > 0;
  if (decision.sourceRawBytes !== undefined) {
    if (hasSidecars || contentType === SOURCE_RAW_ENVELOPE_CONTENT_TYPE) {
      return held("unsupported-input");
    }
    const raw = readBase64(decision.sourceRawBytes, maxDecodedBytes);
    if (raw.isErr()) {
      return raw.error;
    }
    if (raw.value.length === 0) {
      return held("missing-input");
    }
    return {
      type: "ready",
      decodedBytes: raw.value.byteLength,
      input: { ...hints, raw: raw.value, contentType },
      retained: {
        sourceRawBytes: raw.value,
        sourceRawContentType: decision.sourceRawContentType,
      },
    };
  }
  const raw = decision.sourceRaw;
  if (raw === undefined || raw.length === 0) {
    return held("missing-input");
  }
  if (!withinByteLimit(raw, maxDecodedBytes)) {
    return held("input-too-large");
  }
  if (contentType === SOURCE_RAW_ENVELOPE_CONTENT_TYPE) {
    return prepareRetainedEnvelope(decision, raw, maxDecodedBytes);
  }
  if (hasSidecars) {
    return held("unsupported-input");
  }
  const encoded = new TextEncoder().encode(raw);
  return {
    type: "ready",
    decodedBytes: encoded.byteLength,
    input: { ...hints, raw: encoded, contentType },
    retained: {
      sourceRaw: raw,
      sourceRawContentType: decision.sourceRawContentType,
    },
  };
};

const isCourtListenerRecordCandidate = (record: unknown): boolean =>
  typeof record === "object" &&
  record !== null &&
  "version" in record &&
  record.version === COURTLISTENER_RECORD_VERSION &&
  "cluster" in record &&
  "docket" in record &&
  "court" in record &&
  "opinions" in record;

const prepareCourtListenerInput = (
  record: unknown,
  sourceDocumentId: string | null,
  maxDecodedBytes: number,
): PreparedFailureEvidence => {
  // The import's planner validates the complete record and derives the same
  // row hints and envelope its normal import would write.
  const plan = planCourtListenerRecord(record);
  if (plan.isErr()) {
    return held("malformed-input");
  }
  // A record that failed its import has no mapped text to read a printed
  // date from, so its row hint is the cluster's date_filed.
  return prepareRetainedDecision(
    { ...plan.value, decisionDate: plan.value.dateFiled },
    sourceDocumentId,
    maxDecodedBytes,
  );
};

/** Verify the stored observation before making any bytes available to replay. */
export const decodeFailureEvidenceRetryInput = (
  {
    payload,
    payloadHash,
    sourceDocumentId,
    sourceKey,
  }: DecodeFailureEvidenceRetryInputOptions,
  { maxEncodedBytes, maxDecodedBytes }: FailureEvidenceRetryInputLimits,
): FailureEvidenceRetryInput => {
  if (
    !Number.isSafeInteger(maxEncodedBytes) ||
    !Number.isSafeInteger(maxDecodedBytes) ||
    maxEncodedBytes < 0 ||
    maxDecodedBytes < 0
  ) {
    return panic("Invalid retained ingestion evidence byte limits");
  }
  if (payload.length === 0) {
    return held("missing-input");
  }
  if (!withinByteLimit(payload, maxEncodedBytes)) {
    return held("input-too-large");
  }
  if (!SHA256.test(payloadHash) || sha256Hex(payload) !== payloadHash) {
    return held("digest-mismatch");
  }
  const json = parseJson(payload);
  if (json.isErr()) {
    return json.error;
  }
  const prepared = prepareEvidenceRecord({
    record: json.value,
    sourceKey,
    sourceDocumentId,
    maxDecodedBytes,
  });
  return prepared.type === "ready" ? { ...prepared, sourceKey } : prepared;
};

type PrepareEvidenceRecordOptions = {
  record: unknown;
  sourceKey: string;
  sourceDocumentId: string | null;
  maxDecodedBytes: number;
};

const prepareEvidenceRecord = ({
  record,
  sourceKey,
  sourceDocumentId,
  maxDecodedBytes,
}: PrepareEvidenceRecordOptions): PreparedFailureEvidence => {
  const envelope = v.safeParse(evidenceEnvelope, record);
  const content = envelope.success ? envelope.output.record : record;
  if (
    sourceKey === IMPORT_SOURCE_KEYS.COURTLISTENER &&
    isCourtListenerRecordCandidate(content)
  ) {
    return prepareCourtListenerInput(
      content,
      sourceDocumentId,
      maxDecodedBytes,
    );
  }
  if (!envelope.success) {
    return held(
      isRecord(record) &&
        typeof record["version"] === "number" &&
        record["version"] !== FAILURE_EVIDENCE_VERSION &&
        "record" in record
        ? "unsupported-input"
        : "malformed-input",
    );
  }
  const captured = v.safeParse(retainedRecord, content);
  if (!captured.success) {
    return held("malformed-input");
  }
  switch (captured.output.type) {
    case "withdrawn":
      return held("withdrawn");
    case "rejected":
      return held("missing-input");
    case "decision":
      return prepareRetainedDecision(
        captured.output.decision,
        sourceDocumentId,
        maxDecodedBytes,
      );
    case "supplement":
      return prepareRetainedDecision(
        captured.output.supplement.document,
        sourceDocumentId,
        maxDecodedBytes,
      );
    default:
      captured.output satisfies never;
      return panic("Unhandled retained failure evidence record");
  }
};

type FailureEvidenceRetryParserRegistration = {
  key: string;
  source: Pick<SourceAdapter, "reparseStoredRaw">;
};

type RederiveFailureEvidenceOptions = {
  decoded: ReadyFailureEvidenceRetryInput;
  registration: FailureEvidenceRetryParserRegistration | undefined;
  signal?: AbortSignal;
};

export type FailureEvidenceRederivation =
  | { type: "ready"; item: IngestionItem }
  | HeldFailureEvidenceRetryInput
  | {
      type: "refused";
      reason: StoredRawReparseRejection;
      refusedTextRule?: SharedTextRuleId;
    }
  | { type: "failed"; error: unknown };

const refusedPlainText = (
  error: PlainTextError,
): FailureEvidenceRederivation => ({
  type: "refused",
  ...plainTextRefusalOf(error),
});

/** Only the registration's stored-input parser receives the retained capture. */
export const rederiveFailureEvidenceFromStoredRaw = async ({
  decoded,
  registration,
  signal,
}: RederiveFailureEvidenceOptions): Promise<FailureEvidenceRederivation> => {
  if (registration !== undefined && registration.key !== decoded.sourceKey) {
    return held("identity-mismatch");
  }
  const reparse = registration?.source.reparseStoredRaw;
  if (reparse === undefined) {
    return held("unsupported-input");
  }
  const parsed = await Result.tryPromise({
    try: async () => {
      signal?.throwIfAborted();
      const outcome = await reparse(decoded.input);
      signal?.throwIfAborted();
      return outcome;
    },
    catch: (error) => error,
  });
  if (parsed.isErr()) {
    return parsed.error instanceof PlainTextError
      ? refusedPlainText(parsed.error)
      : { type: "failed", error: parsed.error };
  }
  const outcome = parsed.value;
  if (outcome.type === "rejected") {
    const refusedTextRule =
      outcome.status === undefined ? outcome.refusedTextRule : undefined;
    return {
      type: "refused",
      reason: outcome.rejection,
      ...(refusedTextRule === undefined ? {} : { refusedTextRule }),
    };
  }
  const decision =
    outcome.type === "parsed" ? outcome.result : outcome.supplement.document;
  if (decision.plainTextOutcome.type === "item_build_failed") {
    return refusedPlainText(decision.plainTextOutcome.error);
  }
  const selected = decoded.input;
  const recordedCaseNumber =
    outcome.type === "parsed" && outcome.legacyCaseNumber !== undefined
      ? outcome.legacyCaseNumber
      : decision.caseNumber;
  const namesSelectedDecision =
    selected.sourceDocumentId === null
      ? recordedCaseNumber === selected.caseNumber &&
        decision.language === selected.language
      : decision.sourceDocumentId === selected.sourceDocumentId;
  if (!namesSelectedDecision) {
    return {
      type: "refused",
      reason: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    };
  }
  // An adapter that retains the parser input can otherwise return the local
  // envelope as sourceRaw. Hand the writer the original captured bytes.
  const retained = {
    ...decision,
    sourceRaw: decoded.retained.sourceRaw,
    sourceRawBytes: decoded.retained.sourceRawBytes,
    sourceRawObjects: decoded.retained.sourceRawObjects,
    sourceRawContentType: decoded.retained.sourceRawContentType,
  };
  return outcome.type === "parsed"
    ? { type: "ready", item: { type: "decision", decision: retained } }
    : {
        type: "ready",
        item: {
          type: "supplement",
          supplement: {
            ...outcome.supplement,
            document: {
              ...retained,
              sourceDocumentId: outcome.supplement.document.sourceDocumentId,
            },
          },
        },
      };
};
