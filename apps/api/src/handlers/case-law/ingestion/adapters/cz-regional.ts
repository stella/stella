// parser-output-unchanged: [cz-regional] A missing linked text retains its document scope. Accepted documents are unchanged.
// parser-output-unchanged: Publisher holds affect request timing and refused reads only.
// parser-output-unchanged: [cz-regional] a failed source total keeps the refusal behind it; no decision it builds changes.
// parser-output-unchanged: [cz-regional] A row naming no court is decided by its document's court code; no stored row names none, so stored rows parse unchanged.
// parser-output-unchanged: Symbols only this file uses are no longer exported; parsed output is unchanged.
// parser-output-unchanged: Annual count validation and sequencing do not change document parsing.
// parser-output-unchanged: Transport status provenance changes failed count reads and preserves parsed decisions.
// parser-output-unchanged: [cz-regional] Empty-page refusal preserves accepted listing rows and documents.
// parser-output-unchanged: [cz-regional] extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: diagnostics and pure helper imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: Map and own-property refactor preserves identical runtime output
// parser-output-unchanged: source-fields-cz: Inventory-only target changes leave parsed decisions unchanged.
// parser-output-unchanged: [cz-regional] recapture upgrades a document-only stored payload to the crawl's envelope; crawl and replay build decisions as before.
// parser-output-unchanged: source-exclusion-contract: Publisher schemas, raw retention and coverage checks do not change parsed decision projections.
// parser-output-unchanged: a page states whether the publisher was asked; parsed decision output is unchanged.
// parser-output-unchanged: imports ingestion bindings directly from their existing owner.
// parser-output-unchanged: cursor counters are validated before fetching; decision parsing is unchanged.
// parser-output-unchanged: array partitions and retry arithmetic use shared owners with identical boundaries and delays; parsed content is unchanged.
// parser-output-unchanged: fetch-stage telemetry and document-stage metadata only; parser decision fields are unchanged.
// parser-output-unchanged: Reconciliation revision projections classify listing inputs without changing parsed decision output.
// parser-output-unchanged: [cz-regional] rawHash comes from the sourceFingerprint owner, equal to the previous envelope hash for a source that stores no objects.
// parser-output-unchanged: [cz-regional] ministry listings are excluded with a reason and a failed document read is held as a typed unread row; documents parse as before.
import { panic, Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  PUBLISHER_METADATA_CONFLICTS_KEY,
  type PublisherMetadataConflict,
} from "@stll/api-contract/case-law-publisher-metadata-conflicts";
import { createCalendarDaySliceWalk } from "@stll/case-law-adapters/calendar-day-slice-walk";
import { buildPlainTextItem } from "@stll/case-law-adapters/item-build";
import {
  PublisherPageError,
  readPublisherTextPage,
  settleCheckedPublisherPage,
  validateLivePublisherPage,
} from "@stll/case-law-adapters/publisher-page";
import {
  publisherReadStatusError,
  readCheckedDocumentText,
  readPageResponseText,
  readPublisher,
  unreadPublisherError,
} from "@stll/case-law-adapters/publisher-read";
import {
  adapterCatch,
  isArrayOf,
  isNullishArrayOf,
  isNullishNumber,
  isNullishString,
  isNullishValue,
  isTimeoutError,
  toOptionalValue,
} from "@stll/case-law-adapters/utils";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  ADAPTER_TIMEOUT,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import { splitCaseReference } from "@stll/case-law-ingestion-core/case-number";
import {
  czCourtFromEcli,
  czCourtOfCode,
} from "@stll/case-law-ingestion-core/cz-ecli-courts";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  decodeSourceRawEnvelope,
  EMPTY_AST,
  encodeSourceRawEnvelope,
  excludedSourceSurface,
  isPersistableSourceDocumentId,
  LISTING_EXCLUSION_EVIDENCE,
  LISTING_EXCLUSION_REASON,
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
  DecisionJudgeInput,
  EmptyAst,
  ExcludedListedItem,
  IngestionResult,
  ListingExclusion,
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
  UnkeyableEvidence,
  UnreadListedItem,
  UnreadOutcome,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  ITEM_BUILD_FAILURE_KIND,
  type ItemBuildFailure,
  itemBuildFailureOf,
  ListingItemError,
  type ReconciliationSliceBounds,
} from "@stll/case-law-ingestion-core/item-build-failure";
import { DECISION_JUDGE_ROLE } from "@stll/case-law-ingestion-core/judges-consts";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import { parseRegionalDecision } from "@stll/case-law-parsers/cz-regional";
import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { classifyFailure } from "@stll/errors";
// parser-output-unchanged: imports the document AST from its package owner
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { readCappedBytes } from "@stll/skills/streaming";
import { Temporal } from "@stll/time";

