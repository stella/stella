import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import { STATED_DATE_RELATIONS } from "@stll/api-contract/provision-applied-version";
import type {
  APPLIED_VERSION_BASES,
  AppliedProvisionVersion,
} from "@stll/api-contract/provision-applied-version";
import { declareFingerprintFields } from "@stll/errors/fingerprint-fields";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import { provisionReferenceSchema } from "@stll/legal-ast/provision-reference";
import { READER_TEXT_FIELDS } from "@stll/legal-ast/reader-text-quote";
import type { ReaderTextField } from "@stll/legal-ast/reader-text-quote";
import { sha256Hex } from "@stll/sha256/browser";

import type { CitedWindow } from "./provision-citation-profile";
// The canonical national owner reads its own stored envelope.
import { decodeProvisionSelectionWire } from "./provision-path-schema";
import type { ProvisionSelectionDecodeError } from "./provision-path-schema";

export const REFERENCE_BLOB_VERSION = 1;
export const REFERENCE_BLOB_MAX_BYTES = 16 * 1024 * 1024;
const index = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const revision = v.pipe(index, v.minValue(1));
const label = v.pipe(v.string(), v.minLength(1), v.maxLength(1024));
const digest = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u));
export const referenceDecisionDateSchema = v.nullable(
  v.pipe(v.string(), v.isoDate()),
);
const spanRefs = v.pipe(v.array(index), v.minLength(1));
export const referenceSpanSchema = v.strictTuple([index, index, index, index]);
export type ReferenceSpan = v.InferOutput<typeof referenceSpanSchema>;
const pieceSchema = v.strictObject({
  field: v.picklist(READER_TEXT_FIELDS),
  id: index,
  utf16Length: index,
});
const identitySchema = v.variant("type", [
  v.strictObject({
    type: v.literal("instrument"),
    namespace: index,
    identifier: index,
  }),
  v.strictObject({
    type: v.literal("decision"),
    namespace: index,
    identifier: index,
    court: v.nullable(index),
    docket: v.nullable(index),
    date: referenceDecisionDateSchema,
  }),
]);
export type ReferenceIdentity = v.InferOutput<typeof identitySchema>;
const citedWindowSchema = v.strictObject({
  citedFrom: v.exactOptional(v.pipe(v.string(), v.isoDate())),
  citedUntil: v.exactOptional(v.pipe(v.string(), v.isoDate())),
}) satisfies v.GenericSchema<CitedWindow>;
const dateWindowCandidateSchema = v.strictObject({
  ref: index,
  ...citedWindowSchema.entries,
});
const dateWindowIdentityEntries = {
  type: v.literal("date-window"),
  printedName: index,
  printedSpanRefs: spanRefs,
  candidates: v.pipe(v.array(dateWindowCandidateSchema), v.minLength(1)),
};
const targetIdentitySchema = v.variant("type", [
  v.strictObject({ type: v.literal("determined"), ref: index }),
  v.strictObject({
    type: v.literal("ambiguous"),
    candidateRefs: v.pipe(v.array(index), v.minLength(2)),
    reason: v.picklist([
      "ambiguous-title",
      "ambiguous-identifier",
      "multiple-candidates",
    ]),
    evidenceSpanRefs: spanRefs,
  }),
  v.variant("manner", [
    v.strictObject({
      ...dateWindowIdentityEntries,
      manner: v.picklist(["window", "default", "default-undated"]),
      selection: v.strictObject({
        type: v.literal("selected"),
        candidate: index,
      }),
    }),
    v.strictObject({
      ...dateWindowIdentityEntries,
      manner: v.null(),
      selection: v.strictObject({ type: v.literal("unselected") }),
    }),
  ]),
  v.strictObject({
    type: v.literal("undetermined"),
    reason: v.picklist([
      "grammar-unresolved",
      "missing-identifier",
      "missing-instrument",
      "unsupported-identity",
      "date-window-only",
    ]),
    printedSpanRefs: spanRefs,
  }),
]);
const pathSchema = v.variant("type", [
  v.strictObject({ type: v.literal("none") }),
  v.strictObject({
    type: v.literal("national"),
    wire: index,
  }),
  v.strictObject({
    type: v.literal("eu"),
    version: v.literal(1),
    reference: v.strictObject(provisionReferenceSchema.entries),
  }),
  v.strictObject({
    type: v.literal("unsupported"),
    reason: v.literal("path-unsupported"),
    printedSpanRefs: spanRefs,
  }),
]);
const antecedent = v.strictObject({ occurrence: index, target: index });
const bindingSchema = v.variant("type", [
  v.strictObject({
    type: v.picklist(["number", "alias", "title"]),
    spanRefs,
  }),
  v.strictObject({
    type: v.picklist(["definition", "carry-over"]),
    spanRefs,
    antecedent,
  }),
  v.strictObject({
    type: v.literal("decision-identity"),
    courtSpanRefs: v.array(index),
    docketSpanRefs: v.array(index),
    dateSpanRefs: v.array(index),
  }),
  v.strictObject({
    type: v.literal("unavailable"),
    reason: v.picklist(["exporter-evidence-missing", "identity-undetermined"]),
  }),
]);
type StatedDate = Omit<
  Extract<AppliedProvisionVersion, { type: "stated_date" }>,
  "evidence"
> & { evidenceSpanRefs: number[] };
type StatedVersion = Omit<
  Extract<AppliedProvisionVersion, { type: "stated_version" }>,
  "evidence" | "amendmentWorkIdentifier"
