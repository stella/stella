// parser-output-unchanged: The attachment check retains original recorded ruling HTML and classifies stand-in responses separately.
// parser-output-unchanged: classify missing page structure and invalid counts without changing accepted publisher records.
// parser-output-unchanged: [pl-kio] Attachment validation supplies the same bounded DOM to the ruling parser.
// parser-output-unchanged: [pl-kio] extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: diagnostics and pure helper imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: jurisdiction parser imports moved to @stll/case-law-parsers.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: Map and own-property refactor preserves identical runtime output
// parser-output-unchanged: a page states whether the publisher was asked; parsed decision output is unchanged.
// parser-output-unchanged: Reconciliation exposes the existing listing total for the census; decision parsing and listed identities are unchanged.
// parser-output-unchanged: imports ingestion bindings directly from their existing owner.
// parser-output-unchanged: shared warning projection changes error telemetry only; parsed decisions are unchanged.
// parser-output-unchanged: typed publisher reads classify HTTP and body failures without changing parsed decision output.
import { panic, Result } from "better-result";
import { Buffer } from "node:buffer";

import { createCalendarDaySliceWalk } from "@stll/case-law-adapters/calendar-day-slice-walk";
import { logDocumentParseFailure } from "@stll/case-law-adapters/document-parse-failure";
import { buildPlainTextItem } from "@stll/case-law-adapters/item-build";
import {
  type PublisherPageError,
  type PublisherPageEvidence,
  readPublisherTextPage,
  unavailablePublisherPageCause,
} from "@stll/case-law-adapters/publisher-page";
import { publisherRequestIntervalMs } from "@stll/case-law-adapters/publisher-policy";
import {
  readPublisher,
  unavailablePublisherStatus,
  unreadPublisherError,
} from "@stll/case-law-adapters/publisher-read";
import {
  parkPublisherReadRefusal,
  rethrowCycleStop,
} from "@stll/case-law-adapters/retry";
import { adapterCatch } from "@stll/case-law-adapters/utils";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  ADAPTER_TIMEOUT,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  defineSourceAdapter,
  EMPTY_AST,
  encodeSourceRawEnvelope,
  excludedSourceSurface,
  isPersistableSourceDocumentId,
  PUBLISHER_REQUEST,
  readStoredRawListing,
  replayUnavailableListing,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  SOURCE_TOTAL_PROBE_FAILURE,
  sourceTotalProbeFailed,
  sourceTotalRead,
  storedSourceSurface,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  DecisionJudgeInput,
  EmptyAst,
  IngestionResult,
  ListingIdentity,
  RawIngestionResult,
  ReconciliationBuildOutcome,
  ReconciliationSlicePage,
  ReconciliationSlicePageOptions,
  SourceFieldDisposition,
  SourceRawParts,
  SourceSurfaceCensus,
  SourceSurfaceDisposition,
  SourceTotalCount,
  StoredRawReparseInput,
  StoredRawReparseOutcome,
  SyncPage,
  UnreadListedItem,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  type DocumentSuccessor,
  mayProbeAfterDocumentFailure,
  mayProbeAfterDocumentRefusal,
  orderedDocumentFailure,
  type OrderedDocumentHold,
  type OrderedDocumentHoldState,
  orderedDocumentHoldState,
  probeOrderedDocument,
  relayHeldDocument,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { readPublisherHold } from "@stll/case-law-ingestion-core/publisher-page";
import { restrictOutboundUrl } from "@stll/case-law-ingestion-core/restrict-outbound-url";
import { parsePlDecisionContent } from "@stll/case-law-parsers/pl-courts";
import { readPlKioLayout } from "@stll/case-law-parsers/pl-kio-layout";
import {
  legacyQuarantineHtmlText,
  visibleHtmlText,
} from "@stll/case-law-parsers/shared-inlines";
import { BodyByteLimitError } from "@stll/fetch/body-reader";
import type * as cheerio from "@stll/html";
import type { AnyNode } from "@stll/html/nodes";
import {
  DECISION_IDENTIFIER_TYPES,
  type DecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
// parser-output-unchanged: imports the document AST from its package owner
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DocumentFetchStage } from "@stll/legal-atlas/document-fetch-diagnostics";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
// parser-output-unchanged: SHA-256 ownership changes preserve input bytes, serialization and update order, so stored hashes and parser output remain identical.
import { sha256Hex as hashContent } from "@stll/sha256/bun";
import { readCappedBytes } from "@stll/skills/streaming";
import { Temporal } from "@stll/time";

