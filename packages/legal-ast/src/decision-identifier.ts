// parser-output-unchanged: the identifier count cap splits into a stored and a shown cap, and a case-number list splitter is added; only the versioned CourtListener plan calls the splitter, and a record naming more than 32 identifiers was refused before, so no stored row's output changes.
// parser-output-unchanged: Unicode owner migration retains native normalization forms, mark classes and operation order; no folding is added.
// parser-output-unchanged: Identifier checks are named for schema publication; accepted values are identical.
// parser-output-unchanged: [cz-ns] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [cz-nss] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [cz-us] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [cz-regional] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [sk-courts] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [sk-us] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [pl-courts] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [pl-sn] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [pl-kio] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [pl-tk] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [pl-nsa] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [pl-ncourt] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-courts] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-vfgh] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-vwgh] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-bvwg] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-lvwg] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-asylgh] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-ubas] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-uvs] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-verg] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-umse] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-bks] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [at-findok] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [eu-ecj] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [hu-bhgy] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [pl-kis] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: [pl-uodo] adding the Commission identifier variant does not change this adapter’s emitted identifiers.
// parser-output-unchanged: the authority decision number type adds a union member; parsers that never emit it produce identical output.
import { panic } from "better-result";
import * as v from "valibot";

import { normalizeUnicode } from "@stll/text-normalize";

import { stripDangerousChars } from "./text-sanitize.js";

export const DECISION_IDENTIFIER_TYPES = {
  AUTHORITY_DECISION_NUMBER: "authority-decision-number",
  CASE_NUMBER: "case-number",
  COMMISSION_CASE_NUMBER: "commission-case-number",
  ECLI: "ecli",
  NEUTRAL_CITATION: "neutral-citation",
  REPORTER_CITATION: "reporter-citation",
} as const;

export type DecisionIdentifierType =
  (typeof DECISION_IDENTIFIER_TYPES)[keyof typeof DECISION_IDENTIFIER_TYPES];

/**
 * The kinds of reference a decision's primary one can be. An ECLI is never
 * the primary: decisions carry it in a field of its own.
 */
export const DECISION_PRIMARY_REFERENCE_TYPES = [
  DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION,
  DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
] as const;

export type DecisionPrimaryReferenceType =
  (typeof DECISION_PRIMARY_REFERENCE_TYPES)[number];

export type AuthorityDecisionNumberIdentifier = {
  type: typeof DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER;
  value: string;
};

export type CaseNumberIdentifier = {
  type: typeof DECISION_IDENTIFIER_TYPES.CASE_NUMBER;
  value: string;
};

export type EcliIdentifier = {
  type: typeof DECISION_IDENTIFIER_TYPES.ECLI;
  value: string;
};

export type CommissionCaseNumberIdentifier = {
  type: typeof DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER;
  value: string;
};

export type NeutralCitationIdentifier = {
  type: typeof DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION;
  value: string;
};

export type ReporterCitationIdentifier = {
  type: typeof DECISION_IDENTIFIER_TYPES.REPORTER_CITATION;
  value: string;
};

export type DecisionIdentifier =
  | AuthorityDecisionNumberIdentifier
  | CaseNumberIdentifier
  | CommissionCaseNumberIdentifier
  | EcliIdentifier
  | NeutralCitationIdentifier
  | ReporterCitationIdentifier;

/** A decision has one or more identifiers; parallel citations are separate items. */
export type DecisionIdentifiers = readonly [
  DecisionIdentifier,
  ...DecisionIdentifier[],
];

/** Shared storage boundary for every identifier spelling. */
export const DECISION_IDENTIFIER_MAX_LENGTH = 256;

/**
 * How many identifiers one decision may store. Each is a lookup key, so the
 * decision is found by every one; a consolidated docket names hundreds of
 * cases. Ingestion, storage and lookup bounds use this cap.
 */
export const DECISION_IDENTIFIER_STORED_MAX_COUNT = 512;