> & { amendmentWorkIdentifier: number; evidenceSpanRefs: number[] };
const statedDateSchema = v.strictObject({
  type: v.literal("stated_date"),
  date: v.pipe(v.string(), v.isoDate()),
  relation: v.picklist(STATED_DATE_RELATIONS),
  evidenceSpanRefs: spanRefs,
}) satisfies v.GenericSchema<StatedDate>;
const statedVersionSchema = v.strictObject({
  type: v.literal("stated_version"),
  amendmentWorkIdentifier: index,
  evidenceSpanRefs: spanRefs,
}) satisfies v.GenericSchema<StatedVersion>;
const statedSchema = v.variant("type", [statedDateSchema, statedVersionSchema]);
const knownVersionSchemas = {
  not_stated: v.strictObject({ type: v.literal("not_stated") }),
  stated_date: statedDateSchema,
  stated_version: statedVersionSchema,
} satisfies Record<(typeof APPLIED_VERSION_BASES)[number], v.GenericSchema>;
const appliedVersionSchema = v.variant("type", [
  knownVersionSchemas.not_stated,
  knownVersionSchemas.stated_date,
  knownVersionSchemas.stated_version,
  v.strictObject({
    type: v.literal("ambiguous_statements"),
    statements: v.pipe(v.array(statedSchema), v.minLength(2)),
  }),
  v.strictObject({
    type: v.literal("unavailable"),
    reason: v.literal("not-extracted"),
  }),
]);
export const referenceTargetSchema = v.strictObject({
  kind: v.picklist(["provision", "instrument", "decision"]),
  identity: targetIdentitySchema,
  path: pathSchema,
  binding: bindingSchema,
  appliedVersion: appliedVersionSchema,
  placement: v.variant("type", [
    v.strictObject({
      type: v.picklist(["exact", "shared"]),
      tokenRefs: spanRefs,
    }),
    v.strictObject({
      type: v.literal("unprinted"),
      reason: v.literal("range-interior"),
    }),
    v.strictObject({
      type: v.literal("unavailable"),
      reason: v.picklist(["token-evidence-missing", "identity-undetermined"]),
    }),
  ]),
});
export type ReferenceTarget = v.InferOutput<typeof referenceTargetSchema>;
export const referenceOccurrenceSchema = v.strictObject({
  mention: spanRefs,
  tokens: v.array(index),
  targets: v.array(referenceTargetSchema),
  recognition: v.variant("type", [
    v.strictObject({ type: v.literal("reference") }),
    v.strictObject({
      type: v.literal("not-a-reference"),
      reason: v.picklist(["literal-nonreference", "structural-label"]),
      ruleId: index,
      evidenceSpanRefs: spanRefs,
    }),
    v.strictObject({
      type: v.literal("undeterminable"),
      reason: v.picklist([
        "grammar-unresolved",
        "ambiguous-identity",
        "insufficient-evidence",
      ]),
      evidenceSpanRefs: spanRefs,
    }),
    v.strictObject({
      type: v.literal("unsupported"),
      reason: v.picklist([
        "unsupported-jurisdiction",
        "unsupported-reference-kind",
        "unsupported-grammar",
        "unsupported-path",
      ]),
      printedSpanRefs: spanRefs,
    }),
  ]),
  expansion: v.variant("type", [
    v.strictObject({ type: v.literal("complete") }),
    v.strictObject({
      type: v.literal("truncated"),
      reason: v.literal("range-cap"),
    }),
  ]),
});
export type ReferenceOccurrence = v.InferOutput<
  typeof referenceOccurrenceSchema
>;
const contextSchema = v.strictObject({
  decisionDate: referenceDecisionDateSchema,
  caseNumberType: v.picklist(DECISION_PRIMARY_REFERENCE_TYPES),
});
export const referenceBlobIdentitySchema = v.strictObject({
  decisionId: label,
  sourceId: label,
  country: v.picklist(CASE_LAW_JURISDICTIONS),
  language: label,
  context: contextSchema,
  content: v.variant("type", [
    v.strictObject({ type: v.literal("corpus-content"), sha256: digest }),
    v.strictObject({ type: v.literal("served-input"), sha256: digest }),
  ]),
  extraction: v.strictObject({ revision: label, codeFingerprint: digest }),
  provenance: v.variant("type", [
    v.strictObject({ type: v.literal("unavailable") }),
    v.strictObject({
      type: v.literal("recorded"),
      publisherDocumentId: label,
      rawPayloadSha256: digest,
      parserRevision: label,
    }),
  ]),
});
export type ReferenceBlobIdentity = v.InferOutput<
  typeof referenceBlobIdentitySchema
>;
const coverageSchema = v.variant("type", [
  v.strictObject({ type: v.literal("scanned") }),
  v.strictObject({
    type: v.literal("unavailable"),
    reason: v.picklist([
      "not-extracted",
      "unsupported-jurisdiction",
      "unsupported-language",
      "unsupported-field",
      "source-unavailable",
      "invalid-input",
      "extraction-failed",
    ]),
  }),
]);
export type ReferenceCoverage = v.InferOutput<typeof coverageSchema>;
export const decisionReferenceBlobSchema = v.strictObject({
  format: v.literal("stella-reference-blob"),
  formatVersion: v.literal(REFERENCE_BLOB_VERSION),
  identity: referenceBlobIdentitySchema,
  scope: v.picklist(["piece-local", "document"]),
  coordinates: v.strictObject({
    normalizerRevision: revision,
    displayRevision: revision,
    coordinateSpaceSha256: digest,
  }),
  strings: v.array(v.pipe(v.string(), v.minLength(1))),
  pieces: v.pipe(v.array(pieceSchema), v.minLength(1)),
  spans: v.array(referenceSpanSchema),
  identities: v.array(identitySchema),
  occurrences: v.array(referenceOccurrenceSchema),
  coverage: v.array(coverageSchema),
});
export type DecisionReferenceBlob = v.InferOutput<
  typeof decisionReferenceBlobSchema
