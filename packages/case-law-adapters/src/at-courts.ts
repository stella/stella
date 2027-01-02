// parser-output-unchanged: Scope live replacement-character checks to document XML and headnotes after plain-text decoding; stored payloads read as before.
// parser-output-unchanged: Live reads retry undecoded documents and headnotes. Stored RIS envelopes use the same parser as before.
// parser-output-unchanged: An unread item states the page reader's typed cause; built decisions and stored payloads are unchanged.
// parser-output-unchanged: Stored-raw replay reads saved RIS envelopes through assembleAtRisDecision without changing fetched decisions.
// parser-output-unchanged: The crawl consumes a transient identity reason. Listing metadata and parsed documents stay unchanged.
// parser-output-unchanged: the adapter definition is imported from its own module; parsed output is unchanged.
// parser-output-unchanged: [at-bvwg] Identity findings remain report-only and preserve the parsed detail.
// parser-output-unchanged: [at-lvwg] Identity findings remain report-only and preserve the parsed detail.
// parser-output-unchanged: [at-asylgh] Identity findings remain report-only and preserve the parsed detail.
// parser-output-unchanged: [at-uvs] Identity findings remain report-only and preserve the parsed detail.
// parser-output-unchanged: [at-verg] Identity findings remain report-only and preserve the parsed detail.
// parser-output-unchanged: [at-bks] Identity findings remain report-only and preserve the parsed detail.
// parser-output-unchanged: [at-courts] This source already refused unverified details. Only crawl settlement changes.
// parser-output-unchanged: [at-vfgh] This source already refused unverified details. Only crawl settlement changes.
// parser-output-unchanged: [at-vwgh] This source already refused unverified details. Only crawl settlement changes.
// parser-output-unchanged: [at-ubas] This source already refused unverified details. Only crawl settlement changes.
// parser-output-unchanged: [at-umse] This source already refused unverified details. Only crawl settlement changes.
// parser-output-unchanged: census checks affect listing scope only. Decisions retain the original date and identity.
// parser-output-unchanged: a failed source total keeps the refusal behind it; no decision it builds changes.
// parser-output-unchanged: Item build failures are reported as typed per-item records; parsed decisions are unchanged.
// parser-output-unchanged: Checked RIS listing envelopes use the same record parser and preserve the original document inputs.
// parser-output-unchanged: [at-courts] extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: diagnostics and pure helper imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: jurisdiction parser imports moved to @stll/case-law-parsers.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: sections-from-ast moved verbatim to @stll/legal-ast without behavior changes.
// parser-output-unchanged: RIS publisher reads use typed ReadOutcome wrappers; served responses produce identical parsed decisions and metadata.
// parser-output-unchanged: Map and own-property refactor preserves identical runtime output
// parser-output-unchanged: a page states whether the publisher was asked; parsed decision output is unchanged.
// parser-output-unchanged: Reconciliation exposes the existing listing total for unfiltered source scopes; decision parsing and listed identities are unchanged.
// parser-output-unchanged: fetch-stage telemetry and document-stage metadata only; parser decision fields are unchanged.
// parser-output-unchanged: Reconciliation revision projections classify listing inputs without changing parsed decision output.
// parser-output-unchanged: imports ingestion bindings directly from their existing owner.
import { panic, Result } from "better-result";

import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  ADAPTER_TIMEOUT,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  DECISION_TEXT_FIELD,
  sourceTextField,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import type { DecisionTextFields } from "@stll/case-law-ingestion-core/decision-text";
import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  EMPTY_AST,
  encodeSourceRawEnvelope,
  isPersistableSourceDocumentId,
  PUBLISHER_REQUEST,
  readStoredRawListing,
  replayUnavailableListing,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  SOURCE_TOTAL_PROBE_FAILURE,
  sourceTotalProbeFailed,
  sourceTotalRead,
  STORED_RAW_REPARSE_REJECTION,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  ReconciliationBuildOutcome,
  ReconciliationSlicePage,
  ReconciliationSlicePageOptions,
  SourceAdapter,
  StoredRawReparseInput,
  StoredRawReparseOutcome,
  UnreadListedItem,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  crawlDecision,
  DETAIL_IDENTITY,
  ITEM_BUILD_FAILURE_KIND,
  type ItemBuildFailure,
  unverifiedListing,
} from "@stll/case-law-ingestion-core/item-build-failure";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  isReadRefusal,
  isStoredReadAbsence,
  READ_OUTCOME_METADATA_KEY,
  type ReadOutcome,
  type StoredReadOutcome,
} from "@stll/case-law-ingestion-core/read-outcome";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import { parseRisDecisionXml } from "@stll/case-law-parsers/at-ris";
import type { RisDocumentSections } from "@stll/case-law-parsers/at-ris";
import type {
  RisEmbeddedFile,
  ZeroHeightRows,
} from "@stll/case-law-parsers/at-ris-markup";
import { toMetadataUrl } from "@stll/case-law-parsers/sanitize-url";
import { AST_CONTENT_LOST } from "@stll/case-law-parsers/validate-ast";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";
// parser-output-unchanged: SHA-256 ownership changes preserve input bytes, serialization and update order, so stored hashes and parser output remain identical.
import { sha256Hex as hashContent } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import {
  AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  AT_RIS_METADATA_URL_SCHEMA,
} from "./at-courts.metadata-urls";
import {
  AT_RIS_APPLICATIONS,
  AT_RIS_PART,
  atRisFieldInventory,
  atRisStoredValues,
} from "./at-ris-fields";
import type { AtRisApplicationProfile } from "./at-ris-fields";
import { atRisSourceSurfaces } from "./at-ris-source-surfaces";
import {
  AT_RIS_DOCUMENT_ORIGINS,
  type AtRisReadText,
  hasRisReplacementCharacter,
  readAtRisText,
  UNDECODED_RIS_DOCUMENT,
} from "./at-ris-throttle";
import {
  adapterErrorTag as errorTag,
  isAdapterRecord as isRecord,
} from "./internal-helpers";
import { buildPlainTextItem } from "./item-build";
import { publisherCredit } from "./publisher-credits";
import {
  inspectPublisherJson,
  PublisherPageError,
  readPublisherTextPage,
  settleCheckedPublisherPage,
  unavailablePublisherPageCause,
} from "./publisher-page";
import { publisherRequestIntervalMs } from "./publisher-policy";
import { unreadPublisherError } from "./publisher-read";
import { adapterCatch } from "./utils";

/** The document printed an element outside the RIS vocabulary; its text is kept. */
const RIS_UNKNOWN_ELEMENT = "case_law.ingestion.ris_unknown_element";

/** Printed margin numbers the parser gave no name, so nothing cites them. */
const RIS_MARGIN_NUMBERS_UNNAMED =
  "case_law.ingestion.ris_margin_numbers_unnamed";

/** Blank rows at the end of a table that only set its column widths. */
const RIS_ZERO_HEIGHT_ROWS_REMOVED =
  "case_law.ingestion.ris_zero_height_rows_removed";

/** Rows printed with no height that stay in their table. */
const RIS_ZERO_HEIGHT_ROWS_KEPT =
  "case_law.ingestion.ris_zero_height_rows_kept";

/** The decision has pictures or other files of its own that the row lacks. */
const RIS_EMBEDDED_FILES_NOT_HELD =
  "case_law.ingestion.ris_embedded_files_not_held";

/** The received XML belongs to another decision than the listing requested. */
const RIS_DETAIL_IDENTITY_MISMATCH =
  "case_law.ingestion.ris_detail_identity_mismatch";

/** The received XML matches on strong facts, but spells the court differently. */
const RIS_DETAIL_COURT_SPELLING_DIFFERS =
  "case_law.ingestion.ris_detail_court_spelling_differs";

/** The received XML matches on ECLI, day, court, and kind, but spells the docket differently. */
const RIS_DETAIL_DOCKET_SPELLING_DIFFERS =
  "case_law.ingestion.ris_detail_docket_spelling_differs";

/**
 * RIS sources with verified real RIS listing-row + real RIS XML pairs.
 * Unmeasured sources (at-bvwg, at-lvwg, at-asylgh, at-uvs, at-verg, at-bks)
 * report identity findings as warnings without refusing until real pairs are measured.
 */
const MEASURED_RIS_IDENTITY_SOURCES = new Set<string>([
  ADAPTER_KEYS.AT_COURTS,
  ADAPTER_KEYS.AT_VFGH,
  ADAPTER_KEYS.AT_VWGH,
  ADAPTER_KEYS.AT_UBAS,
  ADAPTER_KEYS.AT_UMSE,
]);

const API_URL = "https://data.bka.gv.at/ris/api/v2.6/Judikatur";
const LANGUAGE = "de";
const PAGE_SIZE = 100;
/** Read off the policy map, so the pacing this adapter states and the gate
 * that enforces it cannot drift apart. */
const REQUEST_INTERVAL_MS = publisherRequestIntervalMs(ADAPTER_KEYS.AT_COURTS);
const MIN_DOCUMENT_LENGTH = 100;
const START_DIGEST = "start";
const FOREIGN_ORGAN_PREFIX = "AUSL";
const TIP_WINDOW_MONTHS = 3;
const MAX_SLICE_PAGES = 200;
// The runner admits two adapter cycles by default. At 100 details per RIS page,
// the shared five-second publisher gate can therefore hold a healthy page for
// almost 17 minutes. Keep the page budget above that contention envelope and
// the cycle budget above the page budget, while remaining below the runner's
// 45-minute hard deadline.
const PAGE_TIMEOUT_MS = 25 * 60_000;
const CYCLE_TIMEOUT_MS = 30 * 60_000;

const CURSOR_PHASE = {
  COLLECT: "collect",
  VERIFY: "verify",
} as const;

type CrawlCursorBase = {
  slice: string;
  page: number;
  digest: string;
  foreign: number;
  collected: number;
  total: number | null;
};

type CrawlCursor =
  | (CrawlCursorBase & {
      phase: typeof CURSOR_PHASE.COLLECT;
      expectedDigest: null;
      expectedForeign: null;
    })
  | (CrawlCursorBase & {
      phase: typeof CURSOR_PHASE.VERIFY;
      expectedDigest: string;
      expectedForeign: number;
    });

type RisListingItem = Record<string, unknown>;

type RisListingPage = {
  items: RisListingItem[];
  pageNumber: number;
  pageSize: number;
  total: number;
};

type DecisionDateAdapterKey = {
  [
    TKey in AdapterKey
  ]: (typeof ADAPTER_MANIFESTS)[TKey]["dateRange"]["type"] extends "decision-date"
    ? TKey
    : never;
}[AdapterKey];

type AtRisAdapterKey = Exclude<
  Extract<DecisionDateAdapterKey, `at-${string}`>,
  typeof ADAPTER_KEYS.AT_FINDOK
>;

export type AtRisSourceDefinition = {
  application: string;
  excludeForeignCourts: boolean;
  firstSlice: string;
  key: AtRisAdapterKey;
  archive?: {
    readonly lastSlice: string;
    readonly census:
      | Extract<
          (typeof ADAPTER_MANIFESTS)[AtRisAdapterKey]["dateRange"]["through"],
          { census: unknown }
        >["census"]
      | undefined;
  };
};

