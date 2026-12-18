/**
 * The docket of an insolvency proceeding someone looks up: its filings with
 * their documents, and its incidental disputes.
 *
 * The register's services answer a proceeding's state but not its filings, so
 * the docket is read from the proceeding's public page: one page for one
 * lookup, paid from the register's lookup budget and kept for a short while.
 * Nothing here follows a link or walks the register.
 */
import { Result, TaggedError } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import { PUBLIC_SITE_ORIGIN } from "@stll/api-contract/public-site";
import type { CzInsolvencyFileNumber } from "@stll/business-registries/entity-checks";
import {
  observeRegistryRequest,
  type RegistryRequestObservation,
} from "@stll/business-registries/shared/request-observer";
import { BoundedLruCache } from "@stll/collation";
import { declareFingerprintFields } from "@stll/errors";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import { sha256Base64Url } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { safeOutboundFetchStream } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";

import {
  ISIR_ORIGIN,
  type IsirDocket,
  type IsirFiling,
  readIsirDocketPage,
} from "./isir-docket-page";
import {
  ISIR_LOOKUP_REFUSAL,
  type IsirLookupBudgetError,
  reserveIsirPage,
} from "./isir-lookup-budget";

const DETAIL_PATH = "/isir/ueu/evidence_upadcu_detail.do";
const DETAIL_ID = /^[0-9A-F]{32}$/iu;
/** Every filing of sections A to D, and the first claims page only. */
const WHOLE_SECTIONS = {
  actSheet: "A",
  pageA: "all",
  pageB: "all",
  pageC: "all",
  pageD: "all",
  pageP: "1",
} as const;

/** The longest dockets, with thousands of filings, take about 10 MB. */
const PAGE_MAX_BYTES = 24 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 45_000;
export const DOCKET_CACHE_MS = 15 * 60_000;
const DOCKET_CACHE_ENTRIES = 16;
/** How long one answer waits for a page; the read goes on for the next one. */
const DOCKET_WAIT_MS = 25_000;
/** Pages held in memory at once while they are read. */
export const DOCKET_READS_AT_ONCE = 4;

const UNREADABLE_PAGE_FAILURE = failureSink({
  event: "businessregistries.isir.docket_page_unreadable",
  expected: [],
});

/** Filings one answer lists. */
export const ISIR_FILINGS_PAGE_SIZE = 50;

const ISIR_DOCKET_FAILURES = {
  /** The day's budget for the register is spent. */
  SPENT: "daily_limit_reached",
  /** The register did not answer, or cannot be asked right now. */
  UNAVAILABLE: "register_unavailable",
  /** The register's page is not one this reader knows. */
  UNREADABLE: "page_not_readable",
} as const;

type IsirDocketFailure =
  (typeof ISIR_DOCKET_FAILURES)[keyof typeof ISIR_DOCKET_FAILURES];

const FAILURE_HINTS = {
  daily_limit_reached:
    "Open source_url for the filings, or repeat the lookup tomorrow.",
  register_unavailable:
    "Repeat the lookup later, or open source_url for the filings.",
  page_not_readable:
    "Don't retry; open source_url for the filings and disputes.",
} as const satisfies Record<IsirDocketFailure, string>;

export const ISIR_DOCKET_OUTPUT = v.variant("status", [
  v.strictObject({
    status: v.literal("listed"),
    readAt: v.string(),
    disputes: v.pipe(
      v.nullable(
        v.array(
          v.strictObject({
            fileNumber: v.string(),
            openedAt: v.string(),
            latestFilingAt: v.string(),
            filings: v.number(),
          }),
        ),
      ),
      v.description(
        "Incidental disputes (ICm), on the first page only. Look one up with cz-infosoud, passing this proceeding's court (the name, not courtCode).",
      ),
    ),
    filings: v.pipe(
      v.array(
        v.strictObject({
          number: v.string(),
          publishedAt: v.string(),
          title: v.string(),
          earlierEntries: v.array(
            v.strictObject({ publishedAt: v.string(), title: v.string() }),
          ),
          documentUrl: v.nullable(v.string()),
          attachmentUrl: v.nullable(v.string()),
          finalOn: v.array(v.string()),
          disputeFileNumber: v.nullable(v.string()),
          appealFileNumber: v.nullable(v.string()),
        }),
      ),
      v.description(
        "Filings of sections A to D, newest first. Creditors' claims (section P) are only at source_url.",
      ),
    ),
    filingsTotal: v.number(),
    nextCursor: v.nullable(v.string()),
  }),
  v.strictObject({
    status: v.literal("unavailable"),
    reason: v.picklist(Object.values(ISIR_DOCKET_FAILURES)),
    hint: v.string(),
  }),
]);

type IsirDocketAnswer = v.InferOutput<typeof ISIR_DOCKET_OUTPUT>;