>;
export type ReferenceCoordinatePiece = {
  field: ReaderTextField;
  pieceId: string;
  text: string;
};
export type ReferenceCoordinateContext = v.InferOutput<typeof contextSchema>;
export type ReferenceCoordinateSnapshot = {
  normalizerRevision: number;
  displayRevision: number;
  context: ReferenceCoordinateContext;
  pieces: ReferenceCoordinatePiece[];
};
export const REFERENCE_BLOB_FAILURES = [
  "shape",
  "syntax",
  "oversized",
  "canonical",
  "hash",
  "coordinates",
  "coverage",
  "span",
  "occurrence",
  "target",
  "binding",
  "version",
  "format-version-unknown",
] as const;
export type ReferenceBlobFailure = (typeof REFERENCE_BLOB_FAILURES)[number];
export class ReferenceBlobError extends TaggedError("ReferenceBlobError")<{
  message: string;
  reason: ReferenceBlobFailure;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}
const failure = (reason: ReferenceBlobFailure): ReferenceBlobError =>
  new ReferenceBlobError({
    message: `Invalid reference blob: ${reason}`,
    reason,
  });
type PathReadLimitation = "path-variant-unknown" | "path-malformed";
const NATIONAL_PATH_LIMITATION = {
  "unknown-variant": "path-variant-unknown",
  malformed: "path-malformed",
} as const satisfies Record<
  ProvisionSelectionDecodeError["reason"],
  PathReadLimitation
>;
export type DegradedPathTarget = Omit<ReferenceTarget, "kind" | "path"> & {
  kind: "instrument" | "decision";
  path: { type: "unavailable"; reason: PathReadLimitation };
};
export type ReferenceReadBlob = Omit<DecisionReferenceBlob, "occurrences"> & {
  occurrences: (Omit<ReferenceOccurrence, "targets"> & {
    targets: (ReferenceTarget | DegradedPathTarget)[];
  })[];
};
export type ReferenceBlobRead = Result<
  {
    readonly originalJson: string;
    model: ReferenceReadBlob;
    degradations: {
      occurrence: number;
      target: number;
      reason: PathReadLimitation;
    }[];
    coordinateVerification: "anchored-coordinates-verified" | "structural-only";
  },
  ReferenceBlobError
>;
export type ReferenceBlobEncoding = {
  canonicalJson: string;
  blobSha256: string;
};

/** Finite JSON owned by the codec; rejects cycles, accessors and unsupported values. */
export const canonicalReferenceJson = (
  value: unknown,
): Result<string, ReferenceBlobError> => {
  const operation = Result.try({
    try: () => {
      const chunks: string[] = [];
      const parents = new Set<object>();
      const append = (text: string): Result<void, ReferenceBlobError> => {
        chunks.push(text);
        return Result.ok(undefined);
      };
      const write = (
        item: unknown,
        depth: number,
      ): Result<void, ReferenceBlobError> => {
        if (depth > 128) {
          return Result.err(failure("canonical"));
        }
        if (item === null || typeof item === "boolean") {
          return append(JSON.stringify(item));
        }
        if (typeof item === "string") {
          return append(JSON.stringify(item));
        }
        if (typeof item === "number") {
          return Number.isSafeInteger(item)
            ? append(JSON.stringify(item))
            : Result.err(failure("canonical"));
        }
        if (typeof item !== "object" || parents.has(item)) {
          return Result.err(failure("canonical"));
        }
        const array = Array.isArray(item);
        if (
          !array &&
          Object.getPrototypeOf(item) !== Object.prototype &&
          Object.getPrototypeOf(item) !== null
        ) {
          return Result.err(failure("canonical"));
        }
        if (Object.getOwnPropertySymbols(item).length !== 0) {
          return Result.err(failure("canonical"));
        }
        const descriptors = Object.getOwnPropertyDescriptors(item);
        if (array && Object.keys(descriptors).length !== item.length + 1) {
          return Result.err(failure("canonical"));
        }
        const keys = array
          ? Array.from({ length: item.length }, (_, position) =>
              String(position),
            )
          : Object.keys(descriptors).toSorted();
        parents.add(item);
        const opening = append(array ? "[" : "{");
        if (opening.isErr()) {
          return opening;
        }
        for (const [position, key] of keys.entries()) {
          const descriptor = descriptors[key];
          if (
            !descriptor ||
            !("value" in descriptor) ||
            !descriptor.enumerable
          ) {
            return Result.err(failure("canonical"));
          }
          if (position > 0) {
            const separator = append(",");
            if (separator.isErr()) {
              return separator;
            }
          }
          if (!array) {
            const name = append(`${JSON.stringify(key)}:`);
            if (name.isErr()) {
              return name;
            }
          }
          const child = write(descriptor.value, depth + 1);
          if (child.isErr()) {
            return child;
          }
        }
        parents.delete(item);
        return append(array ? "]" : "}");
      };
      const written = write(value, 0);
      return written.isErr()
        ? Result.err(written.error)
        : Result.ok(chunks.join(""));
    },
    catch: () => failure("canonical"),
  });
  return operation.isErr() ? Result.err(operation.error) : operation.value;
};

