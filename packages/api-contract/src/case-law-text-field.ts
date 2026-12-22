// parser-output-unchanged: adds the decision-type availability vocabulary; only cz-uohs sets it, and it bumps its own version.
// parser-output-unchanged: the decision-date availability marker is derived only from metadata a source sets; sources that never set it parse as before.
import { panic } from "better-result";

// parser-output-unchanged: Publication provenance and its schema checks affect metadata only, not canonical document payloads.
// parser-output-unchanged: Publisher field absence markers widen the accepted absence fields; adapters that emit none produce the same output.
// parser-output-unchanged: The decision text-source constant names read-time passage selection; no parser emits it.

/** Canonical text used to page and locate a decision's passages. */
export const DECISION_TEXT_SOURCE = {
  AST: "ast",
  FULLTEXT: "fulltext",
} as const;

// parser-output-unchanged: Body absence reasons describe read responses only.
/** Why a resolved decision read has no judgment body. */
export const DECISION_BODY_UNAVAILABLE_REASON = {
  absent: "absent",
  pending: "pending",
  readFailed: "readFailed",
  unavailable: "unavailable",
  emptyPayload: "emptyPayload",
  /** The source's terms took the text back while it was read. */
  withheld: "withheld",
  /** The decision left the corpus this read admits while it was read. */
  leftCorpus: "leftCorpus",
} as const;

export type DecisionBodyUnavailableReason =
  (typeof DECISION_BODY_UNAVAILABLE_REASON)[keyof typeof DECISION_BODY_UNAVAILABLE_REASON];

/** Corrected body truth is additive; legacy response flags keep their contract. */
export const decisionBodyAvailability = (
  bodyUnavailableReason: DecisionBodyUnavailableReason | null,
): {
  bodyUnavailableReason?: DecisionBodyUnavailableReason | null | undefined;
} => ({
  bodyUnavailableReason,
});

export const TEXT_FIELD_TYPE = {
  ABSENT: "absent",
  PRESENT: "present",
} as const;

// parser-output-unchanged: Text availability labels describe public reads only; ingestion output is unchanged.
/** Recorded text presence; licences and read-time failures are separate. */
export const DECISION_TEXT_AVAILABILITY = {
  AVAILABLE: "available",
  METADATA_ONLY: "metadata_only",
} as const;

export type DecisionTextAvailability =
  (typeof DECISION_TEXT_AVAILABILITY)[keyof typeof DECISION_TEXT_AVAILABILITY];

export const DECISION_TEXT_WITHHELD_REASON = {
  SOURCE_LICENCE: "source_licence",
} as const;

export type DecisionTextWithheldReason =
  (typeof DECISION_TEXT_WITHHELD_REASON)[keyof typeof DECISION_TEXT_WITHHELD_REASON];

// parser-output-unchanged: Decision completion reasons describe read-time availability; parsers do not emit them.
/**
 * Why a read held a decision's text back. `not_served`: this surface no longer
 * serves the decision (it left the corpus or the surface's countries), which
 * says nothing about whether its publisher still publishes it.
 */
export const DECISION_TEXT_INCOMPLETE_REASONS = [
  "gate_failed",
  "text_changed",
  "not_served",
  "redistribution_withheld",
] as const;
export type DecisionTextIncompleteReason =
  (typeof DECISION_TEXT_INCOMPLETE_REASONS)[number];

// parser-output-unchanged: Citation text eligibility reasons describe read-time failures; parsers do not emit them.
export const CITATION_TEXT_INCOMPLETE_REASONS = [
  "absent_ast",
  ...DECISION_TEXT_INCOMPLETE_REASONS,
] as const;
export type CitationTextIncompleteReason =
  (typeof CITATION_TEXT_INCOMPLETE_REASONS)[number];

// parser-output-unchanged: citation evidence availability is read-time metadata.
export const CITATION_EVIDENCE_INCOMPLETE_REASONS = [
  "missing_privileges",
  "missing_evidence",
] as const;
export type CitationEvidenceIncompleteReason =
  (typeof CITATION_EVIDENCE_INCOMPLETE_REASONS)[number];
