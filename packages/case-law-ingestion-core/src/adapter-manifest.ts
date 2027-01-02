// parser-output-unchanged: Declaring adapters without a stored-raw reader gates runner loading only; parsed decisions are unchanged.
// parser-output-unchanged: [case-law-citations] Declaring adapters without a stored-raw reader gates runner loading only; citation extraction is unchanged.
// parser-output-unchanged: The publisher census alone reads the distinction between listing documents with and without detail reads.
// parser-output-unchanged: [case-law-citations] Declaring the SAOS detail read leaves citation inputs unchanged.
// parser-output-unchanged: the court index sources are new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: [case-law-citations] The court index sources add no citation patterns; existing keys keep theirs.
// parser-output-unchanged: [case-law-citations] Italian source registration adds no citation patterns or changes to existing court and docket keys.
// parser-output-unchanged: [case-law-citations] RIS archive dates and census checks affect listing traversal only. Citation extraction uses the same decision text and identifiers.
// parser-output-unchanged: archive bounds and census exceptions determine which rows are listed, not how their contents are read.
// parser-output-unchanged: [case-law-citations] Only the new Spanish source reads the BOE manifest.
// parser-output-unchanged: Only the new Spanish source reads the BOE manifest.
// parser-output-unchanged: Italian archive registration leaves existing sources and their publisher policies unchanged.
// parser-output-unchanged: Each source declares its language identity; parsed output is unchanged.
// parser-output-unchanged: Source row controls gate when a cycle may run; parsed output is unchanged.
// parser-output-unchanged: the cz-ns-sbirka adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the br-tjdft adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the TST adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: Completeness observations replace manifest gap declarations; parsed output is unchanged.
// parser-output-unchanged: the ÚOHS adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: Known-gap declarations serve coverage reads only; manifest parser policies and parsed decision output are unchanged.
// parser-output-unchanged: known gaps now come from the coverage slice ledger; removing the static declarations changes coverage reads only.
// parser-output-unchanged: The HUDOC manifest and COE grammar disposition leave all existing source manifests unchanged.
// parser-output-unchanged: the common courts' thesis placeholders are read only by the pl-courts and pl-ncourt text fields, whose versions are bumped; other adapters read their own patterns.
// parser-output-unchanged: each source's reference number scope is read by the citation resolver only; parsed decision output is unchanged.
// parser-output-unchanged: Italian publisherTotal policy disables count-endpoint polling only; parsed decision output is unchanged.
// parser-output-unchanged: [case-law-citations] Italian publisherTotal policy disables count-endpoint polling only; citation extraction is unchanged.
import { panic } from "better-result";

