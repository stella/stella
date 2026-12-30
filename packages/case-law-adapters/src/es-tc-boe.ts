import { panic, Result } from "better-result";

import type { SourceAttribution } from "@stll/api-contract/source-attribution";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import {
  defineSourceAdapter,
  EMPTY_AST,
  encodeSourceRawEnvelope,
  excludedSourceSurface,
  type IngestionResult,
  PUBLISHER_REQUEST,
  readStoredRawListing,
  type ReconciliationBuildOutcome,
  replayUnavailableListing,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  type SourceFieldDisposition,
  type SourceSurfaceCensus,
  type SourceSurfaceDisposition,
  STORED_RAW_REPARSE_REJECTION,
  storedSourceSurface,
  type SyncPage,
  type UnreadListedItem,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { getIngestionUserAgent } from "@stll/case-law-ingestion-core/ingestion-user-agent-hook";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { readGatedResponse } from "@stll/case-law-ingestion-core/publisher-response";
import { readPresent } from "@stll/case-law-ingestion-core/read-outcome";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import {
  parseEsTcBoeDetail,
  readBoeListing,
} from "@stll/case-law-parsers/es-tc-boe";
import { toMetadataUrl } from "@stll/case-law-parsers/sanitize-url";
import { PROVISION_CITATION_ADMISSION } from "@stll/legal-atlas/provision-citation-profile";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { createCalendarDaySliceWalk } from "./calendar-day-slice-walk";
import {
  type BoeRobotsPolicy,
  parseBoeRobotsTxt,
  productTokenFromUserAgent,
} from "./es-tc-boe-robots";
import {
  BOE_ITEM_ID,
  type BoeListing,
  parseBoeListing,
  parseBoeSummary,
} from "./es-tc-boe-summary";
import { ES_TC_BOE_METADATA_URL_SCHEMA } from "./es-tc-boe.metadata-urls";
import {
  inspectPublisherJson,
  type PublisherPageEvidence,
  readPublisherTextPage,
} from "./publisher-page";
import { publisherRequestIntervalMs } from "./publisher-policy";
import {
  readBodyText,
  readPageResponseText,
  readPublisher,
  releaseRejectedPublisherBody,
  unreadPublisherError,
  type UnreadPublisherOutcome,
} from "./publisher-read";
import { fetchPublisher } from "./retry";
import { adapterCatch } from "./utils";

const key = ADAPTER_KEYS.ES_TC_BOE;
const language = "es";
const BOE_REQUEST_TIMEOUT = { type: "total", ms: 30_000 } as const;
const BOE_ROBOTS_URL = "https://www.boe.es/robots.txt";
const BOE_ROBOTS_MAX_AGE_MS = DAY_IN_MS;
const MAX_ITEMS_PER_CYCLE = 25;
// Stop starting new detail fetches before the 300 s page deadline so slow
// responses still commit a durable prefix instead of discarding the batch.
const CYCLE_TIME_BUDGET_MS = 210_000;
const LISTING_ONLY = {
  key: "listedOnlyReason",
  pdf: "pdf-only",
  unavailable: "detail-unavailable",
  withheld: "robots-disallowed",
} as const;
type ListingOnlyReason =
  | typeof LISTING_ONLY.pdf
  | typeof LISTING_ONLY.unavailable
  | typeof LISTING_ONLY.withheld;
const SUPPLEMENT_COVERAGE = {
  scope: "boe-t",
  missing: "gap:no-html",
  withheld: "gap:publisher-withheld",
  published: "published-html",
} as const;
const HJ_ONLY_ORDER_EXCLUSION = {
  type: "gap:out-of-scope",
  reason: "not-published-in-boe-supplement",
} as const;
const BACKLINK_SOURCE = {
  key: "correctionLinkSource",
  html: "detail-html",
} as const;
const firstSlice = "1981-01-01";
const { walk, dayStart } = createCalendarDaySliceWalk({
  firstSlice,
  source: key,
});
const SOURCE_SURFACES = ["listing", "detail", "xml", "pdf"] as const;
const sourceSurfaces = {
  surfaces: {
    listing: storedSourceSurface("listing"),
    detail: storedSourceSurface("detail"),
    xml: excludedSourceSurface(
      "BOE robots disallows /diario_boe/xml.php. The daily record retains its link.",
    ),
    pdf: excludedSourceSurface(
      "Print rendering of the gazetted text. The listing retains its address, pagination and size.",
    ),
  } as const satisfies Record<
    (typeof SOURCE_SURFACES)[number],
    SourceSurfaceDisposition
  >,
} as const satisfies SourceSurfaceCensus;

const SOURCE_FIELDS = [
  "identificador",
  "titulo",
  "control",
  "url_html",
  "url_xml",
  "url_pdf",
  "context",
  "documento-tit",
  "textoxslt",
  "analisis",
] as const;
const fields = {
  identificador: { disposition: "stored", target: { type: "identity" } },
  titulo: {
    disposition: "stored",
    target: { type: "metadata", key: "listingTitle" },
  },
  control: {
    disposition: "stored",
    target: { type: "metadata", key: "control" },
  },
  url_html: {
    disposition: "stored",
    target: { type: "metadata", key: "htmlUrl" },
  },
  url_xml: {
    disposition: "stored",
    target: { type: "metadata", key: "xmlUrl" },
  },
  url_pdf: {
    disposition: "stored",
    target: {
      type: "raw",
      part: "listing",
      path: ["item", "url_pdf"],
      reason:
        "Publisher pagination and file sizes accompany the stored PDF link.",
    },
  },
  context: {
    disposition: "stored",
    target: {
      type: "raw",
      part: "listing",
      path: ["context"],
      reason:
        "Issue, department, section and heading as published alongside this entry.",
    },
  },
  "documento-tit": {
    disposition: "stored",
    target: { type: "metadata", key: "title" },
  },
  textoxslt: { disposition: "stored", target: { type: "document" } },
  analisis: {
    disposition: "stored",
    target: {
      type: "raw",
      part: "detail",
      path: [],
      reason:
        "The HTML preserves printed relationships and notes beyond the extracted BOE identifiers.",
    },
  },
} as const satisfies Record<
  (typeof SOURCE_FIELDS)[number],
  SourceFieldDisposition
>;

type Detail = NonNullable<ReturnType<typeof parseEsTcBoeDetail>>;
const assemble = (
  row: BoeListing,
  page: { html: string; detail: Detail } | null,
  listingOnlyReason?: ListingOnlyReason,
): IngestionResult => {
  const { item, context, issueId, date } = row;
  const detail = page?.detail;
  const id = item.identificador;
  const ruling = detail ?? readBoeListing({ id, title: item.titulo });
  const reason =
    listingOnlyReason ??
    (item.url_html === undefined ? LISTING_ONLY.pdf : LISTING_ONLY.unavailable);
  let coverageText:
    | typeof SUPPLEMENT_COVERAGE.published
    | typeof SUPPLEMENT_COVERAGE.withheld
    | typeof SUPPLEMENT_COVERAGE.missing = SUPPLEMENT_COVERAGE.missing;
  if (page !== null) {
    coverageText = SUPPLEMENT_COVERAGE.published;
  } else if (reason === LISTING_ONLY.withheld) {
    coverageText = SUPPLEMENT_COVERAGE.withheld;
  }
  const rawParts: Record<string, string> = { listing: JSON.stringify(row) };
  if (page !== null) {
    rawParts["detail"] = page.html;
  } else if (reason === LISTING_ONLY.withheld) {
    rawParts["withheld"] = LISTING_ONLY.withheld;
  }
  const sourceRaw = encodeSourceRawEnvelope(rawParts);
  return plainTextIngestionResult(
    {
      country: ADAPTER_MANIFESTS[key].country,
      language,
      court: ADAPTER_MANIFESTS[key].ecliCourtCodes.TC,
      sourceDocumentId: id,
      caseNumber: ruling.docket ?? id,
      ...(ruling.docket === null ? { caseNumberIsPlaceholder: true } : {}),
      decisionType: ruling.kind,
      decisionDate: ruling.decisionDate ?? undefined,
      ecli: detail?.ecli ?? undefined,
      fulltext: detail?.text,
      documentAst: detail?.documentAst ?? EMPTY_AST,
      ...(page === null ? { isListingOnly: true } : {}),
      sourceUrl: item.url_html ?? item.url_pdf.texto,
      documentUrl: item.url_pdf.texto,
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      metadata: checkedDecisionMetadata(
        {
          issueId,
          publicationDate: date,
          listingTitle: item.titulo,
          control: item.control,
          title: detail?.title,
          htmlUrl: toMetadataUrl(item.url_html, "transport-json"),
          xmlUrl: toMetadataUrl(item.url_xml, "transport-json"),
          pdfUrl: toMetadataUrl(item.url_pdf.texto, "transport-json"),
          issuePdfUrl: toMetadataUrl(
            context.diario.sumario_diario.url_pdf.texto,
            "transport-json",
          ),
          sourceAttribution: {
            publisher: ADAPTER_MANIFESTS[key].publisher,
            licence: "AEBOE-IV.2",
            adaptation: { type: page === null ? "unmodified" : "adapted" },
          } as const satisfies SourceAttribution,
          ...(page === null ? { [LISTING_ONLY.key]: reason } : {}),
          coverage: {
            scope: SUPPLEMENT_COVERAGE.scope,
            hjOnlyOrders: HJ_ONLY_ORDER_EXCLUSION,
            text: coverageText,
          },
          provisionStatus: PROVISION_CITATION_ADMISSION.ESP.gap,
          provisionMentions: detail?.provisionMentions,
          votes: detail?.votes,
          provisionCitations: detail?.provisionCitations,
          publicationRole: ruling.role,
          targetConflict: detail?.targetConflict,
          correctsBoeIds: ruling.correctsBoeIds,
          referencedBoeIds: ruling.referencedBoeIds,
          correctedByBoeIds: detail?.correctedByBoeIds,
          ...(detail === undefined
            ? {}
            : { [BACKLINK_SOURCE.key]: BACKLINK_SOURCE.html }),
        },
        ES_TC_BOE_METADATA_URL_SCHEMA,
      ),
      sourceRaw,
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      rawHash: sourceFingerprint({ sourceRaw }),
      parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.ES_TC_BOE],
    },
    ES_TC_BOE_METADATA_URL_SCHEMA,
  );
};