export const CITATION_EVIDENCE_INCOMPLETE_REASON = {
  MISSING_PRIVILEGES: "missing_privileges",
  MISSING_EVIDENCE: "missing_evidence",
} as const satisfies Record<
  Uppercase<CitationEvidenceIncompleteReason>,
  CitationEvidenceIncompleteReason
>;

export const TEXT_ABSENCE_REASONS = [
  "not_published",
  "parse_failed",
  "publisher_placeholder",
  "redistribution_withheld",
  "missing_text",
  "text_changed",
] as const;

export type TextAbsenceReason = (typeof TEXT_ABSENCE_REASONS)[number];

export const TEXT_ABSENCE_REASON = {
  NOT_PUBLISHED: "not_published",
  PARSE_FAILED: "parse_failed",
  PUBLISHER_PLACEHOLDER: "publisher_placeholder",
  REDISTRIBUTION_WITHHELD: "redistribution_withheld",
  MISSING_TEXT: "missing_text",
  TEXT_CHANGED: "text_changed",
} as const satisfies Record<Uppercase<TextAbsenceReason>, TextAbsenceReason>;

export type TextField =
  | {
      readonly type: typeof TEXT_FIELD_TYPE.PRESENT;
      readonly text: string;
    }
  | {
      readonly type: typeof TEXT_FIELD_TYPE.ABSENT;
      readonly reason: TextAbsenceReason;
    };

export const DECISION_HEADNOTE_TRUNCATION_MARK = "…";

/**
 * What a publisher filed a decision under, where they wrote no headnote: a
 * subject index or an area of law. Its own branch rather than one more string,
 * because a classification is a list of terms and a headnote is a sentence,
 * and a row that draws them the same way reads the tags as prose.
 */
export const DECISION_HEADNOTE_KEYWORDS = "keywords";

/**
 * A bounded publisher-summary preview returned for a public decision row.
 * Truncated text retains its terminal mark for clients that do not yet read
 * the explicit flag.
 */
export type DecisionHeadnotePreview =
  | Extract<TextField, { readonly type: typeof TEXT_FIELD_TYPE.ABSENT }>
  | (Extract<TextField, { readonly type: typeof TEXT_FIELD_TYPE.PRESENT }> & {
      readonly truncated: boolean;
    })
  | {
      readonly type: typeof DECISION_HEADNOTE_KEYWORDS;
      readonly items: readonly string[];
      /**
       * How many terms the publisher filed that the row's budget dropped. A
       * count rather than a flag, because a row that shows part of a filing
       * has to say how much of it is missing.
       */
      readonly omitted: number;
    };

/** How a classification reads where only one line of text will do. */
export const DECISION_KEYWORD_SEPARATOR = " · ";

/**
 * A row's publisher summary as the cell draws it: the sentence with the
 * publisher's own breaks, the terms as one line, and empty where they
 * supplied none. A find reads this one, because it may only keep a row whose
 * match the reader can then see marked in the cell.
 */
export const decisionHeadnoteText = (
  headnote: DecisionHeadnotePreview,
): string => {
  switch (headnote.type) {
    case TEXT_FIELD_TYPE.PRESENT:
      return headnote.text;
    case DECISION_HEADNOTE_KEYWORDS:
      return headnote.items.join(DECISION_KEYWORD_SEPARATOR);
    case TEXT_FIELD_TYPE.ABSENT:
      return "";
    default:
      headnote satisfies never;
      return panic(`Unhandled decision headnote: ${String(headnote)}`);
  }
};

/**
 * The same summary where only one line will do: a prompt that grounds a
 * suggestion gives the model one decision per line, and a break inside one
 * would read as the next decision. Derived from the reading above rather than
 * written beside it.
 */
export const decisionHeadnoteLine = (
  headnote: DecisionHeadnotePreview,
): string => decisionHeadnoteText(headnote).replaceAll("\n", " ");

export const DECISION_TEXT_FIELD = {
  ABSTRACT: "abstract",
  HEADNOTE: "headnote",
  LEGAL_SENTENCE: "legalSentence",
  SUMMARY: "summary",
} as const;

export type DecisionTextFieldKey =
  (typeof DECISION_TEXT_FIELD)[keyof typeof DECISION_TEXT_FIELD];