import {
  type CaseLawJurisdiction,
  isCaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import {
  DECISION_DOCKET_GRAMMAR_UNAVAILABLE,
  DECISION_DOCKET_GRAMMARS,
  type DecisionDocketGrammar,
} from "@stll/api-contract/decision-docket-grammar";
import { ownEntry } from "@stll/api-contract/own-key";
import type { DocumentStage } from "@stll/legal-atlas/document-fetch-diagnostics";
import { DAY_IN_MS } from "@stll/time";

import {
  CZ_ECLI_COURTS,
  ECHR_ECLI_COURTS,
  ES_ECLI_COURTS,
  EU_ECLI_COURTS,
  IT_ECLI_COURTS,
  SK_ECLI_COURTS,
} from "./ecli-court-codes";
import {
  ADAPTER_KEYS,
  type AdapterKey,
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
} from "./ingestion-constants";
import type { SourceTotalBasis, SourceTotalCount } from "./ingestion-types";

type SourcePlaceholderPattern = {
  readonly type: "exact";
  readonly text: string;
};

type ArchiveDateDiscrepancy = {
  readonly type: "publisher-date-after-closure";
  readonly sourceDocumentId: string;
  readonly publisherDate: string;
  readonly reason: string;
};

const risArchiveWithTailCensus = (
  date: string,
  checkedOn: `${number}-${number}-${number}`,
  discrepancies: readonly ArchiveDateDiscrepancy[],
) =>
  ({
    type: "inclusive",
    date,
    census: { type: "scan-terminal-month-and-later", checkedOn, discrepancies },
  }) as const;

// at-uvs.research.md, 2026-12-19: the descending listing and 2014 census
// both place the final ordinary decision on 1 August, after closure.
const UVS_ARCHIVE_END = risArchiveWithTailCensus("2014-08-31", "2026-12-19", [
  {
    type: "publisher-date-after-closure",
    sourceDocumentId: "JUT_VO_20010425_03202_00_00",
    publisherDate: "3001-04-25",
    reason:
      "The publisher dates this decision after the archive closed. No corrected decision date is established.",
  },
]);

type DateRangeEnd =
  | ReturnType<typeof risArchiveWithTailCensus>
  | { readonly type: "open" }
  | { readonly type: "inclusive"; readonly date: string };

type AdapterDateRange =
  | {
      readonly type: "decision-date";
      readonly fromInclusive: string;
      readonly through: DateRangeEnd;
    }
  | {
      readonly type: "publication-date";
      readonly fromInclusive: string;
      readonly through: DateRangeEnd;
    };

/**
 * Whether the publisher can still add to what this adapter reads.
 *
 * `live` follows a publisher that keeps publishing, so how recently it was
 * checked says how current the corpus is. `snapshot` reads one fixed release
 * dated `snapshotDate`: nothing newer can arrive however often it runs, so
 * its currency is that date and never the last run.
 */
export type AdapterEdition =
  | { readonly type: "live" }
  | { readonly type: "snapshot"; readonly snapshotDate: string };

const LIVE_EDITION = { type: "live" } as const satisfies AdapterEdition;

// parser-output-unchanged: schedules and publisher-total declarations say how a source is run and counted; parsed output is unchanged.
/**
 * How the adapter's cycles are started.
 *
 * `standing` runs on the ingestion loop's own schedule: it records a cycle
 * event every day, so a source with none while the rest run is not being run.
 * `on-request` runs only when an operator starts a cycle: no event is expected
 * between requests, so its health is read from what those cycles recorded and
 * never from their absence.
 */
/**
 * How recently both counts, ours and the publisher's, must have been taken
 * for a completeness to be stated from them. Past this the ratio is still
 * shown, with the date of the older count: an old count is a fact worth
 * stating, not a number to present as today's. Our count is refreshed inside
 * every ingestion cycle and the publisher's by the total poll, whose ask
 * bound is derived from this one.
 */
export const COVERAGE_COUNT_FRESH_WITHIN_MS = 3 * DAY_IN_MS;

export const ADAPTER_SCHEDULE = {
  STANDING: "standing",
  ON_REQUEST: "on-request",
} as const;

export type AdapterSchedule =
  (typeof ADAPTER_SCHEDULE)[keyof typeof ADAPTER_SCHEDULE];

/**
 * What the publisher's total counts, set beside the rows this adapter stores.
 *
 * `stored-row` when one counted item is one stored row; `other` names what
 * the publisher counts instead, so a ratio of the two is shown but never
 * stated as complete.
 */
export type PublisherTotalUnit =
  | { readonly type: "stored-row" }
  | { readonly type: "other"; readonly counts: string };

/**
 * How a publisher states the number we read:
 * - `stated-total`: the publisher states how many items it holds;
 * - `search-results`: the hit count of a search or listing query, which a
 *   query window may cap;
 * - `derived`: our arithmetic over several numbers the publisher states.
 */
export type PublisherTotalStatement =
  | { readonly type: "stated-total" }
  | { readonly type: "search-results" }
  | { readonly type: "derived"; readonly arithmetic: "sum" | "difference" };

/**
 * Where an adapter's total comes from, declared beside the adapter so every
 * new source states it: a count the publisher states (and how it states
 * it), the length of the source's own listing, or no count at all. The total
 * poll refuses a count whose basis is not the declared one.
 */
export type PublisherTotalDeclaration =
  | { readonly type: "none" }
  | {
      readonly type: "count";
      readonly basis: Extract<SourceTotalBasis, "own-listing">;
      readonly unit: PublisherTotalUnit;
    }
  | {
      readonly type: "count";
      readonly basis: Extract<SourceTotalBasis, "publisher-stated">;
      readonly statement: PublisherTotalStatement;
      readonly unit: PublisherTotalUnit;
    };

const STORED_ROW = { type: "stored-row" } as const satisfies PublisherTotalUnit;
/** The publisher states its holding. */
const STATED_TOTAL_ROWS = {
  type: "count",
  basis: "publisher-stated",
  statement: { type: "stated-total" },
  unit: STORED_ROW,
} as const satisfies PublisherTotalDeclaration;
/** The hit count of a search or listing query the publisher answers. */
const SEARCH_RESULT_ROWS = {
  type: "count",
  basis: "publisher-stated",
  statement: { type: "search-results" },
  unit: STORED_ROW,
} as const satisfies PublisherTotalDeclaration;
/** Our sum of several counts the publisher states. */
const DERIVED_SUM_ROWS = {
  type: "count",
  basis: "publisher-stated",
  statement: { type: "derived", arithmetic: "sum" },
  unit: STORED_ROW,
} as const satisfies PublisherTotalDeclaration;
/** Our difference of counts the publisher states. */
const DERIVED_DIFFERENCE_ROWS = {
  type: "count",
  basis: "publisher-stated",
  statement: { type: "derived", arithmetic: "difference" },
  unit: STORED_ROW,
} as const satisfies PublisherTotalDeclaration;
const OWN_LISTING_ROWS = {
  type: "count",
  basis: "own-listing",
  unit: STORED_ROW,
} as const satisfies PublisherTotalDeclaration;
const NO_PUBLISHER_TOTAL = {
  type: "none",
} as const satisfies PublisherTotalDeclaration;

type AdapterJurisdictionDeclaration = {
  readonly [TJurisdiction in CaseLawJurisdiction]: {
    readonly country: TJurisdiction;
    readonly identifierGrammar: TJurisdiction extends keyof typeof DECISION_DOCKET_GRAMMAR_UNAVAILABLE
      ? null
      : Extract<
          DecisionDocketGrammar,
          { readonly jurisdiction: TJurisdiction }
        >;
  };
}[CaseLawJurisdiction];

/**
 * Whether the ECLI a source states names one decision within that source.
 *
 * A source's record id is not the decision's identity: a publisher can
 * reissue a decision's document under a new id and withdraw the old one.
 * Where the stated ECLI names exactly one decision, the pipeline recognises
 * the stored row under the old id by that ECLI and re-keys it. Where it does
 * not (no ECLI, an ECLI the adapter derives itself, or one shared by several
 * documents the source stores apart), an unknown id is a new decision.
 */
export const STATED_ECLI_IDENTITY = {
  DECISION: "decision",
  NONE: "none",
} as const;

export type StatedEcliIdentity =
  (typeof STATED_ECLI_IDENTITY)[keyof typeof STATED_ECLI_IDENTITY];

/**
 * What makes two of a source's rows language versions of one decision.
 *
 * `ecli-or-docket` groups by the ECLI, or else by the source's docket: the
 * same judgment published in two languages shares both. That fails where
 * the primary reference is not a docket, may change, or names more than one
 * decision: a decision first listed under its docket and later under its
 * reporter citation would move group, and decisions sharing a reference
 * (every decision of one proceeding's file number) would merge. There the
 * publisher's own document identity is the group (`source-document`), and
 * the source's rows must carry one. Where the source states a work's ECLI
 * but leaves it blank for some items, each unidentified item stays in its
 * own group (`ecli-or-source-document`).
 */
export const DECISION_LANGUAGE_IDENTITY = {
  ECLI_OR_DOCKET: "ecli-or-docket",
  ECLI_OR_SOURCE_DOCUMENT: "ecli-or-source-document",
  SOURCE_DOCUMENT: "source-document",
} as const;

export type DecisionLanguageIdentity =
  (typeof DECISION_LANGUAGE_IDENTITY)[keyof typeof DECISION_LANGUAGE_IDENTITY];

/**
 * How far a reference number this source stores (`authority-reference-number`)
 * names one document.
 *
 * - `across-kinds`: the issuer numbers every document it issues in one
 *   register, so the whole number names one document whatever its kind. Only
 *   such a number may name a decision dated after the text citing it.
 * - `within-kind`: the issuer numbers each kind of document (decisions,
 *   orders) in its own series of the same shape, so a number names one
 *   document only together with its kind.
 * - `none`: the source stores no reference numbers.
 *
 * Required and never defaulted: a source that has not said is not one whose
 * numbers may outrun the time rule.
 */
export const REFERENCE_NUMBER_SCOPE = {
  ACROSS_KINDS: "across-kinds",
  WITHIN_KIND: "within-kind",
  NONE: "none",
} as const;

export type ReferenceNumberScope =
  (typeof REFERENCE_NUMBER_SCOPE)[keyof typeof REFERENCE_NUMBER_SCOPE];

/**
 * Closed shrinking set of registered adapters that still omit `reparseStoredRaw`.
 * A new adapter may never join this list; entries are only deleted once their
 * stored-raw reader lands.
 */
export const ADAPTERS_WITHOUT_STORED_RAW_READER = [
  ADAPTER_KEYS.AT_FINDOK,
] as const satisfies readonly AdapterKey[];

export type AdapterWithoutStoredRawReader =
  (typeof ADAPTERS_WITHOUT_STORED_RAW_READER)[number];

type AdapterManifest<TKey extends string> = {
  readonly key: TKey;
  /** Automatic runner scheduling requires explicit deployment activation. */
  readonly runnerActivation?: "opt-in";
  /** Shrinking opt-out for sources without `reparseStoredRaw`; refused by the loader. */
  readonly storedRawReader?: TKey extends AdapterWithoutStoredRawReader
    ? "absent"
    : never;
  readonly documentStage: DocumentStage;
  /** The listing supplies the document. An optional detail read can refine it. */
  readonly documentSource?: "listing" | "listing-with-detail";
  /** The feed's English label, for operators and logs. */
  readonly name: string;
  /**
   * The publisher as it names itself, in its own language: what a public
   * page prints. A court's name is not translated for the reader any more
   * than a party's is, and an English rendering of "Nejvyšší správní soud"
   * is not a name anyone can look up.
   */
  readonly publisher: string;
  /**
   * Where the publisher offers this corpus to the public, for the attribution
   * line every rendered decision ends with.
   *
   * Required, and stated here rather than on the source row, because some
   * courts make the attribution a condition of reuse: a source that never
   * said where its data is freely available cannot be attributed at all. The
   * total map is what turns onboarding a source without one into a compile
   * error instead of a blank line under someone's decision.
   *
   * The publisher's own landing page for the corpus, not a decision's
   * permalink: a decision carrying its own source page is attributed to that
   * page, and this answers for the rows that do not.
   *
   * Retiring an adapter means deleting its ingestion code and keeping its
   * manifest entry. `case_law_sources` rows outlive the adapter that wrote
   * them, so an entry dropped from this map un-attributes every decision
   * ingested under that key. Keeping the entry is what lets attribution stay
   * a single lookup against one total map instead of a second map of
   * historical keys.
   */
  readonly publicHomeUrl: string;
  readonly ecliCourtCodes: Readonly<Record<string, string>>;
  /** See {@link STATED_ECLI_IDENTITY}. */
  readonly statedEcliIdentity: StatedEcliIdentity;
  /**
   * Required, so a new adapter states what makes two of its rows language
   * versions of one decision. See {@link DECISION_LANGUAGE_IDENTITY}.
   */
  readonly languageIdentity: DecisionLanguageIdentity;
  /** See {@link REFERENCE_NUMBER_SCOPE}. */
  readonly referenceNumberScope: ReferenceNumberScope;
  readonly placeholderPatterns: readonly SourcePlaceholderPattern[];
  readonly dateRange: AdapterDateRange;
  /** Required, so a new adapter states whether its publisher can still add. */
  readonly edition: AdapterEdition;
  /** Ingestion cycles have their own schedule, independent of maintenance. */
  readonly schedule: AdapterSchedule;
  /** Active adapters participate in both daemon sweeps unless declared otherwise. */
  readonly maintenanceSchedule?: {
    readonly reconciliation: AdapterSchedule;
    readonly publisherTotals: AdapterSchedule;
  };
  /** Required, so a new adapter states what its total counts. */
  readonly publisherTotal: PublisherTotalDeclaration;
  /**
   * What a source row of this adapter must state before any cycle reads the
   * publisher or writes a row. Absent: no requirement beyond the row itself.
   */
  readonly sourceControls?: AdapterSourceControls;
} & AdapterJurisdictionDeclaration;

/**
 * Preconditions an adapter puts on its source row and on the runner.
 *
 * - `redistribution: "withheld"`: the row's descriptor must forbid
 *   redistribution, so nothing the source writes reaches a public surface or
 *   the search projection. A row with no descriptor counts as
 *   redistributable and does not qualify.
 * - `removalReconciliation: "enabled"`: the row's config must enable the
 *   publisher removal sweep, so what the publisher withdraws is withdrawn
 *   here too.
 * - `proceedingFence: "required"`: the adapter withholds the pages of
 *   proceedings its publisher struck off, which only works when the runner
 *   hands it the proceeding check of its lease.
 */
type AdapterSourceControls = {
  readonly redistribution: "withheld";
  readonly removalReconciliation: "enabled";
  readonly proceedingFence: "required";
};

type AdapterManifestMap = {
  readonly [TKey in AdapterKey]: AdapterManifest<TKey>;
};

const NO_DECLARED_ECLI_COURT_CODES = {} as const;
const NO_PLACEHOLDER_PATTERNS = [] as const;
/**
 * What a common court's record prints in its thesis field when the judgment
 * has no thesis: "nietezowane" (not given a thesis) or "brak" (none).
 */
const PL_COMMON_COURT_THESIS_PLACEHOLDERS = [
  { type: "exact", text: "nietezowane" },
  { type: "exact", text: "brak" },
] as const;
const OPEN_RANGE = { type: "open" } as const;
const ADAPTER_JURISDICTIONS = {
  ITA: {
    country: "ITA",
    identifierGrammar: DECISION_DOCKET_GRAMMAR_UNAVAILABLE.ITA,
  },
  AUT: {
    country: "AUT",
    identifierGrammar: DECISION_DOCKET_GRAMMARS.AUT,
  },
  BRA: {
    country: "BRA",
    identifierGrammar: DECISION_DOCKET_GRAMMARS.BRA,
  },
  ESP: {
    country: "ESP",
    identifierGrammar: DECISION_DOCKET_GRAMMAR_UNAVAILABLE.ESP,
  },
  COE: {
    country: "COE",
    identifierGrammar: DECISION_DOCKET_GRAMMAR_UNAVAILABLE.COE,
  },
  CZE: {
    country: "CZE",
    identifierGrammar: DECISION_DOCKET_GRAMMARS.CZE,
  },
  EU: {
    country: "EU",
    identifierGrammar: DECISION_DOCKET_GRAMMARS.EU,
  },
  GBR: {
    country: "GBR",
    identifierGrammar: DECISION_DOCKET_GRAMMARS.GBR,
  },
  HUN: {
    country: "HUN",
    identifierGrammar: DECISION_DOCKET_GRAMMARS.HUN,
  },
  POL: {
    country: "POL",
    identifierGrammar: DECISION_DOCKET_GRAMMARS.POL,
  },
  SVK: {
    country: "SVK",
    identifierGrammar: DECISION_DOCKET_GRAMMARS.SVK,
  },
  USA: {
    country: "USA",
    identifierGrammar: DECISION_DOCKET_GRAMMARS.USA,
  },
} as const satisfies {
  readonly [TJurisdiction in CaseLawJurisdiction]: Extract<
    AdapterJurisdictionDeclaration,
    { readonly country: TJurisdiction }
  >;
};

export const decisionDocketGrammarForCountry = (
  country: string,
): DecisionDocketGrammar | null => {
  const normalized = country.toUpperCase();
  if (!isCaseLawJurisdiction(normalized)) {
    return null;
  }
  return ADAPTER_JURISDICTIONS[normalized].identifierGrammar;
};

export const ADAPTER_MANIFESTS = {
  [ADAPTER_KEYS.CZ_REGIONAL]: {
    key: ADAPTER_KEYS.CZ_REGIONAL,
    documentStage: "inline",
    name: "Czech Regional Courts",
    publisher: "Okresní, krajské a vrchní soudy",
    publicHomeUrl: "https://rozhodnuti.justice.cz",
    ...ADAPTER_JURISDICTIONS.CZE,
    ecliCourtCodes: CZ_ECLI_COURTS,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: {
      type: "count",
      basis: "publisher-stated",
      statement: { type: "derived", arithmetic: "sum" },
      unit: {
        type: "other",
        counts:
          "every item in the open-data feed, including the ministry's own administrative items, which are not stored",
      },
    },
    dateRange: {
      type: "publication-date",
      fromInclusive: "2020-10-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.CZ_NS]: {
    key: ADAPTER_KEYS.CZ_NS,
    documentStage: "inline",
    name: "Czech Supreme Court",
    publisher: "Nejvyšší soud",
    publicHomeUrl: "https://rozhodnuti.nsoud.cz",
    ...ADAPTER_JURISDICTIONS.CZE,
    ecliCourtCodes: CZ_ECLI_COURTS,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: STATED_TOTAL_ROWS,
    dateRange: {
      type: "publication-date",
      fromInclusive: "2010-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.CZ_NSS]: {
    key: ADAPTER_KEYS.CZ_NSS,
    documentStage: "inline",
    name: "Czech Supreme Administrative Court",
    publisher: "Nejvyšší správní soud",
    publicHomeUrl: "https://vyhledavac.nssoud.cz",
    ...ADAPTER_JURISDICTIONS.CZE,
    ecliCourtCodes: CZ_ECLI_COURTS,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: [
      { type: "exact", text: "-" },
      { type: "exact", text: "–" },
      { type: "exact", text: "—" },
      { type: "exact", text: "−" },
    ],
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "2003-02-04",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.CZ_US]: {
    key: ADAPTER_KEYS.CZ_US,
    documentStage: "inline",
    name: "Czech Constitutional Court",
    publisher: "Ústavní soud",
    publicHomeUrl: "https://nalus.usoud.cz",
    ...ADAPTER_JURISDICTIONS.CZE,
    ecliCourtCodes: CZ_ECLI_COURTS,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: [
      { type: "exact", text: "Abstrakt není k dispozici." },
      { type: "exact", text: "Právní věta není k dispozici." },
    ],
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1993-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.SK_COURTS]: {
    key: ADAPTER_KEYS.SK_COURTS,
    documentStage: "deferred",
    name: "Slovak Courts",
    publisher: "Súdy Slovenskej republiky",
    publicHomeUrl: "https://obcan.justice.sk",
    ...ADAPTER_JURISDICTIONS.SVK,
    ecliCourtCodes: SK_ECLI_COURTS,
    // The portal can reissue a decision under a new document id and
    // withdraw the old one; the ECLI it states stays with the decision.
    statedEcliIdentity: STATED_ECLI_IDENTITY.DECISION,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1965-07-11",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.SK_US]: {
    key: ADAPTER_KEYS.SK_US,
    documentStage: "inline",
    name: "Slovak Constitutional Court",
    publisher: "Ústavný súd Slovenskej republiky",
    publicHomeUrl: "https://www.ustavnysud.sk",
    ...ADAPTER_JURISDICTIONS.SVK,
    ecliCourtCodes: SK_ECLI_COURTS,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1993-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.PL_COURTS]: {
    key: ADAPTER_KEYS.PL_COURTS,
    documentSource: "listing-with-detail",
    documentStage: "inline",
    name: "Polish Courts (SAOS)",
    publisher: "Sądy powszechne (SAOS)",
    publicHomeUrl: "https://www.saos.org.pl",
    ...ADAPTER_JURISDICTIONS.POL,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    // SAOS copies the courts' thesis into its summary, markers and all.
    placeholderPatterns: PL_COMMON_COURT_THESIS_PLACEHOLDERS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1986-05-28",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.PL_SN]: {
    key: ADAPTER_KEYS.PL_SN,
    documentStage: "inline",
    name: "Polish Supreme Court (Sąd Najwyższy)",
    publisher: "Sąd Najwyższy",
    publicHomeUrl: "https://sn.pl/pl/wyszukiwarka-orzeczen",
    ...ADAPTER_JURISDICTIONS.POL,
    // Poland issues no ECLI, so there is no court code to resolve one against.
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: NO_PUBLISHER_TOTAL,
    dateRange: {
      type: "decision-date",
      // The oldest decision date the search answers with: a query bounded at
      // 1900-01-01 lists nothing before this day, and this day lists one
      // decision. Its document is headed 23 June 1994 and its docket reads
      // `III ARN 36/94`, so the year the publisher filed it under looks like a
      // typo — but it is the date the source filters on, which is what this
      // range has to state, or the walk would start after a listed decision.
      fromInclusive: "1993-06-23",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.PL_KIO]: {
    key: ADAPTER_KEYS.PL_KIO,
    documentStage: "inline",
    name: "Polish Procurement Appeals (UZP)",
    publisher: "Urząd Zamówień Publicznych",
    publicHomeUrl: "https://orzeczenia.uzp.gov.pl",
    ...ADAPTER_JURISDICTIONS.POL,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      // The oldest issue date the search answers with. Rulings the database
      // lists with no issue date are outside every date filter and are
      // walked separately.
      fromInclusive: "2003-04-11",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.ES_TC_BOE]: {
    key: ADAPTER_KEYS.ES_TC_BOE,
    documentStage: "inline",
    name: "Tribunal Constitucional (suplemento del BOE)",
    publisher: "Agencia Estatal Boletín Oficial del Estado",
    publicHomeUrl: "https://www.boe.es/",
    ...ADAPTER_JURISDICTIONS.ESP,
    ecliCourtCodes: ES_ECLI_COURTS,
    // Corrections have their own publication identity even when citing the original ECLI.
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.ON_REQUEST,
    publisherTotal: NO_PUBLISHER_TOTAL,
    dateRange: {
      type: "publication-date",
      fromInclusive: "1981-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.PL_TK]: {
    key: ADAPTER_KEYS.PL_TK,
    documentStage: "inline",
    name: "Polish Constitutional Tribunal (Trybunał Konstytucyjny)",
    publisher: "Trybunał Konstytucyjny",
    publicHomeUrl: "https://ipo.trybunal.gov.pl/ipo/",
    ...ADAPTER_JURISDICTIONS.POL,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: OWN_LISTING_ROWS,
    dateRange: {
      type: "decision-date",
      // The Tribunal's first ruling, U 1/86; the portal lists nothing older.
      fromInclusive: "1986-05-28",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.PL_NSA]: {
    key: ADAPTER_KEYS.PL_NSA,
    documentSource: "listing",
    documentStage: "inline",
    name: "Polish Administrative Courts (Hugging Face dataset)",
    publisher:
      "Naczelny Sąd Administracyjny i wojewódzkie sądy administracyjne",
    // The dataset the decisions are imported from, which is also what the
    // attribution line credits; each decision links its court's own page.
    publicHomeUrl: "https://huggingface.co/datasets/JuDDGES/pl-nsa",
    ...ADAPTER_JURISDICTIONS.POL,
    // Poland issues no ECLI, so there is no court code to resolve one against.
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    // The pinned dataset revision's own date (`PL_NSA_SNAPSHOT` reads it
    // from here); no run can add a decision the revision does not hold.
    edition: { type: "snapshot", snapshotDate: "2025-03-06" },
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: OWN_LISTING_ROWS,
    dateRange: {
      // The oldest and newest decision dates the pinned revision holds.
      type: "decision-date",
      fromInclusive: "1981-01-07",
      through: { type: "inclusive", date: "2025-03-05" },
    },
  },
  [ADAPTER_KEYS.PL_NCOURT]: {
    key: ADAPTER_KEYS.PL_NCOURT,
    documentStage: "inline",
    name: "Polish Common Courts (Ministry of Justice)",
    publisher: "Ministerstwo Sprawiedliwości",
    publicHomeUrl: "https://orzeczenia.ms.gov.pl",
    ...ADAPTER_JURISDICTIONS.POL,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: PL_COMMON_COURT_THESIS_PLACEHOLDERS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      // The oldest judgment date the listing answers with, sorted by date.
      fromInclusive: "1994-07-20",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.AT_COURTS]: {
    key: ADAPTER_KEYS.AT_COURTS,
    documentStage: "inline",
    name: "Austrian Courts (RIS Justiz)",
    publisher: "Gerichte (RIS Justiz)",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: DERIVED_DIFFERENCE_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1925-04-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: {
    key: ADAPTER_KEYS.IT_CONSTITUTIONAL,
    documentSource: "listing",
    runnerActivation: "opt-in",
    documentStage: "inline",
    name: "Italian Constitutional Court (Corte costituzionale)",
    publisher: "Corte costituzionale",
    publicHomeUrl: "https://dati.cortecostituzionale.it",
    ...ADAPTER_JURISDICTIONS.ITA,
    ecliCourtCodes: IT_ECLI_COURTS,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.ON_REQUEST,
    maintenanceSchedule: {
      reconciliation: ADAPTER_SCHEDULE.ON_REQUEST,
      publisherTotals: ADAPTER_SCHEDULE.ON_REQUEST,
    },
    publisherTotal: NO_PUBLISHER_TOTAL,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1956-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.AT_VFGH]: {
    key: ADAPTER_KEYS.AT_VFGH,
    documentStage: "inline",
    name: "Austrian Constitutional Court (RIS VfGH)",
    publisher: "Verfassungsgerichtshof",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1919-03-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.AT_VWGH]: {
    key: ADAPTER_KEYS.AT_VWGH,
    documentStage: "inline",
    name: "Austrian Administrative Court (RIS VwGH)",
    publisher: "Verwaltungsgerichtshof",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1876-10-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.AT_BVWG]: {
    key: ADAPTER_KEYS.AT_BVWG,
    documentStage: "inline",
    name: "Austrian Federal Administrative Court (RIS BVwG)",
    publisher: "Bundesverwaltungsgericht",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "2014-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.AT_LVWG]: {
    key: ADAPTER_KEYS.AT_LVWG,
    documentStage: "inline",
    name: "Austrian State Administrative Courts (RIS LVwG)",
    publisher: "Landesverwaltungsgerichte",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "2002-03-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.AT_ASYLGH]: {
    key: ADAPTER_KEYS.AT_ASYLGH,
    documentStage: "inline",
    name: "Austrian Asylum Court (RIS AsylGH)",
    publisher: "Asylgerichtshof",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "2008-07-01",
      through: risArchiveWithTailCensus("2013-12-31", "2026-12-19", []),
    },
  },
  [ADAPTER_KEYS.AT_UBAS]: {
    key: ADAPTER_KEYS.AT_UBAS,
    documentStage: "inline",
    name: "Austrian Federal Asylum Senate (RIS UBAS)",
    publisher: "Unabhängiger Bundesasylsenat",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1998-01-01",
      through: risArchiveWithTailCensus("2008-06-30", "2026-12-19", []),
    },
  },
  [ADAPTER_KEYS.AT_UVS]: {
    key: ADAPTER_KEYS.AT_UVS,
    documentStage: "inline",
    name: "Austrian Independent Administrative Senates (RIS UVS)",
    publisher: "Unabhängige Verwaltungssenate",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1991-02-01",
      through: UVS_ARCHIVE_END,
    },
  },
  [ADAPTER_KEYS.AT_VERG]: {
    key: ADAPTER_KEYS.AT_VERG,
    documentStage: "inline",
    name: "Austrian Procurement Review Bodies (RIS Verg)",
    publisher: "Vergabekontrollbehörden",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1994-04-01",
      through: risArchiveWithTailCensus("2013-12-31", "2026-12-19", []),
    },
  },
  [ADAPTER_KEYS.AT_UMSE]: {
    key: ADAPTER_KEYS.AT_UMSE,
    documentStage: "inline",
    name: "Austrian Environmental Senate (RIS Umweltsenat)",
    publisher: "Umweltsenat",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1995-10-01",
      through: risArchiveWithTailCensus("2013-12-31", "2026-12-19", []),
    },
  },
  [ADAPTER_KEYS.AT_BKS]: {
    key: ADAPTER_KEYS.AT_BKS,
    documentStage: "inline",
    name: "Austrian Federal Communications Senate (RIS BKS)",
    publisher: "Bundeskommunikationssenat",
    publicHomeUrl: "https://www.ris.bka.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "2001-10-01",
      through: risArchiveWithTailCensus("2013-12-31", "2026-12-19", []),
    },
  },
  [ADAPTER_KEYS.AT_FINDOK]: {
    key: ADAPTER_KEYS.AT_FINDOK,
    storedRawReader: "absent",
    documentStage: "inline",
    name: "Austrian Fiscal Courts (Findok BFG and UFS)",
    publisher: "Bundesfinanzgericht und UFS (Findok)",
    publicHomeUrl: "https://findok.bmf.gv.at",
    ...ADAPTER_JURISDICTIONS.AUT,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: OWN_LISTING_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "2003-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.UK_FCL]: {
    key: ADAPTER_KEYS.UK_FCL,
    documentStage: "inline",
    name: "Find Case Law",
    publisher: "Find Case Law",
    publicHomeUrl: "https://caselaw.nationalarchives.gov.uk",
    ...ADAPTER_JURISDICTIONS.GBR,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "2001-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.HU_BHGY]: {
    key: ADAPTER_KEYS.HU_BHGY,
    documentStage: "inline",
    name: "Hungarian Courts (Bírósági Határozatok Gyűjteménye)",
    publisher: "Bírósági Határozatok Gyűjteménye",
    publicHomeUrl: "https://eakta.birosag.hu/anonimizalt-hatarozatok",
    ...ADAPTER_JURISDICTIONS.HUN,
    // Hungary issues no ECLI, so there is no court code to resolve one against.
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    // The collection prints no "not available" stand-in: a decision without a
    // résumé states `Rezume: null`.
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: {
      type: "count",
      basis: "publisher-stated",
      statement: { type: "derived", arithmetic: "sum" },
      unit: {
        type: "other",
        counts:
          "in years that reach the search cap, one per college listing; a decision filed under two colleges counts twice",
      },
    },
    dateRange: {
      // `MeghozatalIdejeTol`/`Ig` take a year, and the search form's own list
      // opens at 1988. 1990 to 1995 answer nothing; they are inside the range
      // rather than outside it, because the publisher offers them.
      type: "decision-date",
      fromInclusive: "1988-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.PL_KIS]: {
    key: ADAPTER_KEYS.PL_KIS,
    documentStage: "inline",
    name: "Polish Tax Interpretations and Rulings (EUREKA)",
    publisher: "System Informacji Skarbowej EUREKA",
    publicHomeUrl: "https://eureka.mf.gov.pl",
    ...ADAPTER_JURISDICTIONS.POL,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      // One general interpretation of 2004 predates the individual ones, which
      // open in July 2007.
      type: "decision-date",
      fromInclusive: "2004-07-30",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.PL_UODO]: {
    key: ADAPTER_KEYS.PL_UODO,
    documentStage: "inline",
    name: "Polish Data Protection Authority (Prezes UODO)",
    publisher: "Prezes Urzędu Ochrony Danych Osobowych",
    publicHomeUrl: "https://orzeczenia.uodo.gov.pl",
    ...ADAPTER_JURISDICTIONS.POL,
    // Poland issues no ECLI, so there is no court code to resolve one against.
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: OWN_LISTING_ROWS,
    dateRange: {
      // The authority's own decisions start in 2018; the court rulings the
      // portal files beside them reach back to a 1981 judgment, and the
      // search filters on that date.
      type: "decision-date",
      fromInclusive: "1981-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.PL_UOKIK]: {
    key: ADAPTER_KEYS.PL_UOKIK,
    documentStage: "inline",
    name: "Polish Competition and Consumer Protection Authority (Prezes UOKiK)",
    publisher: "Prezes Urzędu Ochrony Konkurencji i Konsumentów",
    publicHomeUrl: "https://decyzje.uokik.gov.pl",
    ...ADAPTER_JURISDICTIONS.POL,
    // Poland issues no ECLI, so there is no court code to resolve one against.
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    // The authority numbers decisions and orders in separate series of one
    // shape ("RKR-13/2017" may be either).
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.WITHIN_KIND,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: {
      type: "count",
      basis: "publisher-stated",
      statement: { type: "stated-total" },
      unit: {
        type: "other",
        counts:
          "one per decision in the publisher's view; the corpus also stores each court ruling attached to a decision as a row of its own",
      },
    },
    dateRange: {
      // The register's oldest decision is dated 4 January 2000.
      type: "decision-date",
      fromInclusive: "2000-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.CZ_UOHS]: {
    key: ADAPTER_KEYS.CZ_UOHS,
    documentStage: "inline",
    name: "Czech Office for the Protection of Competition Decisions",
    publisher: "Úřad pro ochranu hospodářské soutěže",
    publicHomeUrl:
      "https://uohs.gov.cz/cs/informacni-centrum/sbirky-rozhodnuti.html",
    ...ADAPTER_JURISDICTIONS.CZE,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    // A file number names every decision taken in one proceeding.
    languageIdentity: DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT,
    // Every document the office issues takes its own number (č. j.) from
    // one register.
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.ACROSS_KINDS,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: OWN_LISTING_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1991-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: {
    key: ADAPTER_KEYS.CZ_NS_SBIRKA,
    documentStage: "inline",
    name: "Czech Supreme Court collection (Sbírka soudních rozhodnutí a stanovisek)",
    publisher: "Nejvyšší soud",
    publicHomeUrl: "https://sbirka.nsoud.cz",
    ...ADAPTER_JURISDICTIONS.CZE,
    ecliCourtCodes: CZ_ECLI_COURTS,
    // The collection states the ECLI in its own spelling, which for many
    // entries differs from the court database's (a four-digit docket year,
    // `NSČR`), so it does not name the decision across sources.
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    // The collection is read in bounded cycles an operator starts.
    schedule: ADAPTER_SCHEDULE.ON_REQUEST,
    publisherTotal: OWN_LISTING_ROWS,
    dateRange: {
      // The earliest decision date the collection states, in its Vážný
      // volumes of the interwar Supreme Court (measured over all 9,832
      // detail pages on 2026-11-18; that entry's heading dates it
      // 30. 1. 1919, its row 30.09.1918, and the row is what is stored).
      type: "decision-date",
      fromInclusive: "1918-09-30",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.CZ_ISIR]: {
    key: ADAPTER_KEYS.CZ_ISIR,
    documentStage: "inline",
    name: "Czech insolvency register (insolvenční rejstřík)",
    publisher: "Ministerstvo spravedlnosti",
    publicHomeUrl: "https://isir.justice.cz",
    ...ADAPTER_JURISDICTIONS.CZE,
    ecliCourtCodes: CZ_ECLI_COURTS,
    // The register's documents state no ECLI.
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: NO_PUBLISHER_TOTAL,
    // The register's documents name natural persons, and its service
    // description asks recipients not to pass on what it struck off.
    sourceControls: {
      redistribution: "withheld",
      removalReconciliation: "enabled",
      proceedingFence: "required",
    },
    dateRange: {
      // The register opened on 1 January 2008 (insolvenční zákon in force).
      // It strikes a debtor's file off five years after the proceeding
      // ended, so it never holds every decision from that date on: a
      // decision absent here may have been published and struck off.
      type: "decision-date",
      fromInclusive: "2008-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.BR_TJDFT]: {
    key: ADAPTER_KEYS.BR_TJDFT,
    documentStage: "inline",
    name: "Court of Justice of the Federal District and Territories (TJDFT)",
    publisher: "Tribunal de Justiça do Distrito Federal e dos Territórios",
    publicHomeUrl: "https://jurisdf.tjdft.jus.br",
    ...ADAPTER_JURISDICTIONS.BRA,
    // Brazil issues no ECLI, so there is no court code to resolve one against.
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    // A decision's reference may be corrected to its reporter citation.
    languageIdentity: DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: DERIVED_DIFFERENCE_ROWS,
    dateRange: {
      // Sliced by publication date. The court sits since 1960, but the
      // search dates 21 acórdãos between 1900 and 1957 (data-entry dates,
      // served as published), so the range opens with them; reconciliation
      // walks those years a year at a time.
      type: "publication-date",
      fromInclusive: "1900-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.BR_TST]: {
    key: ADAPTER_KEYS.BR_TST,
    documentSource: "listing",
    documentStage: "inline",
    name: "Brazilian Superior Labour Court (TST)",
    publisher: "Tribunal Superior do Trabalho",
    publicHomeUrl: "https://jurisprudencia.tst.jus.br",
    ...ADAPTER_JURISDICTIONS.BRA,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    // A decision's reference may be corrected to its reporter citation.
    languageIdentity: DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "publication-date",
      fromInclusive: "1985-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.EU_ECJ]: {
    key: ADAPTER_KEYS.EU_ECJ,
    documentStage: "inline",
    name: "Court of Justice of the EU (CJEU)",
    publisher: "Court of Justice of the European Union",
    publicHomeUrl: "https://eur-lex.europa.eu",
    ...ADAPTER_JURISDICTIONS.EU,
    ecliCourtCodes: EU_ECLI_COURTS,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: DERIVED_SUM_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1952-01-01",
      through: OPEN_RANGE,
    },
  },
  [ADAPTER_KEYS.COE_ECHR]: {
    key: ADAPTER_KEYS.COE_ECHR,
    runnerActivation: "opt-in",
    documentStage: "inline",
    name: "European Court of Human Rights (HUDOC)",
    publisher: "European Court of Human Rights",
    publicHomeUrl: "https://hudoc.echr.coe.int",
    ...ADAPTER_JURISDICTIONS.COE,
    ecliCourtCodes: ECHR_ECLI_COURTS,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    // An application number names many judgments; an item without its ECLI
    // stays its own group.
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_SOURCE_DOCUMENT,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    edition: LIVE_EDITION,
    schedule: ADAPTER_SCHEDULE.STANDING,
    publisherTotal: SEARCH_RESULT_ROWS,
    dateRange: {
      type: "decision-date",
      fromInclusive: "1959-01-01",
      through: OPEN_RANGE,
    },
  },
} as const satisfies AdapterManifestMap;

/**
 * The sources whose reference numbers each name one document whatever its
 * kind (`REFERENCE_NUMBER_SCOPE.ACROSS_KINDS`): the only holders a citation
 * may name past the time rule.
 */
export const ACROSS_KINDS_REFERENCE_NUMBER_ADAPTER_KEYS: readonly AdapterKey[] =
  Object.values(ADAPTER_MANIFESTS)
    .filter(
      ({ referenceNumberScope }) =>
        referenceNumberScope === REFERENCE_NUMBER_SCOPE.ACROSS_KINDS,
    )
    .map(({ key }) => key);

/**
 * What the court's decision index and the legal sentences read from it share.
 * They are two sources because a decision's text and the court's sentences on
 * it can be withdrawn apart.
 */
const SK_NSS_INDEX_PUBLICATION = {
  documentStage: "inline",
  publisher: "Najvyšší správny súd Slovenskej republiky",
  publicHomeUrl: "https://www.nssud.sk",
  ...ADAPTER_JURISDICTIONS.SVK,
  ecliCourtCodes: SK_ECLI_COURTS,
  languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
  referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
  placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
  // An operator loads a finished walk of the index.
  schedule: ADAPTER_SCHEDULE.ON_REQUEST,
  publisherTotal: NO_PUBLISHER_TOTAL,
} as const;

/** Imported snapshots carry their own completeness bounds; they have no crawl date range. */
export const IMPORT_SOURCE_MANIFESTS = {
  [IMPORT_SOURCE_KEYS.COURTLISTENER]: {
    key: IMPORT_SOURCE_KEYS.COURTLISTENER,
    documentStage: "inline",
    name: "CourtListener bulk opinion records",
    publisher: "Free Law Project, CourtListener",
    publicHomeUrl: "https://www.courtlistener.com",
    ...ADAPTER_JURISDICTIONS.USA,
    ecliCourtCodes: NO_DECLARED_ECLI_COURT_CODES,
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
    // A docket is later listed under its reporter citation.
    languageIdentity: DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT,
    referenceNumberScope: REFERENCE_NUMBER_SCOPE.NONE,
    placeholderPatterns: NO_PLACEHOLDER_PATTERNS,
    // An operator loads each release.
    schedule: ADAPTER_SCHEDULE.ON_REQUEST,
    // An import of bulk records: no total is polled.
    publisherTotal: NO_PUBLISHER_TOTAL,
  },
  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: {
    key: IMPORT_SOURCE_KEYS.SK_NSS_INDEX,
    name: "Slovak Supreme Administrative Court (decision index)",
    ...SK_NSS_INDEX_PUBLICATION,
    // The index is keyed by the complete ECLI, its counter included.
    statedEcliIdentity: STATED_ECLI_IDENTITY.DECISION,
  },
  [IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES]: {
    key: IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES,
    name: "Slovak Supreme Administrative Court (legal sentences)",
    ...SK_NSS_INDEX_PUBLICATION,
    // Its records attach to decisions, so it has no row of its own to re-key.
    statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
  },
} as const satisfies {
  readonly [TKey in ImportSourceKey]: Omit<
    AdapterManifest<TKey>,
    "dateRange" | "edition" | "referenceNumberScope"
  > & {
    // The resolver reads the scope of adapter sources only.
    readonly referenceNumberScope: typeof REFERENCE_NUMBER_SCOPE.NONE;
  };
};

/**
 * What the MCP in-app reader shows a person for a source whose full text may
 * not reach a model. `full` renders the text in the reader UI through the
 * app-only tools while model-visible results stay metadata; `metadata-only`
 * shows metadata and the link to open the decision in stella.
 */
// parser-output-unchanged: [eu-ecj] Reader rendering policy only; parsed decision output is unchanged.
// parser-output-unchanged: [us-courtlistener] Reader rendering policy only; parsed decision output is unchanged.
export const APP_READER_TEXT = {
  FULL: "full",
  METADATA_ONLY: "metadata-only",
} as const;

export type AppReaderText =
  (typeof APP_READER_TEXT)[keyof typeof APP_READER_TEXT];

// parser-output-unchanged: [eu-ecj] Seed-only reader keys; parsed decision output is unchanged.
// parser-output-unchanged: [us-courtlistener] Seed-only reader keys; parsed decision output is unchanged.
/** Seed-only source keys: these are reader fixtures, never crawlable adapters. */
export const FIXTURE_SOURCE_KEYS = {
  SYNTHETIC_CZ: "synthetic-cz",
  SYNTHETIC_SK: "synthetic-sk",
} as const;

export type FixtureSourceKey =
  (typeof FIXTURE_SOURCE_KEYS)[keyof typeof FIXTURE_SOURCE_KEYS];

const FIXTURE_SOURCE_APP_READER_TEXT = {
  [FIXTURE_SOURCE_KEYS.SYNTHETIC_CZ]: APP_READER_TEXT.FULL,
  [FIXTURE_SOURCE_KEYS.SYNTHETIC_SK]: APP_READER_TEXT.FULL,
} as const satisfies Record<FixtureSourceKey, AppReaderText>;

/**
 * Per source, so one source can move to `metadata-only` when its terms require
 * it. Total over every adapter and import key: a new source cannot land
 * without a decision.
 */
export const SOURCE_APP_READER_TEXT = {
  [ADAPTER_KEYS.CZ_REGIONAL]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.CZ_NS]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.CZ_NSS]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.CZ_US]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.SK_COURTS]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.SK_US]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.PL_COURTS]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.PL_SN]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.PL_KIO]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.ES_TC_BOE]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.PL_TK]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.PL_NSA]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.PL_NCOURT]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_COURTS]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_VFGH]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_VWGH]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_BVWG]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_LVWG]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_ASYLGH]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_UBAS]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_UVS]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_VERG]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_UMSE]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_BKS]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.AT_FINDOK]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.EU_ECJ]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.COE_ECHR]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.HU_BHGY]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.UK_FCL]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.PL_KIS]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.PL_UODO]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.PL_UOKIK]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.CZ_UOHS]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.BR_TJDFT]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.CZ_ISIR]: APP_READER_TEXT.FULL,
  [ADAPTER_KEYS.BR_TST]: APP_READER_TEXT.FULL,
  [IMPORT_SOURCE_KEYS.COURTLISTENER]: APP_READER_TEXT.FULL,
  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: APP_READER_TEXT.FULL,
  [IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES]: APP_READER_TEXT.FULL,
  ...FIXTURE_SOURCE_APP_READER_TEXT,
} as const satisfies Record<
  AdapterKey | ImportSourceKey | FixtureSourceKey,
  AppReaderText