import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  type ReadOutcome,
  readPresent,
  readUnavailable,
  type ReadUnavailableCause,
  type UnavailablePublisherPageCause,
} from "@/api/lib/errors/read-outcome";
import type { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
/**
 * Polish public-procurement rulings from the UZP decision database.
 *
 * orzeczenia.uzp.gov.pl publishes the rulings of the Krajowa Izba Odwoławcza
 * and the court rulings on complaints against them (district courts, and a
 * handful from the administrative courts and the Supreme Court). Three
 * surfaces per ruling, all HTML:
 *
 *   POST /Home/GetResults       the listing: ten rows a page, filtered by an
 *                               issue-date range (`Dt`), sorted by `Srt`
 *   GET  /Home/Details/{id}     the record: labelled fields, the appeals the
 *                               ruling decided and how, provisions, index
 *   GET  /Home/ContentHtml/{id} the document, converted from the original
 *
 * The listing states its own count (`resultCounts`), so a walk knows where a
 * window ends; asked for a page past the end, it serves the last page again
 * rather than an empty one, which is why every walk below stops on the count
 * and never on an empty page.
 *
 * Rows sort by issue date, then by id. The database also holds rulings with
 * no issue date, and a few dated past the present: no month the walk reaches
 * lists them, and the unfiltered ascending listing serves them last, the
 * undated ones in id order, so a later arrival appends. That tail is walked
 * once the months are caught up, and re-read on every parked cycle; the
 * day-sliced reconciliation cannot reach it.
 *
 * Cursor format: `YYYY-MM:offset+tail` — the month being walked and the row
 * offset reached inside it, oldest first, and the rows of the tail read so
 * far. At the present month the month part parks on its count.
 *
 * Overlap with `pl-courts`: SAOS mirrors KIO rulings until 2018 and holds
 * more of them for those years than this database does. The two sources have
 * separate id spaces; {@link plProcurementRulingKeys} is the relationship
 * between their rows, and nothing here merges or deletes either side.
 */
import {
  decisionCourtExceedsStorage,
  storedCaseNumberOf,
} from "@/api/lib/legal-search/ingestion-normalization";
import { isRecord } from "@/api/lib/type-guards";

import {
  loadPlKioHtml,
  PL_KIO_DOCUMENT_REJECTION,
  PL_KIO_HTML_BUDGET,
  PL_KIO_RESPONSE_BYTE_CAP,
  PlKioHtmlBudgetError,
  type PlKioResponseKind,
  readPlKioHtml,
} from "./pl-kio-response-budget";

const diagnostics = getIngestionDiagnosticsSink();

// ── Publisher boundary ───────────────────────────────────

const ORIGIN = "https://orzeczenia.uzp.gov.pl";

const PL_KIO_HOST_POLICY = {
  type: "exact-origin",
  origins: [ORIGIN],
} as const;

const LISTING_PATH = "/Home/GetResults";

const MIN_REQUEST_INTERVAL_MS = publisherRequestIntervalMs(ADAPTER_KEYS.PL_KIO);

/** Rows the listing serves a page; it takes no page-size parameter. */
const PL_KIO_PAGE_SIZE = 10;

const PL_KIO_LANGUAGE = "pl";

const PL_KIO_SOURCE_SYSTEM = "orzeczenia.uzp.gov.pl";

const PL_KIO_FIRST_SLICE =
  ADAPTER_MANIFESTS[ADAPTER_KEYS.PL_KIO].dateRange.fromInclusive;

const PL_KIO_FIRST_MONTH = PL_KIO_FIRST_SLICE.slice(0, 7);

/** Days near the tip the reconciliation re-walks on a fast cadence. */
const PL_KIO_TIP_WINDOW_DAYS = 14;

/**
 * Empty months one `fetchPage` may step over before it banks its progress.
 * The years before 2008 are almost all empty.
 */
const MAX_EMPTY_MONTH_SKIPS = 12;

/** The listing's sort keys. Ties on the date sort by id, ascending. */
const SORT = { DATE_ASC: "date_asc" } as const;

/**
 * Where each kind's count sits in `resultCounts`, which the search page reads
 * as `ALL,KIO,SO,SA,SN`.
 */
const RESULT_COUNT_INDEX = { ALL: 0, KIO: 1, SO: 2, SA: 3, SN: 4 } as const;

/** The categories the database files a ruling under. */
const PL_KIO_KINDS = ["KIO", "SO", "SA", "SN"] as const;

type PlKioKind = (typeof PL_KIO_KINDS)[number];

const isPlKioKind = (value: string): value is PlKioKind =>
  PL_KIO_KINDS.some((kind) => kind === value);

/** The placeholder the pages print for a field with no value. */
const NO_VALUE = "-";

// ── Text helpers ─────────────────────────────────────────

const collapse = (text: string): string => text.replace(/\s+/gu, " ").trim();

const presentText = (text: string | undefined): string | undefined => {
  if (text === undefined) {
    return undefined;
  }
  const collapsed = collapse(text);
  return collapsed.length === 0 || collapsed === NO_VALUE
    ? undefined
    : collapsed;
};

const DMY_DATE = /^(?<day>\d{2})-(?<month>\d{2})-(?<year>\d{4})$/u;

/** A `DD-MM-YYYY` date as ISO, or `undefined` for anything else. */
const plKioIsoDate = (value: string | undefined): string | undefined => {
  const groups = value === undefined ? undefined : DMY_DATE.exec(value)?.groups;
  if (groups === undefined) {
    return undefined;
  }
  return isoOf(
    Number(groups["year"]),
    Number(groups["month"]),
    Number(groups["day"]),
  );
};

const isoOf = (year: number, month: number, day: number): string | undefined =>
  Result.try({
    try: () =>
      Temporal.PlainDate.from(
        { year, month, day },
        { overflow: "reject" },
      ).toString(),
    catch: () => null,
  }).unwrapOr(null) ?? undefined;

/** `dd-mm-yyyy`, the form the listing's date filter takes. */
const dmyOf = (iso: string): string =>
  `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}`;

const POLISH_MONTHS = {
  stycznia: 1,
  lutego: 2,
  marca: 3,
  kwietnia: 4,
  maja: 5,
  czerwca: 6,
  lipca: 7,
  sierpnia: 8,
  września: 9,
  października: 10,
  listopada: 11,
  grudnia: 12,
} as const;

const isPolishMonth = (value: string): value is keyof typeof POLISH_MONTHS =>
  Object.hasOwn(POLISH_MONTHS, value);

/** How far into the text the header's date is looked for. */
const HEADER_DATE_WINDOW = 600;

const HEADER_DATE =
  /dnia\s+(?:(?<day>\d{1,2})\s+(?<monthName>\p{L}+)\s+(?<year>\d{4})|(?<dd>\d{1,2})\.(?<mm>\d{1,2})\.(?<yyyy>\d{4}))/iu;

/**
 * The issue date the document's own header states ("z dnia 28 lipca 2020 r.",
 * "Warszawa, dnia 1 września 2025 roku", "z dnia 07.12.2007 r."), for a
 * ruling the database lists with none. Only the header is read: a date later
 * in the text is a hearing or a filing, not the ruling.
 */
export const plKioHeaderDate = (fulltext: string): string | undefined => {
  const groups = HEADER_DATE.exec(
    fulltext.slice(0, HEADER_DATE_WINDOW),
  )?.groups;
  if (groups === undefined) {
    return undefined;
  }
  const monthName = groups["monthName"]?.toLocaleLowerCase("pl-PL");
  if (monthName !== undefined) {
    return isPolishMonth(monthName)
      ? isoOf(
          Number(groups["year"]),
          POLISH_MONTHS[monthName],
          Number(groups["day"]),
        )
      : undefined;
  }
  return isoOf(
    Number(groups["yyyy"]),
    Number(groups["mm"]),
    Number(groups["dd"]),
  );
};

// ── Listing ──────────────────────────────────────────────

/** One row of the listing, keyed by the label the page prints. */
type PlKioListingItem = {
  id?: string | undefined;
  /** "Organ wydający". */
  court?: string | undefined;
  /** "Rodzaj dokumentu". */
  documentType?: string | undefined;
  /** "Sygnatura", joined appeals separated by `|`. */
  signature?: string | undefined;
  /** "Data wydania", `DD-MM-YYYY`, or absent where the page prints `-`. */
  issueDate?: string | undefined;
  /** The row's markup as served, so a field read later is still in the row. */
  html?: string | undefined;
};

const LISTING_LABELS = {
  "Organ wydający": "court",
  "Rodzaj dokumentu": "documentType",
  Sygnatura: "signature",
  "Data wydania": "issueDate",
} as const satisfies Record<string, keyof PlKioListingItem>;

const isListingLabel = (label: string): label is keyof typeof LISTING_LABELS =>
  Object.hasOwn(LISTING_LABELS, label);

const DETAILS_HREF = /^\/Home\/Details\/(?<id>\d+)$/u;

type PlKioListingPage = {
  /** `resultCounts`, in the page's own `ALL,KIO,SO,SA,SN` order. */
  counts: readonly [number, number, number, number, number];
  rows: PlKioListingItem[];
};

type PlKioContentFailure =
  "expected-content-missing" | "expected-content-invalid";

const readPlKioListingItem = (
  node: cheerio.Cheerio<AnyNode>,
  readText = visibleHtmlText,
): PlKioListingItem => {
  const fields = new Map<string, string | undefined>();
  const labels = node.find("label");
  labels.each((index) => {
    const label = labels.eq(index);
    const name = collapse(readText(label)).replace(/:$/u, "");
    if (!isListingLabel(name)) {
      return;
    }
    const parent = label.parent().clone();
    parent.find("label").remove();
    fields.set(LISTING_LABELS[name], presentText(readText(parent)));
  });
  const href = node.find("a.link-details").attr("href");
  return {
    html: node.toString(),
    ...Object.fromEntries(fields),
    id:
      href === undefined ? undefined : DETAILS_HREF.exec(href)?.groups?.["id"],
  };
};

const inspectPlKioListing = (
  html: string,
): Result<PlKioListingPage, PlKioContentFailure> => {
  const parsed = readPlKioHtml(html, {
    maxBytes: PL_KIO_RESPONSE_BYTE_CAP.listing,
  });
  if (parsed.type !== "accepted") {
    return Result.err("expected-content-invalid");
  }
  const $ = parsed.document;
  const countInput = $("#resultCounts");
  if (
    countInput.length === 0 &&
    $(".search-list-heading, .result-count-info, .search-list-item").length ===
      0
  ) {
    return Result.err("expected-content-missing");
  }
  const rawCounts = countInput.attr("value");
  const counts = rawCounts?.split(",").map((part) => part.trim());
  if (
    counts?.length !== 5 ||
    !counts.every(
      (count) => /^\d+$/u.test(count) && Number.isSafeInteger(Number(count)),
    )
  ) {
    return Result.err("expected-content-invalid");
  }
  const [all = 0, kio = 0, so = 0, sa = 0, sn = 0] = counts.map(Number);
  if (all !== kio + so + sa + sn) {
    return Result.err("expected-content-invalid");
  }

  const rows = $(".search-list-item")
    .toArray()
    .map((element) => readPlKioListingItem($(element)));

  return Result.ok({ counts: [all, kio, so, sa, sn], rows });
};

/** A page must state the count even when the listing is empty. */
export const readPlKioListing = (html: string): PlKioListingPage | null => {
  const inspected = inspectPlKioListing(html);
  return inspected.isOk() ? inspected.value : null;
};

/** Renormalize a stored or parked listing row; nothing is taken on faith. */
const normalizePlKioListingItem = (
  value: Record<string, unknown>,
): PlKioListingItem => {
  const text = (key: keyof PlKioListingItem): string | undefined => {
    const field = value[key];
    return typeof field === "string" && field.length > 0 ? field : undefined;
  };
  return {
    id: text("id"),
    court: text("court"),
    documentType: text("documentType"),
    signature: text("signature"),
    issueDate: text("issueDate"),
    html: text("html"),
  };
};

const QUARANTINE_ID_PREFIX = "uzp-quarantine:";

/**
 * The content-addressed identity of a counted row that states no record id.
 * Built from the fields that stay on the row when its link recovers, so the
 * repair that learns the id enriches the audited row instead of adding one.
 */
const plKioQuarantineId = (item: PlKioListingItem): string =>
  `${QUARANTINE_ID_PREFIX}${hashContent(
    JSON.stringify({
      court: item.court,
      documentType: item.documentType,
      signature: item.signature,
      issueDate: item.issueDate,
    }),
  )}`;

// Raw-text digests are repair aliases only; newly quarantined rows use visible fields.
const plKioQuarantineRepairIds = (item: PlKioListingItem): string[] => {
  const canonicalId = plKioQuarantineId(item);
  if (item.html === undefined) {
    return [canonicalId];
  }
  const parsed = readPlKioHtml(item.html, {
    maxBytes: PL_KIO_RESPONSE_BYTE_CAP.listing,
  });
  if (parsed.type !== "accepted") {
    return [canonicalId];
  }
  const $ = parsed.document;
  const legacyId = plKioQuarantineId(
    readPlKioListingItem($(".search-list-item"), legacyQuarantineHtmlText),
  );
  return [...new Set([canonicalId, legacyId])];
};

/** The database's own record id, where the row states a usable one. */
const publisherIdOf = (item: PlKioListingItem): string | undefined => {
  const { id } = item;
  return id !== undefined && isPersistableSourceDocumentId(id) ? id : undefined;
};

const sourceDocumentIdOf = (item: PlKioListingItem): string =>
  publisherIdOf(item) ?? plKioQuarantineId(item);

/**
 * The identity the ingest stores a listed row under: the database's own id,
 * which its record and document addresses are built from. A signature is not
 * one — the same appeal number recurs across a ruling and its correction. A
 * row with no usable id is kept under its quarantine identity.
 */
export const plKioListingIdentity = (
  item: PlKioListingItem,
): ListingIdentity => ({
  type: "document",
  sourceDocumentId: sourceDocumentIdOf(item),
});

// ── Detail record ────────────────────────────────────────

/** One appeal a ruling decided, as the record lists it. */
type PlKioCase = {
  caseNumber: string;
  /** For a court ruling: the chamber's own signature of the appeal reviewed. */
  reviewedCaseNumber?: string | undefined;
  /** How the appeal ended ("oddalone", "uwzględnione", "oddala skargę"…). */
  outcome?: string | undefined;
};

type PlKioDetail = {
  kind: PlKioKind | undefined;
  /** The page heading: the signature, and the only one a court ruling shows. */
  heading: string | undefined;
  /** Every labelled value, by the label the page prints. */
  fields: ReadonlyMap<string, string>;
  cases: PlKioCase[];
  /** Items of each titled list ("Kluczowe przepisy ustawy Pzp", …). */
  lists: ReadonlyMap<string, string[]>;
};

const CASE_LIST_LABELS = [
  "Sygnatura akt / Sposób rozstrzygnięcia",
  "Sygnatura akt / Sygnatura KIO / Sposób rozstrzygnięcia",
] as const;

const isCaseListLabel = (label: string): boolean =>
  CASE_LIST_LABELS.some((candidate) => candidate === label);

const CASE_SEPARATOR = " / ";

/**
 * One line of the case list. The outcome is always the last segment; a court
 * ruling puts the chamber's signature between. Split from the ends because an
 * early chamber signature can itself carry " / " ("KIO/UZP 192 / 08").
 */
export const plKioCaseOf = (
  line: string,
  withReviewed: boolean,
): PlKioCase[] => {
  const segments = collapse(line).split(CASE_SEPARATOR);
  const outcome = segments.length > 1 ? presentText(segments.pop()) : undefined;
  const [first, ...rest] = segments;
  const caseText = withReviewed ? first : segments.join(CASE_SEPARATOR);
  const reviewedCaseNumber = withReviewed
    ? presentText(rest.join(CASE_SEPARATOR))
    : undefined;
  // Joined appeals share one line, separated by `|`.
  return (caseText ?? "")
    .split("|")
    .map((part) => presentText(part))
    .filter((part) => part !== undefined)
    .map((caseNumber) => {
      const entry: PlKioCase = { caseNumber };
      if (reviewedCaseNumber !== undefined) {
        entry.reviewedCaseNumber = reviewedCaseNumber;
      }
      if (outcome !== undefined) {
        entry.outcome = outcome;
      }
      return entry;
    });
};

const KIND_HREF = /[?&]Kind=(?<kind>[A-Z]+)/u;

const inspectPlKioDetail = (
  html: string,
): Result<PlKioDetail, PlKioContentFailure> => {
  const parsed = readPlKioHtml(html, {
    maxBytes: PL_KIO_RESPONSE_BYTE_CAP.detail,
  });
  if (parsed.type !== "accepted") {
    return Result.err("expected-content-invalid");
  }
  const $ = parsed.document;
  const metrics = $(".details-metrics");
  const metricsLink = $('a[href^="/Home/PdfMetrics/"]');
  if (metrics.length === 0) {
    return Result.err(
      metricsLink.length === 0 && $('a[href^="/Home/PdfContent/"]').length === 0
        ? "expected-content-missing"
        : "expected-content-invalid",
    );
  }

  const heading = presentText(
    visibleHtmlText(
      $("#pageContent h2.section-title")
        .first()
        .clone()
        .children()
        .remove()
        .end(),
    ),
  );
  const kindHref = metricsLink.attr("href");
  const kindText =
    kindHref === undefined
      ? undefined
      : KIND_HREF.exec(kindHref)?.groups?.["kind"];
  const kind =
    kindText !== undefined && isPlKioKind(kindText) ? kindText : undefined;

  const fields = new Map<string, string>();
  const cases: PlKioCase[] = [];
  metrics.find("label").each((_, element) => {
    const label = collapse(visibleHtmlText($(element)));
    const container = $(element).parent();
    if (isCaseListLabel(label)) {
      // Recorded even when empty, so the inventory sees the label.
      fields.set(label, "");
      container.find("li").each((__, item) => {
        cases.push(
          ...plKioCaseOf(
            visibleHtmlText($(item)),
            label === "Sygnatura akt / Sygnatura KIO / Sposób rozstrzygnięcia",
          ),
        );
      });
      return;
    }
    const value = container.clone();
    value.find("label").remove();
    fields.set(label, collapse(visibleHtmlText(value)));
  });

  const lists = new Map<string, string[]>();
  metrics.find("b").each((_, element) => {
    const title = collapse(visibleHtmlText($(element)));
    const items = $(element)
      .nextAll("p")
      .first()
      .find("a")
      .toArray()
      .flatMap((anchor) => visibleHtmlText($(anchor)).split("|"))
      .map((item) => presentText(item))
      .filter((item) => item !== undefined);
    lists.set(title, items);
  });

  if (
    kind === undefined &&
    heading === undefined &&
    cases.length === 0 &&
    ![...fields.values()].some((value) => value.length > 0) &&
    ![...lists.values()].some((items) => items.length > 0)
  ) {
    return Result.err("expected-content-invalid");
  }
  return Result.ok({ kind, heading, fields, cases, lists });
};

/** Read the record's metrics when its detail page is present. */
export const readPlKioDetail = (html: string): PlKioDetail | null => {
  const inspected = inspectPlKioDetail(html);
  return inspected.isOk() ? inspected.value : null;
};

// ── Source-field inventory ───────────────────────────────

/**
 * Every label and titled list the record page prints, across the four kinds.
 * A label outside this list is reported and kept verbatim on the row.
 */
const SOURCE_FIELDS = [
  "Organ wydający",
  "Rodzaj dokumentu",
  "Data wydania rozstrzygnięcia",
  "Przewodniczący",
  "Zamawiający",
  "Miejscowość",
  "Sygnatura akt / Sposób rozstrzygnięcia",
  "Sygnatura akt / Sygnatura KIO / Sposób rozstrzygnięcia",
  "Tryb postępowania",
  "Rodzaj zamówienia",
  "Izba",
  "Skarżony organ",
  "Wynik postępowania",
  "Kluczowe przepisy ustawy Pzp",
  "Zagadnienia merytoryczne w odwołaniu z Indeksu tematycznego",
] as const;

type PlKioSourceField = (typeof SOURCE_FIELDS)[number];

const isSourceField = (value: string): value is PlKioSourceField =>
  SOURCE_FIELDS.some((field) => field === value);

type PlKioPublisherRecord = Readonly<Record<PlKioSourceField, unknown>>;

const PL_KIO_SOURCE_FIELDS = {
  "Organ wydający": {
    disposition: "stored",
    target: { type: "result", key: "court" },
  },
  "Rodzaj dokumentu": {
    disposition: "stored",
    target: { type: "metadata", key: "decisionForm" },
  },
  "Data wydania rozstrzygnięcia": {
    disposition: "stored",
    target: { type: "result", key: "decisionDate" },
  },
  Przewodniczący: {
    disposition: "stored",
    target: { type: "result", key: "judges" },
  },
  Zamawiający: {
    disposition: "stored",
    target: { type: "metadata", key: "contractingAuthority" },
  },
  Miejscowość: {
    disposition: "stored",
    target: { type: "metadata", key: "contractingAuthorityCity" },
  },
  "Sygnatura akt / Sposób rozstrzygnięcia": {
    disposition: "stored",
    target: { type: "metadata", key: "cases" },
  },
  "Sygnatura akt / Sygnatura KIO / Sposób rozstrzygnięcia": {
    disposition: "stored",
    target: { type: "metadata", key: "cases" },
  },
  "Tryb postępowania": {
    disposition: "stored",
    target: { type: "metadata", key: "procedure" },
  },
  "Rodzaj zamówienia": {
    disposition: "stored",
    target: { type: "metadata", key: "contractType" },
  },
  Izba: { disposition: "stored", target: { type: "metadata", key: "chamber" } },
  "Skarżony organ": {
    disposition: "stored",
    target: { type: "metadata", key: "challengedAuthority" },
  },
  "Wynik postępowania": {
    disposition: "stored",
    target: { type: "metadata", key: "outcome" },
  },
  "Kluczowe przepisy ustawy Pzp": {
    disposition: "stored",
    target: { type: "metadata", key: "legalBases" },
  },
  "Zagadnienia merytoryczne w odwołaniu z Indeksu tematycznego": {
    disposition: "stored",
    target: { type: "metadata", key: "keywords" },
  },
} as const satisfies Record<keyof PlKioPublisherRecord, SourceFieldDisposition>;

/** Response payloads and bounded-read dispositions needed for replay. */
const RAW_PART = {
  LISTING: "listing",
  DETAIL: "detail",
  DOCUMENT: "document",
  DOCUMENT_REJECTION: "document-rejection",
} as const;

const listPlKioSourceFields = (parts: SourceRawParts): readonly string[] => {
  const detail = readPlKioDetail(parts[RAW_PART.DETAIL] ?? "");
  return detail === null
    ? []
    : [...detail.fields.keys(), ...detail.lists.keys()];
};

const SOURCE_SURFACES = [
  "listing",
  "detail",
  "document",
  "document-pdf",
  "detail-pdf",
  "results-pdf",
  "dictionaries",
] as const;

const PL_KIO_SOURCE_SURFACES = {
  surfaces: {
    listing: storedSourceSurface(RAW_PART.LISTING),
    detail: storedSourceSurface(RAW_PART.DETAIL),
    document: storedSourceSurface(RAW_PART.DOCUMENT),
    "document-pdf": excludedSourceSurface(
      "a print rendering of the same document the document part holds",
    ),
    "detail-pdf": excludedSourceSurface(
      "a print rendering of the record the detail part holds",
    ),
    "results-pdf": excludedSourceSurface(
      "a print rendering of a listing page, not a payload about one ruling",
    ),
    dictionaries: excludedSourceSurface(
      "corpus-wide completions for the search form, not about any one ruling",
    ),
  } as const satisfies Record<
    (typeof SOURCE_SURFACES)[number],
    SourceSurfaceDisposition
  >,
} as const satisfies SourceSurfaceCensus;

// ── Normalization ────────────────────────────────────────

const PL_KIO_DECISION_TYPES = [
  "wyrok",
  "postanowienie",
  "uchwała",
  "zarządzenie",
] as const;

/**
 * The decision type in the publisher's language. The record prints a longer
 * form for some rulings ("postanowienie w sprawie wniosku o uchylenie zakazu
 * zawarcia umowy"); the full form stays on the row as `decisionForm`.
 */
const plKioDecisionType = (form: string | undefined): string | undefined => {
  if (form === undefined) {
    return undefined;
  }
  const lowered = form.toLocaleLowerCase("pl-PL");
  const matched = PL_KIO_DECISION_TYPES.find(
    (type) => lowered === type || lowered.startsWith(`${type} `),
  );
  if (matched === undefined) {
    diagnostics.warn("case_law.ingestion.decision_type_unmapped", {
      adapterKey: ADAPTER_KEYS.PL_KIO,
      decisionForm: form,
    });
  }
  return matched;
};

const KIO_DOCKET = /^KIO(?:\/UZP)?\/?(?<ordinal>\d{1,5})\/+(?<year>\d{1,4})$/u;

/**
 * A signature in one spelling per appeal. The chamber has written the same
 * number as "KIO/UZP 1817//09", "KIO/UZP 192 / 08", "KIO/UZP/1/07" and, from
 * 2010, "KIO 1234/10"; the two sources do not agree on which, so a comparison
 * across them has to read all of them as one.
 */
export const normalizeProcurementDocket = (docket: string): string => {
  const compact = docket.toLocaleUpperCase("pl-PL").replace(/\s+/gu, "");
  const groups = KIO_DOCKET.exec(compact)?.groups;
  const ordinal = groups?.["ordinal"];
  const year = groups?.["year"];
  if (ordinal === undefined || year === undefined) {
    return collapse(docket).toLocaleUpperCase("pl-PL");
  }
  return `KIO ${Number(ordinal)}/${year.slice(-2).padStart(2, "0")}`;
};

/** What the ruling key is read from: stored columns only. */
type ProcurementRulingKeyInput = Pick<
  RawIngestionResult,
  "caseNumber" | "identifiers" | "court" | "decisionDate" | "decisionType"
>;

/**
 * The keys under which a stored ruling meets its copy in the other source:
 * issuing body, signature, issue date and decision type, one key per appeal
 * the ruling decided.
 *
 * Both this adapter and `pl-courts` store the same ruling under their own
 * publisher ids. Two rows sharing a key are one ruling; this database is the
 * official one and SAOS its mirror, so where both hold it the reader prefers
 * this row. Empty for a row missing the date or the type: a signature alone
 * does not name a ruling, since a judgment and a later order share it.
 */
export const plProcurementRulingKeys = ({
  caseNumber,
  court,
  decisionDate,
  decisionType,
  identifiers,
}: ProcurementRulingKeyInput): string[] => {
  if (decisionDate === undefined || decisionType === undefined) {
    return [];
  }
  const dockets = [
    caseNumber,
    // Absent identifiers mean the row states one docket, not a broken row.
    ...(identifiers === undefined
      ? []
      : identifiers
          .filter(({ type }) => type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER)
          .map(({ value }) => value)),
  ];
  const issuer = collapse(court).toLocaleLowerCase("pl-PL");
  return [
    ...new Set(
      dockets.map(
        (docket) =>
          `${issuer}|${normalizeProcurementDocket(docket)}|${decisionDate}|${decisionType.toLocaleLowerCase("pl-PL")}`,
      ),
    ),
  ];
};

const detailUrlOf = (id: string): string => `${ORIGIN}/Home/Details/${id}`;

/** The document address the record page itself loads, highlighting off. */
const documentPathOf = (id: string, kind: PlKioKind | undefined): string =>
  kind === undefined
    ? `/Home/ContentHtml/${id}`
    : `/Home/ContentHtml/${id}?Kind=${kind}&flection=0`;

const documentUrlOf = (id: string, kind: PlKioKind | undefined): string =>
  `${ORIGIN}${documentPathOf(id, kind)}`;

type PlKioBuildResult =
  | { type: "built"; decision: IngestionResult }
  /**
   * Kept listing-only and unpublished: the record page is gone although the
   * listing still names the id, the row names no id to ask for, or nothing
   * states the issuing body. Each is quarantined with its reason.
   */
  | { type: "detail-unavailable"; decision: IngestionResult };

type PlKioFetchResult =
  | PlKioBuildResult
  | {
      type: "document-unavailable";
      decision: IngestionResult;
      error: AdapterFetchError;
      unreadItem: UnreadListedItem;
    };

type LoadedPlKioHtml = ReturnType<typeof loadPlKioHtml>;

type PlKioDocumentHtml = {
  type: "read";
  html: string;
  loaded?: LoadedPlKioHtml;
};

type AssemblePlKioDecisionOptions = {
  item: PlKioListingItem;
  /** The record page verbatim, where one was served. */
  detailHtml: string | undefined;
  document:
    | PlKioDocumentHtml
    | { type: "unavailable" }
    | { type: typeof PL_KIO_DOCUMENT_REJECTION.OVERSIZED };
  /** A replay can retain its decoded envelope without serializing it again. */
  sourceRaw?: string;
};

type PlKioDocumentReadState = {
  html: string | undefined;
  rejection:
    | (typeof PL_KIO_DOCUMENT_REJECTION)[keyof typeof PL_KIO_DOCUMENT_REJECTION]
    | undefined;
  rawParts: SourceRawParts;
};

const plKioParseError = (error: unknown, state: PlKioDocumentReadState) => {
  if (error instanceof PlKioHtmlBudgetError) {
    state.rejection = error.reason;
  }
  return errorTag(error);
};

const loadPlKioHtmlForParser = (html: string, document?: LoadedPlKioHtml) => {
  const loaded =
    document ??
    loadPlKioHtml(html, { maxBytes: PL_KIO_RESPONSE_BYTE_CAP.document });
  if (Result.isError(loaded)) {
    // oxlint-disable-next-line result-boundary/no-throw-outside-boundary -- the shared parser's callback contract returns a CheerioAPI; the enclosing Result.try in assemblePlKioDecision records the rejection via plKioParseError
    throw loaded.error;
  }
  // The converter's print layout is read back before the parser walks the
  // document; see pl-kio-layout.ts.
  readPlKioLayout(loaded.value);
  return loaded.value;
};

/**
 * How the Polish parser reads this publisher's documents: bounded, through
 * the layout reader, with `<sup>` and the small-type indices it lifts kept
 * raised.
 */
const plKioParserOptions = (
  document: AssemblePlKioDecisionOptions["document"],
) =>
  ({
    htmlExpansionBudget: PL_KIO_HTML_BUDGET,
    superscripts: true,
    loadHtml: (html: string) =>
      loadPlKioHtmlForParser(
        html,
        document.type === "read" ? document.loaded : undefined,
      ),
  }) as const;

const plKioDocumentOf = (
  document: AssemblePlKioDecisionOptions["document"],
): PlKioDocumentReadState => {
  switch (document.type) {
    case "read":
      return {
        html: document.html,
        rejection:
          Buffer.byteLength(document.html, "utf-8") >
          PL_KIO_RESPONSE_BYTE_CAP.document
            ? PL_KIO_DOCUMENT_REJECTION.OVERSIZED
            : undefined,
        rawParts: { [RAW_PART.DOCUMENT]: document.html },
      };
    case "unavailable":
      return { html: undefined, rejection: undefined, rawParts: {} };
    case PL_KIO_DOCUMENT_REJECTION.OVERSIZED:
      return {
        html: undefined,
        rejection: document.type,
        rawParts: { [RAW_PART.DOCUMENT_REJECTION]: document.type },
      };
    default:
      document satisfies never;
      return panic(
        `Unhandled procurement document read: ${JSON.stringify(document)}`,
      );
  }
};

const fieldOf = (
  detail: PlKioDetail | null,
  label: PlKioSourceField,
): string | undefined => presentText(detail?.fields.get(label));

/** The items of a titled list; a list the page does not print has none. */
const itemsOf = (
  detail: PlKioDetail | null,
  label: PlKioSourceField,
): string[] => {
  const items = detail?.lists.get(label);
  if (items === undefined) {
    return [];
  }
  return items;
};

const listOf = (
  detail: PlKioDetail | null,
  label: PlKioSourceField,
): string[] | undefined => {
  const items = itemsOf(detail, label);
  return items.length === 0 ? undefined : items;
};

type PlKioCourtStorageOptions = {
  statedCourt: string | undefined;
  hasRecordId: boolean;
  caseNumber: string;
  decisionType: string | undefined;
  sourceDocumentId: string;
};

const plKioCourtStorage = ({
  statedCourt,
  hasRecordId,
  caseNumber,
  decisionType,
  sourceDocumentId,
}: PlKioCourtStorageOptions) => {
  if (statedCourt === undefined) {
    diagnostics.warn("case_law.ingestion.court_not_stated", {
      adapterKey: ADAPTER_KEYS.PL_KIO,
      sourceDocumentId,
    });
  }
  const candidate = {
    caseNumber: storedCaseNumberOf({
      caseNumber,
      country: ADAPTER_MANIFESTS[ADAPTER_KEYS.PL_KIO].country,
      sourceDocumentId,
    }),
    country: ADAPTER_MANIFESTS[ADAPTER_KEYS.PL_KIO].country,
    court: statedCourt ?? "",
    decisionType,
    ecli: undefined,
    sourceDocumentId,
  };
  const courtTooLong =
    statedCourt !== undefined && decisionCourtExceedsStorage(candidate);
  const court = courtTooLong ? "" : (statedCourt ?? "");
  const unavailableCourt = statedCourt === undefined || courtTooLong;
  let quarantineReason:
    "no-record-id" | "court-not-stated" | "court-too-long" | undefined;
  if (!hasRecordId) {
    quarantineReason = "no-record-id";
  } else if (statedCourt === undefined) {
    quarantineReason = "court-not-stated";
  } else if (courtTooLong) {
    quarantineReason = "court-too-long";
  }
  return { court, courtTooLong, quarantineReason, unavailableCourt };
};

type PlKioSourceRawOptions = Pick<
  AssemblePlKioDecisionOptions,
  "detailHtml" | "item"
> & {
  documentParts: SourceRawParts;
};

const plKioSourceRawOf = ({
  detailHtml,
  documentParts,
  item,
}: PlKioSourceRawOptions) =>
  encodeSourceRawEnvelope({
    [RAW_PART.LISTING]: JSON.stringify(item),
    ...(detailHtml === undefined ? {} : { [RAW_PART.DETAIL]: detailHtml }),
    ...documentParts,
  });

const plKioDecisionDate = (
  publishedDate: string | undefined,
  fulltext: string | undefined,
) => {
  if (publishedDate !== undefined) {
    return { decisionDate: publishedDate, decisionDateSource: "publisher" };
  }
  const headerDate =
    fulltext === undefined ? undefined : plKioHeaderDate(fulltext);
  return {
    decisionDate: headerDate,
    decisionDateSource: headerDate === undefined ? undefined : "document",
  };
};

const plKioIdentifiersOf = (dockets: readonly string[]) =>
  dockets.map((value) => ({
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value,
  }));

/**
 * Build one ruling from the responses in hand. No I/O: the crawl, the
 * reconciliation and a replay of the stored envelope all reach this with the
 * same three payloads.
 */
export const assemblePlKioDecision = ({
  detailHtml,
  document: documentRead,
  item,
  sourceRaw: replaySourceRaw,
}: AssemblePlKioDecisionOptions): PlKioBuildResult => {
  const id = publisherIdOf(item);
  const quarantineId = plKioQuarantineId(item);
  const sourceDocumentId = id ?? quarantineId;
  const detail =
    id === undefined || detailHtml === undefined
      ? null
      : readPlKioDetail(detailHtml);
  const dockets = [
    ...new Set(
      detail !== null && detail.cases.length > 0
        ? detail.cases.map(({ caseNumber }) => caseNumber)
        : (detail?.heading ?? item.signature ?? "")
            .split("|")
            .map((part) => presentText(part))
            .filter((part) => part !== undefined),
    ),
  ];
  const [statedCaseNumber, ...otherDockets] = dockets;
  // A row stating no signature is still a ruling the database counts; it is
  // kept under its identity as a placeholder docket rather than dropped.
  const caseNumber = statedCaseNumber ?? sourceDocumentId;

  const unmapped =
    detail === null
      ? {}
      : Object.fromEntries(
          [
            ...detail.fields,
            ...[...detail.lists].map(
              ([key, items]) => [key, items.join(" | ")] as const,
            ),
          ].filter(([label]) => !isSourceField(label)),
        );
  for (const label of Object.keys(unmapped)) {
    diagnostics.warn("case_law.ingestion.source_field_unmapped", {
      adapterKey: ADAPTER_KEYS.PL_KIO,
      field: label,
    });
  }

  // The database serves four kinds of issuing body, so a ruling that names
  // none is filed under none of them: it is kept unpublished with the reason,
  // and a later observation that states the body replaces it.
  const statedCourt =
    fieldOf(detail, "Organ wydający") ?? presentText(item.court);
  const decisionForm =
    fieldOf(detail, "Rodzaj dokumentu") ?? presentText(item.documentType);
  const decisionType = plKioDecisionType(decisionForm);
  const { court, courtTooLong, quarantineReason, unavailableCourt } =
    plKioCourtStorage({
      statedCourt,
      hasRecordId: id !== undefined,
      caseNumber,
      decisionType,
      sourceDocumentId,
    });
  const listingOnly = detail === null || unavailableCourt;
  const publishedDate =
    plKioIsoDate(fieldOf(detail, "Data wydania rozstrzygnięcia")) ??
    plKioIsoDate(item.issueDate);
  const legalBases = listOf(detail, "Kluczowe przepisy ustawy Pzp");
  const keywords = listOf(
    detail,
    "Zagadnienia merytoryczne w odwołaniu z Indeksu tematycznego",
  );

  const kind = detail?.kind;
  const documentReadState = plKioDocumentOf(documentRead);
  const content =
    documentReadState.rejection !== undefined ||
    documentReadState.html === undefined ||
    documentReadState.html.trim().length === 0
      ? undefined
      : documentReadState.html;
  const parsed =
    content === undefined
      ? null
      : Result.try({
          try: () =>
            parsePlDecisionContent({
              caseNumber,
              ecli: undefined,
              court,
              decisionDate: publishedDate,
              decisionType,
              sourceUrl: id === undefined ? undefined : detailUrlOf(id),
              documentUrl:
                id === undefined ? undefined : documentUrlOf(id, kind),
              content,
              ...plKioParserOptions(documentRead),
              keywords: itemsOf(
                detail,
                "Zagadnienia merytoryczne w odwołaniu z Indeksu tematycznego",
              ),
              statutes: itemsOf(detail, "Kluczowe przepisy ustawy Pzp"),
              documentId: sourceDocumentId,
              sourceSystem: PL_KIO_SOURCE_SYSTEM,
            }),
          catch: (error) => plKioParseError(error, documentReadState),
        });
  if (parsed !== null && Result.isError(parsed)) {
    logDocumentParseFailure({
      adapterKey: ADAPTER_KEYS.PL_KIO,
      caseNumber,
      error: parsed.error,
    });
  }
  const document = parsed !== null && Result.isOk(parsed) ? parsed.value : null;
  const documentAst: DocumentAst | EmptyAst =
    document?.documentAst ?? EMPTY_AST;
  const fulltext = document?.fulltext;

  // The database lists some rulings with no issue date; their own header
  // states one, and the row says which of the two it carries.
  const { decisionDate, decisionDateSource } = plKioDecisionDate(
    publishedDate,
    fulltext,
  );

  const presiding = fieldOf(detail, "Przewodniczący");
  const judges: DecisionJudgeInput[] | undefined =
    presiding === undefined
      ? undefined
      : [{ role: "presiding", nameAsPrinted: presiding }];

  const identifiers: DecisionIdentifier[] = plKioIdentifiersOf(otherDockets);
  const [firstIdentifier, ...restIdentifiers] = identifiers;

  const sourceRaw =
    replaySourceRaw ??
    plKioSourceRawOf({
      detailHtml,
      documentParts: documentReadState.rawParts,
      item,
    });

  const keyed: ProcurementRulingKeyInput = {
    caseNumber,
    identifiers:
      firstIdentifier === undefined
        ? undefined
        : [firstIdentifier, ...restIdentifiers],
    court,
    decisionDate,
    decisionType,
  };

  const decision: IngestionResult = plainTextIngestionResult({
    ...keyed,
    ...(statedCaseNumber === undefined
      ? { caseNumberIsPlaceholder: true }
      : {}),
    sourceDocumentId,
    // A row that recovers its id keeps meeting the row stored while it was
    // quarantined, so the repair enriches that row.
    ...(id === undefined
      ? {}
      : { sourceDocumentIdRepairAliases: plKioQuarantineRepairIds(item) }),
    country: ADAPTER_MANIFESTS[ADAPTER_KEYS.PL_KIO].country,
    language: PL_KIO_LANGUAGE,
    fulltext,
    ...(listingOnly ? { isListingOnly: true } : {}),
    ...(judges === undefined ? {} : { judges }),
    ...(id === undefined
      ? {}
      : { sourceUrl: detailUrlOf(id), documentUrl: documentUrlOf(id, kind) }),
    // The database publishes no thesis or abstract beside the ruling; its
    // subject index is stored as keywords.
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    metadata: checkedDecisionMetadata({
      caseNumber,
      court,
      decisionDate,
      decisionType,
      decisionForm,
      documentStatus: documentReadState.rejection,
      documentId: id,
      quarantineReason,
      ...(courtTooLong ? { courtAsStated: statedCourt } : {}),
      kind,
      decisionDateSource,
      presiding,
      cases: detail?.cases.length === 0 ? undefined : detail?.cases,
      contractingAuthority: fieldOf(detail, "Zamawiający"),
      contractingAuthorityCity: fieldOf(detail, "Miejscowość"),
      procedure: fieldOf(detail, "Tryb postępowania"),
      contractType: fieldOf(detail, "Rodzaj zamówienia"),
      chamber: fieldOf(detail, "Izba"),
      challengedAuthority: fieldOf(detail, "Skarżony organ"),
      outcome: fieldOf(detail, "Wynik postępowania"),
      legalBases,
      keywords,
      rulingKeys: plProcurementRulingKeys(keyed),
      ...(Object.keys(unmapped).length === 0
        ? {}
        : { unmappedFields: unmapped }),
    }),
    rawHash: hashContent(sourceRaw),
    parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.PL_KIO],
    documentAst,
    sourceRaw,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  });

  return listingOnly
    ? { type: "detail-unavailable", decision }
    : { type: "built", decision };
};

