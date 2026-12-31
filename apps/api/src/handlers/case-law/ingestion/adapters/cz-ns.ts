// parser-output-unchanged: Publisher holds affect request timing and refused reads only.
// parser-output-unchanged: [cz-ns] Recorded pages read identically. Brackets without an element name stay in the text.
// parser-output-unchanged: [cz-ns] replay accepts the persisted null for an absent docket list. Already readable rows produce the same result.
// parser-output-unchanged: [cz-ns] a failed source total keeps the refusal behind it; no decision it builds changes.
// parser-output-unchanged: Item build failures are reported as typed per-item records; parsed decisions are unchanged.
// parser-output-unchanged: Domino readers preserve the accepted listing and document parsers while holding rows on unread pages.
// parser-output-unchanged: [cz-ns] Empty-view refusal preserves accepted listing rows.
// parser-output-unchanged: [cz-ns] extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: diagnostics and pure helper imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: Map and own-property refactor preserves identical runtime output
// parser-output-unchanged: source-fields-cz: Inventory-only target changes leave parsed decisions unchanged.
// parser-output-unchanged: [cz-ns] replay reads identity from the stored listing row where the envelope keeps one; every row that replayed before builds the same decision.
// parser-output-unchanged: [cz-ns] the legacy identity fields decide which row a document writes to; the parsed output is unchanged.
// parser-output-unchanged: source-exclusion-contract: Publisher schemas, raw retention and coverage checks do not change parsed decision projections.
// parser-output-unchanged: a page states whether the publisher was asked; parsed decision output is unchanged.
// parser-output-unchanged: Reconciliation exposes the existing matched or shown listing count for the census; decision parsing and listed identities are unchanged.
// parser-output-unchanged: imports ingestion bindings directly from their existing owner.
// parser-output-unchanged: fetch-stage telemetry and document-stage metadata only; parser decision fields are unchanged.
// parser-output-unchanged: Reconciliation revision projections classify listing inputs without changing parsed decision output.
// parser-output-unchanged: [cz-ns] stored-raw replay adopts a held universal id when the id column is empty and refuses rows whose stored id, URLs, and listing disagree; crawl output and consistent rows holding an id are unchanged.
import { panic, Result } from "better-result";

import { createCalendarDaySliceWalk } from "@stll/case-law-adapters/calendar-day-slice-walk";
import { buildPlainTextItem } from "@stll/case-law-adapters/item-build";
import {
  inspectPublisherJson,
  PublisherPageError,
  readPublisherTextPage,
  settleCheckedPublisherPage,
  validateLivePublisherPage,
} from "@stll/case-law-adapters/publisher-page";
import {
  readBodyText,
  readPageResponseText,
  readPublisher,
  unreadPublisherError,
  type UnreadPublisherOutcome,
} from "@stll/case-law-adapters/publisher-read";
import { publisherTarget } from "@stll/case-law-adapters/publisher-target";
import {
  adapterCatch,
  isNullishArrayOf,
  isNullishString,
  isNullishValue,
  parseCeDate,
  stripHtml,
  toOptionalValue,
} from "@stll/case-law-adapters/utils";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  ADAPTER_TIMEOUT,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  backlogSurface,
  decodeSourceRawEnvelope,
  EMPTY_AST,
  encodeSourceRawEnvelope,
  excludedSourceSurface,
  PUBLISHER_REQUEST,
  readStoredRawListing,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  SOURCE_TOTAL_PROBE_FAILURE,
  sourceTotalProbeFailed,
  sourceTotalRead,
  sourceTotalRefusalOf,
  STORED_RAW_REPARSE_REJECTION,
  storedSourceSurface,
  withStoredReadOutcome,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  EmptyAst,
  IngestionResult,
  ListingIdentity,
  ReconciliationBuildOutcome,
  ReconciliationListingItem,
  ReconciliationSlicePage,
  ReconciliationSlicePageOptions,
  SourceFieldDisposition,
  SourceRawParts,
  SourceSurfaceCensus,
  SourceSurfaceDisposition,
  StoredRawRecaptureInput,
  StoredRawRecaptureOutcome,
  StoredRawReparseInput,
  StoredRawReparseOutcome,
  SyncPage,
  UnreadListedItem,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  ITEM_BUILD_FAILURE_KIND,
  type ItemBuildFailure,
} from "@stll/case-law-ingestion-core/item-build-failure";
import {
  isHeldRefusalDueForCanary,
  orderedDocumentFailure,
  type OrderedDocumentHold,
  type OrderedDocumentHoldState,
  orderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import { parseNsDecisionHtml } from "@stll/case-law-parsers/cz-ns";
import { classifyFailure } from "@stll/errors";
import { normalizeCzechJudgeName } from "@stll/legal-ast/czech-document-roles";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
// parser-output-unchanged: imports the document AST from its package owner
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { Temporal } from "@stll/time";

import { czDecisionCourt } from "@/api/lib/case-law/cz-ecli-courts";
import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  sourceTextField,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { INGESTION_USER_AGENT } from "@/api/lib/case-law/ingestion-user-agent";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import { isRecord } from "@/api/lib/type-guards";

const COMMON_HEADERS = {
  "User-Agent": INGESTION_USER_AGENT,
} as const;

/** One entry's detail or print page read failed. */
/**
 * Czech Supreme Court adapter.
 *
 * The case law database lives on rozhodnuti.nsoud.cz (Lotus
 * Notes/Domino). Uses the ReadViewEntries JSON endpoint for
 * listing decisions, then fetches individual decision pages
 * for metadata (date, ECLI, legal sentence, keywords, etc.).
 *
 * Cursor format: position offset as string (e.g. "1", "21").
 * A null cursor starts from position 1.
 */

const BASE_URL = "https://rozhodnuti.nsoud.cz/Judikatura/judikatura_ns.nsf";
const PAGE_SIZE = 40;

/** The only language this court publishes. */
const CZ_NS_LANGUAGE = "cs";

/**
 * The court a document is stored under when nothing about it names one.
 *
 * Not the label for everything this adapter fetches: the database is the
 * Supreme Court's, but its contents are not. It publishes selected decisions
 * of the high, regional, city and district courts too, naming the deciding
 * court both in the `Soud` row of every detail page and in the ECLI's court
 * code, so this constant covers only a document that states neither.
 */
const CZ_NS_PUBLISHER_COURT = "Nejvyšší soud";

/**
 * What was read for one decision, as the stored raw names it: the two pages,
 * and the listing row that states the dockets the publisher settles in it.
 */
const CZ_NS_RAW_PART = {
  DETAIL: "detail",
  PRINT: "print",
  LISTING: "listing",
} as const;

type CzNsRawPart = (typeof CZ_NS_RAW_PART)[keyof typeof CZ_NS_RAW_PART];

/** The marker the court appends to a docket's later documents: "- II.". */
const CZ_NS_SIBLING_DOCKET_SUFFIX = /-\s*[IVXLC]+\.?$/u;

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

/**
 * A stored date as ISO, from either spelling this court's pages use.
 *
 * The print page's parser converts the Domino `M/D/YYYY` it expects and keeps
 * the page's own words for anything else, so a value read back from it is ISO
 * or the court's `D. M. YYYY`. Normalizing at the one place the row is written
 * keeps a single format under the key.
 */
const isoDate = (value: unknown): string | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  return ISO_DATE_PATTERN.test(value) ? value : parseCeDate(value);
};

/** Domino ReadViewEntries JSON shape. */
type DominoViewEntry = {
  "@position"?: string | null;
  "@unid"?: string | null;
  entrydata?:
    | {
        "@name"?: string | null;
        text?: { "0"?: string | null } | null;
      }[]
    | null;
};

type DominoViewResponse = {
  "@toplevelentries"?: string | null;
  viewentry?: unknown;
};

const isDominoText = (
  value: unknown,
): value is { "0"?: string | null | undefined } =>
  isRecord(value) && isNullishString(value["0"]);

const isDominoEntryData = (
  value: unknown,
): value is {
  "@name"?: string | null;
  text?: { "0"?: string | null } | null;
} =>
  isRecord(value) &&
  isNullishString(value["@name"]) &&
  isNullishValue(value["text"], isDominoText);

const isDominoViewEntry = (value: unknown): value is DominoViewEntry =>
  isRecord(value) &&
  isNullishString(value["@position"]) &&
  isNullishString(value["@unid"]) &&
  isNullishArrayOf(value["entrydata"], isDominoEntryData);

const isDominoViewResponse = (value: unknown): value is DominoViewResponse =>
  isRecord(value) &&
  isNullishString(value["@toplevelentries"]) &&
  (value["viewentry"] === undefined ||
    value["viewentry"] === null ||
    Array.isArray(value["viewentry"]) ||
    isRecord(value["viewentry"]));

const normalizeViewEntries = (
  viewentry: DominoViewResponse["viewentry"],
): unknown[] =>
  (() => {
    if (viewentry === undefined || viewentry === null) {
      return [];
    }
    if (Array.isArray(viewentry)) {
      // Array.isArray narrows the publisher shape to any[]; keep it unknown.
      const entries: unknown[] = viewentry;
      return entries;
    }
    return [viewentry];
  })();

/** Extract a named field from Domino entrydata. */
const entryField = (
  entry: DominoViewEntry,
  name: string,
): string | undefined => {
  const field = entry.entrydata?.find((e) => e["@name"] === name);
  return toOptionalValue(field?.text?.["0"]);
};

/** Metadata label patterns on detail pages. */
const LABEL_PATTERNS: Record<string, RegExp> = {
  /**
   * The deciding court, which this publisher states per decision because it
   * is not always its own: the database carries selected judgments of the
   * high, regional, city and district courts alongside the Supreme Court's.
   */
  court:
    /Soud:<\/font><\/b><\/td><td[^>]*><b><font[^>]*>(?<value>[\s\S]*?)<\/font>/iu,
  decisionDate:
    /Datum rozhodnutí:<\/font><\/b><\/td><td[^>]*><b><font[^>]*>(?<value>[\s\S]*?)<\/font>/iu,
  ecli: /ECLI:<\/font><\/b><\/td><td[^>]*><b><font[^>]*>(?<value>[\s\S]*?)<\/font>/iu,
  decisionType:
    /Typ rozhodnutí:<\/font><\/b><\/td><td[^>]*><b><font[^>]*>(?<value>[\s\S]*?)<\/font>/iu,
  keywords:
    /Heslo:<\/font><\/b><\/td><td[^>]*><b><font[^>]*>(?<value>[\s\S]*?)<\/font>/iu,
  statutes:
    /Dotčené předpisy:<\/font><\/b><\/td><td[^>]*><b><font[^>]*>(?<value>[\s\S]*?)<\/font>/iu,
  category:
    /Kategorie rozhodnutí:<\/font><\/b><\/td><td[^>]*><b><font[^>]*>(?<value>[\s\S]*?)<\/font>/iu,
  collectionNumber:
    /Publikováno ve sbírce pod číslem:<\/font><\/b><\/td><td[^>]*>(?<value>[\s\S]*?)<\/td>/iu,
  legalSentence:
    /Právní věta:<\/font><\/b><\/td><td[^>]*>(?<value>[\s\S]*?)<\/td>/iu,
  /**
   * The court's own case annotation, which it prints under `Anotace:` beside
   * the headnote for part of its collection. Unlike every other row on this
   * page the cell holds a `<details>` disclosure rather than a `<font>` run,
   * so the value runs to the cell's close.
   */
  abstract: /Anotace:<\/font><\/b><\/td><td[^>]*>(?<value>[\s\S]*?)<\/td>/iu,
  /**
   * The day the document was handed to the web, which the detail page states
   * and the print page does not. It is the axis the reconciliation slices on,
   * so a row that carries it can be placed in the day it was published from
   * the row alone.
   */
  publishedOnWeb:
    /Zveřejněno na webu:<\/font><\/b><\/td><td[^>]*><b><font[^>]*>(?<value>[\s\S]*?)<\/font>/iu,
};