function assembleEsTcBoe(row: BoeListing, html: string) {
  const detail = parseEsTcBoeDetail(html, { listingTitle: row.item.titulo });
  return detail?.id === row.item.identificador
    ? assemble(row, { html, detail })
    : null;
}

const summaryPath = (date: string) => `/datosabiertos/api/boe/sumario/${date}`;
const summaryUrl = (date: string) => `https://www.boe.es${summaryPath(date)}`;
const ROBOTS_CONTENT_LENGTH_RE = /^\d{1,15}$/u;

// No shared adapter TTL cache or test-reset hook exists in this package;
// keying on `globalThis.fetch` keeps a single 24h cache entry in production
// while isolating per-fault `withTestFetch` mocks in `read-fault-guard.test.ts`.
const cachedBoeRobots = new WeakMap<
  typeof fetch,
  {
    fetchedAtMs: number;
    userAgent: string;
    policy: BoeRobotsPolicy;
    lastGoodDocumentIds: number;
  }
>();

async function inspectNonSuccessChallenge({
  page,
  cursor,
  refusalScope,
  signal,
}: {
  page: Response;
  cursor: string;
  refusalScope: "source" | "document";
  signal?: AbortSignal | undefined;
}): Promise<void> {
  const probe = await readBodyText(readPresent(page), signal);
  const checked = readPublisherTextPage({
    adapterKey: key,
    cursor,
    refusalScope,
    headers: page.headers,
    httpStatus: page.status,
    body: probe.type === "present" ? probe.value : "",
    emptyBody: "inspect",
    inspect: () => Result.err({ type: "expected-content-missing" }),
    isEmpty: () => false,
  });
  if (
    checked.isErr() &&
    (checked.error.reason === "interstitial" ||
      checked.error.reason === "relayed-refusal")
  ) {
    const retryAfter =
      checked.error.retryAfter ?? page.headers.get("Retry-After");
    await Promise.reject(
      new AdapterFetchError({
        adapterKey: key,
        cursor,
        httpStatus: page.status,
        ...(retryAfter === null ? {} : { retryAfter }),
        message: checked.error.message,
        cause: checked.error,
      }),
    );
  }
}