/**
 * How many identifiers a reader is shown: a read, a search hit, an MCP answer
 * and a corpus projection carry at most this many and count the rest in
 * `identifiersOmitted`.
 */
export const DECISION_IDENTIFIER_SHOWN_MAX_COUNT = 32;

export type ShownDecisionIdentifiers<T> = {
  identifiers: [T, ...T[]];
  /** Identifiers the decision stores beyond those shown. */
  identifiersOmitted: number;
};

/** The first identifiers in the order given, and how many more there are. */
export const shownDecisionIdentifiers = <T>([first, ...rest]: readonly [
  T,
  ...T[],
]): ShownDecisionIdentifiers<T> => ({
  identifiers: [
    first,
    ...rest.slice(0, DECISION_IDENTIFIER_SHOWN_MAX_COUNT - 1),
  ],
  identifiersOmitted: Math.max(
    0,
    rest.length - (DECISION_IDENTIFIER_SHOWN_MAX_COUNT - 1),
  ),
});

const DIGIT = /\p{Nd}/u;
const LETTER_OR_MARK = /[\p{L}\p{M}]/u;
const WHITESPACE = /\s/u;

type Span = { start: number; end: number };

/** The spans of `value` within `range` between separators, empty ones dropped. */
const separatedSpans = (
  value: string,
  range: Span,
  separator: string,
): Span[] => {
  const spans: Span[] = [];
  let start = range.start;
  for (;;) {
    const at = value.indexOf(separator, start);
    const end = at === -1 || at >= range.end ? range.end : at;
    if (value.slice(start, end).trim() !== "") {
      spans.push({ start, end });
    }
    if (end === range.end) {
      return spans;
    }
    start = at + separator.length;
  }
};

/**
 * The items of `value` within `range` at `separator`: a fragment without a
 * digit is a label and joins the next fragment, and a trailing one joins the
 * previous.
 */
const listItems = (value: string, range: Span, separator: string): Span[] => {
  const items: Span[] = [];
  // Widened: the loop below assigns it.
  let label = null as Span | null;
  for (const span of separatedSpans(value, range, separator)) {
    if (!DIGIT.test(value.slice(span.start, span.end))) {
      label = { start: label?.start ?? span.start, end: span.end };
      continue;
    }
    items.push({ start: label?.start ?? span.start, end: span.end });
    label = null;
  }
  const last = items.at(-1);
  if (label !== null) {
    if (last === undefined) {
      items.push(label);
    } else {
      last.end = label.end;
    }
  }
  return items;
};

/**
 * Splits an item at each whitespace-preceded repetition of its own leading
 * label (its leading run of non-digit characters) that a digit-bearing token
 * follows.
 */
const splitAtRepeatedLabel = (item: string): string[] => {
  const firstDigit = item.search(DIGIT);
  const label = firstDigit <= 0 ? "" : item.slice(0, firstDigit).trim();
  if (label === "") {
    return [item];
  }
  const labelEndsInLetter = LETTER_OR_MARK.test(label.at(-1) ?? "");
  const starts = [0];
  let from = 1;
  for (;;) {
    const at = item.indexOf(label, from);
    if (at === -1) {
      break;
    }
    from = at + 1;
    const after = item.slice(at + label.length);
    const token = after.trimStart().split(/\s/u, 1).at(0) ?? "";
    if (
      WHITESPACE.test(item.charAt(at - 1)) &&
      !(labelEndsInLetter && LETTER_OR_MARK.test(after.charAt(0))) &&
      DIGIT.test(token)
    ) {
      starts.push(at);
    }
  }
  return starts.map((start, index) =>
    item.slice(start, starts[index + 1] ?? item.length).trim(),
  );
};

/**
 * The case numbers a publisher printed as one list, each an exact trimmed
 * substring of the source and in source order. Language-blind: where the
 * value holds a `;`, that separates the items and each item is split again
 * at `,`; otherwise `,` separates them. At either level a fragment without a
 * digit is a label and joins the next fragment of its item (a trailing one
 * joins the previous), so `No. 1, Misc.; No. 2, Misc.` keeps each label with
 * its number. An item that repeats its own leading label before further
 * numbers splits at each repetition. A value with no separator and no
 * repeated label is one item. Duplicates are kept for the caller's
 * normalized dedupe.
 */