// ── Source-field inventory ───────────────────────────────

/**
 * Every field this court labels on the two pages read for one decision: the
 * detail page, and the print page whose metadata table the parser reads.
 *
 * Declared once so the disposition map below is total by type. The names are
 * the court's own labels, minus the colon it prints them with, because that
 * is what {@link listCzNsSourceFields} reads back off the page.
 */
const CZ_NS_SOURCE_FIELDS = [
  "Anotace",
  "Datum rozhodnutí",
  "Dotčené předpisy",
  "ECLI",
  "Heslo",
  "Kategorie rozhodnutí",
  "Podána ústavní stížnost",
  "Právní věta",
  "Publikováno ve sbírce pod číslem",
  "Senátní značka",
  "Soud",
  "Spisová značka",
  "Typ rozhodnutí",
  "Zveřejněno na webu",
] as const;

type CzNsSourceField = (typeof CZ_NS_SOURCE_FIELDS)[number];

type CzNsPublisherRecord = Readonly<Record<CzNsSourceField, unknown>>;

const CZ_NS_SOURCE_FIELD_DISPOSITIONS = {
  Anotace: {
    disposition: "stored",
    target: { type: "textField", key: "abstract" },
  },
  "Datum rozhodnutí": {
    disposition: "stored",
    target: { type: "result", key: "decisionDate" },
  },
  "Dotčené předpisy": {
    disposition: "stored",
    target: { type: "metadata", key: "statutes" },
  },
  ECLI: { disposition: "stored", target: { type: "result", key: "ecli" } },
  Heslo: {
    disposition: "stored",
    target: { type: "metadata", key: "keywords" },
  },
  "Kategorie rozhodnutí": {
    disposition: "stored",
    target: { type: "metadata", key: "category" },
  },
  "Podána ústavní stížnost": {
    disposition: "stored",
    target: { type: "metadata", key: "ustavniStiznost" },
  },
  "Právní věta": {
    disposition: "stored",
    target: { type: "textField", key: "legalSentence" },
  },
  "Publikováno ve sbírce pod číslem": {
    disposition: "stored",
    target: { type: "metadata", key: "collectionNumber" },
  },
  "Senátní značka": {
    disposition: "stored",
    target: {
      type: "raw",
      part: "detail",
      path: [],
      reason:
        "The detail page retains the senate docket exactly as labelled, independently of the listing docket",
    },
  },
  /**
   * The deciding court, which is not always this publisher's own. Stored as
   * the row's court, through `czDecisionCourt`: where the decision's ECLI
   * names a court too, its code decides, so the corpus spells one court one
   * way whichever of the publisher's two spellings a page carries.
   */
  Soud: { disposition: "stored", target: { type: "result", key: "court" } },
  "Spisová značka": {
    disposition: "stored",
    target: { type: "result", key: "caseNumber" },
  },
  "Typ rozhodnutí": {
    disposition: "stored",
    target: { type: "result", key: "decisionType" },
  },
  "Zveřejněno na webu": {
    disposition: "stored",
    target: { type: "metadata", key: "zverejnenoNaWebu" },
  },
} as const satisfies Record<keyof CzNsPublisherRecord, SourceFieldDisposition>;

/** The label cell of a detail-page row. */
const CZ_NS_DETAIL_LABEL_RE =
  /class="left-part"[^>]*>(?<cell>[\s\S]*?)<\/td>/giu;

/** The print page's metadata table, whose label cells carry no class. */
const CZ_NS_PRINT_TABLE_RE = /<table[^>]*id="box-table-a"[\s\S]*?<\/table>/iu;

const CZ_NS_CELL_RE = /<td[^>]*>(?<cell>[\s\S]*?)<\/td>/giu;

/**
 * The related-proceedings table, whose header spans the row rather than
 * labelling a cell, so it is recognised by its opening words instead. The
 * court sets each word in its own `<font>` run, so the two are some hundred
 * characters of markup apart on the page.
 */
const CZ_NS_CONSTITUTIONAL_COMPLAINT_RE =
  /Podána[\s\S]{0,200}?ústavní stížnost/iu;

/**
 * What this court labels on a page it serves for one decision.
 *
 * Both page shapes at once, because both are read for every decision and a
 * field is the court's whichever of the two prints it: the detail page marks
 * its label cells with a class, the print page states them in the first cell
 * of its metadata table. A cell is a label where the court closes it with a
 * colon, exactly as the readers above anchor on.
 */
const listCzNsSourceFields = (parts: SourceRawParts): readonly string[] => {
  const fields = new Set<string>();

  const addLabel = (cell: string): void => {
    const text = stripHtml({ html: cell }).trim();
    if (text.endsWith(":") && text.length > 1) {
      fields.add(text.slice(0, -1).trim());
    }
  };

  const detailHtml = parts[CZ_NS_RAW_PART.DETAIL] ?? "";
  for (const match of detailHtml.matchAll(CZ_NS_DETAIL_LABEL_RE)) {
    addLabel(match.groups?.["cell"] ?? "");
  }
  const printHtml = parts[CZ_NS_RAW_PART.PRINT] ?? "";
  const printTable = CZ_NS_PRINT_TABLE_RE.exec(printHtml)?.[0] ?? "";
  for (const match of printTable.matchAll(CZ_NS_CELL_RE)) {
    addLabel(match.groups?.["cell"] ?? "");
  }
  if (
    CZ_NS_CONSTITUTIONAL_COMPLAINT_RE.test(detailHtml) ||
    CZ_NS_CONSTITUTIONAL_COMPLAINT_RE.test(printHtml)
  ) {
    fields.add("Podána ústavní stížnost");
  }

  return [...fields];
};

/**
 * Extract the presiding judge name from the decision text.
 *
 * NS decisions end with a signature block:
 *   "JUDr. Firstname Surname\npředseda/předsedkyně senátu"
 * We capture the name on the line immediately before the
 * "předseda/předsedkyně senátu" label.
 */
/**
 * Anchor on the label, then read backwards. Leading with the title
 * instead makes the cost quadratic in the length of the decision:
 * every `JUDr.` in the text starts a scan that expands
 * `[\p{L}\s,.-]+?` one character at a time looking for a label that,
 * in a decision that never names a presiding judge, is never there.
 *
 * `kyně` is included because decisions signed by a `předsedkyně
 * senátu` otherwise lose their judge entirely.
 *
 * The same words run inside sentences too ("námitku podjatosti soudce
 * JUDr. X, předsedy senátu 23 Cdo"), and the name before such a label
 * is whoever the sentence is about. So a label signs only where it opens
 * its line or shares it with nothing but the signer's name ("Mgr. X,
 * Ph.D.\tpředseda senátu"), never in the genitive "předsedy", and the
 * last such label wins: the signature stands below every sentence.
 */
const PRESIDING_LABEL_RE = /předsed(?:a|y|kyně)\s+senátu/giu;
const JUDGE_TITLE_RE = /(?:JUDr|Mgr|doc|prof)\./giu;

/** A signature block sits directly above the label. */
const JUDGE_LOOKBACK_CHARS = 200;

/** Guards the window against picking up unrelated preceding text. */
const JUDGE_NAME_RE = /^(?:JUDr|Mgr|doc|prof)\.[\p{L}\s,.-]{1,80}$/u;

/** What the label's own line holds before and after the label. */
const labelLine = (text: string, start: number, end: number) => {
  const lineEnd = text.indexOf("\n", end);
  return {
    before: text.slice(text.lastIndexOf("\n", start - 1) + 1, start).trim(),
    after: text.slice(end, lineEnd === -1 ? text.length : lineEnd).trim(),
  };
};

const GENITIVE_LABEL_RE = /^předsedy/iu;
/** Degrees that may stand before the first title a judge's name opens with. */
const LEADING_DEGREES_RE = /^(?:\p{L}{1,6}\.\s?){0,4}$/u;
/**
 * The closing ("V Brně dne 30. 4. 2024") and any degrees before the name, as
 * they run into the signature in a text without line breaks.
 */
const CLOSING_DATE_RE =
  /\s(?:dne|Brně) \d{1,2}\. ?(?:\d{1,2}\.|\p{L}{4,10}) ?\d{4} (?:\p{L}{1,6}\. ?){0,4}$/u;
/** A sentence going on behind the office: a senate number, a lower-case word. */
const SENTENCE_GOES_ON_RE = /^(?:\d|(?!v\.\s?r)\p{Ll})/u;
/** The signature mark and punctuation a print sets behind the office. */
const SIGNATURE_TAIL_RE =
  /^[\s,.:()–—-]{0,10}(?:v\.\s?r\.?)?[\s,.:()–—-]{0,10}$/iu;
/** Punctuation between the name and the office. */
const NAME_TAIL_RE = /[\s,–—-]{1,10}$/u;

type SignerInOptions = {
  printed: string;
  /** Whether the text before the name's first title may stand there. */
  mayPrecede: (lead: string) => boolean;
};

const signerIn = ({
  printed,
  mayPrecede,
}: SignerInOptions): string | undefined => {
  const text = printed.replace(NAME_TAIL_RE, "");
  // Earliest title first, so a stacked one ("doc. JUDr. …") is kept
  // whole. A candidate that fails the name check is skipped rather
  // than returned: the text between it and the label is not a name.
  for (const title of text.matchAll(JUDGE_TITLE_RE)) {
    const name = text.slice(title.index);
    if (JUDGE_NAME_RE.test(name) && mayPrecede(text.slice(0, title.index))) {
      return normalizeCzechJudgeName(name);
    }
  }
  return undefined;
};