class IsirDocketError extends TaggedError("IsirDocketError")<{
  message: string;
  reason: IsirDocketFailure;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const refused = (reason: IsirDocketFailure, message: string) =>
  Result.err(new IsirDocketError({ message, reason }));

/** The proceeding's public page with sections A to D whole, or null. */
export const isirDocketPageUrl = (sourceUrl: string): string | null => {
  const source = URL.parse(sourceUrl);
  const id = source?.searchParams.get("id") ?? "";
  if (
    source === null ||
    source.origin !== ISIR_ORIGIN ||
    source.pathname !== DETAIL_PATH ||
    !DETAIL_ID.test(id)
  ) {
    return null;
  }
  const page = new URL(DETAIL_PATH, ISIR_ORIGIN);
  page.search = new URLSearchParams({ id, ...WHOLE_SECTIONS }).toString();
  return page.href;
};

type ReadDocket = { docket: IsirDocket; readAt: string };
type DocketRead = Result<ReadDocket, IsirDocketError>;

type DocketRequest = {
  fileNumber: CzInsolvencyFileNumber;
  sourceUrl: string;
  permit: ThirdPartyOutboundPermit;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
};

type IsirDocketReaderDependencies = {
  reservePage: (
    signal: AbortSignal | undefined,
  ) => Promise<Result<void, IsirLookupBudgetError>>;
  fetchStream: typeof safeOutboundFetchStream;
  now: () => Temporal.Instant;
};

/** The read's answer, or a refusal once the one asking stops waiting. */
const untilAborted = async (
  reading: Promise<DocketRead>,
  signal: AbortSignal,
): Promise<DocketRead> => {
  const { promise: stopped, resolve } = Promise.withResolvers<DocketRead>();
  const stop = () => {
    resolve(
      refused(
        ISIR_DOCKET_FAILURES.UNAVAILABLE,
        "The proceeding's page is still being read",
      ),
    );
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([reading, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
};

/**
 * Reads dockets, each once for everyone who asks within the cache's time. A
 * failed read is not kept.
 */
export const createIsirDocketReader = ({
  reservePage,
  fetchStream,
  now,
}: IsirDocketReaderDependencies) => {
  const kept = new BoundedLruCache<
    string,
    { read: ReadDocket; expiresAtMs: number }
  >(DOCKET_CACHE_ENTRIES);
  const inFlight = new Map<string, Promise<DocketRead>>();

  const load = async (
    url: string,
    { fileNumber, permit, observer }: DocketRequest,
  ): Promise<DocketRead> => {
    // The read is shared, so one caller leaving does not end it for the others.
    const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);
    const reservation = await reservePage(signal);
    if (reservation.isErr()) {
      return refused(
        reservation.error.reason === ISIR_LOOKUP_REFUSAL.SPENT
          ? ISIR_DOCKET_FAILURES.SPENT
          : ISIR_DOCKET_FAILURES.UNAVAILABLE,
        reservation.error.message,
      );
    }
    observeRegistryRequest(observer);
    const response = await fetchStream({
      permit,
      url,
      method: "GET",
      headers: {
        Accept: "text/html",
        "User-Agent": `stella (${PUBLIC_SITE_ORIGIN})`,
      },
      signal,
      maxBytes: PAGE_MAX_BYTES,
      timeout: { type: "headers", ms: PAGE_TIMEOUT_MS },
      redirect: "manual",
    });
    const served = await response.andThenAsync(
      async ({ status, body }) =>
        await Result.tryPromise(async () => {
          if (status !== 200) {
            // Releases the connection without waiting for the refusal's text.
            await body.cancel();
            return null;
          }
          return await readBodyWithIdleDeadline(new Response(body), {
            idleMs: PAGE_TIMEOUT_MS,
            maxBytes: PAGE_MAX_BYTES,
            signal,
          });
        }),
    );
    if (served.isErr() || served.value === null) {
      return refused(
        ISIR_DOCKET_FAILURES.UNAVAILABLE,
        "The insolvency register did not serve the proceeding's page",
      );
    }
    const docket = await readIsirDocketPage(served.value, fileNumber);
    if (docket.isErr()) {
      observeFailure(docket.error, { sink: UNREADABLE_PAGE_FAILURE });
      return refused(ISIR_DOCKET_FAILURES.UNREADABLE, docket.error.message);
    }
    const readAt = now();
    const read = { docket: docket.value, readAt: readAt.toString() };
    kept.set(url, {
      read,
      expiresAtMs: readAt.epochMilliseconds + DOCKET_CACHE_MS,
    });
    return Result.ok(read);
  };

  return async (request: DocketRequest): Promise<DocketRead> => {
    const url = isirDocketPageUrl(request.sourceUrl);
    if (url === null) {
      return refused(
        ISIR_DOCKET_FAILURES.UNREADABLE,
        "The register gave no page for the proceeding",
      );
    }
    const cached = kept.get(url);
    if (cached !== undefined && cached.expiresAtMs > now().epochMilliseconds) {
      return Result.ok(cached.read);
    }
    const wait = AbortSignal.any([
      AbortSignal.timeout(DOCKET_WAIT_MS),
      ...(request.signal === undefined ? [] : [request.signal]),
    ]);
    const joined = inFlight.get(url);
    if (joined !== undefined) {
      return await untilAborted(joined, wait);
    }
    if (wait.aborted || inFlight.size >= DOCKET_READS_AT_ONCE) {
      return refused(
        ISIR_DOCKET_FAILURES.UNAVAILABLE,
        "The proceeding's page was not asked for",
      );
    }
    const loading = load(url, request).finally(() => {
      inFlight.delete(url);
    });
    inFlight.set(url, loading);
    return await untilAborted(loading, wait);
  };
};

export type IsirDocketReader = ReturnType<typeof createIsirDocketReader>;

let sharedReader: IsirDocketReader | undefined;

const readSharedDocket: IsirDocketReader = async (request) => {
  sharedReader ??= createIsirDocketReader({
    reservePage: reserveIsirPage,
    fetchStream: safeOutboundFetchStream,
    now: () => Temporal.Now.instant(),
  });
  return await sharedReader(request);
};

export const invalidFilingsCursor = (
  reason:
    | typeof AGENT_INPUT_REFUSAL_REASON.malformedCursor
    | typeof AGENT_INPUT_REFUSAL_REASON.foreignCursor,
) =>
  Result.err({
    code: "validation_error",
    message: "The filings cursor is no longer valid for this proceeding",
    hint: "Repeat the lookup without a cursor.",
    input: "cursor",
    reason,
  } as const);

const unavailable = (reason: IsirDocketFailure): IsirDocketAnswer => ({
  status: "unavailable",
  reason,
  hint: FAILURE_HINTS[reason],
});

type ListIsirDocketOptions = Omit<DocketRequest, "sourceUrl"> & {
  sourceUrl: string | null;
  cursor?: string | undefined;
};

/** Identifies the filings still to list, in the proceeding they belong to. */
const remainderKey = (sourceUrl: string, remainder: readonly IsirFiling[]) =>
  sha256Base64Url(
    JSON.stringify([
      sourceUrl,
      remainder.map(({ number, publishedAt }) => [number, publishedAt]),
    ]),
  );

/** What a cursor says is left to list, or null when none was issued so. */
export const readFilingsCursor = (cursor: string) => {
  const parts = decodePaginationCursor(cursor);
  if (parts?.length !== 2) {
    return null;
  }
  const [key, remaining] = parts;
  return typeof key === "string" &&
    typeof remaining === "number" &&
    Number.isSafeInteger(remaining) &&
    remaining > 0
    ? { key, remaining }
    : null;
};

/**
 * Where the filings a cursor still has to list start, or why it lists none:
 * it does not decode, or its filings are no longer the docket's oldest. New
 * filings come first, so they move the start and leave the cursor valid.
 */
const cursorStart = (
  cursor: string,
  sourceUrl: string,
  filings: readonly IsirFiling[],
) => {
  const issued = readFilingsCursor(cursor);
  if (issued === null) {
    return invalidFilingsCursor(AGENT_INPUT_REFUSAL_REASON.malformedCursor);
  }
  const start = filings.length - issued.remaining;
  return start >= 0 &&
    issued.key === remainderKey(sourceUrl, filings.slice(start))
    ? Result.ok(start)
    : invalidFilingsCursor(AGENT_INPUT_REFUSAL_REASON.foreignCursor);
};

/**
 * One page of a proceeding's docket. A docket that cannot be read is part of
 * the answer, so the proceeding's state is never lost with it.
 */
export const listIsirDocket = async (
  { sourceUrl, cursor, ...request }: ListIsirDocketOptions,
  readDocket: IsirDocketReader = readSharedDocket,
) => {
  if (sourceUrl === null) {
    return Result.ok(unavailable(ISIR_DOCKET_FAILURES.UNREADABLE));
  }
  const read = await readDocket({ ...request, sourceUrl });
  if (read.isErr()) {
    return Result.ok(unavailable(read.error.reason));
  }
  const {
    docket: { filings, disputes },
    readAt,
  } = read.value;
  const resumed =
    cursor === undefined
      ? Result.ok(0)
      : cursorStart(cursor, sourceUrl, filings);
  if (resumed.isErr()) {
    return resumed;
  }
  const start = resumed.value;
  const next = start + ISIR_FILINGS_PAGE_SIZE;
  const remainder = filings.slice(next);
  return Result.ok({
    status: "listed",
    readAt,
    disputes: cursor === undefined ? disputes : null,
    filings: filings.slice(start, next),
    filingsTotal: filings.length,
    nextCursor:
      remainder.length === 0
        ? null
        : encodePaginationCursor([
            remainderKey(sourceUrl, remainder),
            remainder.length,
          ]),
  } satisfies IsirDocketAnswer);
};
