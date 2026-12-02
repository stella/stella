import { Result } from "better-result";
import * as v from "valibot";

import {
  readBodyBytes,
  readPublisher,
  unreadPublisherError,
} from "@stll/case-law-adapters/publisher-read";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { restrictOutboundUrl } from "@stll/case-law-ingestion-core/restrict-outbound-url";
import { ZipArchive } from "@stll/docx-core/zip";
import { load } from "@stll/html";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import type { Temporal } from "@stll/time";

import { INGESTION_USER_AGENT } from "@/api/lib/case-law/ingestion-user-agent";

import {
  FIRST_COURT_ADMISSIBILITY_DAY,
  HUDOC_COMMISSION_BRANCH,
  HUDOC_DOCUMENT_PATH,
  HUDOC_ORIGIN,
  HUDOC_ROW,
  HUDOC_SELECT,
  hudocDecisionKind,
  type HudocLanguage,
  hudocQuarantineId,
  hudocQuarantinePayload,
  type HudocRow,
  indexedHudocItemId,
  resolveHudocItemId,
} from "./coe-echr-record";

export const ECHR_KEY = ADAPTER_KEYS.COE_ECHR;
const HUDOC_QUERY_PATH = "/app/query/results";
const HUDOC_SCOPE = `contentsitename:ECHR AND (((doctype=HEJUD OR doctype=HFJUD) AND documentcollectionid="JUDGMENTS") OR ((doctype=HEDEC OR doctype=HFDEC) AND documentcollectionid="DECISIONS" AND (NOT doctypebranch=${HUDOC_COMMISSION_BRANCH}) AND kpdate>="${FIRST_COURT_ADMISSIBILITY_DAY}T00:00:00.0Z"))`;
export const HUDOC_RESULT_CAP = 10_000;
export const HUDOC_LIST_PAGE_SIZE = 200;
export const HUDOC_TIMEOUT_MS = 30_000;

export const hudocFailure = (message: string, cursor: string | null = null) =>
  new AdapterFetchError({ message, adapterKey: ECHR_KEY, cursor });

class HudocDailyResultCapError extends AdapterFetchError {
  constructor(window: HudocWindow, count: number) {
    super({
      message: `HUDOC day and language exceed the publisher result cap: ${window.from.toString()}, ${window.language}, ${count}`,
      adapterKey: ECHR_KEY,
      cursor: null,
      stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
    });
    this.name = "HudocDailyResultCapError";
  }
}

const isChallengeHtml = (raw: string): boolean => {
  if (!raw.trimStart().startsWith("<")) {
    return false;
  }
  const $ = load(raw);
  return (
    $(
      "#challenge-form, #cf-challenge-running, #cf-error-details, #cf-please-wait",
    ).length > 0 ||
    (raw.includes("_cf_chl_opt") &&
      /<title>\s*Just a moment\.\.\.\s*<\/title>/iu.test(raw))
  );
};

const interstitial = (response: Response) => {
  const retryAfter = response.headers.get("Retry-After");
  return new AdapterFetchError({
    message: "HUDOC returned an interstitial instead of the publisher payload",
    adapterKey: ECHR_KEY,
    cursor: null,
    httpStatus: response.status,
    stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    ...(retryAfter === null ? {} : { retryAfter }),
  });
};

export const readHudoc = async (url: URL, signal?: AbortSignal) => {
  const target = restrictOutboundUrl({
    rawUrl: url.toString(),
    hostPolicy: {
      type: "exact-origin",
      origins: ["https://hudoc.echr.coe.int"],
    },
  });
  if (target === null) {
    throw hudocFailure("HUDOC URL is outside the publisher origin");
  }
  const isDocument = url.pathname === HUDOC_DOCUMENT_PATH;
  const outcome = await readPublisher(target, {
    adapterKey: ECHR_KEY,
    fetchStage: isDocument ? "document" : "listing",
    refusalMode: "stop-refusal",
    refusalScope: "source",
    isRateLimitRedirect: (response) =>
      response.headers.get("cf-mitigated") === "challenge",
    redirect: "error",
    timeoutMs: HUDOC_TIMEOUT_MS,
    signal,
    headers: { "User-Agent": INGESTION_USER_AGENT },
  });
  const bytes = await readBodyBytes(outcome, signal);
  if (bytes.type === "refused") {
    throw unreadPublisherError({
      message: "HUDOC refused the publisher request",
      adapterKey: ECHR_KEY,
      cursor: null,
      outcome: bytes,
    });
  }
  if (outcome.type === "present" && bytes.type === "present") {
    if (isDocument && outcome.value.status === 200) {
      const directory = ZipArchive.readDirectory(bytes.value);
      // A structurally recognized ZIP may still be unreadable by the DOCX parser.
      if (directory.isErr() && directory.error.reason === "malformed") {
        throw interstitial(outcome.value);
      }
    } else if (
      isChallengeHtml(
        new TextDecoder().decode(bytes.value.subarray(0, 64 * 1024)),
      )
    ) {
      throw interstitial(outcome.value);
    }
  }
  return bytes;
};