const extractJudge = (text: string): string | undefined => {
  // Every label from the end, not just the last: one may stand under
  // text that is not a name.
  for (const label of [...text.matchAll(PRESIDING_LABEL_RE)].toReversed()) {
    if (GENITIVE_LABEL_RE.test(label[0])) {
      continue;
    }
    const { before, after } = labelLine(
      text,
      label.index,
      label.index + label[0].length,
    );
    if (before === "" && SENTENCE_GOES_ON_RE.test(after)) {
      continue;
    }
    const signer =
      before === ""
        ? signerIn({
            // Trim before windowing: the label is often separated from the
            // signature by a long run of layout whitespace, which would
            // otherwise fill the window and push the name out of it.
            printed: text
              .slice(0, label.index)
              .trimEnd()
              .slice(-JUDGE_LOOKBACK_CHARS),
            mayPrecede: () => true,
          })
        : signerIn({
            printed: before.slice(-JUDGE_LOOKBACK_CHARS),
            mayPrecede: (lead) =>
              // The print sets the signature apart with runs of spaces.
              CLOSING_DATE_RE.test(lead.replaceAll(/\s+/gu, " ")) ||
              (LEADING_DEGREES_RE.test(lead) && SIGNATURE_TAIL_RE.test(after)),
          });
    if (signer !== undefined) {
      return signer;
    }
  }

  return undefined;
};

/** Body text markers. */
const BODY_START_MARKERS = [
  "Nejvyšší soud rozhodl",
  "Nejvyšší soud České republiky",
  "Nejvyšší soud projednal",
];
const BODY_END_MARKER = "Citace rozhodnutí";

const CZ_NS_DECISION_TEXT_RE =
  /<font[^>]*face="Times New Roman"[^>]*>(?:[\s\S]*?)<\/font>/giu;

/** Extract decision fulltext from the detail page body. */
const extractFulltext = (html: string): string | undefined => {
  // Decision text is in <font face="Times New Roman"> tags
  const parts = html.match(CZ_NS_DECISION_TEXT_RE);
  if (!parts || parts.length === 0) {
    return undefined;
  }

  let text = stripHtml({ html: parts.join(" ") }).trim();

  // Trim metadata prefix — body starts at the decision header
  for (const marker of BODY_START_MARKERS) {
    const pos = text.indexOf(marker);
    if (pos > 0) {
      text = text.slice(pos);
      break;
    }
  }

  // Trim footer
  const endPos = text.indexOf(BODY_END_MARKER);
  if (endPos > 0) {
    text = text.slice(0, endPos).trim();
  }

  return text.length > 100 ? text : undefined;
};

/** Read every labelled row of a detail page into its own key. */
const parseDetailLabels = (
  html: string,
): Record<string, string | undefined> => {
  const result = new Map<string, string | undefined>();

  for (const [key, pattern] of Object.entries(LABEL_PATTERNS)) {
    const match = html.match(pattern);
    if (match?.groups?.["value"]) {
      const text = stripHtml({ html: match.groups["value"] }).trim();
      if (text) {
        result.set(key, text);
      }
    }
  }

  return Object.fromEntries(result);
};

/**
 * What the court writes about a decision it selected into its collection:
 * the headnote, the annotation beside it, and the category letter that says
 * the decision is in the collection at all (`A`).
 *
 * Its own type because two readers want exactly these rows and no others —
 * the crawl, which reads them off a page it fetched for the decision text,
 * and a backfill, which fetches the page for these rows alone. Naming them
 * once is what keeps the two reading the same keys.
 */
type CzNsPublishedSummary = {
  /** `Právní věta:`, the court's own headnote. */
  legalSentence: string | undefined;
  /** `Anotace:`, the court's own case annotation. */
  abstract: string | undefined;
  /** `Kategorie rozhodnutí:`; `A` is the published collection. */
  category: string | undefined;
};

const summaryOfLabels = (
  labels: Record<string, string | undefined>,
): CzNsPublishedSummary => ({
  legalSentence: labels["legalSentence"],
  abstract: labels["abstract"],
  category: labels["category"]?.trim(),
});

/**
 * The summary rows of a detail page, without the decision text beneath them.
 * The text is the expensive half of the page and a reader after the headnote
 * alone has no use for it. Imported by the headnote backfill, which lives
 * outside this workspace. @public
 */
export const parseCzNsDetailSummary = (html: string): CzNsPublishedSummary =>
  summaryOfLabels(parseDetailLabels(html));

/** Parse metadata from a decision detail page. */
const parseDetailPage = (html: string): Record<string, string | undefined> => ({
  ...parseDetailLabels(html),
  fulltext: extractFulltext(html),
});

/** A labelled docket is identity evidence even when inline markup changes. */
const statedDetailDocket = (html: string): string | undefined => {
  for (const match of html.matchAll(/<tr\b[^>]*>(?<row>[\s\S]*?)<\/tr>/giu)) {
    const cells = [
      ...(match.groups?.["row"] ?? "").matchAll(CZ_NS_CELL_RE),
    ].map((cell) => stripHtml({ html: cell.groups?.["cell"] ?? "" }).trim());
    for (const [index, label] of cells.entries()) {
      if (label === "Spisová značka:") {
        return cells.at(index + 1);
      }
    }
  }
  return undefined;
};

declare const czNsUnidBrand: unique symbol;

/**
 * A CZ-NS Domino universal id in its canonical uppercase 32-hex form.
 * Only `parseCzNsUnid` produces one, so a raw string does not compile as an id.
 */
type CzNsUnid = string & { readonly [czNsUnidBrand]: true };

const CZ_NS_CANONICAL_UNID_PATTERN = /^[0-9A-F]{32}$/u;

const isCanonicalCzNsUnid = (value: string): value is CzNsUnid =>
  CZ_NS_CANONICAL_UNID_PATTERN.test(value);

/**
 * Canonicalize a 32-hex CZ-NS universal id to uppercase, or null if invalid.
 * The publisher prints universal ids in uppercase.
 */
const parseCzNsUnid = (raw: string): CzNsUnid | null => {
  const upper = raw.toUpperCase();
  return isCanonicalCzNsUnid(upper) ? upper : null;
};

/** One decision as the publisher lists it, whichever listing named it. */
export type CzNsListingRow = {
  /** Domino universal id: the last path segment of the document's own URL. */
  unid: string;
  /** Publisher's own spelling of `unid` when it differs from canonical uppercase; kept for outbound fetches. */
  publisherUnid?: string | undefined;
  /** `znacka`, the docket exactly as the publisher writes it. */
  caseNumber: string;
  /** Other dockets settled by this same publisher document. */
  additionalCaseNumbers?: readonly string[] | undefined;
};

type CzNsIdentityFields = {
  caseNumber: string;
  unid: CzNsUnid;
  /** Publisher's own spelling of the universal id, kept for outbound fetches. */
  fetchUnid: string;
};

/**
 * The two fields a row must state for this adapter to keep it: the docket it
 * is stored under and the universal id its document is keyed on.
 *
 * Stated once, because the crawl, the identity rule and the listing walk must
 * agree exactly on which rows exist — a row one of them keeps and another
 * drops is either a decision nothing ever stores or a slice that can never be
 * filled. The id is bounded here rather than at the pipeline, since it is the
 * stored identity: one the column cannot hold would key a row nothing can
 * write.
 */
const czNsIdentityFields = ({
  caseNumber,
  unid,
  publisherUnid,
}: CzNsListingRow): CzNsIdentityFields | null => {
  const canonical = parseCzNsUnid(unid);
  if (caseNumber.length === 0 || canonical === null) {
    return null;
  }
  const fetchUnid =
    publisherUnid !== undefined && parseCzNsUnid(publisherUnid) === canonical
      ? publisherUnid
      : unid;
  return { caseNumber, unid: canonical, fetchUnid };
};

/**
 * The Domino view and older parked rows can carry a joined docket label;
 * HTML listings carry separate aliases. Preserve every docket while the
 * publisher's universal id continues to identify the document.
 */
/**
 * The docket a row was stored under before the court published a further
 * decision under it and suffixed this one ("22 Cdo 120/2026- I."); undefined
 * when the docket carries no suffix.
 */
const docketBeforeSiblingSuffix = (caseNumber: string): string | undefined => {
  const suffix = CZ_NS_SIBLING_DOCKET_SUFFIX.exec(caseNumber);
  return suffix === null
    ? undefined
    : caseNumber.slice(0, suffix.index).trimEnd();
};

const caseNumbersOf = ({
  caseNumber,
  additionalCaseNumbers,
}: CzNsListingRow): string[] => {
  const values =
    additionalCaseNumbers === undefined
      ? caseNumber.split(CASE_NUMBER_SEPARATOR)
      : [caseNumber, ...additionalCaseNumbers];
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
};

/**
 * What building one listed decision produced. `detail-unavailable` carries
 * the page that was not read and what its read established, so the crawl can
 * report it; the reconciliation drops it, having only the three outcomes its
 * contract names.
 */
type CzNsBuildResult =
  | { type: "built"; decision: IngestionResult }
  | { type: "unkeyable" }
  | {
      type: "detail-unavailable";
      page: CzNsRawPart;
      read: UnreadPublisherOutcome;
    };

/**
 * The listing row as stored, with its fields in one fixed order. A row the
 * reconciliation parked comes back from JSONB with its keys reordered, and the
 * same row must store the same bytes whichever path built it.
 */
const checkedDocumentError = (
  read: UnreadPublisherOutcome,
): PublisherPageError | undefined =>
  read.type === "unavailable" &&
  read.cause.kind === "thrown" &&
  read.cause.error instanceof PublisherPageError
    ? read.cause.error
    : undefined;

type StoredCzNsListingRow = {
  unid: CzNsUnid;
  caseNumber: string;
  additionalCaseNumbers?: readonly string[] | undefined;
};

const storedListingRow = ({
  unid,
  caseNumber,
  additionalCaseNumbers,
}: StoredCzNsListingRow): string =>
  JSON.stringify({
    unid,
    caseNumber,
    additionalCaseNumbers,
  } satisfies Record<keyof StoredCzNsListingRow, unknown>);

type BuildCzNsDecisionFromPagesOptions = {
  row: CzNsListingRow;
  webHtml: string;
  printHtml: string;
};