export const DECISION_TEXT_FIELD_KEYS = Object.freeze(
  Object.values(DECISION_TEXT_FIELD),
);

export const DECISION_TEXT_ABSENCE_METADATA_KEY = "_stellaDecisionTextAbsence";
export const DECISION_TEXT_ABSENCE_VERSION_METADATA_KEY =
  "_stellaDecisionTextAbsenceVersion";
export const DECISION_TEXT_ABSENCE_SCHEMA_VERSION = 2;

export const DECISION_PUBLICATION_FIELD_KEYS = Object.freeze([
  "ecli",
  "decisionDate",
  "decisionType",
  "sourceUrl",
  "documentUrl",
] as const);

export type DecisionPublicationFieldKey =
  (typeof DECISION_PUBLICATION_FIELD_KEYS)[number];

export const DECISION_ABSENCE_FIELD_KEYS = Object.freeze([
  ...DECISION_TEXT_FIELD_KEYS,
  ...DECISION_PUBLICATION_FIELD_KEYS,
]);

export const SK_US_ECLI_AVAILABILITY_STATUSES = [
  "published",
  "not_published",
  "not_stated",
] as const;

export type SkUsEcliAvailability = {
  status: (typeof SK_US_ECLI_AVAILABILITY_STATUSES)[number];
};

/**
 * The adapter's reader looked for a value in the document it read and found
 * none. This is a fact about that reader at `parserVersion`, never about the
 * publisher: a later reader may find what this one missed. `headersRead` says
 * whether the page headers were among the text it searched.
 */
export const READER_MISS_STATUS = "not-found-by-reader";

export type ReaderMiss = {
  status: typeof READER_MISS_STATUS;
  parserVersion: number;
  headersRead: boolean;
};

/**
 * Whether the source states a decision's issue date. Any source declares it
 * in `metadata.decisionDateAvailability` when the date is not published, so
 * the absence is a typed marker rather than a missing value. A reader that
 * could not find a date states its miss, never that the source published
 * none.
 */
export const DECISION_DATE_AVAILABILITY_STATUSES = [
  "published",
  "not-published-by-source",
  READER_MISS_STATUS,
] as const;

export type DecisionDateAvailability =
  { status: "published" | "not-published-by-source" } | ReaderMiss;

/**
 * Whether the source names a decision's type in words. A source that names it
 * only by a code (an address in a code list) or not at all declares it in
 * `metadata.decisionTypeAvailability`, so the absence is a typed marker.
 */
export const DECISION_TYPE_AVAILABILITY_STATUSES = [
  "published",
  "not-published-by-source",
  READER_MISS_STATUS,
] as const;

export type DecisionTypeAvailability =
  { status: "published" | "not-published-by-source" } | ReaderMiss;

/**
 * Whether the stored text carries every character the source printed.
 *
 * A parser that finds its reading differs from the printed text still stores
 * and publishes the decision; the difference is stated here, in
 * `metadata.textFidelity`, beside the raw it can be re-read from. A decision
 * whose reading matches states nothing.
 */
export const DECISION_TEXT_FIDELITY_METADATA_KEY = "textFidelity";

/**
 * `mismatch`: characters are missing or added. `reordered`: the text carries
 * exactly the printed characters, in another order.
 */
export const DECISION_TEXT_FIDELITY_STATUSES = [
  "mismatch",
  "reordered",
] as const;

export type DecisionTextFidelity = {
  status: (typeof DECISION_TEXT_FIDELITY_STATUSES)[number];
  /** Non-space characters the source printed that the text lacks. */
  missingChars: number;
  /** Non-space characters the text carries that the source did not print. */
  extraChars: number;
  /** Offset in the printed non-space sequence where the reading first departs from it. */
  firstDifferenceAt: number;
};

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Counts and offsets are never negative, and a `reordered` text carries the
 * printed characters exactly, so it misses and adds none.
 */
export const isDecisionTextFidelity = (
  value: unknown,
): value is DecisionTextFidelity =>
  typeof value === "object" &&
  value !== null &&
  "status" in value &&
  "missingChars" in value &&
  "extraChars" in value &&
  "firstDifferenceAt" in value &&
  DECISION_TEXT_FIDELITY_STATUSES.some((status) => status === value.status) &&
  isCount(value.missingChars) &&
  isCount(value.extraChars) &&
  isCount(value.firstDifferenceAt) &&
  (value.status !== "reordered" ||
    (value.missingChars === 0 && value.extraChars === 0));

