// parser-output-unchanged: The listing window ends on its last day; each decision is parsed as before.
// parser-output-unchanged: Publisher holds affect request timing and refused reads only.
// parser-output-unchanged: Naming the transport bytes before their existing checked read preserves each parsed response.
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  type PublisherPageEvidence,
  readLivePublisherPage,
} from "@stll/case-law-adapters/publisher-page";
import {
  readBodyBytes,
  readPublisher,
  unreadPublisherError,
} from "@stll/case-law-adapters/publisher-read";
import { adapterCatch } from "@stll/case-law-adapters/utils";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import type { ReadOutcome } from "@stll/case-law-ingestion-core/read-outcome";
import { restrictOutboundUrl } from "@stll/case-law-ingestion-core/restrict-outbound-url";
import { ZipArchive } from "@stll/docx-core/zip";
import { decodeBytes } from "@stll/mojibake/charsets";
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
const HUDOC_RESULT_CAP = 10_000;
export const HUDOC_LIST_PAGE_SIZE = 200;
const HUDOC_TIMEOUT_MS = 30_000;

export const hudocFailure = (message: string, cursor: string | null = null) =>
  new AdapterFetchError({ message, adapterKey: ECHR_KEY, cursor });

class HudocDailyResultCapError extends AdapterFetchError {
  constructor(window: HudocWindow, count: number) {
    super({
      message: `HUDOC day and language exceed the publisher result cap: ${window.from.toString()}, ${window.language}, ${count}`,
      adapterKey: ECHR_KEY,
      cursor: null,
    });
    this.name = "HudocDailyResultCapError";
  }
}

/** A refusal is this read's typed failure, never a read outcome. */
type HudocRead<TValue> = Exclude<ReadOutcome<TValue>, { type: "refused" }>;

type HudocPage<TValue> = {
  inspect: (body: Uint8Array) => Result<TValue, PublisherPageEvidence>;
  /** Whether a valid answer would settle the request without content. */
  isEmpty: (value: TValue) => boolean;
};

/**
 * Read one HUDOC response through the shared page check, which owns challenge
 * and refusal classification.
 */
export const readHudoc = async <TValue>(
  url: URL,
  { inspect, isEmpty }: HudocPage<TValue>,
  signal?: AbortSignal,
): Promise<Result<HudocRead<TValue>, AdapterFetchError>> => {
  const target = restrictOutboundUrl({
    rawUrl: url.toString(),
    hostPolicy: {
      type: "exact-origin",
      origins: ["https://hudoc.echr.coe.int"],
    },
  });
  if (target === null) {
    return panic("HUDOC URL is outside the publisher origin");
  }
  // A stopping refusal is thrown by the publisher read; it is this read's
  // typed failure, not an exception its callers must catch.
  const read = await Result.tryPromise({
    try: async () => {
      const outcome = await readPublisher(target, {
        adapterKey: ECHR_KEY,
        fetchStage:
          url.pathname === HUDOC_DOCUMENT_PATH ? "document" : "listing",
        refusalMode: "stop-refusal",
        refusalScope: "source",
        redirect: "error",
        timeoutMs: HUDOC_TIMEOUT_MS,
        signal,
        headers: { "User-Agent": INGESTION_USER_AGENT },
      });
      const bytes = await readBodyBytes(outcome, signal);
      return { outcome, bytes };
    },
    catch: adapterCatch(ECHR_KEY, null),
  });
  if (read.isErr()) {
    return Result.err(read.error);
  }
  const { outcome, bytes } = read.value;
  switch (bytes.type) {
    case "refused":
      return Result.err(
        unreadPublisherError({
          message: "HUDOC refused the publisher request",
          adapterKey: ECHR_KEY,
          cursor: null,
          outcome: bytes,
        }),
      );
    case "absent":
      return Result.ok(bytes);
    case "unavailable":
      if (bytes.cause.kind !== "empty-body" || outcome.type !== "present") {
        return Result.ok(bytes);
      }
      break;
    case "present":
      break;
    default:
      bytes satisfies never;
      return panic("Unhandled HUDOC body read");
  }
  if (outcome.type !== "present") {
    return panic("A HUDOC body was read without a response");
  }
  const checked = await readLivePublisherPage({
    signal,
    adapterKey: ECHR_KEY,
    cursor: null,
    headers: outcome.value.headers,
    httpStatus: outcome.value.status,
    body: bytes.type === "present" ? bytes.value : new Uint8Array(),
    inspect,
    isEmpty,
  });
  if (checked.isOk()) {
    return Result.ok({ type: "present", value: checked.value });
  }
  // An empty body is checked for refusal evidence only; without it, it stays
  // the transport's unavailable outcome.
  return bytes.type === "unavailable" &&
    checked.error.classification !== "refusal"
    ? Result.ok(bytes)
    : Result.err(checked.error);
};

