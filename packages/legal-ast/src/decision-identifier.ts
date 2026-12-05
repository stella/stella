// parser-output-unchanged: only the versioned CourtListener plan reads docket lists, and the identifier presentation order is read-side only.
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

import {
  isMiscellaneousDocketLabel,
  readPrintedDocket,
  US_DOCKET_PREFIX_SOURCE,
} from "./citation-prefix.js";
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

const decisionIdentifierOmissionCountSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(DECISION_IDENTIFIER_STORED_MAX_COUNT),
);
const decisionIdentifierOmissionCountEntries = {
  [DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER]:
    decisionIdentifierOmissionCountSchema,
  [DECISION_IDENTIFIER_TYPES.CASE_NUMBER]:
    decisionIdentifierOmissionCountSchema,
  [DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER]:
    decisionIdentifierOmissionCountSchema,
  [DECISION_IDENTIFIER_TYPES.ECLI]: decisionIdentifierOmissionCountSchema,
  [DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION]:
    decisionIdentifierOmissionCountSchema,
  [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION]:
    decisionIdentifierOmissionCountSchema,
} satisfies Record<
  DecisionIdentifierType,
  typeof decisionIdentifierOmissionCountSchema
>;
export const decisionIdentifierOmissionCountsSchema = v.partial(
  v.strictObject(decisionIdentifierOmissionCountEntries),
);

export type DecisionIdentifierOmissionCounts = v.InferOutput<
  typeof decisionIdentifierOmissionCountsSchema
>;

type ShownDecisionIdentifiers = {
  identifiers: [DecisionIdentifier, ...DecisionIdentifier[]];
  identifiersOmitted: number;
  identifiersOmittedByType?: DecisionIdentifierOmissionCounts;
};

const PRESENTATION_ORDER = {
  [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION]: 0,
  [DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION]: 0,
  [DECISION_IDENTIFIER_TYPES.ECLI]: 1,
  [DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER]: 2,
  [DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER]: 2,
  [DECISION_IDENTIFIER_TYPES.CASE_NUMBER]: 3,
} as const satisfies Record<DecisionIdentifierType, number>;

const compareIdentifierText = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

/** Stable key order used by stored decision projections. */
export const compareDecisionIdentifierKeys = (
  left: DecisionIdentifier,
  right: DecisionIdentifier,
): number =>
  compareIdentifierText(left.type, right.type) ||
  compareIdentifierText(left.value, right.value);

/** The primary, then citations and ECLI, other references, and dockets. */
export const shownDecisionIdentifiers = (
  identifiers: readonly DecisionIdentifier[],
  {
    caseNumber,
    caseNumberType,
  }: {
    caseNumber: string;
    caseNumberType: DecisionPrimaryReferenceType;
  },
): ShownDecisionIdentifiers => {
  const primary = { type: caseNumberType, value: caseNumber };
  const ordered = identifiers
    .filter(
      ({ type, value }) => type !== primary.type || value !== primary.value,
    )
    .toSorted(
      (left, right) =>
        PRESENTATION_ORDER[left.type] - PRESENTATION_ORDER[right.type] ||
        compareDecisionIdentifierKeys(left, right),
    );
  const remainingSlots = DECISION_IDENTIFIER_SHOWN_MAX_COUNT - 1;
  const omissions = ordered.slice(remainingSlots);
  const omittedByType = new Map<DecisionIdentifierType, number>();
  for (const { type } of omissions) {
    omittedByType.set(type, (omittedByType.get(type) ?? 0) + 1);
  }
  return {
    identifiers: [primary, ...ordered.slice(0, remainingSlots)],
    identifiersOmitted: omissions.length,
    ...(omittedByType.size === 0
      ? {}
      : { identifiersOmittedByType: Object.fromEntries(omittedByType) }),
  };
};

const DIGIT = /\p{Nd}/u;
const LETTER_OR_MARK = /[\p{L}\p{M}]/u;
const WHITESPACE = /\s/u;
const GROUPING_COMMA = /(?<=\p{Nd}),\p{Nd}{3}(?!\p{Nd})/uy;
const SEMICOLON_SEPARATOR = /;/gu;
const ITEM_SEPARATOR =
  /&|,|(?<![\p{L}\p{M}\p{N}])(?:and|consolidated\s+with)(?![\p{L}\p{M}\p{N}])(?:\s*:)?/giu;
const RANGE_START = /^\s*(?:to|through|thru)\s+(?=\p{Nd})/iu;
const RANGE_END = /(?:(?:^|\s)(?:to|through|thru|\p{Pd})|\/)\s*$/iu;
const INLINE_DOCKET_LABEL = new RegExp(
  String.raw`(?<=\s)(?:\(\s*)?${US_DOCKET_PREFIX_SOURCE}`,
  "giu",
);