const buildCzNsDecisionFromPages = ({
  row,
  webHtml,
  printHtml,
}: BuildCzNsDecisionFromPagesOptions): IngestionResult | null => {
  const fields = czNsIdentityFields(row);
  if (fields === null) {
    return null;
  }
  const { unid } = fields;
  const caseNumbers = caseNumbersOf(row);
  const [caseNumber, ...additionalCaseNumbers] = caseNumbers;
  if (caseNumber === undefined) {
    return null;
  }
  const publisherIdentifiers = additionalCaseNumbers.map((value) => ({
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value,
  }));
  const [firstPublisherIdentifier, ...otherPublisherIdentifiers] =
    publisherIdentifiers;
  const webUrl = `${BASE_URL}/WebSearch/${unid}?openDocument`;
  const printUrl = `${BASE_URL}/WebPrint/${unid}?openDocument`;
  const meta = parseDetailPage(webHtml);
  const publishedOnWeb =
    meta["publishedOnWeb"] === undefined
      ? undefined
      : parseCeDate(meta["publishedOnWeb"]);
  // The listing row is stored with the pages so the fingerprint covers the
  // dockets too: an alias-only publisher edit is a changed observation.
  const sourceRaw = encodeSourceRawEnvelope({
    [CZ_NS_RAW_PART.DETAIL]: webHtml,
    [CZ_NS_RAW_PART.PRINT]: printHtml,
    [CZ_NS_RAW_PART.LISTING]: storedListingRow({
      unid,
      caseNumber: row.caseNumber,
      additionalCaseNumbers: row.additionalCaseNumbers,
    }),
  });

  let documentAst: DocumentAst | EmptyAst = EMPTY_AST;
  let fulltext = meta["fulltext"];
  let sourceMetadata: Record<string, unknown> = {};

  if (printHtml) {
    const parsed = parseNsDecisionHtml({
      documentId: unid,
      webUrl,
      printUrl,
      webHtml,
      printHtml,
    });
    documentAst = parsed.documentAst;
    fulltext = parsed.fulltext;
    sourceMetadata = parsed.sourceMetadata;
  }

  const judge = fulltext ? extractJudge(fulltext) : undefined;
  const court = czDecisionCourt({
    adapterKey: ADAPTER_KEYS.CZ_NS,
    ecli: meta["ecli"],
    publisherCourt: CZ_NS_PUBLISHER_COURT,
    sourceDocumentId: unid,
    statedCourt: meta["court"],
  });
  const publishedSummary = summaryOfLabels(meta);

  return plainTextIngestionResult({
    caseNumber,
    ...(firstPublisherIdentifier === undefined
      ? {}
      : {
          identifiers: [firstPublisherIdentifier, ...otherPublisherIdentifiers],
        }),
    sourceDocumentId: unid,
    legacySourceUrls: [webUrl],
    legacyCaseNumber: docketBeforeSiblingSuffix(caseNumber),
    ecli: meta["ecli"],
    court,
    country: ADAPTER_MANIFESTS[ADAPTER_KEYS.CZ_NS].country,
    language: CZ_NS_LANGUAGE,
    decisionDate: meta["decisionDate"]
      ? parseCeDate(meta["decisionDate"])
      : undefined,
    decisionType: meta["decisionType"]?.toLowerCase(),
    fulltext,
    sourceUrl: webUrl,
    documentUrl: webUrl,
    textFields: {
      ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      abstract: sourceTextField(ADAPTER_KEYS.CZ_NS, publishedSummary.abstract),
      legalSentence: sourceTextField(
        ADAPTER_KEYS.CZ_NS,
        publishedSummary.legalSentence,
      ),
    },
    metadata: checkedDecisionMetadata({
      caseNumber,
      ecli: meta["ecli"],
      court,
      decisionDate: meta["decisionDate"]
        ? parseCeDate(meta["decisionDate"])
        : undefined,
      decisionType: meta["decisionType"]?.toLowerCase(),
      ...sourceMetadata,
      judge,
      category: publishedSummary.category,
      collectionNumber:
        meta["collectionNumber"] ?? sourceMetadata["collectionNumber"],
      zverejnenoNaWebu:
        publishedOnWeb ?? isoDate(sourceMetadata["zverejnenoNaWebu"]),
      keywords: meta["keywords"]?.split("\n").flatMap((s) => {
        const trimmed = s.trim();
        return trimmed ? [trimmed] : [];
      }),
      statutes: meta["statutes"]?.split("\n").flatMap((s) => {
        const trimmed = s.trim();
        return trimmed ? [trimmed] : [];
      }),
      additionalCaseNumbers:
        additionalCaseNumbers.length > 0 ? additionalCaseNumbers : undefined,
    }),
    rawHash: sourceFingerprint({ sourceRaw }),
    parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.CZ_NS],
    documentAst,
    sourceRaw,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  });
};

/**
 * Build one decision from a listed row, through this adapter's own fetch and
 * parse path.
 *
 * The crawl and the reconciliation walk both come through here, so neither
 * can parse a decision the other would parse differently. A detail page that
 * does not come back is reported rather than folded into a decision: the
 * crawl skips such an entry and will meet it again, while a reconciliation
 * that stored the listing alone would make the identity held and take the
 * document out of every later pass.
 *
 * The print page is the AST's source and is treated as enrichment: where the
 * publisher has none (404 or 410), the decision still carries the fulltext
 * and metadata the detail page states, and is stored with an empty AST. A
 * print read that failed or was refused is not that absence: the decision is
 * reported unread like a failed detail read rather than stored without its
 * AST. A refusal is reported with its typed `ReadRefusal` and does not stop
 * the crawl.
 */
export const buildCzNsDecision = async (
  row: CzNsListingRow,
  signal?: AbortSignal,
): Promise<CzNsBuildResult> => {
  const fields = czNsIdentityFields(row);
  if (fields === null) {
    return { type: "unkeyable" };
  }
  const { fetchUnid } = fields;

  const webUrl = `${BASE_URL}/WebSearch/${fetchUnid}?openDocument`;
  const printUrl = `${BASE_URL}/WebPrint/${fetchUnid}?openDocument`;

  const context = { adapterKey: ADAPTER_KEYS.CZ_NS, cursor: null };
  const readDocument = async (
    url: string,
    expected: (body: string) => boolean,
  ) => {
    const target = publisherTarget(context.adapterKey, url);
    if (target.isErr()) {
      return {
        type: "unavailable",
        cause: { kind: "thrown", error: target.error },
      } as const;
    }
    const response = await readPublisher(target.value, {
      fetchStage: "document",
      ...context,
      signal,
      headers: COMMON_HEADERS,
      timeoutMs: ADAPTER_TIMEOUT.REQUEST,
      refusalScope: "document",
    });
    const read =
      response.type === "present"
        ? await readPageResponseText(response.value, signal)
        : response;
    if (read.type !== "present") {
      return read;
    }
    const checked = readPublisherTextPage<string>({
      ...context,
      ...read.value,
      refusalScope: "document",
      inspect: (body) =>
        expected(body)
          ? Result.ok(body)
          : Result.err({ type: "expected-content-missing" }),
      isEmpty: () => false,
    });
    const settled = await settleCheckedPublisherPage(checked, context, signal);
    return settled.isOk()
      ? ({ type: "present", value: settled.value } as const)
      : ({
          type: "unavailable",
          cause: { kind: "thrown", error: settled.error },
        } as const);
  };
  const detail = await readDocument(
    webUrl,
    (html) =>
      Object.keys(parseDetailLabels(html)).length > 0 ||
      statedDetailDocket(html) !== undefined ||
      html.search(CZ_NS_DECISION_TEXT_RE) >= 0,
  );
  switch (detail.type) {
    case "present":
      break;
    case "absent":
    case "refused":
    case "unavailable":
      return {
        type: "detail-unavailable",
        page: CZ_NS_RAW_PART.DETAIL,
        read: detail,
      };
    default:
      detail satisfies never;
      return panic(`Unhandled cz-ns detail read: ${String(detail)}`);
  }

  const webHtml = detail.value;
  const buildFromPages = (printHtml: string): CzNsBuildResult => {
    const decision = buildCzNsDecisionFromPages({ row, webHtml, printHtml });
    return decision === null
      ? { type: "unkeyable" }
      : { type: "built", decision };
  };

  const print = await readDocument(
    printUrl,
    (html) =>
      CZ_NS_PRINT_TABLE_RE.test(html) ||
      html.search(CZ_NS_DECISION_TEXT_RE) >= 0,
  );
  switch (print.type) {
    case "present":
      return buildFromPages(print.value);
    case "absent":
      return buildFromPages("");
    case "refused":
    case "unavailable":
      return {
        type: "detail-unavailable",
        page: CZ_NS_RAW_PART.PRINT,
        read: print,
      };
    default:
      print satisfies never;
      return panic(`Unhandled cz-ns print read: ${String(print)}`);
  }
};

const CZ_NS_REPARSABLE_CONTENT_TYPES = new Set([
  "text/html",
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
]);

const storedRawParts = (
  raw: string,
): { webHtml: string; printHtml: string } | null => {
  const envelope = decodeSourceRawEnvelope(raw);
  if (envelope !== null) {
    const webHtml = envelope[CZ_NS_RAW_PART.DETAIL];
    const printHtml = envelope[CZ_NS_RAW_PART.PRINT];
    return typeof webHtml === "string" && typeof printHtml === "string"
      ? { webHtml, printHtml }
      : null;
  }

  const legacy = Result.try((): unknown => JSON.parse(raw)).unwrapOr(null);
  if (!isRecord(legacy)) {
    return null;
  }
  const webHtml = legacy["webHtml"];
  const printHtml = legacy["printHtml"];
  return typeof webHtml === "string" && typeof printHtml === "string"
    ? { webHtml, printHtml }
    : null;
};

type StoredAdditionalCaseNumbers =
  | { type: "missing" }
  | { type: "valid"; value: readonly string[] }
  | { type: "invalid" };

const storedAdditionalCaseNumbers = (
  metadata: Record<string, unknown>,
): StoredAdditionalCaseNumbers => {
  const value = metadata["additionalCaseNumbers"];
  if (value === undefined || value === null) {
    return { type: "missing" };
  }
  return Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
    ? { type: "valid", value }
    : { type: "invalid" };
};

const isCzNsListingRow = (value: unknown): value is CzNsListingRow =>
  isRecord(value) &&
  typeof value["unid"] === "string" &&
  (value["publisherUnid"] === undefined ||
    typeof value["publisherUnid"] === "string") &&
  typeof value["caseNumber"] === "string" &&
  (value["additionalCaseNumbers"] === undefined ||
    (Array.isArray(value["additionalCaseNumbers"]) &&
      value["additionalCaseNumbers"].every(
        (item) => typeof item === "string" && item.trim().length > 0,
      )));

/** The listing row a stored envelope keeps, where it keeps a readable one. */
const listedRowOfStoredRaw = (raw: string): CzNsListingRow | null => {
  const part = decodeSourceRawEnvelope(raw)?.[CZ_NS_RAW_PART.LISTING];
  if (part === undefined) {
    return null;
  }
  const parsed = Result.try((): unknown => JSON.parse(part)).unwrapOr(null);
  return isCzNsListingRow(parsed) ? parsed : null;
};

/** The docket a row is stored under: the first of a legacy joined label. */
const storedPrimaryDocket = (stored: StoredRawReparseInput): string =>
  stored.caseNumber.split(CASE_NUMBER_SEPARATOR).at(0)?.trim() ?? "";

/**
 * Whether a listing row states the docket a row is stored under, directly or
 * as the docket the court suffixed when it published a further decision.
 */
const listsStoredDocket = (
  row: CzNsListingRow,
  stored: StoredRawReparseInput,
): boolean => {
  const docket = storedPrimaryDocket(stored);
  return caseNumbersOf(row).some(
    (listed) =>
      listed === docket || docketBeforeSiblingSuffix(listed) === docket,
  );
};

type ReparseFromListedRowOptions = {
  stored: StoredRawReparseInput;
  raw: string;
  listed: CzNsListingRow;
  heldUnid: CzNsUnid;
};

/**
 * Rebuild from an envelope that keeps the listing row: the publisher's own
 * statement of the document's id and dockets, which the row's columns only
 * copied (and, for older rows, never held or held malformed). The row still
 * has to be the document the envelope lists.
 */
