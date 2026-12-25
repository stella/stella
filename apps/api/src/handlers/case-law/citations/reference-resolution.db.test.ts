import { panic } from "better-result";
/**
 * The resolver's doctrine stated twice, once as SQL over batches and once as
 * a function of one reference's holders, must give one answer.
 *
 * Every case below writes a citing decision and the holders of one key, then
 * asks three questions of the same reference: the pre-write classification,
 * the per-decision walk over a stored pending row, and
 * `resolveDecisionReference` over the holders as the lookup reads them. The
 * outcome, the rule and the target must agree across all three, and so must
 * the walk's cross-border count.
 *
 * The holders are read by `readReferenceHolders`, resolvable ones only; jurisdiction,
 * time, self, language grouping, the cap and every rule are left to the
 * function.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { docketFamilyKeyOf } from "@stll/api-contract/decision-docket-reference";
import { ACROSS_KINDS_REFERENCE_NUMBER_ADAPTER_KEYS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import {
  caseLawCitations,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import type { DecisionReference } from "@/api/handlers/case-law/citations/decision-references";
import { resolveDecisionReference } from "@/api/handlers/case-law/citations/reference-resolution";
import type { ReferenceResolution } from "@/api/handlers/case-law/citations/reference-resolution";
import { bareCitationKey } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CITATION_DECISION_TYPE_HINT,
  CITATION_DECISION_TYPE_HINT_FAMILIES,
  CITATION_DECISION_TYPE_HINTS,
} from "@/api/lib/case-law/citation-decision-type-hint";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  classifyCitationsBeforeWrite,
  resolveCitationsForDecision,
} from "@/api/lib/case-law/citation-resolution";
import {
  CITATION_CANDIDATE_SCAN_CAP,
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_RULES,
  CITATION_RESOLUTION_STATUS,
} from "@/api/lib/case-law/citation-resolution-status";
import type { CitationResolutionStatus } from "@/api/lib/case-law/citation-resolution-status";
import { IDENTIFIER_RETYPES } from "@/api/lib/case-law/identifier-retypes";
import {
  PARTIAL_OBSERVATION_FIELD,
  PARTIAL_OBSERVATION_KEY,
} from "@/api/lib/legal-search/partial-observation-sql";
import { isRecord } from "@/api/lib/type-guards";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { readReferenceHolders } from "@/api/tests/helpers/citation-reference-holders";
import type { StoredReference } from "@/api/tests/helpers/citation-reference-holders";
import {
  createTestPglite,
  rebuildTestPublicLawViews,
} from "@/api/tests/pglite-test-db";

type Db = ReturnType<typeof drizzle>;

/** One database the matrix runs against, opened by its suite. */
type Matrix = {
  client?: Awaited<ReturnType<typeof createTestPglite>>;
  db?: Db;
};

const dbOf = ({ db }: Matrix): Db =>
  db ?? panic("the suite's database is not open");

const sourceId = createSafeId<"caseLawSource">();
/**
 * The source whose parser moved reference numbers off the file-number type,
 * and whose numbers name one document across kinds.
 */
const RETYPE =
  IDENTIFIER_RETYPES.find(
    ({ adapterKey }) =>
      ACROSS_KINDS_REFERENCE_NUMBER_ADAPTER_KEYS.includes(adapterKey) &&
      adapterKey === ADAPTER_KEYS.CZ_UOHS,
  ) ?? panic("the ÚOHS retype is declared");
const retypedSourceId = createSafeId<"caseLawSource">();

type HolderSpec = {
  /** Referenced by `expect.target`. */
  name?: string;
  country?: string;
  court?: string;
  decisionDate?: string | null;
  decisionType?: string | null;
  language?: string;
  group?: string;
  ecli?: string;
  /** Held under the legacy key bridge unless typed identifiers are given. */
  identifiers?: { type: DecisionIdentifierType; normalizedValue: string }[];
  /** Overrides the case key on the holder's own `citation_key`. */
  citationKey?: string | null;
  /** Overrides the case's docket (or key) as the holder's stored docket. */
  caseNumber?: string;
  /**
   * A sheet in the `sheet_number` column, which a lookup cannot read; the
   * adapter's recorded sheet is `metadata.sheetNumber`.
   */
  sheetNumber?: string;
  metadata?: Record<string, unknown>;
  /**
   * Stored by the source whose parser moved reference numbers off the
   * file-number type, by a parser before or since that move. That source
   * numbers every document in one register, so its later holders are the
   * ones a document number may name past the time rule; the matrix's own
   * source declares no such register.
   */
  retypedSourceParser?: "unstamped" | "before-retype" | "since-retype";
  /** Removed by its publisher: the row stays as a tombstone, its text gone. */
  removed?: true;
};

type ReferenceSpec = {
  citationKey?: string | null;
  identifierType?: DecisionIdentifierType | null;
  normalizedValue?: string | null;
  hints?: Partial<DecisionReference["hints"]>;
};

type Expected =
  | {
      status: typeof CITATION_RESOLUTION_STATUS.RESOLVED;
      rule: (typeof CITATION_RESOLUTION_RULES)[number];
      target: string;
    }
  | { status: typeof CITATION_RESOLUTION_STATUS.AMBIGUOUS }
  | {
      status: typeof CITATION_RESOLUTION_STATUS.UNMATCHED;
      blocked: boolean;
    }
  | { status: typeof CITATION_RESOLUTION_STATUS.PENDING };

const EU_HOLDER = {
  country: "EU",
  court: "Court of Justice",
} as const satisfies HolderSpec;

type Case = {
  name: string;
  /**
   * The file the reference cites, keyed into the case key, where a sheet is
   * read against its file. Distinct per case, like the synthetic key.
   */
  docket?: string;
  citing?: {
    country?: string;
    decisionDate?: string | null;
    language?: string;
    /** The citing decision holds the case key itself. */
    holdsKey?: boolean;
  };
  reference?: ReferenceSpec;
  holders: HolderSpec[];
  expect: Expected;
};