// ── Requests ─────────────────────────────────────────────

type RequestOptions = {
  fetchStage: DocumentFetchStage;
  cursor: string;
  form?: URLSearchParams | undefined;
  path: string;
  responseKind: PlKioResponseKind;
  signal?: AbortSignal | undefined;
  timeoutMs: number;
};

/** A response read up to the cap, typed by what the publisher established. */
type Received = {
  outcome: ReadOutcome<{
    bytes: Uint8Array;
    headers: Headers;
    httpStatus: number;
  }>;
  url: string;
};

const receive = async ({
  cursor,
  fetchStage,
  form,
  path,
  responseKind,
  signal,
  timeoutMs,
}: RequestOptions): Promise<Received> => {
  const target = restrictOutboundUrl({
    hostPolicy: PL_KIO_HOST_POLICY,
    rawUrl: `${ORIGIN}${path}`,
  });
  if (target === null) {
    return panic(`uzp request escaped the publisher origin: ${cursor}`);
  }
  const url = target.toString();
  const requested = await Result.tryPromise({
    try: async () =>
      await readPublisher(url, {
        method: form === undefined ? "GET" : "POST",
        ...(form === undefined ? {} : { body: form.toString() }),
        headers:
          form === undefined
            ? {}
            : {
                "Content-Type":
                  "application/x-www-form-urlencoded; charset=UTF-8",
              },
        redirect: "error",
        fetchStage,
        refusalScope: fetchStage === "listing" ? "source" : "document",
        adapterKey: ADAPTER_KEYS.PL_KIO,
        retryPolicy: "publisher-backoff",
        signal,
        timeoutMs,
      }),
    catch: (error) => error,
  });
  if (requested.isErr()) {
    rethrowCycleStop(requested.error, signal);
    const cause =
      fetchStage === "document"
        ? unavailablePublisherStatus(requested.error)
        : undefined;
    return {
      outcome: readUnavailable(
        cause ?? { kind: "thrown", error: requested.error },
      ),
      url,
    };
  }
  const outcome = requested.value;
  const exhausted =
    fetchStage === "document" &&
    outcome.type === "unavailable" &&
    outcome.cause.kind === "thrown"
      ? unavailablePublisherStatus(outcome.cause.error)
      : undefined;
  const responseOutcome =
    exhausted === undefined ? outcome : readUnavailable<Response>(exhausted);
  if (responseOutcome.type !== "present") {
    return { outcome: responseOutcome, url };
  }
  const { body, headers, status } = responseOutcome.value;
  if (body === null) {
    return {
      outcome: readPresent({
        bytes: new Uint8Array(),
        headers,
        httpStatus: status,
      }),
      url,
    };
  }
  const cap = PL_KIO_RESPONSE_BYTE_CAP[responseKind];
  const read = await Result.tryPromise({
    try: async () => await readCappedBytes(body, cap),
    catch: (error: unknown) => error,
  });
  if (Result.isError(read)) {
    rethrowCycleStop(read.error, signal);
    if (BodyByteLimitError.is(read.error)) {
      return {
        outcome: readUnavailable({
          kind: "too-large",
          maxBytes: read.error.limit,
        }),
        url,
      };
    }
    return {
      outcome: readUnavailable({ kind: "thrown", error: read.error }),
      url,
    };
  }
  if (read.value === null) {
    return {
      outcome: readUnavailable({ kind: "too-large", maxBytes: cap }),
      url,
    };
  }
  return {
    outcome: readPresent({ bytes: read.value, headers, httpStatus: status }),
    url,
  };
};