const reparseFromListedRow = ({
  stored,
  raw,
  listed,
  heldUnid,
}: ReparseFromListedRowOptions): StoredRawReparseOutcome => {
  if (!listsStoredDocket(listed, stored)) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      detail: `the envelope lists ${listed.caseNumber}, the row ${stored.caseNumber}`,
    };
  }
  const parts = storedRawParts(raw);
  if (parts === null) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      detail: `no decision pages in the stored payload for ${stored.caseNumber}`,
    };
  }
  const result = buildCzNsDecisionFromPages({
    row: { ...listed, unid: heldUnid },
    webHtml: parts.webHtml,
    printHtml: parts.printHtml,
  });
  if (result === null) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      detail: `the envelope's listing row is invalid for ${stored.caseNumber}`,
    };
  }
  return {
    type: "parsed",
    result: {
      ...result,
      rawHash: sourceFingerprint({ sourceRaw: raw }),
      sourceRaw: raw,
      sourceRawContentType: stored.contentType ?? undefined,
    },
    ...(stored.sourceDocumentId === null
      ? { adoptedSourceDocumentId: result.sourceDocumentId }
      : {}),
    // A legacy joined label ("1 Cdo 1/2026, 1 Cdo 2/2026") or the docket
    // before a sibling suffix is an older spelling of the listed docket.
    ...(result.caseNumber === stored.caseNumber
      ? {}
      : { legacyCaseNumber: stored.caseNumber }),
  };
};

/**
 * Rebuild a decision from either generation of the saved two-page payload.
 * Legacy rows carry their complete docket list in the joined `caseNumber`,
 * while current rows carry aliases in metadata; neither needs a source fetch.
 */
const reparseStoredRaw = (
  stored: StoredRawReparseInput,
): StoredRawReparseOutcome => {
  if (
    stored.contentType !== null &&
    !CZ_NS_REPARSABLE_CONTENT_TYPES.has(stored.contentType)
  ) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT,
      detail: `stored content type ${stored.contentType}`,
    };
  }
  const raw = new TextDecoder().decode(stored.raw);
  const listed = listedRowOfStoredRaw(raw);
  // Check every piece of stored identity evidence (column, both URLs, and
  // listing row when present) in one owner before choosing either path.
  const held = czNsHeldUnid(stored, listed?.unid);
  if (held.type === "unnamed") {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      detail: "missing source document id",
    };
  }
  if (held.type === "contradictory") {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      detail: held.detail,
    };
  }
  if (listed !== null) {
    return reparseFromListedRow({ stored, raw, listed, heldUnid: held.unid });
  }
  const additionalCaseNumbers = storedAdditionalCaseNumbers(stored.metadata);
  if (additionalCaseNumbers.type === "invalid") {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      detail: "stored additional case numbers are malformed",
    };
  }

  const parts = storedRawParts(raw);
  if (parts === null) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      detail: `no decision pages in the stored payload for ${stored.caseNumber}`,
    };
  }
  const result = buildCzNsDecisionFromPages({
    row: {
      unid: held.unid,
      caseNumber: stored.caseNumber,
      additionalCaseNumbers:
        additionalCaseNumbers.type === "valid"
          ? additionalCaseNumbers.value
          : undefined,
    },
    webHtml: parts.webHtml,
    printHtml: parts.printHtml,
  });
  if (result === null) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      detail: `stored identity is invalid for ${stored.caseNumber}`,
    };
  }
  return {
    type: "parsed",
    result: {
      ...result,
      // Over the payload the replay keeps, so a row the crawl stored replays
      // to the hash the crawl gave it.
      rawHash: sourceFingerprint({ sourceRaw: raw }),
      sourceRaw: raw,
      sourceRawContentType: stored.contentType ?? undefined,
    },
    ...(stored.sourceDocumentId === null
      ? { adoptedSourceDocumentId: result.sourceDocumentId }
      : {}),
  };
};

// -- Reconciliation --
//
// The view the crawl walks is sorted by universal id, and a universal id says
// nothing about when its document appeared. So a position in that view is not
// a slice: insert one decision and every `Start=N` after it names a different
// document, which would have a reconciliation double-count and miss in the
// same pass. It is also why the crawl needs reconciling at all — parking its
// cursor near the end of an id-ordered view leaves it watching a stretch of
// the alphabet, not the newest decisions.
//
// The court's own search surface answers a date range instead, and a date
// range is the same question however often it is asked. A slice is therefore
// one UTC day of `datum_predani_na_web`, the day the publisher handed the
// document to the web: `YYYY-MM-DD` sorts lexicographically in chronological
// order, and a past day is closed, since a document published later carries
// the later date. Decision date would have been the more evenly filled axis
// and the wrong one: a 2015 decision first published today would land in a
// 2015 slice the sweep had already settled.

/** The search view, which the publisher's own date filter is addressed to. */
const SEARCH_URL = `${BASE_URL}/$$WebSearch1`;

/** Full-text field holding the day a document was handed to the web. */
const PUBLICATION_DATE_FIELD = "datum_predani_na_web";

/**
 * Results one search can address. The publisher states the ceiling itself
 * ("z 900 zobrazovaných dokumentů", printed alongside the true match count
 * whenever the two differ) and it does not move: `SearchMax` of 300, 1000,
 * 2000 and 5000 all answer 900. Rows past it are not served at all — `Start`
 * of 5001 into a 50,454-result query answers with an empty table rather than
 * the 5001st row — so a slice is asked for in a single request of this size,
 * and a day that does not fit in the window is refused rather than truncated.
 */
const CZ_NS_LISTING_WINDOW = 900;

/**
 * Sent because the publisher's own form sends it and rejects a small value
 * (`SearchMax=1` answers 500), not because it bounds anything: the window
 * above is the publisher's and no value here raises or lowers it.
 */
const SEARCH_MAX = 1000;

/** Keep the view's own order, so one slice's rows come back in a fixed one. */
const SEARCH_ORDER_VIEW = 4;

/**
 * First publication day the search surface can enumerate.
 *
 * The publisher stamped its entire legacy archive with a single publication
 * date when it went online: 2009-12-31 answers with 50,454 documents, 31% of
 * the 164,389 the view holds, against a window that addresses 900. That day
 * is not listable, and no sub-range of it is either — the field the search
 * offers alongside it, the decision date, spreads those documents over some
 * two hundred and forty months, which is past the walk's own page ceiling.
 * The sweep is bounded to the era where the publication date is the date a
 * document actually appeared, which begins the day after. The archive below
 * it is what the crawl's full walk of the id-ordered view already covers;
 * what that walk cannot see, and this capability exists for, is the tip.
 */
export const CZ_NS_FIRST_SLICE =
  ADAPTER_MANIFESTS[ADAPTER_KEYS.CZ_NS].dateRange.fromInclusive;

/**
 * Days near the tip that the reconciliation re-walks on a fast cadence. The
 * court publishes on working days, so a fortnight is around ten days that
 * carry anything, and covers a long weekend plus a public holiday without
 * the fast lane growing.
 */
const CZ_NS_TIP_WINDOW_DAYS = 14;

const czNsDaySlices = createCalendarDaySliceWalk({
  firstSlice: CZ_NS_FIRST_SLICE,
  source: ADAPTER_KEYS.CZ_NS,
});

/** The publisher's own date literal for a slice: `DD.MM.YYYY`. */
const czNsSliceDate = (slice: string): string => {
  const start = Temporal.PlainDate.from(slice);
  const day = String(start.day).padStart(2, "0");
  const month = String(start.month).padStart(2, "0");
  return `${day}.${month}.${String(start.year).padStart(4, "0")}`;
};

/**
 * A result row. The docket and the universal id come out of the same anchor,
 * so a row that names one names the other, and a row that names neither is
 * not a row at all.
 *
 * The docket runs to the anchor's close rather than to the first tag inside
 * it: one decision can settle several dockets, and the publisher prints those
 * inside the one anchor separated by `<br />`. A group that stopped at markup
 * skipped such a row entirely, and the day it fell in then counted one more
 * decision than it listed and could never settle.
 */
const LISTING_ROW_PATTERN =
  /<a\s+class="odk"\s+href="[^"]*\/WebSearch\/(?<unid>[0-9A-Fa-f]{32})\?openDocument"[^>]*>(?<caseNumber>[\s\S]*?)<\/a>/gu;

/** What several dockets settled by one decision are joined with. */
const CASE_NUMBER_SEPARATOR = ", ";

/**
 * `stripHtml` preserves the publisher's `<br />` between co-settled dockets
 * as line breaks. Keep each docket separate for identifier persistence.
 */
const parseListingCaseNumbers = (raw: string): string[] =>
  stripHtml({ html: raw })
    .split("\n")
    .flatMap((part) => {
      const trimmed = part.trim();
      return trimmed.length === 0 ? [] : [trimmed];
    });

/**
 * The two counts the publisher may state about a listing, both captured under
 * one group name so that reading either is the same operation.
 */
const LISTING_COUNT_PATTERN = {
  /** "Výsledky 1 - 23 z 23 zobrazovaných dokumentů." Absent for a lone hit. */
  SHOWN: /Výsledky\s+\d+\s*-\s*\d+\s+z\s+(?<count>\d+)\s+zobrazovaných/u,
  /** "(Podmínce vyhovuje: 50454 )", printed only when the window truncated. */
  MATCHED: /Podmínce vyhovuje:\s*(?<count>\d+)/u,
} as const;

/** The publisher's own words for a day it published nothing on. */
const LISTING_EMPTY_MARKER = "Nebyly nalezeny žádné výsledky vyhledávání";

const parseListingCount = (
  html: string,
  pattern: RegExp,
): number | undefined => {
  const raw = pattern.exec(html)?.groups?.["count"];
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) ? undefined : parsed;
};

const parseListingRows = (html: string): CzNsListingRow[] =>
  [...html.matchAll(LISTING_ROW_PATTERN)].map((match) => {
    const caseNumbers = parseListingCaseNumbers(
      match.groups?.["caseNumber"] ?? "",
    );
    const caseNumber = caseNumbers.at(0) ?? "";
    const additionalCaseNumbers = caseNumbers.slice(1);
    const rawUnid = match.groups?.["unid"] ?? "";
    const canonical = parseCzNsUnid(rawUnid);
    return {
      unid: canonical ?? "",
      ...(canonical !== null && rawUnid !== canonical
        ? { publisherUnid: rawUnid }
        : {}),
      caseNumber,
      additionalCaseNumbers:
        additionalCaseNumbers.length > 0 ? additionalCaseNumbers : undefined,
    };
  });

/**
 * The identity the ingest would store for a listed row.
 *
 * The Domino universal id, which is stable and unique per document and is
 * what {@link buildCzNsDecision} now stores as `sourceDocumentId`. The docket
 * is not: the court publishes a docket's further decisions under the same
 * `znacka`, sometimes distinguished only by a suffix it writes into the number
 * itself ("21 Cdo 288/2026- III.") and often not at all, so a
 * `(caseNumber, language)` key names a docket rather than a document and
 * collapses those rows into one.
 *
 * Rows written before the adapter stated an id are re-keyed by the
 * deterministic `WebSearch/{unid}` URL they carry — see `legacySourceUrls` in
 * the build. The two must state one rule: a walk that keyed rows differently
 * from the ingest would read stored decisions as missing and re-fetch them
 * forever.
 *
 * A row missing either half is unidentifiable rather than keyed on what is
 * left: the crawl drops such an entry, so a slice that counted it would stay
 * short forever.
 */
