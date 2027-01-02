// parser-output-unchanged: [case-law-citations] Italian Constitutional Court citation extraction is gated on the it-constitutional source key; all other sources are unchanged.
// parser-output-unchanged: [case-law-citations] Only matter text opts into occurrence spans before decision-level deduplication.
// parser-output-unchanged: [case-law-reviews] The decision section path retains its original patterns and aggregation.
// parser-output-unchanged: [case-law-citations] Appending identifiers individually preserves their order before normalization.
// parser-output-unchanged: [case-law-citations] Single-edition documents retain the same citation scopes, scan order and annotations.
// parser-output-unchanged: [case-law-reviews] Review extraction reads the same primary sections.
// parser-output-unchanged: [case-law-citations] only publisher record references are exempt from self-citation; no existing decision carries one.
// parser-output-unchanged: [case-law-reviews] the added publisher record type has no effect on review extraction.
// parser-output-unchanged: existing typed identifier sets already fit the old cap, and legacy metadata aliases retain their historical limit.
// parser-output-unchanged: only USA case-number identifier keys use the new docket prefix.
// parser-output-unchanged: [case-law-reviews] a competition authority decision number is cited as a reference number; reviews read only CZE dockets.
import { panic, Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  DECISION_DASH_CLASS_SOURCE,
  DECISION_DOCKET_GRAMMARS,
  PL_ADMINISTRATIVE_PRE_REFORM_RESOLUTION_SOURCE,
  PL_ADMINISTRATIVE_SEATED_DOCKET_SOURCE,
  PL_ADMINISTRATIVE_SEATLESS_DOCKET_SOURCE,
  PL_AUTHORITY_FILE_NUMBER_SOURCE,
  PL_KIO_DOCKET_SOURCE,
  PL_TK_DISTINCTIVE_DOCKET_SOURCE,
  PL_TK_DOCKET_SOURCE,
  PL_UOKIK_CITED_DECISION_NUMBER_SOURCE,
  polishAdministrativeDocketOf,
  polishConstitutionalDocketKey,
  polishKioDocketKey,
} from "@stll/api-contract/decision-docket-grammar";
import {
  CZ_NSS_REPORTER_SOURCE,
  czechConstitutionalDesignation,
  decisionReporterGrammarForJurisdiction,
} from "@stll/api-contract/decision-reporter-grammar";
import {
  canonicalUsReporterCitation,
  readsUsReporterCitations,
} from "@stll/api-contract/us-reporter-citation";
import type { CitationOpinionScope } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  ADAPTER_KEYS,
  type AdapterKey,
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
} from "@stll/case-law-ingestion-core/parser-registry.gen";
import {
  type CitationScopeIndex,
  type CitationScopesRejectedError,
  indexCitationScopes,
} from "@stll/case-law-parsers/citation-scopes";
import { extractItalianConstitutionalCitations } from "@stll/case-law-parsers/it-constitutional-citations";
import { pushEach } from "@stll/collections";
import {
  CZ_FILE_NUMBER_PREFIX_SOURCE,
  stripCitationPrefix,
} from "@stll/legal-ast/citation-prefix";
import {
  docketIdentifierSpellings,
  normalizeUsDocketKeys,
  readCaseNumberList,
} from "@stll/legal-ast/decision-docket-list";
import {
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
  isCitableDecisionIdentifier,
  isDecisionIdentifier,
  normalizeStructuredDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import type {
  DecisionIdentifier,
  DecisionIdentifiers,
  DecisionIdentifierType,
  DecisionPrimaryReferenceType,
} from "@stll/legal-ast/decision-identifier";
import {
  CitationDocument,
  type DocumentAst,
} from "@stll/legal-ast/document-ast";
import { normalizeUnicode } from "@stll/text-normalize";

import { detectCitationSheetNumber } from "@/api/handlers/case-law/citation-sheet-number";
import { readCjeuCitationGroups } from "@/api/handlers/case-law/ingestion/cjeu-citation-groups";
import { extractUsCitations } from "@/api/handlers/case-law/ingestion/us-citation-occurrences";
import type {
  UsCitationDiagnostics,
  UsCitationOccurrence,
  UsCitationRejection,
  UsCitedDecision,
} from "@/api/handlers/case-law/ingestion/us-citation-occurrences";
import type { CitationCourtCountry } from "@/api/lib/case-law/citation-court-country";
import {
  detectCitationCourtCountry,
  detectCitationCourtHint,
} from "@/api/lib/case-law/citation-court-hint";
import { detectCitationDecisionDate } from "@/api/lib/case-law/citation-decision-date";
import {
  type CitationDecisionTypeHint,
  detectCitationDecisionTypeHint,
} from "@/api/lib/case-law/citation-decision-type-hint";
import {
  boundedCitationKey,
  fitsCitationStorageField,
} from "@/api/lib/case-law/citation-storage-bounds";
import {
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import { decisionIdentifiersFromPersistedMetadata } from "@/api/lib/legal-search/decision-identifier-metadata";
import {
  DEFAULT_PRIMARY_REFERENCE_TYPE,
  primaryDecisionIdentifier,
  primaryReferenceIsDocket,
} from "@/api/lib/legal-search/decision-primary-reference";
import { logger } from "@/api/lib/observability/logger";

/**
 * Extracted citation reference found in decision text.
 */
export type ExtractedCitation = {
  /** The raw citation text as found in the source. */
  citationText: string;
  /** Section index where the citation was found. */
  sectionIndex: number | null;
  /**
   * The decision-type word the text introduced the number with, when one
   * binds to it; see `citation-decision-type-hint.ts`. Null is "the text did
   * not say", never "unknown type".
   */
  citedDecisionTypeHint: CitationDecisionTypeHint | null;
  identifierType: DecisionIdentifierType;
  /**
   * The spelling the identity is read from. A docket printed beside its
   * collection number keeps the docket as its identity; see
   * `mergeCollectionCitations`.
   */
  identifierValue: string;
  /**
   * The court phrase the text introduced the number with, verbatim, when
   * the sentence takes the standard form; see `citation-court-hint.ts`.
   * Null is "the text did not say", and also what two occurrences naming
   * different courts collapse to.
   */
  citedCourtHint: string | null;
  /**
   * The state the text marked that court as belonging to ("Najvyššieho súdu
   * Českej republiky"); see `detectCitationCourtCountry`. Null is "the text
   * did not say", and also what two occurrences marking different states
   * collapse to.
   */
  citedCourtCountry: CitationCourtCountry | null;
  /**
   * The sheet the text names the decision on, when it prints one; see
   * `citation-sheet-number.ts`. Null is "the text did not say", and also
   * what two occurrences naming different sheets of one file collapse to.
   */
  citedSheetNumber: string | null;
  /**
   * The decision date the sentence names, as `YYYY-MM-DD`; see
   * `citation-decision-date.ts`. Same rule for a conflict: one docket dated
   * two ways in one text names two decisions, and a single hint would pick
   * one of them by occurrence order.
   */
  citedDecisionDate: string | null;
  /**
   * Further identities the text printed for the same decision beside the
   * primary one (a parallel reporter citation), never a pin. Absent where the
   * text names the decision once.
   */
  parallelIdentifiers?: readonly DecisionIdentifier[] | undefined;
};

/**
 * Patterns for recognizing case law citations in Czech, Slovak, Polish,
 * Hungarian and CJEU decision texts. Covers common reference formats used
 * in judicial practice.
 *
 * Based on analysis of 770K citation instances in the CzCDC corpus
 * (Harasta, Masaryk University), cross-checked against the SAOS public
 * API for Polish case law.
 *
 * Deliberately out of scope (precision trade-offs, revisit with evidence):
 *  - Slovak "Spr"/"Spr." court-administration agenda numbers: these are
 *    docket numbers for the court's own administration, not adjudication,
 *    so they are not case law citations.
 *  - "NNNEX" bailiff/exekútor numbers without a court-registry token:
 *    executor files, not court decisions.
 *  - Bare single-letter Polish Constitutional Tribunal symbols (K, P, U)
 *    with no "sygn." anchor anywhere nearby: too collision-prone against
 *    ordinary prose and ordinary district-court registries; SAOS-quantified.
 *  - Bare, unanchored pre-1989 CJEU numbers (no trailing ECLI suffix):
 *    collide with directive numbers ("65/65/EEC") and report numbers
 *    ("1/96").
 *  - CJEU numbers with no hyphen at all ("C679/18"): collide with the
 *    Czech civil "C" registry ("21 C 1234/2020"). The hyphen may be
 *    spaced ("C- 303/20", "C -679/18") but must be present.
 *  - Slovak "R NN/YYYY" reporter citations: needs proximity anchoring to
 *    the citing court to avoid collisions; future work.
 *  - Hungarian dockets without the document number ("Pfv.20.123/2019."):
 *    the corpus keys a Hungarian decision by the document, so a file-level
 *    reference has nothing to resolve to, and the trailing "/N" is also what
 *    keeps the shape apart from prose.
 *  - Pre-2012 Hungarian collegium statements cited by bare number ("PK 32.",
 *    "GK 34."): no year, so the number names nothing outside its series.
 */

/**
 * Every dash a citation may separate a docket's parts with: the grammars'
 * own class, plus the soft hyphen (U+00AD) a PDF-to-text pass leaves behind
 * at a line-wrap boundary, invisible when rendered.
 *
 * Written once because it appears in three patterns, in the sheet-number
 * reader, and in the dedup key's folding. A hand-copied class is how one dash spelling silently stops
 * matching in one of them: the publications office typesets CJEU numbers
 * with U+2011, and a Czech court typesets the sheet separator in
 * `8 As 287/2020-33` with U+2011 as readily as with an ASCII hyphen.
 */
const CITATION_DASH_CLASS = `${DECISION_DASH_CLASS_SOURCE}\u00AD`;

// Shared body for Czech/Slovak numeric-first case numbers: chamber
// number, registry letters (diacritics included, e.g. Slovak "Sžf"),
// then docket number and year. Real filings mix separator conventions
// inconsistently -- attached ("5Cdo/260/2008"), fully spaced
// ("21 Cdo 1234/2020", "33 Cb/209/2010"), or attached-then-spaced
// ("10C 84/97", two-digit year) all name the same kind of case number.
// Each gap is a bounded whitespace/slash run (not a single optional
// character), so a double space or a CRLF line-wrap ("21\r\nCdo") still
// matches; the bound keeps the pattern resolving in one pass with no
// repeated alternation to backtrack through. `canonicalizeDedupKey`
// collapses the resulting spelling variance to one dedup key.
const CASE_NUMBER_BODY = String.raw`(?<caseNumber>\d{1,3}\s{0,3}\p{L}{1,6}[\s/]{1,3}\d{1,6}\/\d{2,4})(?!\d)`;

// Same shape, but the docket number may join a second consolidated
// docket that shares the trailing year: courts consolidating appeals
// into one ruling cite both numbers together under a single registry,
// e.g. "č. j. 27 Co 116, 119/2007-94" (appeals 116 and 119, both /2007),
// "36 Co 52,53/2023" (no space after the comma), or "36 Co 52/53/2023"
// (slash instead of comma). `canonicalizeDedupKey` folds every join
// spelling to one canonical key.
const CASE_NUMBER_BODY_COMMA = String.raw`(?<caseNumber>\d{1,3}\s{0,3}\p{L}{1,6}[\s/]{1,3}\d{1,6}(?:[,/]\s{0,3}\d{1,6})?\/\d{2,4})(?!\d)`;

// The Constitutional Court's mark, in either Unicode normalization form.
// Publishers serve "Ú" precomposed (U+00DA) and decomposed (U+0055 U+0301)
// alike, and nothing normalizes a decision's text on the way in: the AST's
// raw axis is what reader anchors index, so it stays verbatim, combining
// marks included. A plain `[ÚU]S` class reads the decomposed spelling as a
// bare "U" followed by a mark and matches nothing, dropping every
// Constitutional Court citation in the document. The mark-free "US" spelling
// (a dropped diacritic, likely an encoding fallback) is the same class.
const US_MARK_SOURCE = String.raw`[ÚU]\p{Mn}*S`;

export const CZECH_REPORTER_CITATION_SOURCE = String.raw`(?:${CZ_NSS_REPORTER_SOURCE}|[čc]\.\s*\d{1,5}\/\d{4}\s+Sb\.\s*(?:rozh\.\s*(?:tr|obč|ob)\.?|NS(?![\p{L}\d])))`;

const CZECH_REPORTER_CITATION_RE = new RegExp(
  `^${CZECH_REPORTER_CITATION_SOURCE}$`,
  "iu",
);

/**
 * A Constitutional Court ruling by the number it was published under in the
 * Sbírka zákonů: `234/2002 Sb.`. Acts share the series, so the number alone
 * names an act as readily as a ruling; the extraction pattern below only
 * reads it after the ruling itself is named, and a bare number stored as a
 * citation's text is therefore always a ruling.
 */
const CZ_US_GAZETTE_SOURCE = String.raw`\d{1,4}\/\d{4}\s+Sb\.`;

/**
 * What may introduce a ruling's gazette number: a form of "nález", then only
 * the words that describe that ruling (the court, the plenum, the date, the
 * docket, "vyhlášený pod") before `č.`. Any other word between them, "zákona"
 * above all, ends the context, so `nálezu … ve věci zákona č. 82/1998 Sb.`
 * stays an act.
 */
const CZ_US_GAZETTE_LEAD_SOURCE = String.raw`(?<!\p{L})[Nn]ález(?:u|em|y|ů|ům|ech)?(?:\s+pléna|\s+(?:Ústavního\s+soudu|${US_MARK_SOURCE})|\s+ze\s+dne\s+\d{1,2}\.\s*(?:\d{1,2}\.|\p{L}{3,9})\s*\d{4}|,?\s+sp\.\s*zn\.\s*(?:Pl|[IVX]{1,4})\.?\s*${US_MARK_SOURCE}(?:\s*[${DECISION_DASH_CLASS_SOURCE}]\s*st\.)?\s*\d{1,5}\/\d{2,4}|,?\s+(?:(?:který|jenž)\s+)?(?:byl\s+)?(?:vyhlášen|publikov[aá]n|uveřejněn)\p{L}{0,3}(?:\s+ve\s+Sbírce\s+zákonů)?\s+pod){0,6},?\s+[čc]\.\s*`;

/**
 * The Constitutional Court's own reporter, the Sbírka nálezů a usnesení, in
 * the form the court cites it: `N 53/26 SbNU 73` is nález 53 of volume 26,
 * printed on page 73 (`U` for an usnesení).
 */
export const CZ_US_REPORT_SOURCE = String.raw`(?<![\p{L}\p{N}])[NU]\s?\d{1,4}\/\d{1,3}\s+SbNU(?:\s+\d{1,4})?(?![\p{L}\p{N}])`;

/**
 * The same entry in the older spelled-out form, where the kind is written as
 * a word: `Sbírka nálezů a usnesení Ústavního soudu, svazek 7, nález č. 13`.
 * The form that leaves the kind to the reader (`sv. 33, pod č. 67`) is not
 * read: the number alone does not say which of the volume's two series it
 * counts in.
 */
const CZ_US_REPORT_VOLUME_SOURCE = String.raw`(?:Sbír(?:ka|ky|ce|ku)\s+nálezů\s+a\s+usnesení(?:\s+(?:Ústavního\s+soudu|${US_MARK_SOURCE}))?\s*,?\s*)?(?:svaz(?:ek|ku)|sv\.)\s*\d{1,3}\s*,\s*(?:nález|usnesení)\s+[čc]\.\s*\d{1,4}(?!\d)`;

/**
 * Reporter identifiers for a Constitutional Court ruling, read from the
 * parallel citations its publisher lists beside it (`234/2002 Sb.`,
 * `N 53/26 SbNU 73`), one or several to a value. A part that is neither form
 * is left out rather than stored under a type it does not have.
 */
export const czechConstitutionalIdentifiersFromParallelCitations = (
  values: readonly string[],
): DecisionIdentifier[] => {
  const seen = new Set<string>();
  return values
    .flatMap((value) => value.split(/[\n;]|,(?=\s)/u))
    .map((part) => part.trim())
    .flatMap((part) => {
      const designation = czechConstitutionalDesignation(part);
      const identifier = {
        type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        value: part,
      } as const;
      if (
        designation === null ||
        seen.has(designation) ||
        !isDecisionIdentifier(identifier)
      ) {
        return [];
      }
      seen.add(designation);
      return [identifier];
    });
};

/**
 * Where the Constitutional Court adapter stores a ruling's parallel
 * citations: the document page's combined field, and the record card's two
 * cells, each a string or, when the court repeats the cell, a list.
 */
const CZ_US_PARALLEL_CITATION_METADATA_KEYS = [
  "parallelQuotation",
  "parallelCitationLaws",
  "parallelCitationReports",
] as const;

const czechConstitutionalParallelCitations = (
  metadata: Record<string, unknown>,
): string[] =>
  CZ_US_PARALLEL_CITATION_METADATA_KEYS.flatMap((key) => {
    const value: unknown = metadata[key];
    if (typeof value === "string") {
      return [value];
    }
    const values: unknown[] = Array.isArray(value) ? value : [];
    return values.filter((item) => typeof item === "string");
  });

/**
 * A Hungarian court docket as the courts print it: an optional Arabic panel
 * number, the registry letters with their dot, an optional Roman panel
 * numeral, the register number (typeset with a thousands dot by the courts,
 * without it by the publisher's listing), the filing year, and the document
 * number within the file: `Pfv.III.20.123/2019/5`, `5.Gf.40.014/2023/15`,
 * `Pfv. 20.187/2017/12`, `Mfv.10043/2022/5`.
 *
 * The dot after the registry and the `/year/document` tail are what no
 * Czech, Slovak, Polish or CJEU number has: those courts put a space or a
 * slash between registry and number and end on the year or on a dash-joined
 * sheet. The registry is title-case, which keeps out an all-caps agency
 * acronym and the `GK.34` collegium series the listing also carries.
 */
const HU_DOCKET_SOURCE = String.raw`(?:\d{1,3}\.\s?)?\p{Lu}\p{Ll}{0,4}\.\s?(?:[IVXLC]{1,5}\.\s?)?(?:\d{1,3}\.\d{3}|\d{1,6})\/\d{4}\/\d{1,4}`;

/**
 * The same docket read for its parts, over a string that is only a docket.
 * Case-insensitive because it also reads stored case numbers and keys, which
 * are lowercased.
 */
const HU_DOCKET_PARTS_RE =
  /^(?:\d{1,3}\.\s?)?(?<registry>\p{L}{1,5})\.\s?(?:[IVXLC]{1,5}\.\s?)?(?<register>\d{1,3}\.\d{3}|\d{1,6})\/(?<year>\d{4})\/(?<document>\d{1,4})\.?$/iu;

/**
 * The official date a Hungarian designation may carry after its number, the
 * month in Roman numerals: `(V. 30.)`, `(II.27.)`.
 */
const HU_DESIGNATION_DATE_SOURCE = String.raw`(?:\([IVX]{1,4}\.\s?\d{1,2}\.\s?\)\s?)?`;

/**
 * Hungarian published-decision series: Bírósági Határozatok (`BH 2019.123.`),
 * the elvi határozatok and döntések (`EBH 2018.G.3.`, `EBD 2016.M.12.`), the
 * Bírósági Döntések Tára (`BDT 2019.4012.`), the Közigazgatási és Gazdasági
 * Döntvénytár (`KGD 2020.15.`) and Ítélőtáblai Határozatok (`ÍH 2018.45.`).
 * An issue number or a legal-area letter may sit between the year and the
 * entry (`BH 2020.7.201`). The listing stores EBH and EBD entries as case
 * numbers, dotted, with or without a closing dot (`EBH.2018.K.17.`,
 * `EBH.2015.K.38`), and once with a doubled dot (`EBH..2013.K.32.`).
 */
const HU_REPORTER_CITATION_SOURCE = String.raw`(?<![\p{L}\d])(?:EBH|EBD|BDT|KGD|BH|ÍH)[\s.]{0,2}\d{4}\.\s?(?:(?:[A-Z]|\d{1,2})\.\s?)?\d{1,5}(?!\d)`;

/** The same entry read for its parts; case-insensitive so a key reads back. */
const HU_REPORTER_PARTS_RE =
  /^(?<series>EBH|EBD|BDT|KGD|BH|ÍH)[\s.]{0,2}(?<year>\d{4})\.\s?(?:(?<part>[A-Z]|\d{1,2})\.\s?)?(?<entry>\d{1,5})\.?$/iu;

/**
 * The fields a Kúria uniformity decision is issued in, by the word the long
 * form uses and the abbreviation the short form uses. The hyphenated field is
 * keyed on its ASCII-hyphen spelling; the key is read after dashes are folded,
 * with the same class the pattern accepts, so every field the pattern reads
 * has an entry here.
 */
const HU_UNIFORMITY_FIELDS = {
  polgári: "PJE",
  büntető: "BJE",
  közigazgatási: "KJE",
  munkaügyi: "MJE",
  gazdasági: "GJE",
  "közigazgatási-munkaügyi": "KMJE",
} as const satisfies Record<string, string>;

const HU_UNIFORMITY_ABBREVIATION_SOURCE = String.raw`KMPJE|KMJE|KPJE|PJE|BJE|KJE|MJE|GJE`;

/**
 * A uniformity decision (jogegységi határozat), short or long:
 * `1/2019. PJE`, `2/2020. KMPJE`, `4/2021. Polgári jogegységi határozat`.
 * The number is only unique within its field, so a long form that names no
 * field ("a jogegységi határozat") is not a citation.
 */
const HU_UNIFORMITY_SOURCE = String.raw`(?<![\p{L}\d\/.])(?<number>\d{1,3})\/(?<year>\d{4})\.\s?${HU_DESIGNATION_DATE_SOURCE}(?:(?<abbreviation>${HU_UNIFORMITY_ABBREVIATION_SOURCE})(?!\p{L})|(?<field>[Kk]özigazgatási[${DECISION_DASH_CLASS_SOURCE}][Mm]unkaügyi|[Pp]olgári|[Bb]üntető|[Kk]özigazgatási|[Mm]unkaügyi|[Gg]azdasági)\s+jogegységi\s+határozat)`;

/** The same decision with the series first: `PJE 4/2021`. */
const HU_UNIFORMITY_SERIES_FIRST_SOURCE = String.raw`(?<![\p{L}\d])(?<abbreviation>${HU_UNIFORMITY_ABBREVIATION_SOURCE})\s+(?<number>\d{1,3})\/(?<year>\d{4})(?!\d)`;

const HU_OPINION_COLLEGIUM_SOURCE = String.raw`KMK|KJK|PK|GK|BK|MK|KK`;

/** A collegium opinion (kollégiumi vélemény): `1/2014. PK vélemény`. */
const HU_OPINION_SOURCE = String.raw`(?<![\p{L}\d\/.])(?<number>\d{1,3})\/(?<year>\d{4})\.\s?${HU_DESIGNATION_DATE_SOURCE}(?<collegium>${HU_OPINION_COLLEGIUM_SOURCE})\s+vélemény`;

/** The same opinion with the series first: `PK vélemény 1/2014`. */
const HU_OPINION_SERIES_FIRST_SOURCE = String.raw`(?<![\p{L}\d])(?<collegium>${HU_OPINION_COLLEGIUM_SOURCE})\s+vélemény\s+(?<number>\d{1,3})\/(?<year>\d{4})(?!\d)`;

/**
 * A uniformity decision or opinion as the listing stores it: `4.2008.BJE`,
 * `1.2019.KMPJE`, `2.2009.PK`. Case-insensitive, so a key reads back.
 */
const HU_SERIES_STORED_RE = new RegExp(
  String.raw`^(?<number>\d{1,3})\.(?<year>\d{4})\.(?<series>${HU_UNIFORMITY_ABBREVIATION_SOURCE}|${HU_OPINION_COLLEGIUM_SOURCE})\.?$`,
  "iu",
);

/**
 * A Constitutional Court decision or order:
 * `3123/2019. (V. 30.) AB határozat`, `12/2020. AB végzés`. The court numbers
 * both in one yearly sequence, so number and year name the document and the
 * key drops the date and the type word. A ministerial decree shares the
 * number-date shape (`9/2006. (II.27.) IM rendelet`); the `AB` mark is what
 * tells them apart.
 */
const HU_CONSTITUTIONAL_SOURCE = String.raw`(?<![\p{L}\d\/.])(?<number>\d{1,4})\/(?<year>\d{4})\.\s?${HU_DESIGNATION_DATE_SOURCE}AB\s+(?:határozat|végzés)`;

// Read over a whole citation text, which each extraction pattern ends where
// the designation ends.
const HU_UNIFORMITY_RE = new RegExp(`^${HU_UNIFORMITY_SOURCE}$`, "u");
const HU_UNIFORMITY_SERIES_FIRST_RE = new RegExp(
  `^${HU_UNIFORMITY_SERIES_FIRST_SOURCE}$`,
  "u",
);
const HU_OPINION_RE = new RegExp(`^${HU_OPINION_SOURCE}$`, "u");
const HU_OPINION_SERIES_FIRST_RE = new RegExp(
  `^${HU_OPINION_SERIES_FIRST_SOURCE}$`,
  "u",
);
const HU_CONSTITUTIONAL_RE = new RegExp(`^${HU_CONSTITUTIONAL_SOURCE}$`, "u");

type RegExpGroups = Partial<Record<string, string>>;

/** A named group the matched pattern cannot have left empty. */
const requiredGroup = (groups: RegExpGroups, name: string): string =>
  groups[name] ?? panic(`Matched citation has no ${name}`);

const isHungarianUniformityField = (
  field: string,
): field is keyof typeof HU_UNIFORMITY_FIELDS =>
  Object.hasOwn(HU_UNIFORMITY_FIELDS, field);

const uniformityAbbreviation = (groups: RegExpGroups): string => {
  const abbreviation = groups["abbreviation"];
  if (abbreviation !== undefined) {
    return abbreviation;
  }
  const field = requiredGroup(groups, "field").toLocaleLowerCase("hu-HU");
  return isHungarianUniformityField(field)
    ? HU_UNIFORMITY_FIELDS[field]
    : panic(`Unmapped Hungarian uniformity field: ${field}`);
};

/**
 * The key of a Hungarian series designation — a uniformity decision, an
 * opinion, or a reporter entry — or null for text that is none of them.
 *
 * One key per document, in the listing's own dotted spelling lowercased,
 * because the listing stores these as case numbers and `citation_key` holds
 * them that way: `4.2021.pje` for `4/2021. PJE`, `PJE 4/2021`,
 * `4/2021. Polgári jogegységi határozat` and the stored `4.2021.PJE`;
 * `1.2014.pk` for `1/2014. PK vélemény`, `PK vélemény 1/2014` and the stored
 * `1.2014.PK`; `ebh.2018.k.17` for `EBH 2018.K.17.`, `EBH2018. K.17.` and the
 * stored `EBH.2018.K.17.` or `EBH.2018.K.17`. The reporter key drops the
 * closing dot, which the listing writes on some rows and not on others, and
 * keeps every part apart with one dot so `BH 2019.19` and `BH 2019.1.9` stay
 * two entries. Every key reads back as itself.
 */
const hungarianSeriesKey = (text: string): string | null => {
  const stored = HU_SERIES_STORED_RE.exec(text)?.groups;
  if (stored !== undefined) {
    return `${requiredGroup(stored, "number")}.${requiredGroup(stored, "year")}.${requiredGroup(stored, "series")}`.toLowerCase();
  }
  const uniformity =
    HU_UNIFORMITY_RE.exec(text)?.groups ??
    HU_UNIFORMITY_SERIES_FIRST_RE.exec(text)?.groups;
  if (uniformity !== undefined) {
    return `${requiredGroup(uniformity, "number")}.${requiredGroup(uniformity, "year")}.${uniformityAbbreviation(uniformity)}`.toLowerCase();
  }
  const opinion =
    HU_OPINION_RE.exec(text)?.groups ??
    HU_OPINION_SERIES_FIRST_RE.exec(text)?.groups;
  if (opinion !== undefined) {
    return `${requiredGroup(opinion, "number")}.${requiredGroup(opinion, "year")}.${requiredGroup(opinion, "collegium")}`.toLowerCase();
  }
  const reporter = HU_REPORTER_PARTS_RE.exec(text)?.groups;
  if (reporter !== undefined) {
    const part = reporter["part"];
    return [
      requiredGroup(reporter, "series"),
      requiredGroup(reporter, "year"),
      ...(part === undefined ? [] : [part]),
      requiredGroup(reporter, "entry"),
    ]
      .join(".")
      .toLowerCase();
  }
  return null;
};

/**
 * A Constitutional Court decision in one spelling, for the reporter-citation
 * normalization, or null for text that is not one. The corpus stores no
 * Constitutional Court decisions, so there is no stored spelling to meet.
 */
const hungarianConstitutionalDesignation = (value: string): string | null => {
  const groups = HU_CONSTITUTIONAL_RE.exec(
    normalizeDashes(normalizeUnicode(value, "NFC"))
      .replace(/\s+/gu, " ")
      .trim(),
  )?.groups;
  return groups === undefined
    ? null
    : `${requiredGroup(groups, "number")}/${requiredGroup(groups, "year")}. AB`;
};

/**
 * What a citation is, read as Hungarian: a court docket and its registry, or
 * a published designation (a reporter entry, a uniformity decision, an
 * opinion, a Constitutional Court decision). Null for text that is neither.
 */
type HungarianCitationForm =
  { type: "docket"; registry: string } | { type: "published" };

export const hungarianCitationForm = (
  citationText: string,
): HungarianCitationForm | null => {
  const text = normalizeDashes(normalizeUnicode(citationText, "NFC"))
    .replace(/\s+/gu, " ")
    .trim();
  if (
    hungarianSeriesKey(text) !== null ||
    hungarianConstitutionalDesignation(text) !== null
  ) {
    return { type: "published" };
  }
  const registry = HU_DOCKET_PARTS_RE.exec(text)?.groups?.["registry"];
  return registry === undefined
    ? null
    : { type: "docket", registry: registry.toLocaleLowerCase("hu-HU") };
};

// Shared "sygn." lead-in, covering every registrar spelling seen in the
// corpus: title-case "Sygn." at the start of a document header vs.
// lowercase "sygn." in body prose; an optional colon directly after the
// period ("sygn.: P. 12/98"); and "akt" itself optionally punctuated with
// a dot ("akt.") or a colon ("akt:"), or omitted entirely ("sygn. II CSK
// 123/20"). Every gap is a bounded whitespace run (not unbounded `\s*`),
// so an OCR whitespace run after "sygn." fails to match rather than
// being swallowed into a phantom Tribunal citation.
const PL_SYGN_PREFIX = String.raw`[Ss]ygn\.\s{0,4}(?::\s{0,4})?(?:[Aa]kt\.?:?\s{0,4})?`;

// Polish prefixed pattern: "sygn. akt II CSK 123/20". The chamber roman
// numeral and division code are frequently glued with no space ("IC
// 171/12", "XP 3615/05", division count up to "XVIII"), and the division
// code itself is sometimes a second, space- or slash-joined token
// ("III A Ua 2389/02" labor-appellate panels, "VI SA/Wa" handled by the
// dedicated NSA/WSA pattern instead), with a bounded whitespace/slash run
// (not a single character) between the two division tokens so a double
// space or a line-wrap still matches ("sygn. akt III  A Ua 2389/02"). The
// gap between the roman numeral and the division code is likewise a
// bounded run (0-3 characters, not unbounded `\s*`): it must match
// PL_TK_PATTERN/PL_TK_BARE_PATTERN's phantom-duplicate lookbehind exactly,
// or a whitespace run this pattern still combines into one citation but
// the lookbehind no longer recognizes lets the Tribunal symbol at the
// tail phantom-duplicate as a second, separate citation. A division
// code may carry a trailing dot ("IV P. 498/99", "VIII Kz. 123/15"); the
// dedup key drops it. Group
// `caseNumber` captures the bare case number to deduplicate against the
// unprefixed pattern below.
const PL_PREFIXED_PATTERN = new RegExp(
  String.raw`${PL_SYGN_PREFIX}(?<caseNumber>[IVX]{1,6}\s{0,3}[A-Za-z]{1,5}\.?(?:[\s/]{1,3}[A-Za-z]{1,5}\.?)?\s*\d{1,6}\/\d{2,4})`,
  "gu",
);

// Polish division + proceeding-type case number: "sygn. akt V GNc upr
// 936/13" (Gospodarczy Nakazowo-upominawczy: commercial writ-of-payment
// proceedings). The lowercase proceeding-type word is a third,
// space-separated token after the ordinary chamber code, which
// PL_PREFIXED_PATTERN's single optional second token cannot capture.
const PL_THREE_TOKEN_PATTERN =
  /[Ss]ygn\.\s*[Aa]kt\.?:?\s*(?<caseNumber>[IVX]{1,4}\s+[A-Za-z]{1,5}\s+[a-z]{1,5}\s+\d{1,6}\/\d{2,4})(?!\d)/gu;

// Polish Constitutional Tribunal (Trybunał Konstytucyjny) and disciplinary
// chambers cite by a short case-type symbol with no Roman-numeral chamber:
// "K" (abstract review), "Kp"/"Kpt" (presidential preventive review /
// competence dispute), "SK" (constitutional complaint), "P" (legal
// question), "U" (competence dispute), "Tw" (citizens' petition), "Pp",
// "Ts" (preliminary examination). Symbols may carry a trailing dot ("K.
// 23/98"), separated from the docket by a bounded whitespace run (0-3
// characters, not unbounded `\s*`) so an OCR whitespace run is rejected
// rather than preserved verbatim in the stored citation text. Longer
// symbols are listed first in the alternation so "Kp"/"Kpt"/"SK"/"Ts" are
// never shadowed by the bare "K". Multi- and single-letter symbols alike
// are cited fully bare in running prose, with no "sygn." anywhere nearby,
// so the "sygn." anchor is optional; the negative lookbehind (unbounded
// roman run, bounded 1-3 whitespace run) stops a single-letter symbol
// from phantom-duplicating the tail of an ordinary Roman-numeral-prefixed
// citation immediately before it ("sygn. akt II K 796/13" is one citation,
// not also a bare "K 796/13"), including after a double space ("II  SK
// 12/20"). The lookbehind's 1-3 bound (not 0-3: an unanchored 0-width
// option here trips scslre's superlinear-suffix-matching check) still
// closes the gap with PL_PREFIXED_PATTERN and the bare Polish pattern,
// both themselves bounded to reject a four-or-more-space roman-to-symbol
// gap as one ambient citation -- a gap too wide for either matcher to
// combine never reaches this guard as an ambient citation to
// phantom-duplicate in the first place, and the roman-numeral-glued case
// this guard need not cover at zero spacing never satisfies the leading
// `\b` on the symbol capture below anyway.
// Single-letter symbols (K, P, U, W, S, T) and `Uw`/`Kw` require a
// Tribunal cue: the "sygn." anchor here, or a nearby mention of the
// Tribunal or a "wyrok ... z dnia" lead-in (PL_TK_CUED_PATTERN). Bare they
// collide with ordinary prose and district-court registries (an
// SAOS-quantified precision trade-off). The distinctive multi-letter
// symbols match bare, still guarded against phantom-duplicating a
// Roman-numeral-prefixed citation's tail. The prefix lists live in the
// shared docket grammar.
const PL_TK_PATTERN = new RegExp(
  String.raw`${PL_SYGN_PREFIX}(?<!\b[IVX]+\s+)\b(?<caseNumber>${PL_TK_DOCKET_SOURCE})(?!\d)`,
  "gu",
);

// Like PL_TK_CUED_PATTERN below, rejects a Roman division across any
// whitespace run: "I SK 12/20" is a Supreme Court docket, and its tail read
// past a wide gap would key it as the Tribunal's.
const PL_TK_BARE_PATTERN = new RegExp(
  String.raw`\b(?<!\b[IVX]+\s+)(?<caseNumber>${PL_TK_DISTINCTIVE_DOCKET_SOURCE})(?!\d)`,
  "gu",
);

// The cue-gated matcher rejects a Roman division before the symbol across
// any whitespace run, not only the 1-3 characters the combining patterns
// accept: past that bound the whole docket goes unread, and its tail
// ("sygn. akt II    K 12/20" -> "K 12/20") would otherwise pass the cue
// gate as a different, Tribunal docket.
const PL_TK_CUED_PATTERN = new RegExp(
  String.raw`\b(?<!\b[IVX]+\s+)(?<caseNumber>${PL_TK_DOCKET_SOURCE})(?!\d)`,
  "gu",
);

const PL_KIO_PATTERN = new RegExp(
  String.raw`(?<![\p{L}\d])(?<caseNumber>${PL_KIO_DOCKET_SOURCE})(?!\d)`,
  "gu",
);

/** The official-language words that introduce a Commission competition case. */
export const COMMISSION_CASE_CUES = [
  { language: "Bulgarian", cue: "дело" },
  { language: "Croatian", cue: "predmet" },
  { language: "Czech", cue: "věc" },
  { language: "Danish", cue: "sag" },
  { language: "Dutch", cue: "zaak" },
  { language: "English", cue: "case" },
  { language: "Estonian", cue: "kohtuasi" },
  { language: "Finnish", cue: "asia" },
  { language: "French", cue: "affaire" },
  { language: "German", cue: "Rechtssache" },
  { language: "German", cue: "Sache" },
  { language: "Greek", cue: "υπόθεση" },
  { language: "Hungarian", cue: "ügy" },
  { language: "Irish", cue: "cás" },
  { language: "Italian", cue: "causa" },
  { language: "Latvian", cue: "lieta" },
  { language: "Lithuanian", cue: "byla" },
  { language: "Maltese", cue: "kawża" },
  { language: "Polish", cue: "sprawa" },
  { language: "Portuguese", cue: "processo" },
  { language: "Romanian", cue: "cauza" },
  { language: "Slovak", cue: "vec" },
  { language: "Slovenian", cue: "zadeva" },
  { language: "Spanish", cue: "asunto" },
  { language: "Spanish/Italian/Portuguese", cue: "caso" },
  { language: "Swedish", cue: "mål" },
] as const;

const COMMISSION_CASE_CUE_SOURCE = COMMISSION_CASE_CUES.map(
  ({ cue }) => cue,
).join("|");
const COMMISSION_CASE_CUE_RE = new RegExp(
  String.raw`(?<!\p{L})(?:${COMMISSION_CASE_CUE_SOURCE})(?!\p{L})`,
  "iu",
);

/** A cue cannot license a number elsewhere in the sentence or paragraph. */
const COMMISSION_CASE_CUE_WINDOW = 40;

const COMMISSION_CASE_NUMBER_PATTERN =
  /(?<![\p{L}\d])(?<caseNumber>(?:AT\s*\.\s*\d{4,6}|COMP\s*\/\s*\d{2}\s*\.\s*\d{3}|M\s*\.\s*\d{1,6}|SA\s*\.\s*\d{3,6}|(?:C|N|NN)\s+\d{1,3}\s*\/\s*\d{4}))(?![\p{L}\d/])/giu;
const COMMISSION_SHORT_CASE_NUMBER_RE = /^(?:C|N|NN)\s/iu;
const ROMAN_NUMERALS = new Set(["I", "V", "X", "L", "C", "D", "M"]);
const MAX_ROMAN_DIVISION_LENGTH = 8;

/**
 * Whether a short `C|N|NN 123/2020` form is the tail of a national docket:
 * a senate number (`21 C 123/2020`) or a Roman court division
 * (`IV C 123/2020`) precedes it across any amount of whitespace. A linear
 * backwards scan, so neither whitespace runs nor long sections cost more.
 */
const followsNationalDocketDivision = (
  text: string,
  matchIndex: number,
): boolean => {
  let end = matchIndex - 1;
  while (end >= 0 && /\s/u.test(text.charAt(end))) {
    end -= 1;
  }
  if (end < 0 || end === matchIndex - 1) {
    return false;
  }
  if (/\d/u.test(text.charAt(end))) {
    return true;
  }
  let start = end;
  while (
    start >= 0 &&
    end - start < MAX_ROMAN_DIVISION_LENGTH &&
    ROMAN_NUMERALS.has(text.charAt(start).toUpperCase())
  ) {
    start -= 1;
  }
  return start < end && (start < 0 || !/[\p{L}\d]/u.test(text.charAt(start)));
};

export type CueGatedCitationPattern = {
  id: string;
  pattern: RegExp;
  cue: RegExp;
  windowBefore: number;
  windowAfter: number;
  identifierType: DecisionIdentifierType;
  /**
   * A match that names its authority by itself and needs no cue; null when
   * every match needs one.
   */
  standsAlone: ((caseNumber: string) => boolean) | null;
  /** A cued match this shape still refuses; null when the cue decides alone. */
  refuses:
    | ((context: {
        caseNumber: string | undefined;
        text: string;
        matchIndex: number;
      }) => boolean)
    | null;
};

// An ÚOHS file number ("ÚOHS-S0123/2024/VZ", a chairman's "ÚOHS-R…") names
// a proceeding; a reference number names one document: bare
// ("ÚOHS-12345/2024/500/JNe") or printed after its file number
// ("ÚOHS-S0123/2024/VZ-12345/2024/500/JNe"), where the whole is the
// document's reference number. Neither pattern reads the other's shape, and
// a file number followed by any other continuation is refused rather than
// cut to the proceeding.
const CZ_UOHS_FILE_NUMBER_PATTERN =
  /(?<![\p{L}\d])(?<caseNumber>ÚOHS-[SR]\d{1,6}\/\d{4}\/[A-Z]{2})(?![\p{L}\d/-])/gu;
const CZ_UOHS_REFERENCE_NUMBER_PATTERN =
  /(?<![\p{L}\d])(?<caseNumber>ÚOHS-(?:[SR]\d{1,6}\/\d{4}\/[A-Z]{2}-)?\d{1,6}\/\d{4}\/\d{3}(?:\/\p{L}{2,6})?)(?![\p{L}\d/-])/gu;
const CZ_UOOU_PATTERN =
  /(?<![\p{L}\d])(?<caseNumber>UOOU-(?:\d{1,6}\/\d{2}-\d{1,4}|\d{6,10}-\d{1,4}))(?![\p{L}\d-])/gu;
// Letter-aware boundaries (`\b` is ASCII-only), refusing a hyphen: the
// `ÚOHS-` prefix of a neighbouring number is not a cue. The office name
// declines on its head noun only ("Úřad", "Úřadu", "Úřadem"); both words of
// "rozhodnutí předsedy" vary ("rozhodnutím předsedkyně").
const CZ_UOHS_CUE =
  /(?<![\p{L}\d])(?:ÚOHS|OHS)(?![\p{L}\d-])|(?<![\p{L}\d])Úřad\p{L}*\s+pro\s+ochranu\s+hospodářské\s+soutěže|(?<![\p{L}\d])rozhodnut\p{L}*\s+předsed\p{L}*/iu;

/** Citation shapes that are too ambiguous without a nearby authority cue. */
export const CUE_GATED_CITATION_PATTERNS = [
  {
    id: "pl-tk",
    pattern: PL_TK_CUED_PATTERN,
    cue: /\bTK\b|Trybuna(?:ł|l)\p{L}*\s+Konstytucyjn|sygn\.|\bwyrok\p{L}*[^;]{0,80}?\bz\s+dnia\b/iu,
    windowBefore: 120,
    windowAfter: 0,
    identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    standsAlone: null,
    refuses: null,
  },
  {
    id: "pl-uodo",
    pattern: new RegExp(
      String.raw`(?<![\p{L}\d.\-])(?<caseNumber>${PL_AUTHORITY_FILE_NUMBER_SOURCE})(?![\p{L}\d\-]|\.[\p{L}\d])`,
      "gu",
    ),
    cue: /znak\p{L}*\s+sprawy|\bUODO\b|Ochrony\s+Danych\s+Osobowych/iu,
    windowBefore: 120,
    windowAfter: 0,
    // The type the authority's own adapter stores: citations resolve only
    // to identifiers of the same type.
    identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    standsAlone: null,
    refuses: null,
  },
  {
    id: "pl-uokik",
    // The leading capital check runs the unbounded division lookbehind only
    // where a number can start: tried at every position of a whitespace run,
    // it rescans the run each time.
    pattern: new RegExp(
      String.raw`(?=\p{Lu})(?<![${DECISION_DASH_CLASS_SOURCE}\p{L}\d])(?<!\b[IVX]+\s+)(?<caseNumber>${PL_UOKIK_CITED_DECISION_NUMBER_SOURCE})(?![${DECISION_DASH_CLASS_SOURCE}\p{L}\d/])`,
      "gu",
    ),
    cue: /\bUOKiK\b|Urz[ęe]d\p{L}*\s+Ochrony\s+Konkurencji|Ochrony\s+Konkurencji\s+i\s+Konsument/iu,
    windowBefore: 160,
    windowAfter: 60,
    // The type the authority's own adapter stores: citations resolve only
    // to identifiers of the same type. The number numbers one decision.
    identifierType: DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
    standsAlone: null,
    refuses: null,
  },
  {
    id: "cz-uohs-file-number",
    pattern: CZ_UOHS_FILE_NUMBER_PATTERN,
    cue: CZ_UOHS_CUE,
    windowBefore: 180,
    windowAfter: 80,
    // A file number states the office, the proceeding, its year and section,
    // so it names a proceeding with no cue. A decision's own file number in
    // its letterhead is a self-citation the pipeline drops
    // (`isSelfCitation`).
    identifierType: DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER,
    standsAlone: () => true,
    refuses: null,
  },
  {
    id: "cz-uohs-reference-number",
    pattern: CZ_UOHS_REFERENCE_NUMBER_PATTERN,
    cue: CZ_UOHS_CUE,
    windowBefore: 180,
    windowAfter: 80,
    // A reference number is printed on every document the office issues,
    // letters and requests included, so it keeps its cue.
    identifierType: DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
    standsAlone: null,
    refuses: null,
  },
  {
    id: "cz-uoou",
    pattern: CZ_UOOU_PATTERN,
    // Both shapes are reference numbers (`UOOU-<file>/<yy>-<document>`), so
    // none stands alone.
    cue: /(?<![\p{L}\d])(?:ÚOOÚ|UOOU)(?![\p{L}\d-])|(?<![\p{L}\d])Úřad\p{L}*\s+pro\s+ochranu\s+osobních\s+údajů|(?<![\p{L}\d])rozhodnut\p{L}*\s+předsed\p{L}*/iu,
    windowBefore: 180,
    windowAfter: 80,
    identifierType: DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
    standsAlone: null,
    refuses: null,
  },
  {
    id: "eu-commission",
    pattern: COMMISSION_CASE_NUMBER_PATTERN,
    cue: COMMISSION_CASE_CUE_RE,
    // A cue cannot license a number elsewhere in the sentence or paragraph.
    windowBefore: COMMISSION_CASE_CUE_WINDOW,
    windowAfter: 0,
    identifierType: DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER,
    standsAlone: null,
    refuses: ({ caseNumber, text, matchIndex }) =>
      caseNumber !== undefined &&
      COMMISSION_SHORT_CASE_NUMBER_RE.test(caseNumber) &&
      followsNationalDocketDivision(text, matchIndex),
  },
] as const satisfies readonly CueGatedCitationPattern[];

const CROSS_JURISDICTION_TYPED_PATTERNS = CUE_GATED_CITATION_PATTERNS.filter(
  ({ identifierType }) =>
    identifierType === DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER ||
    identifierType === DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER ||
    identifierType === DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER,
).map(({ pattern }) => pattern);

const CUE_GATED_PATTERN_BY_PATTERN = new Map(
  CUE_GATED_CITATION_PATTERNS.map((entry) => [entry.pattern, entry] as const),
);

/**
 * Whether a match of a cue-gated pattern counts: it stands alone or has its
 * cue within the gate's windows, and the gate does not refuse it.
 */
const passesCueGate = ({
  gate,
  caseNumber,
  text,
  matchIndex,
  matchLength,
}: {
  gate: CueGatedCitationPattern;
  caseNumber: string | undefined;
  text: string;
  matchIndex: number;
  matchLength: number;
}): boolean => {
  const standsAlone =
    caseNumber !== undefined && gate.standsAlone?.(caseNumber) === true;
  if (!standsAlone) {
    const end = matchIndex + matchLength;
    const before = text.slice(
      Math.max(0, matchIndex - gate.windowBefore),
      matchIndex,
    );
    const after = text.slice(end, end + gate.windowAfter);
    if (!gate.cue.test(before) && !gate.cue.test(after)) {
      return false;
    }
  }
  return gate.refuses?.({ caseNumber, text, matchIndex }) !== true;
};

// Polish bare-symbol pattern: other tribunals and disciplinary registries
// cite by a 1-3 letter symbol with no Roman-numeral chamber at all --
// "sygn. T. 20/97", "sygn. SNO 45/06" (Sąd Najwyższy disciplinary
// chamber), separated from the docket by the same bounded whitespace run
// as PL_TK_PATTERN. Anchored on the "sygn." (optionally "akt") prefix,
// unlike PL_TK_PATTERN, since these symbols are not on the closed
// Tribunal list and would otherwise be too collision-prone to match bare.
const PL_BARE_SYMBOL_PATTERN = new RegExp(
  String.raw`${PL_SYGN_PREFIX}(?<caseNumber>[A-Z]{1,3}\.?\s{0,3}\d{1,4}\/\d{2,4})(?!\d)`,
  "gu",
);

// Polish administrative courts (NSA/WSA): the registry carries the
// court's seat joined by a slash, e.g. "II SA/Wa 2016/05" (WSA
// Warszawa), "II SA/Łd 123/20" (WSA Łódź, a non-ASCII seat letter), or
// the older undivided registry from before the 2004 court reform,
// "SA/Po 4584/01" (no Roman division at all). The registry can't just add
// "/" to the generic alternation above without also swallowing the case
// number's own slash, so this is a dedicated pattern over the closed
// register and seat lists of the shared administrative docket grammar. A
// Roman numeral before the register that the grammar does not take as the
// division, a ninth one ("IX SA/Wa") or one past a wide gap ("II      SA/Wa"),
// rejects the match rather than leaving a docket with its division cut off.
const PL_NSA_WSA_PATTERN = new RegExp(
  String.raw`(?:${PL_SYGN_PREFIX})?\b(?<!\b[IVX]+\s+)(?<caseNumber>${PL_ADMINISTRATIVE_SEATED_DOCKET_SOURCE})(?!\d)`,
  "gu",
);

// The seated register spelled with dots, "II S.A./Po 1234/01". The capture
// is loose about the seat; it stands only when the undotted spelling parses
// as an administrative docket (`foldPolishDottedRegister`).
const PL_NSA_WSA_DOTTED_PATTERN = new RegExp(
  String.raw`(?:${PL_SYGN_PREFIX})?\b(?<!\b[IVX]+\s+)(?<caseNumber>(?:[IVX]{1,4}\s{0,3})?S\.\s?A\.\s{0,3}\/\s{0,3}\p{Lu}\p{Ll}?\s{1,3}\d{1,6}\/\d{2}(?:\d{2})?)(?!\d)`,
  "gu",
);

const POLISH_DOTTED_REGISTER_RE = /(?<![\p{L}\d.])S\.\s?A\.(?=\s{0,3}\/)/gu;

/** "II S.A./Po 1234/01" in the register's undotted spelling, "II SA/Po". */
const foldPolishDottedRegister = (text: string): string =>
  text.replace(POLISH_DOTTED_REGISTER_RE, "SA");

// The pre-2004 seatless Warsaw form, including a joined range of numbers
// the bare Polish pattern does not read ("I SA 1234-1236/98"). The range
// stays one citation keyed with both ends, as a consolidated Czech docket
// does ("36 Co 52,53/2023").
const PL_NSA_SEATLESS_PATTERN = new RegExp(
  String.raw`(?:${PL_SYGN_PREFIX})?\b(?<caseNumber>${PL_ADMINISTRATIVE_SEATLESS_DOCKET_SOURCE})(?!\d)`,
  "gu",
);

// Pre-2004 NSA resolutions cited bare, with no division: "FPS 1/99",
// "OPS 3/98". The lookbehind leaves a divided mark ("I OPS 3/22") to the
// bare Polish pattern, so its tail is not read as a second citation.
const PL_NSA_PRE_REFORM_RESOLUTION_PATTERN = new RegExp(
  String.raw`\b(?<!\b[IVX]+\s+)(?<caseNumber>${PL_ADMINISTRATIVE_PRE_REFORM_RESOLUTION_SOURCE})(?!\d)`,
  "gu",
);

/**
 * Czech registries whose mark stands alone, with no senate number in front:
 * "sp. zn. Nt 408/2023" (criminal auxiliary), "sp. zn. A 9/2003" (pre-2003
 * administrative), "č.j. Nad 224/2014" (delegation/jurisdiction disputes),
 * "č.j. Konf 4/2011-12" (jurisdiction-conflict panel).
 *
 * These two are the only patterns whose capture is a bare letter run with no
 * senate number, which is also the shape of an agency file number under the
 * same label: a ministry writes "č. j. MZDR 6206/2025" exactly as a court
 * writes a docket. The prefix alone therefore does not make a capture a case
 * number, so a capture from either pattern is put to the Czech docket grammar
 * and dropped when it does not parse (`CZE_GATED_PATTERNS` below). The "Spr"
 * exclusion stays in the pattern: the court-administration agenda is a real
 * docket the grammar accepts, and it is not adjudication.
 */
const CZ_SP_ZN_LETTER_FIRST_PATTERN =
  /sp\.\s*zn\.:?\s*(?![Ss][Pp][Rr]\.?\s)(?<caseNumber>\p{L}{1,4}\.?\s+\d{1,6}\/\d{2,4})(?!\d)/gu;

const CZ_FILE_NUMBER_LETTER_FIRST_PATTERN = new RegExp(
  String.raw`${CZ_FILE_NUMBER_PREFIX_SOURCE}(?<caseNumber>\p{L}{1,6}\s+\d{1,6}\/\d{2,4})(?!\d)`,
  "gu",
);

/**
 * Patterns whose capture only counts as a citation when the Czech docket
 * grammar reads it as a docket. Holds the pattern objects themselves, not
 * copies of their sources, so the gate cannot come to name a pattern that no
 * longer exists or miss one that does.
 */
const CZE_GATED_PATTERNS: ReadonlySet<RegExp> = new Set([
  CZ_SP_ZN_LETTER_FIRST_PATTERN,
  CZ_FILE_NUMBER_LETTER_FIRST_PATTERN,
]);

/**
 * The short ECLI habit for the European Court of Human Rights: the Court of
 * Justice cites it as "CE:ECHR:2018:0405JUD004016012". The ordinal is the
 * Court's own: month and day, document type (judgment, decision or
 * Commission report, the three it gives an ECLI), nine-digit application
 * number. It is read whole or not at all: cut short, it would name every
 * judgment of that day. What follows a dot is read as the full form reads it,
 * so both spellings keep one key. An address is not a citation: neither a
 * path or query part, nor anything later in the same URL (`withoutAddresses`).
 */
const SHORT_ECHR_ECLI_PATTERN =
  /(?<!ECLI:|[\w/=?&#%+])CE:ECHR:(?:19[5-9]|20\d)\d:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:JUD|DEC|REP)\d{9}(?!\w)(?:\.[\w.]*)?/gu;

/**
 * The text with each address blanked from its "://" on, every offset kept.
 * One pass over the text, where a lookbehind from each match would walk the
 * same address again.
 */
const withoutAddresses = (text: string): string =>
  text.replaceAll(/:\/\/\S*/gu, (address) => " ".repeat(address.length));

const CITATION_PATTERNS: RegExp[] = [
  // Czech/Slovak case number: "sp. zn. 21 Cdo 1234/2020", "sp. zn.
  // 33 Cb/209/2010", "sp.zn.: 38Csp/281/2025", "sp. zn 5Obdo/23/2016" (no
  // period after "zn"). Two-digit years ("2 Cdon 808/97", "8Co/431/97")
  // are the standard form for pre-2000 decisions; the resolver owns
  // century mapping.
  new RegExp(String.raw`sp\.\s*zn\.?:?\s*${CASE_NUMBER_BODY}`, "gu"),

  // Slovak Supreme Court compound registers printed as separate words: "sp.
  // zn. 4 M Cdo 15/2010", "sp. zn. 2 M Obdo 1/2008", where "M" (mimoriadne
  // dovolanie / veľký senát) sits between the chamber digit and the ordinary
  // registry, and "sp. zn. 1 Tdo V 14/2007", "sp. zn. 2 Cdo Pr 3/2016", where
  // a "V" or "Pr" follows it; "sp. zn. 1 M Obdo V 13/2005" has both. One or
  // two words more than CASE_NUMBER_BODY allows. The period after "zn" is
  // optional, matching the general sp. zn. pattern above ("sp. zn 4 M Cdo
  // 15/2010").
  /sp\.\s*zn\.?:?\s*(?<caseNumber>\d{1,3}\s{0,3}(?:M\s+\p{L}{1,6}(?:\s+(?:V|Pr))?|\p{L}{1,6}\s+(?:V|Pr))[\s/]{1,3}\d{1,6}\/\d{2,4})(?!\d)/gu,

  // Slovak Special Court (Špeciálny súd v Pezinku, 2004-2009) case numbers
  // carry a "PK" or "BB" branch prefix before the ordinary senate/registry/number
  // shape: "sp. zn. PK 1 Tš 24/2006". The period after "zn" is optional,
  // matching the general sp. zn. pattern above.
  /sp\.\s*zn\.?:?\s*(?<caseNumber>(?:PK|BB)\s+\d{1,3}\s+\p{L}{1,6}\s+\d{1,6}\/\d{2,4})(?!\d)/gu,

  // Slovak Najvyšší súd hyphenated administrative registry code: "sp. zn.
  // 5 Sž-o-KS 94/2005" (appellate senates chain short letter groups with
  // hyphens; the plain-letter registry in CASE_NUMBER_BODY excludes them).
  // The period after "zn" is optional, matching the general sp. zn.
  // pattern above.
  /sp\.\s*zn\.?:?\s*(?<caseNumber>\d{1,3}\s+\p{L}{1,4}(?:-\p{L}{1,4}){1,3}\s+\d{1,6}\/\d{2,4})(?!\d)/gu,

  // Slovak courthouse workplace-code prefix (post-2023 court reform): "sp.
  // zn. B4-14Cb/13/2021", "sp. zn. K2-17P/72/2022" (Mestský súd) -- a
  // branch letter+digits, hyphen, then the ordinary joined chamber+
  // registry/case/year shape. The period after "zn" is optional, matching
  // the general sp. zn. pattern above.
  /sp\.\s*zn\.?:?\s*(?<caseNumber>[A-Z]\d{1,2}-\d{1,3}\p{L}{1,5}\/\d{1,6}\/\d{2,4})(?!\d)/gu,

  // Czech senate file number: "sen. zn. 29 NSČR 55/2013" (grand panel,
  // insolvency). Same shape as sp. zn. under a different prefix.
  new RegExp(String.raw`sen\.\s*zn\.:?\s*${CASE_NUMBER_BODY}`, "gu"),

  CZ_SP_ZN_LETTER_FIRST_PATTERN,

  // Czech Supreme Court plenary/collegium opinions ("stanoviska"), civil
  // (Cpjn) and criminal (Tpjn), are routinely cited bare after the first
  // mention, without a "sp. zn." prefix: "stanovisko ... Cpjn 203/2010,
  // uveřejněné pod č. 50/2011". Narrowly scoped to these two registries so
  // it does not turn into a generic bare-citation matcher.
  /\b(?<caseNumber>[CT]pjn\s+\d{1,4}\/\d{4})(?!\d)/gu,

  // Constitutional Courts: "IV. ÚS 23/05", "Pl. ÚS 12/94" (Czech, with a
  // dot after the senate numeral), "III ÚS 154/2011" (Slovak, without
  // one), "II.ÚS/251/04" (Slovak case-list shorthand with a slash instead
  // of a space), "III.US 364/2017" (diacritic dropped, likely an encoding
  // fallback), "PL ÚS 11/2016" (Slovak all-caps plenum spelling), and
  // "Pl. ÚS-st. 45/16" / "Pl. ÚS‑st. 45/16" (non-breaking hyphen) /
  // "Pl. ÚS – st. 59/23" (a binding plenary standpoint, not an ordinary
  // ruling, marked with a "-st." infix, dash spelling and spacing both
  // bounded and variable). The senate is a Roman numeral (or Pl./PL for
  // the plenum) directly before it, so ordinary prose about the United
  // States never has this shape; the digit-led pattern above never
  // matches these either way. The bare form also covers the "sp. zn.
  // IV. ÚS 23/05" spelling.
  new RegExp(
    String.raw`\b(?<caseNumber>(?:[IVX]{1,4}|Pl|PL)\.?\s*${US_MARK_SOURCE}(?:\s{0,3}[${CITATION_DASH_CLASS}]\s{0,3}st\.)?[\s/]+\d{1,5}\/\d{2,4})(?!\d)`,
    "gu",
  ),

  // CJEU: "C-283/81", "T-13/99", "F-100/09" (Court of Justice, General
  // Court, Civil Service Tribunal), including the non-breaking hyphen the
  // publications office uses ("C‑283/81"), the en/em dash normalizeDashes
  // already canonicalizes for the dedup key ("C–128/22"), the soft hyphen
  // (U+00AD) a PDF-to-text conversion leaves behind at a line-wrap
  // boundary ("C­472/11", invisible when rendered), and OCR/typo spacing
  // around the separator seen in prod text for the same case ("C- 679/18",
  // "C -679/18"), bounded to a few characters so a stray long whitespace
  // run does not leak into the stored citation text. The separator itself
  // is never dropped: a bare "C679/18" would collide with the Czech civil
  // "C" registry ("21 C 1234/2020"), so it is intentionally out of scope
  // (see the module-level exclusion list). The year is two or four digits:
  // the Court numbers its own cases with a two-digit year ("C-254/18"), but
  // national courts routinely write the year out when citing them ("C-
  // 610/2017", "C-254/2018"), and a two-digit-only year drops those
  // citations entirely rather than truncating them -- the trailing
  // digit guard rejects the whole match once a third digit follows. Three-
  // and five-digit years stay unmatched (the optional block is a pair, not
  // a range), so a longer number cannot match a shortened prefix of itself.
  new RegExp(
    String.raw`\b(?<caseNumber>[CTF]\s{0,3}[${CITATION_DASH_CLASS}]\s{0,3}\d{1,4}\/\d{2}(?:\d{2})?)(?!\d)`,
    "gu",
  ),

  // ECLI: "ECLI:CZ:NS:2020:21.CDO.1234.2020.1". The court code is
  // alphanumeric, not letters-only: Slovak courts that exist several times
  // in one city number the duplicates, and the number is part of the code
  // ("ECLI:SK:OSKE1:2018:7117220342.4" for Okresný súd Košice I). A
  // letters-only class drops the whole numbered-court family silently.
  // Requiring a leading letter keeps a missing code from letting the year
  // stand in for one.
  /ECLI:[A-Z]{2}:[A-Z][A-Z\d]{0,7}:\d{4}:[\w.]+/gu,

  // CJEU judgments cite their own case-law with the ECLI suffix only,
  // dropping the "ECLI:" literal: "C‑156/21, EU:C:2022:97", "60/81,
  // EU:C:1981:264". This is the form the Court's own text actually uses
  // (the literal "ECLI:" prefix above appears in database identifiers,
  // not in judgment prose), so it is captured as its own citation
  // regardless of whether a case number precedes it. The CJEU's own ECLI
  // country code is "EU" ("ECLI:EU:C:2020:123"), so without the negative
  // lookbehind this would also match the tail of a full ECLI already
  // captured by the pattern above, producing two entries for one
  // identifier.
  /(?<!ECLI:)\bEU:[CTF]:\d{4}:\d+\b/gu,

  SHORT_ECHR_ECLI_PATTERN,

  // Pre-1989 CJEU case numbers carry no C-/T- prefix (the Court introduced
  // it in 1989): "60/81", or joined as "169/83 e 136/84" / "15/76 and
  // 16/76". A bare number/year pair is too collision-prone on its own (it
  // also matches directive numbers like "65/65/EEC" and report numbers
  // like "1/96"), so it is only captured when the ECLI-suffix pattern
  // above follows immediately, which no directive or report number ever
  // has. The negative lookbehind stops this from also re-matching the
  // bare tail of an already-prefixed number ("T‑381/15" must not also
  // yield a phantom "381/15"), including every separator spelling the
  // CJEU C/T/F pattern above tolerates: spaced ("C- 679/18" must not also
  // yield a phantom "679/18"), en/em dash ("C–128/22" must not also yield
  // a phantom "128/22"), and soft hyphen ("C­128/22" must not also yield a
  // phantom "128/22").
  new RegExp(
    String.raw`(?<![CTF]\s{0,4}[${CITATION_DASH_CLASS}]\s{0,4})\b(?<caseNumber>\d{1,4}\/\d{2})(?!\d)(?=[\s,]*(?:(?:and|e)\s+\d{1,4}\/\d{2}(?!\d)[\s,]*)?EU:[CTF]:\d{4}:\d+)`,
    "gu",
  ),

  // Czech collection: "č. 123/2020 Sb. rozh. tr." (Nejvyšší soud, civil or
  // criminal) or "č. 2018/2010 Sb. NSS" (Nejvyšší správní soud, a
  // different court's collection). "NSS" must be tried before "NS", or
  // the alternation matches the "NS" prefix and truncates the extracted
  // text to the wrong court's abbreviation.
  new RegExp(CZECH_REPORTER_CITATION_SOURCE, "gu"),

  // Constitutional Court rulings by their Sbírka zákonů number, read only
  // after the ruling is named: "ve znění nálezu Ústavního soudu č. 234/2002
  // Sb.", "nálezem sp. zn. Pl. ÚS 18/01, vyhlášeným pod č. 234/2002 Sb.". The
  // match is the number alone, so every later mention of it is marked too.
  new RegExp(
    String.raw`(?<=${CZ_US_GAZETTE_LEAD_SOURCE})${CZ_US_GAZETTE_SOURCE}(?!\s*(?:NSS|NS|rozh\.|m\.\s*s\.))`,
    "gu",
  ),

  // Constitutional Court rulings by their Sbírka nálezů a usnesení entry:
  // "N 53/26 SbNU 73", "svazek 7, nález č. 13".
  new RegExp(CZ_US_REPORT_SOURCE, "gu"),
  new RegExp(CZ_US_REPORT_VOLUME_SOURCE, "gu"),

  // Generic: "rozsudek č.j. 5 As 123/2020"; registrars also write "č. j.:
  // 137 Ex 1850/23", administrative senates glue the digit straight to
  // the registry letter ("6A 242/2016", "9Afs 44/2011", "2T 190/2017"),
  // and consolidated proceedings join two case numbers with a comma
  // before the shared year ("36 Co 52,53/2023", "27 Co 116, 119/2007").
  new RegExp(
    String.raw`${CZ_FILE_NUMBER_PREFIX_SOURCE}${CASE_NUMBER_BODY_COMMA}`,
    "gu",
  ),

  CZ_FILE_NUMBER_LETTER_FIRST_PATTERN,

  // Insolvency filings cite another court's case with that court's own
  // registry code before the docket: "č. j. KSCB 26 INS 8270/2018"
  // (Krajský soud v Českých Budějovicích), "č. j. KSHK 33 INS
  // 21809/2019" (Krajský soud v Hradci Králové). The code stays inside
  // the caseNumber capture rather than being a stripped label, because
  // insolvency docket numbers are unique only within the issuing court:
  // dropping the code would fold two different courts' cases into one
  // dedup key whenever they happen to share a senate/registry/docket/
  // year. The code is a bounded 2-5 letter uppercase run so it cannot
  // swallow ordinary prose before an unprefixed case number.
  new RegExp(
    String.raw`${CZ_FILE_NUMBER_PREFIX_SOURCE}(?<caseNumber>[A-Z]{2,5}\s{1,3}\d{1,3}\s{0,3}\p{L}{1,6}[\s/]{1,3}\d{1,6}(?:[,/]\s{0,3}\d{1,6})?\/\d{2,4})(?!\d)`,
    "gu",
  ),

  // Slovak file number: "č. k. 4 Obo 48/02" (číslo konania), the Slovak
  // counterpart to the Czech č. j. above. Lower-court Slovak decisions are
  // sometimes cited only by this file number, with no accompanying sp.
  // zn. form, so without this pattern the citation is dropped entirely.
  new RegExp(String.raw`[čc]\.\s*k\.:?\s*${CASE_NUMBER_BODY}`, "gu"),

  PL_PREFIXED_PATTERN,
  PL_THREE_TOKEN_PATTERN,
  PL_TK_PATTERN,
  PL_TK_BARE_PATTERN,
  ...CUE_GATED_CITATION_PATTERNS.map(({ pattern }) => pattern),
  PL_KIO_PATTERN,
  PL_BARE_SYMBOL_PATTERN,
  PL_NSA_WSA_PATTERN,
  PL_NSA_WSA_DOTTED_PATTERN,
  PL_NSA_SEATLESS_PATTERN,
  PL_NSA_PRE_REFORM_RESOLUTION_PATTERN,

  // Polish case number without prefix: "II CSK 123/20", "II ACa 45/20",
  // "I CSK 379/08" (Supreme Court chambers I-VII are frequently a single
  // Roman digit, and such bare citations -- no "sygn. akt" -- are the
  // normal way one decision cites another in its reasoning), "IIIU
  // 1113/13" (labor/social-insurance division glued to the roman numeral
  // with no space, only ever a single uppercase letter in that glued
  // shape). The spaced division code is an uppercase chamber code (CSK,
  // KK, CSKP) or an uppercase code with an appellate suffix (ACa, ACz,
  // AKa); requiring that shape (and requiring a space before a
  // multi-purpose single letter) stops ordinary mixed-case prose like
  // "Article XV See 12/20" from being captured as a phantom citation. The
  // gap before a multi-letter division is bounded (1-3 characters, not
  // unbounded `\s+`), matching PL_TK_PATTERN/PL_TK_BARE_PATTERN's
  // phantom-duplicate lookbehind exactly: this bare (no "sygn.") form
  // combines a Tribunal-symbol-shaped division ("II SK 12/20") into one
  // citation the same way the prefixed pattern does, so it must stop
  // combining beyond the same gap the lookbehind can still recognize, or
  // the symbol at the tail phantom-duplicates as a second citation.
  /\b[IVX]{1,4}(?:\s{1,3}(?:[A-Z]{2,5}|[A-Z]{1,4}[az])|[A-Z])\s+\d{1,6}\/\d{2,4}\b/gu,

  // Hungarian court docket: "Pfv.III.20.123/2019/5", "5.Gf.40.014/2023/15".
  // No leading letter, digit or dot, so the match starts at the panel number
  // when there is one rather than at the registry after it. Nothing may follow
  // the document number that would make it part of a longer token: a
  // prosecutor's file shares the shape and adds a dashed suffix
  // ("Bf.90/2009/1-I.").
  new RegExp(
    String.raw`(?<![\p{L}\d.])(?<caseNumber>${HU_DOCKET_SOURCE})(?![${CITATION_DASH_CLASS}\d/])`,
    "gu",
  ),

  new RegExp(HU_REPORTER_CITATION_SOURCE, "gu"),
  new RegExp(HU_UNIFORMITY_SOURCE, "gu"),
  new RegExp(HU_UNIFORMITY_SERIES_FIRST_SOURCE, "gu"),
  new RegExp(HU_OPINION_SOURCE, "gu"),
  new RegExp(HU_OPINION_SERIES_FIRST_SOURCE, "gu"),
  new RegExp(HU_CONSTITUTIONAL_SOURCE, "gu"),

  // Neutral citations: bracketed year, one to three court/division tokens,
  // then the decision number (for example "[2024] Example Court 12"). The
  // bracketed year and final number keep this narrower than an ordinary
  // title or parenthetical date.
  /\[\d{4}\]\s+[A-Z][A-Za-z]{1,9}(?:\s+[A-Z][A-Za-z]{1,9}){0,2}\s+\d{1,6}\b/gu,
];

const DASH_RE = new RegExp(`[${DECISION_DASH_CLASS_SOURCE}]`, "gu");

/**
 * The publications office typesets CJEU numbers with U+2011 or an em/en
 * dash; the corpus stores the ASCII form. Comparisons and dedup keys must
 * not treat the different spellings as different citations.
 */
const normalizeDashes = (text: string): string => text.replace(DASH_RE, "-");

/**
 * Matches a Czech/Slovak numeric-first case number after whitespace and
 * dot normalization, splitting it into its three components so the dedup
 * key can rebuild them with one canonical separator.
 */
/**
 * Registers whose decisions the publisher stores under another spelling than
 * the one the courts print, keyed by the printed spelling (lowercased). The
 * Czech Supreme Court's insolvency register is printed "NSČR" in judgments
 * ("sen. zn. 29 NSČR 112/2013"), while its own database, and the ECLI it
 * assigns (`29.NSCR.112.2013`), spell it "NSCR"; the stored case number takes
 * that spelling. Without the fold a citation keyed `29nsčr/…` never meets the
 * decision keyed `29nscr/…`. The fold is per register rather than a blanket
 * diacritic strip, because other registers (the Slovak "Sžo") are stored with
 * their diacritic and their stored keys must keep matching.
 */
const REGISTER_KEY_SPELLINGS: ReadonlyMap<string, string> = new Map([
  ["nsčr", "nscr"],
]);

const SEPARATOR_NORMALIZE_RE =
  /^(?<number>\d{1,3})\s?(?<registry>\p{L}{1,6})[\s/](?<docket>\d{1,6}\/\d{2,4})$/u;

/**
 * Matches a Slovak numeric-first case number whose compound register is
 * printed in separate words ("4 M Cdo 15/2010", "1 Tdo V 14/2007", "2 Cdo Pr
 * 3/2016", "1 M Obdo V 13/2005"), so the dedup key can rebuild it as the one
 * word the glued spelling already keys under ("1MObdoV/13/2005"). The panel
 * may be glued too, because "MObdoPr" is one letter wider than
 * `SEPARATOR_NORMALIZE_RE` reads. A register with neither part is that
 * pattern's. Case-insensitive because this normalizer also runs on stored
 * publisher text and on lowercased input.
 */
const SPACED_COMPOUND_REGISTER_RE =
  /^(?<number>\d{1,3})\s?(?<panel>M\s?)?(?<registry>\p{L}{1,6})(?:\s(?<part>V|Pr))?[\s/](?<docket>\d{1,6}\/\d{2,4})$/iu;

/**
 * Matches a Czech/Slovak numeric-first case number whose docket joins a
 * second consolidated docket, comma- or slash-separated, sharing the
 * trailing year ("52,53/2023" or "52/53/2023"), after whitespace/comma
 * normalization. The dedup key always rebuilds the join with a comma,
 * regardless of the source separator, so "36 Co 52,53/2023" and
 * "36 Co 52/53/2023" resolve to one key.
 */
const CONSOLIDATED_DOCKET_NORMALIZE_RE =
  /^(?<number>\d{1,3})\s?(?<registry>\p{L}{1,6})[\s/](?<docket1>\d{1,6})[,/](?<docket2>\d{1,6})\/(?<year>\d{2,4})$/u;

/**
 * Matches a court-code-prefixed Czech numeric-first case number (the
 * insolvency "KSCB 26 INS 8270/2018" shape) after whitespace and dot
 * normalization, splitting off the issuing court's registry code so the
 * dedup key can rebuild the numeric body with one canonical separator
 * while keeping the code itself: it is what makes the docket unique to
 * begin with (rule 17), not a label to strip. "KSCB 26 INS 8270/2018"
 * and "KSCB 26INS/8270/2018" must resolve to the same key. Case-
 * insensitive: this normalizer also runs on a decision's own stored
 * `caseNumber` (via `isSelfCitation`), which is publisher text, not
 * extractor output, so it is never guaranteed to carry the extractor's
 * all-uppercase code spelling ("Msph" vs "MSPH"). The final
 * `.toLowerCase()` on the assembled key already folds the casing, so
 * matching case-insensitively here is enough -- no need to normalize
 * the captured code itself. The registry-to-docket gap accepts a 1-3
 * character run of the extraction pattern's own `[\s/]{1,3}` class, not
 * a single character: the generic whitespace-around-a-slash cleanup
 * above strips space adjacent to each slash but never merges adjacent
 * slashes themselves, so a repeated-slash OCR artifact ("INS//8270")
 * survives as literal "//" into this regex.
 */
const COURT_CODE_NORMALIZE_RE =
  /^(?<code>[A-Z]{2,5})\s(?<number>\d{1,3})\s?(?<registry>\p{L}{1,6})[\s/]{1,3}(?<docket>\d{1,6}\/\d{2,4})$/iu;

/**
 * Matches a court-code-prefixed case number whose docket joins a second
 * consolidated docket, comma- or slash-separated, sharing the trailing
 * year -- the same join the court-code-prefixed extraction pattern
 * accepts (mirroring CASE_NUMBER_BODY_COMMA), now with the issuing
 * court's registry code in front: "KSCB 26 INS 8270,8271/2018" and
 * "KSCB 26 INS 8270/8271/2018" resolve to one key. Same 1-3 character
 * registry-to-docket gap as `COURT_CODE_NORMALIZE_RE`, for the same
 * repeated-slash reason.
 */
const COURT_CODE_CONSOLIDATED_NORMALIZE_RE =
  /^(?<code>[A-Z]{2,5})\s(?<number>\d{1,3})\s?(?<registry>\p{L}{1,6})[\s/]{1,3}(?<docket1>\d{1,6})[,/](?<docket2>\d{1,6})\/(?<year>\d{2,4})$/iu;

/**
 * Matches a Czech/Slovak Constitutional Court case number (chamber,
 * "ÚS" or the diacritic-dropped "US", optional plenary "-st." infix,
 * then the docket) after whitespace/dot normalization, so the dedup key
 * can rebuild it with one canonical (glued, diacritic-restored) spelling:
 * "II.ÚS/251/04", "II.ÚS 251/04", and "II. ÚS 251/04" (the dot before
 * a space is already stripped upstream) all resolve to the same key, and
 * the diacritic-dropped "III.US 364/2017" folds to the same key as
 * "III. ÚS 364/2017". The court's case lists also glue the mark to the
 * number ("II.ÚS55/98", "PL.ÚS3/2019"), and a reader types any of these in
 * lower case; every spelling keys as the docket grammar's formatted one, which
 * is what the identity lookup searches. Stored citationText is never touched
 * by this -- only the dedup key folds the diacritic.
 *
 * The infix's own trailing dot is optional ("-st\.?", not "-st\."): the
 * upstream trailing-dot-strip step (below) also fires on "t." when it is
 * itself followed by whitespace or a slash (as it always is here, right
 * before the docket), so the dot is already gone by the time this regex
 * runs for most spellings. Requiring it literally would make the infix
 * fail to match and silently fall through to the plain (non-standpoint)
 * reconstruction, colliding a plenary standpoint with an ordinary nález
 * sharing the same digits.
 */
const US_CASE_RE =
  /^(?<chamber>[IVX]{1,4}|PL)\.?\s?[ÚU]S(?<infix>-st\.?)?[\s/]?(?<docket>\d{1,5}\/\d{2,4})$/iu;

/**
 * Matches a Polish roman-numeral-chamber case number after whitespace
 * normalization, splitting off the chamber from the division code so the
 * dedup key can rebuild the boundary with one canonical (glued) spelling:
 * "IC 1523/96" (glued) and "I C 1523/96" (spaced) must share one key. The
 * space before the division's own docket is likewise optional, so a
 * division glued directly to the docket ("IV P648/03") still matches,
 * alongside the spaced form ("IV P 648/03").
 */
const POLISH_ROMAN_DIVISION_RE =
  /^(?<roman>[IVX]{1,6})\s?(?<division>[A-Za-z]{1,5}\s?.*)$/u;

/**
 * Some Polish division codes are themselves two tokens separated by a
 * space or a slash (an appellate/labor qualifier plus the base code, e.g.
 * "A Ua" or "A/Ua"), which courts also glue together ("AUa"). Applied to
 * the `division` group of `POLISH_ROMAN_DIVISION_RE`, this collapses the
 * first two-token gap to the same glued spelling so "III A Ua 2389/02",
 * "III A/Ua 2389/02", and "III AUa 2389/02" all resolve to one dedup key.
 * The second token is a letter run, never digits, so this never matches
 * an ordinary single-token division directly followed by the docket
 * number ("CSK 123/20"). The second token is any letter run, so an
 * administrative court's non-ASCII seat folds the same way ("II SA/Łd
 * 123/20" keys as "iisałd 123/20", like "II SA/Wa" as "iisawa").
 */
const POLISH_TWO_WORD_DIVISION_RE =
  /^(?<div1>[A-Za-z]{1,4})[\s/](?<div2>\p{L}{1,5})(?<rest>\s\d.*)$/u;

/**
 * Matches a single-token Polish division code directly followed by the
 * docket, glued or separated by a space ("P648/03" vs "P 648/03"),
 * within the `division` group of `POLISH_ROMAN_DIVISION_RE`. Only tried
 * once the two-token check above has failed. Reconstructs with one space
 * regardless of the source spacing, so "sygn. akt: IV P648/03" and
 * "sygn. akt IV P 648/03" resolve to one dedup key.
 */
const POLISH_LETTERS_DOCKET_RE =
  /^(?<letters>[A-Za-z]{1,5})\s?(?<docket>\d.*)$/u;

/**
 * A Hungarian docket's key: registry, register number, year and document,
 * in the spelling the publisher's listing stores as the case number
 * (`Gfv.30091/2025/4`).
 *
 * The panel number, the panel numeral and the thousands dot are how the
 * courts print the same number (`Gfv.VI.30.091/2025/4`): the listing drops
 * them, so they are not part of the file's identity, and a key that kept them
 * would miss every decision whose citation spells the docket the way the
 * courts do. The key of a listed case number is the lowercased case number
 * itself, which is what `citation_key` and the case-number identifier rows
 * already hold. The document number stays: the listing keys each decision by
 * it, and it is what tells the decisions of one file apart.
 */
const hungarianDocketKey = (parts: RegExpGroups): string =>
  `${requiredGroup(parts, "registry")}.${requiredGroup(parts, "register").replace(".", "")}/${requiredGroup(parts, "year")}/${requiredGroup(parts, "document")}`.toLowerCase();

/**
 * Collapse spelling variants that would otherwise fracture one real
 * citation into several dedup keys:
 *  - soft hyphens (U+00AD) and NBSP (U+00A0), both seen in the corpus
 *    from PDF text extraction, never load-bearing;
 *  - whitespace runs, including a line-wrap newline landing inside a
 *    matched span ("21\nCdo 1234/2020" vs "21 Cdo 1234/2020");
 *  - whitespace around a hyphen ("C - 679/18", "C- 679/18" -> "C-679/18",
 *    "ÚS – st." -> "ÚS-st.");
 *  - whitespace around a slash ("U 1 /86" -> "U 1/86");
 *  - whitespace after a comma in a consolidated docket ("52, 53/2023" ->
 *    "52,53/2023");
 *  - a trailing dot on a registry abbreviation ("Spr." vs "Spr", "K." vs
 *    "K");
 *  - letter-case differences between an all-caps header and body text;
 *  - the separator between a case's registry code and its docket number,
 *    which filings write as a space or a slash interchangeably ("5 Cdo
 *    260/2008" vs "5Cdo/260/2008", "10C 84/97" vs "10C/84/97", "6CoE
 *    14/2007" vs "6 CoE 14/2007" vs "6CoE/14/2007"), including when a
 *    court registry code leads the number ("KSCB 26 INS 8270/2018" vs
 *    "KSCB 26INS/8270/2018"), including a court-code-prefixed
 *    consolidated docket join ("KSCB 26 INS 8270,8271/2018" vs "KSCB 26
 *    INS 8270/8271/2018");
 *  - the words of a Slovak compound register, spaced or glued ("1 M Obdo V
 *    13/2005" vs "1MObdoV/13/2005", "1 Tdo V 14/2007" vs "1 TdoV 14/2007");
 *  - the boundary between a Polish roman-numeral chamber and its division
 *    code, glued or spaced ("IC 1523/96" vs "I C 1523/96"), including a
 *    two-token division code ("III A Ua 2389/02" vs "III AUa 2389/02") and
 *    the division-to-docket join ("IV P648/03" vs "IV P 648/03");
 *  - the dot/space/slash boundary and diacritic in a Constitutional Court
 *    citation ("II.ÚS/251/04", "II.ÚS 251/04", "II. ÚS 251/04", and the
 *    diacritic-dropped "III.US 364/2017" all fold to one key);
 *  - the join between two consolidated docket numbers, comma- or
 *    slash-separated ("36 Co 52,53/2023" vs "36 Co 52/53/2023");
 *  - a Hungarian docket's panel number, panel numeral and thousands dot
 *    ("5.Pf.III.20.123/2019/4" vs "Pf.20123/2019/4"); see
 *    `hungarianDocketKey`;
 *  - the spellings of one Hungarian uniformity decision, opinion or reporter
 *    entry ("4/2021. PJE" vs "4.2021.PJE", "EBH 2018.K.17." vs
 *    "EBH.2018.K.17"); see `hungarianSeriesKey`.
 */
const canonicalizeDedupKey = (text: string): string => {
  const normalized = normalizeUnicode(normalizeDashes(text), "NFC")
    .replace(/­/gu, "") // soft hyphen: invisible, never load-bearing
    .replace(/\u00A0/gu, " ") // NBSP -> space
    .replace(/\s+/gu, " ") // collapse line-wraps and repeated spaces
    .replace(/\s{0,4}-\s{0,4}/gu, "-") // collapse whitespace around a hyphen
    .replace(/\s{0,4}\/\s{0,4}/gu, "/") // collapse whitespace around a slash
    .replace(/,\s{0,3}/gu, ",") // "52, 53/2023" -> "52,53/2023"
    .trim();
  // A leading `N/` some registers print ahead of an administrative docket
  // ("12/II SA/Po 1234/99") is not part of it.
  const undotted = foldPolishDottedRegister(normalized);
  const spaced = polishAdministrativeDocketOf(undotted) ?? normalized;

  // Read before the registry dot is stripped below: in a Hungarian docket
  // that dot is the separator ("Pfv. 20.187/2017/12").
  const hungarian = HU_DOCKET_PARTS_RE.exec(spaced)?.groups;
  if (hungarian !== undefined) {
    return hungarianDocketKey(hungarian);
  }
  const hungarianSeries = hungarianSeriesKey(spaced);
  if (hungarianSeries !== null) {
    return hungarianSeries;
  }
  // A Tribunal docket's dot is not part of it, glued ("K.2/19") or spaced.
  // `KIO/UZP` and `KIO UZP` are one register, as the search grammar keys it.
  const kio = polishKioDocketKey(spaced);
  if (kio !== null) {
    return kio;
  }
  const constitutional = polishConstitutionalDocketKey(spaced);
  if (constitutional !== null) {
    return constitutional;
  }

  const cleaned = spaced
    .replace(/(\p{L})\.(?=[\s/]|$)/gu, "$1") // "Spr." / "K." -> "Spr" / "K"
    .trim();

  const compound = SPACED_COMPOUND_REGISTER_RE.exec(cleaned)?.groups;
  if (
    compound !== undefined &&
    (compound["panel"] !== undefined || compound["part"] !== undefined)
  ) {
    const panel = compound["panel"]?.trim() ?? "";
    const canonical = `${requiredGroup(compound, "number")}${panel}${requiredGroup(compound, "registry")}${compound["part"] ?? ""}/${requiredGroup(compound, "docket")}`;
    return canonical.toLowerCase();
  }

  const numeric = SEPARATOR_NORMALIZE_RE.exec(cleaned);
  if (numeric?.groups) {
    const registry = requiredGroup(numeric.groups, "registry").toLowerCase();
    const canonical = `${requiredGroup(numeric.groups, "number")}${REGISTER_KEY_SPELLINGS.get(registry) ?? registry}/${requiredGroup(numeric.groups, "docket")}`;
    return canonical.toLowerCase();
  }

  const consolidated = CONSOLIDATED_DOCKET_NORMALIZE_RE.exec(cleaned);
  if (consolidated?.groups) {
    const registry = requiredGroup(
      consolidated.groups,
      "registry",
    ).toLowerCase();
    const canonical = `${requiredGroup(consolidated.groups, "number")}${REGISTER_KEY_SPELLINGS.get(registry) ?? registry}/${requiredGroup(consolidated.groups, "docket1")},${requiredGroup(consolidated.groups, "docket2")}/${requiredGroup(consolidated.groups, "year")}`;
    return canonical.toLowerCase();
  }

  const courtCode = COURT_CODE_NORMALIZE_RE.exec(cleaned);
  if (courtCode?.groups) {
    const canonical = `${requiredGroup(courtCode.groups, "code")} ${requiredGroup(courtCode.groups, "number")}${requiredGroup(courtCode.groups, "registry")}/${requiredGroup(courtCode.groups, "docket")}`;
    return canonical.toLowerCase();
  }

  const courtCodeConsolidated =
    COURT_CODE_CONSOLIDATED_NORMALIZE_RE.exec(cleaned);
  if (courtCodeConsolidated?.groups) {
    const canonical = `${requiredGroup(courtCodeConsolidated.groups, "code")} ${requiredGroup(courtCodeConsolidated.groups, "number")}${requiredGroup(courtCodeConsolidated.groups, "registry")}/${requiredGroup(courtCodeConsolidated.groups, "docket1")},${requiredGroup(courtCodeConsolidated.groups, "docket2")}/${requiredGroup(courtCodeConsolidated.groups, "year")}`;
    return canonical.toLowerCase();
  }

  const usCase = US_CASE_RE.exec(cleaned);
  if (usCase?.groups) {
    const canonical = `${requiredGroup(usCase.groups, "chamber")}ÚS${usCase.groups["infix"] ?? ""}${requiredGroup(usCase.groups, "docket")}`;
    return canonical.toLowerCase();
  }

  const romanDivision = POLISH_ROMAN_DIVISION_RE.exec(cleaned);
  const roman = romanDivision?.groups?.["roman"];
  const divisionRaw = romanDivision?.groups?.["division"];
  if (roman !== undefined && divisionRaw !== undefined) {
    const twoWord = POLISH_TWO_WORD_DIVISION_RE.exec(divisionRaw)?.groups;
    if (
      twoWord?.["div1"] !== undefined &&
      twoWord["div2"] !== undefined &&
      twoWord["rest"] !== undefined
    ) {
      const division = `${twoWord["div1"]}${twoWord["div2"]}${twoWord["rest"]}`;
      return `${roman}${division}`.toLowerCase();
    }

    const lettersDocket = POLISH_LETTERS_DOCKET_RE.exec(divisionRaw)?.groups;
    const division =
      lettersDocket?.["letters"] !== undefined &&
      lettersDocket["docket"] !== undefined
        ? `${lettersDocket["letters"]} ${lettersDocket["docket"]}`
        : divisionRaw;
    return `${roman}${division}`.toLowerCase();
  }

  const canonical = cleaned;

  return canonical.toLowerCase();
};

type DecisionMetadata = {
  caseNumber: string;
  /** Absent means a docket. */
  caseNumberType?: DecisionPrimaryReferenceType | undefined;
  ecli?: string | null;
  identifiers?: DecisionIdentifiers | undefined;
  /**
   * The decision's country, required: a caller without one would silently
   * compare reporter citations by a key the rows are not written under. Identifiers are told apart by the key
   * `normalizeDecisionIdentifierIn` gives them there, the key the identifier
   * rows are written under, so two spellings of one reference (`10 A. 5`,
   * `10 Atl. 5`) become one row rather than a primary-key collision.
   */
  jurisdiction: string;
};

type StoredDecisionMetadata = {
  caseNumber: string;
  caseNumberType: DecisionPrimaryReferenceType;
  ecli: string | null;
  jurisdiction: string;
  metadata: Record<string, unknown>;
};

const PUBLISHER_CASE_NUMBER_ALIASES_METADATA_KEY = "additionalCaseNumbers";
const LEGACY_DECISION_IDENTIFIER_MAX_COUNT = 32;

export const decisionIdentifiersFromMetadata = ({
  caseNumber,
  caseNumberType = DEFAULT_PRIMARY_REFERENCE_TYPE,
  ecli,
  identifiers,
  jurisdiction,
}: DecisionMetadata): DecisionIdentifiers => {
  const caseNumberIdentifier = primaryDecisionIdentifier({
    caseNumber,
    caseNumberType,
  });

  const candidates: DecisionIdentifier[] = [
    caseNumberIdentifier,
    ...(ecli
      ? [{ type: DECISION_IDENTIFIER_TYPES.ECLI, value: ecli } as const]
      : []),
  ];
  if (identifiers !== undefined) {
    pushEach(candidates, identifiers);
  }
  const normalizedCaseNumber = normalizeDecisionIdentifierIn(
    jurisdiction,
    caseNumberIdentifier,
  );
  if (!normalizedCaseNumber) {
    throw new UnpersistableDecisionFieldError({
      message: "Decision case number has no searchable content",
      field: UNPERSISTABLE_DECISION_FIELDS.IDENTIFIER,
    });
  }
  const seen = new Set([
    `${caseNumberIdentifier.type}:${normalizedCaseNumber}`,
  ]);
  const additional = candidates.slice(1).filter((identifier) => {
    // The first spelling of a reference is kept (the primary before any
    // other); a later spelling of the same reference stays in the stored
    // publisher identifiers, not in the rows.
    const normalized = normalizeDecisionIdentifierIn(jurisdiction, identifier);
    if (!normalized) {
      return false;
    }
    const key = `${identifier.type}:${normalized}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  if (additional.length >= DECISION_IDENTIFIER_STORED_MAX_COUNT) {
    throw new UnpersistableDecisionFieldError({
      message: "Decision has too many identifiers",
      field: UNPERSISTABLE_DECISION_FIELDS.IDENTIFIER_COUNT,
    });
  }
  return [caseNumberIdentifier, ...additional];
};

/** Every independently citable Czech reporter reference in a composite label. */
export const czechReporterIdentifiersFromCitationLabel = (
  citation: string,
): DecisionIdentifiers | null => {
  const values = citation.match(
    new RegExp(CZECH_REPORTER_CITATION_SOURCE, "giu"),
  );
  if (values === null) {
    return null;
  }
  const [first, ...rest] = values;
  return [
    {
      type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      value: first,
    },
    ...rest.map((value) => ({
      type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      value,
    })),
  ];
};

const expandCompositeReporterIdentifier = (
  identifier: DecisionIdentifier,
): readonly DecisionIdentifier[] => {
  if (identifier.type !== DECISION_IDENTIFIER_TYPES.REPORTER_CITATION) {
    return [identifier];
  }
  return (
    czechReporterIdentifiersFromCitationLabel(identifier.value) ?? [identifier]
  );
};

const decisionIdentifiersFromStoredCandidates = (
  fields: Omit<StoredDecisionMetadata, "metadata">,
  candidates: readonly DecisionIdentifier[],
): DecisionIdentifiers => {
  const docketIdentifiers = readsUsReporterCitations(fields.jurisdiction)
    ? [primaryDecisionIdentifier(fields), ...candidates].flatMap(
        (identifier) =>
          identifier.type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER
            ? docketIdentifierSpellings(readCaseNumberList(identifier.value))
                .filter((value) => value !== identifier.value)
                .map((value) => ({ type: identifier.type, value }))
            : [],
      )
    : [];
  // Keep the persisted spellings ahead of derived aliases so the canonical
  // writer retains the publisher's first spelling for each key.
  const [first, ...rest] = [...candidates, ...docketIdentifiers];
  return decisionIdentifiersFromMetadata({
    ...fields,
    identifiers: first === undefined ? undefined : [first, ...rest],
  });
};

export const decisionIdentifiersFromStoredMetadata = ({
  caseNumber,
  caseNumberType,
  ecli,
  jurisdiction,
  metadata,
}: StoredDecisionMetadata): DecisionIdentifiers => {
  const persistedIdentifiers =
    decisionIdentifiersFromPersistedMetadata(metadata);
  if (persistedIdentifiers !== null) {
    const expandedIdentifiers = persistedIdentifiers.flatMap(
      expandCompositeReporterIdentifier,
    );
    return decisionIdentifiersFromStoredCandidates(
      { caseNumber, caseNumberType, ecli, jurisdiction },
      expandedIdentifiers,
    );
  }
  const storedAliasesValue =
    metadata[PUBLISHER_CASE_NUMBER_ALIASES_METADATA_KEY];
  const legacyReporterCitation = metadata["citation"];
  // Array.isArray narrows to any[]; keep publisher-owned JSON unknown until
  // each candidate passes the shared identifier schema.
  const storedAliases: unknown[] = Array.isArray(storedAliasesValue)
    ? storedAliasesValue
    : [];

  const reporterIdentifierCandidate = {
    type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    value: legacyReporterCitation,
  };
  const reporterIdentifiers = [
    ...(isDecisionIdentifier(reporterIdentifierCandidate)
      ? expandCompositeReporterIdentifier(reporterIdentifierCandidate)
      : []),
    ...czechConstitutionalIdentifiersFromParallelCitations(
      czechConstitutionalParallelCitations(metadata),
    ),
  ];
  const capacity =
    LEGACY_DECISION_IDENTIFIER_MAX_COUNT -
    (ecli ? 2 : 1) -
    reporterIdentifiers.length;
  // A docket alias that spells the primary docket again is dropped here; a
  // non-docket primary has no docket spelling to collide with.
  const seen = new Set(
    primaryReferenceIsDocket(caseNumberType)
      ? [
          normalizeDecisionIdentifier({
            type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            value: caseNumber,
          }),
        ]
      : [],
  );
  const aliases: DecisionIdentifier[] = [];
  for (const value of storedAliases) {
    if (aliases.length >= capacity) {
      break;
    }
    const candidate = {
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value,
    };
    if (!isDecisionIdentifier(candidate)) {
      continue;
    }
    const normalized = normalizeDecisionIdentifier(candidate);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    aliases.push(candidate);
  }
  return decisionIdentifiersFromStoredCandidates(
    { caseNumber, caseNumberType, ecli, jurisdiction },
    [...aliases, ...reporterIdentifiers],
  );
};

/**
 * Canonical comparison key for a citation or case number: prefix
 * stripped, then run through `canonicalizeDedupKey`. Exported so callers
 * needing the bare case number for display or comparison share the exact
 * same normalization as the extractor's own dedup key.
 */
export const bareCitationKey = (text: string): string =>
  canonicalizeDedupKey(stripCitationPrefix(text));

const caseNumberKeyIn = (jurisdiction: string | undefined, value: string) =>
  readsUsReporterCitations(jurisdiction)
    ? (normalizeUsDocketKeys(value, "reference").at(0) ?? "")
    : bareCitationKey(value);

/**
 * The value that goes in a `citation_key` column, for every writer of one.
 *
 * Null, never the empty string, when the text does not canonicalize. The two
 * spellings are not interchangeable: null keeps a row out of the resolver's
 * equality join, while '' matches every other row that also failed to
 * canonicalize, drawing edges between unrelated cases. Two writers once
 * disagreed about which to use, so the choice lives here rather than at each
 * call site, and the database refuses the loser (`citation_key <> ''`).
 */
export const citationKeyOf = (
  text: string,
  docketJurisdiction?: string,
): string | null =>
  boundedCitationKey(caseNumberKeyIn(docketJurisdiction, text));

/**
 * A decision's own `citation_key`: its docket's key, and none where the
 * primary reference is not a docket. Citations reach such a decision through
 * its typed identifiers instead. A reference whose key would not fit the
 * column is no docket a citation could name, so it gets no key either.
 */
export const decisionCitationKeyOf = ({
  caseNumber,
  caseNumberType,
  country,
}: {
  caseNumber: string;
  caseNumberType: DecisionPrimaryReferenceType;
  country?: string;
}): string | null =>
  primaryReferenceIsDocket(caseNumberType)
    ? citationKeyOf(caseNumber, country)
    : null;

export const normalizeDecisionIdentifier = (
  identifier: DecisionIdentifier,
): string => {
  switch (identifier.type) {
    case DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER:
    case DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER:
    case DECISION_IDENTIFIER_TYPES.CASE_NUMBER:
      return bareCitationKey(identifier.value);
    case DECISION_IDENTIFIER_TYPES.SOURCE_RECORD:
    case DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER:
    case DECISION_IDENTIFIER_TYPES.ECLI:
    case DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION:
      return normalizeStructuredDecisionIdentifier(identifier);
    case DECISION_IDENTIFIER_TYPES.REPORTER_CITATION:
      return normalizeStructuredDecisionIdentifier({
        type: identifier.type,
        value:
          hungarianConstitutionalDesignation(identifier.value) ??
          czechConstitutionalDesignation(identifier.value) ??
          identifier.value,
      });
    default: {
      identifier satisfies never;
      return panic(`Unhandled decision identifier: ${String(identifier)}`);
    }
  }
};

export const normalizeDecisionIdentifierValue = (
  type: DecisionIdentifierType,
  value: string,
): string => {
  switch (type) {
    case DECISION_IDENTIFIER_TYPES.SOURCE_RECORD:
      return value;
    case DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER:
      return normalizeDecisionIdentifier({ type, value });
    case DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER:
      return normalizeDecisionIdentifier({ type, value });
    case DECISION_IDENTIFIER_TYPES.CASE_NUMBER:
      return normalizeDecisionIdentifier({ type, value });
    case DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER:
      return normalizeDecisionIdentifier({ type, value });
    case DECISION_IDENTIFIER_TYPES.ECLI:
      return normalizeDecisionIdentifier({ type, value });
    case DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION:
      return normalizeDecisionIdentifier({ type, value });
    case DECISION_IDENTIFIER_TYPES.REPORTER_CITATION:
      return normalizeDecisionIdentifier({ type, value });
    default: {
      (type) satisfies never;
      return panic(`Unhandled decision identifier type: ${String(type)}`);
    }
  }
};

/**
 * An identifier's stored key in the jurisdiction that holds it. Decision
 * identifier rows are written through it, by ingestion and by the backfill,
 * and exact lookup and search read through it, so writer and reader agree.
 * Reporter jurisdictions key each citation through the grammar resolve reads,
 * so publication spellings and pins name the same entry. Other types and
 * unclaimed reporter values keep their existing normalization.
 */
export const normalizeDecisionIdentifierIn = (
  jurisdiction: string | undefined,
  identifier: DecisionIdentifier,
): string => {
  if (identifier.type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
    return caseNumberKeyIn(jurisdiction, identifier.value);
  }
  if (identifier.type !== DECISION_IDENTIFIER_TYPES.REPORTER_CITATION) {
    return normalizeDecisionIdentifier(identifier);
  }
  const canonical = decisionReporterGrammarForJurisdiction(
    jurisdiction,
  )?.canonicalCitation(identifier.value);
  if (
    readsUsReporterCitations(jurisdiction) ||
    (canonical !== null && canonical !== undefined)
  ) {
    return normalizeStructuredDecisionIdentifier({
      type: identifier.type,
      value: canonical ?? identifier.value,
    });
  }
  return normalizeDecisionIdentifier(identifier);
};

/** `normalizeDecisionIdentifierIn` for a value whose type is known apart. */
export const normalizeDecisionIdentifierValueIn = (
  jurisdiction: string | undefined,
  type: DecisionIdentifierType,
  value: string,
): string =>
  type === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION ||
  type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER
    ? normalizeDecisionIdentifierIn(jurisdiction, { type, value })
    : normalizeDecisionIdentifierValue(type, value);

/**
 * Check whether a citation text refers to the same decision that
 * contains it (self-citation).
 */
export const isSelfCitation = (
  citationText: string,
  identifiers: DecisionIdentifiers,
): boolean =>
  identifiers.some(
    (identifier) =>
      isCitableDecisionIdentifier(identifier.type) &&
      normalizeDecisionIdentifierValue(identifier.type, citationText) ===
        normalizeDecisionIdentifier(identifier),
  );

export const decisionIdentifierTypeOfCitation = (
  citationText: string,
): DecisionIdentifierType => {
  if (/^(?:ECLI:|EU:[CTF]:|CE:ECHR:)/u.test(citationText)) {
    return DECISION_IDENTIFIER_TYPES.ECLI;
  }
  if (/^\[\d{4}\]/u.test(citationText)) {
    return DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION;
  }
  if (/\bSb\.\s*(?:rozh\.|NSS|NS)/iu.test(citationText)) {
    return DECISION_IDENTIFIER_TYPES.REPORTER_CITATION;
  }
  // Hungarian uniformity decisions, opinions and reporter entries stay case
  // numbers: the listing stores them as case numbers, and that is the
  // identifier type a citation of one has to join.
  if (hungarianConstitutionalDesignation(citationText) !== null) {
    return DECISION_IDENTIFIER_TYPES.REPORTER_CITATION;
  }
  // A bare gazette number is only ever extracted as a ruling's; see
  // `CZ_US_GAZETTE_SOURCE`.
  if (czechConstitutionalDesignation(citationText) !== null) {
    return DECISION_IDENTIFIER_TYPES.REPORTER_CITATION;
  }
  return DECISION_IDENTIFIER_TYPES.CASE_NUMBER;
};

/**
 * Hints that must agree across every occurrence of one key.
 *
 * A docket attributed to two courts, printed on two sheets, or dated two ways
 * in one text names two decisions. A single value would pick one of them by
 * occurrence order, so a disagreement leaves the key carrying none. Listed
 * rather than settled per field, so a hint added later cannot be the one that
 * quietly keeps whichever spelling it saw first.
 */
const AGREEING_HINTS = [
  "citedCourtHint",
  "citedCourtCountry",
  "citedSheetNumber",
  "citedDecisionDate",
] as const satisfies readonly (keyof ExtractedCitation)[];

type AgreeingHint = (typeof AGREEING_HINTS)[number];

type AgreeingHints = Pick<ExtractedCitation, AgreeingHint>;

/** What a disagreement leaves each hint holding. */
const NO_AGREEING_HINTS: AgreeingHints = {
  citedCourtHint: null,
  citedCourtCountry: null,
  citedSheetNumber: null,
  citedDecisionDate: null,
};

type FoldAgreeingHintOptions<THint extends AgreeingHint> = {
  /** The key's hints so far, updated in place. */
  existing: AgreeingHints;
  /** This occurrence's. */
  observed: AgreeingHints;
  hint: THint;
};

/**
 * Fold one occurrence's hint into its key's; true when the two disagree,
 * which leaves the key without that hint.
 */
const foldAgreeingHint = <THint extends AgreeingHint>({
  existing,
  observed,
  hint,
}: FoldAgreeingHintOptions<THint>): boolean => {
  const value = observed[hint];
  if (value === null) {
    return false;
  }
  if (existing[hint] !== null && existing[hint] !== value) {
    existing[hint] = NO_AGREEING_HINTS[hint];
    return true;
  }
  existing[hint] = value;
  return false;
};

/** Where one key's recorded occurrence sits, for the merge pass below. */
type CitationPosition = {
  sectionIndex: number;
  start: number;
  end: number;
};

/**
 * What may sit between a docket and the collection number naming the same
 * decision: the docket's own sheet suffix, the comma that joins them, and
 * the words saying the decision was published under that number.
 * "č.j. 3 Ads 110/2009-49, č. 2018/2010 Sb. NSS" and "sp. zn. 31 Cdo
 * 3511/2010, uveřejněný pod č. 4/2014 Sb. rozh. obč." are each one citation
 * written twice over; a collection number further away in the sentence is not.
 */
const COLLECTION_AFTER_DOCKET = new RegExp(
  String.raw`^(?: ?[${CITATION_DASH_CLASS}] ?\d{1,4})?\s*[,;]\s*(?:(?:(?:který|jenž)\s+(?:byl\s+)?)?(?:uveřejněn|publikov[aá]n)\p{L}{0,3}\s+pod\s+)?$`,
  "u",
);

/**
 * The same join after a Constitutional Court docket, which the court and
 * those citing it write in more ways: the reporter entry in parentheses,
 * "Pl. ÚS 18/01 (N 53/26 SbNU 73; 234/2002 Sb.)", and the gazette number
 * after the words that say where it was published, "Pl. ÚS 18/01, vyhlášený
 * pod č. 234/2002 Sb.".
 */
const CZ_US_COLLECTION_AFTER_DOCKET =
  /^\s*(?:[,;(]\s*)?(?:(?:(?:který|jenž)\s+)?(?:byl\s+)?(?:vyhlášen|publikov[aá]n|uveřejněn)\p{L}{0,3}(?:\s+ve\s+Sbírce\s+zákonů)?\s+pod\s+[čc]\.\s*)?$/u;

const US_MARK_RE = new RegExp(US_MARK_SOURCE, "u");

/** The join a collection citation may stand in after a docket, if any. */
const collectionJoinAfterDocket = (
  reporter: ExtractedCitation,
): RegExp | null => {
  if (reporter.identifierType !== DECISION_IDENTIFIER_TYPES.REPORTER_CITATION) {
    return null;
  }
  if (CZECH_REPORTER_CITATION_RE.test(reporter.identifierValue)) {
    return COLLECTION_AFTER_DOCKET;
  }
  return czechConstitutionalDesignation(reporter.identifierValue) === null
    ? null
    : CZ_US_COLLECTION_AFTER_DOCKET;
};

/**
 * Fold a collection citation into the docket citation that names the same
 * decision beside it.
 *
 * Both spellings name that decision, so leaving them as two rows puts two
 * edges in the citation graph for one endorsement — and the graph is read
 * for how often a decision is endorsed. The collection mention is absorbed
 * into the docket's citation, which keeps the docket's text and identity:
 * every held decision carries its docket, while a collection number reaches
 * it only once its row records that number, which most rows never do. Taking
 * the collection number as the identity would leave a citation the docket
 * resolves without a target. The date printed with the docket tells the
 * decisions of one file apart.
 *
 * Czech collections only. A Hungarian docket already names one decision (its
 * document number), and the only Hungarian reporter-type citation, a
 * Constitutional Court decision, is never the same decision as a court docket
 * beside it.
 */
const mergeCollectionCitations = ({
  byKey,
  positions,
  sectionText,
}: {
  byKey: Map<string, ExtractedCitation>;
  positions: Map<string, CitationPosition>;
  sectionText: Map<number, string>;
}): void => {
  for (const [reporterKey, reporter] of byKey) {
    const join = collectionJoinAfterDocket(reporter);
    if (join === null) {
      continue;
    }
    const reporterAt = positions.get(reporterKey);
    const text =
      reporterAt === undefined
        ? undefined
        : sectionText.get(reporterAt.sectionIndex);
    if (reporterAt === undefined || text === undefined) {
      continue;
    }
    for (const [docketKey, docket] of byKey) {
      const docketAt = positions.get(docketKey);
      if (
        docket.identifierType !== DECISION_IDENTIFIER_TYPES.CASE_NUMBER ||
        docketAt === undefined ||
        docketAt.sectionIndex !== reporterAt.sectionIndex ||
        docketAt.end > reporterAt.start ||
        (join === CZ_US_COLLECTION_AFTER_DOCKET &&
          !US_MARK_RE.test(docket.identifierValue)) ||
        !join.test(text.slice(docketAt.end, reporterAt.start))
      ) {
        continue;
      }
      byKey.delete(reporterKey);
      break;
    }
  }
};

/** An ECLI printed after a group's numbers, or two that disagreed. */
type CjeuGroupPin = { ecli: string; key: string } | "conflicting";

type CjeuMemberCitationOptions = {
  section: { index: number; text: string };
  caseNumber: string;
  span: { start: number; end: number };
};

/** One case a CJEU reference names, with the hints printed around it. */
const cjeuMemberCitation = ({
  section,
  caseNumber,
  span,
}: CjeuMemberCitationOptions): ExtractedCitation => ({
  citationText: caseNumber,
  sectionIndex: section.index,
  citedDecisionTypeHint: detectCitationDecisionTypeHint(
    section.text,
    span.start,
  ),
  identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  identifierValue: caseNumber,
  citedCourtHint: detectCitationCourtHint(section.text, span.start),
  citedCourtCountry: detectCitationCourtCountry(section.text, span.start),
  citedSheetNumber: detectCitationSheetNumber(section.text, span.end),
  citedDecisionDate: detectCitationDecisionDate(section.text, span.start),
});

type RecordCjeuGroupPinOptions = {
  pins: Map<string, CjeuGroupPin>;
  dedupKey: string;
  ecli: string;
};

/** Pin a case number to the ECLI printed with it, unless another disagrees. */
const recordCjeuGroupPin = ({
  pins,
  dedupKey,
  ecli,
}: RecordCjeuGroupPinOptions): void => {
  const pin = {
    ecli,
    key: normalizeDecisionIdentifierValue(DECISION_IDENTIFIER_TYPES.ECLI, ecli),
  };
  const pinned = pins.get(dedupKey);
  if (pinned === undefined) {
    pins.set(dedupKey, pin);
  } else if (pinned !== "conflicting" && pinned.key !== pin.key) {
    pins.set(dedupKey, "conflicting");
  }
};

/**
 * Read the CJEU's own way of naming several cases in one reference (see
 * `cjeu-citation-groups.ts`) into the citations the patterns found:
 *
 * - every case a group names becomes a citation, the cases a range names
 *   between its two printed ends included;
 * - a case number printed with an ECLI takes the ECLI as its identity. The
 *   number keeps its text, which is what the reader marks; the ECLI decides
 *   which decision it means, because a CJEU case number is shared by the
 *   judgment, the Advocate General's opinion and every order in the case,
 *   and joined cases are filed under the first number alone. Where one text
 *   prints the same number with two ECLIs (a judgment and the opinion before
 *   it), neither pins it, as for every other hint that must agree.
 */
const applyCjeuCitationGroups = ({
  byKey,
  sections,
  language,
}: {
  byKey: Map<string, ExtractedCitation>;
  sections: readonly { index: number; text: string }[];
  language: string | undefined;
}): void => {
  const caseNumberType = DECISION_IDENTIFIER_TYPES.CASE_NUMBER;
  const pins = new Map<string, CjeuGroupPin>();
  const members = sections.flatMap((section) =>
    readCjeuCitationGroups(section.text, language).groups.flatMap(
      ({ members: groupMembers, ecli }) =>
        groupMembers.map(({ caseNumber, span }) => ({
          section,
          caseNumber,
          span,
          ecli,
        })),
    ),
  );
  for (const { section, caseNumber, span, ecli } of members) {
    const dedupKey = `${caseNumberType}:${normalizeDecisionIdentifierValue(caseNumberType, caseNumber)}`;
    if (!byKey.has(dedupKey)) {
      byKey.set(dedupKey, cjeuMemberCitation({ section, caseNumber, span }));
    }
    if (ecli !== null) {
      recordCjeuGroupPin({ pins, dedupKey, ecli: ecli.text });
    }
  }
  for (const [dedupKey, pin] of pins) {
    const citation = byKey.get(dedupKey);
    if (pin === "conflicting" || citation === undefined) {
      continue;
    }
    citation.identifierType = DECISION_IDENTIFIER_TYPES.ECLI;
    citation.identifierValue = pin.ecli;
  }
};

type StorageBoundedCitationMatchOptions = {
  pattern: RegExp;
  match: RegExpExecArray;
  kioRunEnd: number;
};

const storageBoundedCitationMatch = ({
  pattern,
  match,
  kioRunEnd,
}: StorageBoundedCitationMatchOptions) => {
  // Preserve the printed passage for exact anchoring; only keys normalize it.
  const citationText = match[0].trim();
  const caseNumber = match.groups?.["caseNumber"]?.trim();
  const matchEnd = match.index + match[0].length;
  if (
    pattern !== PL_KIO_PATTERN ||
    (match.index >= kioRunEnd &&
      fitsCitationStorageField("key", bareCitationKey(citationText)) &&
      fitsCitationStorageField("text", citationText))
  ) {
    return { citationText, caseNumber, matchEnd, kioRunEnd };
  }
  // An oversized joined run is read docket by docket. A single KIO docket
  // has no comma, and subsequent regex matches stay inside this run's end.
  const [first = citationText] = citationText.split(",");
  const firstDocket = first.trim();
  const firstEnd = match.index + firstDocket.length;
  pattern.lastIndex = firstEnd;
  return {
    citationText: firstDocket,
    caseNumber: firstDocket,
    matchEnd: firstEnd,
    kioRunEnd: Math.max(kioRunEnd, matchEnd),
  };
};

export const CITATION_SOURCE_NONE = "none" as const;

export type KnownCitationSourceKey = AdapterKey | ImportSourceKey;

/**
 * The source of a citing decision: a known adapter or import key, or
 * `"none"` ONLY when reading text that belongs to no court source.
 *
 * Required on decision-level citation entry points so omitting or
 * misspelling a source key is a compile-time error.
 */
export type CitationSourceKey =
  KnownCitationSourceKey | typeof CITATION_SOURCE_NONE | "unregistered";

const KNOWN_CITATION_SOURCE_KEYS: readonly KnownCitationSourceKey[] = [
  ...Object.values(ADAPTER_KEYS),
  ...Object.values(IMPORT_SOURCE_KEYS),
];

export const parseCitationSourceKey = (
  raw: string,
): KnownCitationSourceKey | null =>
  KNOWN_CITATION_SOURCE_KEYS.find((key) => key === raw) ?? null;

/**
 * Parse a `case_law_sources.adapter_key` column read from a database row.
 * Never silently downgrades an unknown key to `"none"`: emits a structured
 * warning so a renamed or unregistered source is immediately visible.
 */
export const parseDatabaseCitationSourceKey = (
  raw: string,
  caller: string,
  decisionId?: string,
): CitationSourceKey => {
  const known = parseCitationSourceKey(raw);
  if (known !== null) {
    return known;
  }
  logger.warn("Unknown citation source key on database row", {
    unknownSourceCount: 1,
    sourceKey: raw,
    caller,
    ...(decisionId === undefined ? {} : { decisionId }),
  });
  return "unregistered";
};

const IT_CONSTITUTIONAL_CASE_NUMBER_RE = /^[SO]\s+(\d+)\/(\d{4})$/u;
const IT_CONSTITUTIONAL_SOURCE_ID_RE = /^(\d{4}):(\d+):[SO]$/u;

export type CitingDecisionIdentity = {
  caseNumber?: string | null | undefined;
  sourceDocumentId?: string | null | undefined;
};

/** Extract citing year and number for `it-constitutional` from stored identity fields. */
const italianConstitutionalDecisionIdentity = ({
  caseNumber,
  sourceDocumentId,
}: CitingDecisionIdentity): {
  decisionYear?: number;
  decisionNumber?: number;
} => {
  const fromCase = caseNumber
    ? IT_CONSTITUTIONAL_CASE_NUMBER_RE.exec(caseNumber.trim())
    : null;
  if (fromCase?.[1] && fromCase[2]) {
    const decisionNumber = parseIntegerToken(fromCase[1]).unwrapOr(0);
    const decisionYear = parseIntegerToken(fromCase[2]).unwrapOr(0);
    if (decisionNumber > 0 && decisionYear >= 1956) {
      return { decisionYear, decisionNumber };
    }
  }
  const fromId = sourceDocumentId
    ? IT_CONSTITUTIONAL_SOURCE_ID_RE.exec(sourceDocumentId.trim())
    : null;
  if (fromId?.[1] && fromId[2]) {
    const decisionYear = parseIntegerToken(fromId[1]).unwrapOr(0);
    const decisionNumber = parseIntegerToken(fromId[2]).unwrapOr(0);
    if (decisionNumber > 0 && decisionYear >= 1956) {
      return { decisionYear, decisionNumber };
    }
  }
  return {};
};

/**
 * Derive source-specific citing year and number from a decision's stored
 * identity. For `it-constitutional`, logs a warning when year or number is
 * absent so disabled self/future citation filtering is never silent.
 */
export const citingDecisionIdentityForSource = (
  sourceKey: CitationSourceKey,
  identity: CitingDecisionIdentity,
): { decisionYear?: number; decisionNumber?: number } => {
  if (sourceKey !== ADAPTER_KEYS.IT_CONSTITUTIONAL) {
    return {};
  }
  const parsed = italianConstitutionalDecisionIdentity(identity);
  if (
    parsed.decisionYear === undefined ||
    parsed.decisionNumber === undefined
  ) {
    logger.warn(
      "Missing citing year or number for it-constitutional; self and future citation filtering inactive",
      {
        caseNumber: identity.caseNumber ?? null,
        sourceDocumentId: identity.sourceDocumentId ?? null,
      },
    );
  }
  return parsed;
};

type ExtractCitationsOptions = {
  /**
   * The text's language, which settles the one word whose meaning differs
   * between languages (`a` joins two case numbers in Czech and ranges them
   * in Spanish). Without it the word joins, which never invents a case.
   */
  language?: string | undefined;
  /**
   * Canonical adapter/source key when known (e.g. `it-constitutional`), or
   * `"none"` when reading text without a court source.
   */
  sourceKey?: CitationSourceKey | undefined;
  /** Citing decision year when known, used to filter future/self citations. */
  decisionYear?: number | undefined;
  /** Citing decision number when known, used to filter self citations. */
  decisionNumber?: number | undefined;
};

const appendItalianConstitutionalCitations = (
  sections: readonly { index: number; text: string }[],
  base: ExtractedCitation[],
  {
    decisionYear,
    decisionNumber,
  }: {
    decisionYear?: number | undefined;
    decisionNumber?: number | undefined;
  } = {},
): ExtractedCitation[] => {
  const seen = new Set(
    base.map(
      ({ identifierType, identifierValue }) =>
        `${identifierType}:${normalizeDecisionIdentifierValue(identifierType, identifierValue)}`,
    ),
  );
  const out = [...base];
  for (const item of extractItalianConstitutionalCitations(sections, {
    decisionYear,
    decisionNumber,
  })) {
    const key = `${item.identifierType}:${normalizeDecisionIdentifierValue(item.identifierType, item.identifierValue)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    // ECLI:IT:COST:<year>:<number> is unique across sentenze and ordinanze
    // and carries its own IT country segment; DB CHECK hints are Czech/Slovak/
    // Hungarian/CJEU only, and CitationCourtCountry is CSK/CZE/SVK only.
    out.push({
      citationText: item.citationText,
      sectionIndex: item.sectionIndex,
      citedDecisionTypeHint: null,
      identifierType: item.identifierType,
      identifierValue: item.identifierValue,
      citedCourtHint: null,
      citedCourtCountry: null,
      citedSheetNumber: null,
      citedDecisionDate: null,
    });
  }
  return out;
};

/**
 * Extract citation references from decision text.
 *
 * Scans each section of the decision for patterns matching known
 * citation formats. Returns deduplicated citations with their source
 * section index.
 */
export const extractCitations = (
  sections: { index: number; text: string }[],
  {
    language,
    sourceKey,
    decisionYear,
    decisionNumber,
  }: ExtractCitationsOptions = {},
): ExtractedCitation[] => {
  const base = citationsOf(sections, language);
  if (sourceKey === ADAPTER_KEYS.IT_CONSTITUTIONAL) {
    return appendItalianConstitutionalCitations(sections, base, {
      decisionYear,
      decisionNumber,
    });
  }
  return base;
};

/**
 * Where a cue types a reference in `text` as something other than a docket,
 * with the docket key the same value would take: a docket reading over one
 * of these is that reference, not a docket.
 */
const cuedAsAnotherTypeIn = (
  text: string,
  patterns: readonly RegExp[],
): { docketKey: string; start: number; end: number }[] => {
  const cued: { docketKey: string; start: number; end: number }[] = [];
  for (const pattern of patterns) {
    const gate = CUE_GATED_PATTERN_BY_PATTERN.get(pattern);
    if (
      gate === undefined ||
      gate.identifierType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER
    ) {
      continue;
    }
    pattern.lastIndex = 0;
    let kioRunEnd = -1;
    for (
      let match = pattern.exec(text);
      match !== null;
      match = pattern.exec(text)
    ) {
      const projected = storageBoundedCitationMatch({
        pattern,
        match,
        kioRunEnd,
      });
      kioRunEnd = projected.kioRunEnd;
      if (
        passesCueGate({
          gate,
          caseNumber: projected.caseNumber,
          text,
          matchIndex: match.index,
          matchLength: match[0].length,
        })
      ) {
        cued.push({
          docketKey: `${DECISION_IDENTIFIER_TYPES.CASE_NUMBER}:${normalizeDecisionIdentifierValue(
            DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            projected.caseNumber ?? projected.citationText,
          )}`,
          start: match.index,
          end: projected.matchEnd,
        });
      }
    }
  }
  return cued;
};

// Match in NFC but retain the court's exact spelling for passage anchors.
// Only sections that change need a map back to printed UTF-16 boundaries.
// A match edge inside a printed letter (a base and its marks) widens to the
// whole letter: a start to the letter's start, an end to the letter's end,
// so the printed citation never loses or splits a letter. A mark NFC leaves
// alone ("3" and an acute) still extends the letter before it, so a section
// that carries one is mapped too.
const GRAPHEME_EXTENDER = /[\p{M}\p{Grapheme_Extend}‍\p{Emoji_Modifier}]/u;

const citationSection = ({
  index,
  text: printed,
}: {
  index: number;
  text: string;
}) => {
  const text = normalizeUnicode(printed, "NFC");
  if (text === printed && !GRAPHEME_EXTENDER.test(printed)) {
    return { index, text, printed, offsets: undefined };
  }
  const starts = new Uint32Array(text.length + 1);
  const ends = new Uint32Array(text.length + 1);
  let cursor = 0;
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const part of graphemes.segment(printed)) {
    const end = cursor + normalizeUnicode(part.segment, "NFC").length;
    starts.fill(part.index, cursor, end);
    ends.fill(part.index + part.segment.length, cursor + 1, end);
    ends[cursor] = part.index;
    cursor = end;
  }
  starts[cursor] = printed.length;
  ends[cursor] = printed.length;
  return { index, text, printed, offsets: { starts, ends } };
};

type PrintedDecisionCitation = {
  start: number;
  end: number;
  citation: ExtractedCitation;
};

type ScanOptions = {
  patterns?: readonly RegExp[];
  occurrences?: PrintedDecisionCitation[];
};

const matchesDocketGrammar = (
  pattern: RegExp,
  caseNumber: string | undefined,
) => {
  // A bare letter run under a court's label is also how a ministry
  // writes a file number, so the docket grammar decides whether this
  // capture is a case number at all.
  if (
    CZE_GATED_PATTERNS.has(pattern) &&
    (caseNumber === undefined ||
      DECISION_DOCKET_GRAMMARS.CZE.parse(caseNumber) === null)
  ) {
    return false;
  }
  if (
    pattern === PL_NSA_WSA_DOTTED_PATTERN &&
    (caseNumber === undefined ||
      polishAdministrativeDocketOf(foldPolishDottedRegister(caseNumber)) ===
        null)
  ) {
    return false;
  }
  return true;
};

const printedSpan = (
  section: ReturnType<typeof citationSection>,
  matchStart: number,
  matchEnd: number,
  citationText: string,
) => {
  const from = section.offsets?.starts[matchStart] ?? matchStart;
  const to = section.offsets?.ends[matchEnd] ?? matchEnd;
  const span = section.printed.slice(from, to);
  return {
    printedCitation: section.offsets === undefined ? citationText : span.trim(),
    start: from + span.length - span.trimStart().length,
  };
};

const citationsOf = (
  sections: { index: number; text: string }[],
  language: string | undefined,
  { patterns = CITATION_PATTERNS, occurrences }: ScanOptions = {},
): ExtractedCitation[] => {
  const byKey = new Map<string, ExtractedCitation>();
  const positions = new Map<string, CitationPosition>();
  const sectionText = new Map<number, string>();

  // Keys whose occurrences named two different types. One text calling the
  // same docket both a nález and an usnesení is naming two documents, and a
  // single hint would pick one of them by occurrence order.
  const conflictingHints = new Set<string>();
  // The same rule for every hint that must agree with itself, keyed by hint
  // and dedup key so one field's disagreement never silences another's.
  const conflictingAgreeingHints = new Set<string>();
  for (const source of sections) {
    const section = citationSection(source);
    sectionText.set(section.index, section.text);
    const cuedElsewhere = cuedAsAnotherTypeIn(section.text, patterns);
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      // End of a joined KIO run too long to key as one citation; the
      // dockets up to it are read one at a time.
      let kioRunEnd = -1;
      const searched =
        pattern === SHORT_ECHR_ECLI_PATTERN
          ? withoutAddresses(section.text)
          : section.text;

      for (
        let match = pattern.exec(searched);
        match !== null;
        match = pattern.exec(searched)
      ) {
        const projected = storageBoundedCitationMatch({
          pattern,
          match,
          kioRunEnd,
        });
        const { citationText, caseNumber, matchEnd } = projected;
        kioRunEnd = projected.kioRunEnd;
        if (!matchesDocketGrammar(pattern, caseNumber)) {
          continue;
        }
        const cueGate = CUE_GATED_PATTERN_BY_PATTERN.get(pattern);
        if (
          cueGate !== undefined &&
          !passesCueGate({
            gate: cueGate,
            caseNumber,
            text: section.text,
            matchIndex: match.index,
            matchLength: match[0].length,
          })
        ) {
          continue;
        }
        const identifierType =
          cueGate?.identifierType ??
          decisionIdentifierTypeOfCitation(citationText);
        // For patterns with a capture group (e.g. the Polish prefixed
        // pattern), use the bare case number as the canonical dedup key
        // so both "sygn. akt II CSK 123/20" and "II CSK 123/20" resolve
        // to the same key regardless of which fires first.
        // canonicalizeDedupKey further folds whitespace/separator/case
        // spelling variance so the same real case number never fractures
        // into two keys.
        const dedupValue = caseNumber ?? citationText;
        const dedupKey = `${identifierType}:${normalizeDecisionIdentifierValue(identifierType, dedupValue)}`;
        // A docket label before a number the text's cue types otherwise
        // ("Prezes UOKiK, sygn. RKR 51/2006") reads the same reference as a
        // docket: it is cited once, under the cued type. A docket reading
        // apart from every such cue is a citation of its own.
        if (
          identifierType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER &&
          cuedElsewhere.some(
            (cued) =>
              cued.docketKey === dedupKey &&
              cued.start < matchEnd &&
              match.index < cued.end,
          )
        ) {
          continue;
        }

        const citedDecisionTypeHint = detectCitationDecisionTypeHint(
          section.text,
          match.index,
        );
        const observed: AgreeingHints = {
          citedCourtHint: detectCitationCourtHint(section.text, match.index),
          citedCourtCountry: detectCitationCourtCountry(
            section.text,
            match.index,
          ),
          citedSheetNumber: detectCitationSheetNumber(section.text, matchEnd),
          citedDecisionDate: detectCitationDecisionDate(
            section.text,
            match.index,
          ),
        };
        const position: CitationPosition = {
          sectionIndex: section.index,
          start: match.index,
          end: matchEnd,
        };

        const { printedCitation, start } = printedSpan(
          section,
          match.index,
          matchEnd,
          citationText,
        );
        if (occurrences !== undefined) {
          occurrences.push({
            start,
            end: start + printedCitation.length,
            citation: {
              citationText: printedCitation,
              sectionIndex: null,
              citedDecisionTypeHint,
              identifierType,
              identifierValue: caseNumber ?? printedCitation,
              ...observed,
            },
          });
          continue;
        }
        const existing = byKey.get(dedupKey);
        if (!existing) {
          byKey.set(dedupKey, {
            citationText: printedCitation,
            sectionIndex: section.index,
            citedDecisionTypeHint,
            identifierType,
            identifierValue: printedCitation,
            ...observed,
          });
          positions.set(dedupKey, position);
          continue;
        }
        for (const hint of AGREEING_HINTS) {
          const conflictKey = `${hint}:${dedupKey}`;
          if (
            !conflictingAgreeingHints.has(conflictKey) &&
            foldAgreeingHint({ existing, observed, hint })
          ) {
            conflictingAgreeingHints.add(conflictKey);
          }
        }
        // Prefer a later occurrence over an earlier one: a case is often
        // listed bare in the header (low section index) and then discussed
        // in the reasoning. The discussion carries the polarity signal, so
        // record the later section's context, not the header's. The type
        // hint is the exception: any occurrence that names the type is
        // better than one that does not, so a hint, once seen, stays;
        // unless a later occurrence names a different type, which leaves
        // the key without a hint for the resolver to treat as ambiguous.
        if (
          existing.sectionIndex === null ||
          section.index > existing.sectionIndex
        ) {
          existing.citationText = printedCitation;
          existing.identifierValue = printedCitation;
          existing.sectionIndex = section.index;
          positions.set(dedupKey, position);
        }
        if (citedDecisionTypeHint === null || conflictingHints.has(dedupKey)) {
          continue;
        }
        if (
          existing.citedDecisionTypeHint !== null &&
          existing.citedDecisionTypeHint !== citedDecisionTypeHint
        ) {
          conflictingHints.add(dedupKey);
          existing.citedDecisionTypeHint = null;
          continue;
        }
        existing.citedDecisionTypeHint = citedDecisionTypeHint;
      }
    }
  }

  if (occurrences !== undefined) {
    return [];
  }
  mergeCollectionCitations({ byKey, positions, sectionText });
  applyCjeuCitationGroups({ byKey, sections, language });

  return [...byKey.values()];
};

/** Preserve repeated mentions and their own hints before the graph folds them by identity. */
export const locateDecisionCitations = (
  text: string,
): PrintedDecisionCitation[] => {
  const section = citationSection({ index: 0, text });
  const occurrences: PrintedDecisionCitation[] = [];
  citationsOf([{ index: 0, text }], undefined, { occurrences });
  // A pin applies to this printing only. The same docket elsewhere in the
  // document can name a different opinion. Do not invent spans inside ranges.
  const atStart = new Map(
    occurrences.map((occurrence) => [occurrence.start, occurrence]),
  );
  for (const { members, ecli } of readCjeuCitationGroups(
    section.text,
    undefined,
  ).groups) {
    for (const { role, caseNumber, span } of members) {
      if (role !== "printed") {
        continue;
      }
      const { printedCitation, start } = printedSpan(
        section,
        span.start,
        span.end,
        span.text,
      );
      const end = start + printedCitation.length;
      let occurrence = atStart.get(start);
      if (occurrence === undefined) {
        occurrence = {
          start,
          end,
          citation: {
            ...cjeuMemberCitation({ section, caseNumber, span }),
            citationText: printedCitation,
            sectionIndex: null,
          },
        };
        occurrences.push(occurrence);
        atStart.set(start, occurrence);
      }
      if (ecli !== null) {
        occurrence.citation.identifierType = DECISION_IDENTIFIER_TYPES.ECLI;
        occurrence.citation.identifierValue = ecli.text;
      }
    }
  }
  return occurrences;
};

/** These identities use whole decision sections for the cue and ECLI pin. */
export const extractContextualCitationIdentities = (
  sections: readonly { index: number; text: string }[],
  {
    country,
    language,
    sourceKey,
    decisionYear,
    decisionNumber,
  }: {
    country: string;
    language?: string | undefined;
    sourceKey: CitationSourceKey;
    decisionYear?: number | undefined;
    decisionNumber?: number | undefined;
  },
): ExtractedCitation[] => {
  if (!readsUsReporterCitations(country)) {
    return extractCitations([...sections], {
      language,
      sourceKey,
      decisionYear,
      decisionNumber,
    });
  }
  return citationsOf([...sections], language, {
    patterns: CROSS_JURISDICTION_TYPED_PATTERNS,
  }).filter(
    ({ identifierType }) =>
      identifierType !== DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  );
};

type RetainedCitationIdentityOptions = {
  contextual: readonly ExtractedCitation[];
  citationText: string;
  sectionIndex: number | null;
  jurisdiction: string;
  storedType: DecisionIdentifierType | undefined;
};

/** Recover an extractor identity, preferring the complete citing context. */
export const retainedCitationIdentity = ({
  contextual,
  citationText,
  sectionIndex,
  jurisdiction,
  storedType,
}: RetainedCitationIdentityOptions):
  Pick<ExtractedCitation, "identifierType" | "identifierValue"> | undefined => {
  const matches = contextual.filter(
    (citation) =>
      citation.citationText === citationText &&
      (sectionIndex === null || sectionIndex === citation.sectionIndex),
  );
  if (matches.length === 1) {
    return matches.at(0);
  }
  if (matches.length > 1 && storedType !== undefined) {
    return undefined;
  }
  const readsUs = readsUsReporterCitations(jurisdiction);
  if (
    readsUs &&
    (storedType === undefined ||
      storedType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER ||
      storedType === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION)
  ) {
    const reporter = canonicalUsReporterCitation(citationText);
    if (reporter !== null) {
      return {
        identifierType: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        identifierValue: reporter,
      };
    }
    if (
      storedType !== DECISION_IDENTIFIER_TYPES.REPORTER_CITATION &&
      DECISION_DOCKET_GRAMMARS.USA.parse(citationText) !== null
    ) {
      return {
        identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        identifierValue: citationText,
      };
    }
  }
  const printedType = decisionIdentifierTypeOfCitation(citationText);
  if (
    storedType === undefined ||
    printedType === DECISION_IDENTIFIER_TYPES.ECLI ||
    printedType === storedType
  ) {
    return { identifierType: printedType, identifierValue: citationText };
  }
  // An unmatched docket anchor may be the printed half of a pinned ECLI
  // or a collection reference whose identifier was recorded separately.
  if (storedType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
    return { identifierType: storedType, identifierValue: citationText };
  }
  return undefined;
};

export type ExtractDecisionCitationsOptions = {
  /** The decision's country as stored on its row. */
  country: string;
  /** The decision's language as stored on its row, when known. */
  language?: string | undefined;
  /** Canonical adapter/source key, or `"none"` when reading text without a source. */
  sourceKey: CitationSourceKey;
  /** Citing decision year when known. */
  decisionYear?: number | undefined;
  /** Citing decision number when known. */
  decisionNumber?: number | undefined;
  sections: readonly { index: number; text: string }[];
  documentAst?: DocumentAst | undefined;
  citationScopes?: readonly CitationOpinionScope[] | undefined;
};

/**
 * How the decision was read: by the pattern list, by the reporter occurrence
 * pass, or not at all, for a reporter-citing decision without an AST, whose
 * empty result says nothing about what it cites.
 */
type DecisionCitationReading =
  | { type: "patterns" }
  | { type: "reporter-occurrences"; diagnostics: UsCitationDiagnostics }
  | { type: "ast-unavailable" };

export type DecisionCitationExtraction = {
  citations: ExtractedCitation[];
  /** Every reporter reference in source order; empty for other countries. */
  occurrences: UsCitationOccurrence[];
  /** The document with its reporter references annotated, when it has one. */
  documentAst: DocumentAst | undefined;
  reading: DecisionCitationReading;
};

export type DecisionCitationRejection =
  CitationScopesRejectedError | UsCitationRejection;

/** A cited decision as the citation graph's row source reads it. */
const extractedCitationOf = ({
  citationText,
  identifiers: [primary, ...parallels],
  sectionIndex,
}: UsCitedDecision): ExtractedCitation => ({
  citationText,
  sectionIndex,
  citedDecisionTypeHint: null,
  identifierType: primary.type,
  identifierValue: primary.value,
  citedCourtHint: null,
  citedCourtCountry: null,
  citedSheetNumber: null,
  citedDecisionDate: null,
  ...(parallels.length === 0 ? {} : { parallelIdentifiers: parallels }),
});

/**
 * Citations a decision makes, read the way its country cites. Every other
 * country reads through `extractCitations` unchanged. A reporter-citing
 * country is read from its AST, since short forms resolve by position and
 * scope; without one it is reported unread rather than read by the other
 * countries' patterns.
 */
const extractCitationsFromDocument = ({
  citationScopes,
  citationDocument,
  country,
  language,
  sourceKey,
  decisionYear,
  decisionNumber,
  sections,
}: Omit<ExtractDecisionCitationsOptions, "documentAst"> & {
  citationDocument: CitationDocument<DocumentAst> | undefined;
}): Result<DecisionCitationExtraction, DecisionCitationRejection> => {
  let scopes: CitationScopeIndex | undefined;
  if (citationScopes !== undefined && citationDocument !== undefined) {
    const indexed = indexCitationScopes(citationDocument, citationScopes);
    if (Result.isError(indexed)) {
      return Result.err(indexed.error);
    }
    scopes = indexed.value;
  }
  if (!readsUsReporterCitations(country)) {
    return Result.ok({
      citations: extractContextualCitationIdentities(sections, {
        country,
        language,
        sourceKey,
        decisionYear,
        decisionNumber,
      }),
      occurrences: [],
      documentAst: undefined,
      reading: { type: "patterns" },
    });
  }
  if (citationDocument === undefined) {
    return Result.ok({
      citations: [],
      occurrences: [],
      documentAst: undefined,
      reading: { type: "ast-unavailable" },
    });
  }
  const extracted = extractUsCitations({
    ast: citationDocument,
    scopes,
    sections,
    identityKey: (identifier) =>
      normalizeDecisionIdentifierIn(country, identifier),
  });
  if (Result.isError(extracted)) {
    return Result.err(extracted.error);
  }
  const { citedDecisions, diagnostics, occurrences } = extracted.value;
  return Result.ok({
    citations: [
      ...citedDecisions.map(extractedCitationOf),
      ...extractContextualCitationIdentities(sections, {
        country,
        language,
        sourceKey,
      }),
    ],
    occurrences,
    documentAst: extracted.value.documentAst,
    reading: { type: "reporter-occurrences", diagnostics },
  });
};

export const extractDecisionCitations = ({
  documentAst,
  ...options
}: ExtractDecisionCitationsOptions) =>
  extractCitationsFromDocument({
    ...options,
    citationDocument:
      documentAst === undefined ? undefined : new CitationDocument(documentAst),
  }).map((extraction) => ({
    ...extraction,
    documentAst: extraction.documentAst ?? documentAst,
  }));