const snapshotSchema = v.strictObject({
  normalizerRevision: revision,
  displayRevision: revision,
  context: contextSchema,
  pieces: v.pipe(
    v.array(
      v.strictObject({
        field: v.picklist(READER_TEXT_FIELDS),
        pieceId: label,
        text: v.string(),
      }),
    ),
    v.minLength(1),
  ),
});
/** All property reads and schema parsing are inside this single total boundary. */
export const captureReferenceCoordinateSnapshot = (
  input: unknown,
): Result<ReferenceCoordinateSnapshot, ReferenceBlobError> => {
  const attempt = Result.try({
    try: () => {
      const parsed = v.safeParse(snapshotSchema, input);
      if (!parsed.success) {
        return Result.err(failure("coordinates"));
      }
      const value = parsed.output;
      const ids = new Set<string>();
      let characters = 0;
      const pieces: ReferenceCoordinatePiece[] = [];
      for (const piece of value.pieces) {
        if (ids.has(piece.pieceId)) {
          return Result.err(failure("coordinates"));
        }
        ids.add(piece.pieceId);
        characters += piece.text.length;
        pieces.push({
          field: piece.field,
          pieceId: piece.pieceId,
          text: piece.text,
        });
      }
      if (characters === 0) {
        return Result.err(failure("coordinates"));
      }
      return Result.ok({
        normalizerRevision: value.normalizerRevision,
        displayRevision: value.displayRevision,
        context: {
          decisionDate: value.context.decisionDate,
          caseNumberType: value.context.caseNumberType,
        },
        pieces,
      });
    },
    catch: () => failure("coordinates"),
  });
  return attempt.isErr() ? Result.err(attempt.error) : attempt.value;
};
type VerifiedCoordinates = {
  snapshot: ReferenceCoordinateSnapshot;
  coordinateSpaceSha256: string;
};
const verifyCoordinates = async (
  input: unknown,
): Promise<Result<VerifiedCoordinates, ReferenceBlobError>> => {
  const captured = captureReferenceCoordinateSnapshot(input);
  if (captured.isErr()) {
    return Result.err(captured.error);
  }
  // Owned primitive copies are captured before awaiting the digest. The caller
  // cannot mutate the text used later for quote verification during this await.
  const snapshot = captured.value;
  const encoded = JSON.stringify([
    "stella-reference",
    REFERENCE_BLOB_VERSION,
    "anchored-coordinates",
    snapshot.normalizerRevision,
    snapshot.displayRevision,
    snapshot.pieces.map(({ field, pieceId, text }) => [field, pieceId, text]),
  ]);
  const hashed = await Result.tryPromise({
    try: async () => await sha256Hex(encoded),
    catch: () => failure("hash"),
  });
  return hashed.map((coordinateSpaceSha256) => ({
    snapshot,
    coordinateSpaceSha256,
  }));
};
const boundary = async <T>(
  run: () => Promise<Result<T, ReferenceBlobError>>,
  reason: ReferenceBlobFailure,
): Promise<Result<T, ReferenceBlobError>> => {
  const attempt = await Result.tryPromise({
    try: run,
    catch: () => failure(reason),
  });
  return attempt.isErr() ? Result.err(attempt.error) : attempt.value;
};

const compareSpan = (a: ReferenceSpan, b: ReferenceSpan): number =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const shapeOf = (
  value: unknown,
): Result<DecisionReferenceBlob, ReferenceBlobError> => {
  const parsed = Result.try({
    try: () => v.safeParse(decisionReferenceBlobSchema, value),
    catch: () => failure("shape"),
  });
  if (parsed.isErr()) {
    return Result.err(parsed.error);
  }
  return parsed.value.success
    ? Result.ok(parsed.value.output)
    : Result.err(failure("shape"));
};

type NameGap = { name: string; start: number; end: number };
const whitespaceGap = ({ name, start, end }: NameGap): boolean => {
  for (let at = start; at < end; at += 1) {
    if (!/\s/u.test(name.charAt(at))) {
      return false;
    }
  }
  return start <= end;
};
/** Exact anchored quotes, with only owner-supplied whitespace outside anchors. */
const matchesPrintedName = (
  name: string,
  quotes: (string | undefined)[],
): boolean => {
  const first = quotes.at(0);
  const last = quotes.at(-1);
  if (first === undefined || last === undefined) {
    return false;
  }
  if (quotes.length === 1) {
    return name === first;
  }
  if (!name.startsWith(first) || !name.endsWith(last)) {
    return false;
  }
  let at = first.length;
  const end = name.length - last.length;
  for (const quote of quotes.slice(1, -1)) {
    if (quote === undefined) {
      return false;
    }
    const found = name.indexOf(quote, at);
    if (
      found === -1 ||
      found + quote.length > end ||
      !whitespaceGap({ name, start: at, end: found })
    ) {
      return false;
    }
    at = found + quote.length;
  }
  return whitespaceGap({ name, start: at, end });
};

type NationalWireCache = Map<
  string,
  ReturnType<typeof decodeProvisionSelectionWire>
>;
const readNationalWire = (raw: string, cache: NationalWireCache) => {
  const cached = cache.get(raw);
  if (cached !== undefined) {
    return cached;
  }
  const decoded = decodeProvisionSelectionWire(raw);
  cache.set(raw, decoded);
  return decoded;
};
type ValidationSource =
  { type: "writer" } | { type: "read-view"; nationalWires: NationalWireCache };

type ValidationCheck = ReferenceBlobFailure | undefined;
type FragmentOptions = {
  blob: DecisionReferenceBlob;
  refs: number[];
  allowEmpty?: boolean;
  currentPiece?: number;
};
const readFragments = ({
  blob,
  refs,
  allowEmpty = false,
  currentPiece,
}: FragmentOptions): ReferenceSpan[] | null => {
  if (!allowEmpty && refs.length === 0) {
    return null;
  }
  const result: ReferenceSpan[] = [];
  let previous: ReferenceSpan | undefined;
  for (const ref of refs) {
    const span = blob.spans.at(ref);
    if (
      !span ||
      (previous !== undefined &&
        (compareSpan(previous, span) >= 0 ||
          (previous[0] === span[0] && previous[2] > span[1])))
    ) {
      return null;
    }
    if (
      blob.scope === "piece-local" &&
      currentPiece !== undefined &&
      span[0] !== currentPiece
    ) {
      return null;
    }
    result.push(span);
    previous = span;
  }
  return result;
};
const before = (earlier: ReferenceSpan, later: ReferenceSpan): boolean =>
  earlier[0] < later[0] || (earlier[0] === later[0] && earlier[2] <= later[1]);