import { czRegionalPublisherMetadataConflicts } from "@/api/handlers/case-law/ingestion/adapters/cz-regional-metadata-conflicts";
import { stripAcademicTitles } from "@/api/handlers/case-law/judges/judge-name";
// parser-output-unchanged: Census court evidence is carried beside listing identity and payload; parsed decisions and persisted reconciliation keys are unchanged.
import { observedCensusCourt } from "@/api/lib/case-law/census-listing-identity";
import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { INGESTION_USER_AGENT } from "@/api/lib/case-law/ingestion-user-agent";
import { addUtcDays } from "@/api/lib/dates";
import {
  READ_OUTCOME_METADATA_KEY,
  type ReadOutcome,
  readPresent,
  readUnavailable,
  type ReadUnavailableCause,
  type StoredReadOutcome,
  storedReadUnavailable,
} from "@/api/lib/errors/read-outcome";
import {
  AdapterFetchError,
  FetchBoundaryError,
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import type { UnpersistableDecisionField } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import { restrictCzRegionalFinaldocUrl } from "@/api/lib/legal-search/cz-regional-finaldoc-url";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

/**
 * Czech Regional Courts adapter.
 *
 * Fetches decisions from the rozhodnuti.justice.cz open data
 * JSON API. The API uses a hierarchical date structure:
 *
 *   /api/opendata/{year}/{month}/{day}?page={n}
 *
 * Each day may contain multiple pages (100 items/page).
 * Fulltext is not inline; a separate /api/finaldoc/{uuid}
 * endpoint provides the full document.
 *
 * Cursor format: "YYYY-MM-DD:page" (e.g. "2026-03-01:0").
 * Pages are 0-indexed. A null cursor starts from 30 days ago.
 */

const MAX_FINALDOC_RESPONSE_BYTES = 20 * 1024 * 1024;

/** Graded by the error's own class: a row the adapter refuses is no outage. */
const observeItemBuildFailure = (error: object, documentId?: string): void => {
  getIngestionDiagnosticsSink().observeFailure(error, {
    event: "case_law.ingestion.item_build_failed",
    ctx: {
      adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
      ...(documentId === undefined ? {} : { documentId }),
    },
  });
};

const BASE_URL = "https://rozhodnuti.justice.cz/api";

/** The only language this source publishes; half of the fallback identity. */
export const CZ_REGIONAL_LANGUAGE = "cs";

/** First day of the publisher's open-data feed. */
export const CZ_REGIONAL_FEED_START =
  ADAPTER_MANIFESTS[ADAPTER_KEYS.CZ_REGIONAL].dateRange.fromInclusive;

/**
 * Days near the tip that the reconciliation re-walks on a fast cadence. The
 * publisher backfills a day after first listing it, so a day walked the hour
 * it opened is not final; a fortnight is long enough for those late arrivals
 * and short enough that the fast lane stays a fixed, small amount of work.
 */
const CZ_REGIONAL_TIP_WINDOW_DAYS = 14;

/**
 * Concurrent finaldoc fetches per page. The court server
 * returns 429 when overloaded (handled with a 2s backoff),
 * so we can safely push higher concurrency and self-correct.
 */
const FINALDOC_CONCURRENCY = 15;

/**
 * The page's own read budget, started when the page is entered.
 *
 * It ends 15 s before the pipeline's page signal (`pageTimeoutMs`, 100 s).
 * When it passes, the listing request, a publisher-slot wait and every
 * document read in flight are aborted; the rows not yet read are assembled
 * listing-only without a request, which takes a fraction of the margin, and
 * the page returns with the cursor past them.
 */
const CZ_REGIONAL_PAGE_READ_BUDGET_MS = 85_000;

const arrayOrEmpty = <T>(value: T[] | null | undefined): T[] => {
  if (value === undefined || value === null) {
    return [];
  }
  return value;
};
const LIST_FETCH_RETRIES = 2;
const LIST_FETCH_RETRY_DELAY_MS = 5000;

/** The envelope part each response this source serves is kept as. */
const RAW_PART = {
  LISTING: "listing",
  DOCUMENT: "document",
  CHAIN: "chain",
} as const;

/**
 * The stored envelope with the chain part added, which is the only change the
 * chain pass makes to a payload it did not build.
 *
 * Here rather than in the pass because the part name is this adapter's, and
 * because the enrolled fixture builds its row through the same call: the
 * `chain` part reaches a stored envelope this way and no other, so evidence
 * that the part is recorded comes through the assembly the pass uses rather
 * than through a payload written by hand.
 */
export const czRegionalEnvelopeWithChain = (
  parts: SourceRawParts,
  chainRaw: string,
): string => encodeSourceRawEnvelope({ ...parts, [RAW_PART.CHAIN]: chainRaw });

/**
 * Whether the chain has been read for a row, stated on the row itself.
 *
 * Selectable, because it is what the chain pass walks: a row nothing has
 * asked about carries no such key, and one the publisher answered for carries
 * the list it answered with — empty where nothing affects the decision.
 */
export const CZ_REGIONAL_AFFECTING_DOCS_METADATA_KEY = "affectingDocs";

/**
 * What the publisher prints in `soud` for a record no court decided, and the
 * court code the document payload carries for the same record.
 *
 * The feed mixes the ministry's own administrative decisions — insolvency
 * administrator licences and the like — in with the court decisions, and
 * states both markers on them. They are not court decisions and their
 * identifier is not an ECLI, so they are refused at the boundary rather than
 * stored as a court's judgment.
 */
const COURT_NOT_STATED = "(nezadán)";
const COURT_CODE_NONE = "NONE";

/**
 * The Ministry of Justice's own decisions, under both spellings the API uses:
 * it states `MINISTERY_OF_JUSTICE_*` and `MINISTRY_OF_JUSTICE_*` alike, so
 * each instrument is named once and keyed under both.
 */
const ministryOfJusticeMembers = (
  czechByInstrument: Readonly<Record<string, string>>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(czechByInstrument).flatMap(([instrument, czech]) => [
      [`MINISTRY_OF_JUSTICE_${instrument}`, czech],
      [`MINISTERY_OF_JUSTICE_${instrument}`, czech],
    ]),
  );

/**
 * The decision types this API accepts, in the publisher's own Czech.
 *
 * `ORDER_T` is the value the API answers to; a plain `ORDER` is rejected with
 * HTTP 400, so the entry that once mapped it never fired and its documents
 * were stored under the enum member lowercased. The type is what the local
 * heading is synthesized from, so the mapping is the whole difference between
 * a document that opens with its own title and one that does not.
 *
 * Read through {@link mapDecisionType}, which reports a member this map has
 * never seen instead of lowercasing it into the corpus unnoticed.
 */
const DECISION_TYPE_MAP: Readonly<Record<string, string>> = {
  JUDGEMENT: "rozsudek",
  RESOLUTION: "usnesení",
  ORDER_T: "trestní příkaz",
  ...ministryOfJusticeMembers({
    DECISION: "rozhodnutí ministerstva spravedlnosti",
    ORDER: "příkaz ministerstva spravedlnosti",
    RESOLUTION: "usnesení ministerstva spravedlnosti",
  }),
};

/** The member the API states for a document whose type it did not record. */
const DECISION_TYPE_NOT_STATED = "NONE";

const mapDecisionType = (
  type: string | undefined,
  caseNumber: string,
): string | undefined => {
  if (!type || type === DECISION_TYPE_NOT_STATED) {
    return undefined;
  }
  const mapped = Object.hasOwn(DECISION_TYPE_MAP, type)
    ? DECISION_TYPE_MAP[type]
    : undefined;
  if (mapped !== undefined) {
    return mapped;
  }
  // A member nothing maps reaches the corpus as the enum lowercased, which no
  // reader and no heading lookup recognises. The row is still worth storing,
  // so the miss is reported rather than dropped.
  getIngestionDiagnosticsSink().warn(
    "case_law.ingestion.decision_type_unmapped",
    {
      adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
      caseNumber,
      decisionTypeRaw: type,
    },
  );
  return type.toLowerCase();
};

/** Shape of a single item in the paginated day response. */
export type CzRegionalApiItem = {
  jednaciCislo?: string | null;
  ecli?: string | null;
  soud?: string | null;
  autor?: string | null;
  predmetRizeni?: string | null;
  datumVydani?: string | null;
  datumZverejneni?: string | null;
  klicovaSlova?: string[] | null;
  zminenaUstanoveni?: string[] | null;
  odkaz?: string | null;
};

/** Paginated response from /api/opendata/{y}/{m}/{d}. */
type CzRegionalPageResponse = {
  items: unknown[];
  totalPages: number;
  pageNumber?: number | null;
};

/** Paragraph shape within finaldoc structured sections. */
type FinaldocParagraph = {
  texts: { text: string; anonStyle: string }[];
  styleLocalId: number;
  tableCellInfo: unknown;
};

/** Style definition within finaldoc. */
type FinaldocStyle = {
  localId: number;
  alignment: string;
  hasSpaceBefore: boolean;
  hasSpaceAfter: boolean;
  bold: boolean;
  italic: boolean;
};

/**
 * The docket as the publisher decomposes it: the registry letter is the
 * agenda (`C` civil, `T` criminal, `Co` civil appeal, …) and the page number
 * is the sheet the listing appends to the printed reference.
 */
type FinaldocCaseNumber = {
  senate?: number | null;
  registry?: string | null;
  index?: number | null;
  year?: number | null;
  pageNumber?: number | null;
};

/**
 * One edge of the publisher's own decision graph: what this decision did to
 * an earlier one (`affectedDocs`, inside the document payload) or what a later
 * one did to it (the chain endpoint, which also states the counterpart's id).
 */
type FinaldocRelation = {
  uuid?: string | null;
  caseNumber?: FinaldocCaseNumber | null;
  courtCode?: string | null;
  affectedDate?: string | null;
  affectedTypes?: string[] | null;
  url?: string | null;
};

/** Response shape from /api/finaldoc/{uuid}. */
type CzRegionalFinaldoc = {
  uuid?: string | null;
  verdictText?: string | null;
  justificationText?: string | null;
  header?: FinaldocParagraph[] | null;
  verdict?: FinaldocParagraph[] | null;
  justification?: FinaldocParagraph[] | null;
  information?: FinaldocParagraph[] | null;
  styles?: FinaldocStyle[] | null;
  metadata?: {
    type?: string | null;
    ecli?: string | null;
    publishedAt?: string | null;
    decisionAt?: string | null;
    caseNumber?: FinaldocCaseNumber | null;
    solver?: unknown;
    courtCode?: unknown;
    caseResultType?: string | string[] | null;
    caseSubject?: string | null;
    specialType?: string[] | null;
    affectedDocs?: unknown;
    regulations?: unknown[] | null;
    flags?: string[] | null;
  } | null;
};

const isOptionalStringArray = (
  value: unknown,
): value is string[] | null | undefined =>
  value === undefined ||
  value === null ||
  isArrayOf(value, (item): item is string => typeof item === "string");

const isFinaldocText = (
  value: unknown,
): value is { text: string; anonStyle: string } =>
  isRecord(value) &&
  typeof value["text"] === "string" &&
  typeof value["anonStyle"] === "string";

const isFinaldocParagraph = (value: unknown): value is FinaldocParagraph =>
  isRecord(value) &&
  isArrayOf(value["texts"], isFinaldocText) &&
  typeof value["styleLocalId"] === "number" &&
  "tableCellInfo" in value;

/**
 * One entry of the chain endpoint's array.
 *
 * Lenient like the document validator above and for the same reason: an entry
 * whose shape drifted is still stored verbatim as the `chain` part, so the
 * envelope is what protects the fields, not this guard.
 */
const isFinaldocRelation = (value: unknown): value is FinaldocRelation =>
  isRecord(value) && isNullishString(value["uuid"]);

const isFinaldocStyle = (value: unknown): value is FinaldocStyle =>
  isRecord(value) &&
  typeof value["localId"] === "number" &&
  typeof value["alignment"] === "string" &&
  typeof value["hasSpaceBefore"] === "boolean" &&
  typeof value["hasSpaceAfter"] === "boolean" &&
  typeof value["bold"] === "boolean" &&
  typeof value["italic"] === "boolean";

/**
 * Metadata validation is intentionally lenient: the court API
 * evolves field types without notice (solver: string -> object,
 * caseResultType: string -> string[], regulations: string[] ->
 * object[]). Since metadata lands in an untyped JSONB column,
 * we only require it to be a record and check `type` (needed
 * for decision type mapping). The three keys a row is built from
 * (`solver`, `courtCode`, `affectedDocs`) are `unknown` on the type and read
 * only through {@link solverJudges}, {@link isCourtDocument} and
 * {@link relatedCaseNumbersOf}.
 */
const isCzRegionalMetadata = (
  value: unknown,
): value is NonNullable<CzRegionalFinaldoc["metadata"]> =>
  isRecord(value) && isNullishString(value["type"]);

const isCzRegionalFinaldoc = (value: unknown): value is CzRegionalFinaldoc =>
  isRecord(value) &&
  isNullishString(value["uuid"]) &&
  isNullishString(value["verdictText"]) &&
  isNullishString(value["justificationText"]) &&
  isNullishArrayOf(value["header"], isFinaldocParagraph) &&
  isNullishArrayOf(value["verdict"], isFinaldocParagraph) &&
  isNullishArrayOf(value["justification"], isFinaldocParagraph) &&
  isNullishArrayOf(value["information"], isFinaldocParagraph) &&
  isNullishArrayOf(value["styles"], isFinaldocStyle) &&
  isNullishValue(value["metadata"], isCzRegionalMetadata);

export const isCzRegionalApiItem = (
  value: unknown,
): value is CzRegionalApiItem =>
  isRecord(value) &&
  isNullishString(value["jednaciCislo"]) &&
  isNullishString(value["ecli"]) &&
  isNullishString(value["soud"]) &&
  isNullishString(value["autor"]) &&
  isNullishString(value["predmetRizeni"]) &&
  isNullishString(value["datumVydani"]) &&
  isNullishString(value["datumZverejneni"]) &&
  isOptionalStringArray(value["klicovaSlova"]) &&
  isOptionalStringArray(value["zminenaUstanoveni"]) &&
  isNullishString(value["odkaz"]);

const isCzRegionalPageResponse = (
  value: unknown,
): value is CzRegionalPageResponse =>
  isRecord(value) &&
  Array.isArray(value["items"]) &&
  Number.isInteger(value["totalPages"]) &&
  typeof value["totalPages"] === "number" &&
  value["totalPages"] >= 0 &&
  isNullishNumber(value["pageNumber"]);

type CzRegionalPageRead =
  | { type: "present"; page: CzRegionalPageResponse }
  | { type: "absent" }
  | { type: "unavailable"; error: AdapterFetchError };

const readCzRegionalPage = async (
  read: ReadOutcome<Response>,
  cursor: string | null,
): Promise<CzRegionalPageRead> => {
  switch (read.type) {
    case "present":
      break;
    case "absent":
      return { type: "absent" };
    case "refused":
    case "unavailable":
      return {
        type: "unavailable",
        error: unreadPublisherError({
          outcome: read,
          message: "CZ Regional API error",
          adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
          cursor,
        }),
      };
    default:
      read satisfies never;
      return panic(`Unhandled regional page read: ${String(read)}`);
  }
  const response = read.value;
  const validatedPage = await validateLivePublisherPage({
    body: await response.text(),
    headers: response.headers,
    adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
    cursor,
    isEmpty: (value) =>
      isCzRegionalPageResponse(value) && value.items.length === 0,
    expectation: { kind: "json", minBytes: 2, shape: isCzRegionalPageResponse },
  });
  if (validatedPage.isErr()) {
    return { type: "unavailable", error: validatedPage.error };
  }
  const page = validatedPage.value;
  if (!isCzRegionalPageResponse(page)) {
    return {
      type: "unavailable",
      error: new AdapterFetchError({
        message: "CZ Regional API returned an invalid payload",
        adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
        cursor,
      }),
    };
  }
  return { type: "present", page };
};

/** Identity fields are read independently of optional metadata validation. */
const czRegionalIdentityItem = (raw: unknown): CzRegionalApiItem | null => {
  if (!isRecord(raw)) {
    return null;
  }
  const jednaciCislo = raw["jednaciCislo"];
  const soud = raw["soud"];
  if (typeof jednaciCislo !== "string" || typeof soud !== "string") {
    return null;
  }
  return {
    jednaciCislo,
    soud,
    ...(typeof raw["odkaz"] === "string" ? { odkaz: raw["odkaz"] } : {}),
    // The docket's registry spelling comes from the row's ECLI, so the
    // identity reads it too and keys the row by the same docket.
    ...(typeof raw["ecli"] === "string" ? { ecli: raw["ecli"] } : {}),
  };
};

/** `16 CO 179/2022`: senate, registry, number and year of a regional docket. */
const REGIONAL_DOCKET =
  /^(?<senate>\d+) (?<registry>\p{L}+) (?<number>\d+)\/(?<year>\d{4})$/u;

/**
 * The docket and sheet of a listing row, the registry spelled as the court
 * spells it. The listing prints the registry in capitals (`16 CO 179/2022`)
 * while the court's own ECLI keeps its spelling (`…:16.Co.179.2022.1`), and
 * the same court's rows otherwise read both ways. The ECLI's spelling is
 * taken only when its senate, number and year are this docket's, so an ECLI
 * filed against another decision never renames the docket. The listing row
 * and its identity both read through here, so a row is keyed by the docket it
 * is stored under.
 */
export const czRegionalCaseNumberOf = (
  item: Pick<CzRegionalApiItem, "ecli"> & { jednaciCislo: string },
): { caseNumber: string; sheetNumber: string | undefined } => {
  const reference = splitCaseReference(item.jednaciCislo);
  const docket = REGIONAL_DOCKET.exec(reference.caseNumber)?.groups;
  const senate = docket?.["senate"];
  const printedRegistry = docket?.["registry"];
  const number = docket?.["number"];
  const year = docket?.["year"];
  // ECLI:CZ:KSOS:2022:16.Co.179.2022.1: the fifth part names the docket.
  const ecliDocket = toOptionalValue(item.ecli)?.split(":").at(4);
  if (ecliDocket === undefined) {
    return reference;
  }
  const [ecliSenate, ecliRegistry, ecliNumber, ecliYear] =
    ecliDocket.split(".");
  if (
    senate === undefined ||
    printedRegistry === undefined ||
    number === undefined ||
    year === undefined ||
    ecliRegistry === undefined ||
    ecliSenate !== senate ||
    ecliNumber !== number ||
    ecliYear !== year ||
    ecliRegistry.toLocaleLowerCase("cs") !==
      printedRegistry.toLocaleLowerCase("cs")
  ) {
    return reference;
  }
  return {
    ...reference,
    caseNumber: `${senate} ${ecliRegistry} ${number}/${year}`,
  };
};

type CzRegionalListingRead =
  | { type: "present"; item: CzRegionalApiItem }
  | { type: "unidentifiable" }
  | { type: "unavailable"; item: CzRegionalApiItem; raw: unknown };

const readCzRegionalListingItem = (raw: unknown): CzRegionalListingRead => {
  if (isCzRegionalApiItem(raw)) {
    return { type: "present", item: raw };
  }
  const item = czRegionalIdentityItem(raw);
  return item === null ||
    czRegionalListingIdentity(item).type === "unidentifiable"
    ? { type: "unidentifiable" }
    : { type: "unavailable", item, raw };
};

type CzRegionalListingItem = { item: CzRegionalApiItem; raw: unknown };

/**
 * One listing page's members: the rows to build, and the members that cannot
 * be read at all. A member whose shape drifted but whose identity reads is
 * built listing-only, so it is held and only reported.
 */
const readCzRegionalListingItems = (rows: unknown[], slice: string) => {
  const items: CzRegionalListingItem[] = [];
  const failures: ItemBuildFailure[] = [];
  for (const row of rows) {
    const read = readCzRegionalListingItem(row);
    switch (read.type) {
      case "present":
        items.push({ item: read.item, raw: row });
        break;
      case "unavailable":
        observeItemBuildFailure(
          new ListingItemError({
            adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
            kind: ITEM_BUILD_FAILURE_KIND.LISTING_INVALID,
            message: "Listing member does not match the published shape",
          }),
          read.item.jednaciCislo ?? undefined,
        );
        items.push({ item: read.item, raw: read.raw });
        break;
      case "unidentifiable": {
        const error = new ListingItemError({
          adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
          kind: ITEM_BUILD_FAILURE_KIND.LISTING_INVALID,
          message: "Invalid listing member",
        });
        observeItemBuildFailure(error);
        failures.push(
          itemBuildFailureOf(error, null, { fromSlice: slice, toSlice: slice }),
        );
        break;
      }
      default:
        read satisfies never;
        panic("Unhandled regional listing read");
    }
  }
  return { items, failures };
};

/**
 * One decision's document payload, as served and as read.
 *
 * The bytes are kept whatever the validator makes of them: a shape this
 * adapter no longer recognises is still the publisher's own statement about
 * the decision, and storing it is what makes the next parser free.
 */
type CzRegionalDocumentPayload = {
  raw: string;
  parsed: CzRegionalFinaldoc | null;
};

/** The chain payload for one decision, as served and as read. */
type CzRegionalChainPayload = {
  raw: string;
  entries: readonly FinaldocRelation[];
};

const parsedJson = (raw: string): unknown =>
  Result.try({
    try: (): unknown => JSON.parse(raw),
    catch: () => null,
  }).unwrapOr(null);

/**
 * A document response as the part the assembler takes.
 *
 * The bytes and the validated shape travel together, and a payload the
 * validator rejects still becomes a part: the response is the publisher's
 * statement about the decision whatever this adapter can read of it.
 */
export const readCzRegionalDocument = (
  raw: string,
): CzRegionalDocumentPayload => {
  const parsed = parsedJson(raw);
  return { raw, parsed: isCzRegionalFinaldoc(parsed) ? parsed : null };
};

/** A chain response as its part, or null where it is not the array served. */
export const readCzRegionalChain = (
  raw: string,
): CzRegionalChainPayload | null => {
  const parsed = parsedJson(raw);
  return isUnknownArray(parsed)
    ? { raw, entries: parsed.filter(isFinaldocRelation) }
    : null;
};

/** A document request or body read that failed. */
const FINALDOC_SHAPE_FIELDS = [
  "uuid",
  "verdictText",
  "justificationText",
  "header",
  "verdict",
  "justification",
  "information",
  "styles",
  "metadata",
] as const;

const hasFinaldocText = (doc: CzRegionalFinaldoc): boolean =>
  [doc.verdictText, doc.justificationText].some(
    (part) => (part?.trim().length ?? 0) > 0,
  ) ||
  [doc.header, doc.verdict, doc.justification, doc.information].some(
    (section) =>
      section?.some(({ texts }) =>
        texts.some(({ text }) => text.trim().length > 0),
      ) === true,
  );

/**
 * Whether a failed finaldoc read earns its one retry: the publisher answered
 * with a 5xx or did not answer in time.
 */
const isRetryableFinaldocRead = (read: ReadOutcome<Response>): boolean => {
  if (read.type !== "unavailable") {
    return false;
  }
  switch (read.cause.kind) {
    case "status":
      return read.cause.status >= 500;
    case "thrown":
      return isTimeoutError(read.cause.error);
    case "no-content":
    case "empty-body":
    case "too-large":
      return false;
    default:
      read.cause satisfies never;
      return panic(`Unhandled read failure: ${String(read.cause)}`);
  }
};

/** One finaldoc request, retried once where the publisher failed to answer. */
const retryFinaldocRead = async (
  read: () => Promise<ReadOutcome<Response>>,
): Promise<ReadOutcome<Response>> => {
  const first = await read();
  if (!isRetryableFinaldocRead(first)) {
    return first;
  }
  getIngestionDiagnosticsSink().warn("case_law.ingestion.fetch_retry", {
    adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
    attempt: 1,
    maxRetries: 1,
  });
  await Bun.sleep(
    backoffDelay(0, {
      baseMs: 1000,
      maxMs: 30_000,
      jitter: { type: "additive", random: Math.random(), rangeMs: 1000 },
    }),
  );
  return await read();
};

/**
 * What one finaldoc read established. `link-rejected` is a link outside the
 * publisher's document path, which is never requested.
 */
type CzRegionalFinaldocRead =
  ReadOutcome<CzRegionalDocumentPayload> | { readonly type: "link-rejected" };

/**
 * Fetch the document payload from /api/finaldoc/{uuid}.
 *
 * Keeps a valid response's original bytes. Only a 404 or 410 states that the
 * publisher holds no document; a request or body read that failed is
 * unavailable, never a document. An invalid page fails as a typed page error
 * instead of being stored as a document.
 */
const fetchFinaldoc = async (
  docUrl: string,
  caseNumber: string,
  signal?: AbortSignal,
): Promise<CzRegionalFinaldocRead> => {
  const target = restrictCzRegionalFinaldocUrl(docUrl);
  if (target === null) {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.outbound_url_rejected",
      {
        adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
        caseNumber,
      },
    );
    return { type: "link-rejected" };
  }

  const read = await retryFinaldocRead(
    async () =>
      await readPublisher(target.toString(), {
        fetchStage: "document",
        adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
        signal,
        headers: {
          Accept: "application/json",
          "User-Agent": INGESTION_USER_AGENT,
        },
        redirect: "error",
        timeoutMs: ADAPTER_TIMEOUT.REQUEST,
        refusalScope: "document",
      }),
  );
  if (read.type !== "present") {
    return read;
  }
  const { body, headers } = read.value;
  const bytes = await Result.tryPromise({
    try: async () =>
      body === null
        ? new Uint8Array()
        : await readCappedBytes(body, MAX_FINALDOC_RESPONSE_BYTES),
    catch: (error: unknown) => error,
  });
  if (Result.isError(bytes)) {
    // The caller's cancellation ends the page.
    if (signal?.aborted) {
      throw bytes.error;
    }
    return readUnavailable({ kind: "thrown", error: bytes.error });
  }
  if (bytes.value === null) {
    return readUnavailable({
      kind: "too-large",
      maxBytes: MAX_FINALDOC_RESPONSE_BYTES,
    });
  }
  const raw = new TextDecoder().decode(bytes.value);
  const validatedPage = await validateLivePublisherPage({
    body: raw,
    headers,
    adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
    cursor: null,
    refusalScope: "document",
    isEmpty: (value) => isCzRegionalFinaldoc(value) && !hasFinaldocText(value),
    expectation: {
      kind: "json",
      minBytes: 2,
      shape: (value) =>
        isCzRegionalFinaldoc(value) &&
        FINALDOC_SHAPE_FIELDS.some((field) => Object.hasOwn(value, field)),
    },
  });
  if (validatedPage.isErr()) {
    throw validatedPage.error;
  }
  return readPresent(readCzRegionalDocument(raw));
};

