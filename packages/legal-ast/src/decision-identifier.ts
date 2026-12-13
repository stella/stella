// parser-output-unchanged: the publisher record type is new; no existing adapter emits it and the other types keep their values.
// parser-output-unchanged: [case-law-citations] only the publisher record type is exempt from self-citation; no existing decision carries it.
// parser-output-unchanged: [case-law-reviews] review extraction reads no publisher record reference.
// parser-output-unchanged: moving the existing docket-list parser leaves these identifier schemas and normalizers unchanged.
// parser-output-unchanged: a reference number may be a primary reference only where an adapter emits one as its primary (pl-uokik, bumped); other adapters' primaries and identifiers are unchanged.
// parser-output-unchanged: [case-law-reviews] adds a printed primary reference type and a POL decision number test; reviews read only CZE dockets.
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
// parser-output-unchanged: the authority reference number type adds a union member; parsers that never emit it produce identical output.
import { panic } from "better-result";
import * as v from "valibot";

import { normalizeUnicode } from "@stll/text-normalize";

import { stripDangerousChars } from "./text-sanitize.js";

/**
 * `AUTHORITY_DECISION_NUMBER` is an authority's file number: it names a
 * proceeding, and every document of that proceeding shares it.
 * `AUTHORITY_REFERENCE_NUMBER` is the number an authority gives one document
 * it issues (the Czech "číslo jednací"), printed on that document alone.
 */
export const DECISION_IDENTIFIER_TYPES = {
  AUTHORITY_DECISION_NUMBER: "authority-decision-number",
  AUTHORITY_REFERENCE_NUMBER: "authority-reference-number",
  CASE_NUMBER: "case-number",
  COMMISSION_CASE_NUMBER: "commission-case-number",
  ECLI: "ecli",
  NEUTRAL_CITATION: "neutral-citation",
  REPORTER_CITATION: "reporter-citation",
  SOURCE_RECORD: "source-record",
} as const;

export type DecisionIdentifierType =
  (typeof DECISION_IDENTIFIER_TYPES)[keyof typeof DECISION_IDENTIFIER_TYPES];

/**
 * The kinds of reference a decision's primary one can be. An ECLI is never
 * the primary: decisions carry it in a field of its own. An authority that
 * numbers its decisions and gives them no file number of their own is
 * primarily known by the decision's reference number.
 */
export const DECISION_PRIMARY_REFERENCE_TYPES = [
  DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
  DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION,
  DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
  DECISION_IDENTIFIER_TYPES.SOURCE_RECORD,
] as const;

export type DecisionPrimaryReferenceType =
  (typeof DECISION_PRIMARY_REFERENCE_TYPES)[number];

/**
 * Whether a decision prints this primary reference on its own number line: a
 * docket, or the reference number an authority prints on its decision. A
 * reporter or neutral citation is given to the decision from outside it.
 */
export const isPrintedPrimaryReference = (
  type: DecisionPrimaryReferenceType,
): boolean =>
  type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER ||
  type === DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER;

/**
 * The kinds of identifier that number one issued document, never a case or
 * a file: whoever holds one is that document, whatever its date. A citation
 * by one of these names its document even when the document is dated after
 * the citing text, as a legal-force stamp added later names the appeal
 * decision. Case and file numbers are shared by every decision of the file
 * and never belong here.
 */
export const DECISION_DOCUMENT_NUMBER_TYPES = [
  DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
] as const satisfies readonly DecisionIdentifierType[];

export type DecisionDocumentNumberType =
  (typeof DECISION_DOCUMENT_NUMBER_TYPES)[number];

export const isDecisionDocumentNumberType = (
  type: DecisionIdentifierType,
): type is DecisionDocumentNumberType =>
  DECISION_DOCUMENT_NUMBER_TYPES.some((documentType) => documentType === type);

/** Publisher record addresses locate a document but never cite a ruling. */
export const isCitableDecisionIdentifier = (type: string) =>
  type !== DECISION_IDENTIFIER_TYPES.SOURCE_RECORD;

const COURTLISTENER_CLUSTER_PREFIX = "CourtListener #";
export const courtListenerClusterReference = (clusterId: string) =>
  `${COURTLISTENER_CLUSTER_PREFIX}${clusterId}`;

export type AuthorityDecisionNumberIdentifier = {
  type: typeof DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER;
  value: string;
};

export type AuthorityReferenceNumberIdentifier = {
  type: typeof DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER;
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
  | { type: typeof DECISION_IDENTIFIER_TYPES.SOURCE_RECORD; value: string }
  | AuthorityDecisionNumberIdentifier
  | AuthorityReferenceNumberIdentifier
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
  [DECISION_IDENTIFIER_TYPES.SOURCE_RECORD]:
    decisionIdentifierOmissionCountSchema,
  [DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER]:
    decisionIdentifierOmissionCountSchema,
  [DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER]:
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
  [DECISION_IDENTIFIER_TYPES.SOURCE_RECORD]: 4,
  [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION]: 0,
  [DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION]: 0,
  [DECISION_IDENTIFIER_TYPES.ECLI]: 1,
  [DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER]: 2,
  [DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER]: 2,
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
    .sort(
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
      type: v.literal(DECISION_IDENTIFIER_TYPES.SOURCE_RECORD),
      value: v.pipe(
        identifierValueSchema,
        v.regex(
          new RegExp(`^${COURTLISTENER_CLUSTER_PREFIX}[1-9][0-9]*$`, "u"),
        ),
      ),
    }),
    v.strictObject({
      type: v.literal(DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER),
      value: identifierValueSchema,
    }),
    v.strictObject({
      type: v.literal(DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER),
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

// parser-output-unchanged: the write's identifier check moves here as it was; it accepts and refuses the same values.
// parser-output-unchanged: [case-law-citations] citation extraction calls neither new function.
// parser-output-unchanged: [case-law-reviews] review extraction calls neither new function.
/**
 * The identifier as the store keeps it (dangerous characters removed,
 * trimmed), or undefined when that spelling is no identifier the store can
 * keep. The plain-text boundary and the write both read this one check.
 */
export const persistedDecisionIdentifier = (
  identifier: DecisionIdentifier,
): DecisionIdentifier | undefined => {
  const persisted = {
    type: identifier.type,
    value: stripDangerousChars(identifier.value).trim(),
  };
  return isDecisionIdentifier(persisted) ? persisted : undefined;
};

/**
 * Whether a spelling holds anything a lookup could match, beyond spaces and
 * punctuation: a value that held only markup holds nothing once it is read.
 */
export const hasDecisionIdentifierContent = (value: string): boolean =>
  normalizeStructuredCitation(value).length > 0;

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
    | AuthorityDecisionNumberIdentifier
    | AuthorityReferenceNumberIdentifier
    | CaseNumberIdentifier
  >,
): string => {
  switch (identifier.type) {
    case DECISION_IDENTIFIER_TYPES.SOURCE_RECORD:
      return identifier.value;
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