const request = async (
  options: RequestOptions,
): Promise<{
  outcome: ReadOutcome<{ body: string; headers: Headers; httpStatus: number }>;
  url: string;
}> => {
  const { outcome, url } = await receive(options);
  return outcome.type === "present"
    ? {
        outcome: readPresent({
          body: new TextDecoder().decode(outcome.value.bytes),
          headers: outcome.value.headers,
          httpStatus: outcome.value.httpStatus,
        }),
        url,
      }
    : { outcome, url };
};

type ListOptions = {
  cursor: string;
  /** Inclusive ISO bounds; both absent lists the whole corpus. */
  range?: { from: string; to: string } | undefined;
  sort: (typeof SORT)[keyof typeof SORT];
  /** 1-based, as the listing numbers its pages. */
  page: number;
  signal?: AbortSignal | undefined;
};

type Listed = PlKioListingPage & {
  /** The count every page of this window is measured against. */
  total: number;
  url: string;
  form: string;
};

/**
 * How many rows a page must hold under a count: ten, the remainder on the
 * last page, and the last page again for a page past it, which is what the
 * listing serves there.
 */
const expectedRows = (total: number, page: number): number => {
  if (total === 0) {
    return 0;
  }
  const lastPage = Math.ceil(total / PL_KIO_PAGE_SIZE);
  const served = Math.min(page, lastPage);
  return Math.min(PL_KIO_PAGE_SIZE, total - (served - 1) * PL_KIO_PAGE_SIZE);
};