/**
 * Fetch the documents that later affected this one, from
 * `/api/finalDocChain/affectingDocs/{uuid}`.
 *
 * The inverse of the document payload's own `affectedDocs`, and the only
 * surface that states the counterpart's publisher id, so the graph resolves
 * without matching court and docket text. It costs one request per decision,
 * which is why the crawl does not make it: the chain pass in
 * `cz-regional-chain-backfill.ts` spends that budget under an operator and
 * writes the part onto rows already held.
 *
 * A payload that is not the list the publisher serves is unavailable, never
 * an empty chain.
 */
export const fetchCzRegionalAffectingDocs = async (
  sourceDocumentId: string,
  signal?: AbortSignal,
): Promise<ReadOutcome<CzRegionalChainPayload>> => {
  const read = await readCheckedDocumentText(
    await readPublisher(
      `${BASE_URL}/finalDocChain/affectingDocs/${encodeURIComponent(sourceDocumentId)}`,
      {
        fetchStage: "document",
        adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
        signal,
        headers: {
          Accept: "application/json",
          "User-Agent": INGESTION_USER_AGENT,
        },
        timeoutMs: ADAPTER_TIMEOUT.REQUEST,
        refusalScope: "part",
      },
    ),
    {
      adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
      signal,
      refusalScope: "part",
      inspect: (body) =>
        readCzRegionalChain(body) === null
          ? Result.err({ type: "expected-content-missing" })
          : Result.ok(body),
    },
  );
  if (read.type !== "present") {
    return read;
  }
  const chain = readCzRegionalChain(read.value);
  return chain === null
    ? readUnavailable({
        kind: "thrown",
        error: new AdapterFetchError({
          message: "CZ Regional document chain is not a list",
          adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
          cursor: null,
        }),
      })
    : readPresent(chain);
};

/**
 * The docket as the publisher prints it, rebuilt from the parts it states.
 *
 * A relation names the counterpart by its parts alone and a citation names a
 * docket, so the edge is unusable until the two are spelled the same way. The
 * sheet number is deliberately left off: it identifies a page of the file,
 * not the decision.
 */
const formatCaseNumberParts = (parts: unknown): string | undefined => {
  if (!isRecord(parts)) {
    return undefined;
  }
  const { senate, registry, index, year } = parts;
  if (
    typeof senate !== "number" ||
    typeof index !== "number" ||
    typeof year !== "number" ||
    typeof registry !== "string" ||
    registry.length === 0
  ) {
    return undefined;
  }
  return `${senate} ${registry} ${index}/${year}`;
};

/**
 * The judge this source names, as one rapporteur.
 *
 * The publisher states exactly one person per decision and publishes no
 * separate opinions, so `dissenting` is unreachable here. The Czech word it
 * prints beside the name — `samosoudkyně` for a judge sitting alone,
 * `předsedkyně senátu` for a panel chair — says how that one judge sat, not
 * that a second bench role exists, so it stays on `metadata.solver` with the
 * rest of the verbatim blob rather than becoming a role of its own.
 */
const solverJudges = (solver: unknown): readonly DecisionJudgeInput[] => {
  const printed = solverNameAsPrinted(solver);
  return printed.length === 0
    ? []
    : [{ role: DECISION_JUDGE_ROLE.RAPPORTEUR, nameAsPrinted: printed }];
};

/** The name parts of a structured solver that make up the printed name. */
const SOLVER_NAME_PARTS = ["firstName", "lastName"] as const;

/**
 * The solver as a flat string (the older shape) or as a record of name parts.
 * A part the publisher sends as `null` is one it leaves empty; any other
 * shape is refused as the field it is, rather than left to a `.trim()` that
 * throws a bare `TypeError`.
 */
const solverNameAsPrinted = (solver: unknown): string => {
  if (typeof solver === "string") {
    return stripAcademicTitles(solver);
  }
  if (!isRecord(solver)) {
    return refuseMetadata("solver");
  }
  return SOLVER_NAME_PARTS.flatMap((key) => {
    const part = solver[key];
    if (part === undefined || part === null) {
      return [];
    }
    if (typeof part !== "string") {
      return refuseMetadata("solver");
    }
    return part.trim().length === 0 ? [] : [part];
  }).join(" ");
};

/** The same judge as the listing row pre-joins them, titles and all. */
const listingJudges = (
  author: string | undefined,
): readonly DecisionJudgeInput[] => {
  const printed = author === undefined ? "" : stripAcademicTitles(author);
  return printed.length === 0
    ? []
    : [{ role: DECISION_JUDGE_ROLE.RAPPORTEUR, nameAsPrinted: printed }];
};

/**
 * A row that may be a record no court decided: no court stated, and no ECLI,
 * which only a court's decision carries. Its document decides
 * ({@link czRegionalRowCourt}). A row stating an ECLI without its court is a
 * court decision missing a field; it stays an unkeyable row, visible as a
 * failure.
 */
const isMinistryListing = (item: CzRegionalApiItem): boolean =>
  courtNotStated(item) && !(item.ecli?.trim().startsWith("ECLI:") ?? false);

const courtNotStated = (item: CzRegionalApiItem): boolean =>
  item.soud?.trim() === COURT_NOT_STATED;

/**
 * Whether the publisher states a court decided this record.
 *
 * The feed carries the ministry's own administrative decisions beside the
 * courts', marked by a court field reading "not entered" and, in the document
 * payload, a court code of `NONE`. Their identifier is a ministry reference
 * rather than an ECLI, so storing one makes a case-law row whose court is a
 * placeholder and whose ECLI is not one. They are kept out of the corpus once
 * their document confirms it, keyed on their publisher document id, so each
 * is retired with its reason and evidence and the slice accounts for it.
 */
const isCourtListing = (item: CzRegionalApiItem): boolean =>
  Boolean(item.soud) && !courtNotStated(item);

const isCourtDocument = (doc: CzRegionalFinaldoc | null): boolean => {
  const courtCode = doc?.metadata?.courtCode;
  if (courtCode === undefined || courtCode === null) {
    return true;
  }
  // A code that is not a string cannot say whether a court decided the
  // record, so the row is refused rather than stored as a court's.
  return typeof courtCode === "string"
    ? courtCode.trim() !== COURT_CODE_NONE
    : refuseMetadata("courtCode");
};

/**
 * The publisher's own outgoing edges, spelled as dockets. `null` states no
 * edges, and a relation with a `null` case number cites nothing; a list
 * holding anything but relation records, or a case number that does not spell
 * a docket, is refused rather than dropped.
 */
const relatedCaseNumbersOf = (affectedDocs: unknown): string[] => {
  if (affectedDocs === undefined || affectedDocs === null) {
    return [];
  }
  if (!isUnknownArray(affectedDocs)) {
    return refuseMetadata("affectedDocs");
  }
  return affectedDocs.flatMap((relation) => {
    if (!isRecord(relation)) {
      return refuseMetadata("affectedDocs");
    }
    const caseNumber = relation["caseNumber"];
    if (caseNumber === undefined || caseNumber === null) {
      return [];
    }
    return [
      formatCaseNumberParts(caseNumber) ?? refuseMetadata("affectedDocs"),
    ];
  });
};

/** The field each document metadata key a row is built from is refused as. */
const CHECKED_METADATA_FIELDS = {
  solver: UNPERSISTABLE_DECISION_FIELDS.JUDGE_NAME,
  courtCode: UNPERSISTABLE_DECISION_FIELDS.COURT_CODE,
  affectedDocs: UNPERSISTABLE_DECISION_FIELDS.PUBLISHER_CITATIONS,
} as const satisfies Record<string, UnpersistableDecisionField>;

/**
 * Refuse a document metadata key the row is built from. The one throw site
 * for these refusals: adapters throw the tagged error and the pipeline
 * classifies it by field.
 */
const refuseMetadata = (key: keyof typeof CHECKED_METADATA_FIELDS): never => {
  throw new UnpersistableDecisionFieldError({
    message: `CZ regional metadata.${key} is not in a shape the publisher states`,
    field: CHECKED_METADATA_FIELDS[key],
  });
};

/**
 * The publisher's document id, which this source states only as the last
 * segment of the item's link (`/api/finaldoc/<id>`). Returns undefined for a
 * link that carries no segment, so identity falls back to the case number
 * rather than keying every such row on the same empty string.
 */