export const splitCaseNumberList = (value: string): string[] => {
  const whole = { start: 0, end: value.length };
  const items = value.includes(";")
    ? listItems(value, whole, ";").flatMap((item) =>
        listItems(value, item, ","),
      )
    : listItems(value, whole, ",");
  return items.flatMap(({ start, end }) =>
    splitAtRepeatedLabel(value.slice(start, end).trim()).filter(
      (item) => item !== "",
    ),
  );
};

const normalizeStructuredCitation = (value: string): string =>
  normalizeUnicode(stripDangerousChars(value), "NFKC")
    .toLocaleLowerCase("und")
    .replace(/[\p{P}\p{Z}\s]+/gu, "")
    .trim();

const visibleContentCheck = v.check(
  (value: string) => /\S/u.test(stripDangerousChars(value)),
  "Identifier values must contain visible content",
);
const searchableContentCheck = v.check(
  (value: string) => normalizeStructuredCitation(value).length > 0,
  "Structured identifier values must contain searchable content",
);

/**
 * Checks JSON Schema cannot express. A converter publishes the remaining
 * bounded string and leaves these to runtime validation.
 */
export const DECISION_IDENTIFIER_RUNTIME_ONLY_CHECKS = [
  visibleContentCheck,
  searchableContentCheck,
] as const;

const identifierValueSchema = v.pipe(
  v.string(),
  v.maxLength(DECISION_IDENTIFIER_MAX_LENGTH),
  visibleContentCheck,
);

const structuredIdentifierValueSchema = v.pipe(
  identifierValueSchema,
  searchableContentCheck,
);

/** One branch of the identifier schema, for a field that holds only this kind. */
export const reporterCitationIdentifierSchema = v.strictObject({
  type: v.literal(DECISION_IDENTIFIER_TYPES.REPORTER_CITATION),
  value: structuredIdentifierValueSchema,
});

export const decisionIdentifierSchema: v.GenericSchema<DecisionIdentifier> =
  v.variant("type", [
    v.strictObject({
      type: v.literal(DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER),
      value: identifierValueSchema,
    }),
    v.strictObject({
      type: v.literal(DECISION_IDENTIFIER_TYPES.CASE_NUMBER),
      value: identifierValueSchema,
    }),
    v.strictObject({
      type: v.literal(DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER),
      value: structuredIdentifierValueSchema,
    }),
    v.strictObject({
      type: v.literal(DECISION_IDENTIFIER_TYPES.ECLI),
      value: structuredIdentifierValueSchema,
    }),
    v.strictObject({
      type: v.literal(DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION),
      value: structuredIdentifierValueSchema,
    }),
    reporterCitationIdentifierSchema,
  ]);

export const isDecisionIdentifier = (
  value: unknown,
): value is DecisionIdentifier =>
  v.safeParse(decisionIdentifierSchema, value).success;

/**
 * Canonical lookup spelling for identifiers whose syntax is globally stable.
 *
 * Case numbers are intentionally excluded: their meaningful separators and
 * prefixes are jurisdiction-specific, so the owning ingestion adapter must
 * normalize them with its case-number policy.
 */
export const normalizeStructuredDecisionIdentifier = (
  identifier: Exclude<
    DecisionIdentifier,
    AuthorityDecisionNumberIdentifier | CaseNumberIdentifier
  >,
): string => {
  switch (identifier.type) {
    case DECISION_IDENTIFIER_TYPES.ECLI:
      return normalizeStructuredCitation(identifier.value).replace(
        /^ecli/u,
        "",
      );
    case DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION:
    case DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER:
    case DECISION_IDENTIFIER_TYPES.REPORTER_CITATION:
      return normalizeStructuredCitation(identifier.value);
    default: {
      identifier satisfies never;
      return panic(`Unhandled identifier: ${String(identifier)}`);
    }
  }
};
