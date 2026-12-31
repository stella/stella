// parser-output-unchanged: [eu-ecj] The stored texts and URL diagnostics arrive already split off the metadata; the rebuilt decision is the same.
// parser-output-unchanged: [eu-ecj] Injected notice and Formex reads classify the same publisher evidence as live reads.
// parser-output-unchanged: [eu-ecj] The checked manifestation reader preserves accepted document text.
// parser-output-unchanged: [eu-ecj] Recorded HTML fallback text is unchanged. Formex and notices still use their XML readers.
// parser-output-unchanged: [eu-ecj] callers hand over the registered publisher gate; an answer parses as before.
// parser-output-unchanged: [eu-ecj] a failed source total keeps the refusal behind it; no decision it builds changes.
// parser-output-unchanged: Item build failures are reported as typed per-item records; parsed decisions are unchanged.
// parser-output-unchanged: [eu-ecj] notice fields already kept in the stored notice are declared in the source field inventory; parsed output is unchanged.
// parser-output-unchanged: Standard padded Base64 encodes the same original bytes without an intermediate buffer.
// parser-output-unchanged: [eu-ecj] Buffer.byteLength preserves exact UTF-8 byte length calculation; parser output is unchanged.
// parser-output-unchanged: [eu-ecj] extracted metadata-url schema into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: Listing and notice checks retain the existing parsers for served payloads and mark unread notice parts pending.
// parser-output-unchanged: Manifestation reads match main and accepted Formex documents retain their original bytes.
// parser-output-unchanged: [eu-ecj] extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: diagnostics and pure helper imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: jurisdiction parser imports moved to @stll/case-law-parsers.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: sections-from-ast moved verbatim to @stll/legal-ast without behavior changes.
// parser-output-unchanged: replacing static Record lookup tables with Map preserves identical parser output.
// parser-output-unchanged: [eu-ecj] bounded response body reads preserve identical payloads; only oversized responses are refused.
// parser-output-unchanged: [eu-ecj] bounded Formex archive reads yield the same entries in the same order; only oversized archives are refused.
// parser-output-unchanged: source-exclusion-contract: Publisher schemas, raw retention and coverage checks do not change parsed decision projections.
// parser-output-unchanged: [eu-ecj] capture retains original ZIP bytes; replay of existing envelopes is unchanged.
// parser-output-unchanged: a page states whether the publisher was asked; parsed decision output is unchanged.
// parser-output-unchanged: imports ingestion bindings directly from their existing owner.
// parser-output-unchanged: the stripped-text fallback triggers on the same verdict; the adapter now logs which decision fell back.
// parser-output-unchanged: adds stable capture ownership to existing failure reports; manifestation and decision parsing are unchanged.
// parser-output-unchanged: [eu-ecj] Retry documentation changes only; decision parsing is unchanged.
// parser-output-unchanged: fetch-stage telemetry and publisher retries only; parser decision fields are unchanged.
// parser-output-unchanged: Reconciliation revision projections classify listing inputs without changing parsed decision output.
// parser-output-unchanged: [eu-ecj] Quarantine recovers missing metadata and passes the shared stored decoder's parts to the existing parser. Ordinary replay and scheduled parsing are unchanged.
// parser-output-unchanged: [eu-ecj] Checked publisher responses retain the same document, XML and archive bytes.
import { panic, Result } from "better-result";