const documentIdFromLink = (link: string | undefined): string | undefined => {
  if (link === undefined) {
    return undefined;
  }
  const id = /\/(?<id>[^/?#]+)\/*(?:[?#]|$)/u.exec(link)?.groups?.["id"];
  return id !== undefined && isPersistableSourceDocumentId(id) ? id : undefined;
};

type CzRegionalExclusion = {
  type: "excluded";
  identityKey: string;
} & ListingExclusion;

/**
 * The court a row is stored under, or why it has none.
 *
 * A row the listing names a court for is that court's, unless its document
 * states the no-court code. A row the listing leaves "(nezadán)" without an
 * ECLI is decided by its document alone: a court code names the court, and a
 * document stating no code, or `NONE`, is a record no court decided, excluded
 * with what it stated as the evidence. Without its document in hand such a
 * row has no court yet, and none is guessed.
 */
type CzRegionalRowCourt =
  | { type: "court"; court: string }
  | CzRegionalExclusion
  | { type: "court-unread"; httpStatus: null }
  | { type: "unkeyable"; evidence?: UnkeyableEvidence };

const COURT_CODE_TOKEN = /^[\p{L}\p{N}]{1,16}$/u;

const hasRecordMetadata = ({ metadata }: CzRegionalFinaldoc): boolean =>
  [
    metadata?.type,
    metadata?.decisionAt,
    metadata?.publishedAt,
    metadata?.caseSubject,
    metadata?.ecli,
    metadata?.caseNumber?.registry,
  ].some((value) => typeof value === "string" && value.trim().length > 0) ||
  Number.isInteger(metadata?.caseNumber?.index);

const czRegionalRowCourt = (
  item: CzRegionalApiItem,
  document: CzRegionalDocumentPayload | null,
): CzRegionalRowCourt => {
  if (item.soud && isCourtListing(item)) {
    return isCourtDocument(document?.parsed ?? null)
      ? { type: "court", court: item.soud }
      : { type: "unkeyable" };
  }
  if (!isMinistryListing(item)) {
    return { type: "unkeyable" };
  }
  if (!document?.parsed) {
    return { type: "court-unread", httpStatus: null };
  }
  const { metadata } = document.parsed;
  const code = metadata?.courtCode;
  if (code !== undefined && code !== null && typeof code !== "string") {
    return refuseMetadata("courtCode");
  }
  const ecli = typeof metadata?.ecli === "string" ? metadata.ecli.trim() : "";
  if (ecli.startsWith("ECLI:")) {
    const fromEcli = czCourtFromEcli(ecli);
    return fromEcli.type === "unstated"
      ? { type: "unkeyable" }
      : czRegionalCourtOfCode(item, fromEcli.code);
  }
  const stated = code?.trim() ?? "";
  if (stated === "" || stated === COURT_CODE_NONE) {
    // An empty response or a different record cannot retire this listing.
    const sourceDocumentId = documentIdFromLink(item.odkaz ?? undefined);
    if (
      sourceDocumentId === undefined ||
      document.parsed.uuid !== sourceDocumentId ||
      (stated === "" &&
        (!hasFinaldocText(document.parsed) ||
          !hasRecordMetadata(document.parsed)))
    ) {
      return { type: "court-unread", httpStatus: null };
    }
    const identityKey = listingIdentityKey({
      type: "document",
      sourceDocumentId,
    });
    if (identityKey === null) {
      return { type: "unkeyable" };
    }
    return {
      type: "excluded",
      identityKey,
      reason: LISTING_EXCLUSION_REASON.NON_COURT_LISTING,
      evidence:
        stated === ""
          ? LISTING_EXCLUSION_EVIDENCE.COURT_CODE_ABSENT
          : LISTING_EXCLUSION_EVIDENCE.COURT_CODE_NONE,
    };
  }
  // A code is a short publisher token; any other value is no court code.
  if (!COURT_CODE_TOKEN.test(stated)) {
    return refuseMetadata("courtCode");
  }
  return czRegionalCourtOfCode(item, stated);
};

/**
 * The court a row naming none is decided by, from the code its document
 * states. Nothing else names this row's court, so a code the court list does
 * not know names none: the row is quarantined with the code it stated.
 */
const czRegionalCourtOfCode = (
  item: CzRegionalApiItem,
  code: string,
): CzRegionalRowCourt => {
  const court = czCourtOfCode({
    adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
    code,
    sourceDocumentId: documentIdFromLink(item.odkaz ?? undefined),
  });
  return court.type === "named"
    ? { type: "court", court: court.court }
    : {
        type: "unkeyable",
        evidence: { kind: "court_code_unknown", courtCode: court.code },
      };
};

/**
 * The identity the ingest would store for this listing item.
 *
 * Stated once, here, rather than restated by every caller that has to decide
 * whether a listed item is already held: the crawl, the reconciliation loop
 * and the operator repair all key rows the same way, and a second copy of the
 * rule would let them disagree about which rows exist.
 */
export const czRegionalListingIdentity = (
  raw: unknown,
): Exclude<ListingIdentity, { type: "excluded" }> => {
  const item = isCzRegionalApiItem(raw) ? raw : czRegionalIdentityItem(raw);
  if (item === null) {
    return { type: "unidentifiable" };
  }
  const sourceDocumentId = documentIdFromLink(item.odkaz ?? undefined);
  // Only its document says whether a court decided a row the listing names
  // no court for, so the row is keyed on that document and its build decides.
  if (isMinistryListing(item)) {
    return sourceDocumentId === undefined
      ? { type: "unidentifiable" }
      : { type: "document", sourceDocumentId };
  }
  if (!item.jednaciCislo || !isCourtListing(item)) {
    return { type: "unidentifiable" };
  }
  if (sourceDocumentId !== undefined) {
    return { type: "document", sourceDocumentId };
  }
  return {
    type: "case-number",
    caseNumber: czRegionalCaseNumberOf({
      ...item,
      jednaciCislo: item.jednaciCislo,
    }).caseNumber,
    language: CZ_REGIONAL_LANGUAGE,
  };
};

/** The plain-text fallbacks the document states, and the row's text. */
type DocumentText = {
  plain: string | undefined;
  verdict: string;
  justification: string;
};

const documentTextOf = (doc: CzRegionalFinaldoc | null): DocumentText => {
  const verdict = toOptionalValue(doc?.verdictText) ?? "";
  const justification = toOptionalValue(doc?.justificationText) ?? "";
  const parts = [verdict, justification].filter((part) => part.length > 0);
  return {
    plain: parts.length > 0 ? parts.join("\n\n") : undefined,
    verdict,
    justification,
  };
};

/** A document payload the structured parser could not read. */
type ParseDocumentPayloadOptions = {
  doc: CzRegionalFinaldoc;
  caseNumber: string;
  ecli: string | undefined;
  court: string;
  decisionDate: string | undefined;
  decisionType: string | undefined;
  sourceUrl: string | undefined;
};

type ParsedDocument = {
  documentAst: DocumentAst | EmptyAst;
  fulltext: string | undefined;
};

/**
 * The document payload as an AST. A parse failure is not the decision's
 * failure: the payload is stored verbatim, so the text stays recoverable by
 * re-parsing what was kept, and the row falls back to the publisher's own
 * plain-text rendering meanwhile.
 */
const parseDocumentPayload = ({
  doc,
  caseNumber,
  ecli,
  court,
  decisionDate,
  decisionType,
  sourceUrl,
}: ParseDocumentPayloadOptions): ParsedDocument => {
  const text = documentTextOf(doc);
  try {
    const parsed = parseRegionalDecision({
      caseNumber,
      ecli,
      court,
      decisionDate,
      decisionType,
      sourceUrl,
      header: arrayOrEmpty(doc.header),
      verdict: arrayOrEmpty(doc.verdict),
      justification: arrayOrEmpty(doc.justification),
      information: arrayOrEmpty(doc.information),
      styles: arrayOrEmpty(doc.styles),
      verdictText: text.verdict,
      justificationText: text.justification,
    });
    return {
      documentAst: parsed.documentAst,
      fulltext: parsed.fulltext || text.plain,
    };
  } catch (error) {
    // Reported, so a parser that starts failing across the source is told
    // apart from decisions that carry only the plain-text rendering.
    getIngestionDiagnosticsSink().observeFailure(error, {
      event: "case_law.ingestion.document_parse_failed",
      ctx: { adapterKey: ADAPTER_KEYS.CZ_REGIONAL, documentId: caseNumber },
    });
    return { documentAst: EMPTY_AST, fulltext: text.plain };
  }
};

export type CzRegionalBuildResult =
  | { type: "built"; decision: IngestionResult }
  /** No docket and court to key on, with what the document stated if it did. */
  | { type: "unkeyable"; evidence?: UnkeyableEvidence }
  /** A record its document states no court decided. */
  | CzRegionalExclusion
  /**
   * A row only its document names a court for, and none is in hand. The
   * status is the publisher's answer to a read that failed, or null.
   */
  | { type: "court-unread"; httpStatus: number | null }
  /**
   * The item links a document and nothing came back for it. The row is built
   * anyway and marked `isListingOnly`, because the listing observation is
   * durable and a crawl that dropped it would lose the identity too; the
   * reconciliation loop parks it instead, since a detail-less row there would
   * read as held and take the document out of every later pass.
   */
  | { type: "detail-unavailable"; decision: IngestionResult }
  | CzRegionalDetailUnread;

/**
 * Built as `detail-unavailable` because the linked document's read failed or
 * was refused, with that read's outcome. A crawl hands the row to the
 * pipeline unread, which holds the page for a failed read a bounded number of
 * cycles before storing it, as for a read that threw; a refusal is stored at
 * once.
 */
type CzRegionalDetailUnread = {
  type: "detail-unread";
  decision: IngestionResult;
  read: UnreadOutcome;
};

/**
 * What assembling a row from what is already in hand yields: never a read's
 * outcome, which only the document read itself states.
 */
type CzRegionalAssembled = Exclude<
  CzRegionalBuildResult,
  CzRegionalDetailUnread
>;

type AssembleCzRegionalOptions = {
  /** The listing row, which is the only surface stating several fields. */
  item: CzRegionalApiItem;
  /** The verbatim listing when optional metadata cannot be read. */
  rawListing?: unknown;
  /** The document payload, or null where none was read. */
  document: CzRegionalDocumentPayload | null;
  /** The chain payload, which only the chain pass supplies. */
  chain: CzRegionalChainPayload | null;
};

const publisherConflictObservations = (
  item: CzRegionalApiItem,
  doc: CzRegionalFinaldoc,
): PublisherMetadataConflict[] => {
  const metadata = doc.metadata;
  const opening = arrayOrEmpty(doc.header)
    .map(({ texts }) => texts.map(({ text }) => text).join(""))
    .filter((line) => line.trim() !== "");
  return czRegionalPublisherMetadataConflicts({
    listing: {
      caseNumber: item.jednaciCislo,
      court: item.soud,
      decisionDate: item.datumVydani,
      ecli: item.ecli,
    },
    detail: {
      caseNumber: formatCaseNumberParts(metadata?.caseNumber),
      court:
        typeof metadata?.courtCode === "string"
          ? metadata.courtCode
          : undefined,
      decisionDate:
        typeof metadata?.decisionAt === "string"
          ? metadata.decisionAt
          : undefined,
      ecli: typeof metadata?.ecli === "string" ? metadata.ecli : undefined,
    },
    opening,
  });
};

const publisherConflictMetadata = (
  item: CzRegionalApiItem,
  doc: CzRegionalFinaldoc | null,
) => {
  const conflicts =
    doc === null ? [] : publisherConflictObservations(item, doc);
  return conflicts.length === 0
    ? {}
    : { [PUBLISHER_METADATA_CONFLICTS_KEY]: conflicts };
};

/**
 * Build one decision from the responses this source serves for it.
 *
 * Pure, and the one place the row's shape is decided: the crawl, the
 * reconciliation loop, the chain pass and a re-parse of a stored envelope all
 * come through here, so none of them can store a row the others would not.
 *
 * Every response is kept as a named part of the envelope. The listing row is
 * the only surface stating `autor`, `predmetRizeni`, `klicovaSlova` and
 * `zminenaUstanoveni` in words, so a crawl that parsed it and dropped it left
 * those unrecoverable for every row already stored.
 */
export const assembleCzRegionalDecision = ({
  item,
  rawListing = item,
  document,
  chain,
}: AssembleCzRegionalOptions): CzRegionalAssembled => {
  // A record no court decided needs no docket to be excluded.
  if (!item.jednaciCislo && !isMinistryListing(item)) {
    return { type: "unkeyable" };
  }
  const rowCourt = czRegionalRowCourt(item, document);
  if (rowCourt.type !== "court") {
    return rowCourt;
  }
  const { court } = rowCourt;
  if (!item.jednaciCislo) {
    return { type: "unkeyable" };
  }
  const parsedDocument = document?.parsed ?? null;

  // This source publishes the docket with the sheet number appended.
  const { caseNumber, sheetNumber } = czRegionalCaseNumberOf({
    ...item,
    jednaciCislo: item.jednaciCislo,
  });
  const publishedDocumentUrl = toOptionalValue(item.odkaz);
  const documentUrl = publishedDocumentUrl
    ? restrictCzRegionalFinaldocUrl(publishedDocumentUrl)
    : null;
  if (publishedDocumentUrl && documentUrl === null) {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.outbound_url_rejected",
      {
        adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
        caseNumber,
      },
    );
  }

  const docMetadata = parsedDocument?.metadata ?? undefined;
  const decisionTypeRaw = toOptionalValue(docMetadata?.type);
  const decisionType = mapDecisionType(decisionTypeRaw, caseNumber);
  // The document restates the decision's identifier and both its dates, which
  // is what makes that payload self-sufficient: a document reached without
  // its listing row would otherwise carry neither.
  const ecli = toOptionalValue(docMetadata?.ecli) ?? toOptionalValue(item.ecli);
  const decisionDate =
    toOptionalValue(docMetadata?.decisionAt) ??
    toOptionalValue(item.datumVydani);
  const publishedDate =
    toOptionalValue(docMetadata?.publishedAt) ??
    toOptionalValue(item.datumZverejneni);

  const solver = docMetadata?.solver ?? undefined;
  const judges =
    solver === undefined
      ? listingJudges(toOptionalValue(item.autor))
      : solverJudges(solver);

  const affectedDocs = docMetadata?.affectedDocs ?? undefined;
  const relatedCaseNumbers = relatedCaseNumbersOf(affectedDocs);

  const text = documentTextOf(parsedDocument);
  const parsed =
    parsedDocument === null
      ? null
      : parseDocumentPayload({
          doc: parsedDocument,
          caseNumber,
          ecli,
          court,
          decisionDate,
          decisionType,
          sourceUrl: documentUrl?.toString(),
        });
  const fulltext = parsed?.fulltext ?? text.plain;

  const sourceRaw = encodeSourceRawEnvelope({
    [RAW_PART.LISTING]: JSON.stringify(rawListing),
    ...(document === null ? {} : { [RAW_PART.DOCUMENT]: document.raw }),
    ...(chain === null ? {} : { [RAW_PART.CHAIN]: chain.raw }),
  });

  return {
    type: "built",
    decision: plainTextIngestionResult({
      caseNumber,
      sheetNumber,
      ecli,
      court,
      country: ADAPTER_MANIFESTS[ADAPTER_KEYS.CZ_REGIONAL].country,
      language: CZ_REGIONAL_LANGUAGE,
      decisionDate,
      ...(decisionType === undefined ? {} : { decisionType }),
      ...(fulltext === undefined ? {} : { fulltext }),
      // The publisher linked a document and none is in hand: the listed
      // identity is durable, but the row carries the listing alone. Marking
      // it keeps the row out of every public surface, and out of what
      // `heldRequiresDetail` counts as held, so a later pass asks again. A
      // row the publisher links no document for is not marked: there is
      // nothing left to ask for.
      ...(document === null && documentUrl !== null
        ? { isListingOnly: true }
        : {}),
      ...(judges.length === 0 ? {} : { judges }),
      sourceDocumentId:
        toOptionalValue(parsedDocument?.uuid) ??
        documentIdFromLink(publishedDocumentUrl),
      sourceUrl: documentUrl?.toString(),
      documentUrl: documentUrl?.toString(),
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      metadata: checkedDecisionMetadata({
        caseNumber,
        sheetNumber,
        // The reference exactly as the court publishes it, docket and sheet
        // together, so the split stays reversible from what we stored.
        publishedCaseNumber: item.jednaciCislo,
        ...publisherConflictMetadata(item, parsedDocument),
        ecli,
        court,
        decisionDate,
        decisionType,
        author: toOptionalValue(item.autor),
        subjectOfProceeding: toOptionalValue(item.predmetRizeni),
        publishedDate,
        keywords: item.klicovaSlova,
        mentionedStatutes: item.zminenaUstanoveni,
        ...(decisionTypeRaw === undefined ? {} : { decisionTypeRaw }),
        ...(docMetadata === undefined
          ? {}
          : {
              caseNumberParts: docMetadata.caseNumber,
              courtCode: docMetadata.courtCode,
              solver,
              caseResultType: docMetadata.caseResultType,
              caseSubject: toOptionalValue(docMetadata.caseSubject),
              specialType: docMetadata.specialType,
              affectedDocs,
              ...(relatedCaseNumbers.length === 0
                ? {}
                : { relatedCaseNumbers }),
              regulations: docMetadata.regulations,
              flags: docMetadata.flags,
            }),
        ...(chain === null
          ? {}
          : {
              [CZ_REGIONAL_AFFECTING_DOCS_METADATA_KEY]: chain.entries,
            }),
      }),
      rawHash: sourceFingerprint({ sourceRaw }),
      parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.CZ_REGIONAL],
      documentAst: parsed?.documentAst ?? EMPTY_AST,
      sourceRaw,
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    }),
  };
};

/** Preserve an identifiable row while its metadata shape remains unreadable. */
const buildCzRegionalListingFallback = (
  item: CzRegionalApiItem,
  raw: unknown,
): CzRegionalAssembled => {
  const built = assembleCzRegionalDecision({
    item,
    document: null,
    chain: null,
  });
  if (built.type !== "built") {
    return built;
  }
  const sourceRaw = encodeSourceRawEnvelope({
    [RAW_PART.LISTING]: JSON.stringify(raw),
  });
  return {
    type: "built",
    decision: {
      ...built.decision,
      // An unreadable link cannot establish that the publisher has no document.
      isListingOnly: true,
      sourceRaw,
      rawHash: sourceFingerprint({ sourceRaw }),
    },
  };
};

/**
 * The document a finaldoc read yields, or why none is in hand: the publisher
 * holds none (or the link is not its), or the read failed or was refused.
 */
type CzRegionalFinaldocOutcome =
  | { type: "document"; document: CzRegionalDocumentPayload | null }
  | {
      type: "unread";
      readOutcome: StoredReadOutcome;
      /** The read as it answered, for a crawl to hand to the pipeline. */
      read: UnreadOutcome;
      /** The publisher's answer, or null when none arrived. */
      httpStatus: number | null;
    };

/**
 * The error a document read that stayed unavailable is reported as, graded
 * by its cause. An error status is graded from the publisher's own answer,
 * which the error carries: a 5xx is an outage, a 4xx about this one document
 * is not. A body over the ceiling is the publisher's size, not an outage. A
 * request that threw is reported as its own error.
 */