const checkPieceTable = (blob: DecisionReferenceBlob): ValidationCheck => {
  if (new Set(blob.strings).size !== blob.strings.length) {
    return "shape";
  }
  const ids = new Set<string>();
  let characters = 0;
  for (const piece of blob.pieces) {
    const id = blob.strings.at(piece.id);
    if (id === undefined || ids.has(id)) {
      return "coordinates";
    }
    ids.add(id);
    characters += piece.utf16Length;
  }
  return characters === 0 ? "coordinates" : undefined;
};
const checkSpanTable = (blob: DecisionReferenceBlob): ValidationCheck => {
  const positions = new Set<string>();
  for (const [pieceIndex, start, end, quoteRef] of blob.spans) {
    const piece = blob.pieces.at(pieceIndex);
    const quote = blob.strings.at(quoteRef);
    const key = JSON.stringify([pieceIndex, start, end]);
    if (
      !piece ||
      start >= end ||
      end > piece.utf16Length ||
      quote === undefined ||
      quote.length !== end - start ||
      positions.has(key)
    ) {
      return "span";
    }
    positions.add(key);
  }
  return undefined;
};
const checkIdentityTable = (blob: DecisionReferenceBlob): ValidationCheck => {
  const keys = new Set<string>();
  for (const identity of blob.identities) {
    const refs =
      identity.type === "instrument"
        ? [identity.namespace, identity.identifier]
        : [
            identity.namespace,
            identity.identifier,
            ...[identity.court, identity.docket].filter(
              (ref): ref is number => ref !== null,
            ),
          ];
    if (refs.some((ref) => blob.strings.at(ref) === undefined)) {
      return "target";
    }
    const encoded = canonicalReferenceJson(identity);
    if (encoded.isErr()) {
      return encoded.error.reason;
    }
    if (keys.has(encoded.value)) {
      return "target";
    }
    keys.add(encoded.value);
  }
  return undefined;
};
const checkCoordinates = (
  blob: DecisionReferenceBlob,
  verified: VerifiedCoordinates,
): ValidationCheck => {
  const actual = verified.snapshot;
  if (
    verified.coordinateSpaceSha256 !== blob.coordinates.coordinateSpaceSha256 ||
    actual.normalizerRevision !== blob.coordinates.normalizerRevision ||
    actual.displayRevision !== blob.coordinates.displayRevision ||
    actual.context.decisionDate !== blob.identity.context.decisionDate ||
    actual.context.caseNumberType !== blob.identity.context.caseNumberType ||
    actual.pieces.length !== blob.pieces.length
  ) {
    return "coordinates";
  }
  for (const [position, piece] of actual.pieces.entries()) {
    const stored = blob.pieces.at(position);
    if (
      !stored ||
      stored.field !== piece.field ||
      blob.strings.at(stored.id) !== piece.pieceId ||
      stored.utf16Length !== piece.text.length
    ) {
      return "coordinates";
    }
  }
  for (const [piece, start, end, quote] of blob.spans) {
    if (
      actual.pieces.at(piece)?.text.slice(start, end) !== blob.strings.at(quote)
    ) {
      return "span";
    }
  }
  return undefined;
};
const checkTokens = (
  mention: ReferenceSpan[],
  tokens: ReferenceSpan[],
): ValidationCheck => {
  let cursor = 0;
  for (const token of tokens) {
    let part = mention.at(cursor);
    while (
      part !== undefined &&
      (part[0] < token[0] || (part[0] === token[0] && part[2] <= token[1]))
    ) {
      cursor += 1;
      part = mention.at(cursor);
    }
    if (
      !part ||
      part[0] !== token[0] ||
      part[1] > token[1] ||
      part[2] < token[2]
    ) {
      return "span";
    }
  }
  return undefined;
};
type DateWindowIdentity = Extract<
  ReferenceTarget["identity"],
  { type: "date-window" }
>;
const targetIdentityRefs = (
  identity: ReferenceTarget["identity"],
): number[] => {
  switch (identity.type) {
    case "determined":
      return [identity.ref];
    case "ambiguous":
      return identity.candidateRefs;
    case "date-window":
      return identity.candidates.map(({ ref }) => ref);
    case "undetermined":
      return [];
    default:
      identity satisfies never;
      return panic("Unhandled reference identity");
  }
};
const checkDateCandidates = (
  blob: DecisionReferenceBlob,
  identity: DateWindowIdentity,
): ValidationCheck => {
  const keys = new Set<string>();
  for (const candidate of identity.candidates) {
    if (
      blob.identities.at(candidate.ref)?.type !== "instrument" ||
      (candidate.citedFrom !== undefined &&
        candidate.citedUntil !== undefined &&
        candidate.citedFrom >= candidate.citedUntil)
    ) {
      return "target";
    }
    const key = JSON.stringify([
      candidate.ref,
      candidate.citedFrom ?? null,
      candidate.citedUntil ?? null,
    ]);
    if (keys.has(key)) {
      return "target";
    }
    keys.add(key);
  }
  return undefined;
};
const checkDateSelection = (
  blob: DecisionReferenceBlob,
  identity: DateWindowIdentity,
): ValidationCheck => {
  const date = blob.identity.context.decisionDate;
  if (identity.manner === null) {
    if (
      date !== null ||
      identity.candidates.some(
        (candidate) =>
          candidate.citedFrom === undefined &&
          candidate.citedUntil === undefined,
      )
    ) {
      return "target";
    }
    return undefined;
  }
  const selected = identity.candidates.at(identity.selection.candidate);
  if (selected === undefined) {
    return "target";
  }
  const bounded =
    selected.citedFrom !== undefined || selected.citedUntil !== undefined;
  switch (identity.manner) {
    case "window":
      if (
        date === null ||
        !bounded ||
        (selected.citedFrom !== undefined && date < selected.citedFrom) ||
        (selected.citedUntil !== undefined && date >= selected.citedUntil)
      ) {
        return "target";
      }
      return undefined;
    case "default":
      return date === null || bounded ? "target" : undefined;
    case "default-undated":
      return date !== null || bounded ? "target" : undefined;
    default:
      identity satisfies never;
      return panic("Unhandled date-window manner");
  }
};
type TargetCheckOptions = {
  blob: DecisionReferenceBlob;
  target: ReferenceTarget;
  currentPiece: number;
};
const checkTargetIdentity = ({
  blob,
  target,
  currentPiece,
}: TargetCheckOptions): ValidationCheck => {
  const identity = target.identity;
  const refs = targetIdentityRefs(identity);
  if (
    (identity.type !== "date-window" && new Set(refs).size !== refs.length) ||
    refs.some((ref) => {
      const stored = blob.identities.at(ref);
      return (
        !stored || (stored.type === "decision") !== (target.kind === "decision")
      );
    })
  ) {
    return "target";
  }
  if (identity.type === "determined") {
    return undefined;
  }
  const evidenceRefs =
    identity.type === "ambiguous"
      ? identity.evidenceSpanRefs
      : identity.printedSpanRefs;
  const printed = readFragments({ blob, refs: evidenceRefs, currentPiece });
  if (!printed) {
    return "span";
  }
  if (identity.type !== "date-window") {
    return undefined;
  }
  const name = blob.strings.at(identity.printedName);
  if (
    name === undefined ||
    !matchesPrintedName(
      name,
      printed.map((span) => blob.strings.at(span[3])),
    )
  ) {
    return "target";
  }
  return (
    checkDateCandidates(blob, identity) ?? checkDateSelection(blob, identity)
  );
};
type PathCheckOptions = TargetCheckOptions & {
  nationalWires: NationalWireCache;
};
const checkTargetPath = ({
  blob,
  target,
  currentPiece,
  nationalWires,
}: PathCheckOptions): ValidationCheck => {
  switch (target.kind) {
    case "provision":
      if (target.path.type !== "national" && target.path.type !== "eu") {
        return "target";
      }
      break;
    case "decision":
      if (target.path.type !== "none") {
        return "target";
      }
      break;
    case "instrument":
      if (target.path.type !== "none" && target.path.type !== "unsupported") {
        return "target";
      }
      break;
    default:
      target.kind satisfies never;
      return panic("Unhandled reference target kind");
  }
  if (target.path.type === "national") {
    const raw = blob.strings.at(target.path.wire);
    if (raw === undefined || readNationalWire(raw, nationalWires).isErr()) {
      return "target";
    }
  }
  if (
    target.path.type === "unsupported" &&
    !readFragments({ blob, refs: target.path.printedSpanRefs, currentPiece })
  ) {
    return "span";
  }
  return undefined;
};
type BindingCheckOptions = TargetCheckOptions & {
  first: ReferenceSpan;
  ordinal: number;
};
type InheritedBinding = Extract<
  ReferenceTarget["binding"],
  { type: "definition" | "carry-over" }