>;

export type DeferredDocumentAdapterKey = {
  [
    TKey in keyof typeof ADAPTER_MANIFESTS
  ]: (typeof ADAPTER_MANIFESTS)[TKey]["documentStage"] extends "deferred"
    ? TKey
    : never;
}[keyof typeof ADAPTER_MANIFESTS];

type AdapterManifestEntry =
  (typeof ADAPTER_MANIFESTS)[keyof typeof ADAPTER_MANIFESTS];

type AdapterActivation = {
  disabledAdapters: ReadonlySet<string>;
  optInAdapters: ReadonlySet<string>;
};

const configuredAdapterKeys = (keys: string | undefined) =>
  new Set(
    (keys ?? "")
      .split(",")
      .map((key) => key.trim())
      .filter(Boolean),
  );

export const readAdapterActivation = (
  env: Record<string, string | undefined>,
): AdapterActivation => ({
  disabledAdapters: configuredAdapterKeys(env["DISABLED_ADAPTERS"]),
  optInAdapters: configuredAdapterKeys(env["OPT_IN_ADAPTERS"]),
});

export const isAdapterActive = (
  key: string,
  activation: AdapterActivation,
): boolean => {
  const manifest = ownEntry(ADAPTER_MANIFESTS, key);
  return (
    manifest !== undefined &&
    !activation.disabledAdapters.has(key) &&
    (!("runnerActivation" in manifest) || activation.optInAdapters.has(key))
  );
};