type HudocWindow = {
  from: Temporal.PlainDate;
  to: Temporal.PlainDate;
  language: HudocLanguage;
};
type ListingCoordinates = {
  window?: HudocWindow;
  start: number;
  length: number;
};
const queryUrl = ({ window, start, length }: ListingCoordinates): URL => {
  const query =
    window === undefined
      ? `${HUDOC_SCOPE} AND (languageisocode="ENG" OR languageisocode="FRE")`
      : `${HUDOC_SCOPE} AND (languageisocode="${window.language}") AND (kpdate>="${window.from.toString()}T00:00:00.0Z" AND kpdate<"${window.to.add({ days: 1 }).toString()}T00:00:00.0Z")`;
  const url = new URL(HUDOC_QUERY_PATH, HUDOC_ORIGIN);
  url.search = new URLSearchParams({
    query,
    select: HUDOC_SELECT,
    sort: "itemid Ascending",
    start: String(start),
    length: String(length),
  }).toString();
  return url;
};

const HUDOC_LISTING = v.object({
  resultcount: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  results: v.array(v.unknown()),
});

type HudocListedRow =
  | {
      type: "keyed";
      row: HudocRow;
      sourceDocumentId: string;
      indexedId: string | undefined;
    }
  | {
      type: "quarantine";
      payload: ReturnType<typeof hudocQuarantinePayload>;
      sourceDocumentId: string;
      indexedId: undefined;
    };

const classifyHudocListing = (
  results: readonly unknown[],
  window: HudocWindow | undefined,
): HudocListedRow[] => {
  const rows: HudocListedRow[] = [];
  const from = window?.from.toString();
  const to = window?.to.toString();
  let previous: string | undefined;
  for (const raw of results) {
    const parsed = v.safeParse(HUDOC_ROW, raw);
    if (parsed.success) {
      const row = parsed.output;
      const day = row.columns.kpdate.slice(0, 10);
      if (
        hudocDecisionKind(row) === undefined ||
        (window !== undefined &&
          from !== undefined &&
          to !== undefined &&
          (row.columns.languageisocode !== window.language ||
            day < from ||
            day > to))
      ) {
        throw hudocFailure("HUDOC listing contains a row outside its query");
      }
      const sourceDocumentId = resolveHudocItemId(row);
      if (sourceDocumentId !== undefined) {
        const indexedId = indexedHudocItemId(row);
        // Only a valid primary itemid is an ordering coordinate. The
        // alternate locator can identify a row without deciding its position.
        if (indexedId !== undefined) {
          if (previous !== undefined && previous >= indexedId) {
            throw hudocFailure(
              "HUDOC listing did not return increasing document identities",
            );
          }
          previous = indexedId;
        }
        rows.push({ type: "keyed", row, sourceDocumentId, indexedId });
        continue;
      }
    }
    // The total-count probe needs the envelope count even if the single
    // listed row is malformed. A dated listing has a trusted language
    // coordinate, so it can also retain the row for repair.
    if (window !== undefined) {
      const payload = hudocQuarantinePayload(raw, window.language);
      rows.push({
        type: "quarantine",
        payload,
        sourceDocumentId: hudocQuarantineId(payload),
        indexedId: undefined,
      });
    }
  }
  return rows;
};