const unavailableReported = (
  read: Extract<CzRegionalFinaldocRead, { type: "unavailable" }>,
  error: AdapterFetchError,
): object => {
  const { cause } = read;
  switch (cause.kind) {
    case "status":
      return error;
    case "too-large":
      return classifyFailure(error, "publisher_resource_limit");
    case "no-content":
    case "empty-body":
      return classifyFailure(error, "upstream_unavailable");
    case "thrown":
      return classifyFailure(
        typeof cause.error === "object" && cause.error !== null
          ? cause.error
          : error,
        "upstream_unavailable",
      );
    default:
      cause satisfies never;
      return panic(`Unhandled document read cause: ${String(cause)}`);
  }
};

/**
 * The document a finaldoc read yields.
 *
 * A read that did not produce the document (an error status, a request that
 * did not answer, an empty 204, a body over the ceiling, or a refusal of the
 * one document) is reported with its cause, and the row is held listing-only
 * with the typed outcome for a later read. It is never assembled as though
 * the publisher had no document, and one document cannot stop the crawl.
 */
const finaldocOf = ({
  read,
  caseNumber,
}: {
  read: CzRegionalFinaldocRead;
  caseNumber: string;
}): CzRegionalFinaldocOutcome => {
  switch (read.type) {
    case "present":
      return { type: "document", document: read.value };
    case "absent":
    case "link-rejected":
      return { type: "document", document: null };
    case "refused": {
      const error = unreadPublisherError({
        outcome: read,
        message: "CZ Regional document refused",
        adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
        cursor: null,
      });
      getIngestionDiagnosticsSink().observeFailure(
        classifyFailure(error, "publisher_refused"),
        {
          event: "case_law.ingestion.detail_fetch_failed",
          ctx: { adapterKey: ADAPTER_KEYS.CZ_REGIONAL, documentId: caseNumber },
        },
      );
      return {
        type: "unread",
        readOutcome: read,
        read,
        httpStatus: error.httpStatus ?? null,
      };
    }
    case "unavailable": {
      const error = unreadPublisherError({
        outcome: read,
        message: "CZ Regional document request failed",
        adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
        cursor: null,
      });
      getIngestionDiagnosticsSink().observeFailure(
        unavailableReported(read, error),
        {
          event: "case_law.ingestion.detail_fetch_failed",
          ctx: { adapterKey: ADAPTER_KEYS.CZ_REGIONAL, documentId: caseNumber },
        },
      );
      return {
        type: "unread",
        // The adapter sees one cycle; counting consecutive ones is the
        // pipeline's.
        readOutcome: storedReadUnavailable({
          cause: read.cause,
          scope: "document",
          consecutiveCycles: 1,
        }),
        read,
        httpStatus: error.httpStatus ?? null,
      };
    }
    default:
      read satisfies never;
      return panic(`Unhandled regional document read: ${String(read)}`);
  }
};

/**
 * Fetch the document for a listed item and assemble the decision.
 * The crawl retains identifiable rows whose metadata cannot be read;
 * valid identity fields still drive the document fetch when optional metadata drifts.
 */
export const buildCzRegionalDecision = async (
  raw: unknown,
  signal?: AbortSignal,
): Promise<CzRegionalBuildResult> => {
  const read = readCzRegionalListingItem(raw);
  switch (read.type) {
    case "unidentifiable":
      return { type: "unkeyable" };
    case "unavailable": {
      if (read.item.odkaz && restrictCzRegionalFinaldocUrl(read.item.odkaz)) {
        break;
      }
      const built = buildCzRegionalListingFallback(read.item, raw);
      switch (built.type) {
        case "built":
        case "detail-unavailable":
          return { type: "detail-unavailable", decision: built.decision };
        // No document can be read through this link, so nothing will name
        // the row's court.
        case "court-unread":
          return { type: "unkeyable" };
        case "unkeyable":
        case "excluded":
          return built;
        default:
          built satisfies never;
          return panic("Unhandled regional listing fallback");
      }
    }
    case "present":
      break;
    default:
      read satisfies never;
      return panic("Unhandled regional listing read");
  }
  const item = read.item;
  const notStated = isMinistryListing(item);
  if (!notStated && (!item.jednaciCislo || !isCourtListing(item))) {
    return { type: "unkeyable" };
  }
  const publishedDocumentUrl = toOptionalValue(item.odkaz);
  // The publisher linked no document; the listing metadata is all there is,
  // and there is nothing left to ask for, so the row is complete as built.
  // A row only its document names a court for has none to name it.
  if (publishedDocumentUrl === undefined) {
    return notStated
      ? { type: "unkeyable" }
      : assembleCzRegionalDecision({ item, document: null, chain: null });
  }
  const reference = item.jednaciCislo
    ? czRegionalCaseNumberOf({ ...item, jednaciCislo: item.jednaciCislo })
        .caseNumber
    : publishedDocumentUrl;
  const finaldoc = finaldocOf({
    read: await fetchFinaldoc(publishedDocumentUrl, reference, signal),
    caseNumber: reference,
  });
  const document = finaldoc.type === "document" ? finaldoc.document : null;
  const built = assembleCzRegionalDecision({
    item,
    rawListing: raw,
    document,
    chain: null,
  });
  if (built.type === "court-unread") {
    if (finaldoc.type === "unread") {
      return { type: "court-unread", httpStatus: finaldoc.httpStatus };
    }
    // A reply without enough evidence is retryable. An absent document is not.
    return document === null ? { type: "unkeyable" } : built;
  }
  if (document !== null || built.type !== "built") {
    return built;
  }
  switch (finaldoc.type) {
    case "document":
      return { type: "detail-unavailable", decision: built.decision };
    case "unread":
      return {
        type: "detail-unread",
        decision: plainTextIngestionResult({
          ...built.decision,
          metadata: {
            ...built.decision.metadata,
            [READ_OUTCOME_METADATA_KEY]: finaldoc.readOutcome,
          },
        }),
        read: finaldoc.read,
      };
    default:
      finaldoc satisfies never;
      return panic(`Unhandled regional finaldoc: ${String(finaldoc)}`);
  }
};

type CursorState = {
  date: string;
  page: number;
  /** Consecutive empty days (for gap-skipping). */
  emptyDays: number;
};

const parseCursor = (cursor: string) => {
  // Format: "YYYY-MM-DD:page" or "YYYY-MM-DD:page:emptyDays"
  const parts = cursor.split(":");
  if (parts.length >= 3) {
    const date = parts.slice(0, -2).join(":");
    return parseIntegerToken(parts.at(-2), { sign: "unsigned" }).andThen(
      (page) =>
        parseIntegerToken(parts.at(-1), { sign: "unsigned" }).map(
          (emptyDays) => ({
            date: date || cursor,
            page,
            emptyDays,
          }),
        ),
    );
  }

  const colonIdx = cursor.lastIndexOf(":");
  if (colonIdx === -1) {
    return Result.ok({ date: cursor, page: 0, emptyDays: 0 });
  }

  const date = cursor.slice(0, colonIdx);
  return parseIntegerToken(cursor.slice(colonIdx + 1), {
    sign: "unsigned",
  }).map((page) => ({
    date,
    page,
    emptyDays: 0,
  }));
};

const makeCursor = (state: CursorState): string =>
  state.emptyDays > 0
    ? `${state.date}:${state.page}:${state.emptyDays}`
    : `${state.date}:${state.page}`;

/** Advance a YYYY-MM-DD string by N days (default 1). */
const advanceDate = (date: string, days: number = 1): string =>
  Temporal.PlainDate.from(date).add({ days }).toString();

/**
 * Calculate how many days to skip forward based on
 * consecutive empty days. Conservative thresholds to
 * avoid jumping over real data:
 *
 *   <30 empty:  1 day  (courts have weekends, holidays,
 *               recesses — 2+ weeks empty is normal)
 *   30-89:      7 days (a full month empty is unusual)
 *   90-179:    14 days (a full quarter empty)
 *   180+:      30 days (six months empty — likely pre-data era)
 *
 * These thresholds are intentionally conservative.
 * Court systems have long holiday recesses (2-4 weeks)
 * and some APIs backfill data months after the fact.
 */
const gapSkipDays = (consecutiveEmpty: number): number => {
  if (consecutiveEmpty >= 180) {
    return 30;
  }
  if (consecutiveEmpty >= 90) {
    return 14;
  }
  if (consecutiveEmpty >= 30) {
    return 7;
  }
  return 1;
};

const todayIso = (): string =>
  Temporal.Now.instant()
    .toString({ fractionalSecondDigits: 3 })
    .split("T")[0] ?? "1970-01-01";

const defaultDate = (): string =>
  addUtcDays(new Date(), -30).toISOString().split("T")[0] ?? "1970-01-01";

type FetchListPageOptions = {
  cursor: string | null;
  signal?: AbortSignal | undefined;
  state: CursorState;
};

const isRetryableListFailure = (error: AdapterFetchError): boolean =>
  isTimeoutError(error.cause) ||
  (error.cause instanceof FetchBoundaryError &&
    error.cause.status !== undefined &&
    error.cause.status >= 500);

const fetchListPage = async ({ cursor, signal, state }: FetchListPageOptions) =>
  await Result.tryPromise(
    {
      try: async ({ signal: attemptSignal }) => {
        if (attemptSignal?.aborted) {
          throw new DOMException("Cycle aborted", "AbortError");
        }

        const [year = 0, month = 1, day = 1] = state.date
          .split("-")
          .map(Number);
        const url = `${BASE_URL}/opendata/${year}/${month}/${day}?page=${state.page}`;
        const read = await readPublisher(url, {
          fetchStage: "listing",
          adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
          signal: attemptSignal,
          headers: {
            Accept: "application/json",
            "User-Agent": INGESTION_USER_AGENT,
          },
          timeoutMs: ADAPTER_TIMEOUT.REQUEST,
          refusalScope: "source",
        });

        // A request that failed or a 5xx is retried; every other outcome is
        // the page's to read.
        if (read.type === "unavailable" && read.cause.kind === "thrown") {
          throw read.cause.error;
        }
        if (
          read.type === "unavailable" &&
          read.cause.kind === "status" &&
          read.cause.status >= 500
        ) {
          throw publisherReadStatusError(
            read.cause,
            url,
            "CZ Regional API error",
          );
        }

        return read;
      },
      catch: (cause) => {
        if (cause instanceof FetchBoundaryError) {
          return new AdapterFetchError({
            message: cause.message,
            adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
            cursor,
            cause,
            ...(cause.status === undefined ? {} : { httpStatus: cause.status }),
          });
        }
        return adapterCatch(ADAPTER_KEYS.CZ_REGIONAL, cursor)(cause);
      },
    },
    {
      ...(signal ? { signal } : {}),
      retry: {
        times: LIST_FETCH_RETRIES,
        shouldRetry: isRetryableListFailure,
        delayMs: (failure, { attempt }) => {
          if (isTimeoutError(failure.cause)) {
            const delayMs = LIST_FETCH_RETRY_DELAY_MS * attempt;
            getIngestionDiagnosticsSink().warn(
              "case_law.ingestion.page_timeout_retry",
              {
                adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
                "error.type": errorTag(failure),
                page: state.page,
                date: state.date,
                retry: attempt,
                maxRetries: LIST_FETCH_RETRIES,
                retryDelayMs: delayMs,
              },
            );
            return delayMs;
          }

          if (
            !(failure.cause instanceof FetchBoundaryError) ||
            failure.cause.status === undefined
          ) {
            panic("Retry delay requested for a non-retryable list failure");
          }
          getIngestionDiagnosticsSink().warn(
            "case_law.ingestion.page_server_error_retry",
            {
              adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
              "error.type": errorTag(failure),
              page: state.page,
              date: state.date,
              httpStatus: failure.cause.status,
              retry: attempt,
              maxRetries: LIST_FETCH_RETRIES,
            },
          );
          return LIST_FETCH_RETRY_DELAY_MS;
        },
      },
    },
  );

type ListCzRegionalDayPageOptions = {
  /** Publication day, `YYYY-MM-DD`. */
  date: string;
  /** 0-indexed page within the day. */
  page: number;
  signal?: AbortSignal | undefined;
};

export type CzRegionalDayPage = {
  /** Verbatim members, including rows whose optional metadata shape drifted. */
  items: unknown[];
  /** 0 for a day the publisher lists nothing for (the API answers 404). */
  totalPages: number;
};

/**
 * One page of the publisher's own day listing, with no finaldoc enrichment.
 *
 * The crawl reaches a day by walking its cursor forward and pays a finaldoc
 * fetch for every item on the page, which is the wrong shape for asking what
 * a day contains. This is the same request, the same retries and the same
 * payload validation as `fetchPage`, stopping at the listing.
 */
export const listCzRegionalDayPage = async ({
  date,
  page,
  signal,
}: ListCzRegionalDayPageOptions): Promise<CzRegionalDayPage> => {
  const state: CursorState = { date, page, emptyDays: 0 };
  const cursor = makeCursor(state);
  const responseResult = await fetchListPage({ cursor, signal, state });
  if (Result.isError(responseResult)) {
    throw responseResult.error;
  }
  const listing = responseResult.value;

  const read = await readCzRegionalPage(listing, cursor);
  switch (read.type) {
    case "absent":
      return { items: [], totalPages: 0 };
    case "unavailable":
      throw read.error;
    case "present":
      break;
    default:
      read satisfies never;
      return panic("Unhandled regional page read");
  }
  const json = read.page;
  return {
    items: json.items,
    totalPages: json.totalPages,
  };
};

/**
 * A reconciliation slice for this source is one UTC publication day, which is
 * exactly what the publisher's opendata endpoint is addressed by. `YYYY-MM-DD`
 * sorts lexicographically in chronological order, which is the ordering the
 * ledger relies on.
 */
const czRegionalDaySlices = createCalendarDaySliceWalk({
  firstSlice: CZ_REGIONAL_FEED_START,
  source: ADAPTER_KEYS.CZ_REGIONAL,
});

const listCzRegionalSlicePage = async ({
  slice,
  page,
  signal,
}: ReconciliationSlicePageOptions): Promise<ReconciliationSlicePage> => {
  const { items, totalPages } = await listCzRegionalDayPage({
    date: slice,
    page,
    ...(signal === undefined ? {} : { signal }),
  });
  // The listing reads no document: a row only its document decides is keyed
  // on that document, and its build reads it once and retires it if no court
  // decided it.
  return {
    items: items.map((item) => {
      const identity = czRegionalListingIdentity(item);
      return {
        identity,
        payload: item,
        ...(identity.type === "case-number"
          ? {
              censusCourtEvidence: observedCensusCourt(
                czRegionalIdentityItem(item)?.soud,
              ),
            }
          : {}),
      };
    }),
    totalPages,
  };
};

/**
 * Rebuild a decision from a payload the loop stored verbatim. The payload is
 * revalidated by the shared builder; valid links are fetched even when optional
 * metadata drifts.
 */
