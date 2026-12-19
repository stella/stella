// parser-output-unchanged: [at-findok] a failed source total keeps the refusal behind it; no decision it builds changes.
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

import { buildPlainTextItem } from "@stll/case-law-adapters/item-build";
import {
  checkPublisherPageRefusalHeader,
  readPublisherBytesPage,
  readPublisherTextPage,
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
  defineSourceAdapter,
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
  isHeldRefusalDueForCanary,
  orderedDocumentFailure,
  type OrderedDocumentHold,
  type OrderedDocumentHoldState,
  orderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import { toPlainTextMetadataObject } from "@stll/case-law-ingestion-core/plain-text";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  listFindokDocumentFields,
  parseFindokDecisionXml,
  parseFindokFiscalEntry,
  parseFindokHeadnoteXml,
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
const MAX_XML_BYTES = 12 * 1024 * 1024;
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
      try: async () => await decompressGzipIfNeeded(responseBytes),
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
    const bytes = decoded.value;
    const text = new TextDecoder().decode(bytes);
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
type FindokStoredParts = {
  item: FindokManifestItem;
  documentXml?: string | undefined;
  headnoteXml?: string | undefined;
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
    ...(documentXml === undefined
      ? {}
      : { [FINDOK_PART.DOCUMENT_XML]: documentXml }),
    ...(headnoteXml === undefined
      ? {}
      : { [FINDOK_PART.HEADNOTE_XML]: headnoteXml }),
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
  PARTIAL: "detail-partial",
  INVALID_XML: "detail-xml-unparseable",
  NOT_FETCHED: "detail-not-fetched",
  NOT_FOUND: "detail-http-404",
  GONE: "detail-http-410",
  NO_PUBLISHER_ID: "publisher-id-unavailable",
} as const;

const fiscalMetadata = (
  decision: ReturnType<typeof parseFindokFiscalEntry> | { type: "missing" },
  headnotes: ReturnType<typeof parseFindokHeadnoteXml> | undefined,
) => ({
  fiscalFields: {
    decision,
    headnote: headnotes?.fiscalFields ?? { type: "missing" },
  },
  headnoteKeywords: headnotes?.keywords,
  headnoteReferences: headnotes?.references,
  headnoteSubjectCodes: headnotes?.subjectCodes,
  headnoteNumbers: headnotes?.headnoteNumbers,
  headnoteStatutes: headnotes?.statutes,
});

const buildListingOnly = (
  payload: FindokListingPayload,
  reason: (typeof DETAIL_STATUS)[keyof typeof DETAIL_STATUS],
  entries?: AtFindokDecisionPayloads,
): IngestionResult => {
  const { item, collection } = payload;
  const headnotes =
    entries === undefined || entries.headnoteXml === undefined
      ? undefined
      : parseFindokHeadnoteXml(entries.headnoteXml);
  const fiscal = fiscalMetadata(
    entries === undefined || entries.documentXml === undefined
      ? { type: "missing" }
      : parseFindokFiscalEntry(entries.documentXml, "decision"),
    headnotes,
  );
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
    entries !== undefined && entries.documentXml !== undefined
      ? TEXT_ABSENCE_REASON.PARSE_FAILED
      : TEXT_ABSENCE_REASON.NOT_PUBLISHED;
  const partial =
    reason === DETAIL_STATUS.INVALID_XML &&
    (fiscal.fiscalFields.decision.type === "present" ||
      fiscal.fiscalFields.headnote.type === "present");
  const decisionDate = parseDate(item.appdat);
  const raw = storedRaw({ item, ...entries });
  return attributedDecision({
    sourceDocumentId: item.dokumentId,
    sourceDocumentIdRepairAliases: item.sourceDocumentIdRepairAliases,
    caseNumber: item.gz,
    isListingOnly: true,
    court: item.behoerde,
    country: ADAPTER_MANIFESTS[ADAPTER_KEYS.AT_FINDOK].country,
    language: LANGUAGE,
    decisionDate,
    decisionType: item.dokumenttyp.toLocaleLowerCase("de-AT"),
    sourceUrl: artifactUrl(item.pathPdf),
    documentUrl: artifactUrl(item.pathPdf),
    // The manifest states a subject line for every row, so even a row whose
    // archive never opened carries the publisher's own summary of it.
    textFields: decisionTextFields({
      betreff: item.titel,
      headnoteEntryRead: headnotes !== undefined,
      legalSentence: headnotes?.legalSentence,
    }),
    metadata: checkedDecisionMetadata({
      collection,
      stammNr: item.stammNr,
      archivePath: item.pathZip,
      validFrom: item.gueltigAb,
      inFindokSince: item.inFindokSeitDate,
      detailStatus: partial ? DETAIL_STATUS.PARTIAL : reason,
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

type FindokTextFieldsOptions = {
  readonly betreff: string | undefined;
  /** Whether the archive carried a headnote entry at all. */
  readonly headnoteEntryRead: boolean;
  readonly legalSentence: string | undefined;
};

/**
 * What this publisher itself wrote about the decision.
 *
 * Two of the four are real here: the subject line it prints over every
 * document, and the legal sentences it files as a document of their own. A
 * headnote entry that was read and could not be parsed is stated as such
 * rather than as a decision the ministry wrote no sentence for.
 */
const decisionTextFields = ({
  betreff,
  headnoteEntryRead,
  legalSentence,
}: FindokTextFieldsOptions): DecisionTextFields => ({
  ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  summary: findokTitleField(betreff),
  legalSentence:
    headnoteEntryRead && legalSentence === undefined
      ? absentTextField(TEXT_ABSENCE_REASON.PARSE_FAILED)
      : sourceTextField(ADAPTER_KEYS.AT_FINDOK, legalSentence),
});

type BuildDecisionOptions = {
  cursor: string | null;
  dependencies: AtFindokDependencies;
  payload: FindokListingPayload;
  signal?: AbortSignal | undefined;
};

const readFiscalArchive = async (compressed: Uint8Array, stammNr: number) => {
  const artifact = await Result.tryPromise({
    try: async () => {
      const archive = await loadDocxArchive(compressed, {
        maxEntries: 20,
        maxEntryBytes: MAX_XML_BYTES,
        maxTotalBytes: MAX_XML_BYTES,
      });
      return {
        xml: await archive.readEntryString(
          `Gesamt/${stammNr}.Entscheidungstext.xml`,
        ),
        headnoteXml: await archive.readEntryString(
          `Gesamt/${stammNr}.Rechtssaetze.xml`,
        ),
      };
    },
    catch: (cause) => cause,
  });
  if (artifact.isErr() && !(artifact.error instanceof DocxArchiveError)) {
    return await Promise.reject(
      artifact.error instanceof Error
        ? artifact.error
        : new Error("Findok archive could not be opened", {
            cause: artifact.error,
          }),
    );
  }
  return artifact;
};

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
  if (
    artifact.isErr() ||
    (artifact.value.xml === null && artifact.value.headnoteXml === null)
  ) {
    return requireCheckedPublisherPage(
      await settleCheckedPublisherPage(
        readPublisherBytesPage<never>({
          body: compressed,
          ...pageEvidence,
          isEmpty: () => false,
          inspect: () =>
            Result.err({
              type: "expected-content-invalid",
              cause:
                artifact.isErr() && artifact.error instanceof Error
                  ? artifact.error
                  : undefined,
            }),
        }),
        context,
        signal,
      ),
    );
  }
  const { xml, headnoteXml } = artifact.value;
  const body =
    xml ?? headnoteXml ?? panic("Checked fiscal archive has no XML entry");
  const validatedXml = validatePublisherPage({
    body,
    ...pageEvidence,
    isEmpty: () => false,
    expectation: {
      kind: "xml",
      minBytes: 3,
      shape: (value) =>
        typeof value === "string" && /<Segmente(?:\s|>)/u.test(value),
    },
  });
  const decision = assembleAtFindokDecision(payload, {
    documentXml: xml ?? undefined,
    headnoteXml: headnoteXml ?? undefined,
  });
  // A checked ZIP can contain a readable headnote beside a broken decision.
  // Only a shape or syntax failure can be recovered from its sibling.
  const partial = decision.metadata["detailStatus"] === DETAIL_STATUS.PARTIAL;
  if (
    validatedXml.isErr() &&
    !(
      partial &&
      (validatedXml.error.reason === "invalid-shape" ||
        validatedXml.error.reason === "invalid-syntax")
    )
  ) {
    return requireCheckedPublisherPage(
      await settleCheckedPublisherPage(
        Result.err(validatedXml.error),
        context,
        signal,
      ),
    );
  }
  const checked = requireCheckedPublisherPage(
    await settleCheckedPublisherPage(
      readPublisherTextPage({
        body: validatedXml.isErr() && headnoteXml !== null ? headnoteXml : body,
        ...pageEvidence,
        isEmpty: () => false,
        inspect: () =>
          decision.metadata["detailStatus"] === DETAIL_STATUS.INVALID_XML
            ? Result.err({ type: "expected-content-invalid" })
            : Result.ok(decision),
      }),
      context,
      signal,
    ),
  );
  if (partial) {
    return { type: "partial", decision: checked };
  }
  return checked.isListingOnly === true
    ? { type: "listing", decision: checked }
    : { type: "full", decision: checked };
};

/** The archive entries this service serves for one decision. */
export type AtFindokDecisionPayloads = {
  readonly documentXml?: string | undefined;
  /** The headnote entry, where the archive carried one. */
  readonly headnoteXml?: string | undefined;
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
  if (documentXml === undefined) {
    return buildListingOnly(payload, DETAIL_STATUS.INVALID_XML, {
      headnoteXml,
    });
  }
  const decisionType = item.dokumenttyp.toLocaleLowerCase("de-AT");
  const parseResult = parseFindokDecisionXml({
    caseNumber: item.gz,
    court: item.behoerde,
    decisionDate,
    decisionType,
    sourceDocumentId: item.dokumentId,
    sourceUrl: artifactUrl(item.pathPdf),
    xml: documentXml,
  });
  if (Result.isError(parseResult)) {
    return buildListingOnly(payload, DETAIL_STATUS.INVALID_XML, {
      documentXml,
      headnoteXml,
    });
  }
  const parsed = parseResult.value;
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
  const headnotes =
    headnoteXml === undefined ? undefined : parseFindokHeadnoteXml(headnoteXml);
  return attributedDecision({
    sourceDocumentId: item.dokumentId,
    sourceDocumentIdRepairAliases: item.sourceDocumentIdRepairAliases,
    caseNumber: item.gz,
    ecli: parsed.ecli,
    court: item.behoerde,
    country: ADAPTER_MANIFESTS[ADAPTER_KEYS.AT_FINDOK].country,
    language: LANGUAGE,
    decisionDate,
    decisionType,
    fulltext: parsed.fulltext,
    sourceUrl: artifactUrl(item.pathPdf),
    documentUrl: artifactUrl(item.pathPdf),
    textFields: decisionTextFields({
      betreff: parsed.betreff ?? item.titel,
      headnoteEntryRead: headnoteXml !== undefined,
      legalSentence: headnotes?.legalSentence,
    }),
    metadata: checkedDecisionMetadata({
      collection,
      ecli: parsed.ecli,
      court: item.behoerde,
      decisionDate,
      decisionType,
      stammNr: item.stammNr,
      archivePath: item.pathZip,
      validFrom: item.gueltigAb,
      validUntil: parsed.envelope.validUntil,
      officiallyPublished: parsed.envelope.officiallyPublished,
      originalCaseNumber: parsed.envelope.originalCaseNumber,
      versionNumber: parsed.envelope.versionNumber,
      findokGid: parsed.envelope.globalId,
      modified: parsed.envelope.lastChangedAt,
      published: parsed.envelope.publishedAt,
      inFindokSince: item.inFindokSeitDate,
      statutes: parsed.statutes,
      keywords: parsed.keywords,
      references: parsed.references,
      ...fiscalMetadata(parsed.fiscalFields, headnotes),
      subjectCodes: parsed.subjectCodes,
      textFidelity: parsed.textFidelity,
    }),
    rawHash: hashContent(raw.sourceRaw),
    documentAst: parsed.documentAst,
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
  "headnote/Segk/rsnr",
  "Segk/segbez",
  "Segk/segnr2",
  "Segk/stammnr",
  "Segk/txt",
  "Segk/uebersex_net",
  "headnote/Segk/txtascii",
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
  "Grundk/uebersex_net": {
    disposition: "stored",
    target: { type: "document" },
  },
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
  "headnote/Segk/rsnr": {
    disposition: "stored",
    target: { type: "metadata", key: "headnoteNumbers" },
  },
  "Segk/segbez": FISCAL_METADATA,
  "Segk/segnr2": FISCAL_METADATA,
  "Segk/stammnr": FISCAL_METADATA,
  "Segk/txt": { disposition: "stored", target: { type: "document" } },
  "Segk/uebersex_net": FISCAL_METADATA,
  "headnote/Segk/txtascii": {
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
      field !== "Segk/txt" &&
      field !== "Segk/ngesamt",
  ).map((field) => [`headnote/${field}`, FISCAL_METADATA] as const),
);

/** Every field the stored envelope states, read from the payloads themselves. */
const listFindokSourceFields = (parts: SourceRawParts): readonly string[] => {
  const names = new Set<string>();
  const row: unknown = JSON.parse(parts[FINDOK_PART.LISTING] ?? "null");
  if (isRecord(row)) {
    for (const key of Object.keys(row)) {
      names.add(key);
    }
  }
  for (const part of [FINDOK_PART.DOCUMENT_XML, FINDOK_PART.HEADNOTE_XML]) {
    const xml = parts[part];
    if (xml === undefined) {
      continue;
    }
    for (const field of listFindokDocumentFields(xml)) {
      names.add(
        part === FINDOK_PART.HEADNOTE_XML ? `headnote/${field}` : field,
      );
    }
  }
  return [...names];
};

type BuildFindokPageItemsOptions = {
  collection: FindokCollection;
  cursor: string | null;
  dependencies: AtFindokDependencies;
  pageItems: readonly FindokManifestItem[];
  prior: OrderedDocumentHoldState | undefined;
  signal?: AbortSignal | undefined;
};

type FindokDocumentWalk = {
  decisions: IngestionResult[];
  failed: number;
  hold?: OrderedDocumentHold;
};

const buildFindokPageItems = async ({
  collection,
  cursor,
  dependencies,
  pageItems,
  prior,
  signal,
}: BuildFindokPageItemsOptions): Promise<FindokDocumentWalk> => {
  const out: FindokDocumentWalk = { decisions: [], failed: 0 };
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
      out.failed += 1;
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
    out.decisions.push(decision);
    if (failed) {
      out.failed += 1;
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

          const { decisions, failed, hold } = await buildFindokPageItems({
            collection: parts.collection,
            cursor,
            dependencies: pageDependencies,
            pageItems: pageItems.slice(offset),
            prior: orderedDocumentHoldState(config),
            signal,
          });
          const collected = state.collected + decisions.length;
          const itemBuildFailures = {
            type: "item_build_failed",
            count: failed,
          } as const;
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
