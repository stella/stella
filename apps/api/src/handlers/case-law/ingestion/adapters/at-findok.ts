// parser-output-unchanged: The crawl consumes a transient identity reason. Listing metadata and parsed documents stay unchanged.
// parser-output-unchanged: the adapter definition is imported from its own module; parsed output is unchanged.
// parser-output-unchanged: [at-findok] Crawl failures carry the manifest slice. The decision and its replay are unchanged.
// parser-output-unchanged: [at-findok] a failed source total keeps the refusal behind it; no decision it builds changes.
// parser-output-unchanged: Item build failures are reported as typed per-item records; parsed decisions are unchanged.
// parser-output-unchanged: Manifest and archive readers retain their accepted inputs and reject non-data responses before parsing.
// parser-output-unchanged: Archive classification leaves the same XML entry in use for accepted documents.
// parser-output-unchanged: [at-findok] extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: diagnostics and pure helper imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: jurisdiction parser imports moved to @stll/case-law-parsers.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: sections-from-ast moved verbatim to @stll/legal-ast without behavior changes.
// parser-output-unchanged: [at-findok] migrated publisher transport to readAtFindok/readPublisher; served response parsing is unchanged.
// parser-output-unchanged: source-fields-at: Inventory targets describe already retained source values without changing parsed decisions.
// parser-output-unchanged: source-exclusion-contract: Publisher schemas, raw retention and coverage checks do not change parsed decision projections.
// parser-output-unchanged: a page states whether the publisher was asked; parsed decision output is unchanged.
// parser-output-unchanged: fetch-stage telemetry and document-stage metadata only; parser decision fields are unchanged.
// parser-output-unchanged: Reconciliation revision projections classify listing inputs without changing parsed decision output.
// parser-output-unchanged: imports ingestion bindings directly from their existing owner.
import { panic, Result, TaggedError } from "better-result";