>;
const checkAntecedent = ({
  blob,
  target,
  first,
  ordinal,
  binding,
  evidence,
}: BindingCheckOptions & {
  binding: InheritedBinding;
  evidence: ReferenceSpan[];
}): ValidationCheck => {
  const previous = blob.occurrences.at(binding.antecedent.occurrence);
  const previousTarget = previous?.targets.at(binding.antecedent.target);
  const previousRef = previous?.mention.at(-1);
  const previousLast =
    previousRef === undefined ? undefined : blob.spans.at(previousRef);
  if (
    binding.antecedent.occurrence >= ordinal ||
    !previousLast ||
    (blob.scope === "piece-local" && previousLast[0] !== first[0]) ||
    !before(previousLast, first) ||
    evidence.some((span) => !before(span, first)) ||
    target.identity.type !== "determined" ||
    previousTarget?.identity.type !== "determined" ||
    previousTarget.identity.ref !== target.identity.ref
  ) {
    return "binding";
  }
  return undefined;
};
const checkBinding = (options: BindingCheckOptions): ValidationCheck => {
  const { blob, target, currentPiece } = options;
  const binding = target.binding;
  if (binding.type === "unavailable") {
    return undefined;
  }
  if (binding.type === "decision-identity") {
    if (
      target.kind !== "decision" ||
      binding.courtSpanRefs.length +
        binding.docketSpanRefs.length +
        binding.dateSpanRefs.length ===
        0
    ) {
      return "binding";
    }
    for (const refs of [
      binding.courtSpanRefs,
      binding.docketSpanRefs,
      binding.dateSpanRefs,
    ]) {
      if (!readFragments({ blob, refs, currentPiece, allowEmpty: true })) {
        return "binding";
      }
    }
    return undefined;
  }
  const evidence = readFragments({
    blob,
    refs: binding.spanRefs,
    currentPiece,
  });
  if (!evidence) {
    return "binding";
  }
  if (binding.type === "definition" || binding.type === "carry-over") {
    return checkAntecedent({ ...options, binding, evidence });
  }
  return undefined;
};
const checkVersion = ({
  blob,
  target,
  currentPiece,
}: TargetCheckOptions): ValidationCheck => {
  const version = target.appliedVersion;
  const statements =
    version.type === "ambiguous_statements" ? version.statements : [version];
  for (const statement of statements) {
    if (statement.type === "not_stated" || statement.type === "unavailable") {
      continue;
    }
    if (
      !readFragments({ blob, refs: statement.evidenceSpanRefs, currentPiece })
    ) {
      return "version";
    }
    if (
      statement.type === "stated_version" &&
      blob.strings.at(statement.amendmentWorkIdentifier) === undefined
    ) {
      return "version";
    }
  }
  return undefined;
};
const checkPlacement = (
  target: ReferenceTarget,
  tokenCount: number,
): ValidationCheck => {
  if (target.placement.type !== "exact" && target.placement.type !== "shared") {
    return undefined;
  }
  let last = -1;
  for (const ref of target.placement.tokenRefs) {
    if (ref <= last || ref >= tokenCount) {
      return "target";
    }
    last = ref;
  }
  return undefined;
};
type OccurrenceCheckOptions = {
  blob: DecisionReferenceBlob;
  occurrence: ReferenceOccurrence;
  ordinal: number;
  mention: ReferenceSpan[];
  first: ReferenceSpan;
  nationalWires: NationalWireCache;
};
const checkOccurrence = ({
  blob,
  occurrence,
  ordinal,
  mention,
  first,
  nationalWires,
}: OccurrenceCheckOptions): ValidationCheck => {
  if (
    blob.scope === "piece-local" &&
    mention.some((span) => span[0] !== first[0])
  ) {
    return "occurrence";
  }
  if (mention.some((span) => blob.coverage.at(span[0])?.type !== "scanned")) {
    return "coverage";
  }
  const tokens = readFragments({
    blob,
    refs: occurrence.tokens,
    allowEmpty: true,
  });
  if (!tokens) {
    return "span";
  }
  const tokenFailure = checkTokens(mention, tokens);
  if (tokenFailure !== undefined) {
    return tokenFailure;
  }
  if (
    (occurrence.recognition.type === "reference") !==
    occurrence.targets.length > 0
  ) {
    return "target";
  }
  if (occurrence.recognition.type !== "reference") {
    const refs =
      occurrence.recognition.type === "unsupported"
        ? occurrence.recognition.printedSpanRefs
        : occurrence.recognition.evidenceSpanRefs;
    if (!readFragments({ blob, refs, currentPiece: first[0] })) {
      return "span";
    }
    if (
      occurrence.recognition.type === "not-a-reference" &&
      blob.strings.at(occurrence.recognition.ruleId) === undefined
    ) {
      return "target";
    }
  }
  for (const target of occurrence.targets) {
    const options = { blob, target, currentPiece: first[0] };
    const failed =
      checkTargetIdentity(options) ??
      checkTargetPath({ ...options, nationalWires }) ??
      checkPlacement(target, tokens.length) ??
      checkBinding({ ...options, first, ordinal }) ??
      checkVersion(options);
    if (failed !== undefined) {
      return failed;
    }
  }
  return undefined;
};
const checkOccurrences = (
  blob: DecisionReferenceBlob,
  nationalWires: NationalWireCache,
): ValidationCheck => {
  let previous: ReferenceSpan | undefined;
  const seen = new Set<string>();
  for (const [ordinal, occurrence] of blob.occurrences.entries()) {
    const mention = readFragments({ blob, refs: occurrence.mention });
    const first = mention?.at(0);
    if (
      !mention ||
      !first ||
      (previous !== undefined && compareSpan(previous, first) > 0)
    ) {
      return "occurrence";
    }
    previous = first;
    const key = JSON.stringify(occurrence.mention);
    if (seen.has(key)) {
      return "occurrence";
    }
    seen.add(key);
    const failed = checkOccurrence({
      blob,
      occurrence,
      ordinal,
      mention,
      first,
      nationalWires,
    });
    if (failed !== undefined) {
      return failed;
    }
  }
  return undefined;
};
/** Structural validation; profile and binding approval remain caller boundaries. */
const validateKnownBlob = (
  value: unknown,
  verified?: VerifiedCoordinates,
  source?: ValidationSource,
): Result<DecisionReferenceBlob, ReferenceBlobError> => {
  const shape = shapeOf(value);
  if (shape.isErr()) {
    return Result.err(shape.error);
  }
  const blob = shape.value;
  const canonical = canonicalReferenceJson(blob);
  if (canonical.isErr()) {
    return Result.err(canonical.error);
  }
  if (
    source?.type !== "read-view" &&
    new TextEncoder().encode(canonical.value).length > REFERENCE_BLOB_MAX_BYTES
  ) {
    return Result.err(failure("oversized"));
  }
  if (blob.coverage.length !== blob.pieces.length) {
    return Result.err(failure("coverage"));
  }
  const nationalWires: NationalWireCache =
    source?.type === "read-view" ? source.nationalWires : new Map();
  const failed =
    checkPieceTable(blob) ??
    checkSpanTable(blob) ??
    checkIdentityTable(blob) ??
    (verified === undefined ? undefined : checkCoordinates(blob, verified)) ??
    checkOccurrences(blob, nationalWires);
  return failed === undefined ? Result.ok(blob) : Result.err(failure(failed));
};