export type AtRisDependencies = {
  now: () => Date;
  readText: AtRisReadText;
  sleep: (ms: number) => Promise<void>;
};

type AtRisSourceDeclaration<TKey extends AtRisAdapterKey> = {
  application: string;
  excludeForeignCourts: boolean;
  key: TKey;
};

export const defineAtRisSource = <const TKey extends AtRisAdapterKey>({
  application,
  excludeForeignCourts,
  key,
}: AtRisSourceDeclaration<TKey>): AtRisSourceDefinition & {
  readonly key: TKey;
} => {
  const { dateRange } = ADAPTER_MANIFESTS[key];
  const firstSlice = dateRange.fromInclusive.slice(0, 7);
  switch (dateRange.through.type) {
    case "open":
      return { application, excludeForeignCourts, firstSlice, key };
    case "inclusive":
      return {
        application,
        excludeForeignCourts,
        firstSlice,
        key,
        archive: {
          lastSlice: dateRange.through.date.slice(0, 7),
          census:
            "census" in dateRange.through
              ? dateRange.through.census
              : undefined,
        },
      };
    default: {
      dateRange.through satisfies never;
      return panic(`Unhandled date-range end for ${key}`);
    }
  }
};

export const AT_COURTS_SOURCE = defineAtRisSource({
  application: "Justiz",
  excludeForeignCourts: true,
  key: ADAPTER_KEYS.AT_COURTS,
});