/** Whether the registered adapter declares a stored-raw reader and may be loaded. */
export const adapterHasStoredRawReader = (key: string): boolean => {
  const manifest = ownEntry(ADAPTER_MANIFESTS, key);
  return manifest !== undefined && !("storedRawReader" in manifest);
};

/** The controls a registered adapter puts on its source row, if any. */
export const adapterSourceControls = (
  key: string,
): AdapterSourceControls | undefined => {
  const manifest = ownEntry(ADAPTER_MANIFESTS, key);
  return manifest !== undefined && "sourceControls" in manifest
    ? manifest.sourceControls
    : undefined;
};

/** Whether a registered source requires explicit activation and lacks it. */
export const isOptInAdapterInactive = (
  key: string,
  activation: AdapterActivation,
): boolean => {
  const manifest = ownEntry(ADAPTER_MANIFESTS, key);
  return (
    manifest !== undefined &&
    "runnerActivation" in manifest &&
    !isAdapterActive(key, activation)
  );
};

const deferredDocumentKeys = (
  manifest: AdapterManifestEntry,
): DeferredDocumentAdapterKey[] => {
  switch (manifest.documentStage) {
    case "deferred":
      return [manifest.key];
    case "inline":
      return [];
    default: {
      manifest satisfies never;
      return panic("Unexpected adapter document stage");
    }
  }
};