const listPage = async ({
  cursor,
  page,
  range,
  signal,
  sort,
}: ListOptions): Promise<Result<Listed, AdapterFetchError>> => {
  const form = new URLSearchParams({
    ...(range === undefined
      ? {}
      : { Dt: `${dmyOf(range.from)} - ${dmyOf(range.to)}` }),
    CountStats: "True",
    Srt: sort,
    Pg: String(page),
  });
  const requested = await request({
    cursor,
    fetchStage: "listing",
    form,
    path: LISTING_PATH,
    responseKind: "listing",
    signal,
    timeoutMs: ADAPTER_TIMEOUT.LIST,
  });
  if (requested.outcome.type !== "present") {
    return Result.err(
      unreadPublisherError({
        outcome: requested.outcome,
        message: "orzeczenia.uzp.gov.pl: listing failed",
        adapterKey: ADAPTER_KEYS.PL_KIO,
        cursor,
      }),
    );
  }
  return readPublisherTextPage({
    ...requested.outcome.value,
    adapterKey: ADAPTER_KEYS.PL_KIO,
    cursor,
    inspect: (body) => {
      const read = inspectPlKioListing(body);
      if (read.isErr()) {
        return Result.err({
          type: read.error,
          message:
            "orzeczenia.uzp.gov.pl: listing answered a page without a usable result count",
        });
      }
      const listing = read.value;
      const total = listing.counts[RESULT_COUNT_INDEX.ALL];
      const expected = expectedRows(total, page);
      if (listing.rows.length !== expected) {
        // A short answer cannot checkpoint past the rows its count promises.
        return Result.err({
          type: "expected-content-invalid",
          message: `orzeczenia.uzp.gov.pl: listing page ${page} held ${listing.rows.length} rows where its count of ${total} promises ${expected}`,
        });
      }
      return Result.ok({
        ...listing,
        total,
        url: requested.url,
        form: form.toString(),
      });
    },
    isEmpty: (listing) => listing.total === 0,
  });
};