export const czNsListingIdentity = (row: CzNsListingRow): ListingIdentity => {
  const fields = czNsIdentityFields(row);
  return fields === null
    ? { type: "unidentifiable" }
    : { type: "document", sourceDocumentId: fields.unid };
};

/**
 * One publication day, in one request.
 *
 * There is no paging within a slice, and that is the point: the publisher
 * pages this listing positionally, so a document arriving between two page
 * requests would shift every row after it and have the walk count one twice
 * and never see another. A day is asked for whole, inside the window the
 * publisher will address, or not at all.
 *
 * Only a body that states its own outcome is an answer. The publisher says
 * "Nebyly nalezeny žádné výsledky vyhledávání" for a day it published nothing
 * on, and that is the empty slice. Everything else — a non-2xx, a body with
 * neither rows nor that sentence, a body whose stated counts disagree with
 * the rows it carries, a day larger than the window — is thrown, because a
 * short listing banked as a whole slice records `reported` below the truth
 * and reads ever after as fully collected.
 */
type ReadCzNsSearchListingOptions = {
  /** The publisher's own search query. */
  query: string;
  /** What the query asks for, as errors and cursors name it. */
  label: string;
  signal?: AbortSignal | undefined;
};

/**
 * The rows one search lists, read whole or refused.
 *
 * The one reader of this publisher's search listing: a publication day and a
 * docket are asked for through the same page, so the same rules decide
 * whether a body is an answer.
 */
/** One search's rows and the count the publisher printed for them, if any. */
type CzNsSearchListing = {
  rows: CzNsListingRow[];
  publisherCount: number | undefined;
};

const readCzNsSearchListing = async ({
  query,
  label,
  signal,
}: ReadCzNsSearchListingOptions): Promise<CzNsSearchListing> => {
  const url =
    `${SEARCH_URL}?SearchView&Query=${encodeURIComponent(query)}` +
    `&SearchMax=${SEARCH_MAX}` +
    `&SearchOrder=${SEARCH_ORDER_VIEW}` +
    `&Start=1&Count=${CZ_NS_LISTING_WINDOW}`;

  const response = await readPublisher(url, {
    fetchStage: "listing",
    adapterKey: ADAPTER_KEYS.CZ_NS,
    signal,
    headers: COMMON_HEADERS,
    timeoutMs: ADAPTER_TIMEOUT.REQUEST,
    refusalScope: "source",
  });
  const listing =
    response.type === "present"
      ? await readPageResponseText(response.value, signal)
      : response;
  if (listing.type !== "present") {
    throw unreadPublisherError({
      outcome: listing,
      message: "CZ Supreme Court listing error",
      adapterKey: ADAPTER_KEYS.CZ_NS,
      cursor: label,
    });
  }

  const context = { adapterKey: ADAPTER_KEYS.CZ_NS, cursor: label };
  const page = await settleCheckedPublisherPage(
    readPublisherTextPage<CzNsSearchListing>({
      ...context,
      ...listing.value,
      refusalScope: "source",
      isEmpty: (result) => result.rows.length === 0,
      inspect: (html) => {
        const rows = parseListingRows(html);

        if (rows.length === 0) {
          if (html.includes(LISTING_EMPTY_MARKER)) {
            return Result.ok({ rows: [], publisherCount: undefined });
          }
          return Result.err({
            type: "expected-content-missing",
            message: `CZ Supreme Court listing for ${label} stated neither results nor emptiness`,
          });
        }

        // This count is the day's true size, printed only when it exceeds what the
        // publisher will serve. Any disagreement with the rows carried is refused,
        // in both directions: above, the window truncated the day; below, the body
        // contradicts itself and its rows are not the day it counted. Neither is a
        // listing this walk may bank as a whole slice.
        const matched = parseListingCount(html, LISTING_COUNT_PATTERN.MATCHED);
        if (matched !== undefined && matched !== rows.length) {
          return Result.err({
            type: "expected-content-invalid",
            message: `CZ Supreme Court listing for ${label} counts ${matched} decisions and carries ${rows.length}, against the ${CZ_NS_LISTING_WINDOW} one search addresses`,
          });
        }

        // The publisher counts the rows it is about to print, so its number and the
        // rows parsed out of the same body have to agree. Where they do not, the
        // listing is not the one this parser reads and its shortfall is not a fact
        // about the day. It omits the count for a lone hit and only for a lone hit,
        // so several rows under no count are the same disagreement stated by
        // absence — which is how a change to this markup surfaces as an error
        // rather than as a day that quietly lost most of its decisions.
        const shown = parseListingCount(html, LISTING_COUNT_PATTERN.SHOWN);
        if (shown === undefined ? rows.length > 1 : shown !== rows.length) {
          return Result.err({
            type: "expected-content-invalid",
            message: `CZ Supreme Court listing for ${label} states ${shown ?? "no"} decisions and carries ${rows.length}`,
          });
        }

        if (rows.length >= CZ_NS_LISTING_WINDOW) {
          return Result.err({
            type: "expected-content-invalid",
            message: `CZ Supreme Court listing for ${label} filled the ${CZ_NS_LISTING_WINDOW} a search addresses`,
          });
        }

        return Result.ok({ rows, publisherCount: matched ?? shown });
      },
    }),
    context,
    signal,
  );
  if (page.isErr()) {
    throw page.error;
  }
  return page.value;
};

const listingPage = ({
  rows,
  publisherCount,
}: CzNsSearchListing): ReconciliationSlicePage => ({
  items: rows.map((row) => ({
    identity: czNsListingIdentity(row),
    payload: row,
  })),
  totalPages: rows.length === 0 ? 0 : 1,
  publisherCount,
});

const listCzNsSlicePage = async ({
  page,
  signal,
  slice,
}: ReconciliationSlicePageOptions): Promise<ReconciliationSlicePage> => {
  if (page !== 0) {
    panic(`cz-ns slice page out of range: ${page}`);
  }

  const date = czNsSliceDate(slice);
  return listingPage(
    await readCzNsSearchListing({
      query:
        `[${PUBLICATION_DATE_FIELD}]>=${date} AND ` +
        `[${PUBLICATION_DATE_FIELD}]<=${date}`,
      label: slice,
      signal,
    }),
  );
};

/**
 * Rebuild a decision from a row the loop stored verbatim. The payload is
 * revalidated rather than trusted: it may have been parked for days, and a
 * shape this adapter no longer recognises has to be reported as unbuildable
 * instead of parsed on faith.
 */
const buildCzNsFromPayload = async (
  payload: unknown,
  signal?: AbortSignal,
): Promise<ReconciliationBuildOutcome> => {
  if (!isCzNsListingRow(payload)) {
    return { type: "unkeyable" };
  }
  const built = await buildCzNsDecision(payload, signal);
  switch (built.type) {
    case "built":
      return { type: "built", decision: built.decision };
    case "unkeyable":
      return { type: "unkeyable" };
    case "detail-unavailable": {
      const checkedError = checkedDocumentError(built.read);
      if (checkedError !== undefined) {
        throw checkedError;
      }
      // The status the crawl logs is dropped, not the distinction: the loop
      // parks this item and widens its schedule, and never writes a row that
      // would make the identity held while its document stayed unread.
      return { type: "detail-unavailable" };
    }
    default: {
      built satisfies never;
      return panic(`Unhandled cz-ns build result: ${JSON.stringify(built)}`);
    }
  }
};

/**
 * Every page this court serves for one decision, and whether the row keeps it.
 *
 * The crawl reads a listing view for identities and then two renderings of the
 * decision, and keeps the two renderings. The listing rows are not kept, and
 * the word-processor and portable-document attachments are addressed by an
 * identifier that appears on a listing the crawl does not walk — so reaching
 * them is a question about which listing the crawl uses, not an extra fetch.
 */
const SOURCE_SURFACES = [
  "listing",
  "slice-listing",
  "detail",
  "print",
  "document-pdf",
  "document-rtf",
  "citation-popup",
  "citation-popup-ecli",
  "sitemaps",
] as const;

const CZ_NS_SOURCE_SURFACES = {
  surfaces: {
    listing: storedSourceSurface(CZ_NS_RAW_PART.LISTING),
    "slice-listing": backlogSurface(
      ADAPTER_KEYS.CZ_NS,
      "the publication-day listing is the only page stating the attachment identifiers, and the crawl walks the identifier-ordered view instead",
    ),
    detail: storedSourceSurface(CZ_NS_RAW_PART.DETAIL),
    print: storedSourceSurface(CZ_NS_RAW_PART.PRINT),
    "document-pdf": backlogSurface(
      ADAPTER_KEYS.CZ_NS,
      "the attachment carries an identifier of its own, stated only on the listing the crawl does not walk, and its bytes need an object part rather than a text one",
    ),
    "document-rtf": backlogSurface(
      ADAPTER_KEYS.CZ_NS,
      "the word-processor original the court attaches, reachable and storable on the same terms as the portable-document attachment",
    ),
    "citation-popup": excludedSourceSurface(
      "a citation sentence assembled from fields the row already stores, and the publisher's own template drops part of the date",
    ),
    "citation-popup-ecli": excludedSourceSurface(
      "the same assembled sentence with the identifier the row already stores",
    ),
    sitemaps: excludedSourceSurface(
      "corpus-wide addresses, not a payload about any one decision",
    ),
  } as const satisfies Record<
    (typeof SOURCE_SURFACES)[number],
    SourceSurfaceDisposition
  >,
} as const satisfies SourceSurfaceCensus;

type ReadCzNsListPageOptions = {
  start: number;
  signal: AbortSignal | undefined;
  cursor: string | null;
};

/** One listing page, read whole up to the shared ceiling; any failure throws. */
const readCzNsListPage = async ({
  start,
  signal,
  cursor,
}: ReadCzNsListPageOptions) => {
  const listUrl =
    `${BASE_URL}/WebSearch?ReadViewEntries` +
    `&Count=${PAGE_SIZE}` +
    `&Start=${start}` +
    `&OutputFormat=JSON`;
  const listRead = await readPublisher(listUrl, {
    fetchStage: "listing",
    adapterKey: ADAPTER_KEYS.CZ_NS,
    headers: COMMON_HEADERS,
    signal,
    timeoutMs: ADAPTER_TIMEOUT.REQUEST,
    refusalScope: "source",
  });
  if (listRead.type !== "present") {
    throw unreadPublisherError({
      outcome: listRead,
      message: "CZ Supreme Court list error",
      adapterKey: ADAPTER_KEYS.CZ_NS,
      cursor,
    });
  }
  const listBody = await readBodyText(listRead, signal);
  // An empty body reaches page validation, which rejects it as unreadable.
  const emptyBody =
    listBody.type === "unavailable" && listBody.cause.kind === "empty-body";
  if (listBody.type !== "present" && !emptyBody) {
    throw unreadPublisherError({
      outcome: listBody,
      message: "CZ Supreme Court list error",
      adapterKey: ADAPTER_KEYS.CZ_NS,
      cursor,
    });
  }
  return {
    url: listUrl,
    headers: listRead.value.headers,
    body: listBody.type === "present" ? listBody.value : "",
  };
};