export type ReferenceBlobInput = Omit<
  DecisionReferenceBlob,
  "format" | "formatVersion" | "coordinates" | "pieces"
> & { coordinates: ReferenceCoordinateSnapshot };
/** Known writer input only; a degraded read model cannot be written back. */
export const createDecisionReferenceBlob = async (
  input: ReferenceBlobInput,
): Promise<Result<DecisionReferenceBlob, ReferenceBlobError>> =>
  await boundary(async () => {
    const coordinates = await verifyCoordinates(input.coordinates);
    if (coordinates.isErr()) {
      return Result.err(coordinates.error);
    }
    const snapshot = coordinates.value.snapshot;
    const strings = [...input.strings];
    const interned = new Map(strings.map((text, position) => [text, position]));
    const pieces = snapshot.pieces.map((piece) => {
      let id = interned.get(piece.pieceId);
      if (id === undefined) {
        id = strings.length;
        strings.push(piece.pieceId);
        interned.set(piece.pieceId, id);
      }
      return { field: piece.field, id, utf16Length: piece.text.length };
    });
    return validateKnownBlob(
      {
        format: "stella-reference-blob",
        formatVersion: REFERENCE_BLOB_VERSION,
        identity: input.identity,
        scope: input.scope,
        strings,
        pieces,
        coordinates: {
          normalizerRevision: snapshot.normalizerRevision,
          displayRevision: snapshot.displayRevision,
          coordinateSpaceSha256: coordinates.value.coordinateSpaceSha256,
        },
        spans: input.spans,
        identities: input.identities,
        occurrences: input.occurrences,
        coverage: input.coverage,
      },
      coordinates.value,
    );
  }, "shape");

type PathDegradation = {
  occurrence: number;
  target: number;
  reason: PathReadLimitation;
};
const isUnknownArray = (value: unknown): value is unknown[] =>
  Array.isArray(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) ? value : null;