/**
 * The rows a listed page holds for offsets `offset` onwards, or none where the
 * offset is at or past the count: the listing answers such a page with the
 * last one again, and those rows were read already.
 */
const rowsFrom = (listed: Listed, offset: number): PlKioListingItem[] =>
  offset >= listed.total ? [] : listed.rows.slice(offset % PL_KIO_PAGE_SIZE);

const pageOf = (offset: number): number =>
  Math.floor(offset / PL_KIO_PAGE_SIZE) + 1;

type FetchRulingOptions = {
  cursor: string;
  item: PlKioListingItem;
  signal?: AbortSignal | undefined;
};

const DOCUMENT_WIDTH = /(?:^|;)\s*max-width\s*:\s*21cm\s*(?:;|$)/iu;

const inspectPlKioDocument = (
  html: string,
): Result<Required<PlKioDocumentHtml>, PublisherPageEvidence> => {
  const loaded = loadPlKioHtml(html, {
    maxBytes: PL_KIO_RESPONSE_BYTE_CAP.document,
  });
  // The publisher's converter sets this page width on the body across its
  // historical layouts. A ruling can be short and need not start with a docket.
  if (
    loaded.isOk() &&
    !DOCUMENT_WIDTH.test(loaded.value("body").attr("style") ?? "")
  ) {
    return Result.err({ type: "expected-content-missing" });
  }
  // Keep the existing raw document rejection for bounded parser failures.
  return Result.ok({ type: "read", html, loaded });
};

const checkedKioDocumentFailure = async (
  error: PublisherPageError,
  item: PlKioListingItem,
  detailHtml: string | undefined,
  signal?: AbortSignal,
): Promise<Result<PlKioFetchResult, AdapterFetchError>> => {
  if (error.classification === "refusal") {
    return Result.err(
      await parkPublisherReadRefusal(
        "uzp-pl",
        error,
        { adapterKey: ADAPTER_KEYS.PL_KIO, cursor: error.cursor },
        signal,
      ),
    );
  }
  const cause = unavailablePublisherPageCause(error);
  if (cause === undefined) {
    return Result.err(error);
  }
  return unreadKioDocument(error, cause, item, detailHtml);
};

const unreadKioDocument = (
  error: AdapterFetchError,
  cause: ReadUnavailableCause | UnavailablePublisherPageCause,
  item: PlKioListingItem,
  detailHtml: string | undefined,
): Result<PlKioFetchResult, AdapterFetchError> => {
  const { decision } = assemblePlKioDecision({
    item,
    detailHtml,
    document: { type: "unavailable" },
  });
  const { sourceDocumentId } = decision;
  if (sourceDocumentId === undefined) {
    return Result.err(error);
  }
  return Result.ok({
    type: "document-unavailable",
    decision,
    error,
    unreadItem: {
      listing: { ...decision, sourceDocumentId, isListingOnly: true },
      outcome: { type: "unavailable", cause },
    },
  });
};

/**
 * Fetch the record and the document of a listed ruling, then assemble it. A
 * refused request is the item's failure, never its absence; only the
 * database's own "no such page" is read as a record that is gone.
 */
export const fetchPlKioDecision = async ({
  cursor,
  item,
  signal,
}: FetchRulingOptions): Promise<
  Result<PlKioFetchResult, AdapterFetchError>
> => {
  const id = publisherIdOf(item);
  if (id === undefined) {
    // Nothing to ask the database for: the row itself is what is kept.
    return Result.ok(
      assemblePlKioDecision({
        item,
        detailHtml: undefined,
        document: { type: "unavailable" },
      }),
    );
  }
  const detailRequested = await request({
    cursor,
    fetchStage: "document",
    path: `/Home/Details/${id}`,
    responseKind: "detail",
    signal,
    timeoutMs: ADAPTER_TIMEOUT.REQUEST,
  });
  if (detailRequested.outcome.type === "absent") {
    return Result.ok(
      assemblePlKioDecision({
        item,
        detailHtml: undefined,
        document: { type: "unavailable" },
      }),
    );
  }
  if (detailRequested.outcome.type === "refused") {
    return Result.err(
      await parkPublisherReadRefusal(
        "uzp-pl",
        detailRequested.outcome,
        { adapterKey: ADAPTER_KEYS.PL_KIO, cursor },
        signal,
      ),
    );
  }
  if (detailRequested.outcome.type !== "present") {
    const error = unreadPublisherError({
      outcome: detailRequested.outcome,
      message: `orzeczenia.uzp.gov.pl: record ${id} failed`,
      adapterKey: ADAPTER_KEYS.PL_KIO,
      cursor,
    });
    return detailRequested.outcome.cause.kind === "status" &&
      error.stopKind === INGESTION_STOP_KIND.SOURCE_UNREACHABLE
      ? unreadKioDocument(error, detailRequested.outcome.cause, item, undefined)
      : Result.err(error);
  }
  const detail = readPublisherTextPage({
    ...detailRequested.outcome.value,
    adapterKey: ADAPTER_KEYS.PL_KIO,
    cursor,
    refusalScope: "document",
    isEmpty: () => false,
    inspect: (body) => {
      const read = inspectPlKioDetail(body);
      return read.isErr()
        ? Result.err({
            type: read.error,
            message: `orzeczenia.uzp.gov.pl: record ${id} answered unreadable detail`,
          })
        : Result.ok({ record: read.value, body });
    },
  });
  if (detail.isErr()) {
    return await checkedKioDocumentFailure(
      detail.error,
      item,
      undefined,
      signal,
    );
  }
  const { record, body: detailBody } = detail.value;
  const content = await receive({
    cursor,
    fetchStage: "document",
    path: documentPathOf(id, record.kind),
    responseKind: "document",
    signal,
    timeoutMs: ADAPTER_TIMEOUT.PAGE,
  });
  if (content.outcome.type === "absent") {
    return Result.ok(
      assemblePlKioDecision({
        item,
        detailHtml: detailBody,
        document: { type: "unavailable" },
      }),
    );
  }
  if (
    content.outcome.type === "unavailable" &&
    content.outcome.cause.kind === "too-large"
  ) {
    // A response beyond the parser's resource budget is retained with an
    // explicit exclusion for reconciliation.
    return Result.ok(
      assemblePlKioDecision({
        item,
        detailHtml: detailBody,
        document: { type: PL_KIO_DOCUMENT_REJECTION.OVERSIZED },
      }),
    );
  }
  if (content.outcome.type === "refused") {
    return Result.err(
      await parkPublisherReadRefusal(
        "uzp-pl",
        content.outcome,
        { adapterKey: ADAPTER_KEYS.PL_KIO, cursor },
        signal,
      ),
    );
  }
  if (content.outcome.type !== "present") {
    const error = unreadPublisherError({
      outcome: content.outcome,
      message: `orzeczenia.uzp.gov.pl: document ${id} failed`,
      adapterKey: ADAPTER_KEYS.PL_KIO,
      cursor,
    });
    return content.outcome.cause.kind === "thrown" ||
      (content.outcome.cause.kind === "status" &&
        error.stopKind === INGESTION_STOP_KIND.SOURCE_UNREACHABLE)
      ? unreadKioDocument(error, content.outcome.cause, item, detailBody)
      : Result.err(error);
  }
  const { bytes, headers, httpStatus } = content.outcome.value;
  const document = readPublisherTextPage<Required<PlKioDocumentHtml>>({
    body: new TextDecoder().decode(bytes),
    headers,
    httpStatus,
    adapterKey: ADAPTER_KEYS.PL_KIO,
    cursor,
    refusalScope: "document",
    isEmpty: (page) => page.loaded.isErr(),
    inspect: inspectPlKioDocument,
  });
  if (document.isErr()) {
    return await checkedKioDocumentFailure(
      document.error,
      item,
      detailBody,
      signal,
    );
  }
  return Result.ok(
    assemblePlKioDecision({
      item,
      detailHtml: detailBody,
      document: document.value,
    }),
  );
};