// ── Recapture ───────────────────────────────────────────

/** The docket field the publisher's search addresses. */
const DOCKET_FIELD = "znacka";

/**
 * A row is looked up by its docket rather than by its publication day: the
 * oldest part of this corpus was handed to the web on a few bulk days far
 * larger than one search serves, so a day listing cannot reach those rows,
 * and a docket search names a handful at most.
 */
const czNsRecaptureLookupOf = (
  stored: StoredRawReparseInput,
): string | null => {
  if (storedRawParts(new TextDecoder().decode(stored.raw)) === null) {
    return null;
  }
  const docket = storedPrimaryDocket(stored);
  return docket.length === 0 || docket.includes('"') ? null : docket;
};

const listCzNsDocketPage = async ({
  page,
  signal,
  slice: docket,
}: ReconciliationSlicePageOptions): Promise<ReconciliationSlicePage> => {
  if (page !== 0) {
    panic(`cz-ns docket lookup page out of range: ${page}`);
  }
  return listingPage(
    await readCzNsSearchListing({
      query: `[${DOCKET_FIELD}]="${docket}"`,
      label: docket,
      signal,
    }),
  );
};

/** The universal id a document URL names: `/WebSearch/{unid}?openDocument`. */
const URL_UNID =
  /\/Web(?:Search|Print)\/(?<unid>[0-9A-Fa-f]{32})\?openDocument/u;

/**
 * The universal id a stored row names, wherever it kept one: its own column,
 * or the document URLs a legacy row stored without that column still holds.
 * Ids that disagree name no single decision.
 */
type CzNsHeldUnid =
  | { type: "named"; unid: CzNsUnid }
  | { type: "unnamed" }
  | { type: "contradictory"; detail: string };

const czNsHeldUnid = (
  stored: StoredRawReparseInput,
  listedUnid?: string,
): CzNsHeldUnid => {
  const named: CzNsUnid[] = [];
  if (stored.sourceDocumentId !== null) {
    const columnUnid = parseCzNsUnid(stored.sourceDocumentId);
    if (columnUnid === null) {
      return {
        type: "contradictory",
        detail: "stored source document id is not a CZ-NS Domino universal id",
      };
    }
    if (columnUnid !== stored.sourceDocumentId) {
      return {
        type: "contradictory",
        detail: `stored source document id ${stored.sourceDocumentId} is not in canonical uppercase spelling`,
      };
    }
    named.push(columnUnid);
  }
  for (const url of [stored.sourceUrl, stored.documentUrl]) {
    const raw = URL_UNID.exec(url ?? "")?.groups?.["unid"];
    if (raw !== undefined) {
      const parsed = parseCzNsUnid(raw);
      if (parsed !== null) {
        named.push(parsed);
      }
    }
  }
  if (listedUnid !== undefined) {
    const parsedListed = parseCzNsUnid(listedUnid);
    if (parsedListed === null) {
      return {
        type: "contradictory",
        detail: "the envelope's listing row states an invalid universal id",
      };
    }
    named.push(parsedListed);
  }
  const [first] = named;
  if (first === undefined) {
    return { type: "unnamed" };
  }
  const other = named.find((unid) => unid !== first);
  return other === undefined
    ? { type: "named", unid: first }
    : {
        type: "contradictory",
        detail: `the row names both ${first} and ${other}`,
      };
};

/**
 * A listed row is the stored one when it states the universal id the row
 * names, or, for a row that names none anywhere, its docket. A docket the
 * court published several documents under matches each of them; the caller
 * reports that as ambiguous rather than choosing.
 */
const czNsMatchesStored = (
  { payload }: ReconciliationListingItem,
  stored: StoredRawReparseInput,
): boolean => {
  if (!isCzNsListingRow(payload)) {
    return false;
  }
  const held = czNsHeldUnid(stored);
  if (held.type === "named") {
    return parseCzNsUnid(payload.unid) === held.unid;
  }
  // A row whose ids disagree matches nothing; one naming none, its docket.
  return held.type === "unnamed" && listsStoredDocket(payload, stored);
};

/**
 * The envelope a crawl stores for the listed row and the pages already held,
 * built by {@link buildCzNsDecisionFromPages}, the builder the crawl uses.
 */
const recaptureCzNsStoredRaw = ({
  listingPayload,
  stored,
}: StoredRawRecaptureInput): StoredRawRecaptureOutcome => {
  if (!isCzNsListingRow(listingPayload)) {
    return {
      type: "not-recapturable",
      detail: "the listed item is not a listing row",
    };
  }
  const parts = storedRawParts(new TextDecoder().decode(stored.raw));
  if (parts === null) {
    return {
      type: "not-recapturable",
      detail: `no decision pages in the stored payload for ${stored.caseNumber}`,
    };
  }
  const held = czNsHeldUnid(stored);
  if (held.type === "contradictory") {
    return { type: "identity-mismatch", detail: held.detail };
  }
  const listingUnid = parseCzNsUnid(listingPayload.unid);
  if (held.type === "named" && listingUnid !== held.unid) {
    return {
      type: "identity-mismatch",
      detail: `the listing names ${listingPayload.unid}, the row ${held.unid}`,
    };
  }
  if (!listsStoredDocket(listingPayload, stored)) {
    return {
      type: "identity-mismatch",
      detail: `the listing states ${listingPayload.caseNumber}, the row ${stored.caseNumber}`,
    };
  }
  const decision = buildCzNsDecisionFromPages({
    row: listingPayload,
    webHtml: parts.webHtml,
    printHtml: parts.printHtml,
  });
  if (decision === null) {
    return {
      type: "not-recapturable",
      detail: "the listed row states no universal id and docket",
    };
  }
  return decision.sourceRaw === undefined
    ? panic("The cz-ns builder built a decision without its envelope")
    : {
        type: "recaptured",
        raw: decision.sourceRaw,
        contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      };
};

type CollectCzNsPageOptions = {
  entries: ReturnType<typeof normalizeViewEntries>;
  cursor: string | null;
  start: number;
  prior: OrderedDocumentHoldState | undefined;
  sourceUrl: string;
  signal: AbortSignal | undefined;
};

type CollectUnreadCzNsEntryOptions = {
  built: Extract<CzNsBuildResult, { type: "detail-unavailable" }>;
  /** The entry built from its listing row alone; null when it keys nothing. */
  listed: IngestionResult | null;
  reference: string | null;
  cursor: string | null;
  collected: {
    decisions: IngestionResult[];
    unreadItems: UnreadListedItem[];
    refused: ItemBuildFailure[];
  };
};

/**
 * Where an entry whose page the court did not serve goes. A page answered as
 * gone is stored listing-only with that answer. One left unread is an unread
 * row: the pipeline holds the page for it, then stores it listing-only, and
 * the reconciliation asks for it again.
 */
const collectUnreadCzNsEntry = ({
  built: { read, page },
  listed,
  reference,
  cursor,
  collected,
}: CollectUnreadCzNsEntryOptions): void => {
  const sourceDocumentId = listed?.sourceDocumentId;
  if (listed === null || sourceDocumentId === undefined) {
    collected.refused.push({
      kind: ITEM_BUILD_FAILURE_KIND.UNKEYABLE,
      reference,
    });
  } else {
    switch (read.type) {
      case "absent":
        collected.decisions.push(
          withStoredReadOutcome(listed, {
            type: "absent",
            evidence: read.evidence,
          }),
        );
        break;
      case "refused":
      case "unavailable":
        collected.unreadItems.push({
          listing: { ...listed, sourceDocumentId, isListingOnly: true },
          outcome: read,
        });
        break;
      default:
        read satisfies never;
        panic("Unhandled cz-ns unread page");
    }
  }
  const error = unreadPublisherError({
    outcome: read,
    message: `CZ Supreme Court ${page} page unread`,
    adapterKey: ADAPTER_KEYS.CZ_NS,
    cursor,
  });
  getIngestionDiagnosticsSink().observeFailure(
    classifyFailure(error, "upstream_unavailable"),
    {
      event: "case_law.ingestion.detail_fetch_failed",
      ctx: { adapterKey: ADAPTER_KEYS.CZ_NS, documentId: reference ?? "" },
    },
  );
};

const readCzNsPageEntry = async (
  entry: DominoViewEntry,
  row: CzNsListingRow,
  signal: AbortSignal | undefined,
) => {
  const result = await Result.tryPromise({
    try: async () =>
      await buildPlainTextItem({
        decisionOf: (value) => {
          switch (value.type) {
            case "built":
              return value.decision;
            case "unkeyable":
            case "detail-unavailable":
              return undefined;
            default:
              value satisfies never;
              return panic("Unhandled source build outcome");
          }
        },
        adapterKey: ADAPTER_KEYS.CZ_NS,

        rawListing: JSON.stringify(entry),
        build: async () => await buildCzNsDecision(row, signal),
      }),
    catch: (error) => error,
  });
  if (result.isOk()) {
    return result.value;
  }
  const { error } = result;
  if (
    error instanceof DOMException &&
    (error.name === "AbortError" ||
      (error.name === "TimeoutError" && signal?.aborted))
  ) {
    return { type: "aborted" } as const;
  }
  throw error;
};