import {
  CASE_LAW_WORK_EXPRESSIONS_METADATA_KEY,
  type CaseLawWorkExpression,
} from "@stll/api-contract/case-law-source-languages";
import { EU_ECJ_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/eu-ecj.metadata-urls";
import { buildPlainTextItem } from "@stll/case-law-adapters/item-build";
import {
  inspectPublisherJson,
  PublisherPageError,
  readPublisherTextPage,
  settleCheckedPublisherPage,
  validatePublisherPage,
} from "@stll/case-law-adapters/publisher-page";
// parser-output-unchanged: publisher reads now route through typed readPublisher/readPublisherText; served payloads and parsed decisions are unchanged.
import {
  type PublisherReadInit,
  publisherReadStatusError,
  readBodyText,
  readCheckedDocumentText,
  readGatedResponse,
  readPageResponseText,
  readPublisher,
  unavailablePublisherStatus,
  unreadPublisherError,
  type UnreadPublisherOutcome,
} from "@stll/case-law-adapters/publisher-read";
import { PUBLISHER_BODY_MAX_BYTES } from "@stll/case-law-adapters/publisher-response-limit";
import { publisherTarget } from "@stll/case-law-adapters/publisher-target";
import {
  parkPublisherReadRefusal,
  PublisherRateLimitRefusalError,
  relayPublisherRateLimitRefusal,
  requireCheckedPublisherPage,
} from "@stll/case-law-adapters/retry";
import { adapterCatch, stripHtml } from "@stll/case-law-adapters/utils";
import { relayAdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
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
  isPersistableSourceDocumentId,
  listingIdentityKey,
  PUBLISHER_REQUEST,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  SOURCE_TOTAL_PROBE_FAILURE,
  sourceTotalProbeFailed,
  sourceTotalRead,
  sourceTotalRefusalOf,
  STORED_RAW_REPARSE_REJECTION,
  storedSourceSurface,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  CrawlDeferredPart,
  CrawlPartRetryListing,
  DecisionJudgeInput,
  EmptyAst,
  IngestionResult,
  ListingIdentity,
  PageUnreadListedItem,
  PendingReconciliationPart,
  ReconciliationBuildOutcome,
  ReconciliationSlicePage,
  ReconciliationSlicePageOptions,
  RefreshCrawlPartRetries,
  SourceFieldDisposition,
  SourceRawParts,
  SourceSurfaceCensus,
  SourceSurfaceDisposition,
  StoredRawReparseInput,
  StoredRawReparseOutcome,
  SyncPage,
  UnreadListedItem,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  ITEM_BUILD_FAILURE_KIND,
  type ItemBuildFailure,
} from "@stll/case-law-ingestion-core/item-build-failure";
import { DECISION_JUDGE_ROLE } from "@stll/case-law-ingestion-core/judges-consts";
import {
  META_URL_DIAGNOSTICS,
  rehydrateMetadataUrls,
} from "@stll/case-law-ingestion-core/metadata-urls";
import {
  orderedDocumentFailure,
  type OrderedDocumentHoldState,
  orderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import { toPlainTextMetadataObject } from "@stll/case-law-ingestion-core/plain-text";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  checkPublisherResponse,
  readPublisherHold,
} from "@stll/case-law-ingestion-core/publisher-page";
import {
  assertRegisteredPublisherGate,
  type RegisteredPublisherGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import { sourceRawPartPresence } from "@stll/case-law-ingestion-core/source-raw-envelope";
import {
  type AdapterStoredRawInput,
  splitStoredRawInput,
} from "@stll/case-law-ingestion-core/stored-raw-input";
import type {
  EcjLoadedDocument,
  KeywordJoiningDecision,
  ParseEcjDecisionInput,
} from "@stll/case-law-parsers/eu-ecj";
import {
  ecjConverterVersion,
  ecjDocumentHtml,
  ecjIsSimplifiedHtml,
  ecjKeywordSpacingNeedsVerbatim,
  ecjStatesKeywordChain,
  loadEcjDocument,
  parseEcjDecisionHtml,
} from "@stll/case-law-parsers/eu-ecj";
import {
  type EcjFormexBibliography,
  listEcjFormexFields,
  parseFormexBibliography,
} from "@stll/case-law-parsers/eu-ecj-formex-bibliography";
import {
  listEcjNoticeFields,
  parseEcjNotice,
} from "@stll/case-law-parsers/eu-ecj-notice";
import type {
  EcjNoticeFacts,
  EcjNoticeManifestation,
} from "@stll/case-law-parsers/eu-ecj-notice";
import { toMetadataUrl } from "@stll/case-law-parsers/sanitize-url";
import { visibleHtmlText } from "@stll/case-law-parsers/shared-inlines";
// parser-output-unchanged: [eu-ecj] the Formex archive reader keeps the same file entries in the same order.
import { ZipArchive } from "@stll/docx-core/zip";
import { sanitizeErrorForOutput } from "@stll/errors";
// parser-output-unchanged: [eu-ecj] the crawl pages a date by variant and carries an unserved variant as an unread item; a built variant's parse and stored payload are unchanged.
import { load } from "@stll/html";
// parser-output-unchanged: error output projection only; parsed decision fields are unchanged.
// parser-output-unchanged: imports the document AST from its package owner
import {
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
} from "@stll/legal-ast/decision-identifier";
import {
  type Block,
  type DocumentAst,
  hasUsableAst,
} from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
// parser-output-unchanged: SHA-256 ownership changes preserve input bytes, serialization and update order, so stored hashes and parser output remain identical.
import { sha256Hex as hashContent } from "@stll/sha256/bun";
import { readCappedBytes } from "@stll/skills/streaming";
import { Temporal } from "@stll/time";

import {
  ecjFormexDocuments,
  encodeEcjFormexArchive,
  FORMEX_ARCHIVE_PREFIX,
} from "@/api/handlers/case-law/ingestion/parsers/eu-ecj-formex-parts";
import {
  isHeldPublisherPartDeferral,
  publisherPartDeferralKey,
  sendPublisherPart,
} from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import {
  type PublisherPartRead,
  registerPublisherPartRecovery,
} from "@/api/handlers/case-law/ingestion/pipeline/publisher-part-recovery";
import { captureError } from "@/api/lib/analytics/capture";
import { DECISION_AUTHENTIC_LANGUAGE_METADATA_KEY } from "@/api/lib/case-law/decision-language";
import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  type DecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { INGESTION_USER_AGENT } from "@/api/lib/case-law/ingestion-user-agent";
import {
  isReadRefusal,
  isStoredReadUnavailable,
  READ_OUTCOME_METADATA_KEY,
  type ReadOutcome,
  storedReadUnavailable,
} from "@/api/lib/errors/read-outcome";
import {
  AdapterFetchError,
  TelemetryError,
} from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import { OBSERVATION_DETAIL } from "@/api/lib/legal-search/partial-observation-sql";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { isRecord } from "@/api/lib/type-guards";

const readEcjResponseBytes = async (
  response: Pick<Response, "body" | "status">,
  subject: string,
): Promise<Uint8Array> => {
  if (response.body === null) {
    return new Uint8Array();
  }
  const bytes = await readCappedBytes(response.body, PUBLISHER_BODY_MAX_BYTES);
  if (bytes === null) {
    return await Promise.reject(
      new AdapterFetchError({
        message: `CJEU ${subject} body exceeded ${PUBLISHER_BODY_MAX_BYTES} bytes`,
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        cursor: null,
        httpStatus: response.status,
      }),
    );
  }
  return bytes;
};

type EcjCustomFetch = (
  url: string,
  init: PublisherReadInit,
) => Promise<Response>;

/** Adapt a test-injected fetch into a typed `ReadOutcome`. */
const readCustomResponse = async (
  fetchRequest: EcjCustomFetch,
  url: string,
  init: PublisherReadInit,
): Promise<ReadOutcome<Response>> =>
  await readGatedResponse({
    request: async () =>
      await checkPublisherResponse(
        ADAPTER_KEYS.EU_ECJ,
        await fetchRequest(url, init),
        {
          timeoutMs: init.timeout ? init.timeout.ms : init.timeoutMs,
        },
      ),
    signal: init.signal ?? undefined,
    refusalScope: init.refusalScope ?? "document",
  });

/**
 * European Court of Justice (CJEU) adapter.
 *
 * Uses the Cellar SPARQL endpoint (no auth) to discover
 * decisions and Cellar's own content streams for their text.
 *
 * Flow:
 * 1. SPARQL query with date filter to list ECLIs + CELEX
 *    numbers for the cursor date range.
 * 2. For each available language, fetch the XHTML manifestation directly
 *    from Cellar's machine-to-machine content endpoint.
 *
 * Cursor format: ISO date string (YYYY-MM-DD). Each page
 * covers one day; null cursor starts 7 days ago.
 *
 * The SPARQL endpoint returns structured metadata (ECLI,
 * date, CELEX, decision type) directly — no HTML scraping
 * needed for the list.
 */

const SPARQL_URL = "https://publications.europa.eu/webapi/rdf/sparql";
const CELLAR_RESOURCE_PREFIX = "http://publications.europa.eu/resource/cellar/";
/** Where Cellar serves a manifestation and its items. */
const CELLAR_CONTENT_BASE = "https://publications.europa.eu/resource/cellar";
const CELLAR_LANGUAGE_PREFIX =
  "http://publications.europa.eu/resource/authority/language/";
// Digit runs are unbounded on purpose: Cellar's version/manifestation
// padding is an upstream detail, and the charset alone already rules out
// path traversal in the URL we build from this.
const CELLAR_MANIFESTATION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.\d+\.\d+$/u;

/**
 * All 24 official EU languages. EUR-Lex publishes CJEU
 * decisions in each; we fetch all and skip 404s for
 * translations not yet available.
 */
export const ECJ_LANGUAGES = [
  "BG",
  "CS",
  "DA",
  "DE",
  "EL",
  "EN",
  "ES",
  "ET",
  "FI",
  "FR",
  "GA",
  "HR",
  "HU",
  "IT",
  "LT",
  "LV",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SK",
  "SL",
  "SV",
] as const;

type EcjLanguage = (typeof ECJ_LANGUAGES)[number];

const eurLexSourceUrl = (lang: EcjLanguage, celex: string) =>
  `https://eur-lex.europa.eu/legal-content/${lang}/ALL/?uri=CELEX:${celex}`;

// Intl.Locale construction is not free and SPARQL pages repeat the same
// 24 language URIs thousands of times during backfills; memoize per
// Cellar code (misses included).
const ecjLanguageCache = new Map<string, EcjLanguage | undefined>();

const toEcjLanguage = (languageUri: string): EcjLanguage | undefined => {
  if (!languageUri.startsWith(CELLAR_LANGUAGE_PREFIX)) {
    return undefined;
  }
  const cellarCode = languageUri.slice(CELLAR_LANGUAGE_PREFIX.length);
  if (!/^[A-Z]{3}$/u.test(cellarCode)) {
    return undefined;
  }
  if (ecjLanguageCache.has(cellarCode)) {
    return ecjLanguageCache.get(cellarCode);
  }
  const language = new Intl.Locale(
    cellarCode.toLowerCase(),
  ).language.toUpperCase();
  const resolved = ECJ_LANGUAGES.find((supported) => supported === language);
  ecjLanguageCache.set(cellarCode, resolved);
  return resolved;
};

const toCellarManifestationId = (
  manifestationUri: string,
): string | undefined => {
  if (!manifestationUri.startsWith(CELLAR_RESOURCE_PREFIX)) {
    return undefined;
  }
  const manifestationId = manifestationUri.slice(CELLAR_RESOURCE_PREFIX.length);
  if (!CELLAR_MANIFESTATION_ID.test(manifestationId)) {
    // A Cellar-prefixed URI that fails validation means the upstream ID
    // format changed; surface it instead of silently dropping the variant.
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.unexpected_cellar_manifestation_id",
      {
        manifestationUri,
      },
    );
    return undefined;
  }
  return manifestationId;
};

// -- SPARQL --

type SparqlBinding = {
  value: string;
  type: string;
};

/**
 * One row of the listing, as the `SELECT` variables bind it.
 *
 * Exported because it is the shape of the `listing` envelope part: a caller
 * building a stored row has to state the binding that named it, and a
 * second declaration of these names could drift from the query.
 *
 * `manifestationType` is optional because listings stored before the query
 * selected it do not state it; every such listing named an XHTML
 * manifestation, which is what the query was then limited to.
 */
export type EcjSparqlBinding = {
  ecli: SparqlBinding;
  date: SparqlBinding;
  celex: SparqlBinding;
  type: SparqlBinding;
  language: SparqlBinding;
  manifestation: SparqlBinding;
  manifestationType?: SparqlBinding;
};

type SparqlResult = EcjSparqlBinding;

type SparqlResponse = {
  results: {
    bindings: SparqlResult[];
  };
};

const isSparqlBinding = (value: unknown): value is SparqlBinding =>
  isRecord(value) &&
  typeof value["value"] === "string" &&
  typeof value["type"] === "string";

const isSparqlResult = (value: unknown): value is SparqlResult =>
  isRecord(value) &&
  isSparqlBinding(value["ecli"]) &&
  isSparqlBinding(value["date"]) &&
  isSparqlBinding(value["celex"]) &&
  isSparqlBinding(value["type"]) &&
  isSparqlBinding(value["language"]) &&
  isSparqlBinding(value["manifestation"]) &&
  (value["manifestationType"] === undefined ||
    isSparqlBinding(value["manifestationType"]));

const isSparqlResponse = (value: unknown): value is SparqlResponse =>
  isRecord(value) &&
  isRecord(value["results"]) &&
  Array.isArray(value["results"]["bindings"]) &&
  value["results"]["bindings"].every(isSparqlResult);

/**
 * Bindings one response may carry. Exported because it is part of this
 * adapter's listing contract rather than an internal detail: every caller that
 * chunks a query sizes its chunk to stay under it, and a test that proves a
 * capped response is refused has to reach exactly this many bindings.
 */
export const SPARQL_LIMIT = 10_000;

const CDM_TYPE_MAP = new Map<string, string>(
  Object.entries({
    "http://publications.europa.eu/ontology/cdm#judgement": "judgment",
    "http://publications.europa.eu/ontology/cdm#order": "order",
    "http://publications.europa.eu/ontology/cdm#order_cjeu": "order",
    "http://publications.europa.eu/ontology/cdm#opinion_advocate_general":
      "opinion",
    "http://publications.europa.eu/ontology/cdm#opinion_advocate-general":
      "opinion",
  }),
);

/**
 * Query the Cellar SPARQL endpoint for CJEU decisions
 * within a date range.
 */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

/**
 * What a query does when Cellar answers with exactly `SPARQL_LIMIT` bindings,
 * which is indistinguishable from a listing cut off at the cap.
 */
const SPARQL_TRUNCATION = {
  /**
   * Refuse the page. Every caller that treats the listing as the statement of
   * what exists — the census, a re-fetch, a slice walk — would otherwise read
   * the bindings the cap left out as never published, and a partial listing
   * banked as complete reads as settled.
   */
  REFUSE: "refuse",
  /**
   * Record it and continue. The crawl's per-day window sits orders of
   * magnitude below the cap, so reaching it means the source changed shape
   * rather than that this page is short.
   */
  WARN: "warn",
} as const;

type SparqlTruncation =
  (typeof SPARQL_TRUNCATION)[keyof typeof SPARQL_TRUNCATION];

/**
 * Budget for one bulk listing query: a census chunk, a re-fetch's pre-flight,
 * a reconciliation slice page.
 *
 * Stated here so the callers that need it cannot state it separately and be
 * overruled: a caller's `AbortSignal` and this budget both bound the request,
 * so the shorter one wins, and a caller passing a 60s signal to a query
 * hardcoded at 10s gets 10s while its own constant says otherwise.
 *
 * Generous next to the measured cost — a month-wide listing answers in around
 * two seconds — because the callers are bulk operations without retries, where
 * one slow response ends a run that has to start over. The live crawl keeps
 * the tighter per-request default: its per-day pages are small, and a crawl
 * that stalls should fail and move its cursor on.
 */
export const ECJ_LISTING_TIMEOUT_MS = 60_000;

type QueryDecisionsOptions = {
  dateFrom: string;
  dateTo: string;
  signal: AbortSignal;
  /**
   * Budget for this request. Bounds it together with `signal`, so a caller
   * gets the shorter of the two rather than whichever the query happens to
   * hardcode.
   */
  timeoutMs: number;
  /** How a response that reached the binding cap is treated. */
  truncation: SparqlTruncation;
  /**
   * Restrict the page to these CELEX numbers. Used to record fixtures
   * for named decisions through the same query the crawl runs, instead
   * of crawling a whole publication day to reach them.
   */
  celexFilter?: readonly string[];
};

/** CELEX numbers are alphanumeric with optional bracketed suffixes. */
const CELEX = /^[0-9A-Z()]+$/u;

/** Boundary check for callers that accept CELEX numbers as input. */
export const isValidCelex = (value: string): boolean => CELEX.test(value);

/**
 * The manifestation types that carry a decision's text as markup this adapter
 * reads, most preferred first: the Office's converter output, then the
 * Court's own HTML. Both go through the same parse; the order decides only
 * which one a variant published in both is read from.
 */
const ECJ_DOCUMENT_MANIFESTATION_TYPES = ["xhtml", "html"] as const;

/**
 * Where a binding's manifestation sits in that preference. A listing stored
 * before the query selected the type named XHTML, the only type it listed.
 */
const MANIFESTATION_RANK: ReadonlyMap<string, number> = new Map(
  ECJ_DOCUMENT_MANIFESTATION_TYPES.map((type, rank) => [type, rank]),
);

const manifestationPreference = (binding: EcjSparqlBinding): number =>
  MANIFESTATION_RANK.get(binding.manifestationType?.value ?? "xhtml") ??
  ECJ_DOCUMENT_MANIFESTATION_TYPES.length;

const ECJ_SPARQL_PREFIXES = `PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>`;

/**
 * The graph pattern and filters that decide which variants this adapter can
 * hold. The listing and the source total both embed it, so the reported total
 * and the stored rows are drawn from one definition. Languages are narrowed
 * after the query by `toEcjLanguage`: a language filter inside the pattern
 * pushes the count query past the endpoint's 60-second limit.
 *
 * A variant is holdable in any of `ECJ_DOCUMENT_MANIFESTATION_TYPES`. The
 * Office publishes a translation first as the Court's own HTML and converts
 * it to XHTML later, often months afterwards and sometimes never; a pattern
 * limited to XHTML lists a decision in the few languages already converted
 * and leaves its other translations invisible to the crawl, to the
 * reconciliation walk and to the source total alike.
 */
export const ECJ_DECISION_PATTERN = `
  ?doc cdm:case-law_ecli ?ecli .
  ?doc cdm:work_date_document ?date .
  ?doc cdm:resource_legal_id_celex ?celex .
  ?doc a ?type .
  ?expression cdm:expression_belongs_to_work ?doc .
  ?expression cdm:expression_uses_language ?language .
  ?manifestation cdm:manifestation_manifests_expression ?expression .
  ?manifestation cdm:manifestation_type ?manifestationType .
  FILTER(?type IN (
    cdm:judgement,
    cdm:order,
    cdm:order_cjeu,
    cdm:opinion_advocate_general,
    cdm:opinion_advocate-general
  ))
  FILTER(STR(?manifestationType) IN (${ECJ_DOCUMENT_MANIFESTATION_TYPES.map(
    (type) => `"${type}"`,
  ).join(", ")}))`;

/**
 * The source total per language, counted in the unit a row is stored under:
 * distinct CELEX numbers, so one (CELEX, language) pair counts once. Cellar
 * can hold several works for one CELEX and language; they settle onto one
 * stored row, so counting works would report variants no crawl can hold.
 */
export const ECJ_TOTAL_COUNT_QUERY = `
${ECJ_SPARQL_PREFIXES}
SELECT ?language (COUNT(DISTINCT ?celex) AS ?n)
WHERE {
${ECJ_DECISION_PATTERN}
}
GROUP BY ?language`.trim();

/**
 * Sum the per-language counts for the languages the listing keeps, or
 * `undefined` when the payload is not the shape the query asks for.
 * `sourceTotalRead` rejects a sum that is not a positive integer.
 */
const sumEcjTotalCount = (json: unknown): number | undefined => {
  if (!isRecord(json)) {
    return undefined;
  }
  const results = json["results"];
  if (!isRecord(results) || !Array.isArray(results["bindings"])) {
    return undefined;
  }
  let total = 0;
  for (const binding of results["bindings"]) {
    if (
      !isRecord(binding) ||
      !isSparqlBinding(binding["language"]) ||
      !isSparqlBinding(binding["n"])
    ) {
      return undefined;
    }
    if (toEcjLanguage(binding["language"].value) !== undefined) {
      total += Number(binding["n"].value);
    }
  }
  return total;
};

type ListingQueryOptions = {
  dateFrom: string;
  dateTo: string;
  celexFilter?: readonly string[] | undefined;
};

/**
 * The listing query, in the one shape this endpoint answers.
 *
 * Two shapes it does not, both of which a reader would write first:
 *
 * - `cdm:resource_legal_id_celex` holds `xsd:string`-typed literals, and a
 *   plain `"62022CJ0128"` literal is a different RDF term. The query answers
 *   200 with no rows, so the miss looks exactly like a decision the Office
 *   does not hold. The datatype is therefore written out.
 * - Selecting into an unbound `?celex` and filtering it with `STR()` puts the
 *   whole CELEX index inside the filter, and the endpoint stops answering.
 *   `VALUES` binds the term before the pattern is joined instead.
 *
 * Exported so both shapes are assertions over the builder rather than
 * something a reader has to keep in mind.
 */
export const buildListingQuery = ({
  dateFrom,
  dateTo,
  celexFilter,
}: ListingQueryOptions): string => {
  const celexClause =
    celexFilter && celexFilter.length > 0
      ? `\n  VALUES ?celex { ${celexFilter.map((celex) => `"${celex}"^^xsd:string`).join(" ")} }`
      : "";

  return `
${ECJ_SPARQL_PREFIXES}
SELECT DISTINCT ?ecli ?date ?celex ?type ?language ?manifestation ?manifestationType
WHERE {${celexClause}
${ECJ_DECISION_PATTERN}
  FILTER(STR(?date) >= "${dateFrom}")
  FILTER(STR(?date) <= "${dateTo}")
}
ORDER BY ASC(?date) ASC(?celex) ASC(?language)
LIMIT ${SPARQL_LIMIT}`.trim();
};

const queryDecisions = async ({
  dateFrom,
  dateTo,
  signal,
  timeoutMs,
  truncation,
  celexFilter,
}: QueryDecisionsOptions): Promise<SparqlResult[]> => {
  if (!ISO_DATE.test(dateFrom) || !ISO_DATE.test(dateTo)) {
    throw new AdapterFetchError({
      message: `Invalid date format: ${dateFrom} / ${dateTo}`,
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      cursor: dateFrom,
    });
  }

  const invalidCelex = celexFilter?.find((celex) => !CELEX.test(celex));
  if (invalidCelex !== undefined) {
    throw new AdapterFetchError({
      message: `Invalid CELEX number: ${invalidCelex}`,
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      cursor: dateFrom,
    });
  }

  const query = buildListingQuery({ dateFrom, dateTo, celexFilter });

  const response = await readPublisher(SPARQL_URL, {
    fetchStage: "listing",
    refusalScope: "source",
    adapterKey: ADAPTER_KEYS.EU_ECJ,
    retryPolicy: "publisher-backoff",
    method: "POST",
    signal,
    timeoutMs,
    headers: {
      Accept: "application/sparql-results+json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": INGESTION_USER_AGENT,
    },
    body: new URLSearchParams({ query }).toString(),
  });

  const outcome =
    response.type === "present"
      ? await readPageResponseText(response.value, signal)
      : response;
  if (outcome.type !== "present") {
    if (
      outcome.type === "unavailable" &&
      outcome.cause.kind === "thrown" &&
      outcome.cause.error instanceof AdapterFetchError
    ) {
      return await Promise.reject(
        relayAdapterFetchError(outcome.cause.error, {
          message: `CJEU SPARQL error: ${outcome.cause.error.message}`,
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          cursor: dateFrom,
        }),
      );
    }
    return await Promise.reject(
      unreadPublisherError({
        outcome,
        message: "CJEU SPARQL error",
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        cursor: dateFrom,
      }),
    );
  }

  const context = { adapterKey: ADAPTER_KEYS.EU_ECJ, cursor: dateFrom };
  const checked = await settleCheckedPublisherPage(
    readPublisherTextPage<EcjSparqlBinding[]>({
      ...context,
      ...outcome.value,
      refusalScope: "source",
      isEmpty: (bindings) => bindings.length === 0,
      inspect: (body) =>
        inspectPublisherJson(body, (json) =>
          isSparqlResponse(json) ? json.results.bindings : null,
        ),
    }),
    context,
    signal,
  );
  const bindings = requireCheckedPublisherPage(checked);

  if (bindings.length === SPARQL_LIMIT) {
    if (truncation === SPARQL_TRUNCATION.REFUSE) {
      throw new AdapterFetchError({
        message: `CJEU SPARQL listing truncated at ${SPARQL_LIMIT} bindings for ${dateFrom}..${dateTo}; narrow the date range or the CELEX chunk`,
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        cursor: dateFrom,
      });
    }
    getIngestionDiagnosticsSink().warn("case_law.ingestion.sparql_limit_hit", {
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      limit: SPARQL_LIMIT,
      date: dateFrom,
    });
  }

  return bindings;
};

// -- CELEX to case number --

/**
 * Parse a CELEX number into a human-readable case number.
 *
 * CELEX sector 6 format: 6{year}{type}{number}
 * e.g. "62024CJ0436" → "C-436/24"
 *      "62023TJ0201" → "T-201/23"
 */
/**
 * A case-law CELEX number: sector 6, the year, a two-letter descriptor and
 * the case number. The descriptor's first letter names the court (C the Court
 * of Justice, T the General Court, F the Civil Service Tribunal) and its
 * second the document (J judgment, O order, C opinion, T third-party
 * proceedings, …), so every document form of a court maps to that court's
 * register, `62013FO0060` (an order) as much as `62009FJ0100`.
 */
const CASE_LAW_CELEX =
  /^6(?<year>\d{4})(?<court>[CTF])[A-Z](?<num>\d{1,4})(?!\d)/u;

export const celexToCaseNumber = (celex: string): string => {
  const { year, court, num } = CASE_LAW_CELEX.exec(celex)?.groups ?? {};
  if (year === undefined || court === undefined || num === undefined) {
    return celex;
  }
  // "2024" → "24"; leading zeros of the case number drop.
  return `${court}-${String(Number.parseInt(num, 10))}/${year.slice(2)}`;
};

/**
 * A docket inside the publisher's wording of it: `Case C-128/22`, `Věc
 * 302/87.`, `Case 8-55.`, `Joined Cases C-6/90 and C-9/90`. The court
 * letter is optional because the Court of Justice numbered its cases
 * without one until the Court of First Instance was set up in 1989.
 */
const STATED_DOCKET =
  /(?:(?<letter>[A-Z])\s*[-‑–]\s*)?(?<number>\d{1,4})\s*[/‑–-]\s*(?<year>\d{2})\b/gu;

/** A run of digits as the number it names is written, `0120` as `120`. */
const withoutLeadingZeros = (digits: string): string =>
  digits.replace(/^0+(?=\d)/u, "");

/**
 * The words the publisher sets between two dockets of one decision, in its
 * 24 languages: "and" and "to". A closed list, since any other word there
 * says something else of the second number ("formerly", "against", "of").
 */
const DOCKET_JOINING_WORDS = [
  "and|et|und|a|i|oraz|ir|és|un|ja|och|en|e|και|y|și|и|in|u|agus|og",
  "to|à|bis|až|do|iki|līdz|kuni|till|tot|tot en met|έως|până la|до|sa|go",
  "i od|in od|e da|un no",
].join("|");

/**
 * A docket as a list prints it. Its year may stand on a later one only; one
 * without a court letter has at most three digits, so no year reads as one.
 */
const LISTED = String.raw`(?:[A-Z]\s*[-‑–]\s*\d{1,4}|\d{1,3})(?:\s*[/‑–-]\s*\d{2}(?!\d))?`;

/**
 * A comma, a dash between two whole dockets or a joining word. The dash asks
 * for a court letter or a slashed year after it: "11-12" is one docket of an
 * early year, and reading it as two as well would try every split of a run.
 */
const LIST_SEPARATOR = String.raw`\.?(?:\s*[,;]\s*(?:(?:od|da|and)\s+)?|\s*[–—-]\s*(?=[A-Z]\s*[-‑–]|\d{1,3}\s*/)|\s+(?:${DOCKET_JOINING_WORDS})\s+)`;

/**
 * The capitals of a procedure after a docket: `P`, `P-DEP`, `P(R)`. Never the
 * court letter of a docket that follows a dash (`P-C-671/20`).
 */
const PROCEDURE = String.raw`(?:\.?\s(?:\p{Lu}+|\(\p{Lu}+\))(?:\(\p{Lu}+\)|[‑-]\p{Lu}+(?![\p{Lu}]|\s*[-‑–]\s*\d))*(?!\p{Lu}))*`;

/**
 * A statement that is a list of dockets and nothing else with a number in it:
 * `Joined Cases C-584/10 P, C-593/10 P and C-595/10 P`, `C-615/20. és
 * C-671/20. sz. egyesített ügyek`. A date, a law's number or a second case
 * named in passing leaves the statement unread.
 */
const DOCKET_LIST = new RegExp(
  String.raw`^\D*?(?<![\p{L}\d‑–-])(?<list>${LISTED}(?:${PROCEDURE}${LIST_SEPARATOR}${LISTED})*)\D*$`,
  "u",
);

/** One docket of such a list; its year may stand on a later one only. */
const LISTED_DOCKET =
  /(?:(?<letter>[A-Z])\s*[-‑–]\s*)?(?<number>\d{1,4})(?:\s*[/‑–-]\s*(?<year>\d{2})(?!\d))?/gu;

/**
 * The dockets a list states, as the Court writes them. Cases of one year
 * print it once, at the last of them: `211 and 212/83, 77 and 78/84`.
 */
const listedDockets = (statement: string): readonly string[] => {
  const list = DOCKET_LIST.exec(statement)?.groups?.["list"] ?? "";
  const dockets: string[] = [];
  let shared: string | undefined;
  for (const { groups } of [...list.matchAll(LISTED_DOCKET)].toReversed()) {
    const { letter, number, year = shared } = groups ?? {};
    if (number === undefined || year === undefined) {
      return [];
    }
    shared = year;
    dockets.unshift(
      `${letter === undefined ? "" : `${letter}-`}${withoutLeadingZeros(number)}/${year}`,
    );
  }
  return dockets;
};

/**
 * The decision's case number, as the publisher states it.
 *
 * The CELEX gives the case's ordinal and year but not how it was named:
 * the `C-` prefix exists only since 1989, and an older case is `120/78`,
 * never `C-120/78`. So the publisher's own statements of the docket (the
 * Formex bibliography first, which is language-independent, then the
 * notice's wording) decide whether the prefix is part of it. A docket
 * they do not state keeps the CELEX reading.
 */
export const ecjCaseNumber = (
  celex: string,
  statements: readonly string[],
): string => {
  const derived = celexToCaseNumber(celex);
  const parts = /^[A-Z]-(?<ordinal>\d+)\/(?<year>\d{2})$/u.exec(
    derived,
  )?.groups;
  const ordinal = parts?.["ordinal"];
  const year = parts?.["year"];
  if (ordinal === undefined || year === undefined) {
    return derived;
  }
  const withoutLetter = `${withoutLeadingZeros(ordinal)}/${year}`;
  for (const statement of statements) {
    if (listedDockets(statement).at(0) === withoutLetter) {
      return withoutLetter;
    }
    for (const stated of statement.matchAll(STATED_DOCKET)) {
      const { letter, number } = stated.groups ?? {};
      if (
        number === undefined ||
        withoutLeadingZeros(number) !== withoutLeadingZeros(ordinal) ||
        stated.groups?.["year"] !== year
      ) {
        continue;
      }
      return letter === undefined ? `${ordinal}/${year}` : derived;
    }
  }
  return derived;
};

/**
 * The other case numbers one decision settles, as the publisher states them.
 *
 * Joined cases end in one document, filed under the first case's CELEX, and a
 * citation may print any of their numbers, so each is an identifier of the
 * decision. Only a list opening with the decision's own docket speaks of it,
 * and only dockets of the same court are read. A span ("3/57 to 7/57") gives
 * the two dockets it prints, never the ones between them.
 */
export const ecjJoinedCaseNumbers = (
  caseNumber: string,
  statements: readonly string[],
): readonly string[] => {
  const joined = new Set<string>();
  const courtOf = (docket: string): string =>
    /^[A-Z]-/u.exec(docket)?.[0] ?? "";
  for (const statement of statements) {
    const dockets = listedDockets(statement);
    // The first case names the document; a list opening with another one
    // speaks of another decision.
    if (dockets.at(0) !== caseNumber) {
      continue;
    }
    for (const docket of dockets) {
      if (docket !== caseNumber && courtOf(docket) === courtOf(caseNumber)) {
        joined.add(docket);
      }
    }
  }
  // Beside the case number and the ECLI, as many as a decision can store.
  return [...joined].slice(0, DECISION_IDENTIFIER_STORED_MAX_COUNT - 2);
};

/** One language variant of one decision, as Cellar lists it. */
export type EcjCelexVariant = {
  celex: string;
  language: EcjLanguage;
};

/**
 * The language tag a stored row carries, from the Cellar language this
 * publisher lists. Cellar states languages in upper case and the schema stores
 * them lower; the fallback identity index is keyed on the stored form, so the
 * conversion lives here rather than at each call site.
 */
const ecjRowLanguage = (language: EcjLanguage): string =>
  language.toLowerCase();

/**
 * The identity a stored row carries: the publisher's CELEX number and the
 * language of the manifestation the row holds.
 *
 * The CELEX alone would not do, because this source stores one row per
 * language variant of a document — the same judgment in 24 languages is 24
 * rows, and a single identity for all of them would let each translation
 * overwrite the last. The docket alone would not either, and that is the
 * defect this replaces: several documents settle one docket (an opinion, a
 * judgment and an order all numbered C-100/23), so `(caseNumber, language)`
 * named a docket rather than a document and collapsed them onto one row.
 *
 * Stated once so the crawl's writes and the reconciliation's held-lookup
 * cannot key the same variant differently: a second copy would let the loop
 * read stored decisions as missing and re-fetch them forever. `undefined` is
 * the CELEX no store can hold, which is keyed on the docket instead and is
 * therefore not an identity a walk may hunt.
 */
export const ecjSourceDocumentId = (
  celex: string,
  language: string,
): string | undefined => {
  if (!isValidCelex(celex)) {
    return undefined;
  }
  const identity = `${celex}:${language}`;
  return isPersistableSourceDocumentId(identity) ? identity : undefined;
};

/** The identity the ingest would store for one listed variant. */
export const ecjListingIdentity = ({
  celex,
  language,
}: EcjCelexVariant): ListingIdentity => {
  const sourceDocumentId = ecjSourceDocumentId(celex, ecjRowLanguage(language));
  return sourceDocumentId === undefined
    ? { type: "unidentifiable" }
    : { type: "document", sourceDocumentId };
};

/**
 * The distinct (CELEX, language) variants a set of bindings names.
 *
 * A work can expose several XHTML manifestations of one language
 * (re-publications), and bindings for a language this adapter does not
 * publish are dropped exactly as the crawl drops them.
 */
const distinctVariants = (
  bindings: readonly SparqlResult[],
): EcjCelexVariant[] => {
  const variants: EcjCelexVariant[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    const language = toEcjLanguage(binding.language.value);
    if (language === undefined) {
      continue;
    }
    const key = `${binding.celex.value}:${language}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    variants.push({ celex: binding.celex.value, language });
  }
  return variants;
};

// -- Fulltext --

/**
 * Fetch one language's XHTML manifestation from a validated Cellar
 * content stream. Returns the verbatim document, or undefined when the
 * translation is unavailable or the request fails.
 *
 * Both undefined cases reach the caller as "the publisher does not serve
 * this variant", which the reconciliation loop eventually retires, so each
 * one is logged: an unserved variant and a failed request are the same
 * value here and must not be the same event.
 */
type FetchManifestationOptions = {
  manifestationId: string;
  celex: string;
  lang: EcjLanguage;
  signal: AbortSignal;
  accept?: (typeof DOCUMENT_MEDIA_TYPES)[number];
};

/** Shortest plausible decision; below this the response is not a document. */
const MIN_DOCUMENT_LENGTH = 100;

/**
 * What the manifestation URL is asked for, and the only thing accepted back.
 *
 * Unnegotiated, the manifestation resource answers its own RDF description,
 * which is long enough to pass the length check and would be stored as the
 * decision's text. The response is therefore held to the format asked for
 * rather than to its size.
 */
const XHTML_MEDIA_TYPE = "application/xhtml+xml";
const HTML_MEDIA_TYPE = "text/html";
const DOCUMENT_MEDIA_TYPES = [XHTML_MEDIA_TYPE, HTML_MEDIA_TYPE] as const;

/**
 * How many of a manifestation's items to try once negotiation has failed.
 *
 * Cellar addresses a manifestation two ways and neither covers the corpus on
 * its own, so the document is looked for under both. Negotiating on the
 * manifestation redirects to the right item for works Cellar stores that way;
 * for the rest that URL answers 404 whatever is asked for, and the document is
 * only reachable as a numbered item under it. The item ordinal is not fixed
 * either — `DOC_1` is the manifestation's first item, not necessarily its
 * document — so the items are tried in order rather than guessed at.
 *
 * Two is enough for every manifestation observed; the third is margin. The
 * walk only runs when negotiation has already failed, so the modern corpus
 * still costs one request.
 */
const MAX_MANIFESTATION_ITEMS = 3;

/**
 * Budget for acquiring one variant, across every address tried.
 *
 * Derived rather than chosen: the lookup makes at most one negotiated request
 * plus one per item, each already bounded by `ADAPTER_TIMEOUT.REQUEST`. Bounding
 * the whole lookup by a single request's budget instead would abort the walk
 * partway and drop a document Cellar serves, which is the failure this fallback
 * exists to prevent.
 */
const MANIFESTATION_LOOKUP_TIMEOUT =
  ADAPTER_TIMEOUT.REQUEST * (MAX_MANIFESTATION_ITEMS + 1);

/**
 * The media type a `Content-Type` names, without its parameters.
 *
 * Compared whole and case-insensitively rather than searched for. A parameter
 * can carry an allowed type into a header that names something else
 * (`application/rdf+xml; profile="text/html"`), which is the one response this
 * check exists to refuse; and the grammar lets a publisher spell the type
 * `Application/XHTML+XML`, which a substring test would reject and this
 * adapter would then retire as unavailable. `pl-courts.ts` keys its listing
 * answers by the same rule; worth extracting to the shared adapter utils once
 * a third caller needs it.
 */
const mediaTypeOf = (contentType: string): string =>
  (contentType.split(";").at(0) ?? "").trim().toLowerCase();

/**
 * Statuses that say this address cannot serve this representation, and so are
 * the only ones worth spending the next address on.
 *
 * Any other failure — throttling, a gateway error, a timeout — says nothing
 * about the address. Walking on would ask a publisher already refusing load
 * for the same document three more times, and would then report as
 * permanently unserved a variant that was merely unreachable, which is the
 * conflation this adapter exists to avoid.
 */
const ADDRESS_EXHAUSTED_STATUSES = [404, 406, 410, 415] as const;

/**
 * Statuses worth holding the page's cursor for.
 *
 * A timeout, a throttle or a server fault is the publisher failing to answer,
 * and the identical request can succeed later. Every other refusal is this
 * request being rejected on its merits, and since `fetchPage` walks a day's
 * variants with no per-variant catch, propagating one would hold the date
 * cursor on that variant for good. 401 and 403 pin the crawl exactly as 400
 * would, so the split is on retryability rather than on a single status.
 */
const RETRYABLE_STATUSES = [408, 429] as const;

const isRetryableStatus = (status: number): boolean =>
  status >= 500 || RETRYABLE_STATUSES.some((retryable) => retryable === status);

type ManifestationRead =
  | { type: "document"; html: string; url: string }
  | { type: "address-exhausted"; status: number }
  | { type: "fetch-failed"; outcome: UnreadPublisherOutcome };

type ReadDocumentOptions = {
  /** The manifestation or one of its items, under {@link CELLAR_CONTENT_BASE}. */
  resource: string;
  /**
   * `undefined` for an item URL, rather than the document types. Cellar serves
   * an older item as `text/html;type=simplified` and matches an `Accept`
   * against that whole type, so naming `text/html` answers 406 on exactly the
   * documents the item walk exists to reach.
   */
  accept: string | undefined;
  celex: string;
  lang: EcjLanguage;
  signal: AbortSignal;
};

/**
 * Read one candidate address, yielding the document only when the response is
 * one. An unusable answer is not reportable on its own: only the caller knows
 * whether another address is left to try.
 */
const readDocumentResponse = async ({
  resource,
  accept,
  celex,
  lang,
  signal,
}: ReadDocumentOptions): Promise<ManifestationRead> => {
  const url = `${CELLAR_CONTENT_BASE}/${resource}`;
  const outcome = await readPublisher(url, {
    fetchStage: "document",
    adapterKey: ADAPTER_KEYS.EU_ECJ,
    retryPolicy: "publisher-backoff",
    signal,
    timeoutMs: ADAPTER_TIMEOUT.REQUEST,
    headers: {
      "User-Agent": INGESTION_USER_AGENT,
      ...(accept === undefined ? {} : { Accept: accept }),
    },
  });

  if (outcome.type === "absent") {
    return {
      type: "address-exhausted",
      status: outcome.evidence === "http-410" ? 410 : 404,
    };
  }
  if (outcome.type !== "present") {
    if (outcome.type === "unavailable" && outcome.cause.kind === "status") {
      const failedStatus = outcome.cause.status;
      if (
        ADDRESS_EXHAUSTED_STATUSES.some((status) => status === failedStatus)
      ) {
        return { type: "address-exhausted", status: failedStatus };
      }
    }
    return { type: "fetch-failed", outcome };
  }

  const response = outcome.value;
  const body = await readCheckedDocumentText(outcome, {
    adapterKey: ADAPTER_KEYS.EU_ECJ,
    signal,
    inspect: Result.ok,
  });
  if (body.type !== "present") {
    return { type: "fetch-failed", outcome: body };
  }
  const mediaType = mediaTypeOf(response.headers.get("content-type") ?? "");
  if (!DOCUMENT_MEDIA_TYPES.some((type) => type === mediaType)) {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.manifestation_not_a_document",
      {
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        celex,
        language: lang,
        mediaType,
        url,
      },
    );
    return { type: "address-exhausted", status: response.status };
  }

  return body.value.length > MIN_DOCUMENT_LENGTH
    ? { type: "document", html: body.value, url }
    : { type: "address-exhausted", status: response.status };
};

type ManifestationAddress = { resource: string; accept: string | undefined };

/**
 * The document and the address that actually served it, which is not always
 * the one the manifestation is named by: an item-only manifestation answers
 * 404 at its own URL, so persisting that as the decision's `documentUrl`
 * would publish a dead link.
 */
type ManifestationDocument = { html: string; url: string };

type ManifestationLookup =
  | ({ type: "document" } & ManifestationDocument)
  | { type: "exhausted"; statuses: number[] }
  | { type: "failed"; outcome: UnreadPublisherOutcome };

type ReadFirstServedOptions = {
  addresses: ManifestationAddress[];
  /** Refused statuses so far, in address order; appended to as they come. */
  statuses: number[];
  celex: string;
  lang: EcjLanguage;
  signal: AbortSignal;
};

/**
 * Try each address in turn, yielding the first that serves a document.
 *
 * Recursive rather than a loop because the addresses must be tried in order
 * and stopped at: awaiting them together would ask Cellar for every address
 * of every variant, several times the requests for the fleet's most expensive
 * source, to discard all but one answer.
 */
const readFirstServedAddress = async ({
  addresses,
  statuses,
  celex,
  lang,
  signal,
}: ReadFirstServedOptions): Promise<ManifestationLookup> => {
  const [address, ...rest] = addresses;
  if (address === undefined) {
    return { type: "exhausted", statuses };
  }

  const read = await readDocumentResponse({
    resource: address.resource,
    accept: address.accept,
    celex,
    lang,
    signal,
  });
  if (read.type === "document") {
    return { type: "document", html: read.html, url: read.url };
  }
  if (read.type === "fetch-failed") {
    return { type: "failed", outcome: read.outcome };
  }

  statuses.push(read.status);
  return readFirstServedAddress({
    addresses: rest,
    statuses,
    celex,
    lang,
    signal,
  });
};

type FetchManifestationResult = Result<
  ManifestationDocument | undefined,
  AdapterFetchError
>;

const fetchManifestation = async ({
  manifestationId,
  celex,
  lang,
  signal,
  accept = XHTML_MEDIA_TYPE,
}: FetchManifestationOptions): Promise<FetchManifestationResult> => {
  const contentUrl = `${CELLAR_CONTENT_BASE}/${manifestationId}`;
  const fetched = await Result.tryPromise({
    try: async () =>
      await readFirstServedAddress({
        // The manifestation itself first, with the format asked for by content
        // negotiation. `DOC_1` names its first item, and the XHTML is not
        // always the first: older works expose it at a later ordinal, so a
        // fixed item number 404s on documents Cellar does serve.
        addresses: [
          { resource: manifestationId, accept },
          ...Array.from(
            { length: MAX_MANIFESTATION_ITEMS },
            (_unused, index): ManifestationAddress => ({
              resource: `${manifestationId}/DOC_${index + 1}`,
              accept: undefined,
            }),
          ),
        ],
        statuses: [],
        celex,
        lang,
        signal,
      }),
    catch: (cause) =>
      cause instanceof AdapterFetchError
        ? cause
        : new AdapterFetchError({
            message: `CJEU manifestation fetch failed for ${celex}/${lang}`,
            adapterKey: ADAPTER_KEYS.EU_ECJ,
            cursor: null,
            cause,
          }),
  });
  if (Result.isError(fetched)) {
    return fetched;
  }
  const lookup = fetched.value;
  switch (lookup.type) {
    case "document":
      return Result.ok({ html: lookup.html, url: lookup.url });
    case "failed":
      if (
        lookup.outcome.type === "unavailable" &&
        lookup.outcome.cause.kind === "status" &&
        !isRetryableStatus(lookup.outcome.cause.status)
      ) {
        // A deterministic bad document request must not pin the crawl's
        // date cursor and prevent every later decision from being fetched.
        getIngestionDiagnosticsSink().warn(
          "case_law.ingestion.manifestation_rejected",
          {
            adapterKey: ADAPTER_KEYS.EU_ECJ,
            celex,
            language: lang,
            httpStatus: lookup.outcome.cause.status,
            url: contentUrl,
          },
        );
        return Result.ok(undefined);
      }
      return Result.err(
        unreadPublisherError({
          outcome: lookup.outcome,
          message: "CJEU document request failed",
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          cursor: null,
        }),
      );
    case "exhausted":
      getIngestionDiagnosticsSink().warn(
        "case_law.ingestion.manifestation_unavailable",
        {
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          celex,
          language: lang,
          httpStatuses: lookup.statuses.join(","),
          url: contentUrl,
        },
      );
      return Result.ok(undefined);
    default: {
      lookup satisfies never;
      return panic(`Unhandled lookup: ${String(lookup)}`);
    }
  }
};

/**
 * Parse a manifestation into an AST, sections and fulltext.
 *
 * A parse failure must not lose the decision: the raw XHTML is stored
 * either way, so fall back to stripped text and an empty AST and let
 * the guard tests and the validator surface the regression.
 *
 * No fulltext is the one exception, and it means the response was not a
 * decision to begin with; `ecjDecisionFromHtml` drops such a result
 * rather than storing a document nobody can read.
 */
type ParsedManifestation = {
  documentAst: DocumentAst | EmptyAst;
  sections: DecisionSection[] | undefined;
  fulltext: string | undefined;
  keywords: string[];
  /** Whether the keyword chain was kept whole at a spaced hyphen-like character. */
  keywordChainKeptWhole: boolean;
  /** What the suspended-compound rule decided, where it had to decide. */
  keywordJoiningDecision: KeywordJoiningDecision | null;
};

/**
 * The decision's sections, with the ruling under its own heading.
 *
 * The parser makes the sentence that introduces the operative part ("On
 * those grounds, the Court hereby rules:") its heading. `sectionsFromAst`
 * cuts at a level-1 heading and again where the ruling begins, so that
 * heading would title an empty section ahead of an untitled ruling. An
 * empty titled section followed by an untitled one gives it its title.
 */
const ecjSections = (blocks: readonly Block[]): DecisionSection[] => {
  const folded: DecisionSection[] = [];
  for (const section of sectionsFromAst(blocks)) {
    const previous = folded.at(-1);
    if (
      previous?.text === "" &&
      previous.title !== null &&
      section.title === null
    ) {
      folded[folded.length - 1] = {
        ...section,
        index: previous.index,
        title: previous.title,
      };
      continue;
    }
    folded.push({ ...section, index: folded.length });
  }
  return folded;
};

const parseManifestation = (
  input: ParseEcjDecisionInput,
): ParsedManifestation => {
  try {
    const parsed = parseEcjDecisionHtml(input);
    // A parse that lost source text is worse than no parse: the reader
    // renders the AST, so the missing paragraphs would be invisible.
    // Fall through to the stripped-text fallback, which keeps
    // everything. The fallback stores no AST, so the pipeline's retention
    // check never sees this parse; the error below is what says which
    // decision needs the parser fixed.
    const lostContent = parsed.validationIssues.some(
      (code) => code === "CONTENT_LOSS" || code === "MISSING_WORDS",
    );
    if (lostContent) {
      getIngestionDiagnosticsSink().error(
        "case_law.ingestion.parse_lost_content_fallback",
        {
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          celex: input.celex,
          caseNumber: input.caseNumber,
          codes: parsed.validationIssues.join(","),
          ...(input.language === undefined ? {} : { language: input.language }),
          ...(input.sourceUrl === undefined ? {} : { url: input.sourceUrl }),
        },
      );
    }
    // An unmatched layout is not a page: the whole body is the document
    // and its text is the Court's, so rule 10 keeps it exactly as before.
    // Only a page built out of the publisher's chrome is refused, and
    // only in the fallback below.
    if (
      parsed.boundary !== "page-chrome" &&
      parsed.documentAst.blocks.length > 0 &&
      !lostContent
    ) {
      return {
        documentAst: parsed.documentAst,
        sections: ecjSections(parsed.documentAst.blocks),
        fulltext: parsed.fulltext,
        keywords: parsed.keywords,
        keywordChainKeptWhole: parsed.keywordChainKeptWhole,
        keywordJoiningDecision: parsed.keywordJoiningDecision,
      };
    }
  } catch (error) {
    captureError(
      new TelemetryError({
        message: `[eu-ecj] parse failed for ${input.celex}`,
        cause: error,
      }),
      handlerErrorContext("adapters.parseManifestation"),
    );
  }

  // Bounded to the decision, as a parse would have been: a page that
  // carries the decision also carries its own navigation and footer,
  // and neither belongs in a decision's stored text.
  const source = ecjDocumentHtml(input.html);

  // Rule 10 keeps text a parser could not classify, because that text is
  // still the decision's — a layout whose markers this parser does not
  // recognise reaches the stripped-text path below, unchanged.
  //
  // A response built out of the publisher's component library and
  // carrying no converter output at all is a different thing: the site's
  // own shell, served under a success status for a language variant the
  // Court has not published. Storing it would file the publisher's
  // navigation and contact block under a case number, so it is reported
  // as no document, exactly as an unserved variant is. Both of the
  // publisher's own signals have to agree before that happens, so one
  // selector that stopped matching cannot retire a real decision.
  if (source.boundary === "page-chrome") {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.manifestation_not_a_decision",
      {
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        celex: input.celex,
        caseNumber: input.caseNumber,
        ...(input.language === undefined ? {} : { language: input.language }),
        ...(input.sourceUrl === undefined ? {} : { url: input.sourceUrl }),
      },
    );
    return {
      documentAst: EMPTY_AST,
      sections: undefined,
      fulltext: undefined,
      keywords: [],
      keywordChainKeptWhole: false,
      keywordJoiningDecision: null,
    };
  }

  const text = stripHtml({ html: source.html }).trim();
  return {
    documentAst: EMPTY_AST,
    sections: undefined,
    fulltext: text.length > MIN_DOCUMENT_LENGTH ? text : undefined,
    keywords: [],
    keywordChainKeptWhole: false,
    keywordJoiningDecision: null,
  };
};

/** First year the Court sat; the oldest decisions Cellar can list. */
const COURT_EPOCH_YEAR = ADAPTER_MANIFESTS[
  ADAPTER_KEYS.EU_ECJ
].dateRange.fromInclusive.slice(0, 4);

/** First day the Court sat; the widest range a CELEX lookup can need. */
const COURT_EPOCH = `${COURT_EPOCH_YEAR}-01-01`;

/**
 * The bindings of each (CELEX, language) variant, in the order they are tried:
 * preferred manifestation type first, then the listing's own order. A variant
 * whose XHTML is not served still falls back to its HTML.
 */
const groupEcjVariants = (
  bindings: readonly SparqlResult[],
): SparqlResult[][] =>
  Array.from(
    Map.groupBy(
      bindings,
      ({ celex, language }) => `${celex.value}:${language.value}`,
    ).values(),
    (variant) =>
      variant.toSorted(
        (left, right) =>
          manifestationPreference(left) - manifestationPreference(right),
      ),
  );

type EcjPartRead = {
  pending?: PendingReconciliationPart;
  resolvedNotice?: boolean;
  resolvedFormex?: boolean;
};

type BuildPendingVariantOptions = {
  bindings: readonly SparqlResult[];
  signal: AbortSignal;
  partRead: EcjPartRead;
};

// A variant yields its accepted manifestation, or its last rejected raw.
const buildPendingVariant = async ({
  bindings,
  signal,
  partRead,
}: BuildPendingVariantOptions): Promise<IngestionResult | undefined> => {
  let lastFailure: IngestionResult | undefined;
  for (const binding of bindings) {
    if (signal.aborted) {
      break;
    }
    const decision = await buildLiveDecision({
      binding,
      signal,
      partRead,
      variants: bindings,
    });
    // Not counted here: a caller can still discard it, as the crawl and a
    // named read do with a held part's deferral. Each counts what it keeps.
    if (partRead.pending !== undefined) {
      return decision;
    }
    if (decision === undefined) {
      continue;
    }
    if (decision.plainTextOutcome.type === "accepted") {
      return decision;
    }
    lastFailure = decision;
  }
  return lastFailure;
};

type FetchDecisionsByCelexOptions = {
  celexNumbers: readonly string[];
  /** Restrict to these languages; all published languages when omitted. */
  languages?: readonly EcjLanguage[];
  signal: AbortSignal;
  partRead?: EcjPartRead;
};

/**
 * Ingest named decisions by CELEX number, through the adapter's own
 * query and build path.
 *
 * The crawl reaches a decision by walking to its publication date,
 * which is the wrong shape for recording fixtures or backfilling a
 * specific case. This takes the same bindings the crawl would have
 * seen and runs them through the same `buildDecision`.
 */
const fetchDecisionsByCelex = async ({
  celexNumbers,
  languages,
  signal,
  partRead = {},
}: FetchDecisionsByCelexOptions): Promise<IngestionResult[]> => {
  // An empty filter emits no FILTER clause, which would turn a lookup
  // for named decisions into an unbounded sweep of the whole corpus.
  if (celexNumbers.length === 0) {
    return [];
  }

  const bindings = await queryDecisions({
    dateFrom: COURT_EPOCH,
    dateTo: toIsoDate(new Date()),
    celexFilter: celexNumbers,
    timeoutMs: ECJ_LISTING_TIMEOUT_MS,
    truncation: SPARQL_TRUNCATION.REFUSE,
    signal,
  });

  const decisions: IngestionResult[] = [];
  const selectedBindings = bindings.filter(({ language }) => {
    const lang = toEcjLanguage(language.value);
    return lang !== undefined && (!languages || languages.includes(lang));
  });
  for (const variantBindings of groupEcjVariants(selectedBindings)) {
    const decision = await buildPendingVariant({
      bindings: variantBindings,
      signal,
      partRead,
    });
    if (decision !== undefined) {
      decisions.push(decision);
    }
    if (partRead.pending !== undefined) {
      break;
    }
  }
  return decisions;
};

type GatedRead = {
  /** The gate this process registered; its publisher requests wait on it. */
  publisherGate: RegisteredPublisherGate;
};

/** Named reads use the same mandatory part sender as the publication walk. */
export const readDecisionsByCelex = async ({
  publisherGate,
  ...options
}: FetchDecisionsByCelexOptions & GatedRead): Promise<IngestionResult[]> => {
  assertRegisteredPublisherGate(publisherGate);
  const partRead = options.partRead ?? {};
  const decisions = await fetchDecisionsByCelex({ ...options, partRead });
  const failure = partRead.pending?.failure;
  if (isHeldPublisherPartDeferral(failure)) {
    // Rejected here, or discarded by the caller that reads its own part
    // state: either way nothing of this read is kept, so nothing is counted.
    if (options.partRead === undefined) {
      await Promise.reject(failure);
    }
    return decisions;
  }
  return decisions.map((decision) => countKeywordChain(decision));
};

type ListCelexVariantsOptions = GatedRead & {
  celexNumbers: readonly string[];
  signal: AbortSignal;
};

/**
 * List which language variants Cellar holds as XHTML for the given CELEX
 * numbers, without fetching any manifestation body.
 *
 * A stored variant absent from this listing was never published as XHTML:
 * the census separating re-fetchable rows from phantom ones keys on exactly
 * that. Same query, filters and language mapping as the crawl, so the
 * listing cannot disagree with what a re-fetch would visit.
 */
export const listCelexVariants = async ({
  celexNumbers,
  publisherGate,
  signal,
}: ListCelexVariantsOptions): Promise<EcjCelexVariant[]> => {
  assertRegisteredPublisherGate(publisherGate);
  if (celexNumbers.length === 0) {
    return [];
  }
  return distinctVariants(
    await queryDecisions({
      dateFrom: COURT_EPOCH,
      dateTo: toIsoDate(new Date()),
      celexFilter: celexNumbers,
      timeoutMs: ECJ_LISTING_TIMEOUT_MS,
      truncation: SPARQL_TRUNCATION.REFUSE,
      signal,
    }),
  );
};

/** Historical media type whose string payload passed through normalization. */
const ECJ_RAW_CONTENT_TYPE = "application/xhtml+xml";

/** Media type marking raw bytes that bypassed string normalization. */
const ECJ_VERBATIM_RAW_CONTENT_TYPE =
  "application/xhtml+xml; stella-storage=verbatim";

/** Decision type recorded when the CDM class maps to none of the known ones. */
const UNKNOWN_DECISION_TYPE = "unknown";

/**
 * The decision type a listing binding's class names. One reader for every
 * binding, so the crawl's built rows and its listing-only rows cannot type the
 * same variant differently.
 */
const ecjDecisionType = (binding: SparqlResult): string => {
  const type = binding.type.value;
  return CDM_TYPE_MAP.get(type) ?? UNKNOWN_DECISION_TYPE;
};

/**
 * The envelope part each response the Office serves for one language variant
 * is kept as.
 *
 * A row is one expression, so every part is that expression's: the notice is
 * fetched in the row's own language rather than once per work. The
 * alternative saves 23 requests per decision and stores, in 23 of the 24
 * rows, a title and a docket wording belonging to another one.
 */
const RAW_PART = {
  LISTING: "listing",
  NOTICE: "notice",
  NOTICE_STATE: "notice-state",
  NOTICE_PENDING_CAUSE: "notice-pending-cause",
  DOCUMENT: "document",
  ALTERNATE_LISTING: "alternate-listing",
  ALTERNATE_DOCUMENT: "alternate-document",
  FORMEX: "formex",
  FORMEX_ORIGINAL_ZIP: "formex-original-zip",
  FORMEX_STATE: "formex-state",
  FORMEX_PENDING_CAUSE: "formex-pending-cause",
} as const;

/** Cellar's addressing for a work's notice, negotiated per language. */
const CELLAR_CELEX_PREFIX = "https://publications.europa.eu/resource/celex/";

const BRANCH_NOTICE_MEDIA_TYPE = "application/xml; notice=branch";

/** The manifestation type Formex is published under. */
const FORMEX_MANIFESTATION_TYPE = "fmx4";

const FORMEX_MEDIA_TYPE = "application/xml;type=fmx4";

const ZIP_MEDIA_TYPE = "application/zip";
const FORMEX_ARCHIVE_MAX_ENTRIES = 4096;

/**
 * The courts this source publishes for, by the corporate-body code the notice
 * states, and the name a row is filed under.
 *
 * Read from the code rather than from the notice's own label: the same work
 * answers 24 notices and each renders the label in its negotiated language,
 * so a row built from the label would file one judgment under 24 courts.
 */
const COURT_BY_CORPORATE_BODY = new Map<string, string>(
  Object.entries({
    CJ: "Court of Justice",
    GCEU: "General Court",
    CST: "Civil Service Tribunal",
  }),
);

/**
 * The same courts by the court code of their ECLI (`ECLI:EU:F:2006:112`),
 * which every row carries and which is the record's own statement of the
 * deciding court. The Civil Service Tribunal (2005–2016) is `F`.
 */
const COURT_BY_ECLI_CODE = new Map<string, string>(
  Object.entries({
    C: "Court of Justice",
    T: "General Court",
    F: "Civil Service Tribunal",
  }),
);

/**
 * Not anchored: whether the value is a well-formed ECLI is the item
 * validator's call, which reports a malformed one as a typed failure, and
 * the court it names is read either way.
 */
const ECLI_COURT_CODE = /\bECLI:EU:(?<code>[A-Z]+):/u;

const courtFromEcli = (ecli: string): string | undefined => {
  const code = ECLI_COURT_CODE.exec(ecli)?.groups?.["code"];
  if (code === undefined) {
    return undefined;
  }
  const court = COURT_BY_ECLI_CODE.get(code);
  if (court === undefined) {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.unmapped_cjeu_ecli_court",
      {
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        ecliCourtCode: code,
      },
    );
  }
  return court;
};

/**
 * Fields identifying one language variant of one decision, as either the
 * SPARQL binding or the stored row supplies them.
 */
type EcjDecisionIdentity = {
  celex: string;
  ecli: string;
  /**
   * The court a stored row was filed under, read only when neither its ECLI
   * nor its publisher parts name one. A crawl has no such row.
   */
  court: string | undefined;
  decisionDate: string;
  decisionType: string;
  /** Lower-case language tag, as stored on the row. */
  language: string;
  sourceUrl: string | undefined;
  documentUrl: string | undefined;
};

type EcjDecisionFromPartsOptions = EcjDecisionIdentity & {
  /** Every response fetched for this variant, under its envelope part name. */
  parts: SourceRawParts;
  /**
   * Metadata this result carries besides what the parts state. The crawl
   * passes what the SPARQL binding resolved; a re-parse passes the row's
   * stored metadata, so fields the query once recorded survive.
   */
  metadata: Record<string, unknown>;
  textFields: DecisionTextFields;
  /** The manifestation as a check before this build loaded it, parsed without a second load. */
  loaded?: EcjLoadedDocument | undefined;
};

type ArchivedAlternateRendition = {
  binding: SparqlResult;
  html: string;
};

type EcjRawPartsOptions = {
  binding: SparqlResult;
  html: string;
  alternate?: ArchivedAlternateRendition | undefined;
  notice: string | undefined;
  formex: string | undefined;
  formexOriginalZip?: string | undefined;
};

/**
 * The responses fetched for one variant, under the names the envelope gives
 * them.
 *
 * The listing part is the binding itself rather than the whole SPARQL
 * response: a page answers for every variant of the day, and only this one's
 * row belongs in this row's envelope. A part the Office did not serve is left
 * out rather than stored empty, so a reader can tell a response that was
 * fetched and was blank from one that was never fetched.
 */
export const ecjRawParts = ({
  binding,
  html,
  alternate,
  notice,
  formex,
  formexOriginalZip,
}: EcjRawPartsOptions): SourceRawParts => ({
  [RAW_PART.LISTING]: JSON.stringify(binding),
  [RAW_PART.DOCUMENT]: html,
  ...(alternate === undefined
    ? {}
    : {
        [RAW_PART.ALTERNATE_LISTING]: JSON.stringify(alternate.binding),
        [RAW_PART.ALTERNATE_DOCUMENT]: alternate.html,
      }),
  ...(notice === undefined ? {} : { [RAW_PART.NOTICE]: notice }),
  ...(formex === undefined ? {} : { [RAW_PART.FORMEX]: formex }),
  ...(formexOriginalZip === undefined
    ? {}
    : { [RAW_PART.FORMEX_ORIGINAL_ZIP]: formexOriginalZip }),
});

/**
 * The court, from the corporate body the notice names.
 *
 * Replaces reading the court off a substring of the ECLI, which files every
 * non-`:T:` document under the Court of Justice and so mis-files the Civil
 * Service Tribunal's. A code nothing maps is reported rather than defaulted:
 * the Office adding a body is exactly the case where a silent default would
 * file its decisions under the wrong court.
 */
const courtFromNotice = (code: string | undefined): string | undefined => {
  if (code === undefined) {
    return undefined;
  }
  const court = COURT_BY_CORPORATE_BODY.get(code);
  if (court === undefined) {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.unmapped_cjeu_corporate_body",
      {
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        corporateCode: code,
      },
    );
  }
  return court;
};

/** The bench as the notice names it, rapporteur before Advocate General. */
const noticeJudges = (facts: EcjNoticeFacts): DecisionJudgeInput[] => {
  const judges: DecisionJudgeInput[] = [];
  for (const nameAsPrinted of facts.rapporteur) {
    judges.push({ role: DECISION_JUDGE_ROLE.RAPPORTEUR, nameAsPrinted });
  }
  for (const nameAsPrinted of facts.advocateGeneral) {
    judges.push({ role: DECISION_JUDGE_ROLE.ADVOCATE_GENERAL, nameAsPrinted });
  }
  return judges;
};

/** Keys whose value is absent are left off rather than stored as `undefined`. */
const presentEntries = (
  entries: Readonly<Record<string, unknown>>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(entries).filter(
      ([, value]) =>
        value !== undefined &&
        !(Array.isArray(value) && value.length === 0) &&
        !(
          typeof value === "object" &&
          value !== null &&
          !Array.isArray(value) &&
          Object.keys(value).length === 0
        ),
    ),
  );

/** What the notice states about this variant, as the row keeps it. */
const noticeMetadata = (facts: EcjNoticeFacts) => ({
  noticeCelex: facts.celex,
  noticeEcli: facts.ecli,
  noticeDecisionDates: facts.decisionDate,
  noticeCourtCodes: facts.courtCode,
  lodgedOn: facts.lodgedOn,
  form: facts.form,
  celexType: facts.celexType,
  recordVersion: facts.recordVersion,
  referringCountry: facts.referringCountry,
  // The language of the case, which an exact lookup answers in by default.
  [DECISION_AUTHENTIC_LANGUAGE_METADATA_KEY]: facts.procedureLanguage,
  procedureType: facts.procedureType,
  observations: facts.observations,
  nationalJudgment: facts.nationalJudgment,
  interprets: facts.interprets,
  doctrine: facts.doctrine,
  subjectMatter: facts.subjectMatter,
  caseLawSubjectMatter: facts.caseLawSubjectMatter,
  caseLawDirectory: facts.caseLawDirectory,
  caseLawDirectoryNew: facts.caseLawDirectoryNew,
  publishedInReports: facts.publishedInReports,
  reportsReference: facts.reportsReference,
  ojNotice: facts.ojNotice,
  dossier: facts.dossier,
  caseEventWorks: facts.caseEventWorks,
  abstractCelex: facts.abstractCelex,
  title: facts.title,
  noticeTitle: facts.noticeTitle,
  parties: facts.parties,
  caseIdentifier: facts.caseIdentifier,
  manifestations: facts.manifestations.map((manifestation) => ({
    ...manifestation,
    uri: toMetadataUrl(manifestation.uri, "decoded"),
  })),
  [CASE_LAW_WORK_EXPRESSIONS_METADATA_KEY]: facts.workExpressions.map(
    ({ language, formats }): CaseLawWorkExpression => {
      const rowLanguage = toEcjLanguage(`${CELLAR_LANGUAGE_PREFIX}${language}`);
      return {
        authorityCode: language,
        language:
          rowLanguage === undefined ? null : ecjRowLanguage(rowLanguage),
        formats: [...formats],
      };
    },
  ),
});

/** Rebuild URL diagnostics from this envelope, without carrying a saved sidecar. */
const ecjPublisherMetadata = (
  parts: SourceRawParts,
  facts: EcjNoticeFacts | undefined,
) => {
  const rawBinding = parts[RAW_PART.LISTING];
  const parsedBinding =
    rawBinding === undefined
      ? undefined
      : Result.try({
          try: (): unknown => JSON.parse(rawBinding),
          catch: () => undefined,
        }).unwrapOr(undefined);
  // Historical listings selected four variables; each stated URL owns its
  // replay address even when another current listing variable was not stored.
  const manifestation =
    isRecord(parsedBinding) && isSparqlBinding(parsedBinding["manifestation"])
      ? parsedBinding["manifestation"]
      : undefined;
  const language =
    isRecord(parsedBinding) && isSparqlBinding(parsedBinding["language"])
      ? parsedBinding["language"]
      : undefined;
  const cdmType =
    isRecord(parsedBinding) && isSparqlBinding(parsedBinding["type"])
      ? parsedBinding["type"]
      : undefined;
  const manifestationType =
    isRecord(parsedBinding) &&
    isSparqlBinding(parsedBinding["manifestationType"])
      ? parsedBinding["manifestationType"].value
      : undefined;
  const binding = {
    ...(manifestationType === undefined ? {} : { manifestationType }),
    ...(manifestation === undefined
      ? {}
      : {
          manifestationUri: toMetadataUrl(
            manifestation.value,
            "transport-json",
          ),
        }),
    ...(language === undefined
      ? {}
      : { languageUri: toMetadataUrl(language.value, "transport-json") }),
    ...(cdmType === undefined
      ? {}
      : { cdmType: toMetadataUrl(cdmType.value, "transport-json") }),
  };
  const source = checkedDecisionMetadata({
    ...binding,
    ...(facts === undefined ? {} : noticeMetadata(facts)),
  });
  return {
    metadata: presentEntries(
      checkedDecisionMetadata(source, EU_ECJ_METADATA_URL_SCHEMA),
    ),
    ownedUrlKeys: new Set(
      Object.keys(source).filter((key) =>
        Object.hasOwn(EU_ECJ_METADATA_URL_SCHEMA, key),
      ),
    ),
  };
};

type EcjStatedCourtOptions = {
  ecli: string;
  facts: EcjNoticeFacts | undefined;
  bibliography: EcjFormexBibliography | undefined;
  court: string | undefined;
};

/**
 * The deciding court: the record's own ECLI first, then the publisher's
 * corporate-body codes, then what a stored row was filed under.
 */
const ecjStatedCourt = ({
  ecli,
  facts,
  bibliography,
  court,
}: EcjStatedCourtOptions): string | undefined =>
  courtFromEcli(ecli) ??
  courtFromNotice(facts?.courtCode.at(0)) ??
  bibliography?.author
    .map(courtFromNotice)
    .find((name) => name !== undefined) ??
  court;

const formexObservationDetail = (parts: SourceRawParts) => {
  const state = parts[RAW_PART.FORMEX_STATE];
  if (
    (parts[RAW_PART.NOTICE] === undefined &&
      parts[RAW_PART.NOTICE_STATE] === "notice:pending") ||
    (parts[RAW_PART.FORMEX] === undefined && state === "formex:pending")
  ) {
    return OBSERVATION_DETAIL.SECONDARY_PENDING;
  }
  if (
    (parts[RAW_PART.NOTICE] === undefined &&
      parts[RAW_PART.NOTICE_STATE]?.startsWith("notice:refused:") === true) ||
    (parts[RAW_PART.FORMEX] === undefined &&
      (state?.startsWith("formex:refused:") === true ||
        state === "formex:unreadable"))
  ) {
    return OBSERVATION_DETAIL.SECONDARY_REFUSED;
  }
  return OBSERVATION_DETAIL.COMPLETE;
};

type DecidedKeywordChain = {
  celex: string;
  language: string;
  /** Kept whole at a spaced hyphen-like character. */
  keptWhole: boolean;
  /** What the suspended-compound rule decided, where it had to. */
  joining: KeywordJoiningDecision | null;
};

/**
 * Built decisions whose keyword chain was read on a judgement call: kept
 * whole at a spaced hyphen-like character that may be a separator or part of
 * a keyword, or decided by the suspended-compound rule at a joining word. A
 * build is not yet a kept document: a manifestation can be passed over for
 * the next one, and a refresh can be refused on identity. The count is taken
 * where a decision leaves this adapter accepted.
 */
const decidedKeywordChains = new WeakMap<
  IngestionResult,
  DecidedKeywordChain
>();

/** Count a decided keyword chain once, for an accepted decision. */
const countKeywordChain = <T extends IngestionResult | undefined>(
  decision: T,
): T => {
  const chain =
    decision === undefined ? undefined : decidedKeywordChains.get(decision);
  if (
    decision === undefined ||
    chain === undefined ||
    decision.plainTextOutcome.type !== "accepted"
  ) {
    return decision;
  }
  decidedKeywordChains.delete(decision);
  const { celex, language, keptWhole, joining } = chain;
  const fields = { adapterKey: ADAPTER_KEYS.EU_ECJ, celex, language };
  if (keptWhole) {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.keyword_chain_kept_whole",
      fields,
    );
  }
  if (joining !== null) {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.keyword_chain_joining_word",
      { ...fields, decided: joining },
    );
  }
  return decision;
};

const countKeywordChainReparse = <T extends StoredRawReparseOutcome>(
  outcome: T,
): T => {
  if (outcome.type === "parsed") {
    countKeywordChain(outcome.result);
  }
  return outcome;
};

const attachPendingEcjPartOutcome = (
  decision: IngestionResult,
  parts: SourceRawParts,
) => {
  if (decision.observationDetail !== OBSERVATION_DETAIL.SECONDARY_PENDING) {
    return decision;
  }
  const cause = Result.try((): unknown =>
    JSON.parse(
      parts[RAW_PART.NOTICE_PENDING_CAUSE] ??
        parts[RAW_PART.FORMEX_PENDING_CAUSE] ??
        "null",
    ),
  ).unwrapOr(null);
  if (!isStoredReadUnavailable(cause) || cause.scope !== "part") {
    return decision;
  }
  const metadata = toPlainTextMetadataObject({
    [READ_OUTCOME_METADATA_KEY]: cause,
  });
  return metadata.status === "ok"
    ? { ...decision, metadata: { ...decision.metadata, ...metadata.value } }
    : decision;
};

const ecjReplayMetadata = (
  metadata: Record<string, unknown>,
  parts: SourceRawParts,
): Record<string, unknown> => {
  const outcome = metadata[READ_OUTCOME_METADATA_KEY];
  if (
    parts[RAW_PART.FORMEX_STATE] !== "formex:completed" ||
    parts[RAW_PART.FORMEX] === undefined ||
    !isStoredReadUnavailable(outcome) ||
    outcome.scope !== "part"
  ) {
    return metadata;
  }
  return Object.fromEntries(
    Object.entries(metadata).filter(
      ([key]) => key !== READ_OUTCOME_METADATA_KEY,
    ),
  );
};

/**
 * Build the ingestion result for one stored envelope.
 *
 * The crawl and the stored-payload re-parse both go through here, so the
 * two cannot produce different results for the same bytes: replaying a
 * stored payload writes exactly what a fresh crawl of it would write.
 */
const ecjDecisionFromParts = ({
  celex,
  ecli,
  court,
  decisionDate,
  decisionType,
  language,
  sourceUrl,
  documentUrl,
  parts,
  metadata,
  textFields,
  loaded,
}: EcjDecisionFromPartsOptions): IngestionResult | undefined => {
  const html = parts[RAW_PART.DOCUMENT];
  if (html === undefined) {
    return undefined;
  }
  const noticeXml = parts[RAW_PART.NOTICE];
  const formexXml = parts[RAW_PART.FORMEX];
  const formexOriginalZip = parts[RAW_PART.FORMEX_ORIGINAL_ZIP];
  const facts = noticeXml === undefined ? undefined : parseEcjNotice(noticeXml);
  const bibliography =
    formexXml === undefined
      ? undefined
      : parseFormexBibliography(ecjFormexDocuments(formexXml));
  const statedCourt = ecjStatedCourt({ ecli, facts, bibliography, court });
  if (statedCourt === undefined) {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.cjeu_court_unstated",
      {
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        celex,
        ecli,
      },
    );
    return undefined;
  }

  const celexCaseNumber = celexToCaseNumber(celex);
  // A manifestation read without its Formex or its notice states nothing
  // through the part it lacks.
  const caseIdentifier = facts === undefined ? [] : facts.caseIdentifier;
  const formexDockets =
    bibliography === undefined ? [] : bibliography.caseNumber;
  const caseNumber = ecjCaseNumber(celex, [
    ...formexDockets,
    ...caseIdentifier,
  ]);
  // Formex states each docket of the document in an element of its own.
  const [firstJoined, ...otherJoined] = ecjJoinedCaseNumbers(caseNumber, [
    formexDockets.join(", "),
    ...caseIdentifier,
  ]).map((value) => ({ type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value }));
  const {
    documentAst,
    sections,
    fulltext,
    keywords,
    keywordChainKeptWhole,
    keywordJoiningDecision,
  } = parseManifestation({
    caseNumber,
    ecli,
    court: statedCourt,
    decisionDate,
    decisionType,
    sourceUrl,
    language,
    celex,
    html,
    loaded,
  });

  if (!fulltext) {
    return undefined;
  }

  const judges = facts === undefined ? [] : noticeJudges(facts);
  const converterVersion = ecjConverterVersion(html);

  const publisherMetadata = ecjPublisherMetadata(parts, facts);
  // HTML-only legacy payloads have no publisher URL source to rebuild; their
  // bounded stored projection keeps omitted-address diagnostics across replay.
  const retainedMetadata = ecjReplayMetadata(metadata, parts);
  const replayMetadata =
    publisherMetadata.ownedUrlKeys.size === 0
      ? rehydrateMetadataUrls(retainedMetadata, EU_ECJ_METADATA_URL_SCHEMA)
      : checkedDecisionMetadata(
          Object.fromEntries(
            Object.entries(retainedMetadata).filter(
              ([key]) =>
                key !== META_URL_DIAGNOSTICS &&
                !publisherMetadata.ownedUrlKeys.has(key),
            ),
          ),
        );
  const decision = plainTextIngestionResult(
    {
      caseNumber,
      sourceDocumentId: ecjSourceDocumentId(celex, language),
      // What every row this adapter wrote before it stated an id was stored
      // under: one row per docket and language, carrying the EUR-Lex URL of
      // whichever of the docket's documents was written last. That URL names one
      // CELEX in one language exactly, so it re-keys that row to the document it
      // was built from rather than inserting a second one beside it; the
      // docket's other documents find no null-id row and are inserted, which is
      // the collapse being undone.
      ...(sourceUrl === undefined ? {} : { legacySourceUrls: [sourceUrl] }),
      // Those rows were stored under the CELEX reading of the docket, which
      // gives a case numbered before 1989 a letter it never had (`C-120/78`).
      ...(caseNumber === celexCaseNumber
        ? {}
        : { legacyCaseNumber: celexCaseNumber }),
      ...(firstJoined === undefined
        ? {}
        : { identifiers: [firstJoined, ...otherJoined] }),
      ecli,
      court: statedCourt,
      country: ADAPTER_MANIFESTS[ADAPTER_KEYS.EU_ECJ].country,
      language,
      decisionDate,
      decisionType,
      fulltext,
      // Refused secondary reads carry less detail than a complete observation.
      // Derive quality from the envelope so stored replay preserves the same
      // pipeline protection; authoritative absence remains a full observation.
      observationDetail: formexObservationDetail(parts),
      sourceUrl,
      documentUrl,
      // Absent, not empty, where no notice was read: an empty list is a
      // publisher saying the decision names nobody, and a row stored before the
      // notice was fetched would have its bench replaced by that statement.
      ...(judges.length === 0 ? {} : { judges }),
      ...(facts === undefined || facts.citedWorks.length === 0
        ? {}
        : { publisherCitedCases: facts.citedWorks }),
      metadata: checkedDecisionMetadata(
        {
          ...replayMetadata,
          ...publisherMetadata.metadata,
          ...presentEntries({ publisherCaseNumber: bibliography?.caseNumber }),
          ...(bibliography === undefined
            ? {}
            : presentEntries({
                formexCelex: bibliography.celex,
                formexEcli: bibliography.ecli,
                formexAuthors: bibliography.author,
                reportsSequence: bibliography.sequence,
                reportsPages: bibliography.pages,
              })),
          celex,
          ecli,
          decisionDate,
          decisionType,
          keywords,
          ...presentEntries({ converterVersion }),
        },
        { type: "stored", schema: EU_ECJ_METADATA_URL_SCHEMA },
      ),
      textFields,
      rawHash: hashContent(
        `${celex}|${ecli}|${decisionDate}|${language}|${fulltext}|${
          noticeXml === undefined
            ? (parts[RAW_PART.NOTICE_STATE] ?? "notice:not-published")
            : hashContent(noticeXml)
        }|${
          formexXml === undefined
            ? (parts[RAW_PART.FORMEX_STATE] ?? "formex:not-located")
            : hashContent(formexXml)
        }${
          formexOriginalZip === undefined
            ? ""
            : `|formex-original-zip:${hashContent(Buffer.from(formexOriginalZip, "base64"))}`
        }`,
      ),
      parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ],
      documentAst,
      sections,
      // The envelope, not the manifestation alone: the query binding that named
      // the row and the notice that states its bench are responses no address
      // in the row would lead a replay back to.
      sourceRaw: encodeSourceRawEnvelope(parts),
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    },
    EU_ECJ_METADATA_URL_SCHEMA,
  );
  const built = attachPendingEcjPartOutcome(decision, parts);
  if (keywordChainKeptWhole || keywordJoiningDecision !== null) {
    decidedKeywordChains.set(built, {
      celex,
      language,
      keptWhole: keywordChainKeptWhole,
      joining: keywordJoiningDecision,
    });
  }
  return built;
};

/**
 * Media types a stored payload may carry for this adapter.
 *
 * The envelope is what this adapter writes now; the three below are what it
 * wrote before, and every row from then holds the XHTML manifestation alone
 * with no name on it. `null` is accepted for the same reason: an early row
 * was written without a content type at all.
 */
const ECJ_REPARSABLE_CONTENT_TYPES = new Set([
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  ECJ_RAW_CONTENT_TYPE,
  ECJ_VERBATIM_RAW_CONTENT_TYPE,
  "text/html",
]);

/**
 * The parts a stored payload holds, whether or not it is an envelope.
 *
 * A row written before this adapter had one carries the manifestation as a
 * bare payload, which is a `document` part and nothing else: the query
 * binding that named it and the notice that states its bench were never
 * kept, so a replay of such a row rebuilds the decision the crawl then wrote
 * rather than the one it would write today.
 */
const ecjStoredRawParts = (
  bytes: Uint8Array,
  contentType: string | null,
): SourceRawParts | null => {
  const raw = new TextDecoder().decode(bytes);
  const envelope = decodeSourceRawEnvelope(raw);
  if (envelope !== null) {
    return envelope;
  }
  return contentType === SOURCE_RAW_ENVELOPE_CONTENT_TYPE
    ? null
    : { [RAW_PART.DOCUMENT]: raw };
};

/**
 * The manifestation an ingestion result's envelope carries, for callers that
 * record it on its own: the parser fixtures are the XHTML, not the envelope.
 */
export const ecjEnvelopeDocument = (sourceRaw: string): string | undefined =>
  decodeSourceRawEnvelope(sourceRaw)?.[RAW_PART.DOCUMENT];

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * Rebuild the ingestion result for a stored manifestation.
 *
 * The row carries everything the SPARQL query once resolved: CELEX, ECLI,
 * date and type on the row or in its metadata. What the parser derives from
 * the payload (AST, sections, fulltext, keywords) is recomputed; what the
 * query resolved is carried over, so a re-parse cannot invent metadata the
 * publisher never sent.
 */
const reparseStoredRaw = (
  stored: AdapterStoredRawInput,
  decodedParts?: SourceRawParts,
): Exclude<StoredRawReparseOutcome, { type: "supplement" }> => {
  if (
    stored.contentType !== null &&
    !ECJ_REPARSABLE_CONTENT_TYPES.has(stored.contentType)
  ) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT,
      detail: `stored content type ${stored.contentType}`,
    };
  }

  // CELEX, ECLI and the decision date are the result's identity and feed its
  // hash; a row missing any of them cannot be replayed into the same result
  // the crawl produced, so it is reported instead of guessed at.
  const celex = nonEmptyString(stored.metadata["celex"]);
  const ecli = stored.ecli ?? nonEmptyString(stored.metadata["ecli"]);
  const decisionDate =
    stored.decisionDate ?? nonEmptyString(stored.metadata["decisionDate"]);
  const missing = [
    celex === undefined ? "celex" : undefined,
    ecli === undefined ? "ecli" : undefined,
    decisionDate === undefined ? "decisionDate" : undefined,
  ].filter((field) => field !== undefined);
  if (celex === undefined || ecli === undefined || decisionDate === undefined) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      detail: `missing ${missing.join(", ")}`,
    };
  }

  const language = stored.language.toLowerCase();
  const publishedLanguage = ECJ_LANGUAGES.find(
    (supported) => supported === language.toUpperCase(),
  );
  const parts =
    decodedParts ?? ecjStoredRawParts(stored.raw, stored.contentType);
  const html = parts?.[RAW_PART.DOCUMENT];
  if (parts === null || html === undefined) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      detail: `no manifestation in the stored payload for ${celex}`,
    };
  }
  // Any bare payload but the verbatim one can have lost it, the untyped early
  // rows included. An envelope carries the manifestation as a JSON string,
  // which preserves the non-breaking spaces that separate one keyword from the
  // next, and the verbatim type says the bytes never passed through a string.
  // Decided before anything is built, so such a row is refused as it is and
  // never parsed; the one load serves the parse of a row that passes.
  const loaded =
    stored.contentType !== SOURCE_RAW_ENVELOPE_CONTENT_TYPE &&
    stored.contentType !== ECJ_VERBATIM_RAW_CONTENT_TYPE
      ? loadEcjDocument(html)
      : undefined;
  if (loaded !== undefined && ecjKeywordSpacingNeedsVerbatim(loaded)) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST,
      detail:
        "historical source normalization made ECJ keyword spacing ambiguous",
    };
  }
  const { textFields, urlDiagnostics } = stored.storedText;
  const result = ecjDecisionFromParts({
    celex,
    ecli,
    court: nonEmptyString(stored.court),
    decisionDate,
    decisionType:
      stored.decisionType ??
      nonEmptyString(stored.metadata["decisionType"]) ??
      UNKNOWN_DECISION_TYPE,
    language,
    sourceUrl:
      stored.sourceUrl ??
      (publishedLanguage && eurLexSourceUrl(publishedLanguage, celex)),
    documentUrl: stored.documentUrl ?? undefined,
    parts,
    metadata: checkedDecisionMetadata(stored.metadata, {
      type: "stored",
      schema: EU_ECJ_METADATA_URL_SCHEMA,
      urlDiagnostics,
    }),
    textFields,
    loaded,
  });

  return result === undefined
    ? {
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
        detail: `no fulltext parsed from the stored payload for ${celex}`,
      }
    : { type: "parsed", result };
};

/** Rebuild a quarantined variant from the binding retained with its document. */
export const reparseEcjQuarantine = (
  stored: StoredRawReparseInput,
): Exclude<StoredRawReparseOutcome, { type: "supplement" }> => {
  const parts = ecjStoredRawParts(stored.raw, stored.contentType);
  const listing = parts?.[RAW_PART.LISTING];
  const binding =
    listing === undefined
      ? undefined
      : Result.try({
          try: (): unknown => JSON.parse(listing),
          catch: () => undefined,
        }).unwrapOr(undefined);
  if (parts === null || !isSparqlResult(binding)) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      detail: "No validated publisher listing binding in the stored envelope",
    };
  }
  const celex = binding.celex.value;
  const ecli = binding.ecli.value;
  const decisionDate = binding.date.value;
  const language = toEcjLanguage(binding.language.value);
  const identity =
    language === undefined
      ? undefined
      : ecjSourceDocumentId(celex, ecjRowLanguage(language));
  if (
    identity === undefined ||
    identity !== stored.sourceDocumentId ||
    language !== stored.language.toUpperCase() ||
    courtFromEcli(ecli) === undefined ||
    !ISO_DATE.test(decisionDate) ||
    (stored.ecli !== null && stored.ecli !== ecli) ||
    (stored.decisionDate !== null && stored.decisionDate !== decisionDate)
  ) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      detail:
        "The retained publisher binding does not match the stored variant",
    };
  }
  const decisionType = ecjDecisionType(binding);
  return countKeywordChainReparse(
    reparseStoredRaw(
      splitStoredRawInput({
        ...stored,
        ecli,
        decisionDate,
        decisionType,
        metadata: { celex, ecli, decisionDate, decisionType },
      }),
      parts,
    ),
  );
};

type EcjFormexRefreshOutcome =
  | { type: "notice-missing" }
  | { type: "formex-not-located" }
  | { type: "formex-gone" }
  | { type: "formex-unreadable" }
  | { type: "held" }
  | { type: "formex-refused"; status?: number | undefined }
  | { type: "retryable-exhausted" }
  | ({ type: "rate-limited" } & Pick<
      PublisherRateLimitRefusalError,
      "publisherKey" | "status" | "cooldownUntilEpochMs"
    >)
  | { type: "unchanged-already-current" }
  | { type: "write-rejected"; rejection: string }
  | {
      type: "refreshed";
      decision: IngestionResult;
      formexShape: "archive" | "xml";
      bytes: number;
    };

type RefreshEcjStoredFormexOptions = GatedRead & {
  stored: StoredRawReparseInput;
  signal: AbortSignal;
  fetchFormex?: EcjCustomFetch;
};

// parser-output-unchanged: refreshes stored source bytes; parsing the resulting decision is unchanged.
/** Refresh only the stored Formex part, preserving every other envelope part. */
export const refreshEcjStoredFormex = async ({
  publisherGate,
  stored,
  signal,
  fetchFormex: fetchRequest,
}: RefreshEcjStoredFormexOptions): Promise<EcjFormexRefreshOutcome> => {
  assertRegisteredPublisherGate(publisherGate);
  const parts = ecjStoredRawParts(stored.raw, stored.contentType);
  if (parts === null) {
    return { type: "write-rejected", rejection: "invalid-envelope" };
  }
  const existingFormex = parts[RAW_PART.FORMEX];
  if (
    existingFormex?.startsWith(FORMEX_ARCHIVE_PREFIX) &&
    parts[RAW_PART.FORMEX_ORIGINAL_ZIP] !== undefined
  ) {
    // Decode to ensure the marker is a valid archive before treating it as current.
    ecjFormexDocuments(existingFormex);
    return { type: "unchanged-already-current" };
  }
  const notice = parts[RAW_PART.NOTICE];
  if (notice === undefined) {
    return { type: "notice-missing" };
  }

  const fetchedResult = (
    await Result.tryPromise({
      try: async () =>
        await readFormex(parseEcjNotice(notice).manifestations, signal, {
          documentId: stored.sourceDocumentId ?? undefined,
          ...(fetchRequest === undefined ? {} : { fetch: fetchRequest }),
        }),
      catch: (error) => error,
    })
  ).andThen((result) => result);
  if (Result.isError(fetchedResult)) {
    const { error } = fetchedResult;
    if (isHeldPublisherPartDeferral(error)) {
      return { type: "held" };
    }
    if (
      error instanceof PublisherPageError &&
      error.classification === "refusal" &&
      error.cooldownUntil !== undefined &&
      error.responseStatus !== undefined
    ) {
      return {
        type: "rate-limited",
        publisherKey: "cellar-eu",
        status: error.responseStatus,
        cooldownUntilEpochMs: Temporal.Instant.from(error.cooldownUntil)
          .epochMilliseconds,
      };
    }
    if (!(error instanceof PublisherRateLimitRefusalError)) {
      if (error instanceof AdapterFetchError) {
        return { type: "retryable-exhausted" };
      }
      throw error;
    }
    return {
      type: "rate-limited",
      publisherKey: error.publisherKey,
      status: error.status,
      cooldownUntilEpochMs: error.cooldownUntilEpochMs,
    };
  }
  const fetched = fetchedResult.value;
  if (fetched.type === "not-located") {
    return { type: "formex-not-located" };
  }
  if (fetched.type === "gone") {
    return { type: "formex-gone" };
  }
  if (fetched.type === "unreadable") {
    return { type: "formex-unreadable" };
  }
  if (fetched.type === "refused") {
    return {
      type: "formex-refused",
      ...(fetched.status === undefined ? {} : { status: fetched.status }),
    };
  }

  const nextRaw = encodeSourceRawEnvelope({
    ...parts,
    ...(parts[RAW_PART.FORMEX_STATE] === "formex:pending"
      ? { [RAW_PART.FORMEX_STATE]: "formex:completed" }
      : {}),
    [RAW_PART.FORMEX]: fetched.formex,
    ...(fetched.formexOriginalZip === undefined
      ? {}
      : { [RAW_PART.FORMEX_ORIGINAL_ZIP]: fetched.formexOriginalZip }),
  });
  const reparsed = reparseStoredRaw(
    splitStoredRawInput({
      ...stored,
      raw: new TextEncoder().encode(nextRaw),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    }),
  );
  if (reparsed.type !== "parsed") {
    return { type: "write-rejected", rejection: reparsed.rejection };
  }
  if (reparsed.result.sourceDocumentId !== stored.sourceDocumentId) {
    return {
      type: "write-rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    };
  }
  return {
    type: "refreshed",
    decision: countKeywordChain(reparsed.result),
    formexShape: fetched.formex.startsWith(FORMEX_ARCHIVE_PREFIX)
      ? "archive"
      : "xml",
    bytes: Buffer.byteLength(fetched.formex),
  };
};

type EcjNoticeRead =
  | { type: "present"; xml: string }
  | { type: "not-published"; status: 404 | 410 }
  | { type: "refused"; status: number };

type FetchNoticeOptions = {
  celex: string;
  languageUri: string;
  signal: AbortSignal;
  fetch?: EcjCustomFetch;
  singleRequest?: true;
};

/**
 * The branch notice for one work, negotiated into one expression's language.
 *
 * Per expression and not per work: the notice renders every concept label,
 * the title and the docket wording in the language asked for, so a row
 * holding another expression's notice states another row's facts. The
 * request is addressed by CELEX rather than by the work's cellar UUID, which
 * the listing binding does not carry.
 *
 * A notice the Office does not serve is not a failure: the row keeps the
 * parts it has, and the decision is stored without the fields only the
 * notice states.
 */
const isBranchNotice = (value: unknown): boolean => {
  if (typeof value !== "string") {
    return false;
  }
  const $ = load(value, { xml: true });
  return (
    $("NOTICE > WORK > URI > IDENTIFIER").length === 1 &&
    $("NOTICE > EXPRESSION > URI > IDENTIFIER").length === 1
  );
};

const ecjNotServedPartError = (
  outcome: UnreadPublisherOutcome,
  url: string,
  message: string,
): AdapterFetchError => {
  const context = { adapterKey: ADAPTER_KEYS.EU_ECJ, cursor: null, message };
  if (outcome.type !== "unavailable" || outcome.cause.kind !== "no-content") {
    return unreadPublisherError({ ...context, outcome });
  }
  const cause = publisherReadStatusError(outcome.cause, url, message);
  return new AdapterFetchError({ ...context, message: cause.message, cause });
};

const cellarNoticeUrl = (celex: string) => `${CELLAR_CELEX_PREFIX}${celex}`;

const fetchNotice = async ({
  celex,
  languageUri,
  signal,
  fetch: fetchRequest,
  singleRequest,
}: FetchNoticeOptions): Promise<Result<EcjNoticeRead, AdapterFetchError>> => {
  const cellarLanguage = languageUri.startsWith(CELLAR_LANGUAGE_PREFIX)
    ? languageUri.slice(CELLAR_LANGUAGE_PREFIX.length).toLowerCase()
    : undefined;
  if (cellarLanguage === undefined) {
    return panic("Expected a Cellar language URI for a branch notice");
  }
  const noticeUrl = cellarNoticeUrl(celex);
  const noticeInit: PublisherReadInit = {
    fetchStage: "listing",
    adapterKey: ADAPTER_KEYS.EU_ECJ,
    ...(singleRequest ? {} : { retryPolicy: "publisher-backoff" as const }),
    signal,
    timeoutMs: ADAPTER_TIMEOUT.REQUEST,
    refusalScope: "part",
    headers: {
      Accept: BRANCH_NOTICE_MEDIA_TYPE,
      "Accept-Language": cellarLanguage,
      "User-Agent": INGESTION_USER_AGENT,
    },
  };
  const outcome =
    fetchRequest === undefined
      ? await readPublisher(noticeUrl, noticeInit)
      : await readCustomResponse(fetchRequest, noticeUrl, noticeInit);
  switch (outcome.type) {
    case "absent":
      return Result.ok({
        type: "not-published",
        status: outcome.evidence === "http-410" ? 410 : 404,
      });
    case "refused":
      return Result.err(
        await parkPublisherReadRefusal(
          "cellar-eu",
          outcome,
          { adapterKey: ADAPTER_KEYS.EU_ECJ, cursor: null },
          signal,
        ),
      );
    case "unavailable":
      if (
        outcome.cause.kind === "status" &&
        !isRetryableStatus(outcome.cause.status)
      ) {
        getIngestionDiagnosticsSink().warn(
          "case_law.ingestion.notice_unavailable",
          {
            adapterKey: ADAPTER_KEYS.EU_ECJ,
            httpStatus: outcome.cause.status,
            celex,
          },
        );
        return Result.ok({ type: "refused", status: outcome.cause.status });
      }
      return Result.err(
        outcome.cause.kind === "status"
          ? new AdapterFetchError({
              message: `Cellar notice HTTP ${outcome.cause.status} for ${celex}`,
              adapterKey: ADAPTER_KEYS.EU_ECJ,
              cursor: null,
              httpStatus: outcome.cause.status,
              cause: publisherReadStatusError(
                outcome.cause,
                noticeUrl,
                "Cellar notice unread",
              ),
            })
          : ecjNotServedPartError(
              outcome,
              noticeUrl,
              `Cellar notice unread for ${celex}`,
            ),
      );
    case "present":
      break;
    default:
      outcome satisfies never;
      return panic(`Unhandled read outcome: ${String(outcome)}`);
  }
  const body = await readPageResponseText(outcome.value, signal);
  if (body.type !== "present") {
    return Result.err(
      unreadPublisherError({
        outcome: body,
        message: `Cellar notice body unread for ${celex}`,
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        cursor: null,
      }),
    );
  }
  const context = { adapterKey: ADAPTER_KEYS.EU_ECJ, cursor: null };
  const page = await settleCheckedPublisherPage(
    validatePublisherPage({
      ...context,
      ...body.value,
      refusalScope: "part",
      expectation: {
        kind: "xml",
        xmlRootNames: new Set(["NOTICE"]),
        shape: isBranchNotice,
      },
      isEmpty: () => false,
    }),
    context,
    signal,
  );
  return page.map((): EcjNoticeRead => ({
    type: "present",
    xml: body.value.body,
  }));
};

export const readNotice = async (
  options: FetchNoticeOptions,
): ReturnType<typeof fetchNotice> => {
  const language = toEcjLanguage(options.languageUri);
  const documentId =
    language === undefined
      ? undefined
      : ecjSourceDocumentId(options.celex, ecjRowLanguage(language));
  return await sendPublisherPart(
    RAW_PART.NOTICE,
    ADAPTER_KEYS.EU_ECJ,
    documentId,
    async () => await fetchNotice(options),
  );
};

type ReadEcjNoticeCaptureOptions = GatedRead & {
  celex: string;
  cellarLanguage: string;
  signal: AbortSignal;
};

export const readEcjNoticeCapture = async ({
  celex,
  cellarLanguage,
  publisherGate,
  signal,
}: ReadEcjNoticeCaptureOptions) => {
  assertRegisteredPublisherGate(publisherGate);
  const notice = await readNotice({
    celex,
    languageUri: `${CELLAR_LANGUAGE_PREFIX}${cellarLanguage.toUpperCase()}`,
    signal,
  });
  return notice.map((read) => ({ read, sourceUrl: cellarNoticeUrl(celex) }));
};

type EcjFormexRead =
  | {
      type: "fetched";
      formex: string;
      formexOriginalZip: string | undefined;
      sourceXmlBytes?: Uint8Array;
    }
  | { type: "gone" }
  | { type: "refused"; status: number | undefined }
  | { type: "not-located" }
  | { type: "unreadable" };

// Formex 4 schema 06.02.4 declares these standalone decision elements. The
// recorded judgments, orders and Advocate General conclusions use three of them.
const FORMEX_XML_ROOTS = new Set([
  "CONCLUSION",
  "DECISION.ECR",
  "JUDGMENT",
  "OPINION",
  "ORDER",
  "RULING",
  "SUMMARY.JUDGMENT",
]);

const FORMEX_XML_EXPECTATION = {
  kind: "xml",
  contentType: "advisory",
  xmlRootNames: FORMEX_XML_ROOTS,
} as const;

const FORMEX_READ_CONTEXT = {
  adapterKey: ADAPTER_KEYS.EU_ECJ,
  cursor: null,
  refusalScope: "part",
} as const;

const hasFormexArchiveDocument = (
  payload: string,
): Result<boolean, PublisherPageError> => {
  for (const body of ecjFormexDocuments(payload)) {
    const checked = validatePublisherPage({
      ...FORMEX_READ_CONTEXT,
      body,
      isEmpty: () => false,
      expectation: FORMEX_XML_EXPECTATION,
    });
    if (checked.isOk()) {
      return Result.ok(true);
    }
    if (checked.error.reason !== "invalid-shape") {
      return checked;
    }
  }
  return Result.ok(false);
};

const formexPageFailure = async (
  error: PublisherPageError,
  signal: AbortSignal,
): Promise<Result<EcjFormexRead, AdapterFetchError>> => {
  if (error.classification === "refusal") {
    return Result.err(
      await parkPublisherReadRefusal(
        "cellar-eu",
        error,
        FORMEX_READ_CONTEXT,
        signal,
      ),
    );
  }
  return error.reason === "invalid-shape"
    ? Result.ok({ type: "unreadable" })
    : Result.err(error);
};

const formexReadError = (message: string, cause: unknown): AdapterFetchError =>
  new AdapterFetchError({ ...FORMEX_READ_CONTEXT, message, cause });

/**
 * The Formex manifestation of this expression, addressed from the notice.
 *
 * The notice lists every format of the expression with its type, so no
 * second query is needed to reach this one. Cellar serves it either as the
 * XML itself or as an archive, depending on how the document was
 * published, and negotiates on the exact media type.
 */
const formexContentUrl = (uri: string) =>
  `${uri.replace("http://", "https://")}/DOC_1`;

type FormexRequestOptions = {
  fetch?: EcjCustomFetch;
  singleRequest?: true;
  retainXmlBytes?: true;
  documentId?: string | undefined;
};

const fetchFormex = async (
  manifestations: readonly EcjNoticeManifestation[],
  signal: AbortSignal,
  {
    fetch: fetchRequest,
    singleRequest,
    retainXmlBytes,
  }: FormexRequestOptions = {},
): Promise<Result<EcjFormexRead, AdapterFetchError>> => {
  const manifestation = manifestations.find(
    (candidate) => candidate.type === FORMEX_MANIFESTATION_TYPE,
  );
  if (manifestation === undefined) {
    return Result.ok({ type: "not-located" });
  }
  // The address comes from the notice, so it is held to Cellar's host.
  const contentUrl = publisherTarget(
    ADAPTER_KEYS.EU_ECJ,
    formexContentUrl(manifestation.uri),
  );
  if (Result.isError(contentUrl)) {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.formex_unavailable",
      {
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        reason: sanitizeErrorForOutput(contentUrl.error.message),
        url: sanitizeErrorForOutput(contentUrl.error.url),
      },
    );
    return Result.ok({ type: "not-located" });
  }
  const formexInit: PublisherReadInit = {
    fetchStage: "document",
    adapterKey: ADAPTER_KEYS.EU_ECJ,
    ...(singleRequest ? {} : { retryPolicy: "publisher-backoff" as const }),
    signal,
    timeoutMs: ADAPTER_TIMEOUT.REQUEST,
    refusalScope: "part",
    headers: {
      Accept: `${FORMEX_MEDIA_TYPE}, ${ZIP_MEDIA_TYPE}`,
      "User-Agent": INGESTION_USER_AGENT,
    },
  };
  const outcome =
    fetchRequest === undefined
      ? await readPublisher(contentUrl.value, formexInit)
      : await readCustomResponse(fetchRequest, contentUrl.value, formexInit);
  switch (outcome.type) {
    case "absent":
      return Result.ok({ type: "gone" });
    case "refused":
      getIngestionDiagnosticsSink().warn(
        "case_law.ingestion.formex_unavailable",
        {
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          httpStatus: outcome.status,
          url: contentUrl.value,
        },
      );
      return Result.err(
        await parkPublisherReadRefusal(
          "cellar-eu",
          outcome,
          {
            adapterKey: ADAPTER_KEYS.EU_ECJ,
            cursor: null,
          },
          signal,
        ),
      );
    case "unavailable":
      if (
        outcome.cause.kind === "status" &&
        !isRetryableStatus(outcome.cause.status)
      ) {
        getIngestionDiagnosticsSink().warn(
          "case_law.ingestion.formex_unavailable",
          {
            adapterKey: ADAPTER_KEYS.EU_ECJ,
            httpStatus: outcome.cause.status,
            url: contentUrl.value,
          },
        );
        return Result.ok({ type: "refused", status: outcome.cause.status });
      }
      return Result.err(
        ecjNotServedPartError(
          outcome,
          contentUrl.value,
          "Cellar Formex unread",
        ),
      );
    case "present":
      break;
    default:
      outcome satisfies never;
      return panic(`Unhandled read outcome: ${String(outcome)}`);
  }
  const response = outcome.value;
  if (
    mediaTypeOf(response.headers.get("content-type") ?? "") !== ZIP_MEDIA_TYPE
  ) {
    const captured = retainXmlBytes === true ? response.clone() : undefined;
    const body = await readBodyText(outcome, signal);
    if (
      body.type !== "present" &&
      !(body.type === "unavailable" && body.cause.kind === "empty-body")
    ) {
      return Result.err(
        unreadPublisherError({
          ...FORMEX_READ_CONTEXT,
          outcome: body,
          message: "Cellar Formex body unread",
        }),
      );
    }
    const text = body.type === "present" ? body.value : "";
    const checked = validatePublisherPage({
      ...FORMEX_READ_CONTEXT,
      body: text,
      headers: response.headers,
      httpStatus: response.status,
      isEmpty: () => false,
      expectation: FORMEX_XML_EXPECTATION,
    });
    if (checked.isErr()) {
      return await formexPageFailure(checked.error, signal);
    }
    return Result.ok({
      type: "fetched",
      formex: text,
      formexOriginalZip: undefined,
      ...(captured === undefined
        ? {}
        : {
            sourceXmlBytes: await readEcjResponseBytes(captured, "Formex XML"),
          }),
    });
  }
  const bytes = await Result.tryPromise({
    try: async () => await readEcjResponseBytes(response, "Formex ZIP"),
    catch: (error) => error,
  });
  signal.throwIfAborted();
  if (bytes.isErr()) {
    return Result.err(formexReadError("Cellar Formex ZIP unread", bytes.error));
  }
  const checked = validatePublisherPage({
    ...FORMEX_READ_CONTEXT,
    body: bytes.value,
    headers: response.headers,
    httpStatus: response.status,
    isEmpty: () => false,
    expectation: { kind: "zip" },
  });
  if (checked.isErr()) {
    return await formexPageFailure(checked.error, signal);
  }
  const archive = bytes.value;
  const decoded = await Result.tryPromise({
    try: async () => await readEcjFormexArchive(new Uint8Array(archive).buffer),
    catch: (error) => error,
  });
  signal.throwIfAborted();
  if (decoded.isErr()) {
    return Result.err(
      formexReadError("Cellar Formex ZIP invalid", decoded.error),
    );
  }
  const document = hasFormexArchiveDocument(decoded.value);
  if (document.isErr()) {
    return await formexPageFailure(document.error, signal);
  }
  return !document.value
    ? Result.ok({ type: "unreadable" })
    : Result.ok({
        type: "fetched",
        formex: decoded.value,
        formexOriginalZip: archive.toBase64(),
      });
};

const readFormex = async (
  ...options: Parameters<typeof fetchFormex>
): ReturnType<typeof fetchFormex> =>
  await sendPublisherPart(
    RAW_PART.FORMEX,
    ADAPTER_KEYS.EU_ECJ,
    options[2]?.documentId,
    async () => await fetchFormex(...options),
  );

/** The fixture recorder uses the same checked and fenced Formex reader. */
export const readEcjFormexCapture = async ({
  publisherGate,
  signal,
  uri,
}: GatedRead & { signal: AbortSignal; uri: string }) => {
  assertRegisteredPublisherGate(publisherGate);
  const formex = await readFormex(
    [{ type: FORMEX_MANIFESTATION_TYPE, uri }],
    signal,
    { retainXmlBytes: true },
  );
  return formex.map((read) =>
    read.type === "fetched"
      ? { ...read, sourceUrl: formexContentUrl(uri) }
      : undefined,
  );
};

const noticePartRead = (
  notice: EcjNoticeRead | undefined,
): PublisherPartRead => {
  if (notice?.type === "present") {
    return { type: "served" };
  }
  return notice?.type === "not-published"
    ? { type: "absent", evidence: { part: "notice", status: notice.status } }
    : { type: "unavailable" };
};

const formexPartRead = (
  formex: EcjFormexRead | undefined,
  noticeOmitsFormex = false,
): PublisherPartRead => {
  if (formex?.type === "fetched") {
    return { type: "served" };
  }
  if (
    formex?.type === "gone" ||
    (formex?.type === "not-located" && noticeOmitsFormex)
  ) {
    return {
      type: "absent",
      evidence: { part: "formex", evidence: formex.type },
    };
  }
  return { type: "unavailable" };
};

/**
 * A recovery turn asks the held surface at the recorded address, without
 * listing, reading the primary again, or retrying within the turn.
 */
const probeEcjHeldPart = async (
  target: NonNullable<PendingReconciliationPart["probeTarget"]>,
  documentId: string,
  signal: AbortSignal,
): Promise<Result<PublisherPartRead, AdapterFetchError>> => {
  if (target.type === "notice") {
    if (
      !isValidCelex(target.celex) ||
      toEcjLanguage(target.languageUri) === undefined
    ) {
      return Result.ok({ type: "unavailable" });
    }
    const read = await readNotice({
      celex: target.celex,
      languageUri: target.languageUri,
      signal,
      singleRequest: true,
    });
    return read.map(noticePartRead);
  }
  const read = await readFormex(
    [{ type: FORMEX_MANIFESTATION_TYPE, uri: target.manifestationUri }],
    signal,
    { singleRequest: true, documentId },
  );
  return read.map((value) => formexPartRead(value));
};

const CELLAR_NOTICE_LANGUAGE = {
  BG: "BUL",
  CS: "CES",
  DA: "DAN",
  DE: "DEU",
  EL: "ELL",
  EN: "ENG",
  ES: "SPA",
  ET: "EST",
  FI: "FIN",
  FR: "FRA",
  GA: "GLE",
  HR: "HRV",
  HU: "HUN",
  IT: "ITA",
  LT: "LIT",
  LV: "LAV",
  MT: "MLT",
  NL: "NLD",
  PL: "POL",
  PT: "POR",
  RO: "RON",
  SK: "SLK",
  SL: "SLV",
  SV: "SWE",
} satisfies Record<EcjLanguage, string>;

/** Older holds saved only the variant identity. A notice needs no catalogue lookup. */
const ecjLegacyNoticeProbeTarget = (
  documentId: string,
): PendingReconciliationPart["probeTarget"] => {
  const [celex, storedLanguage, extra] = documentId.split(":");
  const language = ECJ_LANGUAGES.find(
    (code) => ecjRowLanguage(code) === storedLanguage,
  );
  return celex === undefined ||
    !isValidCelex(celex) ||
    language === undefined ||
    extra !== undefined
    ? undefined
    : {
        type: "notice",
        celex,
        languageUri: `${CELLAR_LANGUAGE_PREFIX}${CELLAR_NOTICE_LANGUAGE[language]}`,
      };
};

const ecjHeldPartTargetFromRaw = (
  part: PendingReconciliationPart["part"],
  raw: string,
): PendingReconciliationPart["probeTarget"] => {
  const parts = decodeSourceRawEnvelope(raw);
  if (parts === null) {
    return undefined;
  }
  if (part === RAW_PART.FORMEX) {
    const notice = parts[RAW_PART.NOTICE];
    const uri =
      notice === undefined
        ? undefined
        : parseEcjNotice(notice).manifestations.find(
            ({ type }) => type === FORMEX_MANIFESTATION_TYPE,
          )?.uri;
    return uri === undefined
      ? undefined
      : { type: part, manifestationUri: uri };
  }
  const row = Result.try((): unknown =>
    JSON.parse(parts[RAW_PART.LISTING] ?? ""),
  ).unwrapOr(undefined);
  return isSparqlResult(row)
    ? { type: part, celex: row.celex.value, languageUri: row.language.value }
    : undefined;
};

registerPublisherPartRecovery(ADAPTER_KEYS.EU_ECJ, {
  probe: probeEcjHeldPart,
  targetFromRaw: ecjHeldPartTargetFromRaw,
  legacyTarget: (part, documentId) =>
    part === "notice" ? ecjLegacyNoticeProbeTarget(documentId) : undefined,
  evaluatePresence: sourceRawPartPresence,
});

export const readEcjFormexArchive = async (
  bytes: ArrayBuffer,
): Promise<string> => {
  // The entry count and declared sizes are bounded by the publisher response
  // limit, and each entry inflates no further than its declared size.
  const archive = await ZipArchive.read(bytes, {
    limits: {
      maxEntries: FORMEX_ARCHIVE_MAX_ENTRIES,
      maxEntryBytes: PUBLISHER_BODY_MAX_BYTES,
      maxTotalBytes: PUBLISHER_BODY_MAX_BYTES,
    },
  });
  const entries = await Promise.all(
    archive
      .entries()
      .map(async (file) => [file.path, await file.bytes()] as const),
  );
  return encodeEcjFormexArchive(entries);
};

const isEcjPartRefusal = (error: unknown): boolean =>
  error instanceof AdapterFetchError &&
  error.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL;

const isTransientNoticeFailure = (
  partRead: PendingReconciliationPart,
): boolean => {
  if (partRead.part !== "notice") {
    return false;
  }
  const status = unavailablePublisherStatus(partRead.failure)?.status;
  return status === 408 || (status !== undefined && status >= 500);
};

const pendingEcjPartOutcome = (error: unknown) =>
  storedReadUnavailable({
    cause:
      unavailablePublisherStatus(error) ??
      (error instanceof AdapterFetchError && error.httpStatus !== undefined
        ? { kind: "status", status: error.httpStatus }
        : { kind: "thrown" }),
    scope: "part",
    consecutiveCycles: 1,
  });

const pendingEcjPart = (
  part: PendingReconciliationPart["part"],
  error: AdapterFetchError,
  probeTarget: PendingReconciliationPart["probeTarget"],
): PendingReconciliationPart => ({
  part,
  ...(probeTarget === undefined ? {} : { probeTarget }),
  failure: error,
  outcome: pendingEcjPartOutcome(error),
  // Only an explicit refusal or the part endpoint's explicit no-content
  // response spends the part budget. Stand-ins and transport outages hold.
  countsAttempt:
    isEcjPartRefusal(error) ||
    unavailablePublisherStatus(error)?.status === 204,
});

/**
 * Turn one SPARQL binding into an ingestion result: fetch the language
 * variant's XHTML manifestation, the notice and the structured rendition of
 * the same expression, and keep each under the part name it is stored as.
 *
 * Record a live part cooldown before attempting local assembly, which can
 * yield no decision even after a publisher answered.
 */
const recordEcjPartResolution = (
  partRead: EcjPartRead | undefined,
  notice: EcjNoticeRead | undefined,
  formex: EcjFormexRead | undefined,
  manifestations: readonly EcjNoticeManifestation[] | undefined,
): void => {
  if (partRead === undefined) {
    return;
  }
  partRead.resolvedNotice = noticePartRead(notice).type !== "unavailable";
  const noticeOmitsFormex =
    manifestations?.some(({ type }) => type === FORMEX_MANIFESTATION_TYPE) ===
    false;
  partRead.resolvedFormex =
    formexPartRead(formex, noticeOmitsFormex).type !== "unavailable";
};

type CourtHtmlMatch =
  | { type: "none" }
  | { type: "unique"; binding: SparqlResult }
  | { type: "multiple" };

const matchingCourtHtmlBinding = (
  binding: SparqlResult,
  variants: readonly SparqlResult[],
  manifestations: readonly EcjNoticeManifestation[] | undefined,
): CourtHtmlMatch => {
  // Both items must belong to this exact branch notice. Competing eligible
  // HTML renditions do not prove which one completes the simplified item.
  if (
    !manifestations?.some(
      ({ uri, type }) =>
        uri === binding.manifestation.value && type === "xhtml",
    )
  ) {
    return { type: "none" };
  }
  const eligible = variants.filter(
    (variant) =>
      variant.celex.value === binding.celex.value &&
      variant.language.value === binding.language.value &&
      variant.ecli.value === binding.ecli.value &&
      variant.date.value === binding.date.value &&
      variant.type.value === binding.type.value &&
      variant.manifestationType?.value === "html" &&
      manifestations.some(
        ({ uri, type }) =>
          uri === variant.manifestation.value && type === "html",
      ),
  );
  if (eligible.length === 0) {
    return { type: "none" };
  }
  const [unique] = eligible;
  return eligible.length === 1 && unique !== undefined
    ? { type: "unique", binding: unique }
    : { type: "multiple" };
};

type CompleteManifestationOptions = {
  original: ManifestationDocument;
  binding: SparqlResult;
  variants: readonly SparqlResult[];
  facts: EcjNoticeFacts | undefined;
  signal: AbortSignal;
};

type CompleteManifestationResult = {
  served: ManifestationDocument;
  selectedBinding: SparqlResult;
  alternate?: ArchivedAlternateRendition | undefined;
};

/**
 * A simplified XHTML item can omit the title and closing matter of its source
 * HTML. A named CELEX publisher refetch visits this selection; re-parsing stored
 * bytes only reads the manifestation already kept in the envelope.
 */
const completeCourtManifestation = async ({
  original,
  binding,
  variants,
  facts,
  signal,
}: CompleteManifestationOptions): Promise<
  Result<CompleteManifestationResult, AdapterFetchError>
> => {
  const keep = (
    archivedAlternate?: ArchivedAlternateRendition,
  ): Result<CompleteManifestationResult, AdapterFetchError> =>
    Result.ok({
      served: original,
      selectedBinding: binding,
      ...(archivedAlternate === undefined
        ? {}
        : { alternate: archivedAlternate }),
    });
  if (variants.length < 2 || !ecjIsSimplifiedHtml(original.html)) {
    return keep();
  }
  const match = matchingCourtHtmlBinding(
    binding,
    variants,
    facts?.manifestations,
  );
  if (match.type === "none") {
    return keep();
  }
  const refuse = ({
    reason,
    celex,
    language,
    archivedAlternate,
  }: {
    reason: string;
    celex: string;
    language: string;
    archivedAlternate?: ArchivedAlternateRendition;
  }) => {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.court_html_refused",
      {
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        celex,
        language,
        reason,
      },
    );
    return keep(archivedAlternate);
  };
  if (match.type === "multiple") {
    const bindingLang = toEcjLanguage(binding.language.value);
    return refuse({
      reason: "multiple",
      celex: binding.celex.value,
      language:
        bindingLang === undefined
          ? binding.language.value
          : ecjRowLanguage(bindingLang),
    });
  }
  const alternate = match.binding;
  const lang = toEcjLanguage(alternate.language.value);
  const manifestationId = toCellarManifestationId(
    alternate.manifestation.value,
  );
  const court = ecjStatedCourt({
    ecli: alternate.ecli.value,
    facts,
    bibliography: undefined,
    court: undefined,
  });
  if (
    lang === undefined ||
    manifestationId === undefined ||
    court === undefined
  ) {
    return keep();
  }
  const candidate = await fetchManifestation({
    manifestationId,
    celex: alternate.celex.value,
    lang,
    accept: HTML_MEDIA_TYPE,
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(MANIFESTATION_LOOKUP_TIMEOUT),
    ]),
  });
  signal.throwIfAborted();
  if (Result.isError(candidate)) {
    return Result.err(candidate.error);
  }
  const rowLanguage = ecjRowLanguage(lang);
  // A complete text the publisher lists but this read does not take is
  // counted, so a reader gap shows up instead of the simplified item
  // quietly standing in for it.
  if (candidate.value === undefined) {
    return refuse({
      reason: "not-served",
      celex: alternate.celex.value,
      language: rowLanguage,
    });
  }
  const fetchedAlternate: ArchivedAlternateRendition = {
    binding: alternate,
    html: candidate.value.html,
  };
  if (ecjIsSimplifiedHtml(candidate.value.html)) {
    return refuse({
      reason: "simplified",
      celex: alternate.celex.value,
      language: rowLanguage,
      archivedAlternate: fetchedAlternate,
    });
  }
  const parseInput = {
    caseNumber: celexToCaseNumber(alternate.celex.value),
    ecli: alternate.ecli.value,
    court,
    decisionDate: alternate.date.value,
    decisionType: ecjDecisionType(alternate),
    sourceUrl: eurLexSourceUrl(lang, alternate.celex.value),
    language: rowLanguage,
    celex: alternate.celex.value,
  };
  const simplified = parseManifestation({ ...parseInput, html: original.html });
  const full = parseManifestation({
    ...parseInput,
    html: candidate.value.html,
  });
  if (
    !hasUsableAst(full.documentAst) ||
    !hasUsableAst(simplified.documentAst)
  ) {
    return refuse({
      reason: "unparsed",
      celex: alternate.celex.value,
      language: rowLanguage,
      archivedAlternate: fetchedAlternate,
    });
  }
  return isCompleteCourtManifestation(
    simplified.documentAst.blocks,
    full.documentAst.blocks,
    navigationHeadingsOf(original.html),
  )
    ? Result.ok({
        served: candidate.value,
        selectedBinding: alternate,
        alternate: { binding, html: original.html },
      })
    : refuse({
        reason: "incomplete",
        celex: alternate.celex.value,
        language: rowLanguage,
        archivedAlternate: fetchedAlternate,
      });
};

// The two layouts can space punctuation, inline emphasis, and even split
// words differently (e.g. `dön téshozatalra` vs `döntéshozatalra` in
// 62004CJ0144.hu). Require the complete document to cover each published
// paragraph in order, even where it marks a flat paragraph as a heading.
const comparableManifestationText = (text: string): string =>
  text.replaceAll(/\s+/gu, "");

/**
 * The oldest layout's section codes (`I1` the parties, `MO` the grounds, `CO`
 * the costs, `VS` the recitals, `DI` the ruling), as its own navigation links
 * name them: `<a href="#MO">Grounds of the judgment</a>`.
 */
const SECTION_LINK = /^#(?<code>I\d+|MO|CO|VS|DI)$/u;

const HEADING_LEVEL_BY_TAG = new Map<string, number>([
  ["h1", 1],
  ["h2", 1],
  ["h3", 2],
  ["h4", 3],
  ["h5", 3],
  ["h6", 3],
]);

type NavigationHeading = {
  level: number;
  text: string;
};

/**
 * The generated section headings a simplified item prints at its navigation
 * anchors (`<a name="MO"></a><h2>Grounds</h2>`). Matching each anchor to its
 * own heading exempts only the navigation label and never a later substantive
 * heading that happens to carry the same text.
 */
const navigationHeadingsOf = (html: string): readonly NavigationHeading[] => {
  const $ = load(html);
  const labelsByCode = new Map<string, string>();
  for (const link of $("a[href]").toArray()) {
    const match = SECTION_LINK.exec($(link).attr("href") ?? "");
    const code = match?.groups?.["code"];
    if (code !== undefined) {
      labelsByCode.set(
        code,
        comparableManifestationText(visibleHtmlText($(link))),
      );
    }
  }
  return $("a[name]")
    .toArray()
    .flatMap((anchor) => {
      const $anchor = $(anchor);
      const code = $anchor.attr("name");
      const expectedText =
        code === undefined ? undefined : labelsByCode.get(code);
      if (expectedText === undefined) {
        return [];
      }
      const firstChild = $anchor.children().first();
      const nextSibling = $anchor.next();
      let heading: typeof firstChild | undefined;
      if (firstChild.is("h1,h2,h3,h4,h5,h6")) {
        heading = firstChild;
      } else if (nextSibling.is("h1,h2,h3,h4,h5,h6")) {
        heading = nextSibling;
      }
      if (heading === undefined) {
        return [];
      }
      const level = HEADING_LEVEL_BY_TAG.get(
        heading.prop("tagName")?.toLowerCase() ?? "",
      );
      const headingText = comparableManifestationText(visibleHtmlText(heading));
      return level !== undefined && headingText === expectedText
        ? [{ level, text: headingText }]
        : [];
    });
};

const containsPublishedParagraphs = (
  simplified: readonly Block[],
  full: readonly Block[],
  navigationHeadings: readonly NavigationHeading[],
): boolean => {
  const remainingNav = [...navigationHeadings];
  // Every paragraph and every heading, except the navigation headings.
  const expected = simplified.flatMap((block) => {
    const text = comparableManifestationText(block.plainText);
    if (block.type === "paragraph") {
      return [text];
    }
    if (block.type === "heading") {
      const navIndex = remainingNav.findIndex(
        (nav) => nav.level === block.level && nav.text === text,
      );
      if (navIndex !== -1) {
        remainingNav.splice(navIndex, 1);
        return [];
      }
      return [text];
    }
    return [];
  });
  let index = 0;
  for (const block of full) {
    if (comparableManifestationText(block.plainText) === expected.at(index)) {
      index += 1;
    }
  }
  return index === expected.length;
};

const isCompleteCourtManifestation = (
  simplified: readonly Block[],
  full: readonly Block[],
  navigationHeadings: readonly NavigationHeading[],
): boolean => {
  const holdings = (blocks: readonly Block[]) =>
    blocks.flatMap((block) =>
      block.type === "paragraph" && block.role === "holding"
        ? [comparableManifestationText(block.plainText)]
        : [],
    );
  const numbered = (blocks: readonly Block[]) =>
    blocks.flatMap((block) =>
      block.type === "paragraph" && block.number !== undefined
        ? [
            {
              number: block.number,
              text: comparableManifestationText(block.plainText),
            },
          ]
        : [],
    );
  const existingHoldings = holdings(simplified);
  const replacements = holdings(full);
  const oldNumbered = numbered(simplified);
  const newNumbered = numbered(full);
  return (
    existingHoldings.length > 0 &&
    existingHoldings.length === replacements.length &&
    existingHoldings.every(
      (holding, index) => holding === replacements.at(index),
    ) &&
    oldNumbered.length > 0 &&
    oldNumbered.length === newNumbered.length &&
    oldNumbered.every(
      ({ number, text }, index) =>
        number === newNumbered.at(index)?.number &&
        text === newNumbered.at(index)?.text,
    ) &&
    containsPublishedParagraphs(simplified, full, navigationHeadings) &&
    !simplified.some(
      (block) => block.type === "heading" && block.role === "decision-title",
    ) &&
    full.some(
      (block) => block.type === "heading" && block.role === "decision-title",
    ) &&
    full.some(
      (block) => block.type === "paragraph" && block.role === "signature",
    )
  );
};

const capturedNoticeStateParts = (
  noticeRead: EcjNoticeRead | undefined,
  noticeFault: ReturnType<typeof pendingEcjPartOutcome> | undefined,
): SourceRawParts => {
  if (noticeRead === undefined) {
    return {
      [RAW_PART.NOTICE_STATE]: "notice:pending",
      [RAW_PART.NOTICE_PENDING_CAUSE]: JSON.stringify(noticeFault),
    };
  }
  return noticeRead.type === "refused"
    ? { [RAW_PART.NOTICE_STATE]: `notice:refused:${noticeRead.status}` }
    : {};
};

type BuildLiveDecisionOptions = {
  binding: SparqlResult;
  signal: AbortSignal;
  partRead?: EcjPartRead;
  variants?: readonly SparqlResult[];
};

const buildLiveDecision = async ({
  binding,
  signal,
  partRead,
  variants = [],
}: BuildLiveDecisionOptions): Promise<IngestionResult | undefined> => {
  const celex = binding.celex.value;
  const ecli = binding.ecli.value;
  const date = binding.date.value;
  const decisionType = ecjDecisionType(binding);
  const lang = toEcjLanguage(binding.language.value);
  const manifestationId = toCellarManifestationId(binding.manifestation.value);

  if (!lang || !manifestationId) {
    return undefined;
  }

  // Fetch the language-specific XHTML stream from Cellar. The
  // human-facing EUR-Lex HTML endpoint is WAF-protected and may return
  // a challenge instead of document content to server-side callers.
  const readResult = await Result.tryPromise({
    try: async () => {
      const manifestation = await fetchManifestation({
        manifestationId,
        celex,
        lang,
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(MANIFESTATION_LOOKUP_TIMEOUT),
        ]),
      });
      if (Result.isError(manifestation)) {
        return Result.err(manifestation.error);
      }
      const served = manifestation.value;
      if (!served) {
        return Result.ok(undefined);
      }
      const noticeAttempt = await Result.tryPromise({
        try: async () =>
          await readNotice({
            celex,
            languageUri: binding.language.value,
            signal,
          }),
        catch: (cause) => cause,
      });
      signal.throwIfAborted();
      const noticeResult = noticeAttempt.andThen((result) => result);
      if (noticeResult.isErr()) {
        if (!(noticeResult.error instanceof AdapterFetchError)) {
          return Result.err(noticeResult.error);
        }
        const pending = pendingEcjPart(RAW_PART.NOTICE, noticeResult.error, {
          type: RAW_PART.NOTICE,
          celex,
          languageUri: binding.language.value,
        });
        if (partRead !== undefined) {
          partRead.pending = pending;
        }
        if (isTransientNoticeFailure(pending)) {
          return Result.err(pending.failure);
        }
      }
      const noticeRead = noticeResult.isOk() ? noticeResult.value : undefined;
      const notice =
        noticeRead?.type === "present" ? noticeRead.xml : undefined;
      const facts = notice === undefined ? undefined : parseEcjNotice(notice);
      const manifestations = facts?.manifestations;
      const selection = await completeCourtManifestation({
        original: served,
        binding,
        variants,
        facts,
        signal,
      });
      if (selection.isErr()) {
        return Result.err(selection.error);
      }
      const selected = selection.value;
      const formexRead =
        manifestations === undefined
          ? undefined
          : (
              await Result.tryPromise({
                try: async () =>
                  await readFormex(manifestations, signal, {
                    documentId: ecjSourceDocumentId(
                      celex,
                      ecjRowLanguage(lang),
                    ),
                  }),
                catch: (cause) => cause,
              })
            ).andThen((result) => result);
      if (
        formexRead?.status === "error" &&
        formexRead.error instanceof AdapterFetchError &&
        partRead !== undefined
      ) {
        const uri = manifestations?.find(
          ({ type }) => type === FORMEX_MANIFESTATION_TYPE,
        )?.uri;
        partRead.pending = pendingEcjPart(
          RAW_PART.FORMEX,
          formexRead.error,
          uri === undefined
            ? undefined
            : { type: RAW_PART.FORMEX, manifestationUri: uri },
        );
      }
      signal.throwIfAborted();
      recordEcjPartResolution(
        partRead,
        noticeRead,
        formexRead?.isOk() === true ? formexRead.value : undefined,
        manifestations,
      );
      return Result.ok({
        ...selected,
        noticeRead,
        noticeFault: noticeResult.isErr()
          ? pendingEcjPartOutcome(noticeResult.error)
          : undefined,
        notice,
        formexResult:
          formexRead?.status === "error"
            ? ({
                type: "pending",
                cause: pendingEcjPartOutcome(formexRead.error),
              } as const)
            : formexRead?.value,
      });
    },
    catch: (error) => error,
  });
  const fetched = readResult.andThen((result) =>
    Result.isError(result) ? Result.err(result.error) : Result.ok(result.value),
  );
  if (Result.isError(fetched)) {
    const { error } = fetched;
    if (
      error instanceof AdapterFetchError &&
      !(error.cause instanceof DOMException)
    ) {
      captureError(error, handlerErrorContext("adapters.buildDecision"));
    }
    // The adapter and fixture callers expose a rejecting promise contract.
    throw error;
  }
  if (fetched.value === undefined) {
    return undefined;
  }
  const {
    served,
    selectedBinding,
    alternate,
    noticeRead,
    notice,
    noticeFault,
    formexResult,
  } = fetched.value;
  const formex =
    formexResult?.type === "fetched" ? formexResult.formex : undefined;
  const parts = {
    ...ecjRawParts({
      binding: selectedBinding,
      html: served.html,
      alternate,
      notice,
      formex,
      formexOriginalZip:
        formexResult?.type === "fetched"
          ? formexResult.formexOriginalZip
          : undefined,
    }),
    ...(formexResult?.type === "pending"
      ? { [RAW_PART.FORMEX_PENDING_CAUSE]: JSON.stringify(formexResult.cause) }
      : {}),
    ...capturedNoticeStateParts(noticeRead, noticeFault),
    ...(formexResult !== undefined && formexResult.type !== "fetched"
      ? {
          [RAW_PART.FORMEX_STATE]:
            formexResult.type === "refused"
              ? `formex:refused:${formexResult.status ?? "publisher-page"}`
              : `formex:${formexResult.type}`,
        }
      : {}),
  };

  return ecjDecisionFromParts({
    celex,
    ecli,
    court: undefined,
    decisionDate: date,
    decisionType,
    language: ecjRowLanguage(lang),
    sourceUrl: eurLexSourceUrl(lang, celex),
    // The address that answered, not the one the manifestation is named by:
    // an item-only manifestation answers 404 at its own URL.
    documentUrl: served.url,
    parts,
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    metadata: {},
  });
};

/** The shared binding reader for fixture recording and single-decision clients. */
export const buildDecision = async (
  binding: SparqlResult,
  signal: AbortSignal,
): Promise<IngestionResult | undefined> =>
  countKeywordChain(await buildLiveDecision({ binding, signal }));

// -- Date helpers --

const toIsoDate = (d: Date): string =>
  d.toISOString().split("T")[0] ?? "1970-01-01";

const addDays = (date: string, days: number): string =>
  Temporal.PlainDate.from(date).add({ days }).toString();

// -- Reconciliation --
//
// A slice for this source is one decision year. The listing surface is
// addressed by decision date, so a year is a range the publisher can be asked
// about directly, and `YYYY` sorts lexicographically in chronological order —
// the ordering the ledger relies on. A day would be the finer unit, as it is
// for the crawl, but the Court sits on a few hundred days a year: a day-sliced
// sweep would spend most of its units proving that nothing was decided, and
// would need about twenty-five thousand of them to reach the Court's first
// decisions.

const ECJ_SLICE_YEAR = /^\d{4}$/u;

/**
 * A year is listed one calendar month at a time.
 *
 * The cap on a SPARQL response is `SPARQL_LIMIT` bindings and a busy month
 * measures around 1,500 of them, so a whole year in one query would sit close
 * to the cap and a truncated listing is refused rather than banked. Twelve
 * fixed pages also make the page number an offset nothing has to remember:
 * every page is derived from the slice alone, so a re-walk asks the same
 * questions in the same order.
 */
const ECJ_SLICE_PAGES = 12;

/**
 * Tip slices re-walked on the loop's fast cadence. `tipWindowDays` counts
 * slices, not days, so with year slices this is the current year and the one
 * before it.
 *
 * The window is what catches a slice the publisher adds to after it was first
 * walked, and this publisher adds translations to a decision for a long time
 * after the judgment date that files it under a year. Two slices give a
 * decision between twelve and twenty-four months of tip coverage, depending on
 * where in its year it was decided.
 *
 * Older settled years are eligible for the shared planner's periodic
 * recheck once higher-priority work clears.
 */
const ECJ_TIP_WINDOW_SLICES = 2;

const ecjYearOf = (date: Date): string =>
  toIsoDate(date).slice(0, COURT_EPOCH_YEAR.length);

const ecjSliceYear = (slice: string): number => {
  if (!ECJ_SLICE_YEAR.test(slice)) {
    panic(`eu-ecj slice is not a four-digit year: ${slice}`);
  }
  return Number.parseInt(slice, 10);
};

/** Fixed width keeps the lexicographic ordering the ledger walks by. */
const ecjSlice = (year: number): string =>
  String(year).padStart(COURT_EPOCH_YEAR.length, "0");

const ecjNextSlice = (slice: string): string | null => {
  const next = ecjSlice(ecjSliceYear(slice) + 1);
  return next > ecjYearOf(new Date()) ? null : next;
};

const ecjPreviousSlice = (slice: string): string | null => {
  const previous = ecjSlice(ecjSliceYear(slice) - 1);
  return previous < COURT_EPOCH_YEAR ? null : previous;
};

type EcjSliceRange = {
  dateFrom: string;
  dateTo: string;
};

/** The calendar month one page of a year slice covers, inclusive. */
const ecjSlicePageRange = (slice: string, page: number): EcjSliceRange => {
  if (!Number.isInteger(page) || page < 0 || page >= ECJ_SLICE_PAGES) {
    panic(`eu-ecj slice page out of range: ${page}`);
  }
  const year = ecjSliceYear(slice);
  const month = Temporal.PlainYearMonth.from({ year, month: page + 1 });
  return {
    dateFrom: month.toPlainDate({ day: 1 }).toString(),
    dateTo: month.toPlainDate({ day: month.daysInMonth }).toString(),
  };
};

// parser-output-unchanged: [eu-ecj] Expose the existing date-range listing with the same query and variant projection; decision parsing is unchanged.
/** The adapter's listing for one closed date window, without document reads. */
const listEcjWindowBindings = async ({
  dateFrom,
  dateTo,
  signal,
}: EcjSliceRange & { signal?: AbortSignal }): Promise<SparqlResult[]> =>
  await queryDecisions({
    dateFrom,
    dateTo,
    timeoutMs: ECJ_LISTING_TIMEOUT_MS,
    truncation: SPARQL_TRUNCATION.REFUSE,
    signal: signal ?? AbortSignal.timeout(ECJ_LISTING_TIMEOUT_MS),
  });

export const listEcjWindowVariants = async ({
  publisherGate,
  ...options
}: EcjSliceRange & GatedRead & { signal?: AbortSignal }): Promise<
  EcjCelexVariant[]
> => {
  assertRegisteredPublisherGate(publisherGate);
  return distinctVariants(await listEcjWindowBindings(options));
};

const ecjVariantListing = (bindings: readonly SparqlResult[]) => {
  const binding = bindings.at(0);
  if (binding === undefined) {
    return undefined;
  }
  const language = toEcjLanguage(binding.language.value);
  if (language === undefined) {
    return undefined;
  }
  return {
    celex: binding.celex.value,
    language,
    ecli: binding.ecli.value,
    date: binding.date.value,
    manifestations: [
      ...new Set(bindings.map(({ manifestation }) => manifestation.value)),
    ].toSorted(),
  };
};

/** One complete calendar month of the annual reconciliation slice. */
const listEcjSlicePage = async ({
  slice,
  page,
  signal,
}: ReconciliationSlicePageOptions): Promise<ReconciliationSlicePage> => {
  const ranges = ecjSlicePageRange(slice, page);
  const bindings = await listEcjWindowBindings({
    ...ranges,
    ...(signal === undefined ? {} : { signal }),
  });
  const items = groupEcjVariants(bindings).flatMap((group) => {
    const variant = ecjVariantListing(group);
    return variant === undefined
      ? []
      : [{ identity: ecjListingIdentity(variant), payload: variant }];
  });
  return {
    items,
    // Structural, not reported: the publisher answers a date range, so the
    // months of the year are the pages whether or not it decided anything in
    // them.
    totalPages: ECJ_SLICE_PAGES,
  };
};

const isEcjCelexVariant = (value: unknown): value is EcjCelexVariant =>
  isRecord(value) &&
  typeof value["celex"] === "string" &&
  isValidCelex(value["celex"]) &&
  ECJ_LANGUAGES.some((language) => language === value["language"]);

const ecjVariantFromListing = (value: unknown): EcjCelexVariant | undefined => {
  if (isEcjCelexVariant(value)) {
    return value;
  }
  if (!isSparqlResult(value)) {
    return undefined;
  }
  const celex = value.celex.value;
  const language = toEcjLanguage(value.language.value);
  return language !== undefined && isValidCelex(celex)
    ? { celex, language }
    : undefined;
};

const ecjIdentityOfStoredListing = (
  value: Record<string, unknown>,
): string | undefined => {
  const variant = ecjVariantFromListing(value);
  if (variant === undefined) {
    return undefined;
  }
  const identity = ecjListingIdentity(variant);
  return identity.type === "document" ? identity.sourceDocumentId : undefined;
};

type ListEcjMonthVariantsOptions = GatedRead & {
  year: number;
  /** 1-based calendar month. */
  month: number;
  signal?: AbortSignal | undefined;
};

/**
 * The variants the publisher lists for one calendar month: one page of the
 * reconciliation walk's year slice, so a backfill over history asks exactly
 * the questions that walk asks and keys the answers the same way.
 */
export const listEcjMonthVariants = async ({
  publisherGate,
  year,
  month,
  signal,
}: ListEcjMonthVariantsOptions): Promise<EcjCelexVariant[]> => {
  assertRegisteredPublisherGate(publisherGate);
  const page = await listEcjSlicePage({
    slice: ecjSlice(year),
    page: month - 1,
    signal,
  });
  return page.items.flatMap(({ payload }) =>
    isEcjCelexVariant(payload)
      ? [{ celex: payload.celex, language: payload.language }]
      : [],
  );
};

/** The first month the Court sat; where a walk over all history stops. */
export const ECJ_FIRST_MONTH = `${COURT_EPOCH_YEAR}-01`;

/**
 * Rebuild one listed variant, through the adapter's own query and build path.
 *
 * The payload is the variant, not the binding that named it: a parked item is
 * replayed days later, and a manifestation URI recorded at listing time may
 * by then point at a superseded version. Listing the CELEX again resolves the
 * current manifestation, which is what a crawl reaching that decision today
 * would fetch.
 *
 * A variant Cellar lists but does not serve — no manifestation for the
 * language, or nothing behind the one it names — is reported as unavailable
 * rather than written. It is an ordinary outcome, not a failure: the loop
 * parks such an item and widens its schedule up to the capped backoff. Writing a detail-less row
 * instead would make the identity held and take the document out of every
 * later reconciliation.
 */
const buildEcjVariant = async (
  payload: unknown,
  signal?: AbortSignal,
): Promise<ReconciliationBuildOutcome> => {
  const variant = ecjVariantFromListing(payload);
  if (variant === undefined) {
    return { type: "unkeyable" };
  }
  const partRead: EcjPartRead = {};
  const rebuilt = await Result.tryPromise({
    try: async () =>
      await fetchDecisionsByCelex({
        celexNumbers: [variant.celex],
        partRead,
        languages: [variant.language],
        signal: signal ?? AbortSignal.timeout(ECJ_LISTING_TIMEOUT_MS),
      }),
    catch: (error) => error,
  });
  if (rebuilt.isErr()) {
    const pendingPart = partRead.pending;
    if (pendingPart !== undefined && pendingPart.failure === rebuilt.error) {
      return { type: "detail-unavailable", pendingPart };
    }
    throw rebuilt.error;
  }
  const decision = rebuilt.value.at(0);
  const pending =
    partRead.pending === undefined ? {} : { pendingPart: partRead.pending };
  return decision === undefined
    ? { type: "detail-unavailable", ...pending }
    : { type: "built", decision: countKeywordChain(decision), ...pending };
};

// ── Source-field inventory ───────────────────────────────

/** What the manifestation states that is not the decision's own text. */
const DOCUMENT_FIELD = {
  BODY: "document.body",
  KEYWORDS: "document.keywords",
  CONVERTER: "document.converterVersion",
} as const;

const noticeField = (name: string): string => `notice.${name}`;

/**
 * Every name the Office states for one decision, addressed by the part that
 * states it.
 *
 * Qualified twice over, because the same tag means a different thing at each
 * level the repository records: `notice.WORK/URI` is the decision's permanent
 * address, `notice.EXPRESSION/URI` is this translation's, and
 * `notice.MANIFESTATION/URI` is one format of it. Unqualified, a single
 * disposition would stand for all three.
 */
const SOURCE_FIELDS = [
  "listing.celex",
  "listing.ecli",
  "listing.date",
  "listing.type",
  "listing.language",
  "listing.manifestation",
  "listing.manifestationType",
  "notice.MANIFESTATION/KEYWORDS",
  "notice.MANIFESTATION/MANIFESTATION_CASE-LAW_COSTS_DECISIONS",
  "notice.MANIFESTATION/MANIFESTATION_CASE-LAW_GROUNDS",
  "notice.MANIFESTATION/MANIFESTATION_CASE-LAW_KEYWORDS",
  "notice.MANIFESTATION/MANIFESTATION_CASE-LAW_OPERATIVE_PART",
  "notice.MANIFESTATION/MANIFESTATION_CASE-LAW_PARTIES",
  "notice.MANIFESTATION/MANIFESTATION_COURT-REPORT_PART_PAGE_FIRST",
  "notice.MANIFESTATION/MANIFESTATION_COURT-REPORT_PART_TYPE",
  "notice.MANIFESTATION/MANIFESTATION_COURT-REPORT_PART_YEAR",
  "notice.MANIFESTATION/MANIFESTATION_SOURCE-POOL",
  "notice.MANIFESTATION/METSSTRUCTSUPERDIV",
  "notice.MANIFESTATION/PAGE_FIRST",
  "notice.MANIFESTATION/PARTIES",
  "notice.MANIFESTATION/YEAR",
  "notice.WORK/BASED_ON",
  "notice.WORK/CASE-LAW_DEFENDED_BY_AGENT",
  "notice.WORK/CASE-LAW_IS_ABOUT_CONCEPT_CASE-LAW",
  "notice.WORK/CASE-LAW_REQUESTED_BY_AGENT",
  "notice.WORK/RESOURCE_LEGAL_BASED_ON_CONCEPT_TREATY",
  "notice.WORK/CASE-LAW_ARTICLE_JOURNAL_RELATED",
  "notice.WORK/CASE-LAW_COMMENTED_BY_AGENT",
  "notice.WORK/CASE-LAW_COMMUNICATED_ON_BY_COMMUNICATION_CJEU",
  "notice.WORK/CASE-LAW_DELIVERED_BY_ADVOCATE-GENERAL",
  "notice.WORK/CASE-LAW_DELIVERED_BY_JUDGE",
  "notice.WORK/CASE-LAW_HAS_TYPE_PROCEDURE_CONCEPT_TYPE_PROCEDURE",
  "notice.WORK/CASE-LAW_INTERPRETES_RESOURCE_LEGAL",
  "notice.WORK/CASE-LAW_IS-ABOUT_CASE-LAW-SUBJECT-MATTER",
  "notice.WORK/CASE-LAW_IS_ABOUT_CONCEPT",
  "notice.WORK/CASE-LAW_IS_ABOUT_CONCEPT.MEMBERLIST",
  "notice.WORK/CASE-LAW_IS_ABOUT_CONCEPT_NEW_CASE-LAW",
  "notice.WORK/CASE-LAW_NATIONAL-JUDGEMENT",
  "notice.WORK/CASE-LAW_ORIGINATES_IN_COUNTRY",
  "notice.WORK/CASE-LAW_ORIGINATES_IN_COUNTRY_ROLE-QUALIFIER",
  "notice.WORK/CASE-LAW_PUBLISHED_IN_ERECUEIL",
  "notice.WORK/CASE-LAW_USES_PROCEDURE_LANGUAGE",
  "notice.WORK/COMPLEX_WORK_HAS_MEMBER_WORK",
  "notice.WORK/CREATED_BY",
  "notice.WORK/CREATIONDATE",
  "notice.WORK/DATE",
  "notice.WORK/DATE_CREATION_LEGACY",
  "notice.WORK/DATE_DOCUMENT",
  "notice.WORK/ECLI",
  "notice.WORK/IDENTIFIER",
  "notice.WORK/ID_CELEX",
  "notice.WORK/ID_SECTOR",
  "notice.WORK/IS_ABOUT",
  "notice.WORK/LASTMODIFICATIONDATE",
  "notice.WORK/PART_OF",
  "notice.WORK/RESOURCE_LEGAL_DATE_REQUEST_OPINION",
  "notice.WORK/RESOURCE_LEGAL_ID_CELEX",
  "notice.WORK/RESOURCE_LEGAL_IS_ABOUT_SUBJECT-MATTER",
  "notice.WORK/RESOURCE_LEGAL_NUMBER_NATURAL_CELEX",
  "notice.WORK/RESOURCE_LEGAL_TYPE",
  "notice.WORK/RESOURCE_LEGAL_USES_ORIGINALLY_LANGUAGE",
  "notice.WORK/RESOURCE_LEGAL_YEAR",
  "notice.WORK/SAMEAS",
  "notice.WORK/TYPE",
  "notice.WORK/URI",
  "notice.WORK/VERSION",
  "notice.WORK/WORK_CITES_WORK",
  "notice.WORK/WORK_CREATED_BY_AGENT",
  "notice.WORK/WORK_DATE_DOCUMENT",
  "notice.WORK/WORK_HAS_EXPRESSION",
  "notice.WORK/WORK_HAS_RESOURCE-TYPE",
  "notice.WORK/WORK_ID_DOCUMENT",
  "notice.WORK/WORK_PART_OF_DOSSIER",
  "notice.WORK/WORK_PART_OF_DOSSIER/CONTAINS",
  "notice.WORK/WORK_PART_OF_DOSSIER/DOSSIER_CONTAINS_WORK",
  "notice.WORK/WORK_PART_OF_DOSSIER/DOSSIER_IDENTIFIER",
  "notice.WORK/WORK_PART_OF_DOSSIER/DOSSIER_TITLE",
  "notice.WORK/WORK_PART_OF_DOSSIER/DOSSIER_TYPE_REFERENCE",
  "notice.WORK/WORK_PART_OF_DOSSIER/EVENT_CONTAINS_WORK",
  "notice.WORK/WORK_PART_OF_DOSSIER/PART_OF",
  "notice.WORK/WORK_PART_OF_DOSSIER/TYPE",
  "notice.WORK/WORK_PART_OF_WORK",
  "notice.WORK/WORK_PART_OF_WORK/CONTAINER_CASE-LAW_COURT",
  "notice.WORK/WORK_PART_OF_WORK/CONTAINER_CASE-LAW_FASCICULE",
  "notice.WORK/WORK_PART_OF_WORK/CONTAINER_CASE-LAW_ID_NUMPUB",
  "notice.WORK/WORK_PART_OF_WORK/CONTAINER_CASE-LAW_NUMBER",
  "notice.WORK/WORK_PART_OF_WORK/CONTAINER_CASE-LAW_YEAR_DECISION",
  "notice.WORK/WORK_PART_OF_WORK/CONTAINS",
  "notice.WORK/WORK_PART_OF_WORK/EXPRESSION_TITLE",
  "notice.WORK/WORK_PART_OF_WORK/EXPRESSION_USES_LANGUAGE",
  "notice.WORK/WORK_PART_OF_WORK/NUMBER",
  "notice.WORK/WORK_PART_OF_WORK/TYPE",
  "notice.WORK/WORK_PART_OF_WORK/WORK_DATE_DOCUMENT",
  "notice.WORK/WORK_PART_OF_WORK/WORK_HAS_RESOURCE-TYPE",
  "notice.WORK/WORK_SUMMARIZED_BY_SUMMARY",
  "notice.WORK/YEAR",
  "notice.EXPRESSION/CREATIONDATE",
  "notice.EXPRESSION/EXPRESSION_BELONGS_TO_WORK",
  "notice.EXPRESSION/EXPRESSION_CASE-LAW_IDENTIFIER_CASE",
  "notice.EXPRESSION/EXPRESSION_CASE-LAW_PARTIES",
  "notice.EXPRESSION/EXPRESSION_MANIFESTED_BY_MANIFESTATION",
  "notice.EXPRESSION/EXPRESSION_TITLE",
  "notice.EXPRESSION/EXPRESSION_USES_LANGUAGE",
  "notice.EXPRESSION/LANG",
  "notice.EXPRESSION/LASTMODIFICATIONDATE",
  "notice.EXPRESSION/PARTIES",
  "notice.EXPRESSION/SAMEAS",
  "notice.EXPRESSION/TITLE",
  "notice.EXPRESSION/URI",
  "notice.MANIFESTATION/CREATIONDATE",
  "notice.MANIFESTATION/LASTMODIFICATIONDATE",
  "notice.MANIFESTATION/MANIFESTATION_HAS_ITEM",
  "notice.MANIFESTATION/MANIFESTATION_MANIFESTS_EXPRESSION",
  "notice.MANIFESTATION/MANIFESTATION_TYPE",
  "notice.MANIFESTATION/SAMEAS",
  "notice.MANIFESTATION/TYPE",
  "notice.MANIFESTATION/URI",
  "document.body",
  "document.keywords",
  "document.converterVersion",
  "formex.BIB/REF.CASE",
  "formex.BIB/NO.CELEX",
  "formex.BIB/NO.ECLI",
  "formex.BIB/NO.SEQ",
  "formex.BIB/PAGE.FIRST.ECR",
  "formex.BIB/PAGE.SEQ",
  "formex.BIB/PAGE.LAST.ECR",
  "formex.BIB/PAGE.TOTAL",
  "formex.BIB/AUTHOR",
  "formex.body",
] as const;

/** Every publisher field is projected or retained in its original envelope part. */
const RETAINED_NOTICE_FIELD = {
  disposition: "stored",
  target: {
    type: "raw",
    part: RAW_PART.NOTICE,
    path: [],
    reason:
      "The complete publisher notice retains this field and its original structure",
  },
} as const satisfies SourceFieldDisposition;

type EuEcjPublisherRecord = Readonly<
  Record<(typeof SOURCE_FIELDS)[number], unknown>
>;

const EU_ECJ_SOURCE_FIELDS = {
  "notice.MANIFESTATION/KEYWORDS": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_CASE-LAW_COSTS_DECISIONS":
    RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_CASE-LAW_GROUNDS": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_CASE-LAW_KEYWORDS": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_CASE-LAW_OPERATIVE_PART":
    RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_CASE-LAW_PARTIES": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_COURT-REPORT_PART_PAGE_FIRST":
    RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_COURT-REPORT_PART_TYPE":
    RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_COURT-REPORT_PART_YEAR":
    RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_SOURCE-POOL": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/METSSTRUCTSUPERDIV": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/PAGE_FIRST": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/PARTIES": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/YEAR": RETAINED_NOTICE_FIELD,
  "notice.WORK/BASED_ON": RETAINED_NOTICE_FIELD,
  "notice.WORK/CASE-LAW_DEFENDED_BY_AGENT": RETAINED_NOTICE_FIELD,
  "notice.WORK/CASE-LAW_IS_ABOUT_CONCEPT_CASE-LAW": RETAINED_NOTICE_FIELD,
  "notice.WORK/CASE-LAW_REQUESTED_BY_AGENT": RETAINED_NOTICE_FIELD,
  "notice.WORK/RESOURCE_LEGAL_BASED_ON_CONCEPT_TREATY": RETAINED_NOTICE_FIELD,
  "listing.celex": { disposition: "stored", target: { type: "identity" } },
  "listing.ecli": {
    disposition: "stored",
    target: { type: "result", key: "ecli" },
  },
  "listing.date": {
    disposition: "stored",
    target: { type: "result", key: "decisionDate" },
  },
  "listing.type": {
    disposition: "stored",
    target: { type: "result", key: "decisionType" },
  },
  "listing.language": { disposition: "stored", target: { type: "identity" } },
  "listing.manifestation": {
    disposition: "stored",
    target: { type: "result", key: "documentUrl" },
  },
  "listing.manifestationType": {
    disposition: "stored",
    target: { type: "metadata", key: "manifestationType" },
  },
  "notice.WORK/CASE-LAW_ARTICLE_JOURNAL_RELATED": {
    disposition: "stored",
    target: { type: "metadata", key: "doctrine" },
  },
  "notice.WORK/CASE-LAW_COMMENTED_BY_AGENT": {
    disposition: "stored",
    target: { type: "metadata", key: "observations" },
  },
  "notice.WORK/CASE-LAW_COMMUNICATED_ON_BY_COMMUNICATION_CJEU": {
    disposition: "stored",
    target: { type: "metadata", key: "ojNotice" },
  },
  "notice.WORK/CASE-LAW_DELIVERED_BY_ADVOCATE-GENERAL": {
    disposition: "stored",
    target: { type: "result", key: "judges" },
  },
  "notice.WORK/CASE-LAW_DELIVERED_BY_JUDGE": {
    disposition: "stored",
    target: { type: "result", key: "judges" },
  },
  "notice.WORK/CASE-LAW_HAS_TYPE_PROCEDURE_CONCEPT_TYPE_PROCEDURE": {
    disposition: "stored",
    target: { type: "metadata", key: "procedureType" },
  },
  "notice.WORK/CASE-LAW_INTERPRETES_RESOURCE_LEGAL": {
    disposition: "stored",
    target: { type: "metadata", key: "interprets" },
  },
  "notice.WORK/CASE-LAW_IS-ABOUT_CASE-LAW-SUBJECT-MATTER": {
    disposition: "stored",
    target: { type: "metadata", key: "caseLawSubjectMatter" },
  },
  "notice.WORK/CASE-LAW_IS_ABOUT_CONCEPT": {
    disposition: "stored",
    target: { type: "metadata", key: "caseLawDirectory" },
  },
  "notice.WORK/CASE-LAW_IS_ABOUT_CONCEPT.MEMBERLIST": RETAINED_NOTICE_FIELD,
  "notice.WORK/CASE-LAW_IS_ABOUT_CONCEPT_NEW_CASE-LAW": {
    disposition: "stored",
    target: { type: "metadata", key: "caseLawDirectoryNew" },
  },
  "notice.WORK/CASE-LAW_NATIONAL-JUDGEMENT": {
    disposition: "stored",
    target: { type: "metadata", key: "nationalJudgment" },
  },
  "notice.WORK/CASE-LAW_ORIGINATES_IN_COUNTRY": {
    disposition: "stored",
    target: { type: "metadata", key: "referringCountry" },
  },
  "notice.WORK/CASE-LAW_ORIGINATES_IN_COUNTRY_ROLE-QUALIFIER":
    RETAINED_NOTICE_FIELD,
  "notice.WORK/CASE-LAW_PUBLISHED_IN_ERECUEIL": {
    disposition: "stored",
    target: { type: "metadata", key: "publishedInReports" },
  },
  "notice.WORK/CASE-LAW_USES_PROCEDURE_LANGUAGE": {
    disposition: "stored",
    target: { type: "metadata", key: "procedureLanguage" },
  },
  "notice.WORK/COMPLEX_WORK_HAS_MEMBER_WORK": RETAINED_NOTICE_FIELD,
  "notice.WORK/CREATED_BY": RETAINED_NOTICE_FIELD,
  "notice.WORK/CREATIONDATE": RETAINED_NOTICE_FIELD,
  "notice.WORK/DATE": RETAINED_NOTICE_FIELD,
  "notice.WORK/DATE_CREATION_LEGACY": RETAINED_NOTICE_FIELD,
  "notice.WORK/DATE_DOCUMENT": RETAINED_NOTICE_FIELD,
  "notice.WORK/ECLI": {
    disposition: "stored",
    target: { type: "result", key: "ecli" },
  },
  "notice.WORK/IDENTIFIER": RETAINED_NOTICE_FIELD,
  "notice.WORK/ID_CELEX": RETAINED_NOTICE_FIELD,
  "notice.WORK/ID_SECTOR": RETAINED_NOTICE_FIELD,
  "notice.WORK/IS_ABOUT": RETAINED_NOTICE_FIELD,
  "notice.WORK/LASTMODIFICATIONDATE": RETAINED_NOTICE_FIELD,
  "notice.WORK/PART_OF": RETAINED_NOTICE_FIELD,
  "notice.WORK/RESOURCE_LEGAL_DATE_REQUEST_OPINION": {
    disposition: "stored",
    target: { type: "metadata", key: "lodgedOn" },
  },
  "notice.WORK/RESOURCE_LEGAL_ID_CELEX": {
    disposition: "stored",
    target: { type: "identity" },
  },
  "notice.WORK/RESOURCE_LEGAL_IS_ABOUT_SUBJECT-MATTER": {
    disposition: "stored",
    target: { type: "metadata", key: "subjectMatter" },
  },
  "notice.WORK/RESOURCE_LEGAL_NUMBER_NATURAL_CELEX": RETAINED_NOTICE_FIELD,
  "notice.WORK/RESOURCE_LEGAL_TYPE": {
    disposition: "stored",
    target: { type: "metadata", key: "celexType" },
  },
  "notice.WORK/RESOURCE_LEGAL_USES_ORIGINALLY_LANGUAGE": {
    disposition: "stored",
    target: { type: "metadata", key: "procedureLanguage" },
  },
  "notice.WORK/RESOURCE_LEGAL_YEAR": RETAINED_NOTICE_FIELD,
  "notice.WORK/SAMEAS": RETAINED_NOTICE_FIELD,
  "notice.WORK/TYPE": RETAINED_NOTICE_FIELD,
  "notice.WORK/URI": RETAINED_NOTICE_FIELD,
  "notice.WORK/VERSION": {
    disposition: "stored",
    target: { type: "metadata", key: "recordVersion" },
  },
  "notice.WORK/WORK_CITES_WORK": {
    disposition: "stored",
    target: { type: "result", key: "publisherCitedCases" },
  },
  "notice.WORK/WORK_CREATED_BY_AGENT": {
    disposition: "stored",
    target: { type: "result", key: "court" },
  },
  "notice.WORK/WORK_DATE_DOCUMENT": {
    disposition: "stored",
    target: { type: "result", key: "decisionDate" },
  },
  // Each other expression is a row of its own, but the list of them is the
  // work's language manifest: what makes a missing translation checkable.
  "notice.WORK/WORK_HAS_EXPRESSION": {
    disposition: "stored",
    target: { type: "metadata", key: CASE_LAW_WORK_EXPRESSIONS_METADATA_KEY },
  },
  "notice.WORK/WORK_HAS_RESOURCE-TYPE": {
    disposition: "stored",
    target: { type: "metadata", key: "form" },
  },
  "notice.WORK/WORK_ID_DOCUMENT": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_DOSSIER": {
    disposition: "stored",
    target: { type: "metadata", key: "dossier" },
  },
  "notice.WORK/WORK_PART_OF_DOSSIER/CONTAINS": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_DOSSIER/DOSSIER_CONTAINS_WORK":
    RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_DOSSIER/DOSSIER_IDENTIFIER": {
    disposition: "stored",
    target: { type: "metadata", key: "dossier" },
  },
  "notice.WORK/WORK_PART_OF_DOSSIER/DOSSIER_TITLE": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_DOSSIER/DOSSIER_TYPE_REFERENCE":
    RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_DOSSIER/EVENT_CONTAINS_WORK": {
    disposition: "stored",
    target: { type: "metadata", key: "caseEventWorks" },
  },
  "notice.WORK/WORK_PART_OF_DOSSIER/PART_OF": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_DOSSIER/TYPE": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_WORK": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsReference" },
  },
  "notice.WORK/WORK_PART_OF_WORK/CONTAINER_CASE-LAW_COURT": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsReference" },
  },
  "notice.WORK/WORK_PART_OF_WORK/CONTAINER_CASE-LAW_FASCICULE": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsReference" },
  },
  "notice.WORK/WORK_PART_OF_WORK/CONTAINER_CASE-LAW_ID_NUMPUB": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsReference" },
  },
  "notice.WORK/WORK_PART_OF_WORK/CONTAINER_CASE-LAW_NUMBER": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsReference" },
  },
  "notice.WORK/WORK_PART_OF_WORK/CONTAINER_CASE-LAW_YEAR_DECISION": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsReference" },
  },
  "notice.WORK/WORK_PART_OF_WORK/CONTAINS": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_WORK/EXPRESSION_TITLE": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_WORK/EXPRESSION_USES_LANGUAGE":
    RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_WORK/NUMBER": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_WORK/TYPE": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_WORK/WORK_DATE_DOCUMENT": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_PART_OF_WORK/WORK_HAS_RESOURCE-TYPE": RETAINED_NOTICE_FIELD,
  "notice.WORK/WORK_SUMMARIZED_BY_SUMMARY": {
    disposition: "stored",
    target: { type: "metadata", key: "abstractCelex" },
  },
  "notice.WORK/YEAR": RETAINED_NOTICE_FIELD,
  "notice.EXPRESSION/CREATIONDATE": RETAINED_NOTICE_FIELD,
  "notice.EXPRESSION/EXPRESSION_BELONGS_TO_WORK": RETAINED_NOTICE_FIELD,
  "notice.EXPRESSION/EXPRESSION_CASE-LAW_IDENTIFIER_CASE": {
    disposition: "stored",
    target: { type: "metadata", key: "caseIdentifier" },
  },
  "notice.EXPRESSION/EXPRESSION_CASE-LAW_PARTIES": {
    disposition: "stored",
    target: { type: "metadata", key: "parties" },
  },
  "notice.EXPRESSION/EXPRESSION_MANIFESTED_BY_MANIFESTATION":
    RETAINED_NOTICE_FIELD,
  "notice.EXPRESSION/EXPRESSION_TITLE": {
    disposition: "stored",
    target: { type: "metadata", key: "noticeTitle" },
  },
  "notice.EXPRESSION/EXPRESSION_USES_LANGUAGE": {
    disposition: "stored",
    target: { type: "identity" },
  },
  "notice.EXPRESSION/LANG": RETAINED_NOTICE_FIELD,
  "notice.EXPRESSION/LASTMODIFICATIONDATE": RETAINED_NOTICE_FIELD,
  "notice.EXPRESSION/PARTIES": RETAINED_NOTICE_FIELD,
  "notice.EXPRESSION/SAMEAS": RETAINED_NOTICE_FIELD,
  "notice.EXPRESSION/TITLE": RETAINED_NOTICE_FIELD,
  "notice.EXPRESSION/URI": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/CREATIONDATE": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/LASTMODIFICATIONDATE": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_HAS_ITEM": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_MANIFESTS_EXPRESSION":
    RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/MANIFESTATION_TYPE": {
    disposition: "stored",
    target: { type: "metadata", key: "manifestations" },
  },
  "notice.MANIFESTATION/SAMEAS": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/TYPE": RETAINED_NOTICE_FIELD,
  "notice.MANIFESTATION/URI": {
    disposition: "stored",
    target: { type: "metadata", key: "manifestations" },
  },
  "document.body": { disposition: "stored", target: { type: "document" } },
  "document.keywords": {
    disposition: "stored",
    target: { type: "metadata", key: "keywords" },
  },
  "document.converterVersion": {
    disposition: "stored",
    target: { type: "metadata", key: "converterVersion" },
  },
  "formex.BIB/REF.CASE": {
    disposition: "stored",
    target: { type: "metadata", key: "publisherCaseNumber" },
  },
  "formex.BIB/NO.CELEX": {
    disposition: "stored",
    target: { type: "metadata", key: "formexCelex" },
  },
  "formex.BIB/NO.ECLI": {
    disposition: "stored",
    target: { type: "metadata", key: "formexEcli" },
  },
  "formex.BIB/NO.SEQ": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsSequence" },
  },
  "formex.BIB/PAGE.FIRST.ECR": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsPages" },
  },
  "formex.BIB/PAGE.SEQ": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsPages" },
  },
  "formex.BIB/PAGE.LAST.ECR": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsPages" },
  },
  "formex.BIB/PAGE.TOTAL": {
    disposition: "stored",
    target: { type: "metadata", key: "reportsPages" },
  },
  "formex.BIB/AUTHOR": {
    disposition: "stored",
    target: { type: "metadata", key: "formexAuthors" },
  },
  "formex.body": {
    disposition: "stored",
    target: {
      type: "raw",
      part: RAW_PART.FORMEX,
      path: [],
      reason:
        "The stored source envelope retains the full Formex rendition including this field and its publisher structure.",
    },
  },
} as const satisfies Record<keyof EuEcjPublisherRecord, SourceFieldDisposition>;

/**
 * What the stored envelope states, read from every part of it.
 *
 * The listing part is the query binding, so its own variable names are what
 * the publisher states there; the notice and the structured rendition state
 * theirs as element names. The manifestation is not a labelled record at all,
 * so the three names it contributes are the facts the parse takes off it
 * beyond the decision's own text.
 */
const listEuEcjSourceFields = (parts: SourceRawParts): readonly string[] => {
  const stated = new Set<string>();

  const listing = parts[RAW_PART.LISTING];
  if (listing !== undefined) {
    const parsed = Result.try({
      try: (): unknown => JSON.parse(listing),
      catch: () => null,
    }).unwrapOr(null);
    if (isRecord(parsed)) {
      for (const key of Object.keys(parsed)) {
        stated.add(`listing.${key}`);
      }
    }
  }

  const notice = parts[RAW_PART.NOTICE];
  if (notice !== undefined) {
    for (const field of listEcjNoticeFields(notice)) {
      stated.add(noticeField(field));
    }
  }

  const document = parts[RAW_PART.DOCUMENT];
  if (document !== undefined) {
    stated.add(DOCUMENT_FIELD.BODY);
    if (ecjStatesKeywordChain(document)) {
      stated.add(DOCUMENT_FIELD.KEYWORDS);
    }
    if (ecjConverterVersion(document) !== undefined) {
      stated.add(DOCUMENT_FIELD.CONVERTER);
    }
  }

  const formex = parts[RAW_PART.FORMEX];
  if (formex !== undefined) {
    for (const field of listEcjFormexFields(ecjFormexDocuments(formex))) {
      stated.add(field);
    }
  }

  return [...stated];
};

// -- Crawl position --

/**
 * Where the crawl stands: a decision date, and the last of that date's
 * variants already settled, if any.
 *
 * A date is the publisher's listing unit, not a unit of work one page can
 * finish. A delivery day lists hundreds of language variants, each several
 * requests at the publisher's pacing, and a page has a fixed budget. A cursor
 * naming only the date sends every page back to the date's first variant, so
 * a date that outgrows the budget is never finished and nothing after it is
 * read again. The variant key lets the next page start where the last one
 * settled.
 */
type EcjCrawlPosition = { date: string; after: string | undefined };

/**
 * `YYYY-MM-DD`, or `YYYY-MM-DD:<CELEX>:<Cellar language code>` once part of
 * the date is settled. The key half is the shape {@link ecjVariantKey} emits
 * and no other: a key that sorts before or after every real one would settle
 * the whole date unread, or none of it.
 */
const ECJ_CRAWL_CURSOR =
  /^(?<date>\d{4}-\d{2}-\d{2})(?::(?<after>[0-9A-Z()]+:[A-Z]{3}))?$/u;

/** The position a stored cursor names, or `undefined` when it names none. */
export const parseEcjCrawlCursor = (
  cursor: string,
): EcjCrawlPosition | undefined => {
  const groups = ECJ_CRAWL_CURSOR.exec(cursor)?.groups;
  const date = groups?.["date"];
  if (date === undefined) {
    return undefined;
  }
  // The shape alone admits `2024-02-30`, which the listing would be asked for
  // as written and the date arithmetic would read as another day.
  const isCalendarDate = Result.try(() =>
    Temporal.PlainDate.from(date, { overflow: "reject" }),
  ).isOk();
  return isCalendarDate ? { date, after: groups?.["after"] } : undefined;
};

const encodeEcjCrawlCursor = ({ date, after }: EcjCrawlPosition): string =>
  after === undefined ? date : `${date}:${after}`;

/**
 * The key a variant is settled under: its CELEX and the Cellar language code,
 * the two terms the listing groups a variant by, so no two variants of a date
 * share one.
 */
const ecjVariantKey = (binding: SparqlResult): string =>
  `${binding.celex.value}:${binding.language.value.slice(CELLAR_LANGUAGE_PREFIX.length)}`;

/**
 * Whether the walk can name a variant in its cursor: a CELEX this adapter
 * can key and a language it builds. A variant in a language it does not build
 * yields nothing either way; one with any other CELEX is reported, because a
 * cursor naming it could not be read back.
 */
const isWalkableVariant = (binding: SparqlResult): boolean => {
  if (toEcjLanguage(binding.language.value) === undefined) {
    return false;
  }
  if (isValidCelex(binding.celex.value)) {
    return true;
  }
  getIngestionDiagnosticsSink().warn(
    "case_law.ingestion.cjeu_unkeyable_celex",
    {
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      celex: binding.celex.value,
    },
  );
  return false;
};

/** Code-unit order, so the walk cannot depend on the runtime's collation. */
const compareVariantKeys = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

type EcjPendingVariant = {
  key: string;
  /** The variant's bindings, preferred manifestation first. */
  bindings: SparqlResult[];
  retryListing: CrawlPartRetryListing;
};

/**
 * A date's variants not yet settled, in key order.
 *
 * A variant the publisher lists later under a key the walk already passed is
 * not revisited by this date's walk; the date is listed again whole while it
 * is the crawl's current day, and the reconciliation walk re-lists its year.
 */
const pendingEcjVariants = (
  bindings: readonly SparqlResult[],
  after: string | undefined,
): EcjPendingVariant[] =>
  groupEcjVariants(bindings)
    .flatMap((variant): EcjPendingVariant[] => {
      // SAFETY: Map.groupBy groups are non-empty.
      const first = variant[0];
      if (first === undefined || !isWalkableVariant(first)) {
        return [];
      }
      const key = ecjVariantKey(first);
      if (after !== undefined && compareVariantKeys(key, after) <= 0) {
        return [];
      }
      const payload = ecjVariantListing(variant);
      if (payload === undefined) {
        return [];
      }
      const identityKey = listingIdentityKey(ecjListingIdentity(payload));
      if (identityKey === null) {
        return [];
      }
      const retryListing = {
        identityKey,
        slice: payload.date.slice(0, 4),
        payload,
      };
      return [{ key, bindings: variant, retryListing }];
    })
    .toSorted((left, right) => compareVariantKeys(left.key, right.key));

/**
 * A case-law CELEX names its court in the first letter of its document
 * descriptor (`62023CJ0100`, `62023TO0005`), with the letters the ECLI uses.
 */
const CELEX_COURT_CODE = /^6\d{4}(?<code>[A-Z])[A-Z]/u;

/**
 * The court a listing names on its own: its ECLI, else its CELEX.
 *
 * A complete build reads the court the notice states when the ECLI names
 * none; a listing-only row has no notice, and the CELEX is the one other term
 * the listing states it in. The complete build replaces the row either way.
 */
const ecjListedCourt = (binding: SparqlResult): string | undefined => {
  const fromEcli = courtFromEcli(binding.ecli.value);
  if (fromEcli !== undefined) {
    return fromEcli;
  }
  const code = CELEX_COURT_CODE.exec(binding.celex.value)?.groups?.["code"];
  return code === undefined ? undefined : COURT_BY_ECLI_CODE.get(code);
};

/**
 * The row a listed variant stands for when its documents could not be read:
 * what the listing binding states, and the binding itself as the stored raw.
 * `undefined` when the binding names no row this adapter can key.
 */
const ecjListingOnlyRow = (
  binding: SparqlResult,
  court = ecjListedCourt(binding),
): UnreadListedItem["listing"] | undefined => {
  const celex = binding.celex.value;
  const ecli = binding.ecli.value;
  const lang = toEcjLanguage(binding.language.value);
  if (lang === undefined || court === undefined) {
    return undefined;
  }
  const language = ecjRowLanguage(lang);
  const sourceDocumentId = ecjSourceDocumentId(celex, language);
  if (sourceDocumentId === undefined) {
    return undefined;
  }
  const decisionDate = binding.date.value;
  const decisionType = ecjDecisionType(binding);
  const listing = JSON.stringify(binding);
  const parts = { [RAW_PART.LISTING]: listing };
  const sourceUrl = eurLexSourceUrl(lang, celex);
  return {
    ...plainTextIngestionResult(
      {
        caseNumber: ecjCaseNumber(celex, []),
        sourceDocumentId,
        legacySourceUrls: [sourceUrl],
        isListingOnly: true,
        ecli,
        court,
        country: ADAPTER_MANIFESTS[ADAPTER_KEYS.EU_ECJ].country,
        language,
        decisionDate,
        decisionType,
        sourceUrl,
        // What the listing states, projected as a complete build projects it.
        metadata: checkedDecisionMetadata(
          {
            ...ecjPublisherMetadata(parts, undefined).metadata,
            celex,
            ecli,
            decisionDate,
            decisionType,
          },
          { type: "stored", schema: EU_ECJ_METADATA_URL_SCHEMA },
        ),
        textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        rawHash: hashContent(
          `${celex}|${ecli}|${decisionDate}|${language}|listing:${listing}`,
        ),
        parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ],
        documentAst: EMPTY_AST,
        sourceRaw: encodeSourceRawEnvelope(parts),
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      },
      EU_ECJ_METADATA_URL_SCHEMA,
    ),
    sourceDocumentId,
    isListingOnly: true,
  };
};

/**
 * A variant whose read the publisher failed to answer, as the pipeline's
 * bounded hold expects it, or `undefined` when the failure is not one
 * variant's to carry.
 *
 * Only a failure the publisher may answer differently later qualifies: a
 * throttle refusal stops the whole source, and any other error is a defect
 * that must stop the page where it is seen.
 */
const ecjUnreadVariant = (
  variant: EcjPendingVariant,
  error: unknown,
): UnreadListedItem | undefined => {
  if (
    !(error instanceof AdapterFetchError) ||
    error instanceof PublisherRateLimitRefusalError
  ) {
    return undefined;
  }
  const documentRefusal =
    isReadRefusal(error.cause) && error.cause.scope === "document"
      ? error.cause
      : undefined;
  if (
    documentRefusal === undefined &&
    error.stopKind !== INGESTION_STOP_KIND.SOURCE_UNREACHABLE
  ) {
    return undefined;
  }
  const listing = variant.bindings
    .map((binding) => ecjListingOnlyRow(binding))
    .find((row) => row !== undefined);
  if (listing === undefined) {
    return undefined;
  }
  if (documentRefusal !== undefined) {
    return {
      listing,
      outcome: documentRefusal,
    };
  }
  const status =
    error.httpStatus ??
    (error.cause instanceof AdapterFetchError
      ? error.cause.httpStatus
      : undefined);
  return {
    listing,
    outcome:
      status === undefined
        ? { type: "unavailable", cause: { kind: "thrown", error } }
        : {
            type: "unavailable",
            cause: { kind: "status", status },
          },
  };
};

const ecjDeferredVariantListing = (variant: EcjPendingVariant) =>
  variant.bindings
    .map((binding) => ecjListingOnlyRow(binding, ecjListedCourt(binding) ?? ""))
    .find((row) => row !== undefined);

type EcjCrawledVariants =
  | {
      type: "settled";
      decisions: IngestionResult[];
      unreadItems: PageUnreadListedItem[];
      deferredParts: readonly CrawlDeferredPart[];
      resolvedPartHold?: NonNullable<SyncPage["resolvedPartHold"]>;
      orderedHold?: {
        hold: NonNullable<SyncPage["orderedDocumentHold"]>;
        variantKey: string;
      };
      itemBuildFailures: readonly ItemBuildFailure[];
      /** The last variant settled, in key order; `undefined` when none was. */
      settledThrough: string | undefined;
      /** Whether every variant handed in was settled. */
      complete: boolean;
    }
  /** A failure no variant carries, which stops the page where it is seen. */
  | { type: "failed"; error: unknown };

/**
 * Whether the page's budget has run out, read afresh: it can run out while a
 * variant is in flight, after the loop last looked.
 */
const budgetSpent = (signal: AbortSignal): boolean => signal.aborted;

type CrawlEcjVariantsOptions = {
  variants: readonly EcjPendingVariant[];
  tracked: ReadonlySet<string>;
  prior?: OrderedDocumentHoldState | undefined;
  signal: AbortSignal;
};

const heldEcjVariant = (
  variant: EcjPendingVariant,
  prior: OrderedDocumentHoldState | undefined,
) =>
  prior?.canaryPart !== undefined &&
  listingIdentityKey({
    type: "document",
    sourceDocumentId: prior.documentId,
  }) === variant.retryListing.identityKey
    ? prior
    : undefined;

const ecjHeldPartResolution = (
  held: OrderedDocumentHoldState | undefined,
  partRead: EcjPartRead,
): SyncPage["resolvedPartHold"] => {
  const part = held?.canaryPart;
  if (held === undefined || part === undefined) {
    return undefined;
  }
  const exact =
    part === RAW_PART.NOTICE
      ? partRead.resolvedNotice
      : partRead.resolvedFormex;
  return exact === true ? { documentId: held.documentId, part } : undefined;
};

const unprovedEcjHeldPart = ({
  held,
  pending,
  variant,
  hasBuild,
  resolved,
}: {
  held: OrderedDocumentHoldState | undefined;
  pending: PendingReconciliationPart | undefined;
  variant: EcjPendingVariant;
  hasBuild: boolean;
  resolved: SyncPage["resolvedPartHold"];
}): SyncPage["orderedDocumentHold"] => {
  const part = held?.canaryPart;
  if (
    held === undefined ||
    part === undefined ||
    !hasBuild ||
    resolved !== undefined
  ) {
    return undefined;
  }
  if (pending?.part === part && !isHeldPublisherPartDeferral(pending.failure)) {
    return undefined;
  }
  const listing = ecjDeferredVariantListing(variant);
  return listing === undefined ? undefined : { state: held, listing };
};

const ecjCrawlPending = (pending: PendingReconciliationPart | undefined) =>
  pending !== undefined && !isTransientNoticeFailure(pending)
    ? pending
    : undefined;

/** The CELEX number a failure record names a variant by, when it lists one. */
const ecjVariantReference = ({ bindings }: EcjPendingVariant) =>
  bindings.at(0)?.celex.value ?? null;

const beforeExistingEcjPartHold = (
  prior: OrderedDocumentHoldState | undefined,
  held: OrderedDocumentHoldState | undefined,
): boolean => prior?.canaryPart !== undefined && held === undefined;

/**
 * Build the given variants in key order, stopping at the first one that does
 * not settle.
 *
 * A variant is settled once it has an outcome the page can carry: a decision,
 * a rejected build, nothing to store, or an unread item. One cut off by the
 * page's own budget is not settled, so the next page starts on it rather than
 * the page losing every variant it did finish. A variant the publisher fails
 * to serve is carried as unread and ends the page: the pipeline holds the
 * position on it for a bounded number of cycles before it stores the listing
 * and moves on, so one variant cannot hold the date, and a publisher already
 * failing is not asked for the rest of the page.
 */
const crawlEcjVariants = async ({
  variants,
  tracked,
  prior,
  signal,
}: CrawlEcjVariantsOptions): Promise<EcjCrawledVariants> => {
  const decisions: IngestionResult[] = [];
  const collectedUnread: PageUnreadListedItem[] = [];
  const deferredParts: CrawlDeferredPart[] = [];
  let resolvedPartHold: SyncPage["resolvedPartHold"];
  const rememberPartResolution = (resolved: SyncPage["resolvedPartHold"]) => {
    resolvedPartHold ??= resolved;
  };
  const itemBuildFailures: ItemBuildFailure[] = [];
  let settledThrough: string | undefined;
  const crawled = (
    complete: boolean,
    extraUnread: PageUnreadListedItem[] = [],
  ): Extract<EcjCrawledVariants, { type: "settled" }> => ({
    type: "settled",
    decisions: decisions.map((decision) => countKeywordChain(decision)),
    unreadItems: [...collectedUnread, ...extraUnread],
    deferredParts,
    ...(resolvedPartHold === undefined ? {} : { resolvedPartHold }),
    itemBuildFailures,
    settledThrough,
    complete,
  });
  for (const variant of variants) {
    const reference = ecjVariantReference(variant);
    if (signal.aborted) {
      return crawled(false);
    }
    if (tracked.has(variant.retryListing.identityKey)) {
      settledThrough = variant.key;
      continue;
    }
    const partRead: EcjPartRead = {};
    const attempted = await Result.tryPromise({
      try: async () =>
        await buildPlainTextItem({
          decisionOf: (value) => value,
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          // Stored listings are one SPARQL binding; replay and source-field
          // readers parse that shape. SAFETY: Map.groupBy groups are non-empty.
          rawListing: JSON.stringify(variant.bindings[0]),
          build: async () =>
            await buildPendingVariant({
              bindings: variant.bindings,
              signal,
              partRead,
            }),
        }),
      catch: (cause) => cause,
    });
    const heldVariant = heldEcjVariant(variant, prior);
    const build = attempted.unwrapOr(undefined);
    const resolved = ecjHeldPartResolution(heldVariant, partRead);
    rememberPartResolution(resolved);
    const unproved = unprovedEcjHeldPart({
      held: heldVariant,
      pending: partRead.pending,
      variant,
      hasBuild: attempted.isOk(),
      resolved,
    });
    if (unproved !== undefined) {
      const waitingOnPartHold = publisherPartDeferralKey(
        partRead.pending?.failure,
      );
      deferredParts.push({
        ...variant.retryListing,
        countsAttempt: false,
        ...(waitingOnPartHold === undefined ? {} : { waitingOnPartHold }),
      });
      return {
        ...crawled(false),
        orderedHold: { hold: unproved, variantKey: variant.key },
      };
    }
    const pending = ecjCrawlPending(partRead.pending);
    if (pending !== undefined) {
      const { countsAttempt, outcome, failure: error, part } = pending;
      const listing = ecjDeferredVariantListing(variant);
      const waitingOnPartHold = publisherPartDeferralKey(error);
      deferredParts.push({
        ...variant.retryListing,
        countsAttempt,
        ...(waitingOnPartHold === undefined ? {} : { waitingOnPartHold }),
      });
      if (build?.type === "built" && build.value !== undefined) {
        decisions.push(build.value);
      }
      if (isHeldPublisherPartDeferral(error)) {
        settledThrough = variant.key;
        continue;
      }
      if (!countsAttempt) {
        if (beforeExistingEcjPartHold(prior, heldVariant)) {
          // Keep the earlier primary and its retry, while the existing
          // held variant retains its permit and marker for the next page.
          settledThrough = variant.key;
          return crawled(false);
        }
        const hold =
          listing === undefined
            ? undefined
            : orderedDocumentFailure({
                prior,
                listing,
                error,
                canaryPart: part,
              });
        return hold === undefined
          ? { type: "failed", error }
          : {
              ...crawled(false),
              orderedHold: {
                hold,
                variantKey: variant.key,
              },
            };
      }
      // With no listing to store, the parked retry above is what keeps the
      // variant: the reconciliation reads it again.
      if (
        (build?.type !== "built" || build.value === undefined) &&
        listing !== undefined
      ) {
        collectedUnread.push({
          listing,
          outcome: { type: "deferred-part", cause: outcome.cause },
        });
      }
      settledThrough = variant.key;
      return crawled(variant === variants.at(-1));
    }
    if (Result.isError(attempted)) {
      if (budgetSpent(signal)) {
        return crawled(false);
      }
      const unread = ecjUnreadVariant(variant, attempted.error);
      if (unread === undefined) {
        return { type: "failed", error: attempted.error };
      }
      settledThrough = variant.key;
      if (unread.outcome.type !== "refused") {
        return crawled(false, [unread]);
      }
      collectedUnread.push(unread);
    } else {
      const built = attempted.value;
      if (
        built.type === "built" &&
        built.value === undefined &&
        budgetSpent(signal)
      ) {
        // A build the budget cut short can come back empty before trying
        // every manifestation. Leave that variant for the next walk.
        return crawled(false);
      }
      if (built.type === "item_build_failed") {
        itemBuildFailures.push({
          kind: ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED,
          reference,
        });
        decisions.push(built.decision);
      } else if (built.value !== undefined) {
        decisions.push(built.value);
      }
      settledThrough = variant.key;
    }
  }
  return crawled(true);
};

// -- Adapter --

/**
 * Per-page timeout for ECJ, longer than the default because one page fetches
 * {@link ECJ_PAGE_VARIANTS} variants of several requests each.
 */
const ECJ_PAGE_TIMEOUT = 300_000;

/**
 * Variants one crawl page builds.
 *
 * Sized against {@link ECJ_PAGE_TIMEOUT} from what a variant costs in
 * service: the manifestation, its notice and its structured rendition, each
 * paced at the publisher's minimum interval, come to about three seconds, so
 * a page of one decision in every language settles in about a quarter of the
 * budget. A slower publisher still makes progress: a page its budget cuts
 * short keeps the variants it settled.
 */
const ECJ_PAGE_VARIANTS = 24;

type CrawlEcjPageOptions = {
  position: EcjCrawlPosition;
  /** The cursor as stored, which a failure names. */
  cursor: string | null;
  signal: AbortSignal;
  refreshPartRetries?: RefreshCrawlPartRetries | undefined;
  prior?: OrderedDocumentHoldState | undefined;
};

const settledEcjDateCursor = (date: string): string => {
  const next = addDays(date, 1);
  const today = toIsoDate(new Date());
  return next <= today ? next : today;
};

/**
 * One crawl page: the date's listing, then up to {@link ECJ_PAGE_VARIANTS}
 * of its variants not yet settled, and the position after them.
 */
const crawlEcjPage = async ({
  position,
  cursor,
  signal,
  refreshPartRetries,
  prior,
}: CrawlEcjPageOptions): Promise<
  { type: "page"; page: SyncPage } | { type: "failed"; error: unknown }
> => {
  const { date } = position;
  const bindings = await queryDecisions({
    dateFrom: date,
    dateTo: date,
    // A live crawl fails fast and moves on; only the bulk listings buy
    // headroom, because they have no cursor to come back to.
    timeoutMs: ADAPTER_TIMEOUT.REQUEST,
    truncation: SPARQL_TRUNCATION.WARN,
    signal,
  });

  const pending = pendingEcjVariants(bindings, position.after);
  const variants = pending.slice(0, ECJ_PAGE_VARIANTS);
  const tracked =
    refreshPartRetries === undefined || variants.length === 0
      ? new Set<string>()
      : await refreshPartRetries(
          variants.map(({ retryListing }) => retryListing),
        );
  const crawled = await crawlEcjVariants({ variants, tracked, prior, signal });
  if (crawled.type === "failed") {
    return crawled;
  }
  const page = {
    decisions: crawled.decisions,
    ...(crawled.deferredParts.length === 0
      ? {}
      : { deferredParts: crawled.deferredParts }),
    ...(crawled.resolvedPartHold === undefined
      ? {}
      : { resolvedPartHold: crawled.resolvedPartHold }),
    publisherRequest: PUBLISHER_REQUEST.ANSWERED,
    itemBuildFailures: crawled.itemBuildFailures,
    ...(crawled.unreadItems.length === 0
      ? {}
      : { unreadItems: crawled.unreadItems }),
  } as const;

  if (crawled.orderedHold !== undefined) {
    const { hold, variantKey } = crawled.orderedHold;
    const holdCursor = encodeEcjCrawlCursor({
      date,
      after: crawled.settledThrough ?? position.after,
    });
    const resumeCursor =
      variantKey === pending.at(-1)?.key
        ? settledEcjDateCursor(date)
        : encodeEcjCrawlCursor({ date, after: variantKey });
    return {
      type: "page",
      page: {
        ...page,
        nextCursor: holdCursor,
        unreadItemsHoldCursor: holdCursor,
        orderedDocumentHold: { ...hold, resumeCursor },
      },
    };
  }

  if (!crawled.complete || variants.length < pending.length) {
    if (crawled.settledThrough === undefined) {
      // Nothing on this page settled, so there is no progress to keep and the
      // page fails where it stopped.
      return {
        type: "failed",
        error: new AdapterFetchError({
          message: `CJEU page budget ran out before a variant of ${date} settled`,
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          cursor,
          cause: signal.reason,
        }),
      };
    }
    return {
      type: "page",
      page: {
        ...page,
        nextCursor: encodeEcjCrawlCursor({
          date,
          after: crawled.settledThrough,
        }),
      },
    };
  }

  // The date is settled: move to the next one, and park at today when
  // exhausted. Never null, which would mean the recent window health checks
  // use rather than a full historical re-scan.
  return {
    type: "page",
    page: { ...page, nextCursor: settledEcjDateCursor(date) },
  };
};

/**
 * Every payload the repository and the court's own site serve for one language
 * variant of a decision, and whether the row keeps it.
 *
 * Four are kept, and a row is one language variant, so all four are that
 * variant's: the query binding that named it, the decision's own markup, the
 * repository's record of the decision negotiated into the row's language, and
 * the publisher's semantic encoding of the same text.
 *
 * The portal's renditions are left out in favour of the repository, which
 * serves the same content without a challenge. What is left on the backlog is
 * the court's production file, the abstract work — a work of its own the
 * crawl's type filter does not reach — and the two surfaces on the second
 * publisher's host.
 */
const SOURCE_SURFACES = [
  "listing",
  "document",
  "document-item-fallback",
  "formex",
  "gendoc",
  "document-pdf",
  "notice",
  "notice-tree",
  "abstract",
  "complex-work-member",
  "portal-renditions",
  "portal-download-notice",
  "portal-office-formats",
  "curia-listing",
  "curia-document",
  "curia-print",
  "case-sheet",
  "curia-documents",
  "infocuria-spa",
] as const;

const EU_ECJ_SOURCE_SURFACES = {
  surfaces: {
    listing: storedSourceSurface(RAW_PART.LISTING),
    document: storedSourceSurface(RAW_PART.DOCUMENT),
    "document-item-fallback": excludedSourceSurface(
      "a second address for the same bytes, tried when the first answers a refusal",
    ),
    formex: storedSourceSurface(RAW_PART.FORMEX),
    gendoc: backlogSurface(
      ADAPTER_KEYS.EU_ECJ,
      "the court's own production file carries a metadata block no fetched payload states; not fetched",
    ),
    "document-pdf": excludedSourceSurface(
      "a print rendition of the document part, which the envelope's string parts cannot hold; its address is listed with the other formats in metadata",
    ),
    notice: storedSourceSurface(RAW_PART.NOTICE),
    "notice-tree": excludedSourceSurface(
      "it adds the other language expressions of the same work, each of which is a row of its own",
    ),
    abstract: backlogSurface(
      ADAPTER_KEYS.EU_ECJ,
      "the abstract is a work of its own that the crawl's type filter does not match, so nothing reaches it today",
    ),
    "complex-work-member": excludedSourceSurface(
      "verified to carry no expression and no manifestation",
    ),
    "portal-renditions": excludedSourceSurface(
      "the portal answers an automated client with a challenge, and the repository serves the same content unchallenged",
    ),
    "portal-download-notice": excludedSourceSurface(
      "the portal's robots policy disallows it",
    ),
    "portal-office-formats": excludedSourceSurface(
      "the portal's robots policy disallows them for every agent and every language",
    ),
    "curia-listing": backlogSurface(
      ADAPTER_KEYS.EU_ECJ,
      "the address of the analytical case sheet cannot be constructed, so reaching it costs a search on a second publisher's host, which has no declared budget",
    ),
    "curia-document": excludedSourceSurface(
      "the same text as the document part, at an address that cannot be constructed",
    ),
    "curia-print": excludedSourceSurface("a print rendering of that same text"),
    "case-sheet": backlogSurface(
      ADAPTER_KEYS.EU_ECJ,
      "the case sheet states paragraph-level citations and the national provisions no other surface carries, and it is served by a second publisher whose host has no declared budget",
    ),
    "curia-documents": excludedSourceSurface(
      "a per-document projection of the same analysis the case sheet states",
    ),
    "infocuria-spa": excludedSourceSurface(
      "a client-rendered shell with no data endpoint of its own",
    ),
  } as const satisfies Record<
    (typeof SOURCE_SURFACES)[number],
    SourceSurfaceDisposition
  >,
} as const satisfies SourceSurfaceCensus;

const legacyEcjRevisionOf = (payload: unknown) =>
  isRecord(payload)
    ? { celex: payload["celex"], language: payload["language"] }
    : null;

const ecjRevisionOf = (payload: unknown) =>
  isRecord(payload)
    ? {
        celex: payload["celex"],
        language: payload["language"],
        ecli: payload["ecli"],
        date: payload["date"],
        manifestations: payload["manifestations"],
      }
    : null;

export const euEcjAdapter = defineSourceAdapter({
  documentStage: "inline",
  key: ADAPTER_KEYS.EU_ECJ,
  sourceSurfaces: EU_ECJ_SOURCE_SURFACES,
  sourceFields: {
    status: "declared",
    fields: EU_ECJ_SOURCE_FIELDS,
    listSourceFields: listEuEcjSourceFields,
  },
  language: "en",
  minRequestIntervalMs: 1000,
  pageTimeoutMs: ECJ_PAGE_TIMEOUT,
  // One stored payload is one language variant of one decision, so a stored
  // manifestation maps back to exactly the row it was stored for.
  reparseStoredRaw: (stored) =>
    countKeywordChainReparse(reparseStoredRaw(stored)),

  /**
   * The publisher lists a date range independently of the crawl cursor, so
   * what a year contains is answerable without re-crawling it: enumerate the
   * year, key each variant the way the ingest would, and compare against what
   * is held.
   */
  reconciliation: {
    // The stable variant stays keyed by CELEX and language. A publisher
    // listing revision can change its manifestation set, ECLI, or date.
    revisionOf: ecjRevisionOf,
    deferredParts: true,
    revisionCompatibility: {
      previousRevisionOf: legacyEcjRevisionOf,
      comparableRevisionOf: (payload, stored) =>
        isRecord(stored) && Array.isArray(stored["manifestations"])
          ? ecjRevisionOf(payload)
          : legacyEcjRevisionOf(payload),
    },
    firstSlice: COURT_EPOCH_YEAR,
    sliceOf: ecjYearOf,
    nextSlice: ecjNextSlice,
    previousSlice: ecjPreviousSlice,
    tipWindowDays: ECJ_TIP_WINDOW_SLICES,
    listSlicePage: listEcjSlicePage,
    identityOfStoredListing: ecjIdentityOfStoredListing,
    buildDecision: buildEcjVariant,
    // Every row this source stores whole carries its document; the listing-only
    // row the crawl stores for a variant its hold gave up on is a failed read,
    // and counting it held would keep the walk from ever reading it again.
    heldRequiresDetail: true,
  },

  /**
   * Counts (CELEX, language) variants under the listing's own pattern and
   * language mapping, so the total is the exact universe this crawl can ever
   * store — not Cellar's whole case-law class, which includes works with no
   * XHTML manifestation.
   */
  async getTotalCount(signal) {
    try {
      const response = await readPublisher(SPARQL_URL, {
        fetchStage: "listing",
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        retryPolicy: "publisher-backoff",
        method: "POST",
        signal,
        timeoutMs: 60_000,
        headers: {
          Accept: "application/sparql-results+json",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": INGESTION_USER_AGENT,
        },
        body: new URLSearchParams({ query: ECJ_TOTAL_COUNT_QUERY }).toString(),
        refusalScope: "source",
      });
      const outcome =
        response.type === "present"
          ? await readPageResponseText(response.value, signal)
          : response;
      if (outcome.type !== "present") {
        return outcome.type === "unavailable" && outcome.cause.kind === "thrown"
          ? sourceTotalProbeFailed(
              errorTag(outcome.cause.error),
              outcome.cause.error,
            )
          : sourceTotalProbeFailed(
              SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS,
              unreadPublisherError({
                outcome,
                message: "Total request failed",
                adapterKey: ADAPTER_KEYS.EU_ECJ,
                cursor: null,
              }),
            );
      }
      const context = { adapterKey: ADAPTER_KEYS.EU_ECJ, cursor: null };
      const total = await settleCheckedPublisherPage(
        readPublisherTextPage<number>({
          ...context,
          ...outcome.value,
          refusalScope: "source",
          isEmpty: (sum) => sum === 0,
          inspect: (body) => inspectPublisherJson(body, sumEcjTotalCount),
        }),
        context,
        signal,
      );
      return total.isOk()
        ? sourceTotalRead(total.value)
        : sourceTotalProbeFailed(
            total.error.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
              ? SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS
              : SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
            total.error,
          );
    } catch (error) {
      return {
        type: "probe-failed",
        errorTag: errorTag(error),
        refusal: sourceTotalRefusalOf(error),
      };
    }
  },

  async fetchPage(cursor, config, signal, callbacks) {
    const held = await readPublisherHold("cellar-eu", {
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      cursor,
    });
    if (held.isErr()) {
      return held;
    }
    if (held.value !== null) {
      return Result.err(held.value);
    }
    const pageError = (cause: unknown): AdapterFetchError => {
      const error = adapterCatch(ADAPTER_KEYS.EU_ECJ, cursor)(cause);
      if (error instanceof PublisherRateLimitRefusalError) {
        return relayPublisherRateLimitRefusal(error, cursor);
      }
      return error;
    };
    // A null cursor starts 7 days back (used by health checks). Historical
    // backfill is triggered by setting the stored cursor to "1952-01-01".
    const position =
      cursor === null
        ? { date: addDays(toIsoDate(new Date()), -7), after: undefined }
        : parseEcjCrawlCursor(cursor);
    if (position === undefined) {
      return Result.err(
        new AdapterFetchError({
          message: `Invalid CJEU crawl cursor: ${cursor ?? ""}`,
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          cursor,
        }),
      );
    }
    const storedHold = orderedDocumentHoldState(config);
    const fetched = await Result.tryPromise({
      try: async () =>
        await crawlEcjPage({
          position,
          cursor,
          prior:
            storedHold?.origin === "reconciliation" ? undefined : storedHold,
          refreshPartRetries:
            typeof callbacks === "object"
              ? callbacks.refreshPartRetries
              : undefined,
          signal: signal ?? AbortSignal.timeout(ECJ_PAGE_TIMEOUT),
        }),
      catch: pageError,
    });
    return fetched.andThen((page) =>
      page.type === "page"
        ? Result.ok(page.page)
        : Result.err(pageError(page.error)),
    );
  },
});