// ── Replay ───────────────────────────────────────────────

const reparsePlKioStoredRaw = (
  stored: StoredRawReparseInput,
): StoredRawReparseOutcome => {
  const read = readStoredRawListing({
    stored,
    part: RAW_PART.LISTING,
    identityOf: (listing) =>
      sourceDocumentIdOf(normalizePlKioListingItem(listing)),
  });
  if (read.type === "rejected") {
    return read;
  }
  const storedDocument = read.parts[RAW_PART.DOCUMENT];
  let document: AssemblePlKioDecisionOptions["document"];
  if (storedDocument !== undefined) {
    document = { type: "read", html: storedDocument };
  } else if (
    read.parts[RAW_PART.DOCUMENT_REJECTION] ===
    PL_KIO_DOCUMENT_REJECTION.OVERSIZED
  ) {
    document = { type: PL_KIO_DOCUMENT_REJECTION.OVERSIZED };
  } else {
    document = { type: "unavailable" };
  }
  const built = assemblePlKioDecision({
    item: normalizePlKioListingItem(read.listing),
    detailHtml: read.parts[RAW_PART.DETAIL],
    document,
    sourceRaw: read.sourceRaw,
  });
  return {
    type: "parsed",
    result: replayUnavailableListing(built.decision, stored, {
      hasDocument: storedDocument !== undefined,
    }),
  };
};

// ── Crawl cursor ─────────────────────────────────────────

const CURSOR_PATTERN =
  /^(?<month>\d{4}-(?:0[1-9]|1[0-2])):(?<offset>\d+)\+(?<tail>\d+)$/u;

type PlKioCursor = { month: string; offset: number; tail: number };

export const parsePlKioCursor = (cursor: string | null): PlKioCursor => {
  const groups =
    cursor === null ? undefined : CURSOR_PATTERN.exec(cursor)?.groups;
  const month = groups?.["month"];
  const offset = Number(groups?.["offset"]);
  const tail = Number(groups?.["tail"]);
  if (
    month === undefined ||
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(tail)
  ) {
    return { month: PL_KIO_FIRST_MONTH, offset: 0, tail: 0 };
  }
  return { month, offset, tail };
};

export const encodePlKioCursor = ({
  month,
  offset,
  tail,
}: PlKioCursor): string => `${month}:${offset}+${tail}`;

const currentMonth = (): string =>
  Temporal.Now.plainDateISO("UTC").toPlainYearMonth().toString();

const monthAfter = (month: string): string | null => {
  const next = Temporal.PlainYearMonth.from(month)
    .add({ months: 1 })
    .toString();
  return next > currentMonth() ? null : next;
};

const monthRange = (month: string): { from: string; to: string } => {
  const yearMonth = Temporal.PlainYearMonth.from(month);
  return {
    from: `${month}-01`,
    to: `${month}-${String(yearMonth.daysInMonth).padStart(2, "0")}`,
  };
};

/**
 * The earliest date the tail count starts from. Nothing the database dates
 * is older; the manifest's first slice is what the search answers with.
 */
const DATED_FLOOR = "1900-01-01";

// ── Crawl ────────────────────────────────────────────────

type Window = {
  cursor: PlKioCursor;
  listed: Listed;
  rows: PlKioListingItem[];
  /** The present month, read to its count. */
  atTip: boolean;
};

/** The next month holding rows at or after the cursor, with its page. */
const advanceToPopulatedMonth = async (
  start: PlKioCursor,
  signal?: AbortSignal,
): Promise<Result<Window, AdapterFetchError>> => {
  let { month, offset } = start;
  let last: Window | undefined;
  for (let step = 0; step <= MAX_EMPTY_MONTH_SKIPS; step += 1) {
    const cursor = { month, offset, tail: start.tail };
    const listed = await listPage({
      cursor: encodePlKioCursor(cursor),
      range: monthRange(month),
      sort: SORT.DATE_ASC,
      page: pageOf(offset),
      signal,
    });
    if (Result.isError(listed)) {
      return listed;
    }
    const rows = rowsFrom(listed.value, offset);
    last = { cursor, listed: listed.value, rows, atTip: false };
    if (rows.length > 0) {
      return Result.ok(last);
    }
    const next = monthAfter(month);
    if (next === null) {
      return Result.ok({
        ...last,
        cursor: { ...cursor, offset: Math.max(offset, listed.value.total) },
        atTip: true,
      });
    }
    month = next;
    offset = 0;
  }
  return last === undefined
    ? panic("the month walk made no request")
    : Result.ok(last);
};

type KioDocumentWalk = {
  decisions: IngestionResult[];
  itemBuildFailures: number;
  aborted: boolean;
  hold?: OrderedDocumentHold;
  heldIndex?: number;
  probeCursor?: string | undefined;
};

const readKioRuling = async (
  item: PlKioListingItem,
  cursor: string,
  signal?: AbortSignal,
) =>
  await buildPlainTextItem({
    adapterKey: ADAPTER_KEYS.PL_KIO,
    rawListing: JSON.stringify(item),
    decisionOf: (result) => (result.isOk() ? result.value.decision : undefined),
    build: async () =>
      Result.flatten(
        await Result.tryPromise({
          try: async () => await fetchPlKioDecision({ cursor, item, signal }),
          catch: adapterCatch(ADAPTER_KEYS.PL_KIO, cursor),
        }),
      ),
  });

const kioListing = (item: PlKioListingItem): IngestionResult =>
  assemblePlKioDecision({
    item,
    detailHtml: undefined,
    document: { type: "unavailable" },
  }).decision;

type KioSuccessor = Result<
  DocumentSuccessor<PlKioListingItem> | undefined,
  AdapterFetchError
>;
type WalkKioRowsOptions = {
  rows: readonly PlKioListingItem[];
  cursor: string;
  prior: OrderedDocumentHoldState | undefined;
  locateAfter: (index: number) => Promise<KioSuccessor>;
  signal?: AbortSignal | undefined;
};

const probeKioSuccessor = async (
  hold: OrderedDocumentHold,
  locate: () => Promise<KioSuccessor>,
  cursor: string,
  signal?: AbortSignal,
) =>
  await probeOrderedDocument({
    hold,
    locate,
    read: async (item) => {
      const captured = await readKioRuling(item, cursor, signal);
      if (captured.type === "item_build_failed") {
        return Result.ok(undefined);
      }
      return captured.value.andThen((built) => {
        if (built.type === "document-unavailable") {
          return Result.err(built.error);
        }
        return Result.ok(built.type === "built" ? built.decision : undefined);
      });
    },
  });

const buildRows = async ({
  rows,
  cursor,
  prior,
  locateAfter,
  signal,
}: WalkKioRowsOptions): Promise<Result<KioDocumentWalk, AdapterFetchError>> => {
  const out: KioDocumentWalk = {
    decisions: [],
    itemBuildFailures: 0,
    aborted: false,
  };
  for (const [index, item] of rows.entries()) {
    if (signal?.aborted) {
      return Result.ok({ ...out, aborted: true });
    }
    const listing = kioListing(item);
    if (
      mayProbeAfterDocumentRefusal(
        prior,
        listing,
        Temporal.Now.instant().epochMilliseconds,
      )
    ) {
      const probe = await probeKioSuccessor(
        { listing, state: prior },
        async () => await locateAfter(index),
        cursor,
        signal,
      );
      return Result.ok({
        ...out,
        hold: probe.hold,
        heldIndex: index,
        probeCursor: probe.nextCursor,
      });
    }
    const captured = await readKioRuling(item, cursor, signal);
    if (captured.type === "item_build_failed") {
      out.itemBuildFailures += 1;
      out.decisions.push(captured.decision);
      continue;
    }
    const attempted = captured.value;
    const outcome = attempted.isErr()
      ? { type: "failed" as const, error: attempted.error }
      : attempted.value;
    if (outcome.type === "built" || outcome.type === "detail-unavailable") {
      out.decisions.push(outcome.decision);
      continue;
    }
    const { error } = outcome;
    const hold = orderedDocumentFailure({
      prior,
      listing:
        outcome.type === "document-unavailable"
          ? outcome.unreadItem.listing
          : listing,
      error,
    });
    if (hold === undefined) {
      return Result.err(error);
    }
    if (!mayProbeAfterDocumentFailure(hold)) {
      return Result.ok({ ...out, hold, heldIndex: index });
    }
    const probe = await probeKioSuccessor(
      hold,
      async () => await locateAfter(index),
      cursor,
      signal,
    );
    return Result.ok({
      ...out,
      hold: probe.hold,
      heldIndex: index,
      probeCursor: probe.nextCursor,
    });
  }
  return Result.ok(out);
};

const kioPageRows = ({
  decisions,
  itemBuildFailures,
  hold,
}: KioDocumentWalk): Pick<
  SyncPage,
  "decisions" | "itemBuildFailures" | "orderedDocumentHold"
> => ({
  decisions,
  ...(itemBuildFailures === 0
    ? {}
    : {
        itemBuildFailures: {
          type: "item_build_failed",
          count: itemBuildFailures,
        },
      }),
  ...(hold === undefined ? {} : { orderedDocumentHold: hold }),
});