/** The conversion route answers a DOCX; a ZIP the parser cannot read is still one. */
export const HUDOC_DOCUMENT_PAGE = {
  inspect: (body) => {
    const directory = ZipArchive.readDirectory(body);
    return directory.isErr() && directory.error.reason === "malformed"
      ? Result.err({
          type: "expected-content-missing",
          message: "HUDOC answered the conversion route without a ZIP archive",
        })
      : Result.ok(body);
  },
  isEmpty: () => false,
} satisfies HudocPage<Uint8Array>;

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
/** The publisher compares dates by day and includes the day either bound
 * names, whatever the operator, so the upper bound is the window's last day. */
const queryUrl = ({ window, start, length }: ListingCoordinates): URL => {
  const query =
    window === undefined
      ? `${HUDOC_SCOPE} AND (languageisocode="ENG" OR languageisocode="FRE")`
      : `${HUDOC_SCOPE} AND (languageisocode="${window.language}") AND (kpdate>="${window.from.toString()}T00:00:00.0Z" AND kpdate<="${window.to.toString()}T00:00:00.0Z")`;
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

const HUDOC_LISTING_PAGE = {
  inspect: (body) => {
    const contents = decodeBytes(body, "utf-8");
    if (contents === null) {
      return Result.err({
        type: "body-did-not-parse",
        message: "HUDOC listing response is not valid UTF-8",
      });
    }
    const json = Result.try((): unknown =>
      JSON.parse(contents.replace(/^\uFEFF/u, "")),
    );
    if (json.isErr()) {
      return Result.err({
        type: "body-did-not-parse",
        message: "HUDOC listing response is not JSON",
      });
    }
    const parsed = v.safeParse(HUDOC_LISTING, json.value);
    return parsed.success
      ? Result.ok(parsed.output)
      : Result.err({
          type: "expected-content-invalid",
          message: "HUDOC listing response has an invalid shape",
        });
  },
  isEmpty: ({ results }) => results.length === 0,
} satisfies HudocPage<v.InferOutput<typeof HUDOC_LISTING>>;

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
): Result<HudocListedRow[], AdapterFetchError> => {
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
        return Result.err(
          hudocFailure("HUDOC listing contains a row outside its query"),
        );
      }
      const sourceDocumentId = resolveHudocItemId(row);
      if (sourceDocumentId !== undefined) {
        const indexedId = indexedHudocItemId(row);
        // Only a valid primary itemid is an ordering coordinate. The
        // alternate locator can identify a row without deciding its position.
        if (indexedId !== undefined) {
          if (previous !== undefined && previous >= indexedId) {
            return Result.err(
              hudocFailure(
                "HUDOC listing did not return increasing document identities",
              ),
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
  return Result.ok(rows);
};

type HudocListing = {
  rows: HudocListedRow[];
  count: number;
  sourceUrl: string;
};

const listHudoc = async (
  coordinates: ListingCoordinates,
  signal?: AbortSignal,
): Promise<Result<HudocListing, AdapterFetchError>> => {
  const url = queryUrl(coordinates);
  const response = await readHudoc(url, HUDOC_LISTING_PAGE, signal);
  if (response.isErr()) {
    return Result.err(response.error);
  }
  const outcome = response.value;
  if (outcome.type !== "present") {
    return Result.err(
      unreadPublisherError({
        outcome,
        adapterKey: ECHR_KEY,
        cursor: null,
        message: "HUDOC listing did not answer",
      }),
    );
  }
  const { resultcount, results } = outcome.value;
  const expected = Math.min(
    coordinates.length,
    Math.max(0, resultcount - coordinates.start),
  );
  if (results.length !== expected) {
    return Result.err(
      hudocFailure("HUDOC listing does not match its query or reported count"),
    );
  }
  return classifyHudocListing(results, coordinates.window).map((rows) => ({
    rows,
    count: resultcount,
    sourceUrl: url.toString(),
  }));
};

export const readHudocTotal = async (signal: AbortSignal) =>
  (await listHudoc({ start: 0, length: 1 }, signal)).map(({ count }) => count);

type HudocPageOptions = {
  window: HudocWindow;
  page: number;
  pageSize: number;
  signal?: AbortSignal | undefined;
};
type HudocPartition = { window: HudocWindow; count: number };

const partition = async (
  window: HudocWindow,
  count: number,
  signal?: AbortSignal,
): Promise<Result<HudocPartition[], AdapterFetchError>> =>
  Result.gen(async function* () {
    if (count <= HUDOC_RESULT_CAP) {
      return Result.ok([{ window, count }]);
    }
    const days = window.from.until(window.to).days;
    if (days === 0) {
      return Result.err(new HudocDailyResultCapError(window, count));
    }
    const midpoint = window.from.add({ days: Math.floor(days / 2) });
    const left = { ...window, to: midpoint };
    const right = { ...window, from: midpoint.add({ days: 1 }) };
    const { count: leftCount } = yield* Result.await(
      listHudoc({ window: left, start: 0, length: 1 }, signal),
    );
    const { count: rightCount } = yield* Result.await(
      listHudoc({ window: right, start: 0, length: 1 }, signal),
    );
    if (leftCount + rightCount !== count) {
      return Result.err(
        hudocFailure(
          "HUDOC date partition does not reconcile to the parent count",
        ),
      );
    }
    const leftPartitions = yield* Result.await(
      partition(left, leftCount, signal),
    );
    const rightPartitions = yield* Result.await(
      partition(right, rightCount, signal),
    );
    return Result.ok([...leftPartitions, ...rightPartitions]);
  });

/** Split only over-cap windows. Each side occupies an integral number of logical pages. */
export const readHudocWindowPage = async ({
  window,
  page,
  pageSize,
  signal,
}: HudocPageOptions) =>
  await Result.gen(async function* () {
    const offset = page * pageSize;
    const rootCoordinates =
      offset < HUDOC_RESULT_CAP
        ? {
            start: offset,
            length: Math.min(pageSize, HUDOC_RESULT_CAP - offset),
          }
        : { start: 0, length: 1 };
    const root = yield* Result.await(
      listHudoc({ window, ...rootCoordinates }, signal),
    );
    if (root.count <= HUDOC_RESULT_CAP) {
      return Result.ok({
        ...root,
        rows: offset < HUDOC_RESULT_CAP ? root.rows : [],
        totalPages: Math.ceil(root.count / pageSize),
      });
    }
    const leaves = yield* Result.await(partition(window, root.count, signal));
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
        const selected = yield* Result.await(
          listHudoc({ window: leaf.window, start, length }, signal),
        );
        if (selected.count !== leaf.count) {
          return Result.err(
            hudocFailure("HUDOC result count changed while paging a partition"),
          );
        }
        return Result.ok({ ...selected, count: root.count, totalPages });
      }
      index -= pages;
    }
    return Result.ok({ ...root, rows: [], totalPages });
  });

/** The reconciliation protocol rejects with the typed publisher error on failure. */
export const listHudocWindowPage = async (options: HudocPageOptions) => {
  const listed = await readHudocWindowPage(options);
  return listed.isOk() ? listed.value : await Promise.reject(listed.error);
};