export const SK_COURTS_SOURCE_URL_STATUSES = [
  "published",
  "not-published-by-source",
  "rejected-url",
  "detail-unavailable",
] as const;

export type SkCourtsSourceUrlStatus =
  (typeof SK_COURTS_SOURCE_URL_STATUSES)[number];

/** Stored beside nullable publisher fields; each marker carries its reason. */
export type DecisionTextAbsenceEntry = {
  readonly field: DecisionTextFieldKey | DecisionPublicationFieldKey;
  readonly reason: TextAbsenceReason;
};

export const DECISION_TEXT_METADATA_KEYS = Object.freeze([
  ...DECISION_TEXT_FIELD_KEYS,
  DECISION_TEXT_ABSENCE_METADATA_KEY,
  DECISION_TEXT_ABSENCE_VERSION_METADATA_KEY,
]);

export type ReadDecisionTextFields = Readonly<
  Record<DecisionTextFieldKey, TextField>
>;

const isDecisionTextAbsenceEntry = (
  input: unknown,
): input is { readonly field: string; readonly reason: TextAbsenceReason } =>
  typeof input === "object" &&
  input !== null &&
  !Array.isArray(input) &&
  Object.keys(input).length === 2 &&
  Object.hasOwn(input, "field") &&
  Object.hasOwn(input, "reason") &&
  "field" in input &&
  "reason" in input &&
  typeof input.field === "string" &&
  TEXT_ABSENCE_REASONS.some((reason) => reason === input.reason);

export type DecisionTextAbsenceParseResult =
  | { readonly type: "invalid" }
  | {
      readonly type: "valid";
      readonly entries: readonly DecisionTextAbsenceEntry[];
    };

export const parseDecisionTextAbsence = (
  value: unknown,
): DecisionTextAbsenceParseResult => {
  if (value === undefined) {
    return { type: "valid", entries: [] };
  }
  if (!Array.isArray(value)) {
    return { type: "invalid" };
  }
  const entries: DecisionTextAbsenceEntry[] = [];
  const seenFields = new Set<string>();
  for (const entry of value) {
    if (!isDecisionTextAbsenceEntry(entry) || seenFields.has(entry.field)) {
      return { type: "invalid" };
    }
    seenFields.add(entry.field);
    const field = DECISION_ABSENCE_FIELD_KEYS.find(
      (candidate) => candidate === entry.field,
    );
    if (field === undefined) {
      continue;
    }
    entries.push({ field, reason: entry.reason });
  }
  return { type: "valid", entries };
};

export type DecisionTextAbsenceInspection =
  | { readonly type: "legacy" }
  | {
      readonly type: "current";
      readonly missingFields: readonly DecisionTextFieldKey[];
    }
  | { readonly type: "invalid"; readonly reason: "schema_version" | "sidecar" };

/** Missing reasons are defects only for writes that promised explicit absence. */
export const inspectDecisionTextAbsence = (
  metadata: Readonly<Record<string, unknown>> | null,
): DecisionTextAbsenceInspection => {
  const version = metadata?.[DECISION_TEXT_ABSENCE_VERSION_METADATA_KEY];
  if (
    version !== undefined &&
    version !== DECISION_TEXT_ABSENCE_SCHEMA_VERSION
  ) {
    return { type: "invalid", reason: "schema_version" };
  }
  const absence = parseDecisionTextAbsence(
    metadata?.[DECISION_TEXT_ABSENCE_METADATA_KEY],
  );
  if (absence.type === "invalid") {
    return { type: "invalid", reason: "sidecar" };
  }
  // A null metadata object has no version, so it is always legacy.
  if (metadata === null || version === undefined) {
    return { type: "legacy" };
  }
  return {
    type: "current",
    missingFields: DECISION_TEXT_FIELD_KEYS.filter(
      (field) =>
        (metadata[field] === null || metadata[field] === undefined) &&
        !absence.entries.some((entry) => entry.field === field),
    ),
  };
};