const buildCzRegionalFromPayload = async (
  payload: unknown,
  signal?: AbortSignal,
): Promise<ReconciliationBuildOutcome> => {
  const built = await buildCzRegionalDecision(payload, signal);
  switch (built.type) {
    // Parked: the retry schedule reads the document that names its court,
    // or the document whose read failed, and counts the failures itself.
    case "court-unread":
    case "detail-unread":
      return { type: "detail-unavailable" };
    case "excluded":
      return {
        type: "excluded",
        reason: built.reason,
        evidence: built.evidence,
      };
    case "built":
    case "detail-unavailable":
    case "unkeyable":
      return built;
    default:
      built satisfies never;
      return panic("Unhandled regional build outcome");
  }
};

// ── Source-field inventory ───────────────────────────────

/**
 * Every key this publisher states for one decision, addressed by the part
 * that states it.
 *
 * Qualified rather than bare because three parts share key names: `uuid`,
 * `caseNumber`, `courtCode` and `ecli` each appear on more than one of them
 * and mean a different thing on each — the document's `uuid` is this
 * decision, a chain entry's `uuid` is the decision that affected it.
 */
const SOURCE_FIELDS = [
  "listing.jednaciCislo",
  "listing.soud",
  "listing.autor",
  "listing.ecli",
  "listing.predmetRizeni",
  "listing.datumVydani",
  "listing.datumZverejneni",
  "listing.klicovaSlova",
  "listing.zminenaUstanoveni",
  "listing.odkaz",
  "document.uuid",
  "document.header",
  "document.verdict",
  "document.verdictText",
  "document.justification",
  "document.justificationText",
  "document.information",
  "document.styles",
  "document.metadata",
  "document.texts[].text",
  "document.texts[].anonStyle",
  "document.styleLocalId",
  "document.tableCellInfo",
  "document.styles[].localId",
  "document.styles[].alignment",
  "document.styles[].hasSpaceBefore",
  "document.styles[].hasSpaceAfter",
  "document.styles[].bold",
  "document.styles[].italic",
  "document.metadata.type",
  "document.metadata.ecli",
  "document.metadata.publishedAt",
  "document.metadata.decisionAt",
  "document.metadata.caseNumber",
  "document.metadata.solver",
  "document.metadata.courtCode",
  "document.metadata.caseResultType",
  "document.metadata.caseSubject",
  "document.metadata.specialType",
  "document.metadata.affectedDocs",
  "document.metadata.regulations",
  "document.metadata.flags",
  "chain[].uuid",
  "chain[].caseNumber",
  "chain[].courtCode",
  "chain[].affectedDate",
  "chain[].affectedTypes",
] as const;

/**
 * What becomes of each of them.
 *
 * The listing row and the document state several of the same facts twice, and
 * both copies are declared: a document reached without its listing row states
 * its own ECLI and dates, and a listing row reached without its document is
 * the only statement of the judge, the keywords and the statutes in words.
 */
type CzRegionalPublisherRecord = Readonly<
  Record<
    | (typeof SOURCE_FIELDS)[number]
    | `listing.${keyof CzRegionalApiItem}`
    | `document.${keyof CzRegionalFinaldoc}`
    | `document.metadata.${keyof NonNullable<CzRegionalFinaldoc["metadata"]>}`,
    unknown
  >
>;

const CZ_REGIONAL_SOURCE_FIELDS = {
  "listing.jednaciCislo": {
    disposition: "stored",
    target: { type: "result", key: "caseNumber" },
  },
  "listing.soud": {
    disposition: "stored",
    target: { type: "result", key: "court" },
  },
  // The deciding judge as the listing pre-joins them, titles and all. The
  // document states the same person in parts, which is the better source, so
  // this is what the row's bench is built from only when no document was read.
  "listing.autor": {
    disposition: "stored",
    target: { type: "result", key: "judges" },
  },
  "listing.ecli": {
    disposition: "stored",
    target: { type: "result", key: "ecli" },
  },
  "listing.predmetRizeni": {
    disposition: "stored",
    target: { type: "metadata", key: "subjectOfProceeding" },
  },
  "listing.datumVydani": {
    disposition: "stored",
    target: { type: "result", key: "decisionDate" },
  },
  "listing.datumZverejneni": {
    disposition: "stored",
    target: { type: "metadata", key: "publishedDate" },
  },
  "listing.klicovaSlova": {
    disposition: "stored",
    target: { type: "metadata", key: "keywords" },
  },
  "listing.zminenaUstanoveni": {
    disposition: "stored",
    target: { type: "metadata", key: "mentionedStatutes" },
  },
  // The link's last segment is the publisher's own document id, which is what
  // the row is keyed on; the link itself is the row's source address.
  "listing.odkaz": { disposition: "stored", target: { type: "identity" } },
  "document.uuid": { disposition: "stored", target: { type: "identity" } },
  "document.header": { disposition: "stored", target: { type: "document" } },
  "document.verdict": { disposition: "stored", target: { type: "document" } },
  "document.verdictText": {
    disposition: "stored",
    target: { type: "document" },
  },
  "document.justification": {
    disposition: "stored",
    target: { type: "document" },
  },
  "document.justificationText": {
    disposition: "stored",
    target: { type: "document" },
  },
  "document.information": {
    disposition: "stored",
    target: { type: "document" },
  },
  "document.styles": { disposition: "stored", target: { type: "document" } },
  "document.metadata": {
    disposition: "stored",
    target: {
      type: "raw",
      part: "document",
      path: ["metadata"],
      reason:
        "The complete publisher metadata object is retained, including every currently unprojected key",
    },
  },
  "document.texts[].text": {
    disposition: "stored",
    target: { type: "document" },
  },
  // `ANON` marks a span the publisher replaced with a description of what it
  // removed, which the document model carries as an anonymized text node.
  "document.texts[].anonStyle": {
    disposition: "stored",
    target: { type: "document" },
  },
  "document.styleLocalId": {
    disposition: "stored",
    target: { type: "document" },
  },
  "document.tableCellInfo": {
    disposition: "stored",
    target: {
      type: "raw",
      part: "document",
      path: [],
      reason:
        "Table-cell positions occur throughout the source sections; the complete original document retains null and future non-null shapes",
    },
  },
  "document.styles[].localId": {
    disposition: "stored",
    target: { type: "document" },
  },
  "document.styles[].alignment": {
    disposition: "stored",
    target: {
      type: "raw",
      part: "document",
      path: ["styles", "*", "alignment"],
      reason: "Original paragraph alignment values are retained",
    },
  },
  "document.styles[].hasSpaceBefore": {
    disposition: "stored",
    target: {
      type: "raw",
      part: "document",
      path: ["styles", "*", "hasSpaceBefore"],
      reason: "Original paragraph spacing flags are retained, including false",
    },
  },
  "document.styles[].hasSpaceAfter": {
    disposition: "stored",
    target: {
      type: "raw",
      part: "document",
      path: ["styles", "*", "hasSpaceAfter"],
      reason: "Original paragraph spacing flags are retained, including false",
    },
  },
  "document.styles[].bold": {
    disposition: "stored",
    target: { type: "document" },
  },
  "document.styles[].italic": {
    disposition: "stored",
    target: { type: "document" },
  },
  "document.metadata.type": {
    disposition: "stored",
    target: { type: "result", key: "decisionType" },
  },
  "document.metadata.ecli": {
    disposition: "stored",
    target: { type: "result", key: "ecli" },
  },
  "document.metadata.publishedAt": {
    disposition: "stored",
    target: { type: "metadata", key: "publishedDate" },
  },
  "document.metadata.decisionAt": {
    disposition: "stored",
    target: { type: "result", key: "decisionDate" },
  },
  // The docket in parts, which is what makes the split of the printed
  // reference checkable instead of trusted; `registry` is the agenda code.
  "document.metadata.caseNumber": {
    disposition: "stored",
    target: { type: "metadata", key: "caseNumberParts" },
  },
  "document.metadata.solver": {
    disposition: "stored",
    target: { type: "result", key: "judges" },
  },
  // The stable court key the free-text court name only spells out.
  "document.metadata.courtCode": {
    disposition: "stored",
    target: { type: "metadata", key: "courtCode" },
  },
  "document.metadata.caseResultType": {
    disposition: "stored",
    target: { type: "metadata", key: "caseResultType" },
  },
  "document.metadata.caseSubject": {
    disposition: "stored",
    target: { type: "metadata", key: "caseSubject" },
  },
  "document.metadata.specialType": {
    disposition: "stored",
    target: { type: "metadata", key: "specialType" },
  },
  // Procedural links (CONFIRM, CANCEL) do not assert citations in the text.
  "document.metadata.affectedDocs": {
    disposition: "stored",
    target: { type: "metadata", key: "affectedDocs" },
  },
  "document.metadata.regulations": {
    disposition: "stored",
    target: { type: "metadata", key: "regulations" },
  },
  "document.metadata.flags": {
    disposition: "stored",
    target: { type: "metadata", key: "flags" },
  },
  // The incoming edges, whose five keys describe one entry and are stored as
  // that entry: the affecting document's id is the one thing the forward edge
  // never states, so the graph resolves without matching court and docket.
  "chain[].uuid": {
    disposition: "stored",
    target: { type: "metadata", key: "affectingDocs" },
  },
  "chain[].caseNumber": {
    disposition: "stored",
    target: { type: "metadata", key: "affectingDocs" },
  },
  "chain[].courtCode": {
    disposition: "stored",
    target: { type: "metadata", key: "affectingDocs" },
  },
  "chain[].affectedDate": {
    disposition: "stored",
    target: { type: "metadata", key: "affectingDocs" },
  },
  "chain[].affectedTypes": {
    disposition: "stored",
    target: { type: "metadata", key: "affectingDocs" },
  },
} as const satisfies Record<
  keyof CzRegionalPublisherRecord,
  SourceFieldDisposition
>;

const parsedPart = (parts: SourceRawParts, part: string): unknown =>
  parsedJson(parts[part] ?? "");

/** Keys of `value`, each prefixed, or nothing where it is not an object. */
const qualifiedKeys = (value: unknown, prefix: string): readonly string[] =>
  isRecord(value) ? Object.keys(value).map((key) => `${prefix}${key}`) : [];

/** The document's four paragraph sections, which share one paragraph shape. */
const DOCUMENT_PARAGRAPH_SECTIONS = [
  "header",
  "verdict",
  "justification",
  "information",
] as const;

/**
 * What the stored envelope states, read from every part of it.
 *
 * The page envelope's own keys (`pageSize`, `totalPages`, `totalElements`)
 * are deliberately not here: the part is the listing row, not the page it
 * arrived on, and those describe the walk rather than the decision.
 */
const unknownArray = (value: unknown): readonly unknown[] =>
  isUnknownArray(value) ? value : [];

const listCzRegionalSourceFields = (
  parts: SourceRawParts,
): readonly string[] => {
  const listing = parsedPart(parts, RAW_PART.LISTING);
  const document = parsedPart(parts, RAW_PART.DOCUMENT);
  const chain = parsedPart(parts, RAW_PART.CHAIN);
  const documentKey = (key: string): string => `document.${key}`;

  const stated = new Set<string>([
    ...qualifiedKeys(listing, "listing."),
    ...qualifiedKeys(document, "document."),
    ...qualifiedKeys(
      isRecord(document) ? document["metadata"] : undefined,
      "document.metadata.",
    ),
    ...unknownArray(
      isRecord(document) ? document["styles"] : undefined,
    ).flatMap((style) => qualifiedKeys(style, "document.styles[].")),
    ...unknownArray(chain).flatMap((entry) => qualifiedKeys(entry, "chain[].")),
  ]);

  // The paragraph shape is the same in all four sections, so its keys are
  // read once across them rather than once per section.
  for (const section of DOCUMENT_PARAGRAPH_SECTIONS) {
    const paragraphs = unknownArray(
      isRecord(document) ? document[section] : undefined,
    );
    for (const paragraph of paragraphs) {
      for (const key of Object.keys(isRecord(paragraph) ? paragraph : {})) {
        // `texts` is the span array; its own keys are listed below it.
        if (key !== "texts") {
          stated.add(documentKey(key));
        }
      }
      const spans = unknownArray(
        isRecord(paragraph) ? paragraph["texts"] : undefined,
      );
      for (const span of spans) {
        for (const key of qualifiedKeys(span, "document.texts[].")) {
          stated.add(key);
        }
      }
    }
  }

  return [...stated];
};

/** Inspect both structured surfaces and the opening without rebuilding the AST. */
export const inspectCzRegionalPublisherMetadata = (
  raw: Uint8Array,
):
  | { type: "evaluated"; conflicts: readonly PublisherMetadataConflict[] }
  | { type: "unassessed" } => {
  const decoded = Result.try(() =>
    new TextDecoder("utf-8", { fatal: true }).decode(raw),
  );
  if (decoded.isErr()) {
    return { type: "unassessed" };
  }
  const parts = decodeSourceRawEnvelope(decoded.value);
  const documentRaw = parts?.[RAW_PART.DOCUMENT];
  if (parts === null || documentRaw === undefined) {
    return { type: "unassessed" };
  }
  const listing = readCzRegionalListingItem(
    parsedPart(parts, RAW_PART.LISTING),
  );
  const { parsed: doc } = readCzRegionalDocument(documentRaw);
  if (
    listing.type !== "present" ||
    !listing.item.jednaciCislo ||
    !isCourtListing(listing.item) ||
    doc === null ||
    !Result.try(() => isCourtDocument(doc)).unwrapOr(false)
  ) {
    return { type: "unassessed" };
  }
  return {
    type: "evaluated",
    conflicts: publisherConflictObservations(listing.item, doc),
  };
};

// ── Re-parsing a stored envelope ─────────────────────────

/**
 * Rebuild the decision this adapter would produce from a payload it stored,
 * without contacting the publisher.
 *
 * The envelope holds every response the crawl read, so a parser change is
 * replayable across the corpus. A row stored before this adapter wrote an
 * envelope holds the document payload alone and decodes to `null`: it is
 * reported rather than guessed at, because the listing row that would key it
 * was never kept.
 */
const reparseCzRegionalStoredRaw = (
  stored: StoredRawReparseInput,
): StoredRawReparseOutcome => {
  if (stored.contentType !== SOURCE_RAW_ENVELOPE_CONTENT_TYPE) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT,
      detail: `stored under ${stored.contentType ?? "no content type"}`,
    };
  }
  const parts = decodeSourceRawEnvelope(new TextDecoder().decode(stored.raw));
  if (parts === null) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST,
      detail: "the stored payload is not an envelope",
    };
  }
  const rawListing = parsedPart(parts, RAW_PART.LISTING);
  const read = readCzRegionalListingItem(rawListing);
  if (read.type === "unidentifiable") {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      detail: "the stored envelope holds no listing row",
    };
  }

  const documentRaw = parts[RAW_PART.DOCUMENT];
  const chainRaw = parts[RAW_PART.CHAIN];

  const built =
    read.type === "unavailable" && documentRaw === undefined
      ? buildCzRegionalListingFallback(read.item, rawListing)
      : assembleCzRegionalDecision({
          item: read.item,
          rawListing,
          document:
            documentRaw === undefined
              ? null
              : readCzRegionalDocument(documentRaw),
          chain: chainRaw === undefined ? null : readCzRegionalChain(chainRaw),
        });
  if (built.type !== "built") {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      detail: "the stored listing row states no court and docket",
    };
  }
  if (
    stored.sourceDocumentId !== null &&
    built.decision.sourceDocumentId !== stored.sourceDocumentId
  ) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      detail: `the envelope names ${built.decision.sourceDocumentId ?? "no id"}, the row ${stored.sourceDocumentId}`,
    };
  }
  return { type: "parsed", result: built.decision };
};