const collectCzNsPage = async ({
  entries,
  cursor,
  start,
  prior,
  sourceUrl,
  signal,
}: CollectCzNsPageOptions): Promise<SyncPage> => {
  const decisions: IngestionResult[] = [];
  const refused: ItemBuildFailure[] = [];
  const unreadItems: UnreadListedItem[] = [];
  const unreadOf = () =>
    unreadItems.length === 0 ? {} : { unreadItems: [...unreadItems] };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries.at(i);
    if (!isDominoViewEntry(entry)) {
      refused.push({
        kind: ITEM_BUILD_FAILURE_KIND.LISTING_INVALID,
        reference: null,
      });
      getIngestionDiagnosticsSink().observeFailure(
        classifyFailure(
          new AdapterFetchError({
            adapterKey: ADAPTER_KEYS.CZ_NS,
            cursor,
            message: "invalid-listing-member",
          }),
          "upstream_unavailable",
        ),
        {
          event: "case_law.ingestion.item_build_failed",
          ctx: {
            adapterKey: ADAPTER_KEYS.CZ_NS,
            documentId: String(start + i),
          },
        },
      );
      continue;
    }
    const rawUnid = entry["@unid"] ?? "";
    const canonicalUnid = parseCzNsUnid(rawUnid);
    const unid = canonicalUnid ?? "";
    const caseNumber = entryField(entry, "znacka") ?? "";
    const reference = canonicalUnid;

    const row: CzNsListingRow = {
      caseNumber,
      unid,
      ...(canonicalUnid !== null && rawUnid !== canonicalUnid
        ? { publisherUnid: rawUnid }
        : {}),
    };
    const listing = () => {
      const listed = buildCzNsDecisionFromPages({
        row,
        webHtml: "",
        printHtml: "",
      });
      return listed === null ? null : { ...listed, isListingOnly: true };
    };
    const refusedAtRow = [...refused];
    const heldPage = (hold: OrderedDocumentHold) => ({
      decisions,
      itemBuildFailures: refusedAtRow,
      ...unreadOf(),
      publisherRequest: PUBLISHER_REQUEST.ANSWERED,
      unreadItemsHoldCursor: String(start + i),
      nextCursor: String(start + i),
      sourceUrl,
      orderedDocumentHold: {
        ...hold,
        resumeCursor: String(start + i + 1),
      },
    });
    if (prior?.documentId === unid) {
      const listed = listing();
      if (
        listed !== null &&
        isHeldRefusalDueForCanary(
          prior,
          listed,
          Temporal.Now.instant().epochMilliseconds,
        )
      ) {
        return heldPage({ listing: listed, state: prior });
      }
    }
    const attempted = await readCzNsPageEntry(entry, row, signal);
    if (attempted.type === "aborted") {
      // The next page resumes at this entry, before any outcome was observed.
      return {
        decisions,
        itemBuildFailures: refused,
        ...unreadOf(),
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
        nextCursor: String(start + i),
        sourceUrl,
      };
    }
    if (attempted.type === "item_build_failed") {
      refused.push({
        kind: ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED,
        reference,
      });
      decisions.push(attempted.decision);
      continue;
    }
    const built = attempted.value;

    switch (built.type) {
      case "built": {
        decisions.push(built.decision);
        break;
      }
      case "detail-unavailable": {
        const checkedError = checkedDocumentError(built.read);
        if (checkedError !== undefined) {
          const listed = listing();
          const hold =
            listed === null
              ? undefined
              : orderedDocumentFailure({
                  prior,
                  listing: listed,
                  error: checkedError,
                });
          if (hold === undefined) {
            throw checkedError;
          }
          return heldPage(hold);
        }
        collectUnreadCzNsEntry({
          built,
          listed: listing(),
          reference,
          cursor,
          collected: { decisions, unreadItems, refused },
        });
        break;
      }
      case "unkeyable": {
        refused.push({
          kind: ITEM_BUILD_FAILURE_KIND.UNKEYABLE,
          reference,
        });
        getIngestionDiagnosticsSink().observeFailure(
          classifyFailure(
            new AdapterFetchError({
              adapterKey: ADAPTER_KEYS.CZ_NS,
              cursor,
              message: "unkeyable-listing-member",
            }),
            "upstream_unavailable",
          ),
          {
            event: "case_law.ingestion.item_build_failed",
            ctx: {
              adapterKey: ADAPTER_KEYS.CZ_NS,
              documentId: String(start + i),
            },
          },
        );
        break;
      }
      default: {
        built satisfies never;
        return panic(`Unhandled cz-ns build result: ${JSON.stringify(built)}`);
      }
    }
  }

  // Exhausted or not, the cursor stops where the view stopped. Parking
  // a page back instead re-read the same forty entries every cycle and
  // spent two detail requests on each of them — eighty requests an hour
  // for decisions already held — and it bought nothing: this view is
  // ordered by document id, so what the court adds lands after the
  // cursor, not behind it. A record that does land behind it is the
  // reconciliation ledger's to find, which lists a date in one request.
  //
  // Never null — that restarts the full scan from position 1.
  const nextCursor = String(start + entries.length);

  return {
    decisions,
    publisherRequest: PUBLISHER_REQUEST.ANSWERED,
    nextCursor,
    sourceUrl,
    itemBuildFailures: refused,
    ...unreadOf(),
  };
};

export const czNsAdapter = defineSourceAdapter({
  documentStage: "inline",
  buildStoredDocument: async ({ stored, signal }) => {
    const read = readStoredRawListing({
      stored,
      part: CZ_NS_RAW_PART.LISTING,
      identityOf: (listing) =>
        typeof listing["unid"] === "string" ? listing["unid"] : undefined,
    });
    if (read.type === "rejected") {
      return { type: "incomplete-locator", detail: read.detail };
    }
    if (
      !isCzNsListingRow(read.listing) ||
      !listsStoredDocket(read.listing, stored)
    ) {
      return {
        type: "incomplete-locator",
        detail:
          "Stored NS listing does not name the complete selected identity",
      };
    }
    const outcome = await buildCzNsDecision(read.listing, signal);
    if (outcome.type === "built" && outcome.decision.sourceRaw !== undefined) {
      const fresh = decodeSourceRawEnvelope(outcome.decision.sourceRaw);
      const detail = fresh?.[CZ_NS_RAW_PART.DETAIL];
      const stated =
        detail === undefined ? undefined : statedDetailDocket(detail);
      if (
        stated !== undefined &&
        !caseNumbersOf(read.listing).includes(stated)
      ) {
        return {
          type: "incomplete-locator",
          detail:
            "Fresh NS detail states a different docket from the selected listing",
        };
      }
    }
    return outcome.type === "detail-unavailable"
      ? { type: "detail-unavailable" }
      : outcome;
  },
  key: ADAPTER_KEYS.CZ_NS,
  sourceSurfaces: CZ_NS_SOURCE_SURFACES,
  sourceFields: {
    status: "declared",
    fields: CZ_NS_SOURCE_FIELD_DISPOSITIONS,
    listSourceFields: listCzNsSourceFields,
  },
  language: CZ_NS_LANGUAGE,
  minRequestIntervalMs: 200,
  reparseStoredRaw,
  // Each page fetches 40 decisions + detail pages. ~40s/page.
  // 15 pages ≈ 10 min (within MAX_CYCLE_MS).
  maxSyncPages: 15,

  /**
   * The publisher lists a publication day independently of the crawl cursor,
   * so what a day contains is answerable without walking the id-ordered view
   * to it: enumerate the day, key each row the way the ingest would, and
   * compare against what is held.
   */
  reconciliation: {
    // Publisher identity and content fields exclude listing position, query decoration, and repair aliases.
    heldRequiresDetail: true,
    revisionOf: (payload) =>
      isRecord(payload)
        ? {
            unid: payload["unid"],
            caseNumber: payload["caseNumber"],
            additionalCaseNumbers: payload["additionalCaseNumbers"],
          }
        : null,
    identityOfStoredListing: (listing) =>
      isCzNsListingRow(listing) ? czNsIdentityFields(listing)?.unid : undefined,
    firstSlice: CZ_NS_FIRST_SLICE,
    ...czNsDaySlices.walk,
    tipWindowDays: CZ_NS_TIP_WINDOW_DAYS,
    // Rows stored before the envelope kept the listing row, or with no
    // universal id or a malformed docket list, are upgraded from a docket
    // search and then replay like a crawled row.
    recapture: {
      lookupOf: czNsRecaptureLookupOf,
      listLookup: listCzNsDocketPage,
      matchesStored: czNsMatchesStored,
      recaptureStoredRaw: recaptureCzNsStoredRaw,
    },
    listSlicePage: listCzNsSlicePage,
    buildDecision: buildCzNsFromPayload,
  },

  async getTotalCount(signal) {
    try {
      const url =
        `${BASE_URL}/WebSearch?ReadViewEntries` +
        `&Count=1&Start=1&OutputFormat=JSON`;

      const read = await readPublisher(url, {
        fetchStage: "listing",
        adapterKey: ADAPTER_KEYS.CZ_NS,
        signal,
        headers: COMMON_HEADERS,
        timeoutMs: ADAPTER_TIMEOUT.REQUEST,
        refusalScope: "source",
      });
      if (read.type !== "present") {
        return read.type === "unavailable" && read.cause.kind === "thrown"
          ? sourceTotalProbeFailed(errorTag(read.cause.error), read.cause.error)
          : sourceTotalProbeFailed(
              SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS,
              unreadPublisherError({
                outcome: read,
                message: "Total request failed",
                adapterKey: ADAPTER_KEYS.CZ_NS,
                cursor: null,
              }),
            );
      }

      const text = await readPageResponseText(read.value, signal);
      if (text.type !== "present") {
        return sourceTotalProbeFailed(
          SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
          null,
        );
      }
      const context = { adapterKey: ADAPTER_KEYS.CZ_NS, cursor: null };
      const count = await settleCheckedPublisherPage(
        readPublisherTextPage<string>({
          ...context,
          ...text.value,
          refusalScope: "source",
          isEmpty: (raw) => raw === "0",
          inspect: (body) =>
            inspectPublisherJson(body, (json) =>
              isDominoViewResponse(json)
                ? json["@toplevelentries"] || null
                : null,
            ),
        }),
        context,
        signal,
      );
      return count.isOk()
        ? sourceTotalRead(Number.parseInt(count.value, 10))
        : sourceTotalProbeFailed(
            count.error.stopKind === "publisher_refusal"
              ? SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS
              : SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
            count.error,
          );
    } catch (error) {
      return {
        type: "probe-failed",
        errorTag: errorTag(error),
        refusal: sourceTotalRefusalOf(error),
      };
    }
  },

  async fetchPage(cursor, config, signal) {
    return await Result.tryPromise({
      try: async () => {
        const start = cursor ? Number.parseInt(cursor, 10) : 1;
        const prior = orderedDocumentHoldState(config);

        const listPage = await readCzNsListPage({ start, signal, cursor });

        const validatedPage = await validateLivePublisherPage({
          signal,
          adapterKey: ADAPTER_KEYS.CZ_NS,
          cursor,
          headers: listPage.headers,
          body: listPage.body,
          isEmpty: (value) =>
            isDominoViewResponse(value) &&
            (/^0+$/u.test(value["@toplevelentries"] ?? "") ||
              !normalizeViewEntries(value.viewentry).some(isDominoViewEntry)),
          expectation: {
            kind: "json",
            minBytes: 2,
            shape: (value) =>
              isDominoViewResponse(value) &&
              typeof value["@toplevelentries"] === "string" &&
              /^\d+$/u.test(value["@toplevelentries"]) &&
              (Number(value["@toplevelentries"]) === 0 ||
                start > Number(value["@toplevelentries"]) ||
                normalizeViewEntries(value.viewentry).length > 0),
          },
        });
        if (validatedPage.isErr()) {
          throw validatedPage.error;
        }
        const json = validatedPage.value;
        if (!isDominoViewResponse(json)) {
          throw new AdapterFetchError({
            message: "CZ Supreme Court list returned an invalid payload",
            adapterKey: ADAPTER_KEYS.CZ_NS,
            cursor,
          });
        }
        const entries = normalizeViewEntries(json.viewentry);

        return await collectCzNsPage({
          entries,
          cursor,
          start,
          prior,
          sourceUrl: listPage.url,
          signal,
        });
      },
      catch: adapterCatch(ADAPTER_KEYS.CZ_NS, cursor),
    });
  },
});
