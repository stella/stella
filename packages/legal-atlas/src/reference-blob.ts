/**
 * Version 1 accepts one anchored piece per extraction scope. Producers must
 * not pass whole decisions or document-wide definitions/carry-over. Joined-body
 * mode with its offset map is the NEXT PR, as an additive scope under format 1.
 */
import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import { STATED_DATE_RELATIONS } from "@stll/api-contract/provision-applied-version";
import type {
  APPLIED_VERSION_BASES,
  AppliedProvisionVersion,
} from "@stll/api-contract/provision-applied-version";
import { declareFingerprintFields } from "@stll/errors/fingerprint-fields";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import { provisionReferenceSchema } from "@stll/legal-ast/provision-reference";
import { READER_TEXT_FIELDS } from "@stll/legal-ast/reader-text-fields";
import type { ReaderTextField } from "@stll/legal-ast/reader-text-fields";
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
export const referenceDecisionDateSchema = v.nullable(apiDateSchema);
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
  citedFrom: v.exactOptional(apiDateSchema),
  citedUntil: v.exactOptional(apiDateSchema),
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
  singletonReason: v.exactOptional(v.literal("single-bounded-candidate")),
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
  date: apiDateSchema,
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
  scope: v.literal("piece-local"),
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
export class ReferenceCoordinateError extends TaggedError(
  "ReferenceCoordinateError",
)<{
  message: string;
  cause?: unknown;
  reason:
    | "invalid_fields"
    | "no_anchored_pieces"
    | "duplicate_piece"
    | "projection_failed"
    | "oversized";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}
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
  "scope-unknown",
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
const canonicalJson = (
  value: unknown,
  numberMode: "owned" | "opaque",
): Result<string, ReferenceBlobError> => {
  const operation = Result.try({
    try: () => {
      // Raw envelopes have not been dispatched to a known version/scope yet.
      const preflight = preflightJson(
        value,
        { remaining: REFERENCE_BLOB_LIMITS.workUnits },
        undefined,
        { rootLocation: numberMode === "opaque" ? "opaque" : "root" },
      );
      if (preflight.isErr()) {
        return Result.err(preflight.error);
      }
      const sortingBudget = { remaining: REFERENCE_BLOB_LIMITS.workUnits };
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
          return (
            numberMode === "opaque"
              ? Number.isFinite(item)
              : Number.isSafeInteger(item)
          )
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
          : Object.keys(descriptors).toSorted((left, right) =>
              compareBudgeted(left, right, sortingBudget),
            );
        if (sortingBudget.remaining < 0) {
          return Result.err(failure("oversized"));
        }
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
    catch: (cause) =>
      cause instanceof ReferenceBlobError ? cause : failure("canonical"),
  });
  return operation.isErr() ? Result.err(operation.error) : operation.value;
};

export const canonicalReferenceJson = (
  value: unknown,
): Result<string, ReferenceBlobError> => canonicalJson(value, "owned");

export const REFERENCE_BLOB_LIMITS = {
  pieces: 16_384,
  strings: 131_072,
  spans: 131_072,
  identities: 32_768,
  occurrences: 32_768,
  targetsPerOccurrence: 1024,
  targets: 131_072,
  candidates: 64,
  fragments: 256,
  nodes: 1_000_000,
  depth: 128,
  coordinateUnits: 32 * 1024 * 1024,
  workUnits: 64 * 1024 * 1024,
} as const;
type WorkBudget = { remaining: number };
const charge = (budget: WorkBudget, units: number): boolean => {
  if (budget.remaining < units) {
    budget.remaining = -1;
    return false;
  }
  budget.remaining -= units;
  return true;
};
/** Sort remains bounded and cheap after exhaustion; its caller then refuses. */
const compareBudgeted = (
  left: string,
  right: string,
  budget: WorkBudget,
): number => {
  const length = Math.min(left.length, right.length);
  for (let at = 0; at < length; at += 1) {
    if (!charge(budget, 1)) {
      return 0;
    }
    const a = left.charAt(at);
    const b = right.charAt(at);
    if (a < b) {
      return -1;
    }
    if (a > b) {
      return 1;
    }
  }
  return left.length - right.length;
};
const jsonStringBytes = (
  text: string,
  budget: WorkBudget,
): number | undefined => {
  let bytes = 2;
  for (let at = 0; at < text.length; at += 1) {
    if (!charge(budget, 1)) {
      return undefined;
    }
    // charAt deliberately isolates one UTF-16 unit, including lone surrogates.
    const unit = text.charAt(at);
    const code = unit.codePointAt(0);
    if (code === undefined) {
      return panic("Missing bounded UTF-16 unit");
    }
    if (
      code === 34 ||
      code === 92 ||
      code === 8 ||
      code === 9 ||
      code === 10 ||
      code === 12 ||
      code === 13
    ) {
      bytes += 2;
    } else if (code < 32) {
      bytes += 6;
    } else if (code < 128) {
      bytes += 1;
    } else if (code < 2048) {
      bytes += 2;
    } else if (code >= 0xd8_00 && code <= 0xdb_ff) {
      const next = text.charAt(at + 1).codePointAt(0);
      if (next !== undefined && next >= 0xdc_00 && next <= 0xdf_ff) {
        bytes += 4;
        at += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc_00 && code <= 0xdf_ff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};
// Locations describe this format's schema, never an arbitrary matching key.
// A path payload stays opaque until its owner/discriminator is interpreted.
type JsonLocation =
  | "root"
  | "opaque"
  | "strings"
  | "pieces"
  | "spans"
  | "identities"
  | "coverage"
  | "occurrences"
  | "occurrence"
  | "targets"
  | "target"
  | "target-identity"
  | "target-binding"
  | "target-version"
  | "target-placement"
  | "path"
  | "candidates"
  | "fragments"
  | "statements"
  | "string-value"
  | "recognition";
const jsonArrayLimit = (location: JsonLocation): number => {
  switch (location) {
    case "pieces":
    case "coverage":
      return REFERENCE_BLOB_LIMITS.pieces;
    case "strings":
      return REFERENCE_BLOB_LIMITS.strings;
    case "spans":
      return REFERENCE_BLOB_LIMITS.spans;
    case "identities":
      return REFERENCE_BLOB_LIMITS.identities;
    case "occurrences":
      return REFERENCE_BLOB_LIMITS.occurrences;
    case "targets":
      return REFERENCE_BLOB_LIMITS.targetsPerOccurrence;
    case "candidates":
      return REFERENCE_BLOB_LIMITS.candidates;
    case "fragments":
      return REFERENCE_BLOB_LIMITS.fragments;
    case "occurrence":
    case "opaque":
    case "path":
    case "recognition":
    case "root":
    case "statements":
    case "string-value":
    case "target":
    case "target-binding":
    case "target-identity":
    case "target-placement":
    case "target-version":
      return REFERENCE_BLOB_LIMITS.nodes;
    default:
      location satisfies never;
      return panic("Unhandled JSON admission location");
  }
};
const jsonElementLocation = (location: JsonLocation): JsonLocation => {
  switch (location) {
    case "strings":
      return "string-value";
    case "occurrences":
      return "occurrence";
    case "targets":
      return "target";
    case "statements":
      return "target-version";
    case "candidates":
    case "coverage":
    case "fragments":
    case "identities":
    case "occurrence":
    case "opaque":
    case "path":
    case "pieces":
    case "recognition":
    case "root":
    case "spans":
    case "string-value":
    case "target":
    case "target-binding":
    case "target-identity":
    case "target-placement":
    case "target-version":
      return "opaque";
    default:
      location satisfies never;
      return panic("Unhandled JSON admission location");
  }
};
const jsonRootLocation = (key: string): JsonLocation => {
  switch (key) {
    case "pieces":
    case "strings":
    case "spans":
    case "identities":
    case "coverage":
    case "occurrences":
      return key;
    default:
      return "opaque";
  }
};
const jsonTargetLocation = (key: string): JsonLocation => {
  switch (key) {
    case "identity":
      return "target-identity";
    case "binding":
      return "target-binding";
    case "appliedVersion":
      return "target-version";
    case "placement":
      return "target-placement";
    case "path":
      return "path";
    default:
      return "opaque";
  }
};
const jsonChildLocation = (
  location: JsonLocation,
  key: string,
  variant?: unknown,
): JsonLocation => {
  switch (location) {
    case "root":
      return jsonRootLocation(key);
    case "occurrence":
      if (key === "targets") {
        return "targets";
      }
      if (key === "recognition") {
        return "recognition";
      }
      return key === "mention" || key === "tokens" ? "fragments" : "opaque";
    case "target":
      return jsonTargetLocation(key);
    case "recognition":
      return ["printedSpanRefs", "evidenceSpanRefs"].includes(key)
        ? "fragments"
        : "opaque";
    case "target-identity":
      if (key === "candidates" || key === "candidateRefs") {
        return "candidates";
      }
      return ["printedSpanRefs", "evidenceSpanRefs"].includes(key)
        ? "fragments"
        : "opaque";
    case "target-binding":
      return [
        "spanRefs",
        "courtSpanRefs",
        "docketSpanRefs",
        "dateSpanRefs",
      ].includes(key)
        ? "fragments"
        : "opaque";
    case "target-version":
      if (key === "statements") {
        return "statements";
      }
      return key === "evidenceSpanRefs" ? "fragments" : "opaque";
    case "target-placement":
      return key === "tokenRefs" ? "fragments" : "opaque";
    case "path":
      return variant === "unsupported" && key === "printedSpanRefs"
        ? "fragments"
        : "opaque";
    case "candidates":
    case "coverage":
    case "fragments":
    case "identities":
    case "occurrences":
    case "opaque":
    case "pieces":
    case "spans":
    case "statements":
    case "string-value":
    case "strings":
    case "targets":
      return "opaque";
    default:
      location satisfies never;
      return panic("Unhandled JSON admission location");
  }
};
/** Checks enumerable metadata; indexed array values are visited separately. */
const checkArrayProperties = (
  value: object,
  length: number,
  budget: WorkBudget,
): ValidationCheck => {
  const upperBound = String(length);
  for (const key in value) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    if (!charge(budget, 1)) {
      return "oversized";
    }
    if (
      !/^(?:0|[1-9]\d*)$/u.test(key) ||
      key.length > upperBound.length ||
      (key.length === upperBound.length && key >= upperBound)
    ) {
      return "canonical";
    }
  }
  return undefined;
};
type JsonSizeMode = "exact" | "construction-lower-bound";
const jsonScalarSize = (
  item: null | boolean | number | string,
  budget: WorkBudget,
  location: JsonLocation,
  mode: JsonSizeMode,
): number | "oversized" | "canonical" => {
  if (item === null || typeof item === "boolean") {
    return JSON.stringify(item).length;
  }
  if (typeof item === "number") {
    if (!Number.isFinite(item)) {
      return "canonical";
    }
    return mode === "construction-lower-bound" &&
      Number.isSafeInteger(item) &&
      item >= 0
      ? 1
      : String(item).length;
  }
  if (item.length > REFERENCE_BLOB_MAX_BYTES) {
    return "oversized";
  }
  if (mode === "construction-lower-bound" && location !== "string-value") {
    // Schema-owned strings may normalize. Interned display strings are instead
    // byte-preserved. Other scalars use their minimum possible canonical width.
    if (!charge(budget, item.length)) {
      return "oversized";
    }
    return item.length === 0 ? 2 : 3;
  }
  return jsonStringBytes(item, budget) ?? "oversized";
};
/** Counts bytes/nodes without serializing strings or copying schema output. */
type JsonPlan = { bytes: number; nodes: number };
const preflightJson = (
  value: unknown,
  budget: WorkBudget,
  omittedRootKey?: string,
  options: { sizeMode?: JsonSizeMode; rootLocation?: JsonLocation } = {},
): Result<JsonPlan, ReferenceBlobError> => {
  const { sizeMode = "exact", rootLocation = "root" } = options;
  let bytes = 0;
  let nodes = 0;
  const ancestors = new Set<object>();
  const add = (count: number | undefined): ValidationCheck => {
    if (count === undefined) {
      return "oversized";
    }
    bytes += count;
    return bytes > REFERENCE_BLOB_MAX_BYTES ? "oversized" : undefined;
  };
  const visitArray = (
    item: unknown[],
    depth: number,
    location: JsonLocation,
  ): ValidationCheck => {
    if (item.length > jsonArrayLimit(location)) {
      return "oversized";
    }
    for (let at = 0; at < item.length; at += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(item, String(at));
      if (!descriptor || !("value" in descriptor)) {
        return "canonical";
      }
      if (at > 0) {
        const comma = add(1);
        if (comma !== undefined) {
          return comma;
        }
      }
      const child: unknown = descriptor.value;
      const failed = visit(child, depth + 1, jsonElementLocation(location));
      if (failed !== undefined) {
        return failed;
      }
    }
    return checkArrayProperties(item, item.length, budget);
  };
  const visitObject = (
    item: object,
    depth: number,
    location: JsonLocation,
  ): ValidationCheck => {
    const variant: unknown = Object.getOwnPropertyDescriptor(
      item,
      "type",
    )?.value;
    let count = 0;
    for (const key in item) {
      if (!Object.hasOwn(item, key)) {
        continue;
      }
      if (!charge(budget, 1)) {
        return "oversized";
      }
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
        return "canonical";
      }
      if (depth === 0 && key === omittedRootKey) {
        continue;
      }
      nodes += 1;
      if (nodes > REFERENCE_BLOB_LIMITS.nodes) {
        return "oversized";
      }
      const keyBytes = jsonStringBytes(key, budget);
      const failedKey = add(
        keyBytes === undefined ? undefined : keyBytes + 1 + (count > 0 ? 1 : 0),
      );
      if (failedKey !== undefined) {
        return failedKey;
      }
      count += 1;
      const child: unknown = descriptor.value;
      const failed = visit(
        child,
        depth + 1,
        jsonChildLocation(location, key, variant),
      );
      if (failed !== undefined) {
        return failed;
      }
    }
    return undefined;
  };
  const visit = (
    item: unknown,
    depth: number,
    location: JsonLocation,
  ): ValidationCheck => {
    nodes += 1;
    if (
      nodes > REFERENCE_BLOB_LIMITS.nodes ||
      depth > REFERENCE_BLOB_LIMITS.depth ||
      !charge(budget, 1)
    ) {
      return "oversized";
    }
    if (
      item === null ||
      typeof item === "boolean" ||
      typeof item === "number" ||
      typeof item === "string"
    ) {
      const scalar = jsonScalarSize(item, budget, location, sizeMode);
      return typeof scalar === "number" ? add(scalar) : scalar;
    }
    if (typeof item !== "object" || ancestors.has(item)) {
      return "canonical";
    }
    if (depth >= REFERENCE_BLOB_LIMITS.depth) {
      return "oversized";
    }
    const array = isUnknownArray(item);
    if (
      Object.getPrototypeOf(item) !==
        (array ? Array.prototype : Object.prototype) &&
      (array || Object.getPrototypeOf(item) !== null)
    ) {
      return "canonical";
    }
    if (Object.getOwnPropertySymbols(item).length > 0) {
      return "canonical";
    }
    ancestors.add(item);
    const opening = add(2);
    if (opening !== undefined) {
      return opening;
    }
    const failed = array
      ? visitArray(item, depth, location)
      : visitObject(item, depth, location);
    if (failed !== undefined) {
      return failed;
    }
    ancestors.delete(item);
    return undefined;
  };
  const failed = visit(value, 0, rootLocation);
  return failed === undefined
    ? Result.ok({ bytes, nodes })
    : Result.err(failure(failed));
};
const boundedArray = (
  value: unknown,
  maximum: number,
): Result<unknown[], ReferenceBlobError> => {
  if (!isUnknownArray(value)) {
    return Result.err(failure("shape"));
  }
  return value.length > maximum
    ? Result.err(failure("oversized"))
    : Result.ok(value);
};
const preflightTables = (value: unknown): Result<void, ReferenceBlobError> => {
  const root = recordOf(value);
  if (!root) {
    return Result.err(failure("shape"));
  }
  if (root["scope"] !== "piece-local") {
    return Result.err(failure("scope-unknown"));
  }
  for (const [key, maximum] of Object.entries({
    strings: REFERENCE_BLOB_LIMITS.strings,
    spans: REFERENCE_BLOB_LIMITS.spans,
    identities: REFERENCE_BLOB_LIMITS.identities,
    occurrences: REFERENCE_BLOB_LIMITS.occurrences,
    coverage: REFERENCE_BLOB_LIMITS.pieces,
  })) {
    const checked = boundedArray(root[key], maximum);
    if (checked.isErr()) {
      return Result.err(checked.error);
    }
  }
  if (root["pieces"] !== undefined) {
    const checked = boundedArray(root["pieces"], REFERENCE_BLOB_LIMITS.pieces);
    if (checked.isErr()) {
      return Result.err(checked.error);
    }
  }
  const occurrences = root["occurrences"];
  if (!isUnknownArray(occurrences)) {
    return Result.err(failure("shape"));
  }
  let targets = 0;
  for (const item of occurrences) {
    const occurrence = recordOf(item);
    if (!occurrence) {
      return Result.err(failure("shape"));
    }
    const checked = boundedArray(
      occurrence["targets"],
      REFERENCE_BLOB_LIMITS.targetsPerOccurrence,
    );
    if (checked.isErr()) {
      return Result.err(checked.error);
    }
    targets += checked.value.length;
    if (targets > REFERENCE_BLOB_LIMITS.targets) {
      return Result.err(failure("oversized"));
    }
    for (const entry of checked.value) {
      const target = recordOf(entry);
      const identity = recordOf(target?.["identity"]);
      if (identity === null) {
        continue;
      }
      for (const key of ["candidates", "candidateRefs"]) {
        if (identity[key] === undefined) {
          continue;
        }
        const candidates = boundedArray(
          identity[key],
          REFERENCE_BLOB_LIMITS.candidates,
        );
        if (candidates.isErr()) {
          return Result.err(candidates.error);
        }
      }
    }
  }
  const strings = root["strings"];
  const spans = root["spans"];
  if (!isUnknownArray(strings) || !isUnknownArray(spans)) {
    return Result.err(failure("shape"));
  }
  let quoteUnits = 0;
  for (const item of spans) {
    if (!isUnknownArray(item)) {
      continue;
    }
    const quoteRef = item.at(3);
    if (
      typeof quoteRef !== "number" ||
      !Number.isSafeInteger(quoteRef) ||
      quoteRef < 0
    ) {
      continue;
    }
    const quote = strings.at(quoteRef);
    if (typeof quote === "string") {
      quoteUnits += quote.length;
    }
    if (quoteUnits > REFERENCE_BLOB_LIMITS.workUnits) {
      return Result.err(failure("oversized"));
    }
  }
  return Result.ok(undefined);
};
const preflightSnapshot = (
  value: unknown,
): Result<void, ReferenceBlobError> => {
  const root = recordOf(value);
  if (!root) {
    return Result.err(failure("coordinates"));
  }
  const checked = boundedArray(root["pieces"], REFERENCE_BLOB_LIMITS.pieces);
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  let units = 0;
  for (const item of checked.value) {
    const piece = recordOf(item);
    if (!piece || typeof piece["text"] !== "string") {
      return Result.err(failure("coordinates"));
    }
    for (const key of ["text", "pieceId", "field"]) {
      const descriptor = Object.getOwnPropertyDescriptor(piece, key);
      if (!descriptor || !("value" in descriptor)) {
        return Result.err(failure("coordinates"));
      }
    }
    units += piece["text"].length;
    if (units > REFERENCE_BLOB_LIMITS.coordinateUnits) {
      return Result.err(failure("oversized"));
    }
  }
  return Result.ok(undefined);
};
type JsonEnvelope = { currentVersion: boolean; currentScope: boolean };
type JsonObjectFrame = {
  type: "object";
  envelopeRoot: boolean;
  keys: Set<string>;
  key: boolean;
  field?: string;
  location: JsonLocation;
  pathVariant?: "unsupported" | "other";
  pathFragments?: number;
};
type JsonFrame =
  | JsonObjectFrame
  | {
      type: "array";
      count: number;
      maximum: number;
      location: JsonLocation;
      next: boolean;
      pathOwner: JsonObjectFrame | undefined;
    };
const jsonValueLocation = (parent: JsonFrame | undefined): JsonLocation => {
  if (parent === undefined) {
    return "root";
  }
  return parent.type === "array"
    ? jsonElementLocation(parent.location)
    : jsonChildLocation(
        parent.location,
        parent.field ?? "",
        parent.pathVariant,
      );
};
const beginJsonArrayElement = (
  frame: JsonFrame | undefined,
  character: string,
  totals: { targets: number },
): ValidationCheck => {
  if (
    frame?.type !== "array" ||
    !frame.next ||
    character === "]" ||
    character === ","
  ) {
    return undefined;
  }
  frame.count += 1;
  frame.next = false;
  if (frame.count > frame.maximum) {
    return "oversized";
  }
  if (frame.location === "targets") {
    totals.targets += 1;
    if (totals.targets > REFERENCE_BLOB_LIMITS.targets) {
      return "oversized";
    }
  }
  return undefined;
};
const jsonStringMatches = (
  text: string,
  start: number,
  end: number,
  expected: string,
): Result<boolean, ReferenceBlobError> => {
  if (end + 1 - start > expected.length * 6 + 2) {
    return Result.ok(false);
  }
  return Result.try({
    try: (): unknown => JSON.parse(text.slice(start, end + 1)),
    catch: () => failure("syntax"),
  }).map((value) => value === expected);
};
const scanJsonString = (
  text: string,
  start: number,
  frame: JsonFrame | undefined,
  envelope: JsonEnvelope,
): Result<number, ReferenceBlobError> => {
  let at = start + 1;
  while (at < text.length && text.charAt(at) !== '"') {
    at += text.charAt(at) === "\\" ? 2 : 1;
  }
  if (at >= text.length) {
    return Result.err(failure("syntax"));
  }
  if (frame?.type === "object" && frame.key) {
    const parsed = Result.try({
      try: (): unknown => JSON.parse(text.slice(start, at + 1)),
      catch: () => failure("syntax"),
    });
    if (parsed.isErr()) {
      return Result.err(parsed.error);
    }
    const key = parsed.value;
    if (typeof key !== "string" || frame.keys.has(key)) {
      return Result.err(failure("canonical"));
    }
    frame.keys.add(key);
    frame.key = false;
    frame.field = key;
  } else if (
    frame?.type === "object" &&
    frame.envelopeRoot &&
    frame.field === "scope"
  ) {
    const matched = jsonStringMatches(text, start, at, "piece-local");
    if (matched.isErr()) {
      return Result.err(matched.error);
    }
    envelope.currentScope = matched.value;
  } else if (
    frame?.type === "object" &&
    frame.location === "path" &&
    frame.field === "type"
  ) {
    // Canonical key order places printedSpanRefs before the path discriminator.
    const matched = jsonStringMatches(text, start, at, "unsupported");
    if (matched.isErr()) {
      return Result.err(matched.error);
    }
    frame.pathVariant = matched.value ? "unsupported" : "other";
  }
  return Result.ok(at);
};
const scanJsonPrimitive = (
  text: string,
  start: number,
  frame: JsonFrame | undefined,
  envelope: JsonEnvelope,
): Result<number, ReferenceBlobError> => {
  let at = start;
  while (at + 1 < text.length && !/[\s,}\]]/u.test(text.charAt(at + 1))) {
    at += 1;
  }
  if (
    frame?.type === "object" &&
    frame.envelopeRoot &&
    frame.field === "formatVersion"
  ) {
    const parsed = Result.try({
      try: (): unknown => JSON.parse(text.slice(start, at + 1)),
      catch: () => failure("syntax"),
    });
    if (parsed.isErr()) {
      return Result.err(parsed.error);
    }
    envelope.currentVersion = parsed.value === REFERENCE_BLOB_VERSION;
  }
  return Result.ok(at);
};
/** Reject duplicates and count arrays before native parsing can discard/allocate them. */
const scanJsonMembers = (
  text: string,
  ownedCaps = false,
): Result<JsonEnvelope, ReferenceBlobError> => {
  const envelope = { currentVersion: false, currentScope: false };
  const stack: JsonFrame[] = [];
  const totals = { targets: 0 };
  let nodes = 0;
  for (let at = 0; at < text.length; at += 1) {
    const character = text.charAt(at);
    if (/\s/u.test(character) || character === ":") {
      continue;
    }
    const parent = stack.at(-1);
    const failed = beginJsonArrayElement(parent, character, totals);
    if (failed !== undefined) {
      return Result.err(failure(failed));
    }
    switch (character) {
      case "{":
        stack.push({
          type: "object",
          envelopeRoot: stack.length === 0,
          keys: new Set(),
          key: true,
          location: ownedCaps ? jsonValueLocation(parent) : "opaque",
        });
        nodes += 1;
        break;
      case "[": {
        const location = ownedCaps ? jsonValueLocation(parent) : "opaque";
        stack.push({
          type: "array",
          location,
          maximum: jsonArrayLimit(location),
          pathOwner:
            parent?.type === "object" &&
            parent.location === "path" &&
            parent.field === "printedSpanRefs"
              ? parent
              : undefined,
          count: 0,
          next: true,
        });
        nodes += 1;
        break;
      }
      case "}":
      case "]": {
        const frame = stack.pop();
        if (!frame || (frame.type === "object") !== (character === "}")) {
          return Result.err(failure("syntax"));
        }
        if (frame.type === "array" && frame.pathOwner !== undefined) {
          frame.pathOwner.pathFragments = frame.count;
        }
        if (
          frame.type === "object" &&
          frame.pathVariant === "unsupported" &&
          (frame.pathFragments ?? 0) > REFERENCE_BLOB_LIMITS.fragments
        ) {
          return Result.err(failure("oversized"));
        }
        break;
      }
      case ",":
        if (parent?.type === "object") {
          parent.key = true;
        } else if (parent?.type === "array") {
          parent.next = true;
        }
        break;
      case '"': {
        const parsed = scanJsonString(text, at, parent, envelope);
        if (parsed.isErr()) {
          return Result.err(parsed.error);
        }
        at = parsed.value;
        nodes += 1;
        break;
      }
      default: {
        const parsed = scanJsonPrimitive(text, at, parent, envelope);
        if (parsed.isErr()) {
          return Result.err(parsed.error);
        }
        at = parsed.value;
        nodes += 1;
      }
    }
    if (
      stack.length > REFERENCE_BLOB_LIMITS.depth ||
      nodes > REFERENCE_BLOB_LIMITS.nodes
    ) {
      return Result.err(failure("oversized"));
    }
  }
  return stack.length === 0
    ? Result.ok(envelope)
    : Result.err(failure("syntax"));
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
      const preflight = preflightSnapshot(input);
      if (preflight.isErr()) {
        return Result.err(preflight.error);
      }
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
    catch: (cause) =>
      cause instanceof ReferenceBlobError ? cause : failure("coordinates"),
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
    catch: (cause) =>
      cause instanceof ReferenceBlobError ? cause : failure(reason),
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

type NameGap = { name: string; start: number; end: number; budget: WorkBudget };
const whitespaceGap = ({ name, start, end, budget }: NameGap): boolean => {
  for (let at = start; at < end; at += 1) {
    if (!charge(budget, 1)) {
      return false;
    }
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
  budget: WorkBudget,
): boolean => {
  const first = quotes.at(0);
  const last = quotes.at(-1);
  if (first === undefined || last === undefined) {
    return false;
  }
  if (!charge(budget, first.length + last.length)) {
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
      !charge(
        budget,
        found === -1 ? name.length - at : found - at + quote.length,
      )
    ) {
      return false;
    }
    if (
      found === -1 ||
      found + quote.length > end ||
      !whitespaceGap({ name, start: at, end: found, budget })
    ) {
      return false;
    }
    at = found + quote.length;
  }
  return whitespaceGap({ name, start: at, end, budget });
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
  | { type: "writer"; budget: WorkBudget }
  | { type: "read-view"; nationalWires: NationalWireCache; budget: WorkBudget };
type EvidenceMemo = { budget: WorkBudget; names: Map<string, boolean> };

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
    if (currentPiece !== undefined && span[0] !== currentPiece) {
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
const sourceNameKey = (identity: DateWindowIdentity): string =>
  JSON.stringify([identity.printedName, identity.printedSpanRefs]);
/** Reserve the same bounded source work whether actual pieces are supplied or not. */
const coordinateWorkPlan = (
  blob: DecisionReferenceBlob,
): Result<number, ReferenceBlobError> => {
  const budget = { remaining: REFERENCE_BLOB_LIMITS.workUnits };
  for (const [, start, end] of blob.spans) {
    if (!charge(budget, end - start)) {
      return Result.err(failure("oversized"));
    }
  }
  const seen = new Set<string>();
  for (const occurrence of blob.occurrences) {
    for (const target of occurrence.targets) {
      if (target.identity.type !== "date-window") {
        continue;
      }
      const key = sourceNameKey(target.identity);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const parts = readFragments({
        blob,
        refs: target.identity.printedSpanRefs,
      });
      const first = parts?.at(0);
      const last = parts?.at(-1);
      if (!parts || !first || !last || first[0] !== last[0]) {
        return Result.err(failure("span"));
      }
      if (!charge(budget, last[2] - first[1])) {
        return Result.err(failure("oversized"));
      }
      for (let at = 1; at < parts.length; at += 1) {
        const previous = parts.at(at - 1);
        const current = parts.at(at);
        if (!previous || !current) {
          return Result.err(failure("span"));
        }
        if (!charge(budget, current[1] - previous[2])) {
          return Result.err(failure("oversized"));
        }
      }
    }
  }
  return Result.ok(REFERENCE_BLOB_LIMITS.workUnits - budget.remaining);
};
const checkSourceNames = (
  blob: DecisionReferenceBlob,
  verified: VerifiedCoordinates,
  budget: WorkBudget,
): ValidationCheck => {
  const seen = new Set<string>();
  for (const occurrence of blob.occurrences) {
    for (const target of occurrence.targets) {
      if (target.identity.type !== "date-window") {
        continue;
      }
      const identity = target.identity;
      const key = sourceNameKey(identity);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const parts = readFragments({ blob, refs: identity.printedSpanRefs });
      const first = parts?.at(0);
      const last = parts?.at(-1);
      if (
        !parts ||
        !first ||
        !last ||
        parts.some((span) => span[0] !== first[0])
      ) {
        return "span";
      }
      const text = verified.snapshot.pieces.at(first[0])?.text;
      if (text === undefined) {
        return "coordinates";
      }
      if (!charge(budget, last[2] - first[1])) {
        return "oversized";
      }
      if (
        text.slice(first[1], last[2]) !== blob.strings.at(identity.printedName)
      ) {
        return "span";
      }
      for (let at = 1; at < parts.length; at += 1) {
        const previous = parts.at(at - 1);
        const current = parts.at(at);
        if (
          !previous ||
          !current ||
          !whitespaceGap({
            name: text,
            start: previous[2],
            end: current[1],
            budget,
          })
        ) {
          return "span";
        }
      }
    }
  }
  return undefined;
};
const checkCoordinates = (
  blob: DecisionReferenceBlob,
  verified: VerifiedCoordinates,
  budget: WorkBudget,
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
    if (!charge(budget, end - start)) {
      return "oversized";
    }
    if (
      actual.pieces.at(piece)?.text.slice(start, end) !== blob.strings.at(quote)
    ) {
      return "span";
    }
  }
  return checkSourceNames(blob, verified, budget);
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
  const defaults = identity.candidates.filter(
    (candidate) =>
      candidate.citedFrom === undefined && candidate.citedUntil === undefined,
  );
  if (defaults.length > 1) {
    return "target";
  }
  if (identity.candidates.length === 1) {
    if (
      identity.singletonReason !== "single-bounded-candidate" ||
      defaults.length !== 0
    ) {
      return "target";
    }
  } else if (identity.singletonReason !== undefined) {
    return "target";
  }
  const bounded = identity.candidates
    .filter(
      (candidate) =>
        candidate.citedFrom !== undefined || candidate.citedUntil !== undefined,
    )
    .toSorted((left, right) => {
      const a = left.citedFrom ?? "";
      const b = right.citedFrom ?? "";
      if (a < b) {
        return -1;
      }
      return a > b ? 1 : 0;
    });
  for (let position = 1; position < bounded.length; position += 1) {
    const previous = bounded.at(position - 1);
    const current = bounded.at(position);
    if (
      !previous ||
      !current ||
      previous.citedUntil === undefined ||
      current.citedFrom === undefined ||
      current.citedFrom < previous.citedUntil
    ) {
      return "target";
    }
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
      if (
        date === null ||
        bounded ||
        identity.candidates.some(
          (candidate) =>
            (candidate.citedFrom !== undefined ||
              candidate.citedUntil !== undefined) &&
            (candidate.citedFrom === undefined ||
              date >= candidate.citedFrom) &&
            (candidate.citedUntil === undefined || date < candidate.citedUntil),
        )
      ) {
        return "target";
      }
      return undefined;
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
  memo: EvidenceMemo;
};
const checkTargetIdentity = ({
  blob,
  target,
  currentPiece,
  memo,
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
  if (name === undefined) {
    return "target";
  }
  const key = JSON.stringify([
    identity.printedName,
    printed.map((span) => span[3]),
  ]);
  let matches = memo.names.get(key);
  if (matches === undefined) {
    matches = matchesPrintedName(
      name,
      printed.map((span) => blob.strings.at(span[3])),
      memo.budget,
    );
    memo.names.set(key, matches);
  }
  if (!matches) {
    return "target";
  }
  return (
    checkDateCandidates(blob, identity) ?? checkDateSelection(blob, identity)
  );
};
type PathCheckOptions = TargetCheckOptions & {
  nationalWires: NationalWireCache;
};
const PATH_KINDS = {
  none: ["instrument", "decision"],
  national: ["provision"],
  eu: ["provision"],
  unsupported: ["instrument"],
} as const satisfies Record<
  ReferenceTarget["path"]["type"],
  readonly ReferenceTarget["kind"][]
>;
const isKnownPathType = (type: string): type is keyof typeof PATH_KINDS =>
  Object.hasOwn(PATH_KINDS, type);
const compatiblePathKind = (
  kind: ReferenceTarget["kind"],
  type: string,
): boolean =>
  !isKnownPathType(type) ||
  PATH_KINDS[type].some((allowed) => allowed === kind);
const checkTargetPath = ({
  blob,
  target,
  currentPiece,
  nationalWires,
}: PathCheckOptions): ValidationCheck => {
  if (!compatiblePathKind(target.kind, target.path.type)) {
    return "target";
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
    previousLast[0] !== first[0] ||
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
  memo: EvidenceMemo;
};
const checkOccurrence = ({
  blob,
  occurrence,
  ordinal,
  mention,
  first,
  nationalWires,
  memo,
}: OccurrenceCheckOptions): ValidationCheck => {
  if (mention.some((span) => span[0] !== first[0])) {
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
    const options = { blob, target, currentPiece: first[0], memo };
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
  memo: EvidenceMemo,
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
      memo,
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
  verified: VerifiedCoordinates | undefined,
  source: ValidationSource,
): Result<DecisionReferenceBlob, ReferenceBlobError> => {
  const tablePlan = preflightTables(value);
  if (tablePlan.isErr()) {
    return Result.err(tablePlan.error);
  }
  const bytePlan = preflightJson(value, source.budget, undefined, {
    sizeMode: source.type === "writer" ? "construction-lower-bound" : "exact",
  });
  if (bytePlan.isErr()) {
    return Result.err(bytePlan.error);
  }
  const shape = shapeOf(value);
  if (shape.isErr()) {
    return Result.err(shape.error);
  }
  const blob = shape.value;
  if (source.type === "read-view") {
    const canonical = canonicalReferenceJson(blob);
    if (canonical.isErr()) {
      return Result.err(canonical.error);
    }
    // Compare the known view before and after imported schema transforms. Opaque
    // paths have already been replaced in this view; original wire stays intact.
    const beforeTransforms = canonicalReferenceJson(value);
    if (beforeTransforms.isErr()) {
      return Result.err(beforeTransforms.error);
    }
    if (beforeTransforms.value !== canonical.value) {
      return Result.err(failure("canonical"));
    }
  }
  // Writer normalization/remapping precedes the shared canonical gate. That
  // gate alone makes the exact final-byte decision; raw estimates cannot do it.
  if (blob.coverage.length !== blob.pieces.length) {
    return Result.err(failure("coverage"));
  }
  const nationalWires: NationalWireCache =
    source.type === "read-view" ? source.nationalWires : new Map();
  const failed =
    checkPieceTable(blob) ??
    checkSpanTable(blob) ??
    checkIdentityTable(blob) ??
    (source.type === "read-view"
      ? checkCanonicalTables(blob, source.budget)
      : undefined) ??
    checkOccurrences(blob, nationalWires, {
      budget: source.budget,
      names: new Map(),
    });
  if (source.budget.remaining < 0) {
    return Result.err(failure("oversized"));
  }
  if (failed !== undefined) {
    return Result.err(failure(failed));
  }
  const coordinatePlan = coordinateWorkPlan(blob);
  if (coordinatePlan.isErr()) {
    return Result.err(coordinatePlan.error);
  }
  if (!charge(source.budget, coordinatePlan.value)) {
    return Result.err(failure("oversized"));
  }
  // Verification consumes the reservation; it never charges a hidden second pass.
  const coordinateFailure =
    verified === undefined
      ? undefined
      : checkCoordinates(blob, verified, { remaining: coordinatePlan.value });
  return coordinateFailure === undefined
    ? Result.ok(blob)
    : Result.err(failure(coordinateFailure));
};

/** The emitted writer model and reader view share this exact admission budget. */
const validateCanonicalModel = (
  value: unknown,
  verified: VerifiedCoordinates | undefined,
  nationalWires: NationalWireCache = new Map(),
): Result<DecisionReferenceBlob, ReferenceBlobError> =>
  validateKnownBlob(value, verified, {
    type: "read-view",
    nationalWires,
    budget: { remaining: REFERENCE_BLOB_LIMITS.workUnits },
  });

export type ReferenceBlobInput = Omit<
  DecisionReferenceBlob,
  "format" | "formatVersion" | "coordinates" | "pieces"
> & { coordinates: ReferenceCoordinateSnapshot };
const preflightWriterSize = (
  input: ReferenceBlobInput,
  initial: JsonPlan,
  budget: WorkBudget,
): Result<void, ReferenceBlobError> => {
  const ids = new Map<string, number>();
  for (const [at, text] of input.strings.entries()) {
    if (typeof text !== "string") {
      return Result.err(failure("shape"));
    }
    ids.set(text, at);
  }
  let count = input.strings.length;
  let additionalStrings = 0;
  let pieces = 0;
  let pieceNodes = 0;
  let stringNodes = 0;
  for (const [position, piece] of input.coordinates.pieces.entries()) {
    if (
      typeof piece.pieceId !== "string" ||
      typeof piece.field !== "string" ||
      typeof piece.text !== "string"
    ) {
      return Result.err(failure("coordinates"));
    }
    let id = ids.get(piece.pieceId);
    if (id === undefined) {
      id = count;
      count += 1;
      ids.set(piece.pieceId, id);
      const bytes = jsonStringBytes(piece.pieceId, budget);
      if (bytes === undefined) {
        return Result.err(failure("oversized"));
      }
      additionalStrings += bytes + (count > 1 ? 1 : 0);
      stringNodes += 1;
    }
    const piecePlan = preflightJson(
      { field: piece.field, id, utf16Length: piece.text.length },
      budget,
      undefined,
      { sizeMode: "construction-lower-bound" },
    );
    if (piecePlan.isErr()) {
      return Result.err(piecePlan.error);
    }
    pieces += piecePlan.value.bytes + (position > 0 ? 1 : 0);
    pieceNodes += piecePlan.value.nodes;
  }
  const header = preflightJson(
    {
      format: "stella-reference-blob",
      formatVersion: REFERENCE_BLOB_VERSION,
      coordinates: {
        normalizerRevision: input.coordinates.normalizerRevision,
        displayRevision: input.coordinates.displayRevision,
        coordinateSpaceSha256: "0".repeat(64),
      },
      pieces: [],
    },
    budget,
    undefined,
    { sizeMode: "construction-lower-bound" },
  );
  if (header.isErr()) {
    return Result.err(header.error);
  }
  return count > REFERENCE_BLOB_LIMITS.strings ||
    initial.nodes + header.value.nodes - 1 + pieceNodes + stringNodes >
      REFERENCE_BLOB_LIMITS.nodes ||
    initial.bytes + header.value.bytes - 1 + pieces + additionalStrings >
      REFERENCE_BLOB_MAX_BYTES
    ? Result.err(failure("oversized"))
    : Result.ok(undefined);
};

type ReferenceRemap = {
  strings: Map<number, number>;
  spans: Map<number, number>;
  identities: Map<number, number>;
  budget: WorkBudget;
};
const mappedRef = (mapping: Map<number, number>, ref: number): number => {
  const value = mapping.get(ref);
  if (value === undefined) {
    return panic("Validated reference missing during canonical remap");
  }
  return value;
};
const mapSpans = (refs: number[], remap: ReferenceRemap): number[] => {
  charge(remap.budget, refs.length);
  return refs.map((ref) => mappedRef(remap.spans, ref));
};
const remapTargetIdentity = (
  identity: ReferenceTarget["identity"],
  remap: ReferenceRemap,
): void => {
  switch (identity.type) {
    case "determined":
      identity.ref = mappedRef(remap.identities, identity.ref);
      return;
    case "ambiguous":
      identity.candidateRefs = identity.candidateRefs.map((ref) =>
        mappedRef(remap.identities, ref),
      );
      identity.evidenceSpanRefs = mapSpans(identity.evidenceSpanRefs, remap);
      return;
    case "undetermined":
      identity.printedSpanRefs = mapSpans(identity.printedSpanRefs, remap);
      return;
    case "date-window":
      identity.printedName = mappedRef(remap.strings, identity.printedName);
      identity.printedSpanRefs = mapSpans(identity.printedSpanRefs, remap);
      for (const candidate of identity.candidates) {
        candidate.ref = mappedRef(remap.identities, candidate.ref);
      }
      return;
    default:
      identity satisfies never;
      return panic("Unhandled canonical reference identity");
  }
};
const remapBinding = (
  binding: ReferenceTarget["binding"],
  remap: ReferenceRemap,
): void => {
  switch (binding.type) {
    case "unavailable":
      return;
    case "decision-identity":
      binding.courtSpanRefs = mapSpans(binding.courtSpanRefs, remap);
      binding.docketSpanRefs = mapSpans(binding.docketSpanRefs, remap);
      binding.dateSpanRefs = mapSpans(binding.dateSpanRefs, remap);
      return;
    case "number":
    case "alias":
    case "title":
    case "definition":
    case "carry-over":
      binding.spanRefs = mapSpans(binding.spanRefs, remap);
      return;
    default:
      binding satisfies never;
      return panic("Unhandled canonical reference binding");
  }
};
const remapVersion = (
  version: ReferenceTarget["appliedVersion"],
  remap: ReferenceRemap,
): void => {
  const statements =
    version.type === "ambiguous_statements" ? version.statements : [version];
  for (const statement of statements) {
    if (statement.type === "not_stated" || statement.type === "unavailable") {
      continue;
    }
    statement.evidenceSpanRefs = mapSpans(statement.evidenceSpanRefs, remap);
    if (statement.type === "stated_version") {
      statement.amendmentWorkIdentifier = mappedRef(
        remap.strings,
        statement.amendmentWorkIdentifier,
      );
    }
  }
};
const remapOccurrence = (
  occurrence: ReferenceOccurrence,
  remap: ReferenceRemap,
): void => {
  occurrence.mention = mapSpans(occurrence.mention, remap);
  occurrence.tokens = mapSpans(occurrence.tokens, remap);
  const recognition = occurrence.recognition;
  switch (recognition.type) {
    case "reference":
      break;
    case "unsupported":
      recognition.printedSpanRefs = mapSpans(
        recognition.printedSpanRefs,
        remap,
      );
      break;
    case "undeterminable":
      recognition.evidenceSpanRefs = mapSpans(
        recognition.evidenceSpanRefs,
        remap,
      );
      break;
    case "not-a-reference":
      recognition.ruleId = mappedRef(remap.strings, recognition.ruleId);
      recognition.evidenceSpanRefs = mapSpans(
        recognition.evidenceSpanRefs,
        remap,
      );
      break;
    default:
      recognition satisfies never;
      return panic("Unhandled canonical recognition");
  }
  for (const target of occurrence.targets) {
    remapTargetIdentity(target.identity, remap);
    remapBinding(target.binding, remap);
    remapVersion(target.appliedVersion, remap);
    switch (target.path.type) {
      case "national":
        target.path.wire = mappedRef(remap.strings, target.path.wire);
        break;
      case "unsupported":
        target.path.printedSpanRefs = mapSpans(
          target.path.printedSpanRefs,
          remap,
        );
        break;
      case "none":
      case "eu":
        break;
      default:
        target.path satisfies never;
        return panic("Unhandled canonical path");
    }
  }
};
const identityKey = (identity: ReferenceIdentity): string => {
  const encoded = canonicalReferenceJson(identity);
  if (encoded.isErr()) {
    return panic("Validated identity cannot be encoded");
  }
  return encoded.value;
};
/** Only table positions change; reading order, candidates and token ordinals do not. */
const canonicalTables = (
  blob: DecisionReferenceBlob,
  budget: WorkBudget,
): Result<DecisionReferenceBlob, ReferenceBlobError> => {
  const alreadyCanonical = checkCanonicalTables(blob, budget);
  if (budget.remaining < 0) {
    return Result.err(failure("oversized"));
  }
  if (alreadyCanonical === undefined) {
    return Result.ok(blob);
  }
  const result = structuredClone(blob);
  const strings = result.strings
    .map((value, original) => ({ value, original }))
    .toSorted((left, right) =>
      compareBudgeted(left.value, right.value, budget),
    );
  if (budget.remaining < 0) {
    return Result.err(failure("oversized"));
  }
  const remap: ReferenceRemap = {
    strings: new Map(
      strings.map(({ original }, position) => [original, position]),
    ),
    spans: new Map(),
    identities: new Map(),
    budget,
  };
  result.strings = strings.map(({ value }) => value);
  for (const piece of result.pieces) {
    piece.id = mappedRef(remap.strings, piece.id);
  }
  for (const span of result.spans) {
    span[3] = mappedRef(remap.strings, span[3]);
  }
  for (const identity of result.identities) {
    identity.namespace = mappedRef(remap.strings, identity.namespace);
    identity.identifier = mappedRef(remap.strings, identity.identifier);
    if (identity.type === "decision") {
      if (identity.court !== null) {
        identity.court = mappedRef(remap.strings, identity.court);
      }
      if (identity.docket !== null) {
        identity.docket = mappedRef(remap.strings, identity.docket);
      }
    }
  }
  const identities = result.identities
    .map((value, original) => ({ value, original, key: identityKey(value) }))
    .toSorted((left, right) => compareBudgeted(left.key, right.key, budget));
  if (budget.remaining < 0) {
    return Result.err(failure("oversized"));
  }
  remap.identities = new Map(
    identities.map(({ original }, position) => [original, position]),
  );
  result.identities = identities.map(({ value }) => value);
  const spans = result.spans
    .map((value, original) => ({ value, original }))
    .toSorted((left, right) => {
      charge(budget, 4);
      return (
        compareSpan(left.value, right.value) || left.value[3] - right.value[3]
      );
    });
  if (budget.remaining < 0) {
    return Result.err(failure("oversized"));
  }
  remap.spans = new Map(
    spans.map(({ original }, position) => [original, position]),
  );
  result.spans = spans.map(({ value }) => value);
  for (const occurrence of result.occurrences) {
    remapOccurrence(occurrence, remap);
    if (budget.remaining < 0) {
      return Result.err(failure("oversized"));
    }
  }
  return Result.ok(result);
};
const checkCanonicalTables = (
  blob: DecisionReferenceBlob,
  budget: WorkBudget,
): ValidationCheck => {
  for (let at = 1; at < blob.strings.length; at += 1) {
    const previous = blob.strings.at(at - 1);
    const current = blob.strings.at(at);
    if (
      previous === undefined ||
      current === undefined ||
      compareBudgeted(previous, current, budget) >= 0
    ) {
      return "canonical";
    }
  }
  let previousIdentity: string | undefined;
  for (const identity of blob.identities) {
    const current = identityKey(identity);
    if (
      previousIdentity !== undefined &&
      compareBudgeted(previousIdentity, current, budget) >= 0
    ) {
      return "canonical";
    }
    previousIdentity = current;
  }
  for (let at = 1; at < blob.spans.length; at += 1) {
    const previous = blob.spans.at(at - 1);
    const current = blob.spans.at(at);
    charge(budget, 4);
    if (!previous || !current || compareSpan(previous, current) >= 0) {
      return "canonical";
    }
  }
  return undefined;
};

/** Known writer input only; a degraded read model cannot be written back. */
export const createDecisionReferenceBlob = async (
  input: ReferenceBlobInput,
): Promise<Result<DecisionReferenceBlob, ReferenceBlobError>> =>
  await boundary(async () => {
    // Construction size admission is bounded independently of model validation,
    // just as coordinate hashing is; it must not surcharge the shared model gate.
    const constructionBudget = { remaining: REFERENCE_BLOB_LIMITS.workUnits };
    const tables = preflightTables(input);
    if (tables.isErr()) {
      return Result.err(tables.error);
    }
    // A strict lower bound can refuse only an output that cannot fit. Interned
    // strings stay byte-exact; remapped integers and normalized scalars use their
    // minimum widths. The shared canonical gate checks actual bytes before emit.
    const initialBytes = preflightJson(
      input,
      constructionBudget,
      "coordinates",
      { sizeMode: "construction-lower-bound" },
    );
    if (initialBytes.isErr()) {
      return Result.err(initialBytes.error);
    }
    const snapshotPlan = preflightSnapshot(input.coordinates);
    if (snapshotPlan.isErr()) {
      return Result.err(snapshotPlan.error);
    }
    const size = preflightWriterSize(
      input,
      initialBytes.value,
      constructionBudget,
    );
    if (size.isErr()) {
      return Result.err(size.error);
    }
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
    const budget = { remaining: REFERENCE_BLOB_LIMITS.workUnits };
    const validated = validateKnownBlob(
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
      { type: "writer", budget },
    );
    if (validated.isErr()) {
      return Result.err(validated.error);
    }
    const normalized = canonicalTables(validated.value, budget);
    if (normalized.isErr()) {
      return Result.err(normalized.error);
    }
    // The verified input's coordinates survive remapping unchanged. Admission
    // of the canonical result is the same gate used by encoder and decoder.
    return validateCanonicalModel(normalized.value, undefined);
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
  let kindFailure: ValidationCheck;
  const nationalWires: NationalWireCache = new Map();
  const occurrences = root["occurrences"].map(
    (occurrenceValue, occurrenceIndex) => {
      const occurrence = recordOf(occurrenceValue);
      if (!occurrence || !isUnknownArray(occurrence["targets"])) {
        return occurrenceValue;
      }
      const targets = occurrence["targets"].map((value, targetIndex) => {
        const target = recordOf(value);
        const kind = target?.["kind"];
        if (
          !target ||
          (kind !== "provision" && kind !== "instrument" && kind !== "decision")
        ) {
          return value;
        }
        const path = recordOf(target["path"]);
        if (!path || typeof path["type"] !== "string") {
          return value;
        }
        const type = path["type"];
        if (!compatiblePathKind(kind, type)) {
          kindFailure = "target";
          return value;
        }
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
  if (kindFailure !== undefined) {
    return Result.err(failure(kindFailure));
  }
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
    const scanned = scanJsonMembers(originalJson);
    if (scanned.isErr()) {
      return Result.err(scanned.error);
    }
    // Only the independent global limits and duplicate check run before root
    // dispatch. Apply owned limits before allocating a recognized known object.
    if (scanned.value.currentVersion && scanned.value.currentScope) {
      const owned = scanJsonMembers(originalJson, true);
      if (owned.isErr()) {
        return Result.err(owned.error);
      }
    }
    const raw: unknown = JSON.parse(originalJson);
    const canonicalRaw = canonicalJson(raw, "opaque");
    if (canonicalRaw.isErr()) {
      return Result.err(canonicalRaw.error);
    }
    if (canonicalRaw.value !== originalJson) {
      return Result.err(failure("canonical"));
    }
    if (typeof raw !== "object" || raw === null || !("formatVersion" in raw)) {
      return Result.err(failure("shape"));
    }
    if (raw.formatVersion !== REFERENCE_BLOB_VERSION) {
      return Result.err(failure("format-version-unknown"));
    }
    if (!("scope" in raw) || raw.scope !== "piece-local") {
      return Result.err(failure("scope-unknown"));
    }
    const tablePlan = preflightTables(raw);
    if (tablePlan.isErr()) {
      return Result.err(tablePlan.error);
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
    const known = validateCanonicalModel(
      degraded.value.view,
      verified,
      degraded.value.nationalWires,
    );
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
    const budget = { remaining: REFERENCE_BLOB_LIMITS.workUnits };
    const known = validateKnownBlob(value, undefined, {
      type: "writer",
      budget,
    });
    if (known.isErr()) {
      return Result.err(known.error);
    }
    const normalized = canonicalTables(known.value, budget);
    if (normalized.isErr()) {
      return Result.err(normalized.error);
    }
    // Normalization has its own bounded work; no bytes may be emitted until
    // the same canonical model has passed the reader's exact charged gate.
    const readable = validateCanonicalModel(normalized.value, undefined);
    if (readable.isErr()) {
      return Result.err(readable.error);
    }
    const encodedJson = canonicalReferenceJson(readable.value);
    if (encodedJson.isErr()) {
      return Result.err(encodedJson.error);
    }
    const hashed = await Result.tryPromise({
      try: async () => await sha256Hex(encodedJson.value),
      catch: () => failure("hash"),
    });
    return hashed.map((blobSha256) => ({
      canonicalJson: encodedJson.value,
      blobSha256,
    }));
  }, "shape");