const DEFAULT_DEPENDENCIES: AtRisDependencies = {
  now: () => new Date(),
  readText: readAtRisText,
  sleep: async (ms) => await Bun.sleep(ms),
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined;

const nestedRecord = (
  value: unknown,
  ...keys: readonly string[]
): Record<string, unknown> | undefined => {
  let current = asRecord(value);
  for (const key of keys) {
    current = asRecord(current?.[key]);
    if (current === undefined) {
      return undefined;
    }
  }
  return current;
};

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

const stringList = (value: unknown): string[] => {
  if (typeof value === "string") {
    return value.trim() === "" ? [] : [value];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
};

const itemValues = (value: unknown): string[] =>
  stringList(asRecord(value)?.["item"]);

const monthParts = (
  slice: string,
): { year: number; month: number } | undefined => {
  const match = /^(?<year>\d{4})-(?<month>\d{2})$/u.exec(slice);
  const year = Number(match?.groups?.["year"]);
  const month = Number(match?.groups?.["month"]);
  return Number.isInteger(year) && month >= 1 && month <= 12
    ? { year, month }
    : undefined;
};

const formatMonth = (year: number, month: number): string =>
  `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;

export const atRisNextMonth = (slice: string): string | null => {
  const parts = monthParts(slice);
  if (parts === undefined) {
    return null;
  }
  return parts.month === 12
    ? formatMonth(parts.year + 1, 1)
    : formatMonth(parts.year, parts.month + 1);
};

const previousMonth = (firstSlice: string, slice: string): string | null => {
  const parts = monthParts(slice);
  if (parts === undefined || slice <= firstSlice) {
    return null;
  }
  const previous =
    parts.month === 1
      ? formatMonth(parts.year - 1, 12)
      : formatMonth(parts.year, parts.month - 1);
  return previous < firstSlice ? null : previous;
};

export const atRisPreviousMonth = (slice: string): string | null =>
  previousMonth(AT_COURTS_SOURCE.firstSlice, slice);

export const atRisMonthOf = (date: Date): string => {
  const day = Temporal.Instant.fromEpochMilliseconds(
    date.getTime(),
  ).toZonedDateTimeISO("UTC");
  return formatMonth(day.year, day.month);
};

export const atRisLastCompleteMonth = (date: Date): string =>
  previousMonth("0001-01", atRisMonthOf(date)) ?? "0001-01";

const tipSlice = (source: AtRisSourceDefinition, now: Date): string => {
  const complete = atRisLastCompleteMonth(now);
  return source.archive !== undefined && source.archive.lastSlice < complete
    ? source.archive.lastSlice
    : complete;
};

const monthDateRange = (
  slice: string,
): { from: string; to: string } | undefined => {
  const parts = monthParts(slice);
  if (parts === undefined) {
    return undefined;
  }
  const lastDay = String(
    Temporal.PlainYearMonth.from(parts).daysInMonth,
  ).padStart(2, "0");
  return {
    from: `${slice}-01`,
    to: `${slice}-${lastDay}`,
  };
};

const cursorForSlice = (slice: string): CrawlCursor => ({
  slice,
  phase: CURSOR_PHASE.COLLECT,
  page: 1,
  digest: START_DIGEST,
  foreign: 0,
  collected: 0,
  total: null,
  expectedDigest: null,
  expectedForeign: null,
});

const encodeCursor = ({
  slice,
  phase,
  page,
  digest,
  foreign,
  collected,
  total,
  expectedDigest,
  expectedForeign,
}: CrawlCursor): string =>
  [
    slice,
    phase,
    page,
    digest,
    foreign,
    collected,
    total ?? "unset",
    expectedDigest ?? "unset",
    expectedForeign ?? "unset",
  ].join("|");

const parseCount = (value: string): number | undefined => {
  if (!/^\d+$/u.test(value)) {
    return undefined;
  }
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : undefined;
};

const parseNullableCount = (
  value: string | undefined,
): number | null | undefined => {
  if (value === "unset") {
    return null;
  }
  return value === undefined ? undefined : parseCount(value);
};

const decodeCursor = (
  cursor: string | null,
  now: Date,
  source: AtRisSourceDefinition,
): CrawlCursor | undefined => {
  const lastCompleteMonth = tipSlice(source, now);
  if (cursor === null) {
    return cursorForSlice(lastCompleteMonth);
  }
  const [
    slice,
    phase,
    rawPage,
    digest,
    rawForeign,
    rawCollected,
    rawTotal,
    rawExpectedDigest,
    rawExpectedForeign,
  ] = cursor.split("|");
  const page = rawPage === undefined ? undefined : parseCount(rawPage);
  const foreign = rawForeign === undefined ? undefined : parseCount(rawForeign);
  const collected =
    rawCollected === undefined ? undefined : parseCount(rawCollected);
  const total = parseNullableCount(rawTotal);
  const expectedDigest =
    rawExpectedDigest === "unset" ? null : rawExpectedDigest;
  const expectedForeign = parseNullableCount(rawExpectedForeign);
  if (
    slice === undefined ||
    monthParts(slice) === undefined ||
    slice < source.firstSlice ||
    slice > lastCompleteMonth ||
    (phase !== CURSOR_PHASE.COLLECT && phase !== CURSOR_PHASE.VERIFY) ||
    page === undefined ||
    page < 1 ||
    digest === undefined ||
    digest === "" ||
    foreign === undefined ||
    collected === undefined ||
    total === undefined ||
    expectedDigest === undefined ||
    expectedForeign === undefined
  ) {
    return undefined;
  }
  const base = {
    slice,
    page,
    digest,
    foreign,
    collected,
    total,
  };
  if (phase === CURSOR_PHASE.COLLECT) {
    return expectedDigest === null && expectedForeign === null
      ? {
          ...base,
          phase,
          expectedDigest,
          expectedForeign,
        }
      : undefined;
  }
  return expectedDigest !== null && expectedForeign !== null
    ? {
        ...base,
        phase,
        expectedDigest,
        expectedForeign,
      }
    : undefined;
};

const listingQuery = (
  source: AtRisSourceDefinition,
  slice: string | undefined,
  page: number,
  // RIS's `Gericht` filter token, not a court's name: `AUSL` selects the
  // foreign-court rows this source excludes.
  courtFilter?: string,
): string => {
  const params = new URLSearchParams({
    Applikation: source.application,
    "Dokumenttyp.SucheInEntscheidungstexten": "true",
    DokumenteProSeite: "OneHundred",
    Seitennummer: String(page),
    "Sortierung.SortDirection":
      source.archive?.census !== undefined && slice === undefined
        ? "Descending"
        : "Ascending",
    "Sortierung.SortedByColumn": "Datum",
  });
  if (slice !== undefined) {
    const range = monthDateRange(slice);
    if (range === undefined) {
      panic(`Invalid RIS month slice: ${slice}`);
    }
    params.set("EntscheidungsdatumVon", range.from);
    // Only include the tail when the publisher's open-ended query has been
    // checked for this archive. Every other month stays bounded.
    const includeTail =
      source.archive?.census !== undefined &&
      source.archive.lastSlice === slice;
    if (!includeTail) {
      params.set("EntscheidungsdatumBis", range.to);
    }
  }
  if (courtFilter !== undefined) {
    params.set("Gericht", courtFilter);
  }
  return `${API_URL}?${params.toString()}`;
};

const listingItems = (value: unknown): RisListingItem[] | undefined => {
  if (value === undefined || value === null) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.every(isRecord) ? value : undefined;
  }
  return isRecord(value) ? [value] : undefined;
};

const parseListingPage = (value: unknown): RisListingPage | undefined => {
  const results = nestedRecord(value, "OgdSearchResult", "OgdDocumentResults");
  const hits = asRecord(results?.["Hits"]);
  const rawTotal = optionalString(hits?.["#text"]);
  const total = rawTotal === undefined ? undefined : parseCount(rawTotal);
  const rawPageNumber = optionalString(hits?.["@pageNumber"]);
  const pageNumber =
    rawPageNumber === undefined ? undefined : parseCount(rawPageNumber);
  const rawPageSize = optionalString(hits?.["@pageSize"]);
  const pageSize =
    rawPageSize === undefined ? undefined : parseCount(rawPageSize);
  const items = listingItems(results?.["OgdDocumentReference"]);
  if (
    total === undefined ||
    pageNumber === undefined ||
    pageNumber < 1 ||
    pageSize === undefined ||
    pageSize < 1 ||
    items === undefined ||
    items.some((item) => nestedRecord(item, "Data", "Metadaten") === undefined)
  ) {
    return undefined;
  }
  if (
    (total === 0 && items.length !== 0) ||
    (total > 0 && items.length === 0)
  ) {
    return undefined;
  }
  return { items, pageNumber, pageSize, total };
};

const rawSourceDocumentIdOf = (item: RisListingItem): string | undefined =>
  optionalString(nestedRecord(item, "Data", "Metadaten", "Technisch")?.["ID"]);

const sourceDocumentIdOf = (item: RisListingItem): string | undefined => {
  const id = rawSourceDocumentIdOf(item);
  return id !== undefined && isPersistableSourceDocumentId(id) ? id : undefined;
};

const organOf = (item: RisListingItem): string | undefined =>
  optionalString(
    nestedRecord(item, "Data", "Metadaten", "Technisch")?.["Organ"],
  );

const isForeignItem = (item: RisListingItem): boolean =>
  organOf(item)?.startsWith(FOREIGN_ORGAN_PREFIX) ?? false;

const isExcludedItem = (
  source: AtRisSourceDefinition,
  item: RisListingItem,
): boolean => source.excludeForeignCourts && isForeignItem(item);

/**
 * One document the publisher lists for a decision, in every format it serves.
 *
 * A decision with an embedded image is listed as several of these — the main
 * document and one reference per image — so the element is read as the list
 * the schema declares rather than as the single record it happens to be for a
 * decision that embeds nothing.
 */
type RisContentReference = {
  contentType: string | undefined;
  name: string | undefined;
  formats: { dataType: string; url: string }[];
};

const contentReferences = (
  item: RisListingItem,
): readonly RisContentReference[] => {
  const raw = nestedRecord(item, "Data", "Dokumentliste")?.["ContentReference"];
  const listed = Array.isArray(raw) ? raw : [raw];
  const references: RisContentReference[] = [];
  for (const entry of listed) {
    const record = asRecord(entry);
    if (record === undefined) {
      continue;
    }
    const urls = asRecord(record["Urls"])?.["ContentUrl"];
    const formats: { dataType: string; url: string }[] = [];
    for (const format of Array.isArray(urls) ? urls : [urls]) {
      const dataType = optionalString(asRecord(format)?.["DataType"]);
      const url = optionalString(asRecord(format)?.["Url"]);
      if (dataType !== undefined && url !== undefined) {
        formats.push({ dataType, url });
      }
    }
    references.push({
      contentType: optionalString(record["ContentType"]),
      name: optionalString(record["Name"]),
      formats,
    });
  }
  return references;
};

const MAIN_DOCUMENT_CONTENT_TYPE = "MainDocument";

const [RIS_FILES_ORIGIN] = AT_RIS_DOCUMENT_ORIGINS;

const embeddedFileUrl = (address: string): string =>
  URL.parse(address, RIS_FILES_ORIGIN)?.href ?? address;

/** One key for a file, whichever of the publisher's two hosts names it. */
const embeddedFileKey = (address: string): string => {
  const url = URL.parse(address);
  return url !== null &&
    AT_RIS_DOCUMENT_ORIGINS.some((origin) => origin === url.origin)
    ? `${RIS_FILES_ORIGIN}${url.pathname}${url.search}${url.hash}`
    : address;
};

/**
 * The files of a decision beside its own document, none of which is fetched.
 *
 * Read from both places RIS states them, the listing and the document, so a
 * file that only one of them names is still named on the row. `undefined`
 * when neither names one.
 */
const embeddedFilesNotHeld = (
  listed: readonly RisContentReference[],
  printed: readonly RisEmbeddedFile[],
) => {
  const placedUrls = printed.flatMap(({ src }) =>
    src === undefined ? [] : [embeddedFileUrl(src)],
  );
  const listedUrls = listed
    .filter(
      ({ contentType }) =>
        contentType !== undefined && contentType !== MAIN_DOCUMENT_CONTENT_TYPE,
    )
    .flatMap(({ formats }) => formats.map(({ url }) => embeddedFileUrl(url)));
  if (printed.length === 0 && listedUrls.length === 0) {
    return undefined;
  }
  const placed = new Set(placedUrls.map(embeddedFileKey));
  const listedKeys = new Set(listedUrls.map(embeddedFileKey));
  // The listing states a whole address, the document often only a path: the
  // listed spelling is kept where there is one.
  const urls = new Map(
    [...placedUrls, ...listedUrls].map((url) => [embeddedFileKey(url), url]),
  );
  return {
    type: "absent",
    reason: "not_collected",
    /** Markers in the text; a file can stand in more than one place. */
    markers: printed.length,
    files: [...urls].map(([key, url]) => ({
      url: toMetadataUrl(url, "transport-json"),
      listed: listedKeys.has(key),
      placed: placed.has(key),
    })),
  } as const;
};

/**
 * The formats the decision's own document is listed in.
 *
 * A reference without a content type counts as the main document: the element
 * is mandatory in the schema, and a payload that omits it lists one document.
 */
const mainDocumentFormats = (item: RisListingItem): Record<string, string> => {
  const urls = new Map<string, string>();
  for (const reference of contentReferences(item)) {
    if (
      reference.contentType !== undefined &&
      reference.contentType !== MAIN_DOCUMENT_CONTENT_TYPE
    ) {
      continue;
    }
    for (const { dataType, url } of reference.formats) {
      if (!urls.has(dataType)) {
        urls.set(dataType, url);
      }
    }
  }
  return Object.fromEntries(urls);
};

const parsedUrl = (value: string): URL | null =>
  Result.try({
    try: () => new URL(value),
    catch: () => null,
  }).unwrapOr(null);

type ListedDocumentUrlOptions = {
  source: AtRisSourceDefinition;
  item: RisListingItem;
  sourceDocumentId: string;
  dataType: "Html" | "Xml";
  extension: "html" | "xml";
};

/**
 * The address the publisher lists for one format of this decision's document.
 *
 * The listed URL is what the crawl follows — reconstructing it is what stopped
 * every Austrian document being fetched when the publisher moved them to
 * another of its hosts. What is still checked is that the address is one of
 * this publisher's document origins and that its path is the one this
 * document number implies, so a listed address can name a different host or a
 * different document and be refused rather than followed.
 */
const listedDocumentUrl = ({
  source,
  item,
  sourceDocumentId,
  dataType,
  extension,
}: ListedDocumentUrlOptions): string | undefined => {
  const listed = mainDocumentFormats(item)[dataType];
  if (listed === undefined) {
    return undefined;
  }
  const url = parsedUrl(listed);
  if (url === null) {
    return undefined;
  }
  const path = `/Dokumente/${source.application}/${sourceDocumentId}/${sourceDocumentId}.${extension}`;
  return AT_RIS_DOCUMENT_ORIGINS.some((origin) => origin === url.origin) &&
    decodeURIComponent(url.pathname) === path
    ? listed
    : undefined;
};

/**
 * The field profile of each tribunal this module builds an adapter for.
 *
 * Checked total here rather than where the profiles are written: the union is
 * this module's, so an application registered without a profile fails to
 * compile instead of reaching a crawl with nothing declared about its fields.
 */
const AT_RIS_PROFILES = AT_RIS_APPLICATIONS satisfies Record<
  AtRisAdapterKey,
  AtRisApplicationProfile
>;

const profileOf = (source: AtRisSourceDefinition): AtRisApplicationProfile =>
  AT_RIS_PROFILES[source.key];

/**
 * The publisher's two document kinds, as the row names them.
 *
 * A kind this publisher has not served before is kept as it spelled it: the
 * row then carries the publisher's own word rather than a silent default.
 */
const documentKindOf = (value: unknown): string | undefined => {
  const kind = optionalString(value);
  switch (kind) {
    case "Rechtssatz":
      return "headnote";
    case "Text":
      return "text";
    case undefined:
      return undefined;
    default:
      return kind;
  }
};

/**
 * The publisher writes its keywords as one line, separated by commas,
 * semicolons or line breaks depending on the application and the decade.
 */
const keywordList = (value: unknown): string[] =>
  (optionalString(value) ?? "")
    .split(/[,;\r\n]+/u)
    .map((keyword) => keyword.trim())
    .filter((keyword) => keyword !== "");

const readDecisionMetadata = (
  source: AtRisSourceDefinition,
  item: RisListingItem,
) => {
  const metadata = nestedRecord(item, "Data", "Metadaten");
  const technical = asRecord(metadata?.["Technisch"]);
  const general = asRecord(metadata?.["Allgemein"]);
  const judicature = asRecord(metadata?.["Judikatur"]);
  const sourceMetadata = asRecord(judicature?.[source.application]);
  const caseNumbers = itemValues(judicature?.["Geschaeftszahl"]);
  const decisionTexts = asRecord(sourceMetadata?.["Entscheidungstexte"])?.[
    "item"
  ];
  const firstDecisionText = asRecord(
    Array.isArray(decisionTexts) ? decisionTexts.at(0) : decisionTexts,
  );
  const decisionType =
    optionalString(sourceMetadata?.["Entscheidungsart"]) ??
    optionalString(firstDecisionText?.["Entscheidungsart"]);
  return {
    metadata,
    general,
    judicature,
    sourceMetadata,
    caseNumbers,
    decisionType: decisionType?.toLocaleLowerCase("de-AT"),
    caseNumber: caseNumbers.at(0),
    court:
      optionalString(sourceMetadata?.["Gericht"]) ??
      optionalString(sourceMetadata?.["EntscheidendeBehoerde"]) ??
      optionalString(technical?.["Organ"]),
    decisionDate: optionalString(judicature?.["Entscheidungsdatum"]),
    ecli: optionalString(judicature?.["EuropeanCaseLawIdentifier"]),
    sourceUrl: optionalString(general?.["DokumentUrl"]),
    published: optionalString(general?.["Veroeffentlicht"]),
    modified: optionalString(general?.["Geaendert"]),
    statutes: itemValues(judicature?.["Normen"]),
    legalAreas: itemValues(sourceMetadata?.["Rechtsgebiete"]),
    headnoteNumbers: itemValues(sourceMetadata?.["Rechtssatznummern"]),
    organ: optionalString(technical?.["Organ"]),
    submitter: optionalString(technical?.["Einbringer"]),
    documentKind: documentKindOf(judicature?.["Dokumenttyp"]),
    keywords: keywordList(judicature?.["Schlagworte"]),
    decisionTextDocument: optionalString(judicature?.["EntscheidungstextUrl"]),
    documentParts: contentReferences(item),
    contentFormats: Object.keys(mainDocumentFormats(item)),
  };
};

type RisListingMetadata = ReturnType<typeof readDecisionMetadata>;

/**
 * What the row keeps of the fields this publisher states, beside the parsed
 * document.
 *
 * The branch and the printed sections are projected from the inventory's own
 * dispositions, so a field declared stored at a metadata key is written to
 * that key by construction rather than by a second hand-kept list.
 */
const decisionMetadata = (
  source: AtRisSourceDefinition,
  data: RisListingMetadata,
  sections: RisDocumentSections,
) => ({
  ecli: data.ecli,
  court: data.court,
  decisionDate: data.decisionDate,
  decisionType: data.decisionType,
  statutes: data.statutes,
  additionalCaseNumbers: data.caseNumbers.slice(1),
  published: data.published,
  modified: data.modified,
  organ: data.organ,
  submitter: data.submitter,
  documentKind: data.documentKind,
  keywords: data.keywords,
  decisionTextDocument: toMetadataUrl(
    data.decisionTextDocument,
    "transport-json",
  ),
  documentParts: data.documentParts.map((part) => ({
    ...part,
    formats: part.formats.map((format) => ({
      ...format,
      url: toMetadataUrl(format.url, "transport-json"),
    })),
  })),
  contentFormats: data.contentFormats,
  ...atRisStoredValues(profileOf(source), {
    branch: data.sourceMetadata,
    sections,
  }).metadataValues,
});

/**
 * The texts the publisher itself wrote about the decision.
 *
 * Three of the four are real for this family: the constitutional court prints
 * a `Leitsatz` over its decisions, the administrative court a `Betreff`, and
 * a headnote document is a legal sentence from its first line to its last.
 * `headnote` stays absent, and so does any of the three an application does
 * not print — which is what the row claimed about all four of them until
 * these sections were read.
 */
const decisionTextFields = (
  source: AtRisSourceDefinition,
  data: RisListingMetadata,
  sections: RisDocumentSections,
): DecisionTextFields => {
  const stated = atRisStoredValues(profileOf(source), {
    branch: data.sourceMetadata,
    sections,
  }).textFields;
  return {
    ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    abstract: sourceTextField(source.key, stated.abstract),
    legalSentence: sourceTextField(source.key, stated.legalSentence),
    summary: sourceTextField(source.key, stated.summary),
  };
};

const quarantineSourceDocumentIds = (
  source: AtRisSourceDefinition,
  item: RisListingItem,
): string[] => {
  const data = readDecisionMetadata(source, item);
  const rawId = rawSourceDocumentIdOf(item);
  const sibling =
    rawId !== undefined && rawId.length <= 1024
      ? /_(?<sibling>\d{3})$/u.exec(rawId)?.groups?.["sibling"]
      : undefined;
  const siblings = sibling === undefined ? [undefined] : [sibling, undefined];
  return siblings.map((stableSibling) => {
    const fingerprint = JSON.stringify({
      organ: organOf(item),
      caseNumbers: data.caseNumbers,
      court: data.court,
      decisionDate: data.decisionDate,
      decisionType: data.decisionType,
      statutes: data.statutes,
      legalAreas: data.legalAreas,
      headnoteNumbers: data.headnoteNumbers,
      sourceMetadata: data.sourceMetadata,
      sibling: stableSibling,
    });
    return `ris-quarantine:${hashContent(fingerprint)}`;
  });
};

type RisIdentity = {
  sourceDocumentId: string;
  sourceDocumentIdRepairAliases: readonly string[] | undefined;
  type: "publisher" | "quarantine";
};

const identityOf = (
  source: AtRisSourceDefinition,
  item: RisListingItem,
): RisIdentity => {
  const quarantineIds = quarantineSourceDocumentIds(source, item);
  const quarantineId = quarantineIds[0];
  if (quarantineId === undefined) {
    panic("RIS quarantine identity construction failed");
  }
  const sourceDocumentId = sourceDocumentIdOf(item);
  return sourceDocumentId === undefined
    ? {
        sourceDocumentId: quarantineId,
        sourceDocumentIdRepairAliases: undefined,
        type: "quarantine",
      }
    : {
        sourceDocumentId,
        sourceDocumentIdRepairAliases: quarantineIds,
        type: "publisher",
      };
};

const itemDigest = (
  source: AtRisSourceDefinition,
  previous: string,
  items: readonly RisListingItem[],
): string =>
  hashContent(
    [
      previous,
      ...items.map((item) => identityOf(source, item).sourceDocumentId),
    ].join("\n"),
  );

const headnoteListingQuery = (
  source: AtRisSourceDefinition,
  caseNumber: string,
  decisionDate: string,
): string => {
  const params = new URLSearchParams({
    Applikation: source.application,
    "Dokumenttyp.SucheInRechtssaetzen": "true",
    Geschaeftszahl: caseNumber,
    EntscheidungsdatumVon: decisionDate,
    EntscheidungsdatumBis: decisionDate,
    DokumenteProSeite: "OneHundred",
    Seitennummer: "1",
    "Sortierung.SortDirection": "Ascending",
    "Sortierung.SortedByColumn": "Datum",
  });
  return `${API_URL}?${params.toString()}`;
};

/**
 * Whether a listed headnote is one of this decision's.
 *
 * The docket the query filters on is a full-text expression, so the answer is
 * narrowed to the rows that name this document: an administrative-court
 * headnote points at its decision through `EntscheidungstextUrl`, and the
 * other applications list the decisions adopting it in their own branch.
 */
const headnoteNamesDecision = (
  source: AtRisSourceDefinition,
  headnote: Record<string, unknown>,
  sourceDocumentId: string,
): boolean => {
  const judicature = nestedRecord(headnote, "Data", "Metadaten", "Judikatur");
  if (
    optionalString(judicature?.["EntscheidungstextUrl"])?.includes(
      sourceDocumentId,
    ) === true
  ) {
    return true;
  }
  const adopting = asRecord(
    asRecord(judicature?.[source.application])?.["Entscheidungstexte"],
  )?.["item"];
  const listed = Array.isArray(adopting) ? adopting : [adopting];
  return listed.some(
    (entry) =>
      optionalString(asRecord(entry)?.["Dokumentnummer"]) === sourceDocumentId,
  );
};

const headnoteSummary = (headnote: Record<string, unknown>) => {
  const judicature = nestedRecord(headnote, "Data", "Metadaten", "Judikatur");
  return {
    sourceDocumentId: rawSourceDocumentIdOf(headnote),
    caseNumbers: itemValues(judicature?.["Geschaeftszahl"]),
    ecli: optionalString(judicature?.["EuropeanCaseLawIdentifier"]),
    documentUrl: toMetadataUrl(
      optionalString(
        nestedRecord(headnote, "Data", "Metadaten", "Allgemein")?.[
          "DokumentUrl"
        ],
      ),
      "transport-json",
    ),
  };
};

type FetchHeadnoteListingOptions = {
  dependencies: AtRisDependencies;
  caseNumber: string;
  decisionDate: string;
  source: AtRisSourceDefinition;
  signal?: AbortSignal | undefined;
};

/**
 * Ask the publisher for the headnotes it indexes under this decision.
 *
 * A second population with its own document numbers, its own identifiers and
 * its own provisions, which the crawl's decision-text query never sees. The
 * answer is kept whole rather than the rows the crawl happened to read from
 * it, so a headnote field captured later is recoverable from the row.
 */
const fetchHeadnoteListing = async ({
  dependencies,
  caseNumber,
  decisionDate,
  source,
  signal,
}: FetchHeadnoteListingOptions): Promise<ReadOutcome<string>> =>
  await dependencies.readText(
    headnoteListingQuery(source, caseNumber, decisionDate),
    {
      headers: { Accept: "application/json" },
      fetchStage: "listing",
      adapterKey: source.key,
      retryPolicy: "publisher-backoff",
      signal,
      timeoutMs: ADAPTER_TIMEOUT.LIST,
      refusalScope: "part",
    },
  );

/** The headnotes a stored answer names for this decision, as the row keeps them. */
const headnotesOf = (
  source: AtRisSourceDefinition,
  headnoteListing: string | undefined,
  sourceDocumentId: string,
) => {
  if (headnoteListing === undefined) {
    return [];
  }
  const parsed = parseListingPage(
    Result.try({
      try: (): unknown => JSON.parse(headnoteListing),
      catch: () => undefined,
    }).unwrapOr(undefined),
  );
  if (parsed === undefined) {
    return [];
  }
  return parsed.items
    .filter((headnote) =>
      headnoteNamesDecision(source, headnote, sourceDocumentId),
    )
    .map(headnoteSummary);
};

/** Every payload fetched for one decision, under the name its role has. */
type RisStoredParts = {
  item: RisListingItem;
  documentXml?: string | undefined;
  headnoteListing?: string | undefined;
};

const storedRaw = ({
  item,
  documentXml,
  headnoteListing,
}: RisStoredParts): { sourceRaw: string; sourceRawContentType: string } => ({
  sourceRaw: encodeSourceRawEnvelope({
    [AT_RIS_PART.LISTING]: JSON.stringify(item),
    ...(documentXml === undefined
      ? {}
      : { [AT_RIS_PART.DOCUMENT_XML]: documentXml }),
    ...(headnoteListing === undefined
      ? {}
      : { [AT_RIS_PART.HEADNOTE_LISTING]: headnoteListing }),
  }),
  sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
});

const NO_SECTIONS: RisDocumentSections = {};

type BuildListingOnlyOptions = {
  identity: RisIdentity;
  item: RisListingItem;
  reason: string | ReturnType<typeof unverifiedListing>;
  source: AtRisSourceDefinition;
  rawDetail?: string | undefined;
  headnoteListing?: string | undefined;
  readOutcome?: StoredReadOutcome | undefined;
};

const buildListingOnly = ({
  identity,
  item,
  reason,
  source,
  rawDetail,
  headnoteListing,
  readOutcome,
}: BuildListingOnlyOptions): UnreadListedItem["listing"] => {
  const { sourceDocumentId, sourceDocumentIdRepairAliases } = identity;
  const data = readDecisionMetadata(source, item);
  const caseNumber = data.caseNumber ?? `RIS ${sourceDocumentId}`;
  const court = data.court ?? `RIS ${source.application}`;
  const raw = storedRaw({ item, documentXml: rawDetail, headnoteListing });
  const { fields, metadata } =
    typeof reason === "string"
      ? {
          fields: { sourceDocumentId, isListingOnly: true },
          metadata: { detailStatus: reason },
        }
      : reason;
  const listing = plainTextIngestionResult(
    {
      ...fields,
      sourceDocumentIdRepairAliases,
      caseNumber,
      ...(data.caseNumber === undefined
        ? { caseNumberIsPlaceholder: true }
        : {}),
      ecli: data.ecli,
      court,
      country: ADAPTER_MANIFESTS[source.key].country,
      language: LANGUAGE,
      decisionDate: data.decisionDate,
      decisionType: data.decisionType,
      sourceUrl: data.sourceUrl,
      documentUrl: listedDocumentUrl({
        source,
        item,
        sourceDocumentId,
        dataType: "Html",
        extension: "html",
      }),
      // The listing states a text of its own for some applications, so a row
      // without its document is still not a row whose publisher wrote nothing.
      textFields: decisionTextFields(source, data, NO_SECTIONS),
      metadata: checkedDecisionMetadata(
        {
          ...decisionMetadata(source, data, NO_SECTIONS),
          sourceAttribution: publisherCredit("ris", { type: "unmodified" }),
          court,
          ...metadata,
          ...(readOutcome === undefined
            ? {}
            : { [READ_OUTCOME_METADATA_KEY]: readOutcome }),
        },
        AT_RIS_METADATA_URL_SCHEMA,
      ),
      rawHash: hashContent(raw.sourceRaw),
      documentAst: EMPTY_AST,
      parserVersion: PARSER_VERSIONS[source.key],
      ...raw,
    },
    AT_RIS_METADATA_URL_SCHEMA,
  );
  return { ...listing, sourceDocumentId, isListingOnly: true };
};

/** A whole document too short to be a decision, listed without its text. */
const shortDocumentListing = (
  source: AtRisSourceDefinition,
  item: RisListingItem,
  documentXml: string,
): IngestionResult =>
  buildListingOnly({
    identity: identityOf(source, item),
    item,
    reason: "detail-body-too-short",
    source,
    rawDetail: documentXml,
  });

type BuildDecisionOptions = {
  cursor: string | null;
  dependencies: AtRisDependencies;
  item: RisListingItem;
  source: AtRisSourceDefinition;
  signal?: AbortSignal | undefined;
  unreadItems?: UnreadListedItem[] | undefined;
};

const buildDecision = async ({
  cursor,
  dependencies,
  item,
  source,
  signal,
  unreadItems,
}: BuildDecisionOptions): Promise<IngestionResult> => {
  const identity = identityOf(source, item);
  const { sourceDocumentId } = identity;
  if (identity.type === "quarantine") {
    return assembleAtRisDecision(source, item, {});
  }
  const data = readDecisionMetadata(source, item);
  if (data.caseNumber === undefined || data.court === undefined) {
    return assembleAtRisDecision(source, item, {});
  }
  const xmlUrl = listedDocumentUrl({
    source,
    item,
    sourceDocumentId,
    dataType: "Xml",
    extension: "xml",
  });
  if (xmlUrl === undefined) {
    return assembleAtRisDecision(source, item, {});
  }

  const hold = (
    items: UnreadListedItem[],
    outcome: UnreadListedItem["outcome"],
  ) => {
    const listing = buildListingOnly({
      identity,
      item,
      reason: "detail-not-fetched",
      source,
    });
    items.push({ listing, outcome });
    return listing;
  };
  const outcome = await dependencies.readText(xmlUrl, {
    headers: { Accept: "application/xml" },
    fetchStage: "document",
    adapterKey: source.key,
    retryPolicy: "publisher-backoff",
    signal,
    timeoutMs: ADAPTER_TIMEOUT.REQUEST,
    refusalScope: "document",
  });
  switch (outcome.type) {
    case "present":
      break;
    case "absent":
      return assembleAtRisDecision(source, item, {
        readOutcome: { type: "absent", evidence: outcome.evidence },
      });
    case "refused":
      return assembleAtRisDecision(source, item, {
        readOutcome: outcome,
      });
    case "unavailable":
      if (
        unreadItems !== undefined &&
        outcome.cause.kind === "thrown" &&
        outcome.cause.error instanceof PublisherPageError &&
        outcome.cause.error.classification !== "refusal"
      ) {
        // The stored row names what the page lacked; a thrown cause names nothing.
        const cause =
          unavailablePublisherPageCause(outcome.cause.error) ?? outcome.cause;
        return hold(unreadItems, { type: "unavailable", cause });
      }
      throw unreadPublisherError({
        outcome,
        message: "RIS detail request failed",
        adapterKey: source.key,
        cursor,
      });
    default:
      outcome satisfies never;
      return panic(`Unhandled RIS detail read outcome: ${String(outcome)}`);
  }
  const xml = outcome.value;
  if (xml.length < MIN_DOCUMENT_LENGTH) {
    return shortDocumentListing(source, item, xml);
  }

  let headnoteListing: string | undefined;
  let headnotesReadOutcome: StoredReadOutcome | undefined;
  if (data.decisionDate !== undefined) {
    const headnotes = await fetchHeadnoteListing({
      caseNumber: data.caseNumber,
      decisionDate: data.decisionDate,
      dependencies,
      signal,
      source,
    });
    switch (headnotes.type) {
      case "present":
        headnoteListing = headnotes.value;
        break;
      case "absent":
        headnotesReadOutcome = {
          type: "absent",
          evidence: headnotes.evidence,
        };
        break;
      case "refused":
        headnotesReadOutcome = headnotes;
        break;
      case "unavailable":
        if (
          unreadItems !== undefined &&
          headnotes.cause.kind === "thrown" &&
          headnotes.cause.error instanceof PublisherPageError &&
          headnotes.cause.error.reason === "unexpected-format"
        ) {
          return hold(unreadItems, {
            type: "unavailable",
            cause: {
              kind: "publisher-page",
              reason: headnotes.cause.error.reason,
            },
          });
        }
        return await Promise.reject(
          unreadPublisherError({
            outcome: headnotes,
            message: "RIS headnote listing request failed",
            adapterKey: source.key,
            cursor,
          }),
        );
      default:
        headnotes satisfies never;
        return panic(
          `Unhandled RIS headnote read outcome: ${String(headnotes)}`,
        );
    }
  }
  return assembleRisDecision(source, item, {
    documentXml: xml,
    headnoteListing,
    headnotesReadOutcome,
    onUndecodedDocument: () => {
      if (unreadItems === undefined) {
        throw new AdapterFetchError({
          message: `RIS detail request failed: ${UNDECODED_RIS_DOCUMENT}`,
          adapterKey: source.key,
          cursor,
        });
      }
      return hold(unreadItems, {
        type: "unavailable",
        cause: { kind: "publisher-page", reason: "unexpected-format" },
      });
    },
  });
};

/** Fetch and build one listed RIS decision through the publisher read path. */
export const buildAtRisDecision = async (
  source: AtRisSourceDefinition,
  item: RisListingItem,
  signal?: AbortSignal,
): Promise<IngestionResult> =>
  await buildDecision({
    cursor: null,
    dependencies: DEFAULT_DEPENDENCIES,
    item,
    signal,
    source,
  });

/** The payloads this publisher serves for one decision, beside its listing. */
export type AtRisDecisionPayloads = {
  readonly documentXml?: string | undefined;
  /** The headnote answer, where the crawl received one. */
  readonly headnoteListing?: string | undefined;
  /** The typed outcome when the headnote query did not return a listing. */
  readonly headnotesReadOutcome?: StoredReadOutcome | undefined;
  /** The typed outcome when the document read did not return one. */
  readonly readOutcome?: StoredReadOutcome | undefined;
};

type RisIdentityField = "kind" | "court" | "day" | "docket" | "ecli";

type RisIdentityComparison = "agrees" | "missing" | "conflicts";

type RisDocketComparison = RisIdentityComparison | "partial";

type RisDocumentKind = "text" | "headnote";

type RisIdentityCheck =
  | {
      type: "matched";
      parsed: Extract<
        ReturnType<typeof parseRisDecisionXml>,
        { status: "ok" }
      >["value"];
      courtSpellingDiffers: boolean;
      docketSpellingDiffers: boolean;
    }
  | { type: "mismatch"; fields: readonly RisIdentityField[] }
  | { type: "missing-identity"; fields: readonly RisIdentityField[] }
  | { type: "not-a-decision" };

const RIS_HEADNOTE_SECTIONS = [
  "rechtssatz",
  "rechtssatznummer",
  "strs",
  "hinweisstrs",
] as const;

// Substantive decision-body sections (excluding headings such as `kopf`, which
// can stand beside a headnote section without making the file a decision text).
const RIS_DECISION_BODY_SECTIONS = [
  "text",
  "spruch",
  "begruendung",
  "rechtlichebeurteilung",
] as const;

const stripTrailingParenthetical = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed.endsWith(")")) {
    return trimmed;
  }
  const open = trimmed.lastIndexOf("(");
  return open > 0 ? trimmed.slice(0, open).trim() : trimmed;
};

const normalizeCourtName = (value: string): string =>
  stripTrailingParenthetical(value)
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase("de-AT");

const parseXmlDay = (value: string | undefined): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  const dmy = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/u.exec(trimmed);
  if (dmy?.[1] !== undefined && dmy[2] !== undefined && dmy[3] !== undefined) {
    return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(trimmed);
  if (iso?.[1] !== undefined && iso[2] !== undefined && iso[3] !== undefined) {
    return `${iso[1]}-${iso[2]}-${iso[3]}`;
  }
  return undefined;
};

const looksLikeRisDocketToken = (token: string): boolean => {
  if (token.includes("/")) {
    return /\d/u.test(token);
  }
  const dash = token.indexOf("-");
  if (dash <= 0 || dash >= token.length - 1) {
    return false;
  }
  return (
    /\d/u.test(token.slice(0, dash)) &&
    /\d/u.test(token.slice(dash + 1)) &&
    token.replace(/\D/gu, "").length >= 4
  );
};

const normalizeDocketTokens = (values: readonly string[]): Set<string> => {
  const tokens = new Set<string>();
  for (const value of values) {
    for (const part of value.split(/[;,\r\n()]+/u)) {
      const token = part.replace(/\s+/gu, "").toLocaleLowerCase("de-AT");
      if (token !== "" && looksLikeRisDocketToken(token)) {
        tokens.add(token);
      }
    }
  }
  return tokens;
};

const isSubsetOf = (subset: Set<string>, superset: Set<string>): boolean => {
  for (const token of subset) {
    if (!superset.has(token)) {
      return false;
    }
  }
  return true;
};

const expectedRisKind = (
  data: RisListingMetadata,
  sourceDocumentId: string,
): RisDocumentKind =>
  data.documentKind === "headnote" || /^[A-Z]+R_/u.test(sourceDocumentId)
    ? "headnote"
    : "text";

const receivedRisKind = (
  sections: RisDocumentSections,
): RisDocumentKind | "unknown" => {
  const hasHeadnote = RIS_HEADNOTE_SECTIONS.some(
    (key) => optionalString(sections[key]) !== undefined,
  );
  const hasDecisionBody = RIS_DECISION_BODY_SECTIONS.some(
    (key) => optionalString(sections[key]) !== undefined,
  );
  if (hasHeadnote && !hasDecisionBody) {
    return "headnote";
  }
  if (hasDecisionBody && !hasHeadnote) {
    return "text";
  }
  return "unknown";
};

const compareRisKind = (
  data: RisListingMetadata,
  sourceDocumentId: string,
  sections: RisDocumentSections,
): RisIdentityComparison => {
  const received = receivedRisKind(sections);
  if (received === "unknown") {
    return "missing";
  }
  return expectedRisKind(data, sourceDocumentId) === received
    ? "agrees"
    : "conflicts";
};

const compareRisCourt = (
  data: RisListingMetadata,
  sections: RisDocumentSections,
): RisIdentityComparison => {
  const xmlCourt =
    optionalString(sections["gericht"]) ?? optionalString(sections["organ"]);
  const listedCourts = [data.court, data.organ]
    .filter((value): value is string => value !== undefined)
    .map(normalizeCourtName)
    .filter((value) => value !== "");
  if (xmlCourt === undefined || listedCourts.length === 0) {
    return "missing";
  }
  const normalizedXml = normalizeCourtName(xmlCourt);
  if (normalizedXml === "") {
    return "missing";
  }
  return listedCourts.includes(normalizedXml) ? "agrees" : "conflicts";
};

const compareRisDay = (
  data: RisListingMetadata,
  sections: RisDocumentSections,
): RisIdentityComparison => {
  const xmlDay = parseXmlDay(sections["entscheidungsdatum"]);
  if (data.decisionDate === undefined || xmlDay === undefined) {
    return "missing";
  }
  return data.decisionDate === xmlDay ? "agrees" : "conflicts";
};

const compareRisDocket = (
  data: RisListingMetadata,
  sections: RisDocumentSections,
): RisDocketComparison => {
  const xmlDocket = optionalString(sections["gz"]);
  if (data.caseNumbers.length === 0 || xmlDocket === undefined) {
    return "missing";
  }
  const listedTokens = normalizeDocketTokens(data.caseNumbers);
  const xmlTokens = normalizeDocketTokens([xmlDocket]);
  if (listedTokens.size === 0 || xmlTokens.size === 0) {
    return "missing";
  }
  if (
    isSubsetOf(listedTokens, xmlTokens) ||
    isSubsetOf(xmlTokens, listedTokens)
  ) {
    return "agrees";
  }
  for (const token of listedTokens) {
    if (xmlTokens.has(token)) {
      return "partial";
    }
  }
  return "conflicts";
};

const compareRisEcli = (
  data: RisListingMetadata,
  sections: RisDocumentSections,
): RisIdentityComparison => {
  const listedEcli = data.ecli?.trim().toLocaleLowerCase("de-AT");
  const xmlEcli = optionalString(sections["ecli"])
    ?.trim()
    .toLocaleLowerCase("de-AT");
  if (
    listedEcli === undefined ||
    listedEcli === "" ||
    xmlEcli === undefined ||
    xmlEcli === ""
  ) {
    return "missing";
  }
  return listedEcli === xmlEcli ? "agrees" : "conflicts";
};

/**
 * Verify that the received RIS XML belongs to the requested listing row.
 *
 * RIS Judikatur XML files carry an empty `<metadaten />` element and no
 * `dokumentnummer`/`doknr` field or attribute in any recorded RIS XML.
 * Comparing document kind (`text` vs `headnote`) still separates decision texts
 * from `Rechtssatz` headnotes even when court, day, docket, and ECLI are
 * identical (as in VfGH).
 */
const checkRisDetailIdentity = (
  data: RisListingMetadata,
  sourceDocumentId: string,
  parseResult: ReturnType<typeof parseRisDecisionXml>,
): RisIdentityCheck => {
  if (Result.isError(parseResult)) {
    return { type: "not-a-decision" };
  }
  const parsed = parseResult.value;
  const kind = compareRisKind(data, sourceDocumentId, parsed.sections);
  const court = compareRisCourt(data, parsed.sections);
  const day = compareRisDay(data, parsed.sections);
  const ecli = compareRisEcli(data, parsed.sections);
  const rawDocket = compareRisDocket(data, parsed.sections);
  let docket: RisIdentityComparison;
  if (rawDocket === "partial") {
    docket =
      day === "agrees" && (ecli === "agrees" || court === "agrees")
        ? "agrees"
        : "conflicts";
  } else {
    docket = rawDocket;
  }

  const results = {
    kind,
    court,
    day,
    docket,
    ecli,
  } as const satisfies Record<RisIdentityField, RisIdentityComparison>;

  const hardConflicts: RisIdentityField[] = [];
  for (const field of ["kind", "day", "ecli"] as const) {
    if (results[field] === "conflicts") {
      hardConflicts.push(field);
    }
  }
  let docketSpellingDiffers = false;
  if (results.docket === "conflicts") {
    // A docket spelling difference alone does not refuse a decision when ECLI,
    // day, court, and kind all agree; it is logged as a warning.
    if (
      results.ecli === "agrees" &&
      results.day === "agrees" &&
      results.court === "agrees" &&
      results.kind === "agrees"
    ) {
      docketSpellingDiffers = true;
    } else {
      hardConflicts.push("docket");
    }
  }
  if (hardConflicts.length > 0) {
    return {
      type: "mismatch",
      fields:
        results.court === "conflicts"
          ? ["court", ...hardConflicts]
          : hardConflicts,
    };
  }
  if (results.docket !== "agrees" && results.ecli !== "agrees") {
    return {
      type: "missing-identity",
      fields: ["docket", "ecli"],
    };
  }
  if (results.court === "conflicts") {
    // A differing court name is accepted as a spelling warning only when ECLI
    // independently agrees; docket and day alone cannot outweigh another court.
    if (results.ecli !== "agrees") {
      return { type: "mismatch", fields: ["court"] };
    }
    return {
      type: "matched",
      parsed,
      courtSpellingDiffers: true,
      docketSpellingDiffers,
    };
  }
  return {
    type: "matched",
    parsed,
    courtSpellingDiffers: false,
    docketSpellingDiffers,
  };
};

type ResolvedRisIdentity =
  | {
      type: "accept";
      parsed: Extract<
        ReturnType<typeof parseRisDecisionXml>,
        { status: "ok" }
      >["value"];
    }
  | { type: "refuse"; decision: IngestionResult };

const resolveRisIdentityDecision = ({
  source,
  identity,
  item,
  documentXml,
  headnoteListing,
  parseResult,
  identityCheck,
}: {
  source: AtRisSourceDefinition;
  identity: ReturnType<typeof identityOf>;
  item: RisListingItem;
  documentXml: string;
  headnoteListing: string | undefined;
  parseResult: ReturnType<typeof parseRisDecisionXml>;
  identityCheck: RisIdentityCheck;
}): ResolvedRisIdentity => {
  const { sourceDocumentId } = identity;
  const enforcesIdentity = MEASURED_RIS_IDENTITY_SOURCES.has(source.key);
  switch (identityCheck.type) {
    case "not-a-decision":
      return {
        type: "refuse",
        decision: buildListingOnly({
          identity,
          item,
          reason: "detail-xml-unparseable",
          source,
          rawDetail: documentXml,
          headnoteListing,
        }),
      };
    case "mismatch":
    case "missing-identity": {
      const outcome = identityCheck.type;
      getIngestionDiagnosticsSink().warn(RIS_DETAIL_IDENTITY_MISMATCH, {
        adapterKey: source.key,
        sourceDocumentId,
        mismatchedFields: identityCheck.fields.join(","),
        outcome,
        mode: enforcesIdentity ? "enforce" : "report-only",
      });
      if (enforcesIdentity) {
        return {
          type: "refuse",
          decision: buildListingOnly({
            identity,
            item,
            reason: unverifiedListing(
              sourceDocumentId,
              outcome === "mismatch"
                ? DETAIL_IDENTITY.MISMATCH
                : DETAIL_IDENTITY.MISSING,
            ),
            source,
            rawDetail: documentXml,
            headnoteListing,
          }),
        };
      }
      if (Result.isError(parseResult)) {
        return panic("RIS identity finding requires a parsed XML result");
      }
      return { type: "accept", parsed: parseResult.value };
    }
    case "matched":
      if (identityCheck.courtSpellingDiffers) {
        getIngestionDiagnosticsSink().warn(RIS_DETAIL_COURT_SPELLING_DIFFERS, {
          adapterKey: source.key,
          sourceDocumentId,
          field: "court",
        });
      }
      if (identityCheck.docketSpellingDiffers) {
        getIngestionDiagnosticsSink().warn(RIS_DETAIL_DOCKET_SPELLING_DIFFERS, {
          adapterKey: source.key,
          sourceDocumentId,
          field: "docket",
        });
      }
      return { type: "accept", parsed: identityCheck.parsed };
    default:
      identityCheck satisfies never;
      return panic("Unhandled RIS identity check");
  }
};

/** The court groups the lines; a docket would only name the parties' case. */
const reportZeroHeightRows = (
  subject: {
    adapterKey: string;
    court: string;
    decisionDate: string | undefined;
  },
  { blank, kept, printed }: ZeroHeightRows,
): void => {
  if (blank > 0) {
    getIngestionDiagnosticsSink().info(RIS_ZERO_HEIGHT_ROWS_REMOVED, {
      ...subject,
      rows: blank,
    });
  }
  if (kept > 0 || printed > 0) {
    getIngestionDiagnosticsSink().warn(RIS_ZERO_HEIGHT_ROWS_KEPT, {
      ...subject,
      blank: kept,
      printed,
    });
  }
};

/** Why a row was built without its document, from what the read established. */
const documentAbsenceReason = (
  source: AtRisSourceDefinition,
  item: RisListingItem,
  sourceDocumentId: string,
  readOutcome: StoredReadOutcome | undefined,
): string => {
  if (readOutcome?.type === "absent") {
    return `detail-${readOutcome.evidence}`;
  }
  if (readOutcome?.type === "refused") {
    return `detail-http-${readOutcome.status}`;
  }
  const xmlUrl = listedDocumentUrl({
    source,
    item,
    sourceDocumentId,
    dataType: "Xml",
    extension: "xml",
  });
  return xmlUrl === undefined ? "xml-not-listed" : "detail-not-fetched";
};

/**
 * Build one decision from the payloads the publisher served for it.
 *
 * Split from the fetching above so the row a crawl writes and the row built
 * from stored payloads are the same row: everything derived — the headnotes
 * this decision's answer names, the sections, the text fields — is derived
 * here, from the parts the envelope keeps.
 */
export const assembleAtRisDecision = (
  source: AtRisSourceDefinition,
  item: RisListingItem,
  payloads: AtRisDecisionPayloads,
): IngestionResult => assembleRisDecision(source, item, payloads);

type ParsedRisDecision = Extract<
  ReturnType<typeof parseRisDecisionXml>,
  { status: "ok" }
>["value"];

/** Only what came from the document XML, never fields copied from the listing. */
const hasUndecodedParsedXml = (parsed: ParsedRisDecision): boolean =>
  hasRisReplacementCharacter([
    parsed.documentAst.blocks,
    parsed.fulltext,
    parsed.sections,
    parsed.embeddedFiles,
    parsed.unknownElements,
  ]);

/**
 * XML-derived text fields, XML-derived metadata and headnotes after
 * `plainTextIngestionResult` runs HTML entity decoding, excluding any field
 * copied from the main listing.
 */
const hasUndecodedAssembledFields = (
  source: AtRisSourceDefinition,
  sections: RisDocumentSections,
  assembled: IngestionResult,
): boolean => {
  const xmlValues = atRisStoredValues(profileOf(source), {
    branch: undefined,
    sections,
  });
  return hasRisReplacementCharacter([
    Object.values(DECISION_TEXT_FIELD).flatMap((key) =>
      xmlValues.textFields[key] === undefined
        ? []
        : [assembled.textFields[key]],
    ),
    Object.keys(xmlValues.metadataValues).map((key) => assembled.metadata[key]),
    assembled.metadata["headnotes"],
  ]);
};

type RisAssemblyOptions = AtRisDecisionPayloads & {
  /** Only a live read can ask the publisher for a fresh copy. */
  readonly onUndecodedDocument?: () => IngestionResult;
};

const assembleRisDecision = (
  source: AtRisSourceDefinition,
  item: RisListingItem,
  {
    documentXml,
    headnoteListing,
    headnotesReadOutcome,
    readOutcome,
    onUndecodedDocument,
  }: RisAssemblyOptions,
): IngestionResult => {
  const identity = identityOf(source, item);
  const { sourceDocumentId, sourceDocumentIdRepairAliases } = identity;
  const data = readDecisionMetadata(source, item);
  if (
    identity.type === "quarantine" ||
    data.caseNumber === undefined ||
    data.court === undefined
  ) {
    return buildListingOnly({
      identity,
      item,
      reason:
        identity.type === "quarantine"
          ? "publisher-id-unavailable"
          : "listing-metadata-incomplete",
      source,
      rawDetail: documentXml,
      headnoteListing,
    });
  }
  if (documentXml === undefined) {
    return buildListingOnly({
      identity,
      item,
      reason: documentAbsenceReason(
        source,
        item,
        sourceDocumentId,
        readOutcome,
      ),
      source,
      headnoteListing,
      readOutcome,
    });
  }

  const parseResult = parseRisDecisionXml({
    sourceDocumentId,
    caseNumber: data.caseNumber,
    ecli: data.ecli,
    court: data.court,
    decisionDate: data.decisionDate,
    decisionType: data.decisionType,
    sourceUrl: data.sourceUrl,
    xml: documentXml,
  });
  if (
    onUndecodedDocument !== undefined &&
    parseResult.isOk() &&
    hasUndecodedParsedXml(parseResult.value)
  ) {
    return onUndecodedDocument();
  }
  const resolved = resolveRisIdentityDecision({
    source,
    identity,
    item,
    documentXml,
    headnoteListing,
    parseResult,
    identityCheck: checkRisDetailIdentity(data, sourceDocumentId, parseResult),
  });
  if (resolved.type === "refuse") {
    return resolved.decision;
  }
  const { parsed } = resolved;
  if (parsed.unknownElements.length > 0) {
    getIngestionDiagnosticsSink().warn(RIS_UNKNOWN_ELEMENT, {
      adapterKey: source.key,
      caseNumber: data.caseNumber,
      elements: parsed.unknownElements.join(","),
    });
  }
  if (parsed.unnamedMarginNumbers !== undefined) {
    getIngestionDiagnosticsSink().warn(RIS_MARGIN_NUMBERS_UNNAMED, {
      adapterKey: source.key,
      caseNumber: data.caseNumber,
      reason: parsed.unnamedMarginNumbers.reason,
      paragraphs: parsed.unnamedMarginNumbers.paragraphs,
    });
  }
  reportZeroHeightRows(
    {
      adapterKey: source.key,
      court: data.court,
      decisionDate: data.decisionDate,
    },
    parsed.zeroHeightRows,
  );

  const embeddedFiles = embeddedFilesNotHeld(
    data.documentParts,
    parsed.embeddedFiles,
  );
  if (embeddedFiles !== undefined) {
    getIngestionDiagnosticsSink().warn(RIS_EMBEDDED_FILES_NOT_HELD, {
      adapterKey: source.key,
      caseNumber: data.caseNumber,
      markers: embeddedFiles.markers,
      files: embeddedFiles.files.length,
    });
  }

  if (parsed.textFidelity !== undefined) {
    getIngestionDiagnosticsSink().error(AST_CONTENT_LOST, {
      parser: source.key,
      caseNumber: data.caseNumber,
      language: LANGUAGE,
      url: data.sourceUrl,
      codes: "TEXT_FIDELITY_MISMATCH",
      fidelity: parsed.textFidelity.status,
      missingChars: parsed.textFidelity.missingChars,
      extraChars: parsed.textFidelity.extraChars,
      firstDifferenceAt: parsed.textFidelity.firstDifferenceAt,
    });
    return buildListingOnly({
      identity,
      item,
      reason: "text-fidelity-mismatch",
      source,
      rawDetail: documentXml,
      headnoteListing,
    });
  }

  const raw = storedRaw({ item, documentXml, headnoteListing });
  const assembled = plainTextIngestionResult(
    {
      sourceDocumentId,
      sourceDocumentIdRepairAliases,
      caseNumber: data.caseNumber,
      ecli: data.ecli,
      court: data.court,
      country: ADAPTER_MANIFESTS[source.key].country,
      language: LANGUAGE,
      decisionDate: data.decisionDate,
      decisionType: data.decisionType,
      fulltext: parsed.fulltext,
      sourceUrl: data.sourceUrl,
      documentUrl: listedDocumentUrl({
        source,
        item,
        sourceDocumentId,
        dataType: "Html",
        extension: "html",
      }),
      textFields: decisionTextFields(source, data, parsed.sections),
      metadata: checkedDecisionMetadata(
        {
          ...decisionMetadata(source, data, parsed.sections),
          sourceAttribution: publisherCredit("ris", { type: "adapted" }),
          headnotes: headnotesOf(source, headnoteListing, sourceDocumentId),
          ...(headnotesReadOutcome === undefined
            ? {}
            : { headnotesReadOutcome }),
          ...(embeddedFiles === undefined ? {} : { embeddedFiles }),
        },
        AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
      ),
      rawHash: hashContent(raw.sourceRaw),
      documentAst: parsed.documentAst,
      sections: sectionsFromAst(parsed.documentAst.blocks),
      parserVersion: PARSER_VERSIONS[source.key],
      ...raw,
    },
    AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  );
  if (
    onUndecodedDocument !== undefined &&
    hasUndecodedAssembledFields(source, parsed.sections, assembled)
  ) {
    return onUndecodedDocument();
  }
  return assembled;
};

type FetchListingOptions = {
  cursor: string | null;
  dependencies: AtRisDependencies;
  page: number;
  source: AtRisSourceDefinition;
  signal?: AbortSignal | undefined;
  slice?: string | undefined;
  courtFilter?: string | undefined;
};

const ARCHIVE_CENSUS_FAILURE = {
  MISSING_DATE: "missing-publisher-date",
  LATER_DATE: "unexpected-publisher-date-after-closure",
} as const;

type ArchiveCensusFailure =
  (typeof ARCHIVE_CENSUS_FAILURE)[keyof typeof ARCHIVE_CENSUS_FAILURE];

/** A failed census never invalidates the other decisions on a listing. */
type RisListingFetch = RisListingPage & {
  url: string;
  censusFailure: ArchiveCensusFailure | undefined;
};

const fetchListing = async ({
  cursor,
  dependencies,
  page,
  source,
  signal,
  slice,
  courtFilter,
}: FetchListingOptions): Promise<RisListingFetch> => {
  const url = listingQuery(source, slice, page, courtFilter);
  const outcome = await dependencies.readText(url, {
    headers: { Accept: "application/json" },
    fetchStage: "listing",
    adapterKey: source.key,
    retryPolicy: "publisher-backoff",
    signal,
    timeoutMs: ADAPTER_TIMEOUT.LIST,
    refusalScope: "source",
  });
  if (outcome.type !== "present") {
    throw unreadPublisherError({
      outcome,
      message: "RIS listing request failed",
      adapterKey: source.key,
      cursor,
    });
  }
  const context = {
    adapterKey: source.key,
    cursor,
    refusalScope: "source",
  } as const;
  const checked = readPublisherTextPage<RisListingPage>({
    ...context,
    ...outcome.response,
    body: outcome.value,
    inspect: (body) =>
      inspectPublisherJson(body, (json) => {
        const parsed = parseListingPage(json);
        return parsed?.pageNumber === page && parsed.pageSize === PAGE_SIZE
          ? parsed
          : undefined;
      }),
    isEmpty: (listing) => listing.items.length === 0,
  });
  const settled = await settleCheckedPublisherPage(checked, context);
  if (settled.isErr()) {
    throw settled.error;
  }
  let censusFailure: ArchiveCensusFailure | undefined;
  const { archive } = source;
  if (
    archive?.census !== undefined &&
    (slice === undefined || slice === archive.lastSlice)
  ) {
    for (const item of settled.value.items) {
      const { decisionDate: publisherDate } = readDecisionMetadata(
        source,
        item,
      );
      if (
        publisherDate !== undefined &&
        publisherDate.slice(0, 7) <= archive.lastSlice
      ) {
        continue;
      }
      const sourceDocumentId = sourceDocumentIdOf(item);
      const discrepancy = archive.census.discrepancies.find(
        (entry) =>
          entry.sourceDocumentId === sourceDocumentId &&
          entry.publisherDate === publisherDate,
      );
      if (discrepancy !== undefined) {
        getIngestionDiagnosticsSink().warn("case_law.ris.archive_discrepancy", {
          adapterKey: source.key,
          ...discrepancy,
        });
        continue;
      }
      const type =
        publisherDate === undefined
          ? ARCHIVE_CENSUS_FAILURE.MISSING_DATE
          : ARCHIVE_CENSUS_FAILURE.LATER_DATE;
      censusFailure ??= type;
      getIngestionDiagnosticsSink().warn("case_law.ris.archive_discrepancy", {
        adapterKey: source.key,
        type,
        sourceDocumentId: sourceDocumentId ?? null,
        publisherDate: publisherDate ?? null,
        lastSlice: archive.lastSlice,
      });
    }
  }
  return { ...settled.value, url, censusFailure };
};

const nextSliceCursor = (
  source: AtRisSourceDefinition,
  slice: string,
  now: Date,
): CrawlCursor => {
  const current = tipSlice(source, now);
  const candidate = atRisNextMonth(slice);
  return {
    ...cursorForSlice(current),
    slice: candidate !== null && candidate <= current ? candidate : current,
  };
};

const restartSliceCursor = (slice: string): CrawlCursor => ({
  ...cursorForSlice(slice),
});

const listReconciliationSlicePage = async (
  source: AtRisSourceDefinition,
  dependencies: AtRisDependencies,
  { slice, page, signal }: ReconciliationSlicePageOptions,
): Promise<ReconciliationSlicePage> => {
  if (
    monthParts(slice) === undefined ||
    slice < source.firstSlice ||
    slice > tipSlice(source, dependencies.now()) ||
    !Number.isSafeInteger(page) ||
    page < 0
  ) {
    throw new AdapterFetchError({
      message: `Invalid RIS reconciliation page: ${slice}/${page}`,
      adapterKey: source.key,
      cursor: slice,
    });
  }
  await dependencies.sleep(REQUEST_INTERVAL_MS);
  const listing = await fetchListing({
    cursor: `reconciliation:${slice}:${page}`,
    dependencies,
    page: page + 1,
    source,
    signal,
    slice,
  });
  const totalPages =
    listing.total === 0 ? 0 : Math.ceil(listing.total / PAGE_SIZE);
  if (totalPages > MAX_SLICE_PAGES) {
    throw new AdapterFetchError({
      message: `RIS reconciliation slice exceeds ${MAX_SLICE_PAGES} pages`,
      adapterKey: source.key,
      cursor: slice,
    });
  }
  return {
    items: listing.items
      .filter((item) => !isExcludedItem(source, item))
      .map((item) => ({
        identity: {
          type: "document",
          sourceDocumentId: identityOf(source, item).sourceDocumentId,
        },
        payload: item,
      })),
    totalPages,
    publisherCount: source.excludeForeignCourts ? undefined : listing.total,
  };
};

const buildReconciliationDecision = async (
  source: AtRisSourceDefinition,
  dependencies: AtRisDependencies,
  payload: unknown,
  signal?: AbortSignal,
): Promise<ReconciliationBuildOutcome> => {
  if (
    !isRecord(payload) ||
    nestedRecord(payload, "Data", "Metadaten") === undefined
  ) {
    return { type: "unkeyable" };
  }
  const identity = identityOf(source, payload);
  if (identity.type === "quarantine") {
    return { type: "detail-unavailable" };
  }
  const decision = await buildDecision({
    cursor: null,
    dependencies,
    item: payload,
    signal,
    source,
  });
  if (decision.isListingOnly !== true) {
    return { type: "built", decision };
  }
  const detailStatus = decision.metadata["detailStatus"];
  if (
    detailStatus === "xml-not-listed" ||
    detailStatus === "detail-http-404" ||
    detailStatus === "detail-http-410"
  ) {
    return { type: "detail-unavailable" };
  }
  if (typeof detailStatus !== "string") {
    return panic("RIS listing-only decision has no detail status");
  }
  const readOutcome = decision.metadata[READ_OUTCOME_METADATA_KEY];
  throw isReadRefusal(readOutcome)
    ? unreadPublisherError({
        outcome: readOutcome,
        message: "RIS reconciliation could not build detail",
        adapterKey: source.key,
        cursor: null,
      })
    : new AdapterFetchError({
        message: `RIS reconciliation could not build detail: ${detailStatus}`,
        adapterKey: source.key,
        cursor: null,
      });
};

/** The absence or refusal a stored row states for a read, as the fetch passes it. */
const storedReadOutcomeOf = (value: unknown): StoredReadOutcome | undefined =>
  isStoredReadAbsence(value) || isReadRefusal(value) ? value : undefined;

const risStoredListingIdentity = (
  source: AtRisSourceDefinition,
  listing: RisListingItem,
): string | undefined => {
  const metadata = nestedRecord(listing, "Data", "Metadaten");
  if (metadata === undefined) {
    return undefined;
  }
  const application = optionalString(
    asRecord(metadata["Technisch"])?.["Applikation"],
  );
  if (application !== undefined && application !== source.application) {
    return undefined;
  }
  return identityOf(source, listing).sourceDocumentId;
};

/**
 * Re-parse a stored RIS envelope into the decision this adapter builds today,
 * through the same {@link assembleAtRisDecision} the fetch uses and without
 * contacting the publisher.
 */
const reparseAtRisStoredRaw = (
  source: AtRisSourceDefinition,
  stored: StoredRawReparseInput,
): StoredRawReparseOutcome => {
  const read = readStoredRawListing({
    stored,
    part: AT_RIS_PART.LISTING,
    identityOf: (listing) => risStoredListingIdentity(source, listing),
  });
  if (read.type === "rejected") {
    return read;
  }
  if (isExcludedItem(source, read.listing)) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      detail: `the stored RIS listing belongs to an excluded foreign organ for ${source.key}`,
    };
  }
  const documentXml = read.parts[AT_RIS_PART.DOCUMENT_XML];
  const headnoteListing = read.parts[AT_RIS_PART.HEADNOTE_LISTING];
  if (documentXml === undefined) {
    const result = assembleAtRisDecision(source, read.listing, {
      headnoteListing,
      readOutcome: storedReadOutcomeOf(
        stored.metadata[READ_OUTCOME_METADATA_KEY],
      ),
    });
    return {
      type: "parsed",
      result: replayUnavailableListing(result, stored, { hasDocument: false }),
    };
  }
  if (documentXml.length < MIN_DOCUMENT_LENGTH) {
    return {
      type: "parsed",
      result: shortDocumentListing(source, read.listing, documentXml),
    };
  }
  return {
    type: "parsed",
    result: assembleAtRisDecision(source, read.listing, {
      documentXml,
      headnoteListing,
      headnotesReadOutcome: storedReadOutcomeOf(
        stored.metadata["headnotesReadOutcome"],
      ),
    }),
  };
};

type AtRisSourceAdapter<TKey extends AtRisAdapterKey> = SourceAdapter & {
  readonly key: TKey;
};

/**
 * No `result.judges`: none of the eleven applications states who sat. The
 * schema has no bench element, and the document prints the deciding body and
 * — for one application — an opening paragraph naming the panel in prose,
 * which is a passage to read rather than a roster the publisher stated.
 */
const createAdapter = <const TKey extends AtRisAdapterKey>(
  source: AtRisSourceDefinition & { readonly key: TKey },
  dependencies: AtRisDependencies,
): AtRisSourceAdapter<TKey> =>
  defineSourceAdapter({
    documentStage: "inline",
    key: source.key,
    sourceSurfaces: atRisSourceSurfaces(source.key),
    sourceFields: atRisFieldInventory(profileOf(source)),
    language: LANGUAGE,
    minRequestIntervalMs: REQUEST_INTERVAL_MS,
    pageTimeoutMs: PAGE_TIMEOUT_MS,
    maxCycleMs: CYCLE_TIMEOUT_MS,
    maxSyncPages: 1,
    reparseStoredRaw: (stored) => reparseAtRisStoredRaw(source, stored),

    reconciliation: {
      // Decision metadata and document references describe the item, without search result coordinates.
      heldRequiresDetail: true,
      revisionOf: (payload) =>
        isRecord(payload)
          ? {
              metadata: nestedRecord(payload, "Data", "Metadaten"),
              documents: nestedRecord(payload, "Data", "Dokumentliste"),
            }
          : null,
      firstSlice: source.firstSlice,
      sliceOf: (now) => tipSlice(source, now),
      nextSlice: (slice) => {
        const next = atRisNextMonth(slice);
        return next !== null && next <= tipSlice(source, dependencies.now())
          ? next
          : null;
      },
      previousSlice: (slice) => previousMonth(source.firstSlice, slice),
      // The engine's legacy field counts opaque slices; RIS slices are months.
      tipWindowDays: TIP_WINDOW_MONTHS,
      listSlicePage: async (options) =>
        await listReconciliationSlicePage(source, dependencies, options),
      buildDecision: async (payload, signal) =>
        await buildReconciliationDecision(
          source,
          dependencies,
          payload,
          signal,
        ),
    },

    // Hits covers the listing. Only the first descending page (up to
    // PAGE_SIZE rows) is sampled for closed-archive date discrepancies.
    async getTotalCount(signal) {
      try {
        const all = await fetchListing({
          cursor: null,
          dependencies,
          page: 1,
          signal,
          source,
        });
        if (all.censusFailure !== undefined) {
          return sourceTotalProbeFailed(all.censusFailure, null);
        }
        if (!source.excludeForeignCourts) {
          return sourceTotalRead(all.total);
        }
        await dependencies.sleep(REQUEST_INTERVAL_MS);
        const excluded = await fetchListing({
          cursor: null,
          courtFilter: "AUSL",
          dependencies,
          page: 1,
          signal,
          source,
        });
        return excluded.total <= all.total
          ? sourceTotalRead(all.total - excluded.total)
          : sourceTotalProbeFailed(
              SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
              null,
            );
      } catch (error) {
        return sourceTotalProbeFailed(errorTag(error), error);
      }
    },

    fetchPage: async (cursor, _config, signal) =>
      await Result.tryPromise({
        try: async () => {
          const state = decodeCursor(cursor, dependencies.now(), source);
          if (state === undefined) {
            throw new AdapterFetchError({
              message: `Invalid RIS cursor: ${cursor ?? "(none)"}`,
              adapterKey: source.key,
              cursor,
            });
          }
          const page = await fetchListing({
            cursor,
            dependencies,
            page: state.page,
            signal,
            slice: state.slice,
            source,
          });
          const expectedTotal = state.total ?? page.total;
          if (page.total !== expectedTotal) {
            return {
              decisions: [],
              publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              nextCursor: encodeCursor(restartSliceCursor(state.slice)),
            };
          }
          if (page.total === 0) {
            const next = nextSliceCursor(
              source,
              state.slice,
              dependencies.now(),
            );
            return {
              decisions: [],
              publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              nextCursor: encodeCursor(next),
            };
          }

          const totalPages = Math.ceil(page.total / PAGE_SIZE);
          if (totalPages > MAX_SLICE_PAGES) {
            throw new AdapterFetchError({
              message: `RIS crawl slice exceeds ${MAX_SLICE_PAGES} pages`,
              adapterKey: source.key,
              cursor,
            });
          }
          if (state.page > totalPages) {
            throw new AdapterFetchError({
              message: "RIS cursor points past the publisher's last page",
              adapterKey: source.key,
              cursor,
            });
          }
          const digest = itemDigest(source, state.digest, page.items);
          const foreignOnPage = page.items.filter((item) =>
            isExcludedItem(source, item),
          ).length;
          const foreign = state.foreign + foreignOnPage;

          if (state.phase === CURSOR_PHASE.VERIFY) {
            if (state.page < totalPages) {
              return {
                decisions: [],
                publisherRequest: PUBLISHER_REQUEST.ANSWERED,
                nextCursor: encodeCursor({
                  ...state,
                  page: state.page + 1,
                  digest,
                  foreign,
                  total: expectedTotal,
                }),
              };
            }
            if (
              digest !== state.expectedDigest ||
              foreign !== state.expectedForeign
            ) {
              return {
                decisions: [],
                publisherRequest: PUBLISHER_REQUEST.ANSWERED,
                nextCursor: encodeCursor(restartSliceCursor(state.slice)),
              };
            }
            const next = nextSliceCursor(
              source,
              state.slice,
              dependencies.now(),
            );
            return {
              decisions: [],
              publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              nextCursor: encodeCursor(next),
            };
          }

          const decisions: IngestionResult[] = [];
          const unreadItems: UnreadListedItem[] = [];
          const itemBuildFailures: ItemBuildFailure[] = [];
          for (const item of page.items.filter(
            (candidate) => !isExcludedItem(source, candidate),
          )) {
            const before = unreadItems.length;
            const outcome = await buildPlainTextItem({
              adapterKey: source.key,

              rawListing: JSON.stringify(item),
              decisionOf: (decision) => decision,
              build: async () =>
                await buildDecision({
                  cursor,
                  dependencies,
                  item,
                  signal,
                  source,
                  unreadItems,
                }),
            });
            signal?.throwIfAborted();
            if (unreadItems.length > before) {
              continue;
            }
            switch (outcome.type) {
              case "built": {
                decisions.push(crawlDecision(outcome.value, state.slice));
                break;
              }
              case "item_build_failed":
                itemBuildFailures.push({
                  kind: ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED,
                  reference: outcome.decision.sourceDocumentId ?? null,
                });
                decisions.push(outcome.decision);
                break;
              default:
                outcome satisfies never;
                panic(`Unhandled RIS item outcome: ${String(outcome)}`);
            }
          }
          const collected =
            state.collected + decisions.length + unreadItems.length;
          const unread = unreadItems.length === 0 ? {} : { unreadItems };
          if (state.page < totalPages) {
            return {
              decisions,
              ...unread,
              itemBuildFailures,
              publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              nextCursor: encodeCursor({
                ...state,
                page: state.page + 1,
                digest,
                foreign,
                collected,
                total: expectedTotal,
              }),
              sourceUrl: page.url,
            };
          }
          if (collected !== expectedTotal - foreign) {
            return {
              decisions: [],
              publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              nextCursor: encodeCursor(restartSliceCursor(state.slice)),
            };
          }
          return {
            decisions,
            ...unread,
            itemBuildFailures,
            publisherRequest: PUBLISHER_REQUEST.ANSWERED,
            nextCursor: encodeCursor({
              slice: state.slice,
              phase: CURSOR_PHASE.VERIFY,
              page: 1,
              digest: START_DIGEST,
              foreign: 0,
              collected,
              total: expectedTotal,
              expectedDigest: digest,
              expectedForeign: foreign,
            }),
            sourceUrl: page.url,
          };
        },
        catch: adapterCatch(source.key, cursor),
      }),
  });

export const createAtCourtsAdapter = (
  dependencies: Partial<AtRisDependencies> = {},
): AtRisSourceAdapter<typeof ADAPTER_KEYS.AT_COURTS> =>
  createAdapter(AT_COURTS_SOURCE, { ...DEFAULT_DEPENDENCIES, ...dependencies });

export const createAtRisSourceAdapter = <const TKey extends AtRisAdapterKey>(
  source: AtRisSourceDefinition & { readonly key: TKey },
  dependencies: Partial<AtRisDependencies> = {},
): AtRisSourceAdapter<TKey> =>
  createAdapter(source, { ...DEFAULT_DEPENDENCIES, ...dependencies });

export const atCourtsAdapter = createAtCourtsAdapter();