async function loadBoeRobots(signal?: AbortSignal): Promise<BoeRobotsPolicy> {
  const now = Temporal.Now.instant().epochMilliseconds;
  const userAgent = getIngestionUserAgent();
  const cached = cachedBoeRobots.get(globalThis.fetch);
  if (cached?.userAgent === userAgent) {
    const age = now - cached.fetchedAtMs;
    if (age >= 0 && age < BOE_ROBOTS_MAX_AGE_MS) {
      return cached.policy;
    }
  }
  const context = {
    adapterKey: key,
    cursor: "robots.txt",
    refusalScope: "source",
  } as const;
  const response = await readPublisher(BOE_ROBOTS_URL, {
    adapterKey: key,
    headers: {
      "Accept-Encoding": "identity",
      "User-Agent": userAgent,
    },
    redirect: "error",
    fetchStage: "listing",
    refusalScope: context.refusalScope,
    timeout: BOE_REQUEST_TIMEOUT,
    signal,
  });
  if (response.type === "present" && response.value.status === 206) {
    await releaseRejectedPublisherBody(response.value);
    return await Promise.reject(
      unreadPublisherError({
        adapterKey: key,
        cursor: context.cursor,
        outcome: {
          type: "unavailable",
          cause: { kind: "status", status: 206 },
        },
        message: "BOE robots.txt partial response (206)",
      }),
    );
  }
  const responseHeaders =
    response.type === "present" ? response.value.headers : undefined;
  const body = await readBodyText(response, signal);
  if (body.type !== "present") {
    return await Promise.reject(
      unreadPublisherError({
        adapterKey: key,
        cursor: context.cursor,
        outcome: body,
        message: "BOE robots.txt unavailable",
      }),
    );
  }
  const productToken = productTokenFromUserAgent(userAgent);
  const checked = readPublisherTextPage({
    ...context,
    body: body.value,
    headers: responseHeaders,
    inspect: (raw): Result<BoeRobotsPolicy, PublisherPageEvidence> => {
      const parsed = parseBoeRobotsTxt(raw, {
        productToken,
        ...(cached?.lastGoodDocumentIds !== undefined &&
        cached.lastGoodDocumentIds > 0
          ? { previousDocumentIds: cached.lastGoodDocumentIds }
          : {}),
      });
      if (parsed.isOk()) {
        return Result.ok(parsed.value);
      }
      // HTML responses go through body-did-not-parse so interstitial /
      // challenge detection grades a block page as a refusal, not a shape error.
      if (parsed.error.reason === "robots-html") {
        return Result.err({
          type: "body-did-not-parse",
          message: parsed.error.message,
        });
      }
      return Result.err({
        type: "expected-content-invalid",
        message: parsed.error.message,
      });
    },
    isEmpty: () => false,
  });
  if (checked.isErr()) {
    return await Promise.reject(checked.error);
  }
  const encoding = responseHeaders
    ?.get("content-encoding")
    ?.trim()
    .toLowerCase();
  if (encoding !== undefined && encoding !== "" && encoding !== "identity") {
    return await Promise.reject(
      new AdapterFetchError({
        adapterKey: key,
        cursor: context.cursor,
        message: `BOE robots.txt returned compressed body (${encoding}) despite identity request`,
      }),
    );
  }
  const contentLength = responseHeaders?.get("content-length")?.trim();
  if (
    contentLength === undefined ||
    !ROBOTS_CONTENT_LENGTH_RE.test(contentLength)
  ) {
    return await Promise.reject(
      new AdapterFetchError({
        adapterKey: key,
        cursor: context.cursor,
        message: "BOE robots.txt missing Content-Length header",
      }),
    );
  }
  cachedBoeRobots.set(globalThis.fetch, {
    fetchedAtMs: now,
    userAgent,
    policy: checked.value,
    lastGoodDocumentIds: checked.value.blanketDisallow
      ? (cached?.lastGoodDocumentIds ?? 0)
      : checked.value.documentIdCount,
  });
  return checked.value;
}