/**
 * Adapters whose crawl stores metadata only and leaves the document to the
 * deferred-document queue, derived from the manifests so a source declared
 * `deferred` is read through and drained without being listed anywhere else.
 */
export const DEFERRED_DOCUMENT_ADAPTER_KEYS =
  Object.values(ADAPTER_MANIFESTS).flatMap(deferredDocumentKeys);

export const isDeferredDocumentAdapterKey = (
  key: string,
): key is DeferredDocumentAdapterKey =>
  DEFERRED_DOCUMENT_ADAPTER_KEYS.some((deferred) => deferred === key);

/**
 * A count whose basis is not the one the adapter's manifest declares: the
 * adapter's code and its declaration disagree, so the number is not used.
 */
export const UNDECLARED_TOTAL_BASIS = "undeclared-basis";

/** What one probe's answer means for the source row. */
export type SourceTotalReading =
  | { type: "no-count" }
  | { type: "unreadable"; errorTag: string }
  | { type: "total"; total: number; basis: SourceTotalBasis };

/**
 * The one rule every poller of publisher totals follows, the standing sweep
 * and the operator script alike: a failed probe is recorded as unreadable,
 * and a count is used only on the basis its adapter declares.
 */
export const readingOfSourceTotal = ({
  adapterKey,
  count,
}: {
  adapterKey: keyof typeof ADAPTER_MANIFESTS;
  count: SourceTotalCount;
}): SourceTotalReading => {
  switch (count.type) {
    case "no-count-endpoint":
      return { type: "no-count" };
    case "probe-failed":
      return { type: "unreadable", errorTag: count.errorTag };
    case "count": {
      const declared = ADAPTER_MANIFESTS[adapterKey].publisherTotal;
      return declared.type === "count" && declared.basis === count.basis
        ? { type: "total", total: count.total, basis: count.basis }
        : { type: "unreadable", errorTag: UNDECLARED_TOTAL_BASIS };
    }
    default:
      count satisfies never;
      return panic(`Unhandled source total: ${JSON.stringify(count)}`);
  }
};