/**
 * The media type rows carried before this adapter stored an envelope: the
 * document payload alone, without the listing row that keyed it.
 */
const CZ_REGIONAL_DOCUMENT_ONLY_CONTENT_TYPE = "application/json";

const PUBLICATION_DAY = /^\d{4}-\d{2}-\d{2}/u;

/**
 * The day listing that names a document-only row: its publication day, which
 * the document payload states and the opendata endpoint is addressed by.
 */
const czRegionalRecaptureLookupOf = (
  stored: StoredRawReparseInput,
): string | null => {
  if (stored.contentType !== CZ_REGIONAL_DOCUMENT_ONLY_CONTENT_TYPE) {
    return null;
  }
  const document = readCzRegionalDocument(new TextDecoder().decode(stored.raw));
  const publishedAt = toOptionalValue(document.parsed?.metadata?.publishedAt);
  return publishedAt === undefined
    ? null
    : (PUBLICATION_DAY.exec(publishedAt)?.[0] ?? null);
};

/**
 * The publisher's id of the decision a document-only row holds: the id the
 * held document states. The row's own id came from the crawl's listing, not
 * from the bytes, so it alone never proves which document the row holds.
 */
const czRegionalHeldDocumentId = (
  stored: StoredRawReparseInput,
): string | undefined =>
  stored.contentType === CZ_REGIONAL_DOCUMENT_ONLY_CONTENT_TYPE
    ? toOptionalValue(
        readCzRegionalDocument(new TextDecoder().decode(stored.raw)).parsed
          ?.uuid,
      )
    : undefined;

/**
 * Whether a listed item is the stored row, by the identity rule the crawl and
 * the reconciliation key rows by: the publisher's document id where the row
 * or its held document states one, the docket otherwise.
 */
const czRegionalMatchesStored = (
  item: ReconciliationListingItem,
  stored: StoredRawReparseInput,
): boolean => {
  const listed = listingIdentityKey(item.identity);
  const sourceDocumentId =
    stored.sourceDocumentId ?? czRegionalHeldDocumentId(stored);
  const held = listingIdentityKey(
    sourceDocumentId === undefined
      ? {
          type: "case-number",
          caseNumber: stored.caseNumber,
          language: CZ_REGIONAL_LANGUAGE,
        }
      : { type: "document", sourceDocumentId },
  );
  return listed !== null && listed === held;
};

const sameDocket = (left: string, right: string): boolean =>
  left.toLocaleLowerCase("cs") === right.toLocaleLowerCase("cs");

/**
 * Upgrade a document-only row to the envelope the crawl stores today, from the
 * day listing's own row for it.
 *
 * The envelope comes out of {@link assembleCzRegionalDecision}, the builder the
 * crawl uses, so a recaptured row and a freshly crawled one store the same
 * bytes. The listed row has to be proved to name the decision the held
 * document is: the held document states its id, the listing links that id,
 * the row's own id (where it holds one) is the same, and the docket is the
 * row's. A docket alone proves nothing, so anything less is reported rather
 * than written.
 */
const recaptureCzRegionalStoredRaw = ({
  listingPayload,
  stored,
}: StoredRawRecaptureInput): StoredRawRecaptureOutcome => {
  if (stored.contentType !== CZ_REGIONAL_DOCUMENT_ONLY_CONTENT_TYPE) {
    return {
      type: "not-recapturable",
      detail: `stored under ${stored.contentType ?? "no content type"}, which keeps its listing row already or holds no document`,
    };
  }
  const read = readCzRegionalListingItem(listingPayload);
  if (read.type === "unidentifiable") {
    return {
      type: "not-recapturable",
      detail: "the listed item states no docket and court",
    };
  }
  const document = readCzRegionalDocument(new TextDecoder().decode(stored.raw));
  const heldDocumentId = toOptionalValue(document.parsed?.uuid);
  if (heldDocumentId === undefined) {
    return {
      type: "not-recapturable",
      detail:
        "the held document states no id, so no listed item is provably its own",
    };
  }
  if (
    stored.sourceDocumentId !== null &&
    stored.sourceDocumentId !== heldDocumentId
  ) {
    return {
      type: "identity-mismatch",
      detail: `the row names ${stored.sourceDocumentId}, the held document is ${heldDocumentId}`,
    };
  }
  const listedDocumentId = documentIdFromLink(toOptionalValue(read.item.odkaz));
  if (listedDocumentId === undefined) {
    return {
      type: "not-recapturable",
      detail: `the listed item links no document, so it is not provably ${heldDocumentId}`,
    };
  }
  if (listedDocumentId !== heldDocumentId) {
    return {
      type: "identity-mismatch",
      detail: `the listing links ${listedDocumentId}, the held document is ${heldDocumentId}`,
    };
  }
  const built = assembleCzRegionalDecision({
    item: read.item,
    rawListing: listingPayload,
    document,
    chain: null,
  });
  if (built.type !== "built") {
    return {
      type: "not-recapturable",
      detail: "the listed item and the held document name no court decision",
    };
  }
  const { decision } = built;
  if (!sameDocket(decision.caseNumber, stored.caseNumber)) {
    return {
      type: "identity-mismatch",
      detail: `the listing states ${decision.caseNumber}, the row ${stored.caseNumber}`,
    };
  }
  return decision.sourceRaw === undefined
    ? panic("The regional assembler built a decision without its envelope")
    : {
        type: "recaptured",
        raw: decision.sourceRaw,
        contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      };
};

/**
 * Every payload this service serves for one decision, and whether the row
 * keeps it.
 *
 * Three are kept and they are the whole per-decision surface: the day
 * listing's row, the document, and the chain of later documents affecting it.
 * Everything else the service exposes is a corpus-wide index, a completion
 * list, an export of a result set or an authenticated editing surface.
 */
const SOURCE_SURFACES = [
  "year-index",
  "month-index",
  "day-index",
  "listing",
  "document",
  "chain",
  "site-search",
  "typeahead",
  "allowed-registries",
  "bulk-export",
  "permalink-html",
  "editor-workflow",
] as const;

const CZ_REGIONAL_SOURCE_SURFACES = {
  surfaces: {
    "year-index": excludedSourceSurface(
      "a corpus-wide count index, useful as a coverage probe and stating no field of any decision",
    ),
    "month-index": excludedSourceSurface(
      "the same count index at a narrower granularity",
    ),
    "day-index": excludedSourceSurface(
      "the same count index per day; an absent day already answers what it would state",
    ),
    listing: storedSourceSurface(RAW_PART.LISTING),
    document: storedSourceSurface(RAW_PART.DOCUMENT),
    chain: storedSourceSurface(RAW_PART.CHAIN),
    "site-search": excludedSourceSurface(
      "a subset of the listing row, with match fragments that depend on the query that produced them",
    ),
    typeahead: excludedSourceSurface(
      "completions, not a payload about any one decision",
    ),
    "allowed-registries": excludedSourceSurface(
      "corpus vocabulary, not a payload about any one decision",
    ),
    "bulk-export": excludedSourceSurface(
      "an export of a result set, page-limited and scoped to the query rather than to a decision",
    ),
    "permalink-html": excludedSourceSurface(
      "a client-rendered shell that states no field",
    ),
    "editor-workflow": excludedSourceSurface(
      "authenticated surfaces for the service's own editors; they take submissions rather than publish decisions",
    ),
  } as const satisfies Record<
    (typeof SOURCE_SURFACES)[number],
    SourceSurfaceDisposition
  >,
} as const satisfies SourceSurfaceCensus;

type NextCzRegionalListingCursorOptions = {
  state: CursorState;
  totalPages: number;
  hasResults: boolean;
};

const nextCzRegionalListingCursor = ({
  state,
  totalPages,
  hasResults,
}: NextCzRegionalListingCursorOptions): string => {
  // The requested page owns progress; a stale publisher echo cannot pin it.
  if (state.page + 1 < totalPages) {
    return makeCursor({ date: state.date, page: state.page + 1, emptyDays: 0 });
  }
  // Refused rows still make this a populated day, so they cannot trigger a gap skip.
  const today = todayIso();
  const empty = hasResults ? 0 : state.emptyDays + 1;
  const skip = hasResults ? 1 : gapSkipDays(empty);
  const next = advanceDate(state.date, skip);
  return next <= today
    ? makeCursor({ date: next, page: 0, emptyDays: empty })
    : makeCursor({ date: today, page: 0, emptyDays: 0 });
};

type BuildCzRegionalPageItemsOptions = {
  /** The day the page lists, which is the reconciliation slice of its rows. */
  slice: string;
  items: readonly CzRegionalListingItem[];
  initialFailures: readonly ItemBuildFailure[];
  readBudgetSpent: () => boolean;
  effectiveSignal: AbortSignal;
  signal?: AbortSignal | undefined;
};

const regionalFailureReference = (item: CzRegionalApiItem) =>
  documentIdFromLink(item.odkaz ?? undefined) ?? item.jednaciCislo ?? null;

type CourtUnreadFailureOptions = {
  item: CzRegionalApiItem;
  rewalk: ReconciliationSliceBounds;
  /** The publisher's answer to the document read, or null when none arrived. */
  httpStatus: number | null;
  refusal?: UnpersistableDecisionFieldError | undefined;
};

/**
 * A row only its document names a court for is not stored without that
 * document: the page holds for it, then marks its day owed, and the walk
 * reads the document again. It is never excluded unread. A document read
 * and refused is that refusal, not a failed read.
 */
const courtUnreadFailure = ({
  item,
  rewalk,
  httpStatus,
  refusal,
}: CourtUnreadFailureOptions): ItemBuildFailure =>
  refusal === undefined
    ? {
        kind: ITEM_BUILD_FAILURE_KIND.READ_FAILED,
        reference: regionalFailureReference(item),
        httpStatus,
        rewalk,
      }
    : itemBuildFailureOf(refusal, regionalFailureReference(item), rewalk);

const buildCzRegionalPageItems = async ({
  slice,
  items,
  initialFailures,
  readBudgetSpent,
  effectiveSignal,
  signal,
}: BuildCzRegionalPageItemsOptions) => {
  const failures = [...initialFailures];
  const unreadItems: UnreadListedItem[] = [];
  const rewalk = { fromSlice: slice, toSlice: slice };
  // One document fetch per listed row, in batches of
  // FINALDOC_CONCURRENCY, then the row and its document are assembled
  // together: the envelope has to hold both, so the listing row cannot
  // be turned into a decision before its document is in hand.
  //
  // Once the page's read budget passes, every row not yet read (the
  // rows of the batch it interrupts and of every batch after it) is
  // stored listing-only with no request, the reconciliation asks for
  // their documents, and the cursor moves on.
  const decisions: IngestionResult[] = [];
  const excluded: ExcludedListedItem[] = [];
  let deferred = 0;
  const recordUnkeyableRow = (item: CzRegionalApiItem): void => {
    const error = new ListingItemError({
      adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
      kind: ITEM_BUILD_FAILURE_KIND.UNKEYABLE,
      message: "Listing row has no decision identity",
    });
    observeItemBuildFailure(error, item.jednaciCislo ?? undefined);
    failures.push(
      itemBuildFailureOf(error, regionalFailureReference(item), rewalk),
    );
  };
  const pushListingRow = async (
    { item, raw }: CzRegionalListingItem,
    unreadCause?: Extract<ReadUnavailableCause, { kind: "thrown" }>,
    refusal?: UnpersistableDecisionFieldError,
  ): Promise<void> => {
    const attempted = await buildPlainTextItem({
      decisionOf: czRegionalBuiltDecision,
      adapterKey: ADAPTER_KEYS.CZ_REGIONAL,

      rawListing: JSON.stringify(raw),
      build: async () =>
        await Promise.resolve(
          isCzRegionalApiItem(raw)
            ? assembleCzRegionalDecision({ item, document: null, chain: null })
            : buildCzRegionalListingFallback(item, raw),
        ),
    });
    if (attempted.type === "item_build_failed") {
      failures.push({
        kind: ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED,
        reference: item.jednaciCislo ?? null,
      });
      decisions.push(attempted.decision);
      return;
    }
    const listed = attempted.value;
    // Built without its document, the row cannot be shown excluded.
    if (listed.type === "excluded") {
      panic("A regional row is excluded only on its document");
    }
    switch (listed.type) {
      case "built":
      case "detail-unavailable":
        break;
      case "unkeyable":
        recordUnkeyableRow(item);
        return;
      case "court-unread":
        failures.push(
          courtUnreadFailure({
            item,
            rewalk,
            httpStatus:
              unreadCause?.error instanceof AdapterFetchError
                ? (unreadCause.error.httpStatus ?? null)
                : null,
            refusal,
          }),
        );
        return;
      default:
        listed satisfies never;
        panic("Unhandled regional listing row");
    }
    // A document read that failed leaves the row unread under its document
    // id: the pipeline holds the page for it, then stores it listing-only
    // with the typed outcome, and the reconciliation reads it again.
    const { sourceDocumentId } = listed.decision;
    if (unreadCause !== undefined && sourceDocumentId !== undefined) {
      unreadItems.push({
        listing: { ...listed.decision, sourceDocumentId, isListingOnly: true },
        outcome: { type: "unavailable", cause: unreadCause },
      });
      return;
    }
    decisions.push(listed.decision);
  };
  for (const batch of chunkItems(items, FINALDOC_CONCURRENCY)) {
    if (readBudgetSpent()) {
      deferred += batch.length;
      for (const item of batch) {
        await pushListingRow(item);
      }
      continue;
    }
    const built = await Promise.all(
      batch.map(async ({ item, raw }) => ({
        item,
        raw,
        attempt: await Result.tryPromise({
          try: async () => {
            const attempted = await buildPlainTextItem({
              decisionOf: czRegionalBuiltDecision,
              adapterKey: ADAPTER_KEYS.CZ_REGIONAL,

              rawListing: JSON.stringify(raw),
              build: async () =>
                await buildCzRegionalDecision(raw, effectiveSignal),
            });
            return attempted.type === "item_build_failed"
              ? attempted
              : attempted.value;
          },
          // The adapter's own refusal and a read the budget cut short
          // are recovered from below. The caller's cancellation ends
          // the page as a cancelled listing request does, and any other
          // failure halts the page.
          catch: (cause) => {
            if (
              cause instanceof UnpersistableDecisionFieldError ||
              cause instanceof AdapterFetchError
            ) {
              return cause;
            }
            if (effectiveSignal.aborted) {
              return new DOMException("Page read ended", "AbortError");
            }
            return panic("CZ regional decision assembly failed", cause);
          },
        }),
      })),
    );
    signal?.throwIfAborted();
    for (const { item, raw, attempt } of built) {
      if (Result.isError(attempt)) {
        const { error } = attempt;
        if (error instanceof DOMException) {
          deferred += 1;
          await pushListingRow({ item, raw });
          continue;
        }
        // A request the publisher refused for the whole source is no one
        // item's failure; the page stops as a refused listing does. A
        // refusing page served for one document only holds that row.
        if (
          error instanceof AdapterFetchError &&
          !(error instanceof PublisherPageError) &&
          error.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
        ) {
          throw error;
        }
        // One row the adapter refuses, or whose document read failed, must
        // not fail the page and pin the cursor on it. A failed read is an
        // unread row; a refused row is stored listing-only, so the identity
        // is held and the reconciliation asks for the document again, and
        // its failure is recorded for the pipeline to bound.
        observeItemBuildFailure(error, item.jednaciCislo ?? undefined);
        if (error instanceof AdapterFetchError) {
          await pushListingRow({ item, raw }, { kind: "thrown", error });
          continue;
        }
        const failuresBeforeFallback = failures.length;
        await pushListingRow({ item, raw }, undefined, error);
        if (failures.length === failuresBeforeFallback) {
          failures.push(
            itemBuildFailureOf(error, regionalFailureReference(item), rewalk),
          );
        }
        continue;
      }
      const outcome = attempt.value;
      if (outcome.type === "item_build_failed") {
        failures.push({
          kind: ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED,
          reference: item.jednaciCislo ?? null,
        });
        decisions.push(outcome.decision);
        continue;
      }
      // A crawl keeps a listed row whose document did not answer: the
      // observation is durable and `isListingOnly` keeps the document
      // in what a later reconciliation asks for again.
      switch (outcome.type) {
        case "built":
        case "detail-unavailable":
          decisions.push(outcome.decision);
          break;
        case "detail-unread":
          keepUnreadCzRegionalRow(outcome, { decisions, unreadItems });
          break;
        case "unkeyable":
          recordUnkeyableRow(item);
          break;
        case "excluded":
          excluded.push(excludedCzRegionalRow({ raw, slice, ...outcome }));
          break;
        case "court-unread":
          failures.push(
            courtUnreadFailure({
              item,
              rewalk,
              httpStatus: outcome.httpStatus,
            }),
          );
          break;
        default:
          outcome satisfies never;
          panic("Unhandled regional row outcome");
      }
    }
  }
  return { decisions, failures, unreadItems, excluded, deferred };
};

