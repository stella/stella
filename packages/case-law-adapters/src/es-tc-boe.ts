import { panic, Result } from "better-result";

import type { SourceAttribution } from "@stll/api-contract/source-attribution";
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
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { readGatedResponse } from "@stll/case-law-ingestion-core/publisher-response";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import {
  parseEsTcBoeDetail,
  readBoeListing,
} from "@stll/case-law-parsers/es-tc-boe";
import { toMetadataUrl } from "@stll/case-law-parsers/sanitize-url";
import { PROVISION_CITATION_ADMISSION } from "@stll/legal-atlas/provision-citation-profile";
import { Temporal } from "@stll/time";

import { createCalendarDaySliceWalk } from "./calendar-day-slice-walk";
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
const LISTING_ONLY = {
  key: "listedOnlyReason",
  pdf: "pdf-only",
  unavailable: "detail-unavailable",
} as const;
const SUPPLEMENT_COVERAGE = {
  scope: "boe-t",
  missing: "gap:no-html",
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
): IngestionResult => {
  const { item, context, issueId, date } = row;
  const detail = page?.detail;
  const id = item.identificador;
  const ruling = detail ?? readBoeListing({ id, title: item.titulo });
  const sourceRaw = encodeSourceRawEnvelope({
    listing: JSON.stringify(row),
    ...(page === null ? {} : { detail: page.html }),
  });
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
          ...(page === null
            ? {
                [LISTING_ONLY.key]:
                  item.url_html === undefined
                    ? LISTING_ONLY.pdf
                    : LISTING_ONLY.unavailable,
              }
            : {}),
          coverage: {
            scope: SUPPLEMENT_COVERAGE.scope,
            hjOnlyOrders: HJ_ONLY_ORDER_EXCLUSION,
            text:
              page === null
                ? SUPPLEMENT_COVERAGE.missing
                : SUPPLEMENT_COVERAGE.published,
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

const summaryUrl = (date: string) =>
  `https://www.boe.es/datosabiertos/api/boe/sumario/${date}`;

async function listDay(slice: string, signal?: AbortSignal) {
  dayStart(slice);
  const date = slice.replaceAll("-", "");
  const context = {
    adapterKey: key,
    cursor: slice,
    refusalScope: "source",
  } as const;
  const response = await readGatedResponse({
    signal,
    refusalScope: context.refusalScope,
    request: async () => {
      const page = await fetchPublisher(summaryUrl(date), {
        adapterKey: key,
        headers: { Accept: "application/json" },
        redirect: "error",
        fetchStage: "listing",
        refusalMode: "stop-rate-limit",
        timeout: BOE_REQUEST_TIMEOUT,
        signal,
      });
      // A missing daily issue is a zero page. Check refusal headers before
      // the status reader discards the response and returns an absence.
      if (page.status === 404) {
        const zero = readPublisherTextPage({
          ...context,
          headers: page.headers,
          httpStatus: page.status,
          body: "",
          emptyBody: "inspect",
          inspect: () => Result.ok([]),
          isEmpty: () => true,
        });
        if (zero.isErr()) {
          await releaseRejectedPublisherBody(page);
          return await Promise.reject(zero.error);
        }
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

type MissingDetail = Extract<UnreadPublisherOutcome, { type: "unavailable" }>;
type BoeRead =
  | { type: "built"; decision: IngestionResult }
  | { type: "absent"; decision: IngestionResult }
  | {
      type: "unread";
      item: { listing: UnreadListedItem["listing"]; outcome: MissingDetail };
    };

async function build(row: BoeListing, signal?: AbortSignal): Promise<BoeRead> {
  const id = row.item.identificador;
  if (row.item.url_html === undefined) {
    return { type: "built", decision: assemble(row, null) };
  }
  const response = await readPublisher(
    `https://www.boe.es/diario_boe/txt.php?id=${id}`,
    {
      adapterKey: key,
      headers: { Accept: "text/html" },
      redirect: "error",
      fetchStage: "document",
      refusalScope: "document",
      timeout: BOE_REQUEST_TIMEOUT,
      signal,
    },
  );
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
    return await Promise.reject(
      unreadPublisherError({
        adapterKey: key,
        cursor: id,
        outcome: body,
        message: "BOE detail refused",
      }),
    );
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
            type: "expected-content-invalid",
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
  return { type: "built", decision: checked.value };
}

export const esTcBoeAdapter = defineSourceAdapter({
  key,
  language,
  documentStage: "inline",
  minRequestIntervalMs: publisherRequestIntervalMs(key),
  // The runner commits a cursor per cycle. Bound each cycle to one
  // document, even when a supplement exceeds the page deadline.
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
    const result =
      html === undefined
        ? replayUnavailableListing(assemble(row, null), stored, {
            hasDocument: false,
          })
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
      reasons: [LISTING_ONLY.pdf],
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
      const result = await build(row, signal);
      switch (result.type) {
        case "built":
          return result;
        case "absent":
          return { type: "detail-unavailable", permanentlyUnavailable: true };
        case "unread":
          return await Promise.reject(
            unreadPublisherError({
              adapterKey: key,
              cursor: row.item.identificador,
              outcome: result.item.outcome,
              message: "BOE detail unavailable",
            }),
          );
        default:
          result satisfies never;
          return panic("Unexpected BOE detail outcome");
      }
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
        // Seek strictly beyond its ID using the same ordering on every read.
        const rows = await listDay(slice, signal);
        let row: BoeListing | undefined;
        let remaining = 0;
        for (const candidate of rows) {
          const id = candidate.item.identificador;
          if (after !== undefined && id <= after) {
            continue;
          }
          remaining++;
          if (row === undefined || id < row.item.identificador) {
            row = candidate;
          }
        }
        const decisions: IngestionResult[] = [];
        const unreadItems: UnreadListedItem[] = [];
        if (row !== undefined) {
          const result = await build(row, signal);
          switch (result.type) {
            case "built":
            case "absent":
              decisions.push(result.decision);
              break;
            case "unread":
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
            row !== undefined && remaining > 1
              ? `${slice}:${row.item.identificador}`
              : walk.nextSlice(slice),
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          sourceUrl: summaryUrl(slice.replaceAll("-", "")),
        };
      },
      catch: adapterCatch(key, cursor),
    });
  },
});