const COMPACT_DOCKET =
  /^\p{Nd}+(?:[\p{Pd}/:][\p{L}\p{Nd}]+)+(?:\([^()\s]+\))*$/u;
const ISO_DATE = String.raw`\p{Nd}{4}-\p{Nd}{2}-\p{Nd}{2}`;
const DATE_TOKEN = new RegExp(`^${ISO_DATE}$`, "u");
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`;
const DAY = String.raw`\p{Nd}{1,2}`;
const YEAR = String.raw`\p{Nd}{4}`;
const YEAR_JOIN = String.raw`(?:\s*,\s*|\s+)`;
const TRAILING_DOCKET_REMARK = new RegExp(
  String.raw`[;,]\s*(?:(?<term>(?:${MONTH}\s+)?term${YEAR_JOIN}${YEAR})|(?<date>${ISO_DATE}|(?:filed\s+)?(?:${MONTH}\s+${DAY}${YEAR_JOIN}${YEAR}|${DAY}\s+${MONTH}\s+${YEAR})))$`,
  "iu",
);

const DOCKET_DESIGNATION = String.raw`(?:summary|conference|non[- ]argument|oral argument|argument|regular|special|expedited)\s+calendar`;
const TRAILING_DOCKET_DESIGNATION = new RegExp(
  String.raw`(?:[;,]\s*|(?<=\s))(?:(?<plain>${DOCKET_DESIGNATION})\.?|\(\s*(?<parenthetical>${DOCKET_DESIGNATION})\s*\)\.?)$`,
  "iu",
);

type Span = { start: number; end: number };

const PARENTHETICAL_QUALIFIER = /\([^()]*\)/gu;
const PARENTHETICAL_DOCKET_GROUP = new RegExp(
  String.raw`^\(\s*${US_DOCKET_PREFIX_SOURCE}`,
  "iu",
);

/** The spans of `value` within `range` between separators, empty ones dropped. */
const separatedSpans = (
  value: string,
  range: Span,
  level: "semicolon" | "item",
): Span[] => {
  const spans: Span[] = [];
  let start = range.start;
  const text = value.slice(range.start, range.end);
  const qualifiers = [...text.matchAll(PARENTHETICAL_QUALIFIER)]
    .filter((match) => !PARENTHETICAL_DOCKET_GROUP.test(match[0]))
    .map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
    }));
  let qualifierIndex = 0;
  const pattern = level === "semicolon" ? SEMICOLON_SEPARATOR : ITEM_SEPARATOR;
  for (const match of text.matchAll(pattern)) {
    let qualifier = qualifiers.at(qualifierIndex);
    while (qualifier !== undefined && qualifier.end <= match.index) {
      qualifierIndex += 1;
      qualifier = qualifiers.at(qualifierIndex);
    }
    if (qualifier !== undefined && qualifier.start < match.index) {
      continue;
    }
    const separator = match[0];
    const index = range.start + match.index;
    GROUPING_COMMA.lastIndex = index;
    if (
      separator === "," &&
      (GROUPING_COMMA.test(value) || RANGE_START.test(value.slice(index + 1)))
    ) {
      continue;
    }
    if (value.slice(start, index).trim() !== "") {
      spans.push({ start, end: index });
    }
    start = index + separator.length;
  }
  if (value.slice(start, range.end).trim() !== "") {
    spans.push({ start, end: range.end });
  }
  return spans;
};

/**
 * The items of `value` within `range` at `separator`: a fragment without a
 * digit is a label and joins the next fragment, and a trailing one joins the
 * previous.
 */
const listItems = (
  value: string,
  range: Span,
  level: "semicolon" | "item",
): Span[] => {
  const items: Span[] = [];
  let labelStart: number | undefined;
  let labelEnd = range.start;
  for (const span of separatedSpans(value, range, level)) {
    const fragment = value.slice(span.start, span.end);
    if (!DIGIT.test(fragment)) {
      const previous = items.at(-1);
      if (
        level === "item" &&
        previous &&
        isMiscellaneousDocketLabel(fragment)
      ) {
        previous.end = span.end;
        continue;
      }
      labelStart ??= span.start;
      labelEnd = span.end;
      continue;
    }
    items.push({ start: labelStart ?? span.start, end: span.end });
    labelStart = undefined;
  }
  const last = items.at(-1);
  if (labelStart !== undefined) {
    if (last === undefined) {
      items.push({ start: labelStart, end: labelEnd });
    } else {
      last.end = labelEnd;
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
      !RANGE_END.test(item.slice(0, at)) &&
      DIGIT.test(token)
    ) {
      starts.push(at);
    }
  }
  return starts.map((start, index) =>
    item.slice(start, starts[index + 1] ?? item.length).trim(),
  );
};

/** A new label or two adjacent docket-shaped tokens delimit successive numbers. */
const splitAtDocketBoundaries = (item: string): string[] => {
  const starts = new Set([0]);
  for (const { index } of item.matchAll(INLINE_DOCKET_LABEL)) {
    const before = item.slice(0, index);
    if (DIGIT.test(before) && !RANGE_END.test(before)) {
      starts.add(index);
    }
  }
  let previousWasDocket = false;
  for (const { 0: token, index } of item.matchAll(/\S+/gu)) {
    const isDocket = COMPACT_DOCKET.test(token) && !DATE_TOKEN.test(token);
    if (previousWasDocket && isDocket) {
      starts.add(index);
    }
    previousWasDocket = isDocket;
  }
  const orderedStarts = [...starts].toSorted((left, right) => left - right);
  return orderedStarts.map((start, index) =>
    item.slice(start, orderedStarts[index + 1] ?? item.length).trim(),
  );
};

const COMPLETE_SLASH_DOCKET =
  /^(?<series>\p{L}{0,3}\p{Nd}{2,4})\p{Pd}\p{Nd}+$/u;

const slashDockets = (item: string): string[] => {
  const slashAt = item.indexOf("/");
  if (slashAt === -1) {
    return [item];
  }
  const left = item.slice(0, slashAt).trimEnd();
  const right = item.slice(slashAt + 1).trimStart();
  const leftNumber = readPrintedDocket(left).number;
  const leftSeries = COMPLETE_SLASH_DOCKET.exec(leftNumber)?.groups?.["series"];
  const rightNumber = readPrintedDocket(right).number;
  const rightSeries =
    COMPLETE_SLASH_DOCKET.exec(rightNumber)?.groups?.["series"];
  const shape = (series: string) =>
    series.replace(/\p{Nd}/gu, "0").replace(/\p{L}/gu, "L");
  return leftSeries !== undefined &&
    rightSeries !== undefined &&
    shape(leftSeries) === shape(rightSeries)
    ? [left, right]
    : [item];
};

export type DocketListItem = ReturnType<typeof readPrintedDocket>;

export type DocketRemark = {
  type: "term" | "date" | "designation";
  value: string;
};

/**
 * Read a printed docket list in source order. Grouping commas stay within a
 * number, and range connectors stay within their written range. Semicolons,
 * list commas, and list connectors separate numbers. Repeated labels and
 * adjacent docket-shaped tokens also supply a boundary. A term or date
 * suffix is kept separately from identifiers.
 */
export const readCaseNumberList = (
  value: string,
): {
  items: DocketListItem[];
  remarks: DocketRemark[];
} => {
  let docket = value.replaceAll(/&amp;/giu, "&").trim();
  const remarks: DocketRemark[] = [];
  for (;;) {
    const designation = TRAILING_DOCKET_DESIGNATION.exec(docket);
    const designationText =
      designation?.groups?.["plain"] ?? designation?.groups?.["parenthetical"];
    if (designation !== null && designationText !== undefined) {
      remarks.push({ type: "designation", value: designationText });
      docket = docket.slice(0, designation.index).trimEnd();
      continue;
    }
    const match = TRAILING_DOCKET_REMARK.exec(docket);
    if (match === null) {
      break;
    }
    const term = match.groups?.["term"];
    const date = match.groups?.["date"];
    if (term !== undefined) {
      remarks.push({ type: "term", value: term });
    } else if (date !== undefined) {
      remarks.push({ type: "date", value: date });
    } else {
      break;
    }
    docket = docket.slice(0, match.index).trimEnd();
  }
  const whole = { start: 0, end: docket.length };
  return {
    items: listItems(docket, whole, "semicolon").flatMap((group) =>
      listItems(docket, group, "item").flatMap(({ start, end }) =>
        splitAtDocketBoundaries(docket.slice(start, end).trim())
          .flatMap(splitAtRepeatedLabel)
          .flatMap(slashDockets)
          .map(readPrintedDocket),
      ),
    ),
    remarks: remarks.toReversed(),
  };
};

export const docketIdentifierSpellings = ({
  items,
}: ReturnType<typeof readCaseNumberList>) =>
  items.flatMap(({ original, endpointNumbers }) => [
    original,
    ...(endpointNumbers ?? []),
  ]);

/** Same keys for publisher strings and docket lookups, without reconstructing labels. */
export const normalizeUsDocketKeys = (
  value: string,
  scope: "list" | "reference" = "list",
): string[] => {
  const { items } = readCaseNumberList(value);
  return [
    ...new Set(
      (scope === "reference" ? items.slice(0, 1) : items)
        .flatMap(({ key, endpointNumbers }) => [
          key,
          ...(endpointNumbers?.map(
            (endpoint) => readPrintedDocket(endpoint).key,
          ) ?? []),
        ])
        .filter((key) => key.length > 0),
    ),
  ];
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