/**
 * Keep a row whose document read failed or was refused unread under its
 * document id: the pipeline holds the page for a failed read as for a thrown
 * one, counting the cycles, then stores the row listing-only. A row keyed on
 * no document id cannot be held unread and is stored listing-only at once.
 */
const keepUnreadCzRegionalRow = (
  { decision, read }: CzRegionalDetailUnread,
  page: { decisions: IngestionResult[]; unreadItems: UnreadListedItem[] },
): void => {
  const { sourceDocumentId } = decision;
  if (sourceDocumentId === undefined) {
    page.decisions.push(decision);
    return;
  }
  page.unreadItems.push({
    listing: { ...decision, sourceDocumentId, isListingOnly: true },
    outcome: read,
  });
};

const excludedCzRegionalRow = ({
  raw,
  slice,
  identityKey,
  reason,
  evidence,
}: {
  raw: unknown;
  slice: string;
} & CzRegionalExclusion): ExcludedListedItem => ({
  identityKey,
  slice,
  payload: raw,
  reason,
  evidence,
});

const czRegionalBuiltDecision = (
  value: CzRegionalBuildResult,
): IngestionResult | undefined => {
  switch (value.type) {
    case "built":
    case "detail-unavailable":
    case "detail-unread":
      return value.decision;
    case "unkeyable":
    case "excluded":
    case "court-unread":
      return undefined;
    default:
      value satisfies never;
      return panic("Unhandled source build outcome");
  }
};

export const czRegionalAdapter = defineSourceAdapter({
  documentStage: "inline",
  key: ADAPTER_KEYS.CZ_REGIONAL,
  sourceSurfaces: CZ_REGIONAL_SOURCE_SURFACES,
  sourceFields: {
    status: "declared",
    fields: CZ_REGIONAL_SOURCE_FIELDS,
    listSourceFields: listCzRegionalSourceFields,
  },
  reparseStoredRaw: reparseCzRegionalStoredRaw,
  language: CZ_REGIONAL_LANGUAGE,
  minRequestIntervalMs: 200,
  // rozhodnuti.justice.cz returns 100 items per page; each
  // needs a finaldoc enrichment fetch. 30s default is too
  // tight for large pages with slow upstream responses.
  pageTimeoutMs: 100_000,

  /**
   * The year endpoint (`/opendata/{year}`) returns exact per-month
   * publication counts, so the source's total is the sum over the years it
   * has published — from October 2020, when the open-data feed began. A
   * failed year returns null rather than a partial sum, because an
   * undercount would read as a coverage gap that does not exist.
   */
  async getTotalCount(signal) {
    try {
      const FIRST_PUBLICATION_YEAR = 2020;
      const currentYear = Temporal.Now.plainDateISO().year;
      let total = 0;
      for (let year = FIRST_PUBLICATION_YEAR; year <= currentYear; year++) {
        const context = {
          adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
          cursor: String(year),
        };
        // oxlint-disable-next-line no-network-await-in-loop/no-network-await-in-loop -- one gated year at a time: after a raised refusal there must be no later send
        const read = await readPublisher(`${BASE_URL}/opendata/${year}`, {
          fetchStage: "listing",
          adapterKey: context.adapterKey,
          signal,
          timeoutMs: ADAPTER_TIMEOUT.REQUEST,
          refusalScope: "source",
        });
        if (read.type !== "present") {
          return read.type === "unavailable" && read.cause.kind === "thrown"
            ? sourceTotalProbeFailed(
                errorTag(read.cause.error),
                read.cause.error,
              )
            : sourceTotalProbeFailed(
                SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS,
                unreadPublisherError({
                  outcome: read,
                  message: "Total request failed",
                  adapterKey: context.adapterKey,
                  cursor: null,
                }),
              );
        }
        // oxlint-disable-next-line no-network-await-in-loop/no-network-await-in-loop -- reads the body of the gated year response above before advancing
        const text = await readPageResponseText(read.value, signal);
        if (text.type !== "present") {
          return sourceTotalProbeFailed(
            SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
            null,
          );
        }
        const checked = readPublisherTextPage<number>({
          ...text.value,
          ...context,
          isEmpty: (sum) => sum === 0,
          inspect: (body) => {
            const parsed = Result.try((): unknown => JSON.parse(body));
            if (parsed.isErr()) {
              return Result.err({ type: "body-did-not-parse" });
            }
            if (!Array.isArray(parsed.value)) {
              return Result.err({ type: "expected-content-invalid" });
            }
            let sum = 0;
            for (const month of parsed.value) {
              if (!isRecord(month) || typeof month["pocet"] !== "number") {
                return Result.err({ type: "expected-content-invalid" });
              }
              sum += month["pocet"];
            }
            return Result.ok(sum);
          },
        });
        const settled = await settleCheckedPublisherPage(
          checked,
          context,
          signal,
        );
        if (settled.isErr()) {
          return sourceTotalProbeFailed(
            settled.error instanceof PublisherPageError &&
              settled.error.classification === "refusal"
              ? SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS
              : SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
            settled.error,
          );
        }
        total += settled.value;
      }
      return sourceTotalRead(total);
    } catch (error) {
      return {
        type: "probe-failed",
        errorTag: errorTag(error),
        refusal: sourceTotalRefusalOf(error),
      };
    }
  },

  /**
   * The publisher lists each day independently of the crawl cursor, so what a
   * day contains is answerable without re-crawling it: enumerate the day, key
   * each item the way the ingest would, and compare against what is held.
   */
  buildStoredDocument: async ({ stored, signal }) => {
    const parts = decodeSourceRawEnvelope(new TextDecoder().decode(stored.raw));
    const payload = parts === null ? null : parsedPart(parts, RAW_PART.LISTING);
    const identity = czRegionalListingIdentity(payload);
    if (
      identity.type !== "document" ||
      identity.sourceDocumentId !== stored.sourceDocumentId
    ) {
      return {
        type: "incomplete-locator",
        detail:
          "Stored payload does not retain this regional-court listing row",
      };
    }
    const built = await buildCzRegionalFromPayload(payload, signal);
    const retainedChain = parts?.[RAW_PART.CHAIN];
    if (built.type !== "built" || retainedChain === undefined) {
      return built;
    }
    const fresh =
      built.decision.sourceRaw === undefined
        ? null
        : decodeSourceRawEnvelope(built.decision.sourceRaw);
    if (fresh === null) {
      return {
        type: "incomplete-locator",
        detail: "Fresh regional document did not retain its raw envelope",
      };
    }
    const reparsed = reparseCzRegionalStoredRaw({
      ...stored,
      raw: new TextEncoder().encode(
        encodeSourceRawEnvelope({
          ...fresh,
          [RAW_PART.CHAIN]: retainedChain,
        }),
      ),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    });
    return reparsed.type === "parsed"
      ? { type: "built", decision: plainTextIngestionResult(reparsed.result) }
      : {
          type: "incomplete-locator",
          detail: "Retained regional chain could not be rebuilt",
        };
  },
  reconciliation: {
    // Publisher identity and content fields exclude listing position, query decoration, and repair aliases.
    revisionOf: (payload) =>
      isRecord(payload)
        ? {
            jednaciCislo: payload["jednaciCislo"],
            ecli: payload["ecli"],
            soud: payload["soud"],
            autor: payload["autor"],
            predmetRizeni: payload["predmetRizeni"],
            datumVydani: payload["datumVydani"],
            datumZverejneni: payload["datumZverejneni"],
            klicovaSlova: payload["klicovaSlova"],
            zminenaUstanoveni: payload["zminenaUstanoveni"],
            odkaz: payload["odkaz"],
          }
        : null,
    firstSlice: CZ_REGIONAL_FEED_START,
    ...czRegionalDaySlices.walk,
    tipWindowDays: CZ_REGIONAL_TIP_WINDOW_DAYS,
    // A row whose linked document did not come back is marked
    // `isListingOnly`; unset, that stub would count as held and its document
    // would never be asked for again. A row the publisher links no document
    // for is not marked and stays held: there is nothing left to ask for, and
    // re-listing it on every pass would never let the day settle.
    heldRequiresDetail: true,
    // Rows stored before the envelope hold the document alone; the day
    // listing restates the row that keyed them.
    recapture: {
      lookupOf: czRegionalRecaptureLookupOf,
      listLookup: listCzRegionalSlicePage,
      matchesStored: czRegionalMatchesStored,
      recaptureStoredRaw: recaptureCzRegionalStoredRaw,
    },
    listSlicePage: listCzRegionalSlicePage,
    buildDecision: buildCzRegionalFromPayload,
  },

  async fetchPage(cursor, _config, signal) {
    const cursorState = cursor ? parseCursor(cursor) : Result.ok(null);
    if (cursorState.isErr()) {
      return Result.err(
        adapterCatch(ADAPTER_KEYS.CZ_REGIONAL, cursor)(cursorState.error),
      );
    }
    return await Result.tryPromise({
      try: async () => {
        const readBudget = AbortSignal.timeout(CZ_REGIONAL_PAGE_READ_BUDGET_MS);
        const effectiveSignal = signal
          ? AbortSignal.any([signal, readBudget])
          : readBudget;
        // The page's own budget passed, as opposed to the caller's signal
        // (the cycle deadline or a cancellation), which fails the page.
        const readBudgetSpent = (): boolean =>
          readBudget.aborted && signal?.aborted !== true;

        const state = cursorState.value ?? {
          date: defaultDate(),
          page: 0,
          emptyDays: 0,
        };

        const fetchT0 = performance.now();

        // A listing the budget cuts short fails the page: nothing was read,
        // so the cursor holds.
        const responseResult = await fetchListPage({
          cursor,
          signal: effectiveSignal,
          state,
        });
        if (Result.isError(responseResult)) {
          if (signal?.aborted) {
            throw new DOMException("Cycle aborted", "AbortError");
          }
          if (isTimeoutError(responseResult.error.cause)) {
            getIngestionDiagnosticsSink().warn(
              "case_law.ingestion.page_timeout_exhausted",
              {
                adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
                page: state.page,
                date: state.date,
                retries: LIST_FETCH_RETRIES,
              },
            );
          }
          throw responseResult.error;
        }
        const listing = responseResult.value;

        const read = await readCzRegionalPage(listing, cursor);
        switch (read.type) {
          case "absent": {
            const today = todayIso();
            const empty = state.emptyDays + 1;
            const skip = gapSkipDays(empty);
            const next = advanceDate(state.date, skip);
            return {
              decisions: [],
              publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              nextCursor:
                next <= today
                  ? makeCursor({ date: next, page: 0, emptyDays: empty })
                  : makeCursor({ date: today, page: 0, emptyDays: 0 }),
            };
          }
          case "unavailable":
            throw read.error;
          case "present":
            break;
          default:
            read satisfies never;
            return panic("Unhandled regional page read");
        }
        const json = read.page;
        const listed = readCzRegionalListingItems(json.items, state.date);

        const { decisions, failures, unreadItems, excluded, deferred } =
          await buildCzRegionalPageItems({
            slice: state.date,
            items: listed.items,
            initialFailures: listed.failures,
            readBudgetSpent,
            effectiveSignal,
            signal,
          });
        if (deferred > 0) {
          getIngestionDiagnosticsSink().warn(
            "case_law.ingestion.document_budget_exhausted",
            {
              adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
              page: state.page,
              date: state.date,
              deferred,
              items: listed.items.length,
            },
          );
        }

        const fetchMs = Math.round(performance.now() - fetchT0);
        getIngestionDiagnosticsSink().info(
          "case_law.ingestion.page_completed",
          {
            adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
            page: state.page,
            date: state.date,
            decisions: decisions.length,
            items: listed.items.length,
            excluded: excluded.length,
            totalMs: fetchMs,
          },
        );

        return {
          decisions,
          itemBuildFailures: failures,
          ...(unreadItems.length === 0 ? {} : { unreadItems }),
          ...(excluded.length === 0 ? {} : { excludedItems: excluded }),
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          nextCursor: nextCzRegionalListingCursor({
            state,
            totalPages: json.totalPages,
            hasResults: json.items.length > 0,
          }),
        };
      },
      catch: adapterCatch(ADAPTER_KEYS.CZ_REGIONAL, cursor),
    });
  },
});