const listHudoc = async (
  coordinates: ListingCoordinates,
  signal?: AbortSignal,
) => {
  const url = queryUrl(coordinates);
  const outcome = await readHudoc(url, signal);
  if (outcome.type !== "present") {
    throw unreadPublisherError({
      outcome,
      adapterKey: ECHR_KEY,
      cursor: null,
      message: "HUDOC listing did not answer",
    });
  }
  const json = Result.try((): unknown =>
    JSON.parse(new TextDecoder().decode(outcome.value)),
  );
  if (json.isErr()) {
    throw hudocFailure("HUDOC listing response is not JSON");
  }
  const parsed = v.safeParse(HUDOC_LISTING, json.value);
  if (!parsed.success) {
    throw hudocFailure("HUDOC listing response has an invalid shape");
  }
  const { resultcount, results } = parsed.output;
  const expected = Math.min(
    coordinates.length,
    Math.max(0, resultcount - coordinates.start),
  );
  if (results.length !== expected) {
    throw hudocFailure(
      "HUDOC listing does not match its query or reported count",
    );
  }
  return {
    rows: classifyHudocListing(results, coordinates.window),
    count: resultcount,
    sourceUrl: url.toString(),
  };
};

export const readHudocTotal = async (signal: AbortSignal) =>
  (await listHudoc({ start: 0, length: 1 }, signal)).count;

type HudocPageOptions = {
  window: HudocWindow;
  page: number;
  pageSize: number;
  signal?: AbortSignal | undefined;
};
type HudocListingPage = Awaited<ReturnType<typeof listHudoc>> & {
  totalPages: number;
};

const partition = async (
  window: HudocWindow,
  count: number,
  signal?: AbortSignal,
): Promise<{ window: HudocWindow; count: number }[]> => {
  if (count <= HUDOC_RESULT_CAP) {
    return [{ window, count }];
  }
  const days = window.from.until(window.to).days;
  if (days === 0) {
    throw new HudocDailyResultCapError(window, count);
  }
  const midpoint = window.from.add({ days: Math.floor(days / 2) });
  const left = { ...window, to: midpoint };
  const right = { ...window, from: midpoint.add({ days: 1 }) };
  const leftCount = (
    await listHudoc({ window: left, start: 0, length: 1 }, signal)
  ).count;
  const rightCount = (
    await listHudoc({ window: right, start: 0, length: 1 }, signal)
  ).count;
  if (leftCount + rightCount !== count) {
    throw hudocFailure(
      "HUDOC date partition does not reconcile to the parent count",
    );
  }
  return [
    ...(await partition(left, leftCount, signal)),
    ...(await partition(right, rightCount, signal)),
  ];
};

/** Split only over-cap windows. Each side occupies an integral number of logical pages. */
export const listHudocWindowPage = async ({
  window,
  page,
  pageSize,
  signal,
}: HudocPageOptions): Promise<HudocListingPage> => {
  const offset = page * pageSize;
  const rootCoordinates =
    offset < HUDOC_RESULT_CAP
      ? { start: offset, length: Math.min(pageSize, HUDOC_RESULT_CAP - offset) }
      : { start: 0, length: 1 };
  const root = await listHudoc({ window, ...rootCoordinates }, signal);
  if (root.count <= HUDOC_RESULT_CAP) {
    return {
      ...root,
      rows: offset < HUDOC_RESULT_CAP ? root.rows : [],
      totalPages: Math.ceil(root.count / pageSize),
    };
  }
  const leaves = await partition(window, root.count, signal);
  const totalPages = leaves.reduce(
    (sum, leaf) => sum + Math.ceil(leaf.count / pageSize),
    0,
  );
  let index = page;
  for (const leaf of leaves) {
    const pages = Math.ceil(leaf.count / pageSize);
    if (index < pages) {
      const start = index * pageSize;
      const length = Math.min(pageSize, HUDOC_RESULT_CAP - start);
      const selected = await listHudoc(
        { window: leaf.window, start, length },
        signal,
      );
      if (selected.count !== leaf.count) {
        throw hudocFailure(
          "HUDOC result count changed while paging a partition",
        );
      }
      return { ...selected, count: root.count, totalPages };
    }
    index -= pages;
  }
  return { ...root, rows: [], totalPages };
};