/** Unknown paths are opaque read data, never normalized into writable paths. */
const prepareReadView = (
  raw: object,
): Result<
  {
    view: unknown;
    degradations: PathDegradation[];
    nationalWires: NationalWireCache;
  },
  ReferenceBlobError
> => {
  const root = recordOf(raw);
  if (!root || !isUnknownArray(root["occurrences"])) {
    return Result.err(failure("shape"));
  }
  const degradations: PathDegradation[] = [];
  const nationalWires: NationalWireCache = new Map();
  const occurrences = root["occurrences"].map(
    (occurrenceValue, occurrenceIndex) => {
      const occurrence = recordOf(occurrenceValue);
      if (!occurrence || !isUnknownArray(occurrence["targets"])) {
        return occurrenceValue;
      }
      const targets = occurrence["targets"].map((value, targetIndex) => {
        const target = recordOf(value);
        if (
          !target ||
          (target["kind"] !== "provision" &&
            target["kind"] !== "instrument" &&
            target["kind"] !== "decision")
        ) {
          return value;
        }
        const path = recordOf(target["path"]);
        if (!path || typeof path["type"] !== "string") {
          return value;
        }
        const type = path["type"];
        const version = path["version"];
        const positiveVersion =
          typeof version === "number" &&
          Number.isSafeInteger(version) &&
          version > 0;
        let limitation: PathDegradation["reason"] | undefined;
        if (type === "national") {
          // The wrapper only carries a string-table reference. The national
          // owner alone interprets the envelope version, kind and payload.
          if (
            !v.safeParse(pathSchema, path).success ||
            !isUnknownArray(root["strings"])
          ) {
            return value;
          }
          const ref = path["wire"];
          if (typeof ref !== "number") {
            return value;
          }
          const wireBytes = root["strings"].at(ref);
          if (typeof wireBytes !== "string") {
            return value;
          }
          const decoded = readNationalWire(wireBytes, nationalWires);
          if (decoded.isErr()) {
            limitation = NATIONAL_PATH_LIMITATION[decoded.error.reason];
          }
        } else {
          // The EU owner currently exposes a structural schema rather than
          // a wire codec. Never normalize unknown selectors into a narrower path.
          const unknown =
            type === "eu"
              ? !v.safeParse(pathSchema, path).success
              : type !== "none" &&
                type !== "unsupported" &&
                (version === undefined || positiveVersion);
          if (unknown) {
            limitation = "path-variant-unknown";
          }
        }
        if (limitation === undefined) {
          return value;
        }
        degradations.push({
          occurrence: occurrenceIndex,
          target: targetIndex,
          reason: limitation,
        });
        return {
          ...target,
          kind: target["kind"] === "decision" ? "decision" : "instrument",
          path: { type: "none" },
        };
      });
      return { ...occurrence, targets };
    },
  );
  return Result.ok({
    view: { ...root, occurrences },
    degradations,
    nationalWires,
  });
};

/** Raw wire bytes are bounded before decoding/parsing; original JSON stays immutable. */
export const decodeDecisionReferenceBlob = async (
  encoded: unknown,
  coordinates?: unknown,
): Promise<ReferenceBlobRead> =>
  await boundary(async () => {
    if (typeof encoded !== "string" && !(encoded instanceof Uint8Array)) {
      return Result.err(failure("syntax"));
    }
    if (
      encoded.length > REFERENCE_BLOB_MAX_BYTES ||
      (typeof encoded === "string" &&
        new TextEncoder().encode(encoded).length > REFERENCE_BLOB_MAX_BYTES)
    ) {
      return Result.err(failure("oversized"));
    }
    const originalJson =
      typeof encoded === "string"
        ? encoded
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            encoded,
          );
    const raw: unknown = JSON.parse(originalJson);
    if (typeof raw !== "object" || raw === null || !("formatVersion" in raw)) {
      return Result.err(failure("shape"));
    }
    if (raw.formatVersion !== REFERENCE_BLOB_VERSION) {
      return Result.err(failure("format-version-unknown"));
    }
    const degraded = prepareReadView(raw);
    if (degraded.isErr()) {
      return Result.err(degraded.error);
    }
    let verified: VerifiedCoordinates | undefined;
    if (coordinates !== undefined) {
      const checked = await verifyCoordinates(coordinates);
      if (checked.isErr()) {
        return Result.err(checked.error);
      }
      verified = checked.value;
    }
    const known = validateKnownBlob(degraded.value.view, verified, {
      type: "read-view",
      nationalWires: degraded.value.nationalWires,
    });
    if (known.isErr()) {
      return Result.err(known.error);
    }
    const model: ReferenceReadBlob = known.value;
    for (const entry of degraded.value.degradations) {
      const target = model.occurrences
        .at(entry.occurrence)
        ?.targets.at(entry.target);
      if (!target) {
        return Result.err(failure("shape"));
      }
      target.path = { type: "unavailable", reason: entry.reason };
    }
    return Result.ok(
      Object.freeze({
        originalJson,
        model,
        degradations: degraded.value.degradations,
        coordinateVerification:
          verified === undefined
            ? ("structural-only" as const)
            : ("anchored-coordinates-verified" as const),
      }),
    );
  }, "syntax");

/** Canonical serialization only; projection/diff digests belong to their consumers. */
export const encodeDecisionReferenceBlob = async (
  value: DecisionReferenceBlob,
): Promise<Result<ReferenceBlobEncoding, ReferenceBlobError>> =>
  await boundary(async () => {
    const known = validateKnownBlob(value);
    if (known.isErr()) {
      return Result.err(known.error);
    }
    const canonicalJson = canonicalReferenceJson(known.value);
    if (canonicalJson.isErr()) {
      return Result.err(canonicalJson.error);
    }
    const hashed = await Result.tryPromise({
      try: async () => await sha256Hex(canonicalJson.value),
      catch: () => failure("hash"),
    });
    return hashed.map((blobSha256) => ({
      canonicalJson: canonicalJson.value,
      blobSha256,
    }));
  }, "shape");