const nextKioListedRow = async ({
  cursor,
  offset,
  month,
  signal,
}: {
  cursor: string;
  offset: number;
  month?: string | undefined;
  signal?: AbortSignal | undefined;
}): Promise<Result<PlKioListingItem | undefined, AdapterFetchError>> =>
  (
    await listPage({
      cursor,
      ...(month === undefined ? {} : { range: monthRange(month) }),
      sort: SORT.DATE_ASC,
      page: pageOf(offset),
      signal,
    })
  ).map((listed) => rowsFrom(listed, offset)[0]);

/** One page of the ascending listing after the last dated ruling. */
const fetchTailPage = async (
  parked: PlKioCursor,
  prior: OrderedDocumentHoldState | undefined,
  signal?: AbortSignal,
): Promise<Result<SyncPage, AdapterFetchError>> => {
  const cursor = encodePlKioCursor(parked);
  const dated = await listPage({
    cursor,
    range: { from: DATED_FLOOR, to: monthRange(currentMonth()).to },
    sort: SORT.DATE_ASC,
    page: 1,
    signal,
  });
  if (dated.isErr()) {
    return dated;
  }
  const start = dated.value.total + parked.tail;
  const listed = await listPage({
    cursor,
    sort: SORT.DATE_ASC,
    page: pageOf(start),
    signal,
  });
  if (listed.isErr()) {
    return listed;
  }
  const rows = rowsFrom(listed.value, start);
  const position = (index: number) =>
    encodePlKioCursor({ ...parked, tail: parked.tail + index });
  const locateAfter = async (index: number): Promise<KioSuccessor> => {
    const offset = start + index + 1;
    if (offset >= listed.value.total) {
      return Result.ok(undefined);
    }
    const onPage = rows.at(index + 1);
    const row =
      onPage === undefined
        ? await nextKioListedRow({ cursor, offset, signal })
        : Result.ok(onPage);
    return row.map((item) =>
      item === undefined
        ? undefined
        : { row: item, nextCursor: position(index + 2) },
    );
  };
  const built = await buildRows({ rows, cursor, prior, locateAfter, signal });
  return built.map((walk) => ({
    ...kioPageRows(walk),
    sourceUrl: listed.value.url,
    ...(walk.heldIndex === undefined
      ? {}
      : { unreadItemsHoldCursor: position(walk.heldIndex) }),
    publisherRequest: PUBLISHER_REQUEST.ANSWERED,
    nextCursor: walk.aborted
      ? cursor
      : (walk.probeCursor ?? position(walk.heldIndex ?? rows.length)),
  }));
};

const plKioFetchPage = async (
  rawCursor: string | null,
  config: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Result<SyncPage, AdapterFetchError>> => {
  const prior = orderedDocumentHoldState(config);
  const held = await readPublisherHold("uzp-pl", {
    adapterKey: ADAPTER_KEYS.PL_KIO,
    cursor: rawCursor,
  });
  if (held.isErr()) {
    return held;
  }
  if (held.value !== null) {
    return Result.err(relayHeldDocument(held.value, prior));
  }
  const advanced = await advanceToPopulatedMonth(
    parsePlKioCursor(rawCursor),
    signal,
  );
  if (advanced.isErr()) {
    return advanced;
  }
  const { atTip, cursor, listed, rows } = advanced.value;
  if (atTip) {
    return await fetchTailPage(cursor, prior, signal);
  }
  const label = encodePlKioCursor(cursor);
  const position = (offset: number) => encodePlKioCursor({ ...cursor, offset });
  const locateAfter = async (index: number): Promise<KioSuccessor> => {
    const offset = cursor.offset + index + 1;
    const onPage = rows.at(index + 1);
    if (onPage !== undefined) {
      return Result.ok({ row: onPage, nextCursor: position(offset + 1) });
    }
    const month =
      offset < listed.total ? cursor.month : monthAfter(cursor.month);
    if (month === null) {
      return Result.ok(undefined);
    }
    const successorOffset = month === cursor.month ? offset : 0;
    const next = await nextKioListedRow({
      cursor: label,
      offset: successorOffset,
      month,
      signal,
    });
    return next.map((row) =>
      row === undefined
        ? undefined
        : {
            row,
            nextCursor: encodePlKioCursor({
              ...cursor,
              month,
              offset: successorOffset + 1,
            }),
          },
    );
  };
  const built = await buildRows({
    rows,
    cursor: label,
    prior,
    locateAfter,
    signal,
  });
  if (built.isErr()) {
    return built;
  }
  const walk = built.value;
  const reached = cursor.offset + rows.length;
  const next = reached < listed.total ? null : monthAfter(cursor.month);
  const ordinaryNext =
    next === null
      ? position(reached)
      : encodePlKioCursor({ ...cursor, month: next, offset: 0 });
  const holdCursor =
    walk.heldIndex === undefined
      ? undefined
      : position(cursor.offset + walk.heldIndex);
  return Result.ok({
    ...kioPageRows(walk),
    sourceUrl: listed.url,
    ...(holdCursor === undefined ? {} : { unreadItemsHoldCursor: holdCursor }),
    publisherRequest: PUBLISHER_REQUEST.ANSWERED,
    nextCursor: walk.aborted
      ? label
      : (walk.probeCursor ?? holdCursor ?? ordinaryNext),
  });
};

// ── Reconciliation ───────────────────────────────────────

const plKioDaySlices = createCalendarDaySliceWalk({
  firstSlice: PL_KIO_FIRST_SLICE,
  source: ADAPTER_KEYS.PL_KIO,
});

/**
 * One page of the listing for an issue date. The page count comes from the
 * listing's own count, so a slice ends where the publisher says it does.
 */
const listPlKioSlicePage = async ({
  page,
  signal,
  slice,
}: ReconciliationSlicePageOptions): Promise<ReconciliationSlicePage> => {
  const listed = await listPage({
    cursor: slice,
    range: { from: slice, to: slice },
    sort: SORT.DATE_ASC,
    page: page + 1,
    signal,
  });
  if (Result.isError(listed)) {
    return await Promise.reject(listed.error);
  }
  const totalPages = Math.ceil(listed.value.total / PL_KIO_PAGE_SIZE);
  const rows = rowsFrom(listed.value, page * PL_KIO_PAGE_SIZE);
  return {
    items: rows.map((row) => ({
      identity: plKioListingIdentity(row),
      payload: row,
    })),
    totalPages,
    publisherCount: listed.value.total,
  };
};

const buildPlKioFromPayload = async (
  payload: unknown,
  signal?: AbortSignal,
): Promise<ReconciliationBuildOutcome> => {
  if (!isRecord(payload)) {
    return { type: "unkeyable" };
  }
  const item = normalizePlKioListingItem(payload);
  const attempted = await fetchPlKioDecision({
    cursor: item.issueDate ?? sourceDocumentIdOf(item),
    item,
    signal,
  });
  if (Result.isError(attempted)) {
    return await Promise.reject(attempted.error);
  }
  const built = attempted.value;
  switch (built.type) {
    case "built":
      return { type: "built", decision: built.decision };
    case "detail-unavailable":
    case "document-unavailable":
      return { type: "detail-unavailable" };
    default: {
      built satisfies never;
      return panic(`Unhandled pl-kio build result: ${JSON.stringify(built)}`);
    }
  }
};

/** The whole corpus's count, as the listing states it with no filter. */
const plKioTotalCount = async (
  signal: AbortSignal,
): Promise<SourceTotalCount> => {
  const listed = await Result.tryPromise({
    try: async () =>
      await listPage({ cursor: "total", sort: SORT.DATE_ASC, page: 1, signal }),
    catch: errorTag,
  });
  if (Result.isError(listed)) {
    return { type: "probe-failed", errorTag: listed.error };
  }
  return Result.isError(listed.value)
    ? sourceTotalProbeFailed(
        listed.value.error.stopKind !== INGESTION_STOP_KIND.PUBLISHER_REFUSAL &&
          listed.value.error.httpStatus === undefined
          ? SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD
          : SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS,
      )
    : sourceTotalRead(listed.value.value.total);
};

// ── Adapter ──────────────────────────────────────────────

export const plKioAdapter = defineSourceAdapter({
  documentStage: "inline",
  key: ADAPTER_KEYS.PL_KIO,
  language: PL_KIO_LANGUAGE,
  minRequestIntervalMs: MIN_REQUEST_INTERVAL_MS,
  // A page is a listing request plus a record and a document per row (ten at
  // most), all behind the gate, plus up to a dozen empty-month steps.
  pageTimeoutMs: 300_000,
  maxSyncPages: 10,

  reparseStoredRaw: reparsePlKioStoredRaw,

  sourceSurfaces: PL_KIO_SOURCE_SURFACES,

  sourceFields: {
    status: "declared",
    fields: PL_KIO_SOURCE_FIELDS,
    listSourceFields: listPlKioSourceFields,
  },

  getTotalCount: plKioTotalCount,

  reconciliation: {
    // Listing identity and decision labels exclude row markup and result coordinates.
    revisionOf: (payload) =>
      isRecord(payload)
        ? {
            id: payload["id"],
            court: payload["court"],
            documentType: payload["documentType"],
            signature: payload["signature"],
            issueDate: payload["issueDate"],
          }
        : null,
    firstSlice: PL_KIO_FIRST_SLICE,
    ...plKioDaySlices.walk,
    tipWindowDays: PL_KIO_TIP_WINDOW_DAYS,
    heldRequiresDetail: true,
    heldWithoutDocument: {
      metadataKey: "documentStatus",
      reasons: [
        PL_KIO_DOCUMENT_REJECTION.OVERSIZED,
        ...Object.values(PL_KIO_DOCUMENT_REJECTION).filter(
          (reason) => reason !== PL_KIO_DOCUMENT_REJECTION.OVERSIZED,
        ),
      ],
    },
    listSlicePage: listPlKioSlicePage,
    buildDecision: buildPlKioFromPayload,
  },

  async fetchPage(cursor, _config, signal) {
    return Result.flatten(
      await Result.tryPromise({
        try: async () => await plKioFetchPage(cursor, _config, signal),
        catch: adapterCatch(ADAPTER_KEYS.PL_KIO, cursor),
      }),
    );
  },
});