async function listDay(slice: string, signal?: AbortSignal) {
  dayStart(slice);
  const date = slice.replaceAll("-", "");
  const robots = await loadBoeRobots(signal);
  if (!robots.allows(summaryPath(date))) {
    return await Promise.reject(
      new AdapterFetchError({
        adapterKey: key,
        cursor: slice,
        httpStatus: 403,
        message: "BOE daily summary disallowed by robots.txt",
      }),
    );
  }
  const context = {
    adapterKey: key,
    cursor: slice,
    refusalScope: "source",
  } as const;
  const userAgent = getIngestionUserAgent();
  const response = await readGatedResponse({
    signal,
    refusalScope: context.refusalScope,
    request: async () => {
      const page = await fetchPublisher(summaryUrl(date), {
        adapterKey: key,
        headers: {
          Accept: "application/json",
          "User-Agent": userAgent,
        },
        redirect: "error",
        fetchStage: "listing",
        refusalMode: "stop-rate-limit",
        timeout: BOE_REQUEST_TIMEOUT,
        signal,
      });
      // A missing daily issue is a zero page. Check refusal headers and
      // challenge marks before the status reader discards the response.
      if (page.status === 404 || page.status === 403) {
        await inspectNonSuccessChallenge({
          page,
          cursor: slice,
          refusalScope: context.refusalScope,
          signal,
        });
      }
      return page;
    },
  });
  if (response.type === "absent" && response.evidence === "http-404") {
    return [];
  }
  const body =
    response.type === "present"
      ? await readPageResponseText(response.value, signal)
      : response;
  if (body.type !== "present") {
    return await Promise.reject(
      unreadPublisherError({
        adapterKey: key,
        cursor: slice,
        outcome: body,
        message: "BOE daily summary unavailable",
      }),
    );
  }
  const result = readPublisherTextPage({
    ...context,
    ...body.value,
    inspect: (raw) =>
      inspectPublisherJson(raw, (input) => parseBoeSummary(input, date)),
    isEmpty: (rows) => rows.length === 0,
  });
  if (result.isErr()) {
    return await Promise.reject(result.error);
  }
  return result.value;
}