import {
  FINDOK_MEMBER_FAILURE_PART,
  FINDOK_SEGMENT_TEXT,
} from "@stll/api-contract/case-law-findok-fields";
import { buildPlainTextItem } from "@stll/case-law-adapters/item-build";
import {
  checkPublisherPageRefusalHeader,
  readPublisherBytesPage,
  settleCheckedPublisherPage,
  validatePublisherPage,
} from "@stll/case-law-adapters/publisher-page";
import {
  releaseRejectedPublisherBody,
  unreadPublisherError,
} from "@stll/case-law-adapters/publisher-read";
import { requireCheckedPublisherPage } from "@stll/case-law-adapters/retry";
import { adapterCatch } from "@stll/case-law-adapters/utils";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  ADAPTER_TIMEOUT,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  EMPTY_AST,
  encodeSourceRawEnvelope,
  excludedSourceSurface,
  isPersistableSourceDocumentId,
  PUBLISHER_REQUEST,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  sourceTotalListed,
  sourceTotalRefusalOf,
  storedSourceSurface,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  RawIngestionResult,
  ReconciliationBuildOutcome,
  ReconciliationSlicePage,
  ReconciliationSlicePageOptions,
  SourceAdapter,
  SourceFieldDisposition,
  SourceRawParts,
  SourceSurfaceCensus,
  SourceSurfaceDisposition,
  SyncPage,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  crawlDecision,
  DETAIL_IDENTITY,
  ITEM_BUILD_FAILURE_KIND,
  unverifiedListing,
} from "@stll/case-law-ingestion-core/item-build-failure";
import type { ItemBuildFailure } from "@stll/case-law-ingestion-core/item-build-failure";
import {
  isHeldRefusalDueForCanary,
  orderedDocumentFailure,
  type OrderedDocumentHold,
  type OrderedDocumentHoldState,
  orderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import { toPlainTextMetadataObject } from "@stll/case-law-ingestion-core/plain-text";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import {
  listFindokDocumentFields,
  parseFindokFiscalEntry,
  parseFindokHeadnoteXml,
  readFindokDecisionEntry,
} from "@stll/case-law-parsers/at-findok";
import { AST_CONTENT_LOST } from "@stll/case-law-parsers/validate-ast";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";
// parser-output-unchanged: SHA-256 ownership changes preserve input bytes, serialization and update order, so stored hashes and parser output remain identical.
import { sha256Hex as hashContent } from "@stll/sha256/bun";
import { parsePlainDate, Temporal } from "@stll/time";
import { isUuid } from "@stll/uuid-codec";

import {
  FINDOK_REQUEST_INTERVAL_MS,
  readAtFindok,
} from "@/api/handlers/case-law/ingestion/adapters/at-findok-throttle";
import {
  absentDecisionTextFields,
  absentTextField,
  checkedDecisionMetadata,
  presentTextField,
  sourceTextField,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import type { DecisionTextFields } from "@/api/lib/case-law/decision-text";
import { toPlainText } from "@/api/lib/case-law/plain-text";
import { DocxArchiveError, loadDocxArchive } from "@/api/lib/docx-archive";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import { OBSERVATION_DETAIL } from "@/api/lib/legal-search/partial-observation-sql";
import { isRecord } from "@/api/lib/type-guards";

import { findokAttribution } from "./at-findok-attribution";

// Validation can turn any input into a listing-only quarantine.
const attributedDecision = (raw: RawIngestionResult): IngestionResult => {
  const decision = plainTextIngestionResult(raw);
  const credit = findokAttribution({
    sourceDocumentId:
      decision.sourceDocumentId ??
      panic("Fiscal decision has no publisher identity"),
    isListingOnly: decision.isListingOnly,
  });
  return {
    ...decision,
    metadata: {
      ...decision.metadata,
      sourceAttribution: toPlainTextMetadataObject(credit).unwrap(
        "Findok credits contain only plain-text publisher and licence data",
      ),
    },
  };
};

const FINDOK_ORIGIN = "https://findok.bmf.gv.at";
const IWG_ROOT = `${FINDOK_ORIGIN}/findok/iwg`;
const LANGUAGE = "de";
const CRAWL_PAGE_SIZE = 10;
const RECONCILIATION_PAGE_SIZE = 100;
const MANIFEST_CACHE_MS = 15 * 60_000;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
// Each member is attempted exactly once. Reserve both allowances even if
// the first checksum fails after inflating its entire entry.
const XML_MEMBER_BYTES = 12 * 1024 * 1024;
const FISCAL_ARCHIVE_WORK_BYTES = 2 * XML_MEMBER_BYTES;
const START_DIGEST = "start";
const QUARANTINE_ID_PREFIX = "findok-quarantine:";
const SOURCE_FIRST_YEAR = Number.parseInt(
  ADAPTER_MANIFESTS[ADAPTER_KEYS.AT_FINDOK].dateRange.fromInclusive.slice(0, 4),
  10,
);

/** The envelope part each payload of a decision is stored under. */
const FINDOK_PART = {
  LISTING: "listing",
  DOCUMENT_XML: "document-xml",
  HEADNOTE_XML: "headnote-xml",
} as const;

const COLLECTIONS = {
  bfg: {
    authority: "BFG",
    firstYear: 2014,
    manifestUrl: `${IWG_ROOT}/bestandsliste-bfg.gz`,
  },
  ufs: {
    authority: "UFS",
    firstYear: SOURCE_FIRST_YEAR,
    lastYear: 2013,
    manifestUrl: `${IWG_ROOT}/bestandsliste-ufs.gz`,
  },
} as const;

type FindokCollection = keyof typeof COLLECTIONS;

type FindokDocumentItem = {
  type: "document";
  appdat: string;
  behoerde: string;
  dokumentId: string;
  dokumenttyp: string;
  gueltig: boolean;
  gueltigAb: string | undefined;
  gz: string;
  inFindokSeitDate: string | undefined;
  pathPdf: string;
  pathZip: string;
  raw: Record<string, unknown>;
  sourceDocumentIdRepairAliases: readonly string[] | undefined;
  stammNr: number;
  titel: string | undefined;
};

type FindokQuarantinedItem = {
  type: "quarantine";
  dokumentId: string;
  raw: unknown;
  year: number;
  reason: "invalid-listing-member" | "duplicate-document-id";
};

type FindokManifestItem = FindokDocumentItem | FindokQuarantinedItem;

type FindokManifest = {
  collection: FindokCollection;
  generatedAt: string;
  items: FindokManifestItem[];
  snapshotId: string;
};

type FindokListingPayload = {
  collection: FindokCollection;
  item: FindokManifestItem;
};

const CURSOR_PHASE = {
  COLLECT: "collect",
  VERIFY: "verify",
} as const;

type CrawlCursorBase = {
  collected: number;
  digest: string;
  page: number;
  slice: string;
  snapshotId: string | null;
  total: number | null;
};

type CrawlCursor =
  | (CrawlCursorBase & {
      expectedDigest: null;
      phase: typeof CURSOR_PHASE.COLLECT;
      offset?: number;
    })
  | (CrawlCursorBase & {
      expectedDigest: string;
      phase: typeof CURSOR_PHASE.VERIFY;
    });

export type AtFindokDependencies = {
  now: () => Date;
  request: typeof readAtFindok;
  sleep: (ms: number) => Promise<void>;
};

const DEFAULT_DEPENDENCIES: AtFindokDependencies = {
  now: () => new Date(),
  request: readAtFindok,
  sleep: Bun.sleep,
};

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

const parseDate = (value: string): string | undefined => {
  const match = /^(?<day>\d{2})\.(?<month>\d{2})\.(?<year>\d{4})$/u.exec(value);
  const year = Number(match?.groups?.["year"]);
  const month = Number(match?.groups?.["month"]);
  const day = Number(match?.groups?.["day"]);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    return undefined;
  }
  return parsePlainDate(
    `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
  )?.toString();
};

const manifestItem = (value: unknown): FindokDocumentItem | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const stammNr = value["stammNr"];
  const gueltig = value["gueltig"];
  const item = {
    stammNr,
    pathZip: optionalString(value["pathZip"]),
    pathPdf: optionalString(value["pathPdf"]),
    dokumenttyp: optionalString(value["dokumenttyp"]),
    behoerde: optionalString(value["behoerde"]),
    appdat: optionalString(value["appdat"]),
    gz: optionalString(value["gz"]),
    titel: optionalString(value["titel"]),
    inFindokSeitDate: optionalString(value["inFindokSeitDate"]),
    gueltigAb: optionalString(value["gueltigAb"]),
    gueltig,
    dokumentId: optionalString(value["dokumentId"]),
  };
  if (
    typeof stammNr !== "number" ||
    !Number.isSafeInteger(stammNr) ||
    stammNr < 1 ||
    typeof gueltig !== "boolean" ||
    item.pathZip === undefined ||
    item.pathPdf === undefined ||
    item.dokumenttyp === undefined ||
    item.behoerde === undefined ||
    item.appdat === undefined ||
    parseDate(item.appdat) === undefined ||
    item.gz === undefined
  ) {
    return undefined;
  }
  // parser-output-unchanged: split and static regex validate identical archive/PDF path format
  const stem = String(stammNr);
  const zipParts = item.pathZip.split("/");
  const pdfParts = item.pathPdf.split("/");
  if (
    zipParts.length !== 3 ||
    pdfParts.length !== 3 ||
    !/^\d{1,3}$/u.test(zipParts[0] ?? "") ||
    !/^\d{1,3}$/u.test(pdfParts[0] ?? "") ||
    zipParts[1] !== stem ||
    zipParts[2] !== `${stem}.zip` ||
    pdfParts[1] !== stem ||
    pdfParts[2] !== `${stem}.1.pdf`
  ) {
    return undefined;
  }
  const quarantineId = `${QUARANTINE_ID_PREFIX}${hashContent(
    JSON.stringify({
      appdat: item.appdat,
      behoerde: item.behoerde,
      dokumenttyp: item.dokumenttyp,
      gz: item.gz,
      pathPdf: item.pathPdf,
      pathZip: item.pathZip,
      stammNr,
    }),
  )}`;
  const publisherId =
    item.dokumentId !== undefined &&
    !item.dokumentId.startsWith(QUARANTINE_ID_PREFIX) &&
    isUuid(item.dokumentId) &&
    isPersistableSourceDocumentId(item.dokumentId)
      ? item.dokumentId
      : undefined;
  return {
    type: "document",
    appdat: item.appdat,
    behoerde: item.behoerde,
    dokumentId: publisherId ?? quarantineId,
    dokumenttyp: item.dokumenttyp,
    gueltig,
    gueltigAb: item.gueltigAb,
    gz: item.gz,
    inFindokSeitDate: item.inFindokSeitDate,
    pathPdf: item.pathPdf,
    pathZip: item.pathZip,
    raw: value,
    sourceDocumentIdRepairAliases:
      publisherId === undefined ? undefined : [quarantineId],
    stammNr,
    titel: item.titel,
  };
};

/** A Findok response that does not have the shape the crawl reads. */
class FindokResponseError extends TaggedError("FindokResponseError")<{
  message: string;
}> {}

const readStreamBounded = async (
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new FindokResponseError({
        message: `Findok response exceeded ${maxBytes} bytes`,
      });
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const decompressGzipIfNeeded = async (
  bytes: Uint8Array,
): Promise<Uint8Array> => {
  if (bytes.at(0) !== 0x1f || bytes.at(1) !== 0x8b) {
    return bytes;
  }
  return await readStreamBounded(
    new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
    MAX_MANIFEST_BYTES,
  );
};

const isInactiveManifestRow = (row: unknown): boolean =>
  isRecord(row) && row["gueltig"] === false;

export const parseFindokManifest = (
  collection: FindokCollection,
  text: string,
): FindokManifest => {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || !Array.isArray(value["data"])) {
    throw new FindokResponseError({
      message: "Findok manifest has an invalid envelope",
    });
  }
  const generatedAt = optionalString(value["generierungsdatum"]);
  if (generatedAt === undefined) {
    throw new FindokResponseError({
      message: "Findok manifest has no generation timestamp",
    });
  }
  const generatedDate = parseDate(generatedAt.slice(0, 10));
  if (generatedDate === undefined) {
    throw new FindokResponseError({
      message: "Findok manifest has an invalid generation timestamp",
    });
  }
  const items: FindokManifestItem[] = [];
  const identities = new Set<string>();
  // The manifest's rows are publisher data: keep them unknown until checked.
  const rows: unknown[] = value["data"];
  for (const raw of rows) {
    // Rows the publisher explicitly marks invalid are outside its active
    // inventory, even when their optional document fields are incomplete.
    if (isInactiveManifestRow(raw)) {
      continue;
    }
    const item = manifestItem(raw);
    if (item === undefined || identities.has(item.dokumentId)) {
      const reason =
        item === undefined ? "invalid-listing-member" : "duplicate-document-id";
      const date = isRecord(raw) ? optionalString(raw["appdat"]) : undefined;
      const isoDate =
        (date === undefined ? undefined : parseDate(date)) ?? generatedDate;
      const dokumentId = `${QUARANTINE_ID_PREFIX}${hashContent(JSON.stringify({ collection, reason, raw }))}`;
      if (!identities.has(dokumentId)) {
        identities.add(dokumentId);
        const collectionDefinition = COLLECTIONS[collection];
        const year = Math.max(
          collectionDefinition.firstYear,
          Math.min(
            Number(isoDate.slice(0, 4)),
            "lastYear" in collectionDefinition
              ? collectionDefinition.lastYear
              : Number(isoDate.slice(0, 4)),
          ),
        );
        items.push({ type: "quarantine", dokumentId, raw, reason, year });
      }
      continue;
    }
    identities.add(item.dokumentId);
    items.push(item);
  }
  items.sort((left, right) => {
    if (left.dokumentId === right.dokumentId) {
      return 0;
    }
    return left.dokumentId < right.dokumentId ? -1 : 1;
  });
  return {
    collection,
    generatedAt,
    items,
    snapshotId: hashContent(text),
  };
};

type ManifestLoader = (
  collection: FindokCollection,
  signal?: AbortSignal,
) => Promise<{
  manifest: FindokManifest;
  publisherRequest: SyncPage["publisherRequest"];
}>;

/** A cursor the crawl cannot read a page from. */
const findokCursorError = (
  message: string,
  cursor: string | null,
): AdapterFetchError =>
  new AdapterFetchError({
    message,
    adapterKey: ADAPTER_KEYS.AT_FINDOK,
    cursor,
  });

const createManifestLoader = (
  dependencies: AtFindokDependencies,
): ManifestLoader => {
  const cache = new Map<
    FindokCollection,
    { checkedAt: number; manifest: FindokManifest }
  >();
  return async (collection, signal) => {
    const cached = cache.get(collection);
    if (
      cached !== undefined &&
      dependencies.now().getTime() - cached.checkedAt < MANIFEST_CACHE_MS
    ) {
      return {
        manifest: cached.manifest,
        publisherRequest: PUBLISHER_REQUEST.NONE,
      };
    }
    const outcome = await dependencies.request(
      COLLECTIONS[collection].manifestUrl,
      {
        headers: { Accept: "application/gzip, application/json" },
        redirect: "error",
        fetchStage: "listing",
        adapterKey: ADAPTER_KEYS.AT_FINDOK,
        signal,
        timeoutMs: ADAPTER_TIMEOUT.LIST,
      },
    );
    if (outcome.type !== "present") {
      return await Promise.reject(
        unreadPublisherError({
          outcome,
          adapterKey: ADAPTER_KEYS.AT_FINDOK,
          cursor: null,
          message: "Findok manifest request failed",
        }),
      );
    }
    const response = outcome.value;
    const context = {
      adapterKey: ADAPTER_KEYS.AT_FINDOK,
      cursor: null,
      httpStatus: response.status,
      refusalScope: "source",
    } as const;
    const headerCheck = checkPublisherPageRefusalHeader({
      ...context,
      headers: response.headers,
    });
    if (headerCheck.isErr()) {
      const refused = await settleCheckedPublisherPage(
        headerCheck,
        context,
        signal,
      );
      if (refused.isErr()) {
        return await Promise.reject(refused.error);
      }
      return panic("Findok refusal became a manifest");
    }
    const responseBytes =
      response.body === null
        ? new Uint8Array()
        : await readStreamBounded(response.body, MAX_MANIFEST_BYTES);
    const decoded = await Result.tryPromise({
      try: async () =>
        new TextDecoder("utf-8", { fatal: true }).decode(
          await decompressGzipIfNeeded(responseBytes),
        ),
      catch: (cause) => cause,
    });
    if (decoded.isErr()) {
      signal?.throwIfAborted();
      const { error } = decoded;
      const checked = readPublisherBytesPage<never>({
        ...context,
        headers: response.headers,
        body: responseBytes,
        inspect: () =>
          Result.err({
            type: "expected-content-missing",
            message: error instanceof Error ? error.message : String(error),
          }),
        isEmpty: () => false,
      });
      return requireCheckedPublisherPage(
        await settleCheckedPublisherPage(checked, context, signal),
      );
    }
    const text = decoded.value;
    const pageHeaders = new Headers(response.headers);
    // Compression describes the transport, not the decoded page contract.
    const mime = pageHeaders
      .get("content-type")
      ?.split(";")
      .at(0)
      ?.trim()
      .toLowerCase();
    if (mime === "application/gzip" || mime === "application/x-gzip") {
      pageHeaders.delete("content-type");
    }
    const checked = validatePublisherPage({
      body: text,
      headers: pageHeaders,
      ...context,
      isEmpty: (value) =>
        isRecord(value) &&
        Array.isArray(value["data"]) &&
        value["data"].every(isInactiveManifestRow),
      expectation: {
        kind: "json",
        minBytes: 2,
        shape: (value) =>
          isRecord(value) &&
          Array.isArray(value["data"]) &&
          optionalString(value["generierungsdatum"]) !== undefined,
      },
    });
    const validatedPage = await settleCheckedPublisherPage(
      checked,
      context,
      signal,
    );
    if (validatedPage.isErr()) {
      throw validatedPage.error;
    }
    const manifest = parseFindokManifest(collection, text);
    cache.set(collection, {
      checkedAt: dependencies.now().getTime(),
      manifest,
    });
    return { manifest, publisherRequest: PUBLISHER_REQUEST.ANSWERED };
  };
};

const sliceParts = (
  slice: string,
): { collection: FindokCollection; year: number } | undefined => {
  const match = /^(?<year>\d{4})-(?<collection>bfg|ufs)$/u.exec(slice);
  const year = Number(match?.groups?.["year"]);
  const collection = match?.groups?.["collection"];
  if (
    !Number.isInteger(year) ||
    (collection !== "bfg" && collection !== "ufs")
  ) {
    return undefined;
  }
  const definition = COLLECTIONS[collection];
  if (
    year < definition.firstYear ||
    ("lastYear" in definition && year > definition.lastYear)
  ) {
    return undefined;
  }
  return { collection, year };
};

const tipSlice = (now: Date): string =>
  `${Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO("UTC").year}-bfg`;

export const atFindokNextSlice = (
  slice: string,
  now = new Date(),
): string | null => {
  const parts = sliceParts(slice);
  if (parts === undefined) {
    return null;
  }
  if (parts.collection === "ufs") {
    return parts.year === COLLECTIONS.ufs.lastYear
      ? `${COLLECTIONS.bfg.firstYear}-bfg`
      : `${parts.year + 1}-ufs`;
  }
  const next = `${parts.year + 1}-bfg`;
  return next <= tipSlice(now) ? next : null;
};

export const atFindokPreviousSlice = (slice: string): string | null => {
  const parts = sliceParts(slice);
  if (parts === undefined) {
    return null;
  }
  if (parts.collection === "bfg") {
    return parts.year === COLLECTIONS.bfg.firstYear
      ? `${COLLECTIONS.ufs.lastYear}-ufs`
      : `${parts.year - 1}-bfg`;
  }
  return parts.year === COLLECTIONS.ufs.firstYear
    ? null
    : `${parts.year - 1}-ufs`;
};

const itemsForSlice = (
  manifest: FindokManifest,
  year: number,
): FindokManifestItem[] =>
  manifest.items.filter((item) =>
    item.type === "quarantine"
      ? item.year === year
      : parseDate(item.appdat)?.startsWith(`${year}-`),
  );

const cursorForSlice = (slice: string): CrawlCursor => ({
  collected: 0,
  digest: START_DIGEST,
  expectedDigest: null,
  page: 0,
  phase: CURSOR_PHASE.COLLECT,
  slice,
  snapshotId: null,
  total: null,
});

const encodeCursor = (cursor: CrawlCursor): string => JSON.stringify(cursor);

const isCursorPosition = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const decodeCursor = (
  value: string | null,
  now: Date,
): CrawlCursor | undefined => {
  if (value === null) {
    return cursorForSlice(tipSlice(now));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  const slice = optionalString(parsed["slice"]);
  const phase = parsed["phase"];
  const page = parsed["page"];
  const digest = optionalString(parsed["digest"]);
  const collected = parsed["collected"];
  const total = parsed["total"];
  const snapshotId = parsed["snapshotId"];
  const expectedDigest = parsed["expectedDigest"];
  const offset = parsed["offset"] === undefined ? 0 : parsed["offset"];
  if (
    slice === undefined ||
    sliceParts(slice) === undefined ||
    slice > tipSlice(now) ||
    !isCursorPosition(page) ||
    !isCursorPosition(offset) ||
    offset > CRAWL_PAGE_SIZE ||
    digest === undefined ||
    !isCursorPosition(collected) ||
    (total !== null && !isCursorPosition(total)) ||
    (snapshotId !== null && typeof snapshotId !== "string")
  ) {
    return undefined;
  }
  const base = { collected, digest, page, slice, snapshotId, total };
  if (phase === CURSOR_PHASE.COLLECT && expectedDigest === null) {
    return {
      ...base,
      expectedDigest,
      phase,
      ...(offset === 0 ? {} : { offset }),
    };
  }
  if (
    phase === CURSOR_PHASE.VERIFY &&
    offset === 0 &&
    typeof expectedDigest === "string"
  ) {
    return { ...base, expectedDigest, phase };
  }
  return undefined;
};

const listingDigest = (
  previous: string,
  items: readonly FindokManifestItem[],
): string =>
  hashContent([previous, ...items.map((item) => item.dokumentId)].join("\n"));

const artifactUrl = (path: string): string => `${IWG_ROOT}/${path}`;

/** Every payload fetched for one decision, under the name its role has. */
const MEMBER_FAILURE = {
  type: "invalid",
  reason: "archive-read-failed",
} as const;
const DECODE_FAILURE = { type: "invalid", reason: "invalid-utf8" } as const;
type FiscalMember =
  | string
  | (typeof MEMBER_FAILURE & { archiveHash: string })
  | (typeof DECODE_FAILURE & { bytes: Uint8Array })
  | undefined;
type FindokStoredParts = AtFindokDecisionPayloads & {
  item: FindokManifestItem;
};

const storedMember = (
  role: keyof typeof FINDOK_MEMBER_FAILURE_PART,
  member: FiscalMember,
) => {
  if (member === undefined) {
    return {};
  }
  if (typeof member === "string") {
    const key =
      role === "decision" ? FINDOK_PART.DOCUMENT_XML : FINDOK_PART.HEADNOTE_XML;
    return { [key]: member };
  }
  // Invalid UTF-8 is still publisher evidence. Only raw storage carries
  // the bytes, metadata contains the failure discriminator.
  const failure =
    member.reason === DECODE_FAILURE.reason
      ? {
          ...DECODE_FAILURE,
          encoding: "base64",
          bytes: Buffer.from(member.bytes).toString("base64"),
        }
      : member;
  return { [FINDOK_MEMBER_FAILURE_PART[role]]: JSON.stringify(failure) };
};

const storedRaw = ({
  item,
  documentXml,
  headnoteXml,
}: FindokStoredParts): {
  sourceRaw: string;
  sourceRawContentType: string;
} => ({
  sourceRaw: encodeSourceRawEnvelope({
    // The manifest row verbatim, not the adapter's own wrapper around it: a
    // reader of a stored row can then tell which response it is holding.
    [FINDOK_PART.LISTING]: JSON.stringify(item.raw ?? null),
    ...storedMember("decision", documentXml),
    ...storedMember("headnote", headnoteXml),
  }),
  sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
});

const findokTitleField = (raw: string | undefined) => {
  if (raw === undefined) {
    return sourceTextField(ADAPTER_KEYS.AT_FINDOK, raw);
  }
  const plain = toPlainText(raw);
  // A stated title that cannot yield text is an item rejection, not an absent title.
  if (plain.isErr() || (raw.trim().length > 0 && plain.value.length === 0)) {
    return presentTextField(raw);
  }
  return sourceTextField(ADAPTER_KEYS.AT_FINDOK, raw);
};

const DETAIL_STATUS = {
  ITEM_BUILD_FAILED: "item_build_failed",
  IDENTITY_MISMATCH: DETAIL_IDENTITY.MISMATCH,
  IDENTITY_MISSING: DETAIL_IDENTITY.MISSING,
  UNREADABLE_DOCKET: DETAIL_IDENTITY.UNREADABLE_DOCKET,
  PARTIAL: "detail-partial",
  NOT_FETCHED: "detail-not-fetched",
  NOT_FOUND: "detail-http-404",
  GONE: "detail-http-410",
  NO_PUBLISHER_ID: "publisher-id-unavailable",
} as const;

/** The received XML belongs to another decision than the manifest requested. */
const FINDOK_DETAIL_IDENTITY_MISMATCH =
  "case_law.ingestion.findok_detail_identity_mismatch";

/** A Findok docket line carried a well-formed prefix outside the known list. */
const FINDOK_UNKNOWN_DOCKET_PREFIX =
  "case_law.ingestion.findok_unknown_docket_prefix";

/** Known Findok docket prefixes accepted as positive identity proof. */
const KNOWN_FINDOK_DOCKET_PREFIXES = new Set(["rv", "fsrv", "zrv", "vh", "rs"]);

const isKnownFindokDocketPrefix = (prefix: string): boolean =>
  KNOWN_FINDOK_DOCKET_PREFIXES.has(prefix.toLocaleLowerCase("de-AT"));

type FindokIdentityField = "stammnr" | "behoerde" | "day" | "docket" | "ecli";

type FindokIdentityComparison = "agrees" | "missing" | "conflicts";

type FindokDocketComparison = FindokIdentityComparison | "unreadable";

type FindokIdentityMismatchOutcome = "mismatch" | "unreadable-docket";

type FindokFiscalIdentityCheck =
  | { type: "matched" }
  | {
      type: "mismatch";
      fields: readonly FindokIdentityField[];
      outcome: FindokIdentityMismatchOutcome;
    }
  | { type: "missing-identity"; fields: readonly FindokIdentityField[] }
  | { type: "not-a-decision" };

type FindokIdentityCheck =
  | {
      type: "matched";
      parsed: Extract<
        ReturnType<typeof readFindokDecisionEntry>,
        { type: "full" }
      >["value"];
    }
  | {
      type: "mismatch";
      fields: readonly FindokIdentityField[];
      outcome: FindokIdentityMismatchOutcome;
    }
  | { type: "missing-identity"; fields: readonly FindokIdentityField[] }
  | {
      type: "not-a-decision";
      partial: Extract<
        ReturnType<typeof readFindokDecisionEntry>,
        { type: "partial" }
      >["value"];
    };

type StoredFindokOccurrence = Extract<
  ReturnType<typeof parseFindokFiscalEntry>["fiscalFields"],
  { type: "present" }
>["occurrences"][number];

const decodedOccurrenceText = (occurrence: StoredFindokOccurrence): string =>
  occurrence.text.runs
    .map((run) => decodeURIComponent(run.value))
    .join("")
    .trim();

const normalizedFieldText = (text: string): string =>
  text
    .replace(/\u00a0/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

const buildChildIndex = (
  occurrences: readonly StoredFindokOccurrence[],
): Map<number, number[]> => {
  const children = new Map<number, number[]>();
  for (const [index, node] of occurrences.entries()) {
    if (node.parent !== null) {
      const list = children.get(node.parent);
      if (list !== undefined) {
        list.push(index);
      } else {
        children.set(node.parent, [index]);
      }
    }
  }
  return children;
};

const assembleSubtreeText = (
  occurrences: readonly StoredFindokOccurrence[],
  childrenByParent: ReadonlyMap<number, readonly number[]>,
  nodeIndex: number,
): string => {
  const node = occurrences.at(nodeIndex);
  if (node === undefined) {
    return panic("Invalid Findok occurrence index");
  }
  const children = childrenByParent.get(nodeIndex);
  const childCount = children === undefined ? 0 : children.length;
  const parts: string[] = [];
  let childCursor = 0;
  for (const run of node.text.runs) {
    const limit = Math.min(run.beforeChild, childCount);
    if (children !== undefined) {
      for (const childIdx of children.slice(childCursor, limit)) {
        parts.push(
          assembleSubtreeText(occurrences, childrenByParent, childIdx),
        );
      }
    }
    childCursor = limit;
    parts.push(decodeURIComponent(run.value));
  }
  if (children !== undefined) {
    for (const childIdx of children.slice(childCursor)) {
      parts.push(assembleSubtreeText(occurrences, childrenByParent, childIdx));
    }
  }
  return parts.join("");
};

type FindokGrundkScope = {
  contributing: boolean;
  stammnrs: string[];
  authorities: string[];
  days: string[];
  dockets: string[];
  eclis: string[];
};

const emptyGrundkScope = (): FindokGrundkScope => ({
  contributing: false,
  stammnrs: [],
  authorities: [],
  days: [],
  dockets: [],
  eclis: [],
});

type FindokSegkScope = {
  contributing: boolean;
  stammnrs: string[];
};

type FindokSegmentScope = {
  contributing: boolean;
  grundks: Map<number, FindokGrundkScope>;
  segks: Map<number, FindokSegkScope>;
};

const emptySegmentScope = (): FindokSegmentScope => ({
  contributing: false,
  grundks: new Map(),
  segks: new Map(),
});

type FindokIdentityFieldName =
  "stammnr" | "behoerde" | "appdat" | "gz" | "ecli";

const isIdentityFieldName = (value: string): value is FindokIdentityFieldName =>
  value === "stammnr" ||
  value === "behoerde" ||
  value === "appdat" ||
  value === "gz" ||
  value === "ecli";

const hasAncestorIdentityField = (
  occurrences: readonly StoredFindokOccurrence[],
  start: number,
  stopAt: number,
): boolean => {
  let cursor = occurrences.at(start)?.parent ?? null;
  while (cursor !== null && cursor !== stopAt) {
    const node = occurrences.at(cursor);
    if (node === undefined) {
      return false;
    }
    if (isIdentityFieldName(node.localName)) {
      return true;
    }
    cursor = node.parent;
  }
  return false;
};

const ancestorContainer = (
  occurrences: readonly StoredFindokOccurrence[],
  start: number,
  targetName: string,
): number | null => {
  let cursor: number | null = start;
  while (cursor !== null) {
    const node = occurrences.at(cursor);
    if (node === undefined) {
      return null;
    }
    if (node.localName === targetName) {
      return cursor;
    }
    cursor = node.parent;
  }
  return null;
};

const collectFindokSegmentScopes = (
  occurrences: readonly StoredFindokOccurrence[],
): FindokSegmentScope[] => {
  const childrenByParent = buildChildIndex(occurrences);
  const scopes = new Map<number, FindokSegmentScope>();
  const getScope = (key: number): FindokSegmentScope => {
    const existing = scopes.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created = emptySegmentScope();
    scopes.set(key, created);
    return created;
  };

  for (const [index, node] of occurrences.entries()) {
    const grundk = ancestorContainer(occurrences, index, "Grundk");
    const segk = ancestorContainer(occurrences, index, "Segk");
    const containerIndex = segk ?? grundk;
    if (containerIndex === null) {
      continue;
    }
    const segmentIndex = ancestorContainer(
      occurrences,
      containerIndex,
      "Segment",
    );
    const scope = getScope(segmentIndex ?? -1);
    if (!hasAncestorIdentityField(occurrences, index, containerIndex)) {
      const fieldName: FindokIdentityFieldName | null = isIdentityFieldName(
        node.localName,
      )
        ? node.localName
        : null;
      const text =
        fieldName !== null
          ? normalizedFieldText(
              assembleSubtreeText(occurrences, childrenByParent, index),
            )
          : decodedOccurrenceText(node);
      if (text !== "") {
        scope.contributing = true;
        if (segk !== null) {
          let segkScope = scope.segks.get(segk);
          if (segkScope === undefined) {
            segkScope = { contributing: false, stammnrs: [] };
            scope.segks.set(segk, segkScope);
          }
          segkScope.contributing = true;
          if (fieldName === "stammnr") {
            segkScope.stammnrs.push(text);
          }
        } else if (grundk !== null) {
          let grundkScope = scope.grundks.get(grundk);
          if (grundkScope === undefined) {
            grundkScope = emptyGrundkScope();
            scope.grundks.set(grundk, grundkScope);
          }
          grundkScope.contributing = true;
          if (fieldName !== null) {
            switch (fieldName) {
              case "stammnr":
                grundkScope.stammnrs.push(text);
                break;
              case "behoerde":
                grundkScope.authorities.push(text);
                break;
              case "appdat": {
                const parsed = parseDate(text);
                if (parsed !== undefined) {
                  grundkScope.days.push(parsed);
                }
                break;
              }
              case "gz":
                grundkScope.dockets.push(text);
                break;
              case "ecli":
                grundkScope.eclis.push(text);
                break;
              default:
                fieldName satisfies never;
                panic("Unhandled Findok identity field");
            }
          }
        }
      }
    }
  }
  return [...scopes.values()];
};

type FindokDocketRange = {
  prefix: string;
  first: string;
  last: string;
  year: string;
};

export type ParsedFindokDocketLine =
  | { type: "list"; dockets: readonly string[] }
  | ({ type: "range" } & FindokDocketRange)
  | { type: "unreadable"; raw: string };

const stripLeadingZeros = (digits: string): string =>
  digits.replace(/^0+(?=\d)/u, "");

const compareDigitStrings = (left: string, right: string): number => {
  const a = stripLeadingZeros(left);
  const b = stripLeadingZeros(right);
  if (a.length !== b.length) {
    return a.length - b.length;
  }
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
};

// Whole Findok docket forms (after normalizing spaces around "/" and dashes):
//   BFG: RV/7500368/2025, RV/7500368/2026-RS1, RV/7500368/2026 - RS1
//   UFS: RV/0123-W/02, RV/0123 - W/02, FSRV/0012-L/05
//   UFS customs senates: ZRV/0200-Z3K/04, ZRV/0226-Z2L/07, ZRV/0525-Z1W/11
const WHOLE_FINDOK_DOCKET =
  /^(?<prefix>[A-Za-z]{1,4})\/(?<num>\d+)(?:-(?<office>[A-Za-z]{1,2}|[A-Za-z]\d[A-Za-z]))?\/(?<year>\d{2}|\d{4})(?:-(?<suffix>[A-Za-z0-9]+))?$/u;

const SHARED_YEAR_RANGE =
  /^(?<prefix>[A-Za-z]{1,4})\/(?<first>\d+)(?:-| bis )(?:(?<prefix2>[A-Za-z]{1,4})\/)?(?<last>\d+)\/(?<year>\d{2}|\d{4})$/iu;

const COMPACT_TWO_DOCKET_RANGE =
  /^(?<left>[A-Za-z]{1,4}\/\d+\/(?:\d{2}|\d{4}))-(?<right>[A-Za-z]{1,4}\/\d+\/(?:\d{2}|\d{4}))$/u;

const COMPACT_SEPARATORS = /[;,\r\n+]+/gu;

const normalizeSingleDocketDelimiters = (value: string): string =>
  value
    .replaceAll("–", "-")
    .replaceAll("—", "-")
    .replaceAll(" / ", "/")
    .replaceAll("/ ", "/")
    .replaceAll(" /", "/")
    .replaceAll(" - ", "-")
    .replaceAll("- ", "-")
    .replaceAll(" -", "-")
    .trim();

const normalizeDocketLineForExactEquality = (value: string): string =>
  normalizeSingleDocketDelimiters(normalizedFieldText(value)).toLocaleLowerCase(
    "de-AT",
  );

const stripLeadingGz = (value: string): string => {
  const lower = value.toLocaleLowerCase("de-AT");
  if (lower.startsWith("gz. ")) {
    return value.slice(4).trim();
  }
  if (lower.startsWith("gz ")) {
    return value.slice(3).trim();
  }
  return value;
};

const stripTrailingNote = (value: string): string => {
  if (!value.endsWith(")")) {
    return value;
  }
  const open = value.lastIndexOf("(");
  if (open <= 0) {
    return value;
  }
  const inside = value.slice(open + 1, -1);
  return /\d/u.test(inside) ? value : value.slice(0, open).trim();
};

const stripTrailingUaMarker = (value: string): string => {
  let current = value.trim();
  while (current !== "") {
    const lower = current.toLocaleLowerCase("de-AT");
    let cut = 0;
    if (lower.endsWith(" u. a.")) {
      cut = 6;
    } else if (lower.endsWith(" u.a.")) {
      cut = 5;
    } else if (lower.endsWith(" ua")) {
      cut = 3;
    }
    if (cut === 0) {
      break;
    }
    current = current.slice(0, -cut).trim();
    while (current.endsWith(";") || current.endsWith(",")) {
      current = current.slice(0, -1).trim();
    }
  }
  return current;
};

const stripTrailingDots = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === ".") {
    end -= 1;
  }
  return value.slice(0, end).trim();
};

type WholeFindokDocketParts = {
  prefix: string;
  num: string;
  office: string | undefined;
  year: string;
  suffix: string | undefined;
  canonical: string;
};

const parseWholeFindokDocket = (
  value: string,
): WholeFindokDocketParts | null => {
  const match = WHOLE_FINDOK_DOCKET.exec(
    normalizeSingleDocketDelimiters(value),
  );
  const prefix = match?.groups?.["prefix"]?.toLocaleLowerCase("de-AT");
  const num = match?.groups?.["num"];
  const year = match?.groups?.["year"];
  if (
    prefix === undefined ||
    num === undefined ||
    year === undefined ||
    !isKnownFindokDocketPrefix(prefix)
  ) {
    return null;
  }
  const office = match?.groups?.["office"]?.toLocaleLowerCase("de-AT");
  const suffix = match?.groups?.["suffix"]?.toLocaleLowerCase("de-AT");
  const canonical = `${prefix}/${num}${office === undefined ? "" : `-${office}`}/${year}${suffix === undefined ? "" : `-${suffix}`}`;
  return { prefix, num, office, year, suffix, canonical };
};

const parseSharedYearRange = (
  stripped: string,
): ParsedFindokDocketLine | null => {
  const match = SHARED_YEAR_RANGE.exec(
    normalizeSingleDocketDelimiters(stripped),
  );
  if (match === null) {
    return null;
  }
  const prefix = match.groups?.["prefix"]?.toLocaleLowerCase("de-AT");
  const prefix2 = match.groups?.["prefix2"]?.toLocaleLowerCase("de-AT");
  const first = match.groups?.["first"];
  const last = match.groups?.["last"];
  const year = match.groups?.["year"];
  if (
    prefix !== undefined &&
    first !== undefined &&
    last !== undefined &&
    year !== undefined &&
    isKnownFindokDocketPrefix(prefix) &&
    (prefix2 === undefined || prefix2 === prefix) &&
    compareDigitStrings(last, first) >= 0
  ) {
    return { type: "range", prefix, first, last, year };
  }
  return { type: "unreadable", raw: stripped };
};

const toSameYearRange = (
  leftRaw: string,
  rightRaw: string,
  raw: string,
): ParsedFindokDocketLine | null => {
  const left = parseWholeFindokDocket(leftRaw);
  const right = parseWholeFindokDocket(rightRaw);
  if (
    left === null ||
    right === null ||
    left.office !== undefined ||
    right.office !== undefined ||
    left.suffix !== undefined ||
    right.suffix !== undefined
  ) {
    return null;
  }
  if (
    left.prefix === right.prefix &&
    left.year === right.year &&
    compareDigitStrings(right.num, left.num) >= 0
  ) {
    return {
      type: "range",
      prefix: left.prefix,
      first: left.num,
      last: right.num,
      year: left.year,
    };
  }
  // Two whole dockets joined by a range sign/word with mismatched years,
  // prefixes, or reversed bounds is an inconsistent range: unreadable, never a list.
  return { type: "unreadable", raw };
};

const parseTwoDocketRange = (
  stripped: string,
): ParsedFindokDocketLine | null => {
  const lower = stripped.toLocaleLowerCase("de-AT");
  const bisIdx = lower.indexOf(" bis ");
  if (bisIdx !== -1) {
    if (bisIdx === 0 || lower.includes(" bis ", bisIdx + 5)) {
      return { type: "unreadable", raw: stripped };
    }
    return (
      toSameYearRange(
        stripped.slice(0, bisIdx),
        stripped.slice(bisIdx + 5),
        stripped,
      ) ?? { type: "unreadable", raw: stripped }
    );
  }
  const compact = COMPACT_TWO_DOCKET_RANGE.exec(
    normalizeSingleDocketDelimiters(stripped),
  );
  if (compact !== null) {
    return toSameYearRange(
      compact.groups?.["left"] ?? "",
      compact.groups?.["right"] ?? "",
      stripped,
    );
  }
  for (const sep of [" - ", " – ", " — "] as const) {
    const idx = lower.indexOf(sep);
    if (idx <= 0 || lower.includes(sep, idx + sep.length)) {
      continue;
    }
    const range = toSameYearRange(
      stripped.slice(0, idx),
      stripped.slice(idx + sep.length),
      stripped,
    );
    if (range !== null) {
      return range;
    }
  }
  return null;
};

const parseSharedYearList = (
  stripped: string,
): ParsedFindokDocketLine | null => {
  const slashNormalized = stripped
    .replaceAll(" / ", "/")
    .replaceAll("/ ", "/")
    .replaceAll(" /", "/");
  const firstSlash = slashNormalized.indexOf("/");
  const lastSlash = slashNormalized.lastIndexOf("/");
  if (firstSlash <= 0 || lastSlash <= firstSlash + 1) {
    return null;
  }
  const rawPrefix = slashNormalized.slice(0, firstSlash);
  const body = slashNormalized.slice(firstSlash + 1, lastSlash);
  const year = slashNormalized.slice(lastSlash + 1);
  if (
    !/^[A-Za-z]{1,4}$/u.test(rawPrefix) ||
    !isKnownFindokDocketPrefix(rawPrefix) ||
    !/^(?:\d{2}|\d{4})$/u.test(year)
  ) {
    return null;
  }
  const prefix = rawPrefix.toLocaleLowerCase("de-AT");
  const parts = body
    .replace(/\bund\b/giu, ";")
    .split(COMPACT_SEPARATORS)
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length < 2 || !parts.every((part) => /^\d+$/u.test(part))) {
    return null;
  }
  return {
    type: "list",
    dockets: parts.map((num) => `${prefix}/${num}/${year}`),
  };
};

const stripOuterParens = (value: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "(") {
    start += 1;
  }
  while (end > start && value[end - 1] === ")") {
    end -= 1;
  }
  return value.slice(start, end);
};

const stripLeadingMiterledigt = (value: string): string => {
  const trimmed = value.trim();
  const lower = trimmed.toLocaleLowerCase("de-AT");
  if (lower.startsWith("miterledigt:")) {
    return trimmed.slice(12).trim();
  }
  if (lower.startsWith("miterledigt ")) {
    return trimmed.slice(12).trim();
  }
  return trimmed;
};

const splitWholeDocketParts = (stripped: string): string[] => {
  const withDelims = stripped
    .replaceAll("–", "-")
    .replaceAll("—", "-")
    .replace(/\bund\b/giu, ";")
    .replace(/\bmiterledigt\b:?/giu, ";")
    .replaceAll("u. a.", ";")
    .replaceAll("u.a.", ";")
    .replaceAll("U. a.", ";")
    .replaceAll("U.a.", ";");
  const chunks = withDelims
    .split(COMPACT_SEPARATORS)
    .map((chunk) => stripLeadingMiterledigt(chunk))
    .filter((chunk) => chunk !== "");
  const parts: string[] = [];
  for (const chunk of chunks) {
    // Split space-separated whole dockets only after a complete docket has
    // already been accumulated, so office tokens like "W/02" in
    // "RV/0123 - W/02, RV/0124 - W/02" are never split off. Ranges combined
    // with commas or other separators stay unsplit and become unreadable.
    const tokens = chunk.split(" ");
    let current = "";
    for (const token of tokens) {
      const currentIsComplete =
        current !== "" && parseWholeFindokDocket(current) !== null;
      if (currentIsComplete && /^[A-Za-z]{1,4}\/\d/u.test(token)) {
        parts.push(current);
        current = token;
        continue;
      }
      current = current === "" ? token : `${current} ${token}`;
    }
    if (current !== "") {
      parts.push(current);
    }
  }
  return parts
    .map((part) => stripTrailingUaMarker(stripOuterParens(part)))
    .filter((part) => part !== "");
};

/**
 * Longest docket line that is read. One docket takes about 16 characters, so
 * this holds a list of more than a hundred; the splitter reparses its growing
 * token, which costs the square of the length.
 */
const MAX_DOCKET_LINE_LENGTH = 2000;

/**
 * Single reader for a Findok docket line (`gz`). Produces either a list of
 * canonical whole dockets, one `(prefix, first, last, year)` range, or
 * `unreadable`. Fragments without a year never parse as dockets, and a line
 * over `MAX_DOCKET_LINE_LENGTH` is never parsed.
 */
export const parseFindokDocketLine = (raw: string): ParsedFindokDocketLine => {
  if (raw.length > MAX_DOCKET_LINE_LENGTH) {
    return { type: "unreadable", raw };
  }
  const collapsed = normalizedFieldText(raw);
  const stripped = stripTrailingDots(
    stripTrailingUaMarker(stripTrailingNote(stripLeadingGz(collapsed))),
  );
  if (stripped === "") {
    return { type: "unreadable", raw };
  }

  // 1. Single whole docket (including UFS "RV/0123 - W/02" and suffix "RV/7500368/2026 - RS1").
  const single = parseWholeFindokDocket(stripped);
  if (single !== null) {
    return { type: "list", dockets: [single.canonical] };
  }

  // 2a. Shared-year range ("RV/7500368 - 7500372/2025", "bis", "–", "—").
  const sharedRange = parseSharedYearRange(stripped);
  if (sharedRange !== null) {
    return sharedRange.type === "unreadable"
      ? { type: "unreadable", raw }
      : sharedRange;
  }

  // 2b. Two whole dockets of the same prefix and year joined by "bis" or dash -> one range.
  const twoRange = parseTwoDocketRange(stripped);
  if (twoRange !== null) {
    return twoRange.type === "unreadable"
      ? { type: "unreadable", raw }
      : twoRange;
  }

  // 3. Shared-year list ("RV/7500368+7500369/2026", "RV/7500368, 7500369/2026", "RV/7500368 und 7500369/2026").
  const sharedList = parseSharedYearList(stripped);
  if (sharedList !== null) {
    return sharedList;
  }

  // 4. List of whole dockets: every part must parse as a whole docket.
  const rawParts = splitWholeDocketParts(stripped);
  if (rawParts.length === 0) {
    return { type: "unreadable", raw };
  }
  const dockets: string[] = [];
  for (const part of rawParts) {
    const parsed = parseWholeFindokDocket(part);
    if (parsed === null) {
      return { type: "unreadable", raw };
    }
    dockets.push(parsed.canonical);
  }
  return { type: "list", dockets };
};

type ParsedFindokDocketSide =
  | { type: "missing" }
  | { type: "unreadable" }
  | {
      type: "parsed";
      dockets: Set<string>;
      ranges: readonly FindokDocketRange[];
    };

const parseFindokDocketSide = (
  values: readonly string[],
): ParsedFindokDocketSide => {
  const nonEmpty = values
    .map(normalizedFieldText)
    .filter((value) => value !== "");
  if (nonEmpty.length === 0) {
    return { type: "missing" };
  }
  const dockets = new Set<string>();
  const ranges: FindokDocketRange[] = [];
  for (const value of nonEmpty) {
    const parsed = parseFindokDocketLine(value);
    switch (parsed.type) {
      case "list":
        for (const docket of parsed.dockets) {
          dockets.add(docket);
        }
        break;
      case "range":
        ranges.push({
          prefix: parsed.prefix,
          first: parsed.first,
          last: parsed.last,
          year: parsed.year,
        });
        break;
      case "unreadable":
        return { type: "unreadable" };
      default:
        parsed satisfies never;
        return panic("Unhandled parsed Findok docket line");
    }
  }
  return { type: "parsed", dockets, ranges };
};

const isSubsetOf = (subset: Set<string>, superset: Set<string>): boolean => {
  for (const token of subset) {
    if (!superset.has(token)) {
      return false;
    }
  }
  return true;
};

const rangeKey = ({ prefix, first, last, year }: FindokDocketRange): string =>
  `${prefix}/${first}-${last}/${year}`;

const rangeEndpoints = ({
  prefix,
  first,
  last,
  year,
}: FindokDocketRange): readonly [string, string] => [
  `${prefix}/${first}/${year}`,
  `${prefix}/${last}/${year}`,
];

const compareDocketSets = (
  left: Set<string>,
  right: Set<string>,
): FindokDocketComparison => {
  if (left.size === 0 || right.size === 0) {
    return "missing";
  }
  if (left.size === 1 || right.size === 1) {
    return isSubsetOf(left, right) || isSubsetOf(right, left)
      ? "agrees"
      : "conflicts";
  }
  return left.size === right.size && isSubsetOf(left, right)
    ? "agrees"
    : "conflicts";
};

const compareFindokDocketSides = (
  listed: ParsedFindokDocketSide,
  xml: ParsedFindokDocketSide,
): FindokDocketComparison => {
  if (listed.type === "unreadable" || xml.type === "unreadable") {
    return "unreadable";
  }
  if (listed.type === "missing" || xml.type === "missing") {
    return "missing";
  }
  // Range vs range: equal only when prefix, first, last, and year all match.
  if (
    listed.dockets.size === 0 &&
    xml.dockets.size === 0 &&
    listed.ranges.length > 0 &&
    xml.ranges.length > 0
  ) {
    const listedRanges = new Set(listed.ranges.map(rangeKey));
    const xmlRanges = new Set(xml.ranges.map(rangeKey));
    return listedRanges.size === xmlRanges.size &&
      isSubsetOf(listedRanges, xmlRanges)
      ? "agrees"
      : "conflicts";
  }
  // List vs list: compare whole canonical dockets only.
  if (listed.ranges.length === 0 && xml.ranges.length === 0) {
    return compareDocketSets(listed.dockets, xml.dockets);
  }
  // Mixed list vs range: only the two whole endpoints of a range count (middle
  // numbers are never matched against a single-docket list).
  const expandSide = (
    side: Extract<ParsedFindokDocketSide, { type: "parsed" }>,
  ) => {
    const tokens = new Set(side.dockets);
    for (const range of side.ranges) {
      const [firstDocket, lastDocket] = rangeEndpoints(range);
      tokens.add(firstDocket);
      tokens.add(lastDocket);
    }
    return tokens;
  };
  return compareDocketSets(expandSide(listed), expandSide(xml));
};

type FindokDocketMatches = {
  exact: Set<string>;
  ranges: FindokDocketRange[];
};

const BFG_FOUR_DIGIT_BASE = /^([a-z]{1,3})\/(\d+)\/(\d{4})(?:-[a-z0-9]+)?$/u;

const extractFindokDocketMatches = (
  values: readonly string[],
): FindokDocketMatches => {
  const exact = new Set<string>();
  const ranges: FindokDocketRange[] = [];
  for (const raw of values) {
    const parsed = parseFindokDocketLine(raw);
    switch (parsed.type) {
      case "list":
        for (const docket of parsed.dockets) {
          const base = BFG_FOUR_DIGIT_BASE.exec(docket);
          if (base !== null) {
            const [, prefix = "", num = "", year = ""] = base;
            exact.add(`${prefix}/${num}/${year}`);
          }
        }
        break;
      case "range":
        if (
          /^[a-z]{1,3}$/u.test(parsed.prefix) &&
          /^\d{4}$/u.test(parsed.year)
        ) {
          ranges.push({
            prefix: parsed.prefix,
            first: parsed.first,
            last: parsed.last,
            year: parsed.year,
          });
        }
        break;
      case "unreadable":
        break;
      default:
        parsed satisfies never;
        panic("Unhandled parsed Findok docket line");
    }
  }
  return { exact, ranges };
};

const docketMatchesSet = (
  matches: FindokDocketMatches,
  prefix: string,
  serial: string,
  year: string,
): boolean => {
  const normalizedPrefix = prefix.toLocaleLowerCase("de-AT");
  if (matches.exact.has(`${normalizedPrefix}/${serial}/${year}`)) {
    return true;
  }
  return matches.ranges.some(
    (range) =>
      range.prefix === normalizedPrefix &&
      range.year === year &&
      compareDigitStrings(serial, range.first) >= 0 &&
      compareDigitStrings(serial, range.last) <= 0,
  );
};

const VALID_AT_ECLI = /^ECLI:AT:([^:\s]+):(\d{4}):([^:\s]+)$/iu;
const FOREIGN_COUNTRY_ECLI = /^ECLI:(?!AT:)[A-Z]{2}:[^:\s]+:\d{4}:[^:\s]+$/iu;
const ANCHORED_ECLI_DOCKET =
  /^([A-Z]{1,3})\.(\d+)\.(\d{4})(?:\.[A-Z0-9-]+)?$/iu;

type FindokEcliVerdict = "agrees" | "conflicts" | "uncomparable";

type FindokEcliContext = {
  listedAuthority: string;
  decisionDate: string | undefined;
  rawDockets: readonly string[];
};

const classifyFindokEcli = (
  rawEcli: string,
  { listedAuthority, decisionDate, rawDockets }: FindokEcliContext,
): FindokEcliVerdict => {
  const trimmed = normalizedFieldText(rawEcli);
  if (FOREIGN_COUNTRY_ECLI.test(trimmed)) {
    return "conflicts";
  }
  const match = VALID_AT_ECLI.exec(trimmed);
  if (match === null) {
    return "uncomparable";
  }
  const [, courtPart, yearPart, docketPart] = match;
  if (
    courtPart === undefined ||
    yearPart === undefined ||
    docketPart === undefined
  ) {
    return "uncomparable";
  }
  const expectedAuthority = listedAuthority.trim().toLocaleLowerCase("de-AT");
  if (expectedAuthority === "") {
    return "uncomparable";
  }
  if (courtPart.toLocaleLowerCase("de-AT") !== expectedAuthority) {
    return "conflicts";
  }
  const expectedYear =
    decisionDate === undefined ? "" : decisionDate.slice(0, 4);
  if (!/^\d{4}$/u.test(expectedYear)) {
    return "uncomparable";
  }
  if (yearPart !== expectedYear) {
    return "conflicts";
  }
  const docketMatch = ANCHORED_ECLI_DOCKET.exec(docketPart);
  if (docketMatch === null) {
    return "uncomparable";
  }
  const matches = extractFindokDocketMatches(rawDockets);
  if (matches.exact.size === 0 && matches.ranges.length === 0) {
    return "uncomparable";
  }
  const [, prefix = "", serial = "", year = ""] = docketMatch;
  return docketMatchesSet(matches, prefix, serial, year)
    ? "agrees"
    : "conflicts";
};

const xmlDocketsOf = (
  decision: ReturnType<typeof parseFindokFiscalEntry> | undefined,
): string[] => {
  if (decision?.fiscalFields.type !== "present") {
    return [];
  }
  const dockets: string[] = [];
  for (const scope of collectFindokSegmentScopes(
    decision.fiscalFields.occurrences,
  )) {
    for (const grundk of scope.grundks.values()) {
      for (const docket of grundk.dockets) {
        dockets.push(docket);
      }
    }
  }
  return dockets;
};

const buildFindokEcliContext = (
  item: FindokDocumentItem,
  decisionDate: string | undefined,
  decision: ReturnType<typeof parseFindokFiscalEntry> | undefined,
): FindokEcliContext => ({
  listedAuthority: item.behoerde,
  decisionDate,
  rawDockets: [item.gz, ...xmlDocketsOf(decision)],
});

const sanitizeStoredFindokEcli = (
  rawEcli: string | undefined,
  context: FindokEcliContext | undefined,
): { ecli: string | undefined; malformedEcli?: string } => {
  if (rawEcli === undefined) {
    return { ecli: undefined };
  }
  const trimmed = normalizedFieldText(rawEcli);
  if (trimmed === "") {
    return { ecli: undefined };
  }
  if (
    context !== undefined &&
    classifyFindokEcli(trimmed, context) === "agrees"
  ) {
    return { ecli: trimmed };
  }
  return { ecli: undefined, malformedEcli: trimmed };
};

type EvaluateFindokGrundkOptions = {
  grundk: FindokGrundkScope;
  extraStammnrs: readonly string[];
  stammnrText: string;
  listedAuthority: string;
  decisionDate: string;
  listedDockets: ParsedFindokDocketSide;
  listedRawDockets: readonly string[];
};

const exactDocketLinesEqual = (
  listedRawDockets: readonly string[],
  xmlRawDockets: readonly string[],
): boolean => {
  const listed = listedRawDockets
    .map(normalizeDocketLineForExactEquality)
    .filter((value) => value !== "");
  const xml = xmlRawDockets
    .map(normalizeDocketLineForExactEquality)
    .filter((value) => value !== "");
  if (listed.length === 0 || xml.length === 0) {
    return false;
  }
  const listedSet = new Set(listed);
  return xml.every((value) => listedSet.has(value));
};

const evaluateFindokGrundk = ({
  grundk,
  extraStammnrs,
  stammnrText,
  listedAuthority,
  decisionDate,
  listedDockets,
  listedRawDockets,
}: EvaluateFindokGrundkOptions): {
  conflicts: FindokIdentityField[];
  unreadableDocket: boolean;
  matched: boolean;
} => {
  const allStammnrs = [...grundk.stammnrs, ...extraStammnrs];
  let stammnr: FindokIdentityComparison = "missing";
  if (allStammnrs.length > 0) {
    stammnr = allStammnrs.every((value) => value === stammnrText)
      ? "agrees"
      : "conflicts";
  }
  let behoerde: FindokIdentityComparison = "missing";
  if (listedAuthority !== "" && grundk.authorities.length > 0) {
    behoerde = grundk.authorities.every(
      (value) => value.toLocaleLowerCase("de-AT") === listedAuthority,
    )
      ? "agrees"
      : "conflicts";
  }
  let day: FindokIdentityComparison = "missing";
  if (grundk.days.length > 0) {
    day = grundk.days.every((value) => value === decisionDate)
      ? "agrees"
      : "conflicts";
  }
  // A docket line proves identity only when both sides were read by the strict
  // parser and agree. Identical unread lines carry no docket proof and count as
  // missing (so stammnr, ECLI, authority, and day decide); differing unread
  // lines stay unreadable.
  const parsedDocket = compareFindokDocketSides(
    listedDockets,
    parseFindokDocketSide(grundk.dockets),
  );
  const rawDocket: FindokDocketComparison =
    parsedDocket === "unreadable" &&
    exactDocketLinesEqual(listedRawDockets, grundk.dockets)
      ? "missing"
      : parsedDocket;
  const unreadableDocket = rawDocket === "unreadable";
  const docket: FindokIdentityComparison =
    rawDocket === "unreadable" ? "conflicts" : rawDocket;
  const ecliDockets = [...listedRawDockets, ...grundk.dockets];
  const ecli: FindokIdentityComparison = grundk.eclis.some(
    (value) =>
      classifyFindokEcli(value, {
        listedAuthority,
        decisionDate,
        rawDockets: ecliDockets,
      }) === "conflicts",
  )
    ? "conflicts"
    : "missing";

  const results = {
    stammnr,
    behoerde,
    day,
    docket,
    ecli,
  } as const satisfies Record<FindokIdentityField, FindokIdentityComparison>;

  const conflicts: FindokIdentityField[] = [];
  for (const field of [
    "stammnr",
    "behoerde",
    "day",
    "docket",
    "ecli",
  ] as const) {
    if (results[field] === "conflicts") {
      conflicts.push(field);
    }
  }
  const matched =
    conflicts.length === 0 &&
    (results.stammnr === "agrees" ||
      (results.docket === "agrees" &&
        (results.behoerde === "agrees" || results.day === "agrees")));
  return { conflicts, unreadableDocket, matched };
};

type EvaluateFindokSegmentOptions = {
  scope: FindokSegmentScope;
  stammnrText: string;
  listedAuthority: string;
  decisionDate: string;
  listedDockets: ParsedFindokDocketSide;
  listedRawDockets: readonly string[];
};

const evaluateFindokSegmentScope = ({
  scope,
  stammnrText,
  listedAuthority,
  decisionDate,
  listedDockets,
  listedRawDockets,
}: EvaluateFindokSegmentOptions): {
  conflicts: FindokIdentityField[];
  unreadableDocket: boolean;
  matched: boolean;
} => {
  const contributingGrundks = [...scope.grundks.values()].filter(
    (entry) => entry.contributing,
  );
  const contributingSegks = [...scope.segks.values()].filter(
    (entry) => entry.contributing,
  );
  const allSegkStammnrs = contributingSegks.flatMap((entry) => entry.stammnrs);
  const hasUnnumberedSegk =
    (contributingGrundks.length === 0 || contributingSegks.length > 1) &&
    contributingSegks.some((entry) => entry.stammnrs.length === 0);
  if (contributingGrundks.length === 0) {
    // Check the row's own docket line before taking the Segk-only stammnr path,
    // so an unreadable listing cannot silently pass without an unreadable warning.
    if (listedDockets.type === "unreadable") {
      const conflicts: FindokIdentityField[] = allSegkStammnrs.some(
        (value) => value !== stammnrText,
      )
        ? ["stammnr", "docket"]
        : ["docket"];
      return {
        conflicts,
        unreadableDocket: true,
        matched: false,
      };
    }
    if (allSegkStammnrs.length === 0 || hasUnnumberedSegk) {
      return {
        conflicts: allSegkStammnrs.some((value) => value !== stammnrText)
          ? ["stammnr"]
          : [],
        unreadableDocket: false,
        matched: false,
      };
    }
    return allSegkStammnrs.every((value) => value === stammnrText)
      ? { conflicts: [], unreadableDocket: false, matched: true }
      : { conflicts: ["stammnr"], unreadableDocket: false, matched: false };
  }
  const allConflicts = new Set<FindokIdentityField>();
  if (allSegkStammnrs.some((value) => value !== stammnrText)) {
    allConflicts.add("stammnr");
  }
  // A single Grundk in a Segment may share its Segment's Segk stammnr
  // (continuation); multiple Grundk in one Segment must each carry own evidence.
  const sharedSegkStammnrs =
    contributingGrundks.length === 1 ? allSegkStammnrs : [];
  let allMatched = !hasUnnumberedSegk;
  let anyUnreadableDocket = false;
  for (const grundk of contributingGrundks) {
    const { conflicts, unreadableDocket, matched } = evaluateFindokGrundk({
      grundk,
      extraStammnrs: sharedSegkStammnrs,
      stammnrText,
      listedAuthority,
      decisionDate,
      listedDockets,
      listedRawDockets,
    });
    for (const field of conflicts) {
      allConflicts.add(field);
    }
    if (unreadableDocket) {
      anyUnreadableDocket = true;
    }
    if (!matched) {
      allMatched = false;
    }
  }
  return {
    conflicts: [...allConflicts],
    unreadableDocket: anyUnreadableDocket,
    matched: allConflicts.size === 0 && allMatched,
  };
};

const collectUnknownFindokDocketPrefixes = (
  values: readonly string[],
): string[] => {
  const unknown = new Set<string>();
  const recordIfUnknown = (rawPrefix: string | undefined) => {
    if (rawPrefix === undefined) {
      return;
    }
    const prefix = rawPrefix.toLocaleLowerCase("de-AT");
    if (!isKnownFindokDocketPrefix(prefix)) {
      unknown.add(prefix);
    }
  };
  for (const raw of values) {
    const stripped = stripTrailingDots(
      stripTrailingUaMarker(
        stripTrailingNote(stripLeadingGz(normalizedFieldText(raw))),
      ),
    );
    if (stripped === "") {
      continue;
    }
    const normalized = normalizeSingleDocketDelimiters(stripped);
    const whole = WHOLE_FINDOK_DOCKET.exec(normalized);
    if (whole !== null) {
      recordIfUnknown(whole.groups?.["prefix"]);
      continue;
    }
    const sharedRange = SHARED_YEAR_RANGE.exec(normalized);
    if (sharedRange !== null) {
      recordIfUnknown(sharedRange.groups?.["prefix"]);
      recordIfUnknown(sharedRange.groups?.["prefix2"]);
      continue;
    }
    for (const part of splitWholeDocketParts(stripped)) {
      const partMatch = WHOLE_FINDOK_DOCKET.exec(
        normalizeSingleDocketDelimiters(part),
      );
      if (partMatch !== null) {
        recordIfUnknown(partMatch.groups?.["prefix"]);
      }
    }
  }
  return [...unknown].toSorted();
};

const checkFindokFiscalIdentity = (
  item: FindokDocumentItem,
  decisionDate: string,
  fiscalFields: ReturnType<typeof parseFindokFiscalEntry>["fiscalFields"],
): FindokFiscalIdentityCheck => {
  if (fiscalFields.type !== "present") {
    return { type: "not-a-decision" };
  }
  const contributing = collectFindokSegmentScopes(
    fiscalFields.occurrences,
  ).filter((scope) => scope.contributing);
  if (contributing.length === 0) {
    return { type: "not-a-decision" };
  }

  const stammnrText = String(item.stammNr);
  const listedAuthority = item.behoerde.trim().toLocaleLowerCase("de-AT");
  const listedRawDockets = [item.gz];
  const listedDockets = parseFindokDocketSide(listedRawDockets);
  const allRawDockets = [...listedRawDockets];
  for (const scope of contributing) {
    for (const grundk of scope.grundks.values()) {
      if (grundk.contributing) {
        for (const docket of grundk.dockets) {
          allRawDockets.push(docket);
        }
      }
    }
  }
  const unknownPrefixes = collectUnknownFindokDocketPrefixes(allRawDockets);
  if (unknownPrefixes.length > 0) {
    getIngestionDiagnosticsSink().warn(FINDOK_UNKNOWN_DOCKET_PREFIX, {
      adapterKey: ADAPTER_KEYS.AT_FINDOK,
      sourceDocumentId: item.dokumentId,
      prefixes: unknownPrefixes.join(","),
    });
  }
  const allConflicts = new Set<FindokIdentityField>();
  let anyUnreadableDocket = false;
  let anyUnidentified = false;

  for (const scope of contributing) {
    const { conflicts, unreadableDocket, matched } = evaluateFindokSegmentScope(
      {
        scope,
        stammnrText,
        listedAuthority,
        decisionDate,
        listedDockets,
        listedRawDockets,
      },
    );
    for (const field of conflicts) {
      allConflicts.add(field);
    }
    if (unreadableDocket) {
      anyUnreadableDocket = true;
    }
    if (conflicts.length === 0 && !matched) {
      anyUnidentified = true;
    }
  }

  if (allConflicts.size > 0) {
    return {
      type: "mismatch",
      fields: [...allConflicts],
      outcome:
        anyUnreadableDocket &&
        allConflicts.size === 1 &&
        allConflicts.has("docket")
          ? "unreadable-docket"
          : "mismatch",
    };
  }
  if (anyUnidentified) {
    return { type: "missing-identity", fields: ["stammnr", "docket"] };
  }
  return { type: "matched" };
};

const checkFindokDetailIdentity = (
  item: FindokDocumentItem,
  decisionDate: string,
  parseResult: ReturnType<typeof readFindokDecisionEntry>,
): FindokIdentityCheck => {
  if (
    parseResult.type === "partial" &&
    parseResult.value.fiscalFields.type === "present" &&
    parseResult.value.fiscalFields.groups.type !== "present" &&
    parseResult.value.fiscalFields.segments.type !== "present"
  ) {
    return { type: "not-a-decision", partial: parseResult.value };
  }
  const fiscalCheck = checkFindokFiscalIdentity(
    item,
    decisionDate,
    parseResult.value.fiscalFields,
  );
  if (fiscalCheck.type === "mismatch") {
    return fiscalCheck;
  }
  if (fiscalCheck.type === "missing-identity") {
    return fiscalCheck;
  }
  if (parseResult.type === "partial") {
    return { type: "not-a-decision", partial: parseResult.value };
  }
  if (fiscalCheck.type === "not-a-decision") {
    return { type: "missing-identity", fields: ["stammnr", "docket"] };
  }
  return { type: "matched", parsed: parseResult.value };
};

type VerifiedFindokHeadnotes = {
  headnotes: ReturnType<typeof parseFindokHeadnoteXml> | undefined;
  refused: boolean;
  status:
    | typeof DETAIL_STATUS.IDENTITY_MISMATCH
    | typeof DETAIL_STATUS.IDENTITY_MISSING
    | typeof DETAIL_STATUS.UNREADABLE_DOCKET
    | undefined;
};

const verifyFindokHeadnotes = (
  item: FindokDocumentItem,
  decisionDate: string,
  headnoteXml: FiscalMember,
): VerifiedFindokHeadnotes => {
  if (typeof headnoteXml !== "string") {
    return { headnotes: undefined, refused: false, status: undefined };
  }
  const parsed = parseFindokHeadnoteXml(headnoteXml);
  const check = checkFindokFiscalIdentity(
    item,
    decisionDate,
    parsed.fiscalFields,
  );
  switch (check.type) {
    case "matched":
    case "not-a-decision":
      return { headnotes: parsed, refused: false, status: undefined };
    case "mismatch":
      getIngestionDiagnosticsSink().warn(FINDOK_DETAIL_IDENTITY_MISMATCH, {
        adapterKey: ADAPTER_KEYS.AT_FINDOK,
        sourceDocumentId: item.dokumentId,
        member: "headnote-xml",
        mismatchedFields: check.fields.join(","),
        outcome: check.outcome,
      });
      return {
        headnotes: undefined,
        refused: true,
        status:
          check.outcome === "unreadable-docket"
            ? DETAIL_STATUS.UNREADABLE_DOCKET
            : DETAIL_STATUS.IDENTITY_MISMATCH,
      };
    case "missing-identity":
      getIngestionDiagnosticsSink().warn(FINDOK_DETAIL_IDENTITY_MISMATCH, {
        adapterKey: ADAPTER_KEYS.AT_FINDOK,
        sourceDocumentId: item.dokumentId,
        member: "headnote-xml",
        mismatchedFields: check.fields.join(","),
        outcome: "missing-identity",
      });
      return {
        headnotes: undefined,
        refused: true,
        status: DETAIL_STATUS.IDENTITY_MISSING,
      };
    default:
      check satisfies never;
      return panic(`Unhandled Findok headnote identity check`);
  }
};

const memberAbsence = (member: FiscalMember) => {
  if (typeof member !== "object") {
    return { type: "missing" } as const;
  }
  return member.reason === DECODE_FAILURE.reason ? DECODE_FAILURE : member;
};

const fiscalMetadata = (
  decision: ReturnType<typeof parseFindokFiscalEntry> | undefined,
  headnotes: ReturnType<typeof parseFindokHeadnoteXml> | undefined,
  entries: AtFindokDecisionPayloads & {
    ecliContext?: FindokEcliContext | undefined;
  } = {},
) => ({
  ...sanitizeStoredFindokEcli(decision?.ecli, entries.ecliContext),
  validUntil: decision?.envelope?.validUntil,
  officiallyPublished: decision?.envelope?.officiallyPublished,
  originalCaseNumber: decision?.envelope?.originalCaseNumber,
  versionNumber: decision?.envelope?.versionNumber,
  findokGid: decision?.envelope?.globalId,
  modified: decision?.envelope?.lastChangedAt,
  published: decision?.envelope?.publishedAt,
  keywords: decision?.keywords,
  references: decision?.references,
  subjectCodes: decision?.subjectCodes,
  statutes: decision?.statutes,
  fiscalFields: {
    decision: decision?.fiscalFields ?? memberAbsence(entries.documentXml),
    headnote: headnotes?.fiscalFields ?? memberAbsence(entries.headnoteXml),
  },
  headnoteKeywords: headnotes?.keywords,
  headnoteReferences: headnotes?.references,
  headnoteSubjectCodes: headnotes?.subjectCodes,
  headnoteNumbers: headnotes?.headnoteNumbers,
  headnoteStatutes: headnotes?.statutes,
});

type ListingOnlyEntries = AtFindokDecisionPayloads & {
  projection?: ReturnType<typeof parseFindokFiscalEntry>;
  verifiedHeadnotes?: VerifiedFindokHeadnotes;
};

const resolveListingOnlyFiscal = (
  reason: (typeof DETAIL_STATUS)[keyof typeof DETAIL_STATUS],
  entries: ListingOnlyEntries | undefined,
  item: FindokListingPayload["item"],
) => {
  const refusedDetail =
    reason === DETAIL_STATUS.IDENTITY_MISMATCH ||
    reason === DETAIL_STATUS.IDENTITY_MISSING ||
    reason === DETAIL_STATUS.UNREADABLE_DOCKET;
  if (refusedDetail) {
    return {
      headnotes: undefined,
      parsed: undefined,
      fiscal: fiscalMetadata(undefined, undefined, {}),
      trustedHeadnoteMember: undefined,
      headnoteStatus: undefined,
    };
  }
  const verified = entries?.verifiedHeadnotes;
  const headnoteRefused = verified?.refused === true;
  const trustedHeadnoteMember = headnoteRefused
    ? undefined
    : entries?.headnoteXml;
  const headnotes =
    !headnoteRefused && typeof entries?.headnoteXml === "string"
      ? (verified?.headnotes ?? parseFindokHeadnoteXml(entries.headnoteXml))
      : undefined;
  const parsed =
    typeof entries?.documentXml === "string"
      ? (entries.projection ??
        parseFindokFiscalEntry(entries.documentXml, "decision"))
      : undefined;
  const ecliContext =
    item.type === "quarantine"
      ? undefined
      : buildFindokEcliContext(item, parseDate(item.appdat), parsed);
  return {
    headnotes,
    parsed,
    fiscal: fiscalMetadata(parsed, headnotes, {
      documentXml: entries?.documentXml,
      headnoteXml: trustedHeadnoteMember,
      ecliContext,
    }),
    trustedHeadnoteMember,
    headnoteStatus: verified?.status,
  };
};

const listingIdentity = (
  sourceDocumentId: string,
  reason: (typeof DETAIL_STATUS)[keyof typeof DETAIL_STATUS],
) => {
  switch (reason) {
    case DETAIL_STATUS.IDENTITY_MISMATCH:
    case DETAIL_STATUS.IDENTITY_MISSING:
    case DETAIL_STATUS.UNREADABLE_DOCKET:
      return unverifiedListing(sourceDocumentId, reason);
    case DETAIL_STATUS.ITEM_BUILD_FAILED:
    case DETAIL_STATUS.PARTIAL:
    case DETAIL_STATUS.NOT_FETCHED:
    case DETAIL_STATUS.NOT_FOUND:
    case DETAIL_STATUS.GONE:
    case DETAIL_STATUS.NO_PUBLISHER_ID:
      return {
        fields: { sourceDocumentId, isListingOnly: true },
        metadata: { detailStatus: reason },
      } as const;
    default:
      reason satisfies never;
      return panic(`Unhandled Findok detail status: ${String(reason)}`);
  }
};

const buildListingOnly = (
  payload: FindokListingPayload,
  reason: (typeof DETAIL_STATUS)[keyof typeof DETAIL_STATUS],
  entries?: ListingOnlyEntries,
): IngestionResult => {
  const { item, collection } = payload;
  const { headnotes, parsed, fiscal, trustedHeadnoteMember, headnoteStatus } =
    resolveListingOnlyFiscal(reason, entries, item);
  if (item.type === "quarantine") {
    const raw = storedRaw({ item, ...entries });
    const caseNumber = isRecord(item.raw)
      ? optionalString(item.raw["gz"])
      : undefined;
    const court =
      (isRecord(item.raw) ? optionalString(item.raw["behoerde"]) : undefined) ??
      "";
    return attributedDecision({
      sourceDocumentId: item.dokumentId,
      caseNumber: caseNumber ?? item.dokumentId,
      caseNumberIsPlaceholder: caseNumber === undefined,
      court,
      isListingOnly: true,
      country: ADAPTER_MANIFESTS[ADAPTER_KEYS.AT_FINDOK].country,
      language: LANGUAGE,
      sourceUrl: COLLECTIONS[collection].manifestUrl,
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      metadata: checkedDecisionMetadata({
        collection,
        detailStatus: DETAIL_STATUS.ITEM_BUILD_FAILED,
        listingFailure: item.reason,
        ...fiscal,
      }),
      rawHash: hashContent(raw.sourceRaw),
      documentAst: EMPTY_AST,
      parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.AT_FINDOK],
      ...raw,
    });
  }
  const textFailure =
    entries?.documentXml !== undefined
      ? TEXT_ABSENCE_REASON.PARSE_FAILED
      : TEXT_ABSENCE_REASON.NOT_PUBLISHED;
  const partial = reason === DETAIL_STATUS.PARTIAL;
  const decisionDate = parseDate(item.appdat);
  const raw = storedRaw({ item, ...entries });
  const { fields, metadata } = listingIdentity(item.dokumentId, reason);
  return attributedDecision({
    ...fields,
    sourceDocumentIdRepairAliases: item.sourceDocumentIdRepairAliases,
    caseNumber: item.gz,
    court: item.behoerde,
    country: ADAPTER_MANIFESTS[ADAPTER_KEYS.AT_FINDOK].country,
    language: LANGUAGE,
    decisionDate,
    decisionType: item.dokumenttyp.toLocaleLowerCase("de-AT"),
    sourceUrl: artifactUrl(item.pathPdf),
    documentUrl: artifactUrl(item.pathPdf),
    // A rejected manifest title must still be validated on replay.
    ...decisionFields({
      item,
      decision: partial ? parsed : undefined,
      headnotes,
      member: trustedHeadnoteMember,
      headnoteRefused: entries?.verifiedHeadnotes?.refused === true,
    }),
    metadata: checkedDecisionMetadata({
      collection,
      stammNr: item.stammNr,
      archivePath: item.pathZip,
      validFrom: item.gueltigAb,
      inFindokSince: item.inFindokSeitDate,
      ...metadata,
      ...(headnoteStatus !== undefined
        ? { headnoteDetailStatus: headnoteStatus }
        : {}),
      ...fiscal,
      fiscalFields: {
        ...fiscal.fiscalFields,
        textFailure: partial ? textFailure : undefined,
      },
    }),
    rawHash: hashContent(raw.sourceRaw),
    documentAst: EMPTY_AST,
    parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.AT_FINDOK],
    ...raw,
  });
};

type DecisionFieldsOptions = {
  item: FindokDocumentItem;
  decision: ReturnType<typeof parseFindokFiscalEntry> | undefined;
  headnotes: ReturnType<typeof parseFindokHeadnoteXml> | undefined;
  member: FiscalMember;
  headnoteRefused?: boolean | undefined;
};

const decisionFields = ({
  item,
  decision,
  headnotes,
  member,
  headnoteRefused = false,
}: DecisionFieldsOptions) => {
  let observationDetail:
    | typeof OBSERVATION_DETAIL.SECONDARY_PENDING
    | typeof OBSERVATION_DETAIL.SECONDARY_REFUSED
    | undefined;
  if (
    typeof member === "object" ||
    headnotes?.fiscalFields.type === "invalid"
  ) {
    observationDetail = OBSERVATION_DETAIL.SECONDARY_PENDING;
  } else if (headnoteRefused) {
    // Rank 1 (below complete=2, above listing-only=0): protects a held
    // complete headnote while still allowing a listing-only row to receive
    // valid decision text.
    observationDetail = OBSERVATION_DETAIL.SECONDARY_REFUSED;
  }
  const { ecli } = sanitizeStoredFindokEcli(
    decision?.ecli,
    buildFindokEcliContext(item, parseDate(item.appdat), decision),
  );
  return {
    ...(observationDetail !== undefined ? { observationDetail } : {}),
    ecli,
    textFields: {
      ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      summary: findokTitleField(decision?.betreff ?? item.titel),
      legalSentence:
        headnoteRefused ||
        (headnotes !== undefined && headnotes.legalSentence === undefined) ||
        typeof member === "object"
          ? absentTextField(TEXT_ABSENCE_REASON.PARSE_FAILED)
          : sourceTextField(ADAPTER_KEYS.AT_FINDOK, headnotes?.legalSentence),
    } satisfies DecisionTextFields,
  };
};

type BuildDecisionOptions = {
  cursor: string | null;
  dependencies: AtFindokDependencies;
  payload: FindokListingPayload;
  signal?: AbortSignal | undefined;
};

const readFiscalArchive = async (compressed: Uint8Array, stammNr: number) =>
  await Result.tryPromise({
    try: async () => {
      const archive = await loadDocxArchive(compressed, {
        entryValidation: "on-read",
        maxEntries: 20,
        maxEntryBytes: XML_MEMBER_BYTES,
        maxTotalBytes: FISCAL_ARCHIVE_WORK_BYTES,
      });
      const member = async (path: string): Promise<FiscalMember> => {
        const result = await Result.tryPromise(
          async () => await archive.readEntryUint8(path),
        );
        if (result.isErr()) {
          return { ...MEMBER_FAILURE, archiveHash: hashContent(compressed) };
        }
        const bytes = result.value;
        if (bytes === null) {
          return undefined;
        }
        const decoded = Result.try(() =>
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            bytes,
          ),
        );
        return decoded.isErr() ? { ...DECODE_FAILURE, bytes } : decoded.value;
      };
      return {
        documentXml: await member(`Gesamt/${stammNr}.Entscheidungstext.xml`),
        headnoteXml: await member(`Gesamt/${stammNr}.Rechtssaetze.xml`),
      };
    },
    catch: (cause) =>
      cause instanceof DocxArchiveError
        ? cause
        : new DocxArchiveError({
            message: "Findok archive could not be opened",
            reason: "load-failed",
            cause,
          }),
  });

type FindokBuild =
  | { type: "full"; decision: IngestionResult }
  | { type: "partial"; decision: IngestionResult }
  | { type: "listing"; decision: IngestionResult };

const buildDecision = async ({
  cursor,
  dependencies,
  payload,
  signal,
}: BuildDecisionOptions): Promise<FindokBuild> => {
  const { item } = payload;
  if (item.type === "quarantine") {
    return {
      type: "listing",
      decision: buildListingOnly(payload, DETAIL_STATUS.ITEM_BUILD_FAILED),
    };
  }
  if (item.sourceDocumentIdRepairAliases === undefined) {
    return {
      type: "listing",
      decision: buildListingOnly(payload, DETAIL_STATUS.NO_PUBLISHER_ID),
    };
  }
  const listing = buildListingOnly(payload, DETAIL_STATUS.NOT_FETCHED);
  if (listing.plainTextOutcome.type === "item_build_failed") {
    return { type: "listing", decision: listing };
  }
  await dependencies.sleep(FINDOK_REQUEST_INTERVAL_MS);
  const outcome = await dependencies.request(artifactUrl(item.pathZip), {
    headers: { Accept: "application/zip" },
    redirect: "error",
    fetchStage: "document",
    adapterKey: ADAPTER_KEYS.AT_FINDOK,
    signal,
    timeoutMs: ADAPTER_TIMEOUT.REQUEST,
  });
  if (outcome.type === "absent") {
    return {
      type: "listing",
      decision: buildListingOnly(
        payload,
        outcome.evidence === "http-410"
          ? DETAIL_STATUS.GONE
          : DETAIL_STATUS.NOT_FOUND,
      ),
    };
  }
  if (outcome.type !== "present") {
    return await Promise.reject(
      unreadPublisherError({
        outcome,
        adapterKey: ADAPTER_KEYS.AT_FINDOK,
        cursor,
        message: "Findok detail request failed",
      }),
    );
  }
  const response = outcome.value;
  const context = { adapterKey: ADAPTER_KEYS.AT_FINDOK, cursor };
  const pageEvidence = {
    ...context,
    headers: response.headers,
    httpStatus: response.status,
    refusalScope: "document",
  } as const;
  const header = checkPublisherPageRefusalHeader(pageEvidence);
  if (header.isErr()) {
    await releaseRejectedPublisherBody(response);
    return requireCheckedPublisherPage(
      await settleCheckedPublisherPage(
        Result.err(header.error),
        context,
        signal,
      ),
    );
  }
  const captured = await Result.tryPromise({
    try: async () =>
      response.body === null
        ? new Uint8Array()
        : await readStreamBounded(response.body, MAX_ARCHIVE_BYTES),
    catch: (cause) => cause,
  });
  signal?.throwIfAborted();
  if (captured.isErr()) {
    return await Promise.reject(
      unreadPublisherError({
        outcome: {
          type: "unavailable",
          cause: { kind: "thrown", error: captured.error },
        },
        ...context,
        message: "Findok archive could not be read",
      }),
    );
  }
  const compressed = captured.value;
  const validatedPage = await settleCheckedPublisherPage(
    validatePublisherPage({
      body: compressed,
      headers: response.headers,
      httpStatus: response.status,
      ...context,
      refusalScope: "document",
      isEmpty: () => false,
      expectation: { kind: "zip", minBytes: 22 },
    }),
    context,
    signal,
  );
  if (validatedPage.isErr()) {
    throw validatedPage.error;
  }
  const artifact = await readFiscalArchive(compressed, item.stammNr);
  signal?.throwIfAborted();
  // The HTTP headers and refusal checks belong to the ZIP. Each member
  // has its own XML parser outcome, independent of the sibling's bytes.
  const members = requireCheckedPublisherPage(
    await settleCheckedPublisherPage(
      readPublisherBytesPage({
        body: compressed,
        ...pageEvidence,
        isEmpty: () => false,
        inspect: () =>
          artifact.isErr() ||
          (artifact.value.documentXml === undefined &&
            artifact.value.headnoteXml === undefined)
            ? Result.err({
                type: "expected-content-invalid",
                cause: artifact.isErr() ? artifact.error : undefined,
              })
            : Result.ok(artifact.value),
      }),
      context,
      signal,
    ),
  );
  const checked = assembleAtFindokDecision(payload, members);
  if (checked.metadata["detailStatus"] === DETAIL_STATUS.PARTIAL) {
    return { type: "partial", decision: checked };
  }
  return checked.isListingOnly === true
    ? { type: "listing", decision: checked }
    : { type: "full", decision: checked };
};

/** The archive entries this service serves for one decision. */
export type AtFindokDecisionPayloads = {
  readonly documentXml?: FiscalMember;
  /** The headnote entry, where the archive carried one. */
  readonly headnoteXml?: FiscalMember;
};

/**
 * Build one decision from the entries the archive carried.
 *
 * Split from the fetching above so the row a crawl writes and the row built
 * from stored entries are the same row.
 */
export const assembleAtFindokDecision = (
  payload: FindokListingPayload,
  { documentXml, headnoteXml }: AtFindokDecisionPayloads,
): IngestionResult => {
  const { item, collection } = payload;
  if (item.type === "quarantine") {
    return buildListingOnly(payload, DETAIL_STATUS.ITEM_BUILD_FAILED, {
      documentXml,
      headnoteXml,
    });
  }
  const raw = storedRaw({ item, documentXml, headnoteXml });
  const listing = buildListingOnly(payload, DETAIL_STATUS.NOT_FETCHED);
  if (listing.plainTextOutcome.type === "item_build_failed") {
    return buildListingOnly(payload, DETAIL_STATUS.ITEM_BUILD_FAILED, {
      documentXml,
      headnoteXml,
    });
  }
  const decisionDate = parseDate(item.appdat);
  if (decisionDate === undefined) {
    panic("validated Findok manifest date became invalid");
  }
  if (documentXml === undefined && headnoteXml === undefined) {
    return listing;
  }
  if (typeof documentXml !== "string") {
    const verifiedHeadnotes = verifyFindokHeadnotes(
      item,
      decisionDate,
      headnoteXml,
    );
    return buildListingOnly(payload, DETAIL_STATUS.PARTIAL, {
      documentXml,
      headnoteXml,
      verifiedHeadnotes,
    });
  }
  const decisionType = item.dokumenttyp.toLocaleLowerCase("de-AT");
  const parseResult = readFindokDecisionEntry({
    caseNumber: item.gz,
    court: item.behoerde,
    decisionDate,
    decisionType,
    sourceDocumentId: item.dokumentId,
    sourceUrl: artifactUrl(item.pathPdf),
    xml: documentXml,
  });
  const identityCheck = checkFindokDetailIdentity(
    item,
    decisionDate,
    parseResult,
  );
  switch (identityCheck.type) {
    case "not-a-decision": {
      const verifiedHeadnotes = verifyFindokHeadnotes(
        item,
        decisionDate,
        headnoteXml,
      );
      return buildListingOnly(payload, DETAIL_STATUS.PARTIAL, {
        projection: identityCheck.partial,
        documentXml,
        headnoteXml,
        verifiedHeadnotes,
      });
    }
    case "mismatch":
      getIngestionDiagnosticsSink().warn(FINDOK_DETAIL_IDENTITY_MISMATCH, {
        adapterKey: ADAPTER_KEYS.AT_FINDOK,
        sourceDocumentId: item.dokumentId,
        member: "document-xml",
        mismatchedFields: identityCheck.fields.join(","),
        outcome: identityCheck.outcome,
      });
      return buildListingOnly(
        payload,
        identityCheck.outcome === "unreadable-docket"
          ? DETAIL_STATUS.UNREADABLE_DOCKET
          : DETAIL_STATUS.IDENTITY_MISMATCH,
        {
          documentXml,
          headnoteXml,
        },
      );
    case "missing-identity":
      getIngestionDiagnosticsSink().warn(FINDOK_DETAIL_IDENTITY_MISMATCH, {
        adapterKey: ADAPTER_KEYS.AT_FINDOK,
        sourceDocumentId: item.dokumentId,
        member: "document-xml",
        mismatchedFields: identityCheck.fields.join(","),
        outcome: "missing-identity",
      });
      return buildListingOnly(payload, DETAIL_STATUS.IDENTITY_MISSING, {
        documentXml,
        headnoteXml,
      });
    case "matched":
      break;
  }
  const { parsed } = identityCheck;
  if (parsed.textFidelity !== undefined) {
    getIngestionDiagnosticsSink().error(AST_CONTENT_LOST, {
      parser: ADAPTER_KEYS.AT_FINDOK,
      caseNumber: item.gz,
      language: LANGUAGE,
      url: artifactUrl(item.pathPdf),
      codes: "TEXT_FIDELITY_MISMATCH",
      fidelity: parsed.textFidelity.status,
      missingChars: parsed.textFidelity.missingChars,
      extraChars: parsed.textFidelity.extraChars,
      firstDifferenceAt: parsed.textFidelity.firstDifferenceAt,
    });
  }
  const verifiedHeadnotes = verifyFindokHeadnotes(
    item,
    decisionDate,
    headnoteXml,
  );
  const headnotes = verifiedHeadnotes.headnotes;
  const trustedHeadnoteMember = verifiedHeadnotes.refused
    ? undefined
    : headnoteXml;
  const ecliContext = buildFindokEcliContext(item, decisionDate, parsed);
  const { ecli: storedEcli } = sanitizeStoredFindokEcli(
    parsed.ecli,
    ecliContext,
  );
  const astMeta = parsed.documentAst.metadata;
  const documentAst =
    "ecli" in astMeta && (storedEcli ?? null) !== astMeta.ecli
      ? {
          ...parsed.documentAst,
          metadata: {
            ...astMeta,
            ecli: storedEcli ?? null,
          },
        }
      : parsed.documentAst;
  return attributedDecision({
    sourceDocumentId: item.dokumentId,
    sourceDocumentIdRepairAliases: item.sourceDocumentIdRepairAliases,
    caseNumber: item.gz,
    court: item.behoerde,
    country: ADAPTER_MANIFESTS[ADAPTER_KEYS.AT_FINDOK].country,
    language: LANGUAGE,
    decisionDate,
    decisionType,
    fulltext: parsed.fulltext,
    sourceUrl: artifactUrl(item.pathPdf),
    documentUrl: artifactUrl(item.pathPdf),
    ...decisionFields({
      item,
      decision: parsed,
      headnotes,
      member: trustedHeadnoteMember,
      headnoteRefused: verifiedHeadnotes.refused,
    }),
    metadata: checkedDecisionMetadata({
      collection,
      court: item.behoerde,
      decisionDate,
      decisionType,
      stammNr: item.stammNr,
      archivePath: item.pathZip,
      validFrom: item.gueltigAb,
      inFindokSince: item.inFindokSeitDate,
      ...(verifiedHeadnotes.status === undefined
        ? {}
        : { headnoteDetailStatus: verifiedHeadnotes.status }),
      ...fiscalMetadata(parsed, headnotes, {
        documentXml,
        headnoteXml: trustedHeadnoteMember,
        ecliContext,
      }),
      ...(parsed.textFidelity === undefined
        ? {}
        : { textFidelity: parsed.textFidelity }),
    }),
    rawHash: hashContent(raw.sourceRaw),
    documentAst,
    sections: sectionsFromAst(parsed.documentAst.blocks),
    parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.AT_FINDOK],
    ...raw,
  });
};

const listReconciliationPage = async (
  loadManifest: ManifestLoader,
  { slice, page, signal }: ReconciliationSlicePageOptions,
): Promise<ReconciliationSlicePage> => {
  const parts = sliceParts(slice);
  if (parts === undefined || !Number.isSafeInteger(page) || page < 0) {
    throw new AdapterFetchError({
      message: `Invalid Findok reconciliation page: ${slice}/${page}`,
      adapterKey: ADAPTER_KEYS.AT_FINDOK,
      cursor: slice,
    });
  }
  const { manifest } = await loadManifest(parts.collection, signal);
  const items = itemsForSlice(manifest, parts.year);
  const start = page * RECONCILIATION_PAGE_SIZE;
  return {
    items: items.slice(start, start + RECONCILIATION_PAGE_SIZE).map((item) => ({
      identity: { type: "document", sourceDocumentId: item.dokumentId },
      payload: {
        collection: parts.collection,
        item: item.type === "document" ? item.raw : item,
      },
    })),
    totalPages:
      items.length === 0
        ? 0
        : Math.ceil(items.length / RECONCILIATION_PAGE_SIZE),
  };
};

// The canary gets the verbatim stored manifest row, not reconciliation's
// in-memory wrapper. Only an active record with the publisher's UUID qualifies.
const payloadOfStoredListing = (
  raw: unknown,
): FindokListingPayload | undefined => {
  const item = manifestItem(raw);
  if (
    item === undefined ||
    !item.gueltig ||
    item.sourceDocumentIdRepairAliases === undefined
  ) {
    return undefined;
  }
  switch (item.behoerde) {
    case "BFG":
      return { collection: "bfg", item };
    case "UFS":
      return { collection: "ufs", item };
    default:
      return undefined;
  }
};

const parseListingPayload = (
  value: unknown,
): FindokListingPayload | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const collection = value["collection"];
  if (collection !== "bfg" && collection !== "ufs") {
    return payloadOfStoredListing(value);
  }
  const candidate = value["item"];
  if (isRecord(candidate) && candidate["type"] === "quarantine") {
    const dokumentId = candidate["dokumentId"];
    const reason = candidate["reason"];
    const year = candidate["year"];
    if (
      typeof dokumentId !== "string" ||
      !dokumentId.startsWith(QUARANTINE_ID_PREFIX) ||
      !isPersistableSourceDocumentId(dokumentId) ||
      typeof year !== "number" ||
      !Number.isSafeInteger(year) ||
      (reason !== "invalid-listing-member" &&
        reason !== "duplicate-document-id")
    ) {
      return undefined;
    }
    return {
      collection,
      item: {
        type: "quarantine",
        dokumentId,
        reason,
        year,
        raw: candidate["raw"],
      },
    };
  }
  // Older queued listings include the normalized wrapper. Build from the
  // publisher row inside it, just as a new listing does.
  const raw =
    isRecord(candidate) &&
    candidate["type"] === "document" &&
    isRecord(candidate["raw"])
      ? candidate["raw"]
      : candidate;
  const item = manifestItem(raw);
  return item === undefined ? undefined : { collection, item };
};

/**
 * Every payload this service serves for one decision, and whether the row
 * keeps it.
 *
 * The crawl reads a manifest row and the archive the row points at, and the
 * archive holds two documents: the decision text and the headnotes filed with
 * it. All three are kept as named parts, so a reader of a stored row can tell
 * which response it is holding and a field captured later is recoverable
 * without asking the ministry again.
 */
const SOURCE_SURFACES = [
  "listing",
  "document-zip",
  "document-xml",
  "headnote-xml",
  "document-pdf",
  "web-document",
] as const;

const AT_FINDOK_SOURCE_SURFACES = {
  surfaces: {
    listing: storedSourceSurface(FINDOK_PART.LISTING),
    "document-zip": excludedSourceSurface(
      "the archive is the transport for the document entries below; the entries are the payloads",
    ),
    "document-xml": storedSourceSurface(FINDOK_PART.DOCUMENT_XML),
    "headnote-xml": storedSourceSurface(FINDOK_PART.HEADNOTE_XML),
    "document-pdf": excludedSourceSurface(
      "a heavier rendition of the same text the archive's document entry states",
    ),
    "web-document": excludedSourceSurface(
      "its address carries a session-flow token, so it cannot be constructed, and the page blends material from other publishers",
    ),
  } as const satisfies Record<
    (typeof SOURCE_SURFACES)[number],
    SourceSurfaceDisposition
  >,
} as const satisfies SourceSurfaceCensus;

const SEGMENT_PATHS = {
  text: `Segk/${FINDOK_SEGMENT_TEXT.text}`,
  sentence: `Segk/${FINDOK_SEGMENT_TEXT.sentence}`,
  headnoteSentence: `headnote/Segk/${FINDOK_SEGMENT_TEXT.sentence}`,
} as const;

/**
 * Every field this service states for a decision, across its three payloads.
 *
 * The manifest row is spelled in this service's own JSON keys; both archive
 * entries can repeat a label with different values. Qualify the headnote
 * fields so its stored payload cannot be certified by the decision XML.
 */
const FINDOK_SOURCE_FIELDS_LIST = [
  "appdat",
  "behoerde",
  "dokumentId",
  "dokumenttyp",
  "gueltig",
  "gueltigAb",
  "gz",
  "inFindokSeit",
  "inFindokSeitDate",
  "pathPdf",
  "pathZip",
  "stammNr",
  "titel",
  "Grundk/appdat",
  "Grundk/appdatbis",
  "Grundk/av_veroeffentlicht",
  "Grundk/behoerde",
  "Grundk/betreff",
  "Grundk/doktyptxt",
  "Grundk/ecli",
  "Grundk/erstfass",
  "Grundk/fachaus_erf",
  "Grundk/fsgnr",
  "Grundk/gid",
  "Grundk/gz",
  "Grundk/lastchangedat",
  "Grundk/matbez_erf",
  "Grundk/matnr_erf",
  "Grundk/ngesamt_erf",
  "Grundk/stammnr",
  "Grundk/uebersex_net",
  "Grundk/vadat",
  "Grundk/vgesamt_erf",
  "Grundk/vquelle_erf",
  "Segk/dok_fassungsnr",
  "Segk/dokformat",
  "Segk/fsgnr",
  "Segk/gid",
  "Segk/id_multifassung",
  "Segk/inkraftbis",
  "Segk/inkraftvon",
  "Segk/keinrs",
  "Segk/korrdat",
  "Segk/lastchangedat",
  "Segk/neuzdat",
  "Segk/ngesamt",
  "headnote/Segk/ngesamt",
  "Segk/rsnr",
  "headnote/Segk/rsnr",
  "Segk/segbez",
  "Segk/segnr2",
  "Segk/stammnr",
  SEGMENT_PATHS.text,
  SEGMENT_PATHS.sentence,
  "Segk/uebersex_net",
  SEGMENT_PATHS.headnoteSentence,
] as const;

type FindokSourceField = (typeof FINDOK_SOURCE_FIELDS_LIST)[number];

const FISCAL_METADATA = {
  disposition: "stored",
  target: { type: "metadata", key: "fiscalFields" },
} as const satisfies SourceFieldDisposition;

type FindokPublisherRecord = Readonly<Record<FindokSourceField, unknown>>;

const FINDOK_SOURCE_FIELDS = {
  appdat: {
    disposition: "stored",
    target: { type: "result", key: "decisionDate" },
  },
  behoerde: { disposition: "stored", target: { type: "result", key: "court" } },
  dokumentId: { disposition: "stored", target: { type: "identity" } },
  dokumenttyp: {
    disposition: "stored",
    target: { type: "result", key: "decisionType" },
  },
  gueltig: {
    disposition: "stored",
    target: {
      type: "raw",
      part: FINDOK_PART.LISTING,
      path: ["gueltig"],
      reason:
        "The stored source envelope retains this publisher listing field verbatim.",
    },
  },
  gueltigAb: {
    disposition: "stored",
    target: { type: "metadata", key: "validFrom" },
  },
  gz: {
    disposition: "stored",
    target: { type: "result", key: "caseNumber" },
  },
  inFindokSeit: {
    disposition: "stored",
    target: {
      type: "raw",
      part: FINDOK_PART.LISTING,
      path: ["inFindokSeit"],
      reason:
        "The stored source envelope retains this publisher listing field verbatim.",
    },
  },
  inFindokSeitDate: {
    disposition: "stored",
    target: { type: "metadata", key: "inFindokSince" },
  },
  pathPdf: {
    disposition: "stored",
    target: { type: "result", key: "documentUrl" },
  },
  pathZip: {
    disposition: "stored",
    target: { type: "metadata", key: "archivePath" },
  },
  stammNr: {
    disposition: "stored",
    target: { type: "metadata", key: "stammNr" },
  },
  titel: {
    disposition: "stored",
    target: { type: "textField", key: "summary" },
  },
  "Grundk/appdat": FISCAL_METADATA,
  "Grundk/appdatbis": {
    disposition: "stored",
    target: { type: "metadata", key: "validUntil" },
  },
  "Grundk/av_veroeffentlicht": {
    disposition: "stored",
    target: { type: "metadata", key: "officiallyPublished" },
  },
  "Grundk/behoerde": FISCAL_METADATA,
  "Grundk/betreff": {
    disposition: "stored",
    target: { type: "textField", key: "summary" },
  },
  "Grundk/doktyptxt": FISCAL_METADATA,
  "Grundk/ecli": {
    disposition: "stored",
    target: { type: "result", key: "ecli" },
  },
  "Grundk/erstfass": {
    disposition: "stored",
    target: { type: "metadata", key: "originalCaseNumber" },
  },
  "Grundk/fachaus_erf": {
    disposition: "stored",
    target: { type: "metadata", key: "keywords" },
  },
  "Grundk/fsgnr": {
    disposition: "stored",
    target: { type: "metadata", key: "versionNumber" },
  },
  "Grundk/gid": {
    disposition: "stored",
    target: { type: "metadata", key: "findokGid" },
  },
  "Grundk/gz": FISCAL_METADATA,
  "Grundk/lastchangedat": {
    disposition: "stored",
    target: { type: "metadata", key: "modified" },
  },
  "Grundk/matbez_erf": {
    disposition: "stored",
    target: { type: "metadata", key: "keywords" },
  },
  "Grundk/matnr_erf": {
    disposition: "stored",
    target: { type: "metadata", key: "subjectCodes" },
  },
  "Grundk/ngesamt_erf": {
    disposition: "stored",
    target: { type: "metadata", key: "statutes" },
  },
  "Grundk/stammnr": FISCAL_METADATA,
  "Grundk/uebersex_net": FISCAL_METADATA,
  "Grundk/vadat": {
    disposition: "stored",
    target: { type: "metadata", key: "published" },
  },
  "Grundk/vgesamt_erf": {
    disposition: "stored",
    target: { type: "metadata", key: "references" },
  },
  "Grundk/vquelle_erf": FISCAL_METADATA,
  "Segk/dok_fassungsnr": FISCAL_METADATA,
  "Segk/dokformat": FISCAL_METADATA,
  "Segk/fsgnr": FISCAL_METADATA,
  "Segk/gid": FISCAL_METADATA,
  "Segk/id_multifassung": FISCAL_METADATA,
  "Segk/inkraftbis": FISCAL_METADATA,
  "Segk/inkraftvon": FISCAL_METADATA,
  "Segk/keinrs": FISCAL_METADATA,
  "Segk/korrdat": FISCAL_METADATA,
  "Segk/lastchangedat": FISCAL_METADATA,
  "Segk/neuzdat": FISCAL_METADATA,
  "Segk/ngesamt": FISCAL_METADATA,
  "headnote/Segk/ngesamt": {
    disposition: "stored",
    target: { type: "metadata", key: "headnoteStatutes" },
  },
  "Segk/rsnr": FISCAL_METADATA,
  "headnote/Segk/rsnr": {
    disposition: "stored",
    target: { type: "metadata", key: "headnoteNumbers" },
  },
  "Segk/segbez": FISCAL_METADATA,
  "Segk/segnr2": FISCAL_METADATA,
  "Segk/stammnr": FISCAL_METADATA,
  [SEGMENT_PATHS.sentence]: FISCAL_METADATA,
  [SEGMENT_PATHS.text]: {
    disposition: "stored",
    target: { type: "document" },
  },
  "Segk/uebersex_net": FISCAL_METADATA,
  [SEGMENT_PATHS.headnoteSentence]: {
    disposition: "stored",
    target: { type: "textField", key: "legalSentence" },
  },
} as const satisfies Record<
  keyof FindokPublisherRecord,
  SourceFieldDisposition
>;

const HEADNOTE_FIELDS = Object.fromEntries(
  FINDOK_SOURCE_FIELDS_LIST.filter(
    (field) =>
      (field.startsWith("Grundk/") || field.startsWith("Segk/")) &&
      !Object.hasOwn(FINDOK_SOURCE_FIELDS, `headnote/${field}`),
  ).map((field) => [`headnote/${field}`, FISCAL_METADATA] as const),
);

/** Every field the stored envelope states, read from the payloads themselves. */
const listFindokSourceFields = (parts: SourceRawParts): readonly string[] => {
  const names = new Set<string>();
  const row: unknown = JSON.parse(parts[FINDOK_PART.LISTING] ?? "null");
  if (isRecord(row)) {
    for (const key of Object.keys(row)) {
      names.add(key.includes("/") ? `listing/${key}` : key);
    }
  }
  for (const part of [FINDOK_PART.DOCUMENT_XML, FINDOK_PART.HEADNOTE_XML]) {
    const xml = parts[part];
    if (xml === undefined) {
      continue;
    }
    const inventory = listFindokDocumentFields(xml);
    // Failed and empty members have a typed outcome in fiscalFields.
    if (inventory.type !== "present") {
      continue;
    }
    for (const field of inventory.names) {
      names.add(
        part === FINDOK_PART.HEADNOTE_XML ? `headnote/${field}` : field,
      );
    }
  }
  return [...names];
};

type BuildFindokPageItemsOptions = {
  slice: string;
  collection: FindokCollection;
  cursor: string | null;
  dependencies: AtFindokDependencies;
  pageItems: readonly FindokManifestItem[];
  prior: OrderedDocumentHoldState | undefined;
  signal?: AbortSignal | undefined;
};

type FindokDocumentWalk = {
  decisions: IngestionResult[];
  failures: ItemBuildFailure[];
  hold?: OrderedDocumentHold;
};

const buildFindokPageItems = async ({
  slice,
  collection,
  cursor,
  dependencies,
  pageItems,
  prior,
  signal,
}: BuildFindokPageItemsOptions): Promise<FindokDocumentWalk> => {
  const out: FindokDocumentWalk = { decisions: [], failures: [] };
  for (const item of pageItems) {
    const payload = { collection, item };
    const listing = () => buildListingOnly(payload, DETAIL_STATUS.NOT_FETCHED);
    if (prior?.documentId === item.dokumentId) {
      const heldListing = listing();
      if (
        isHeldRefusalDueForCanary(
          prior,
          heldListing,
          dependencies.now().getTime(),
        )
      ) {
        return { ...out, hold: { listing: heldListing, state: prior } };
      }
    }
    const outcome = await buildPlainTextItem({
      adapterKey: ADAPTER_KEYS.AT_FINDOK,
      rawListing: JSON.stringify(item.raw ?? null),
      decisionOf: (result) =>
        result.isOk() ? result.value.decision : undefined,
      build: async (): Promise<
        Result<
          { decision: IngestionResult; failed: boolean },
          AdapterFetchError
        >
      > => {
        const attempt = await Result.tryPromise({
          try: async () =>
            await buildDecision({ cursor, dependencies, payload, signal }),
          catch: (cause) => cause,
        });
        signal?.throwIfAborted();
        if (attempt.isErr()) {
          const error = attempt.error;
          if (error instanceof AdapterFetchError) {
            return Result.err(error);
          }
          return await Promise.reject(
            error instanceof Error
              ? error
              : new Error("Findok decision build failed", { cause: error }),
          );
        }
        const { decision } = attempt.value;
        return Result.ok({
          decision,
          failed: item.type === "quarantine",
        });
      },
    });
    if (outcome.type === "item_build_failed") {
      out.failures.push({
        kind: ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED,
        // A quarantined member's id is a synthetic key, not the publisher's.
        reference: item.type === "quarantine" ? null : item.dokumentId,
      });
      out.decisions.push(outcome.decision);
      continue;
    }
    if (outcome.value.isErr()) {
      const error = outcome.value.error;
      const hold = orderedDocumentFailure({ prior, listing: listing(), error });
      if (hold === undefined) {
        throw error;
      }
      return { ...out, hold };
    }
    const { decision, failed } = outcome.value.value;
    out.decisions.push(crawlDecision(decision, slice));
    if (failed) {
      out.failures.push({
        kind: ITEM_BUILD_FAILURE_KIND.LISTING_INVALID,
        reference: null,
      });
    }
  }
  return out;
};

const legacyFindokListingRevision = (payload: unknown) => {
  if (!isRecord(payload) || !isRecord(payload["item"])) {
    return null;
  }
  const item = payload["item"];
  return {
    collection: payload["collection"],
    content: {
      type: item["type"],
      appdat: item["appdat"],
      behoerde: item["behoerde"],
      dokumentId: item["dokumentId"],
      dokumenttyp: item["dokumenttyp"],
      gueltig: item["gueltig"],
      gueltigAb: item["gueltigAb"],
      gz: item["gz"],
      inFindokSeitDate: item["inFindokSeitDate"],
      pathPdf: item["pathPdf"],
      pathZip: item["pathZip"],
      stammNr: item["stammNr"],
      titel: item["titel"],
      reason: item["reason"],
    },
  };
};

// Manifest row content excludes snapshot generation, traversal coordinates, and repair aliases.
const findokListingRevision = (payload: unknown) => {
  const listing = parseListingPayload(payload);
  if (listing === undefined) {
    if (!isRecord(payload) || !isRecord(payload["item"])) {
      return null;
    }
    const collection = payload["collection"];
    const dokumentId = payload["item"]["dokumentId"];
    return (collection === "bfg" || collection === "ufs") &&
      typeof dokumentId === "string" &&
      isPersistableSourceDocumentId(dokumentId)
      ? { collection, content: { dokumentId } }
      : null;
  }
  const { item } = listing;
  if (item.type === "quarantine") {
    return {
      collection: listing.collection,
      content: item.raw,
    };
  }
  return {
    collection: listing.collection,
    content: {
      appdat: item.appdat,
      behoerde: item.behoerde,
      dokumentId: item.dokumentId,
      dokumenttyp: item.dokumenttyp,
      gueltig: item.gueltig,
      gueltigAb: item.gueltigAb,
      gz: item.gz,
      inFindokSeitDate: item.inFindokSeitDate,
      pathPdf: item.pathPdf,
      pathZip: item.pathZip,
      stammNr: item.stammNr,
      titel: item.titel,
    },
  };
};

const createFindokPageFetcher =
  (
    dependencies: AtFindokDependencies,
    loadManifest: ManifestLoader,
  ): SourceAdapter["fetchPage"] =>
  async (cursor, config, signal) => {
    let publisherRequest: SyncPage["publisherRequest"] = PUBLISHER_REQUEST.NONE;
    return (
      await Result.tryPromise({
        try: async () => {
          const state = decodeCursor(cursor, dependencies.now());
          if (state === undefined) {
            throw findokCursorError(
              `Invalid Findok cursor: ${cursor ?? "(none)"}`,
              cursor,
            );
          }
          const parts = sliceParts(state.slice);
          if (parts === undefined) {
            panic("validated Findok cursor has an invalid slice");
          }
          const manifestRead = await loadManifest(parts.collection, signal);
          const { manifest } = manifestRead;
          publisherRequest = manifestRead.publisherRequest;
          const pageDependencies = {
            ...dependencies,
            request: async (
              ...args: Parameters<AtFindokDependencies["request"]>
            ) => {
              if (publisherRequest !== PUBLISHER_REQUEST.ANSWERED) {
                publisherRequest = PUBLISHER_REQUEST.FAILED;
              }
              const outcome = await dependencies.request(...args);
              if (!(
                outcome.type === "unavailable" &&
                outcome.cause.kind === "thrown"
              )) {
                publisherRequest = PUBLISHER_REQUEST.ANSWERED;
              }
              return outcome;
            },
          };
          if (
            state.snapshotId !== null &&
            state.snapshotId !== manifest.snapshotId
          ) {
            return {
              decisions: [],
              nextCursor: encodeCursor(cursorForSlice(state.slice)),
            };
          }
          const allItems = itemsForSlice(manifest, parts.year);
          const expectedTotal = state.total ?? allItems.length;
          if (expectedTotal !== allItems.length) {
            return {
              decisions: [],
              nextCursor: encodeCursor(cursorForSlice(state.slice)),
            };
          }
          if (allItems.length === 0) {
            const next = atFindokNextSlice(state.slice, dependencies.now());
            const nextState = cursorForSlice(
              next ?? tipSlice(dependencies.now()),
            );
            return {
              decisions: [],
              nextCursor: encodeCursor(nextState),
            };
          }
          const totalPages = Math.ceil(allItems.length / CRAWL_PAGE_SIZE);
          const pageItems = allItems.slice(
            state.page * CRAWL_PAGE_SIZE,
            (state.page + 1) * CRAWL_PAGE_SIZE,
          );
          const offset =
            state.phase === CURSOR_PHASE.COLLECT ? (state.offset ?? 0) : 0;
          if (state.page >= totalPages || offset > pageItems.length) {
            throw findokCursorError(
              "Findok cursor points past the manifest page",
              cursor,
            );
          }
          const digest = listingDigest(state.digest, pageItems);
          if (state.phase === CURSOR_PHASE.VERIFY) {
            if (state.page + 1 < totalPages) {
              return {
                decisions: [],
                nextCursor: encodeCursor({
                  ...state,
                  digest,
                  page: state.page + 1,
                  snapshotId: manifest.snapshotId,
                  total: expectedTotal,
                }),
              };
            }
            if (digest !== state.expectedDigest) {
              return {
                decisions: [],
                nextCursor: encodeCursor(cursorForSlice(state.slice)),
              };
            }
            const next = atFindokNextSlice(state.slice, dependencies.now());
            return {
              decisions: [],
              nextCursor: encodeCursor(
                cursorForSlice(next ?? tipSlice(dependencies.now())),
              ),
            };
          }

          const { decisions, failures, hold } = await buildFindokPageItems({
            slice: state.slice,
            collection: parts.collection,
            cursor,
            dependencies: pageDependencies,
            pageItems: pageItems.slice(offset),
            prior: orderedDocumentHoldState(config),
            signal,
          });
          const collected = state.collected + decisions.length;
          const itemBuildFailures = failures;
          const nextPageCursor = (stored: number) =>
            state.page + 1 < totalPages
              ? encodeCursor({
                  collected: stored,
                  digest,
                  expectedDigest: null,
                  page: state.page + 1,
                  phase: CURSOR_PHASE.COLLECT,
                  slice: state.slice,
                  snapshotId: manifest.snapshotId,
                  total: expectedTotal,
                })
              : encodeCursor({
                  collected: stored,
                  digest: START_DIGEST,
                  expectedDigest: digest,
                  page: 0,
                  phase: CURSOR_PHASE.VERIFY,
                  slice: state.slice,
                  snapshotId: manifest.snapshotId,
                  total: expectedTotal,
                });
          if (hold !== undefined) {
            // Hash the whole manifest page only when it is settled. An offset
            // preserves its committed prefix without refetching those archives.
            const position = (row: number, stored: number) =>
              encodeCursor({
                slice: state.slice,
                page: state.page,
                digest: state.digest,
                collected: stored,
                expectedDigest: null,
                phase: CURSOR_PHASE.COLLECT,
                snapshotId: manifest.snapshotId,
                total: expectedTotal,
                offset: row,
              });
            const heldOffset = offset + decisions.length;
            const holdCursor = position(heldOffset, collected);
            return {
              decisions,
              itemBuildFailures,
              unreadItemsHoldCursor: holdCursor,
              orderedDocumentHold: {
                ...hold,
                resumeCursor:
                  heldOffset + 1 === pageItems.length
                    ? nextPageCursor(collected + 1)
                    : position(heldOffset + 1, collected + 1),
              },
              nextCursor: holdCursor,
            };
          }
          return {
            decisions,
            itemBuildFailures,
            nextCursor: nextPageCursor(collected),
          };
        },
        catch: adapterCatch(ADAPTER_KEYS.AT_FINDOK, cursor),
      })
    ).map((page) => ({ ...page, publisherRequest }));
  };

export const createAtFindokAdapter = (
  dependencyOverrides: Partial<AtFindokDependencies> = {},
): SourceAdapter & { readonly key: typeof ADAPTER_KEYS.AT_FINDOK } => {
  const dependencies = { ...DEFAULT_DEPENDENCIES, ...dependencyOverrides };
  const loadManifest = createManifestLoader(dependencies);
  return defineSourceAdapter({
    documentStage: "inline",
    key: ADAPTER_KEYS.AT_FINDOK,
    sourceSurfaces: AT_FINDOK_SOURCE_SURFACES,
    sourceFields: {
      status: "declared",
      fields: { ...FINDOK_SOURCE_FIELDS, ...HEADNOTE_FIELDS },
      listSourceFields: listFindokSourceFields,
    },
    language: LANGUAGE,
    minRequestIntervalMs: FINDOK_REQUEST_INTERVAL_MS,
    // 1 list request (15s) + 10 items x (1.5s gate + 10s request limit) = 130s waiting per page against 600s pageTimeoutMs and 900s maxCycleMs.
    pageTimeoutMs: 10 * 60_000,
    maxCycleMs: 15 * 60_000,
    maxSyncPages: 1,

    reconciliation: {
      revisionOf: findokListingRevision,
      revisionCompatibility: {
        previousRevisionOf: legacyFindokListingRevision,
      },
      heldRequiresDetail: true,
      identityOfStoredListing: (raw) =>
        payloadOfStoredListing(raw)?.item.dokumentId,
      firstSlice: `${COLLECTIONS.ufs.firstYear}-ufs`,
      sliceOf: tipSlice,
      nextSlice: (slice) => atFindokNextSlice(slice, dependencies.now()),
      previousSlice: atFindokPreviousSlice,
      tipWindowDays: 3,
      listSlicePage: async (options) =>
        await listReconciliationPage(loadManifest, options),
      buildDecision: async (
        value,
        signal,
      ): Promise<ReconciliationBuildOutcome> => {
        const payload = parseListingPayload(value);
        if (payload === undefined) {
          return { type: "unkeyable" };
        }
        if (
          payload.item.type === "quarantine" ||
          payload.item.sourceDocumentIdRepairAliases === undefined
        ) {
          return { type: "detail-unavailable" };
        }
        const result = await buildDecision({
          cursor: null,
          dependencies,
          payload,
          signal,
        });
        switch (result.type) {
          case "full":
          case "partial":
            return { type: "built", decision: result.decision };
          case "listing":
            break;
          default:
            result satisfies never;
            return panic("Unknown fiscal build outcome");
        }
        const status = result.decision.metadata["detailStatus"];
        if (
          status === DETAIL_STATUS.NOT_FOUND ||
          status === DETAIL_STATUS.GONE
        ) {
          return { type: "detail-unavailable" };
        }
        if (typeof status !== "string") {
          return panic("Findok listing-only decision has no detail status");
        }
        throw new AdapterFetchError({
          message: `Findok reconciliation could not build detail: ${status}`,
          adapterKey: ADAPTER_KEYS.AT_FINDOK,
          cursor: null,
        });
      },
    },

    async getTotalCount(signal) {
      try {
        const { manifest: ufs } = await loadManifest("ufs", signal);
        const { manifest: bfg } = await loadManifest("bfg", signal);
        // parser-output-unchanged: [at-findok] the source total now states its basis; no decision it builds changes.
        // The two manifests' own entries, counted here.
        return sourceTotalListed(ufs.items.length + bfg.items.length);
      } catch (error) {
        return {
          type: "probe-failed",
          errorTag: errorTag(error),
          refusal: sourceTotalRefusalOf(error),
        };
      }
    },

    fetchPage: createFindokPageFetcher(dependencies, loadManifest),
  });
};

export const atFindokAdapter = createAtFindokAdapter();