const NS = "Nejvyšší soud";
const US = "Ústavní soud";
const NS_SR = "Najvyšší súd SR";
const SLOVAK = { country: "SVK", language: "sk" } as const;
const REFERENCE_NUMBER = DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER;
const FILE_NUMBER = DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER;
const [nalez, usneseni] = ["nález", "usnesení"];
/** Stored metadata of a decision held without its text. */
const LISTING_ONLY = {
  [PARTIAL_OBSERVATION_KEY]: {
    [PARTIAL_OBSERVATION_FIELD.IS_LISTING_ONLY]: true,
  },
};

const cases: Case[] = [
  {
    name: "one holder",
    holders: [{ name: "only" }],
    expect: { status: "resolved", rule: "unique-key", target: "only" },
  },
  {
    name: "no holder",
    holders: [],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a holder its publisher removed, beside one that remains",
    holders: [
      { name: "removed", removed: true },
      { name: "remaining", decisionDate: "2019-02-01" },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "remaining" },
  },
  {
    name: "a removed holder still holding its typed identifier",
    holders: [
      {
        removed: true,
        identifiers: [
          {
            type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            normalizedValue: "$key",
          },
        ],
      },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a holder across a border the citing jurisdiction does not reach",
    holders: [{ country: "SVK", court: "Najvyšší súd" }],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "a holder published after the citing decision",
    holders: [{ decisionDate: "2022-01-01" }],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a later holder across a border is not a blocked one",
    holders: [{ country: "SVK", decisionDate: "2022-01-01" }],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a Czech citation marking the Slovak court reaches the Slovak holder",
    reference: { hints: { courtCountry: "SVK" } },
    holders: [{ name: "slovak", country: "SVK", court: "Ústavný súd SR" }],
    expect: { status: "resolved", rule: "unique-key", target: "slovak" },
  },
  {
    name: "a Slovak citation marking the Czech court reaches the Czech holder",
    citing: SLOVAK,
    reference: { hints: { courtCountry: "CZE" } },
    holders: [{ name: "czech" }],
    expect: { status: "resolved", rule: "unique-key", target: "czech" },
  },
  {
    name: "an unmarked Slovak citation stays with its own court",
    citing: SLOVAK,
    holders: [{ name: "home", country: "SVK", court: NS_SR }, {}],
    expect: { status: "resolved", rule: "unique-key", target: "home" },
  },
  {
    name: "an unmarked Slovak citation does not reach a Czech holder",
    citing: SLOVAK,
    holders: [{}],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "a Slovak citation marking its own court does not reach a Czech holder",
    citing: SLOVAK,
    reference: { hints: { courtCountry: "SVK" } },
    holders: [{}],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "a marked citation whose foreign decision is not held waits unmatched",
    citing: SLOVAK,
    reference: { hints: { courtCountry: "CZE" } },
    holders: [],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a marked Czech court with only a Slovak holder of the docket stays unmatched",
    citing: SLOVAK,
    reference: { hints: { courtCountry: "CZE" } },
    holders: [{ country: "SVK", court: NS_SR }],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "a marked Slovak court with only a Czech holder of the docket stays unmatched",
    reference: { hints: { courtCountry: "SVK" } },
    holders: [{}],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "a marked citation takes the named state's holder over a home one",
    citing: SLOVAK,
    reference: { hints: { courtCountry: "CZE" } },
    holders: [{ country: "SVK", court: NS_SR }, { name: "czech" }],
    expect: { status: "resolved", rule: "unique-key", target: "czech" },
  },
  {
    name: "a home marker leaves out the supranational court",
    reference: { hints: { courtCountry: "CZE" } },
    holders: [{ country: "EU", court: "Soudní dvůr" }],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "two holders in the named state are ambiguous",
    citing: SLOVAK,
    reference: { hints: { courtCountry: "CZE" } },
    holders: [{}, {}, { country: "SVK", court: NS_SR }],
    expect: { status: "ambiguous" },
  },
  {
    name: "the printed date tells two holders in the named state apart",
    citing: SLOVAK,
    reference: { hints: { courtCountry: "CZE", decisionDate: "2009-06-24" } },
    holders: [
      { decisionDate: "2010-02-02" },
      { name: "czech", decisionDate: "2009-06-24" },
    ],
    expect: { status: "resolved", rule: "decision-date", target: "czech" },
  },
  {
    name: "a Czechoslovak marker reaches a Czech holder decided before 1993",
    citing: SLOVAK,
    reference: { hints: { courtCountry: "CSK" } },
    holders: [{ name: "federal", decisionDate: "1990-10-19" }],
    expect: { status: "resolved", rule: "unique-key", target: "federal" },
  },
  {
    name: "a Czechoslovak marker does not reach a Czech holder decided since",
    citing: SLOVAK,
    reference: { hints: { courtCountry: "CSK" } },
    holders: [{ decisionDate: "1993-01-01" }],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "a Czechoslovak marker does not reach an undated Czech holder",
    citing: SLOVAK,
    reference: { hints: { courtCountry: "CSK" } },
    holders: [{ decisionDate: null }],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "a Czechoslovak marker in a Czech citation does not reach a decision since 1993",
    reference: { hints: { courtCountry: "CSK" } },
    holders: [{ decisionDate: "2001-01-01" }],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "the citing decision itself",
    citing: { holdsKey: true },
    holders: [],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a supranational holder the member state reaches",
    holders: [{ name: "eu", country: "EU", court: "Soudní dvůr" }],
    expect: { status: "resolved", rule: "unique-key", target: "eu" },
  },
  {
    name: "the judgment of a Court of Justice case, beside its opinion and order",
    reference: {
      hints: { decisionType: CITATION_DECISION_TYPE_HINT.JUDGMENT },
    },
    holders: [
      { name: "judgment", ...EU_HOLDER, decisionType: "judgment" },
      { name: "opinion", ...EU_HOLDER, decisionType: "opinion" },
      { name: "order", ...EU_HOLDER, decisionType: "order" },
    ],
    expect: { status: "resolved", rule: "type-hint", target: "judgment" },
  },
  {
    name: "the opinion of a Court of Justice case, beside its judgment and order",
    reference: { hints: { decisionType: CITATION_DECISION_TYPE_HINT.OPINION } },
    holders: [
      { name: "judgment", ...EU_HOLDER, decisionType: "judgment" },
      { name: "opinion", ...EU_HOLDER, decisionType: "opinion" },
      { name: "order", ...EU_HOLDER, decisionType: "order" },
    ],
    expect: { status: "resolved", rule: "type-hint", target: "opinion" },
  },
  {
    name: "the order of a Court of Justice case, beside its judgment and opinion",
    reference: { hints: { decisionType: CITATION_DECISION_TYPE_HINT.ORDER } },
    holders: [
      { name: "judgment", ...EU_HOLDER, decisionType: "judgment" },
      { name: "opinion", ...EU_HOLDER, decisionType: "opinion" },
      { name: "order", ...EU_HOLDER, decisionType: "order" },
    ],
    expect: { status: "resolved", rule: "type-hint", target: "order" },
  },
  {
    name: "a Court of Justice case number alone names none of its documents",
    holders: [
      { name: "judgment", ...EU_HOLDER, decisionType: "judgment" },
      { name: "opinion", ...EU_HOLDER, decisionType: "opinion" },
      { name: "order", ...EU_HOLDER, decisionType: "order" },
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "an ECLI reaches the Court of Human Rights, in the citing language",
    citing: { language: "fr" },
    reference: {
      identifierType: DECISION_IDENTIFIER_TYPES.ECLI,
      normalizedValue: "ceechr20180405jud004016012",
    },
    holders: [
      {
        country: "COE",
        court: "European Court of Human Rights",
        citationKey: null,
        group: "one-judgment",
        language: "en",
        identifiers: [
          { type: "ecli", normalizedValue: "ceechr20180405jud004016012" },
        ],
      },
      {
        name: "french",
        country: "COE",
        court: "European Court of Human Rights",
        citationKey: null,
        group: "one-judgment",
        language: "fr",
        identifiers: [
          { type: "ecli", normalizedValue: "ceechr20180405jud004016012" },
        ],
      },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "french" },
  },
  {
    name: "an ECLI in a Court of Justice judgment reaches the Court of Human Rights",
    citing: { country: "EU", language: "en" },
    reference: {
      identifierType: DECISION_IDENTIFIER_TYPES.ECLI,
      normalizedValue: "ceechr20161011jud004016012",
    },
    holders: [
      {
        name: "strasbourg",
        country: "COE",
        court: "European Court of Human Rights",
        citationKey: null,
        language: "en",
        identifiers: [
          { type: "ecli", normalizedValue: "ceechr20161011jud004016012" },
        ],
      },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "strasbourg" },
  },
  // A judgment published in French alone, beside the English listing row the
  // publisher keeps for it: no citing language may land on the row without
  // text, whether it prefers that row's language or sorts it first.
  ...(["cs", "en", "de", "fr"] as const).map((language, index): Case => {
    const normalizedValue = `ceechr202401${String(11 + index)}jud000003418`;
    const version = {
      country: "COE",
      court: "European Court of Human Rights",
      citationKey: null,
      group: `french-only-${language}`,
      identifiers: [{ type: "ecli" as const, normalizedValue }],
    };
    return {
      name: `a judgment with text in French alone, cited from a decision in ${language}`,
      citing: { language, decisionDate: "2025-01-01" },
      reference: {
        identifierType: DECISION_IDENTIFIER_TYPES.ECLI,
        normalizedValue,
      },
      holders: [
        { ...version, name: "listing", language: "en", metadata: LISTING_ONLY },
        { ...version, name: "french", language: "fr" },
      ],
      expect: { status: "resolved", rule: "unique-key", target: "french" },
    };
  }),
  {
    name: "a decision held from a listing alone still answers",
    holders: [{ name: "listing", metadata: LISTING_ONLY }],
    expect: { status: "resolved", rule: "unique-key", target: "listing" },
  },
  {
    name: "a competing judgment's published version does not contest a link by its type",
    reference: {
      hints: { decisionType: CITATION_DECISION_TYPE_HINT.JUDGMENT },
    },
    holders: [
      { name: "linked", decisionType: "rozsudek" },
      {
        decisionType: usneseni,
        group: "competing",
        metadata: LISTING_ONLY,
      },
      { decisionType: "rozsudek", group: "competing", language: "sk" },
    ],
    expect: { status: "resolved", rule: "type-hint", target: "linked" },
  },
  {
    name: "a judgment picked by its listing's type links to its published version",
    reference: {
      hints: { decisionType: CITATION_DECISION_TYPE_HINT.JUDGMENT },
    },
    holders: [
      {
        decisionType: "rozsudek",
        group: "picked",
        metadata: LISTING_ONLY,
      },
      { name: "published", group: "picked", language: "sk" },
      { decisionType: usneseni },
    ],
    expect: { status: "resolved", rule: "type-hint", target: "published" },
  },
  {
    name: "a docket's group of several rulings keeps the link where it was",
    holders: [
      { name: "ruling", group: "one-docket", metadata: LISTING_ONLY },
      { group: "one-docket", language: "sk" },
      { group: "one-docket", language: "sk" },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "ruling" },
  },
  {
    name: "a docket's group shows its several rulings past the citing date",
    holders: [
      { name: "ruling", group: "later-ruling", metadata: LISTING_ONLY },
      { group: "later-ruling", language: "sk" },
      { group: "later-ruling", language: "sk", decisionDate: "2022-01-01" },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "ruling" },
  },
  {
    name: "a judgment held in two languages from listings alone, in the citing language",
    citing: { language: "sk" },
    holders: [
      { language: "cs", group: "listings-only", metadata: LISTING_ONLY },
      {
        name: "slovak",
        language: "sk",
        group: "listings-only",
        metadata: LISTING_ONLY,
      },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "slovak" },
  },
  {
    name: "a number shaped like an application number does not reach the Court of Human Rights",
    holders: [{ country: "COE", court: "European Court of Human Rights" }],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "a national holder the supranational court does not reach",
    citing: { country: "EU", language: "en" },
    holders: [{}],
    expect: { status: "unmatched", blocked: true },
  },
  {
    name: "a citing jurisdiction with no declared reach",
    citing: { country: "XXX" },
    holders: [{}],
    expect: { status: "pending" },
  },
  {
    name: "a printed form that does not canonicalize",
    reference: {
      citationKey: null,
      identifierType: null,
      normalizedValue: null,
    },
    holders: [{}],
    expect: { status: "pending" },
  },
  {
    name: "a holder with no date passes the time filter",
    holders: [{ name: "undated", decisionDate: null }],
    expect: { status: "resolved", rule: "unique-key", target: "undated" },
  },
  {
    name: "two holders and nothing to tell them apart",
    holders: [{}, {}],
    expect: { status: "ambiguous" },
  },
  {
    name: "two manifestations of one judgment, citing language first",
    citing: { language: "sk" },
    holders: [
      { group: "one-judgment", language: "cs" },
      { name: "slovak", group: "one-judgment", language: "sk" },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "slovak" },
  },
  {
    name: "two manifestations, neither in the citing language",
    citing: { language: "de" },
    holders: [
      { name: "czech", group: "one-judgment", language: "cs" },
      { group: "one-judgment", language: "sk" },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "czech" },
  },
  {
    name: "a typed identifier, not the key",
    reference: {
      identifierType: DECISION_IDENTIFIER_TYPES.ECLI,
      normalizedValue: "ECLI:EU:C:2020:123",
    },
    holders: [
      {
        name: "ecli",
        country: "EU",
        citationKey: null,
        identifiers: [{ type: "ecli", normalizedValue: "ECLI:EU:C:2020:123" }],
      },
      // Holds the key under the legacy bridge, which a typed reference skips.
      {},
    ],
    expect: { status: "resolved", rule: "unique-key", target: "ecli" },
  },
  {
    name: "a document number held only by a later decision",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        name: "appeal",
        decisionDate: "2022-01-01",
        retypedSourceParser: "since-retype",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: {
      status: "resolved",
      rule: "order-exempt-document-number",
      target: "appeal",
    },
  },
  {
    // The parity source declares no register across kinds: its numbers keep
    // the time rule.
    name: "a later holder from a source that numbers each kind apart",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        decisionDate: "2022-01-01",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a document number held by two later decisions",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        decisionDate: "2022-01-01",
        retypedSourceParser: "since-retype",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
      {
        decisionDate: "2023-01-01",
        retypedSourceParser: "since-retype",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "a document number held earlier and later keeps the earlier holder",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        name: "earlier",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
      {
        decisionDate: "2022-01-01",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "earlier" },
  },
  {
    name: "a later document-number holder the citing jurisdiction does not reach",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        country: "SVK",
        court: NS_SR,
        decisionDate: "2022-01-01",
        retypedSourceParser: "since-retype",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a file number held only by a later decision of the file",
    reference: { identifierType: FILE_NUMBER },
    holders: [
      {
        decisionDate: "2022-01-01",
        identifiers: [{ type: FILE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a case number held only by a later decision",
    reference: { identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER },
    holders: [
      {
        decisionDate: "2022-01-01",
        identifiers: [{ type: "case-number", normalizedValue: "$key" }],
      },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a document number a later decision holds only under the key bridge",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [{ decisionDate: "2022-01-01" }],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a document number a later decision holds as a file number",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        decisionDate: "2022-01-01",
        identifiers: [{ type: FILE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a later document-number holder whose number matches only with the year folded",
    reference: {
      identifierType: REFERENCE_NUMBER,
      normalizedValue: "office-701/2020",
    },
    holders: [
      {
        decisionDate: "2022-01-01",
        identifiers: [
          { type: REFERENCE_NUMBER, normalizedValue: "office-701/20" },
        ],
      },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "two later manifestations of one document",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        name: "czech",
        group: "one-document",
        language: "cs",
        decisionDate: "2022-01-01",
        retypedSourceParser: "since-retype",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
      {
        group: "one-document",
        language: "sk",
        decisionDate: "2022-01-01",
        retypedSourceParser: "since-retype",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: {
      status: "resolved",
      rule: "order-exempt-document-number",
      target: "czech",
    },
  },
  {
    name: "an undated document-number holder passes the time rule",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        name: "undated",
        decisionDate: null,
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
      {
        decisionDate: "2022-01-01",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "undated" },
  },
  {
    name: "a reference number a holder not yet re-parsed stores under the file-number type",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        name: "stored",
        retypedSourceParser: "before-retype",
        identifiers: [{ type: FILE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "stored" },
  },
  {
    name: "a reference number an unstamped holder of the source stores under the file-number type",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        name: "stored",
        retypedSourceParser: "unstamped",
        identifiers: [{ type: FILE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "stored" },
  },
  {
    name: "a reference number held under each type by a holder before and one since the retype",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        retypedSourceParser: "before-retype",
        identifiers: [{ type: FILE_NUMBER, normalizedValue: "$key" }],
      },
      {
        retypedSourceParser: "since-retype",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "a citation stored before the retype reads a re-parsed holder's reference number",
    reference: { identifierType: FILE_NUMBER },
    holders: [
      {
        name: "reparsed",
        retypedSourceParser: "since-retype",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "reparsed" },
  },
  {
    name: "a citation stored before the retype stays under the time rule for a later re-parsed holder",
    reference: { identifierType: FILE_NUMBER },
    holders: [
      {
        decisionDate: "2022-01-01",
        retypedSourceParser: "since-retype",
        identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a reference number of another source answers no citation stored before the retype",
    reference: { identifierType: FILE_NUMBER },
    holders: [
      { identifiers: [{ type: REFERENCE_NUMBER, normalizedValue: "$key" }] },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a re-parsed holder's file-number value answers no reference number",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        retypedSourceParser: "since-retype",
        identifiers: [{ type: FILE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a file-number value of another source answers no reference number",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      { identifiers: [{ type: FILE_NUMBER, normalizedValue: "$key" }] },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a reference number a later holder not yet re-parsed stores under the file-number type",
    reference: { identifierType: REFERENCE_NUMBER },
    holders: [
      {
        name: "appeal",
        decisionDate: "2022-01-01",
        retypedSourceParser: "before-retype",
        identifiers: [{ type: FILE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: {
      status: "resolved",
      rule: "order-exempt-document-number",
      target: "appeal",
    },
  },
  {
    name: "a file number a later holder not yet re-parsed stores stays under the time rule",
    reference: { identifierType: FILE_NUMBER },
    holders: [
      {
        decisionDate: "2022-01-01",
        retypedSourceParser: "before-retype",
        identifiers: [{ type: FILE_NUMBER, normalizedValue: "$key" }],
      },
    ],
    expect: { status: "unmatched", blocked: false },
  },
  {
    name: "a key held as a case-number identifier and under the bridge",
    holders: [
      {
        name: "typed",
        identifiers: [{ type: "case-number", normalizedValue: "$key" }],
      },
    ],
    expect: { status: "resolved", rule: "unique-key", target: "typed" },
  },
  {
    name: "the printed sheet on one holder's ECLI",
    docket: "8 As 287/2020",
    reference: { hints: { sheetNumber: "33" } },
    holders: [
      { name: "sheet", ecli: "ECLI:CZ:NSS:2021:8.As.287.2020.33" },
      { ecli: "ECLI:CZ:NSS:2021:8.As.287.2020.45" },
    ],
    expect: { status: "resolved", rule: "sheet-number", target: "sheet" },
  },
  {
    // A sheet known only from a docket spelling is read by a lookup through
    // the jurisdiction's grammar; the resolver's SQL leaves it unread, so the
    // printed sheet singles nothing out.
    name: "the printed sheet only on one holder's case-number identifier",
    docket: "8 As 1/2020",
    reference: { hints: { sheetNumber: "12" } },
    holders: [
      {
        name: "sheet",
        identifiers: [
          { type: "case-number", normalizedValue: "8 As 1/2020-12" },
        ],
      },
      {},
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "the printed sheet on another file's case-number identifier",
    docket: "8 As 2/2020",
    reference: { hints: { sheetNumber: "12" } },
    holders: [
      {
        identifiers: [
          { type: "case-number", normalizedValue: "$key" },
          { type: "case-number", normalizedValue: "9 As 2/2020-12" },
        ],
      },
      {},
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "the printed sheet recorded on one holder",
    docket: "8 As 3/2020",
    reference: { hints: { sheetNumber: "014" } },
    holders: [
      { name: "sheet", metadata: { sheetNumber: "14" } },
      { metadata: { sheetNumber: "15" } },
    ],
    expect: { status: "resolved", rule: "sheet-number", target: "sheet" },
  },
  {
    // The adapter split the recorded sheet off the holder's own docket, of
    // another file than the one cited, which it is a candidate of only by
    // a parallel case-number identifier.
    name: "the printed sheet recorded off another file's docket",
    docket: "8 As 7/2020",
    reference: { hints: { sheetNumber: "14" } },
    holders: [
      {
        caseNumber: "9 As 7/2020",
        citationKey: bareCitationKey("9 As 7/2020"),
        identifiers: [{ type: "case-number", normalizedValue: "$key" }],
        metadata: { sheetNumber: "14", publishedCaseNumber: "9 As 7/2020-14" },
      },
      { metadata: { sheetNumber: "15" } },
    ],
    expect: { status: "ambiguous" },
  },
  {
    // A lookup reads the recorded sheet from the metadata only, so a
    // citation must not resolve on a sheet a lookup cannot see.
    name: "the printed sheet only in one holder's sheet column",
    docket: "8 As 6/2020",
    reference: { hints: { sheetNumber: "14" } },
    holders: [{ sheetNumber: "14" }, { sheetNumber: "15" }],
    expect: { status: "ambiguous" },
  },
  {
    name: "the printed sheet only on one holder's published reference",
    docket: "8 As 4/2020",
    reference: { hints: { sheetNumber: "21" } },
    holders: [
      { name: "sheet", metadata: { publishedCaseNumber: "8 As 4/2020 - 21" } },
      { metadata: { publishedCaseNumber: "8 As 4/2020 - 22" } },
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "the printed sheet only on one holder's stored docket",
    docket: "8 As 5/2020",
    reference: { hints: { sheetNumber: "7" } },
    holders: [
      {
        name: "sheet",
        caseNumber: "8 As 5/2020-7",
        identifiers: [{ type: "case-number", normalizedValue: "$key" }],
      },
      {},
    ],
    expect: { status: "ambiguous" },
  },
  {
    // A general court's ECLI ends on the decision's sequence number in its
    // file, which no printed sheet answers to.
    name: "a sequence number on an ECLI outside the sheet schemes",
    docket: "1 Cdo 1/2019",
    reference: { hints: { sheetNumber: "7" } },
    holders: [
      { ecli: "ECLI:CZ:NS:2019:1.CDO.1.2019.7" },
      { ecli: "ECLI:CZ:NS:2019:1.CDO.1.2019.9" },
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "the printed sheet on two holders",
    docket: "1 As 1/2021",
    reference: {
      hints: {
        sheetNumber: "33",
        decisionType: CITATION_DECISION_TYPE_HINT.MERITS,
      },
    },
    holders: [
      {
        ecli: "ECLI:CZ:NSS:2021:1.As.1.2021.33",
        decisionType: nalez,
        court: US,
      },
      {
        ecli: "ECLI:CZ:NSS:2022:1.As.1.2021.33",
        decisionType: usneseni,
        court: US,
      },
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "the printed date on one holder",
    reference: { hints: { decisionDate: "2019-03-03" } },
    holders: [
      { name: "dated", decisionDate: "2019-03-03" },
      { decisionDate: "2019-05-05" },
    ],
    expect: { status: "resolved", rule: "decision-date", target: "dated" },
  },
  {
    name: "the sheet outranks the date",
    docket: "1 As 1/2019",
    reference: { hints: { sheetNumber: "7", decisionDate: "2019-05-05" } },
    holders: [
      {
        name: "sheet",
        decisionDate: "2019-03-03",
        ecli: "ECLI:CZ:NSS:2019:1.As.1.2019.7",
      },
      { decisionDate: "2019-05-05", ecli: "ECLI:CZ:NSS:2019:1.As.1.2019.9" },
    ],
    expect: { status: "resolved", rule: "sheet-number", target: "sheet" },
  },
  {
    name: "the printed date on two holders withholds the one-file rule",
    reference: { hints: { decisionDate: "2019-03-03" } },
    holders: [
      { court: US, decisionType: nalez, decisionDate: "2019-03-03" },
      { court: US, decisionType: usneseni, decisionDate: "2019-03-03" },
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "the printed type on one holder",
    reference: { hints: { decisionType: CITATION_DECISION_TYPE_HINT.ORDER } },
    holders: [
      { court: US, decisionType: nalez },
      { name: "order", court: US, decisionType: usneseni },
    ],
    expect: { status: "resolved", rule: "type-hint", target: "order" },
  },
  {
    name: "the printed type through another language's spelling",
    citing: { country: "HUN", language: "hu" },
    reference: { hints: { decisionType: CITATION_DECISION_TYPE_HINT.ORDER } },
    holders: [
      {
        country: "HUN",
        court: "Kúria",
        decisionType: "ítélet",
        language: "hu",
      },
      {
        name: "vegzes",
        country: "HUN",
        court: "Kúria",
        decisionType: "végzés",
        language: "hu",
      },
    ],
    expect: { status: "resolved", rule: "type-hint", target: "vegzes" },
  },
  {
    name: "the printed type on a capitalised stored type",
    reference: {
      hints: { decisionType: CITATION_DECISION_TYPE_HINT.JUDGMENT },
    },
    holders: [
      { name: "judgment", decisionType: "Rozsudek" },
      { decisionType: usneseni },
    ],
    expect: { status: "resolved", rule: "type-hint", target: "judgment" },
  },
  {
    name: "the printed type on two holders withholds the one-file rule",
    reference: { hints: { decisionType: CITATION_DECISION_TYPE_HINT.ORDER } },
    holders: [
      { court: US, decisionType: nalez },
      { court: US, decisionType: usneseni },
      { court: US, decisionType: usneseni },
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "the printed court on one holder",
    reference: {
      hints: {
        court: "Krajského soudu v Brně",
        decisionType: CITATION_DECISION_TYPE_HINT.JUDGMENT,
      },
    },
    holders: [
      { name: "brno", court: "Krajský soud v Brně" },
      { court: "Krajský soud v Ostravě" },
    ],
    expect: { status: "resolved", rule: "court-hint", target: "brno" },
  },
  {
    name: "a type hint that singles out a holder outranks the court",
    reference: {
      hints: {
        court: "Krajského soudu v Brně",
        decisionType: CITATION_DECISION_TYPE_HINT.ORDER,
      },
    },
    holders: [
      { court: "Krajský soud v Brně", decisionType: "rozsudek" },
      {
        name: "order",
        court: "Krajský soud v Ostravě",
        decisionType: usneseni,
      },
    ],
    expect: { status: "resolved", rule: "type-hint", target: "order" },
  },
  {
    name: "one file, one merits decision",
    holders: [
      { name: "merits", court: US, decisionType: nalez },
      { court: US, decisionType: usneseni },
      { court: US, decisionType: "uznesenie" },
    ],
    expect: { status: "resolved", rule: "one-file-merits", target: "merits" },
  },
  {
    name: "one merits decision across two courts",
    holders: [
      { court: US, decisionType: nalez },
      { court: NS, decisionType: usneseni },
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "one merits decision beside an untyped holder",
    holders: [
      { court: US, decisionType: nalez },
      { court: US, decisionType: null },
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "a file one short of the cap",
    holders: [
      { name: "merits", court: US, decisionType: nalez },
      ...Array.from({ length: CITATION_CANDIDATE_SCAN_CAP - 2 }, () => ({
        court: US,
        decisionType: usneseni,
      })),
    ],
    expect: { status: "resolved", rule: "one-file-merits", target: "merits" },
  },
  {
    name: "a file at the cap",
    holders: [
      { court: US, decisionType: nalez },
      ...Array.from({ length: CITATION_CANDIDATE_SCAN_CAP - 1 }, () => ({
        court: US,
        decisionType: usneseni,
      })),
    ],
    expect: { status: "ambiguous" },
  },
  {
    name: "a file past the cap, with a date only one holder carries",
    reference: { hints: { decisionDate: "2018-08-08" } },
    holders: [
      { decisionDate: "2018-08-08" },
      ...Array.from({ length: CITATION_CANDIDATE_SCAN_CAP }, () => ({})),
    ],
    expect: { status: "ambiguous" },
  },
];

type Outcome = {
  status: CitationResolutionStatus;
  target: SafeId<"caseLawDecision"> | null;
  rule: string | null;
};

const PENDING: Outcome = {
  status: CITATION_RESOLUTION_STATUS.PENDING,
  target: null,
  rule: null,
};

/** One case written out: the decisions' ids by name, and the reference. */
type Written = {
  citingId: SafeId<"caseLawDecision">;
  names: Map<string, string>;
  reference: StoredReference & Pick<DecisionReference, "citationKey">;
};

const writeCase = async (
  db: Db,
  { citing = {}, docket, reference = {}, holders }: Case,
  index: number,
): Promise<Written> => {
  const key =
    citationFixtureKeyOf(docket ?? `k${String(index)}/2020`) ??
    panic("The resolution fixture requires a docket key");
  const citingId = createSafeId<"caseLawDecision">();
  const names = new Map<string, string>();
  await db.insert(caseLawDecisions).values({
    id: citingId,
    sourceId,
    sourceDocumentId: citingId,
    slug: citingId,
    caseNumber: `citing ${String(index)}`,
    citationKey: citing.holdsKey === true ? key : `citing/${String(index)}`,
    court: NS,
    country: citing.country ?? "CZE",
    language: citing.language ?? "cs",
    decisionDate:
      citing.decisionDate === undefined ? "2021-01-01" : citing.decisionDate,
    languageGroupKey: citingId,
    fulltext: "text",
  });
  for (const holder of holders) {
    const id = createSafeId<"caseLawDecision">();
    if (holder.name !== undefined) {
      names.set(id, holder.name);
    }
    // Stored as the docket the case cites, keyed as ingestion keys it, so a
    // grammar reads its file as it reads a written row's.
    const caseNumber = holder.caseNumber ?? docket ?? key;
    const country = holder.country ?? "CZE";
    await db.insert(caseLawDecisions).values({
      id,
      ...(holder.retypedSourceParser === undefined
        ? { sourceId }
        : {
            sourceId: retypedSourceId,
            parserVersion: {
              unstamped: null,
              "before-retype": RETYPE.sinceParserVersion - 1,
              "since-retype": RETYPE.sinceParserVersion,
            }[holder.retypedSourceParser],
          }),
      sourceDocumentId: id,
      slug: id,
      caseNumber,
      citationKey: holder.citationKey === undefined ? key : holder.citationKey,
      docketFamilyKey: docketFamilyKeyOf(caseNumber, country),
      sheetNumber: holder.sheetNumber ?? null,
      metadata: holder.metadata ?? {},
      court: holder.court ?? NS,
      country,
      language: holder.language ?? "cs",
      decisionDate:
        holder.decisionDate === undefined ? "2019-01-01" : holder.decisionDate,
      decisionType:
        holder.decisionType === undefined ? "rozsudek" : holder.decisionType,
      ecli: holder.ecli ?? null,
      // A group is read whole, so no two cases may share one.
      languageGroupKey:
        holder.group === undefined ? id : `${holder.group}/${String(index)}`,
      ...(holder.removed === true
        ? { fulltext: null, redactedAt: new Date("2026-11-02T10:00:00.000Z") }
        : { fulltext: "text" }),
    });
    if (holder.identifiers !== undefined) {
      await db.insert(caseLawDecisionIdentifiers).values(
        holder.identifiers.map((identifier) => {
          const normalizedValue = identifier.normalizedValue.replace(
            "$key",
            () => key,
          );
          return {
            decisionId: id,
            type: identifier.type,
            value: normalizedValue,
            normalizedValue,
          };
        }),
      );
    }
  }
  return {
    citingId,
    names,
    reference: {
      citationKey:
        reference.citationKey === undefined
          ? key
          : citationFixtureKeyOf(reference.citationKey),
      identifierType:
        reference.identifierType === undefined
          ? DECISION_IDENTIFIER_TYPES.CASE_NUMBER
          : reference.identifierType,
      normalizedValue:
        reference.normalizedValue === undefined
          ? key
          : reference.normalizedValue,
      hints: {
        court: null,
        courtCountry: null,
        decisionType: null,
        sheetNumber: null,
        decisionDate: null,
        ...reference.hints,
      },
    },
  };
};

const readCiting = async (db: Db, citingId: SafeId<"caseLawDecision">) => {
  const [row] = await db
    .select({
      country: caseLawDecisions.country,
      decisionDate: caseLawDecisions.decisionDate,
      language: caseLawDecisions.language,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, citingId));
  if (row === undefined) {
    throw new TypeError("expected the citing decision");
  }
  return row;
};

const outcomeOf = (resolution: ReferenceResolution | null): Outcome => {
  if (resolution === null) {
    return PENDING;
  }
  return resolution.status === CITATION_RESOLUTION_STATUS.RESOLVED
    ? {
        status: resolution.status,
        target: resolution.decisionId,
        rule: resolution.rule,
      }
    : { status: resolution.status, target: null, rule: null };
};

const openMatrix = async (
  matrix: Matrix,
  decisionTypeCollation: string | null,
): Promise<void> => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  if (decisionTypeCollation !== null) {
    await rebuildTestPublicLawViews(client, async () => {
      await db.execute(
        sql.raw(
          `ALTER TABLE case_law_decisions ALTER COLUMN decision_type TYPE varchar(128) COLLATE "${decisionTypeCollation}"`,
        ),
      );
    });
  }
  await db.insert(caseLawSources).values([
    {
      id: sourceId,
      adapterKey: "reference-resolution-parity",
      name: "reference resolution parity",
    },
    { id: retypedSourceId, adapterKey: RETYPE.adapterKey, name: "retyped" },
  ]);
  matrix.client = client;
  matrix.db = db;
};

/** How the column's collation folds a stored type, as the suite declares it. */
const foldTo = async (
  db: Db,
  stored: string,
): Promise<{ collation: unknown; folded: unknown }> => {
  const column = (
    await db.execute(sql`
      SELECT collation_name
        FROM information_schema.columns
       WHERE table_name = 'case_law_decisions'
         AND column_name = 'decision_type'
    `)
  ).rows.at(0);
  const collation = isRecord(column) ? column["collation_name"] : undefined;
  const folded = (
    await db.execute(
      typeof collation === "string"
        ? sql`SELECT lower(${stored}::varchar COLLATE ${sql.identifier(collation)}) AS folded`
        : sql`SELECT lower(${stored}::varchar) AS folded`,
    )
  ).rows.at(0);
  return {
    collation: collation ?? null,
    folded: isRecord(folded) ? folded["folded"] : undefined,
  };
};

const expectOneOutcome = async (
  db: Db,
  testCase: Case,
  index: number,
): Promise<void> => {
  const { citingId, names, reference } = await writeCase(db, testCase, index);
  const unwritten = {
    id: createSafeId<"caseLawCitation">(),
    citationKey: reference.citationKey,
    identifierType: reference.identifierType,
    normalizedIdentifierValue: reference.normalizedValue,
    citedDecisionTypeHint: reference.hints.decisionType,
    citedCourtHint: reference.hints.court,
    citedCourtCountry: reference.hints.courtCountry,
    citedSheetNumber: reference.hints.sheetNumber,
    citedDecisionDate: reference.hints.decisionDate,
  };

  const classified = (
    await runCitationGraphTransaction(db.transaction.bind(db), async (tx) =>
      classifyCitationsBeforeWrite(tx, {
        citingDecisionId: citingId,
        citations: [unwritten],
      }),
    )
  ).get(unwritten.id);

  await db.insert(caseLawCitations).values({
    ...unwritten,
    citingDecisionId: citingId,
    citationText: reference.citationKey ?? "unkeyed",
  });
  const counts = await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) => resolveCitationsForDecision(tx, citingId),
  );
  const [walked] = await db
    .select({
      status: caseLawCitations.resolutionStatus,
      target: caseLawCitations.citedDecisionId,
      rule: caseLawCitations.resolutionRuleId,
    })
    .from(caseLawCitations)
    .where(eq(caseLawCitations.id, unwritten.id));

  const citing = await readCiting(db, citingId);
  const stated = resolveDecisionReference({
    citing: {
      decisionId: citingId,
      jurisdiction: citing.country,
      decisionDate: citing.decisionDate,
      language: citing.language,
    },
    reference,
    holders: await readReferenceHolders(db, reference),
  });

  const fromHolders = outcomeOf(stated);
  expect(
    classified === undefined
      ? PENDING
      : {
          status: classified.resolutionStatus,
          target: classified.citedDecisionId,
          rule: classified.resolutionRuleId,
        },
  ).toEqual(fromHolders);
  expect(walked).toEqual(fromHolders);
  expect(counts.jurisdictionBlocked).toBe(
    stated?.status === CITATION_RESOLUTION_STATUS.UNMATCHED &&
      stated.jurisdictionBlocked
      ? 1
      : 0,
  );

  // The declared outcome, so agreement on a wrong answer still fails.
  const expected = testCase.expect;
  expect(fromHolders.status).toBe(expected.status);
  if (expected.status === CITATION_RESOLUTION_STATUS.RESOLVED) {
    expect(fromHolders.rule).toBe(expected.rule);
    expect(names.get(fromHolders.target ?? "")).toBe(expected.target);
  }
  if (expected.status === CITATION_RESOLUTION_STATUS.UNMATCHED) {
    expect(counts.jurisdictionBlocked).toBe(expected.blocked ? 1 : 0);
  }
};

/**
 * Every declared type spelling, stored in capitals, against its own family's
 * hint beside a holder of another family. Whether the type rule can use it
 * depends on how the column's collation folds the capitals, which is the
 * database's decision: both statements must take it from there.
 */
const capitalisedTypeCases = (fold: (stored: string) => string): Case[] =>
  CITATION_DECISION_TYPE_HINTS.flatMap((hint) =>
    CITATION_DECISION_TYPE_HINT_FAMILIES[hint]
      .filter((spelling) => spelling.toUpperCase() !== spelling)
      .map((spelling): Case => {
        const stored = spelling.toUpperCase();
        return {
          name: `${stored} against the ${hint} hint`,
          reference: { hints: { decisionType: hint } },
          holders: [
            { name: "capitalised", decisionType: stored },
            {
              decisionType:
                hint === CITATION_DECISION_TYPE_HINT.JUDGMENT
                  ? usneseni
                  : "rozsudek",
            },
          ],
          expect:
            fold(stored) === spelling
              ? {
                  status: CITATION_RESOLUTION_STATUS.RESOLVED,
                  rule: CITATION_RESOLUTION_RULE.TYPE_HINT,
                  target: "capitalised",
                }
              : { status: CITATION_RESOLUTION_STATUS.AMBIGUOUS },
        };
      }),
  );

/** A collation that folds only ASCII letters, as `"C"` does. */
const asciiFold = (stored: string): string =>
  stored.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());

describe("under the column's default collation", () => {
  const matrix: Matrix = {};
  beforeAll(async () => {
    await openMatrix(matrix, null);
  }, 120_000);
  afterAll(async () => {
    await matrix.client?.close();
  });

  test("the collation folds accented capitals", async () => {
    expect(await foldTo(dbOf(matrix), "NÁLEZ")).toEqual({
      collation: null,
      folded: nalez,
    });
  });

  for (const [index, testCase] of [
    ...cases,
    ...capitalisedTypeCases((stored) => stored.toLowerCase()),
  ].entries()) {
    test(`one outcome from SQL and from holders: ${testCase.name}`, async () => {
      await expectOneOutcome(dbOf(matrix), testCase, index);
    });
  }
});

describe('under the "C" collation', () => {
  const matrix: Matrix = {};
  beforeAll(async () => {
    await openMatrix(matrix, "C");
  }, 120_000);
  afterAll(async () => {
    await matrix.client?.close();
  });

  test("the collation leaves accented capitals as they are", async () => {
    // The fault boundary: a JavaScript fold would read `nález` here.
    expect(await foldTo(dbOf(matrix), "NÁLEZ")).toEqual({
      collation: "C",
      folded: "nÁlez",
    });
    expect(await foldTo(dbOf(matrix), "ÍTÉLET")).toEqual({
      collation: "C",
      folded: "ÍtÉlet",
    });
  });

  for (const [index, testCase] of capitalisedTypeCases(asciiFold).entries()) {
    test(`one outcome from SQL and from holders: ${testCase.name}`, async () => {
      await expectOneOutcome(dbOf(matrix), testCase, index);
    });
  }

  test("the capitalised cases reach both outcomes", () => {
    expect(
      new Set(
        capitalisedTypeCases(asciiFold).map(({ expect: { status } }) => status),
      ),
    ).toEqual(
      new Set([
        CITATION_RESOLUTION_STATUS.RESOLVED,
        CITATION_RESOLUTION_STATUS.AMBIGUOUS,
      ]),
    );
  });
});

test("the matrix declares every rule and every outcome", () => {
  // Each case above asserts its declared outcome, so what is declared here is
  // what the matrix exercises.
  const declared = new Set(
    cases.map(({ expect: expected }) => {
      switch (expected.status) {
        case CITATION_RESOLUTION_STATUS.RESOLVED:
          return expected.rule;
        case CITATION_RESOLUTION_STATUS.UNMATCHED:
          return expected.blocked ? "unmatched, blocked" : "unmatched";
        case CITATION_RESOLUTION_STATUS.AMBIGUOUS:
        case CITATION_RESOLUTION_STATUS.PENDING:
          return expected.status;
        default: {
          expected satisfies never;
          return panic("Unhandled expected outcome");
        }
      }
    }),
  );
  expect<string[]>([...declared].toSorted()).toEqual(
    [
      ...CITATION_RESOLUTION_RULES,
      CITATION_RESOLUTION_STATUS.AMBIGUOUS,
      CITATION_RESOLUTION_STATUS.PENDING,
      "unmatched",
      "unmatched, blocked",
    ].toSorted(),
  );
});