type MissingDetail = Exclude<UnreadPublisherOutcome, { type: "absent" }>;
type BoeRead =
  | { type: "built"; decision: IngestionResult; fetched: boolean }
  | { type: "absent"; decision: IngestionResult }
  | {
      type: "unread";
      item: { listing: UnreadListedItem["listing"]; outcome: MissingDetail };
    };

async function build(
  row: BoeListing,
  signal?: AbortSignal,
  stopOnRefusal = false,
): Promise<BoeRead> {
  const id = row.item.identificador;
  const robots = await loadBoeRobots(signal);
  const detailPath = `/diario_boe/txt.php?id=${id}`;
  const targetPath =
    row.item.url_html === undefined
      ? new URL(row.item.url_pdf.texto).pathname
      : detailPath;
  if (!robots.allows(targetPath)) {
    return {
      type: "built",
      decision: assemble(row, null, LISTING_ONLY.withheld),
      fetched: false,
    };
  }
  if (row.item.url_html === undefined) {
    return {
      type: "built",
      decision: assemble(row, null, LISTING_ONLY.pdf),
      fetched: false,
    };
  }
  getPublisherRequestGate();
  const userAgent = getIngestionUserAgent();
  const response = await readGatedResponse({
    signal,
    refusalScope: "document",
    request: async () => {
      const page = await fetchPublisher(`https://www.boe.es${detailPath}`, {
        adapterKey: key,
        headers: {
          Accept: "text/html",
          "User-Agent": userAgent,
        },
        redirect: "error",
        fetchStage: "document",
        refusalMode: stopOnRefusal ? "session-refusal" : "stop-rate-limit",
        timeout: BOE_REQUEST_TIMEOUT,
        signal,
      });
      if (page.status === 403 || page.status === 404) {
        await inspectNonSuccessChallenge({
          page,
          cursor: id,
          refusalScope: "document",
          signal,
        });
      }
      return page;
    },
  });
  const body = await readBodyText(response, signal);
  if (body.type === "absent") {
    return { type: "absent", decision: assemble(row, null) };
  }
  const unread = (outcome: MissingDetail): BoeRead => ({
    type: "unread",
    item: {
      listing: {
        ...assemble(row, null),
        sourceDocumentId: id,
        isListingOnly: true,
      },
      outcome,
    },
  });
  if (body.type === "refused") {
    return unread(body);
  }
  if (body.type === "unavailable") {
    return unread(body);
  }
  const checked = readPublisherTextPage({
    adapterKey: key,
    cursor: id,
    refusalScope: "document",
    body: body.value,
    headers: response.type === "present" ? response.value.headers : undefined,
    inspect: (html): Result<IngestionResult, PublisherPageEvidence> => {
      const decision = assembleEsTcBoe(row, html);
      return decision === null
        ? Result.err({
            type: "expected-content-missing",
            message: "BOE text missing or identity mismatch",
          })
        : Result.ok(decision);
    },
    isEmpty: () => false,
  });
  if (checked.isErr()) {
    if (
      checked.error.reason === "interstitial" ||
      checked.error.reason === "relayed-refusal"
    ) {
      return await Promise.reject(checked.error);
    }
    return unread({
      type: "unavailable",
      cause: { kind: "thrown", error: checked.error },
    });
  }
  return { type: "built", decision: checked.value, fetched: true };
}

async function buildForReconciliation(
  row: BoeListing,
  signal?: AbortSignal,
): Promise<ReconciliationBuildOutcome> {
  const result = await build(row, signal);
  switch (result.type) {
    case "built":
      return { type: "built", decision: result.decision };
    case "absent":
      return { type: "detail-unavailable", permanentlyUnavailable: true };
    case "unread":
      return await Promise.reject(
        unreadPublisherError({
          adapterKey: key,
          cursor: row.item.identificador,
          outcome: result.item.outcome,
          message:
            result.item.outcome.type === "refused"
              ? "BOE detail refused"
              : "BOE detail unavailable",
        }),
      );
    default:
      result satisfies never;
      return panic("Unexpected BOE detail outcome");
  }
}

export const esTcBoeAdapter = defineSourceAdapter({
  key,
  language,
  documentStage: "inline",
  minRequestIntervalMs: publisherRequestIntervalMs(key),
  // Each cycle reads one daily summary and processes up to MAX_ITEMS_PER_CYCLE
  // items within CYCLE_TIME_BUDGET_MS, checkpointing the last finished ID.
  maxSyncPages: 1,
  pageTimeoutMs: 300_000,
  sourceSurfaces,
  sourceFields: {
    status: "declared",
    fields,
    listSourceFields(parts) {
      const listing = inspectPublisherJson(
        parts["listing"] ?? "",
        parseBoeListing,
      );
      if (listing.isErr()) {
        return panic("Missing BOE listing in envelope");
      }
      const names = [...Object.keys(listing.value.item), "context"];
      const html = parts["detail"];
      if (html !== undefined) {
        if (parseEsTcBoeDetail(html) === null) {
          return panic("Unreadable BOE detail in envelope");
        }
        names.push("documento-tit", "textoxslt");
        if (/id=["']analisis["']/u.test(html)) {
          names.push("analisis");
        }
      }
      return names;
    },
  },
  reparseStoredRaw(stored) {
    const read = readStoredRawListing({
      stored,
      part: "listing",
      identityOf: (listing) => parseBoeListing(listing)?.item.identificador,
    });
    if (read.type === "rejected") {
      return read;
    }
    const row = parseBoeListing(read.listing);
    const html = read.parts["detail"];
    if (row === null) {
      return panic("A verified BOE listing must parse");
    }
    const listedOnlyReason =
      read.parts["withheld"] === LISTING_ONLY.withheld ||
      stored.metadata["listedOnlyReason"] === LISTING_ONLY.withheld
        ? LISTING_ONLY.withheld
        : undefined;
    const result =
      html === undefined
        ? replayUnavailableListing(
            assemble(row, null, listedOnlyReason),
            stored,
            { hasDocument: false },
          )
        : assembleEsTcBoe(row, html);
    return result === null
      ? {
          type: "rejected",
          rejection: STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST,
          detail: "BOE listing or detail missing or inconsistent",
        }
      : { type: "parsed", result };
  },
  async getTotalCount() {
    return await Promise.resolve({ type: "no-count-endpoint" });
  },
  reconciliation: {
    firstSlice,
    ...walk,
    tipWindowDays: 14,
    heldRequiresDetail: true,
    // Corrections can add or remove a backlink on an earlier publication
    // without revising its daily index. Re-read it on that slice's next walk.
    recheckHeld: {
      metadataKey: BACKLINK_SOURCE.key,
      values: [BACKLINK_SOURCE.html],
    },
    heldWithoutDocument: {
      metadataKey: LISTING_ONLY.key,
      reasons: [LISTING_ONLY.pdf, LISTING_ONLY.withheld],
    },
    textlessHeldRecheck: {
      metadataKey: LISTING_ONLY.key,
      values: [LISTING_ONLY.withheld],
      minimumAgeDays: 7,
      perWorkUnitLimit: MAX_ITEMS_PER_CYCLE,
      async buildDecisionFromStored(stored, signal) {
        const read = readStoredRawListing({
          stored,
          part: "listing",
          identityOf: (listing) => parseBoeListing(listing)?.item.identificador,
        });
        if (read.type === "rejected") {
          return { type: "unkeyable" };
        }
        const row = parseBoeListing(read.listing);
        if (row === null) {
          return { type: "unkeyable" };
        }
        return await buildForReconciliation(row, signal);
      },
    },
    revisionOf(payload) {
      const row = parseBoeListing(payload);
      return row === null
        ? null
        : { issueId: row.issueId, date: row.date, item: row.item };
    },
    async listSlicePage({ slice, page, signal }) {
      if (page !== 0) {
        return panic("BOE has one summary per day");
      }
      const rows = await listDay(slice, signal);
      return {
        items: rows.map((payload) => ({
          identity: {
            type: "document" as const,
            sourceDocumentId: payload.item.identificador,
          },
          payload,
        })),
        totalPages: rows.length === 0 ? 0 : 1,
        publisherCount: rows.length,
      };
    },
    async buildDecision(payload, signal): Promise<ReconciliationBuildOutcome> {
      const row = parseBoeListing(payload);
      if (row === null) {
        return { type: "unkeyable" };
      }
      return await buildForReconciliation(row, signal);
    },
  },
  async fetchPage(cursor, _config, signal) {
    return await Result.tryPromise({
      try: async (): Promise<SyncPage> => {
        const [slice = firstSlice, after, ...extra] = (
          cursor ?? firstSlice
        ).split(":");
        dayStart(slice);
        if (
          extra.length > 0 ||
          (after !== undefined &&
            (!BOE_ITEM_ID.test(after) ||
              after.slice(6, 10) !== slice.slice(0, 4)))
        ) {
          return panic("Invalid BOE document cursor");
        }
        const today = Temporal.Now.plainDateISO("UTC").toString();
        if (slice >= today) {
          return {
            decisions: [],
            nextCursor: slice,
            publisherRequest: PUBLISHER_REQUEST.NONE,
          };
        }
        // A fresh summary can be reordered or lose the checkpointed row.
        // Seek strictly beyond its ID using the same ordering on every read,
        // and return a durable prefix before the page deadline expires.
        const startedAtMs = Temporal.Now.instant().epochMilliseconds;
        const rows = await listDay(slice, signal);
        const pending = rows
          .filter(
            (candidate) =>
              after === undefined || candidate.item.identificador > after,
          )
          .toSorted((left, right) =>
            left.item.identificador < right.item.identificador ? -1 : 1,
          );
        const batch = pending.slice(0, MAX_ITEMS_PER_CYCLE);
        const decisions: IngestionResult[] = [];
        const unreadItems: UnreadListedItem[] = [];
        let processedCount = 0;
        let lastProcessed: BoeListing | undefined;
        let consecutiveRefusals = 0;
        for (const row of batch) {
          if (
            processedCount > 0 &&
            Temporal.Now.instant().epochMilliseconds - startedAtMs >=
              CYCLE_TIME_BUDGET_MS
          ) {
            break;
          }
          const result = await build(row, signal, consecutiveRefusals > 0);
          processedCount++;
          lastProcessed = row;
          switch (result.type) {
            case "built":
              if (result.fetched) {
                consecutiveRefusals = 0;
              }
              decisions.push(result.decision);
              break;
            case "absent":
              consecutiveRefusals = 0;
              decisions.push(result.decision);
              break;
            case "unread":
              consecutiveRefusals =
                result.item.outcome.type === "refused"
                  ? consecutiveRefusals + 1
                  : 0;
              unreadItems.push(result.item);
              break;
            default:
              result satisfies never;
              return panic("Unexpected BOE detail outcome");
          }
        }
        return {
          decisions,
          unreadItems,
          nextCursor:
            lastProcessed !== undefined && pending.length > processedCount
              ? `${slice}:${lastProcessed.item.identificador}`
              : walk.nextSlice(slice),
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          sourceUrl: summaryUrl(slice.replaceAll("-", "")),
        };
      },
      catch: adapterCatch(key, cursor),
    });
  },
});
