/**
 * The docket of an insolvency proceeding someone looks up: its filings with
 * their documents, and its incidental disputes.
 *
 * The register's services answer a proceeding's state but not its filings, so
 * the docket is read from the proceeding's public page: one page for one
 * lookup. Nothing here follows a link or walks the register.
 */
import { Result } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import type { CzInsolvencyFileNumber } from "@stll/business-registries/entity-checks";
import { sha256Base64Url } from "@stll/sha256/bun";

import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { encodePaginationCursor } from "@/api/lib/pagination";

import {
  ISIR_ORIGIN,
  type IsirDocket,
  IsirDocketPageError,
  type IsirFiling,
  readIsirDocketPage,
} from "./isir-docket-page";
import {
  createIsirReader,
  invalidIsirCursor,
  ISIR_READ_FAILURES,
  type IsirReaderDependencies,
  isirReaderDependencies,
  type IsirReadError,
  type IsirReadRequest,
  readIsirCursor,
  refusedRead,
  unavailableRead,
} from "./isir-read";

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
export const DOCKET_CACHE_MS = 15 * 60_000;
const DOCKET_CACHE_ENTRIES = 16;

const UNREADABLE_PAGE_FAILURE = failureSink({
  event: "businessregistries.isir.docket_page_unreadable",
  expected: [],
});
const UNREADABLE_DETAILS_FAILURE = failureSink({
  event: "businessregistries.isir.docket_details_unreadable",
  expected: [],
});

/** Filings one answer lists. */
export const ISIR_FILINGS_PAGE_SIZE = 50;

export const ISIR_DOCKET_LISTED = v.strictObject({
  status: v.literal("listed"),
  readAt: v.string(),
  details: v.pipe(
    v.nullable(
      v.strictObject({
        trustees: v.nullable(
          v.array(v.strictObject({ role: v.string(), name: v.string() })),
        ),
        claimsDeadline: v.nullable(v.string()),
        proceedingEndedOn: v.nullable(v.string()),
      }),
    ),
    v.description(
      "What the register states about the proceeding; a null value is not stated. Null as a whole when it could not be read: open source_url.",
    ),
  ),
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
      "Filings of sections A to D, newest first. Read one with document_url. Creditors' claims (section P) are only at source_url.",
    ),
  ),
  filingsTotal: v.number(),
  nextCursor: v.nullable(v.string()),
});

type ListedDocket = v.InferOutput<typeof ISIR_DOCKET_LISTED>;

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

type DocketRequest = IsirReadRequest & {
  fileNumber: CzInsolvencyFileNumber;
  sourceUrl: string | null;
};

type ReadDocket = { docket: IsirDocket; readAt: string };

/** Reads dockets from the proceedings' public pages. */
export const createIsirDocketReader = (
  dependencies: IsirReaderDependencies,
) => {
  const read = createIsirReader<DocketRequest, ReadDocket>(
    {
      accept: "text/html",
      maxBytes: PAGE_MAX_BYTES,
      keptFor: DOCKET_CACHE_MS,
      keptEntries: DOCKET_CACHE_ENTRIES,
      parse: async (bytes, { fileNumber }, readAt) => {
        const docket = await readIsirDocketPage(bytes, fileNumber);
        if (docket.isErr()) {
          observeFailure(docket.error, { sink: UNREADABLE_PAGE_FAILURE });
          return refusedRead(
            ISIR_READ_FAILURES.UNREADABLE,
            docket.error.message,
          );
        }
        if (docket.value.details === null) {
          observeFailure(
            new IsirDocketPageError({
              message: "The proceeding's details are unreadable",
              reason: "details",
            }),
            { sink: UNREADABLE_DETAILS_FAILURE },
          );
        }
        return Result.ok({ docket: docket.value, readAt: readAt.toString() });
      },
    },
    dependencies,
  );
  return async (
    request: DocketRequest,
  ): Promise<Result<ReadDocket, IsirReadError>> => {
    const url =
      request.sourceUrl === null ? null : isirDocketPageUrl(request.sourceUrl);
    return url === null
      ? refusedRead(
          ISIR_READ_FAILURES.UNREADABLE,
          "The register gave no page for the proceeding",
        )
      : await read(url, request);
  };
};

export type IsirDocketReader = ReturnType<typeof createIsirDocketReader>;

let sharedReader: IsirDocketReader | undefined;

export const readSharedIsirDocket: IsirDocketReader = async (request) => {
  sharedReader ??= createIsirDocketReader(isirReaderDependencies());
  return await sharedReader(request);
};

/** Identifies the filings still to list, in the proceeding they belong to. */
const remainderKey = (
  sourceUrl: string | null,
  remainder: readonly IsirFiling[],
) =>
  sha256Base64Url(
    JSON.stringify([
      sourceUrl,
      remainder.map(({ number, publishedAt }) => [number, publishedAt]),
    ]),
  );

/**
 * Where the filings a cursor still has to list start, or why it lists none:
 * it does not decode, or its filings are no longer the docket's oldest. New
 * filings come first, so they move the start and leave the cursor valid.
 */
const cursorStart = (
  cursor: string,
  sourceUrl: string | null,
  filings: readonly IsirFiling[],
) => {
  const issued = readIsirCursor(cursor);
  if (issued === null) {
    return invalidIsirCursor(AGENT_INPUT_REFUSAL_REASON.malformedCursor);
  }
  const start = filings.length - issued.position;
  return start >= 0 &&
    issued.key === remainderKey(sourceUrl, filings.slice(start))
    ? Result.ok(start)
    : invalidIsirCursor(AGENT_INPUT_REFUSAL_REASON.foreignCursor);
};

/**
 * One page of a proceeding's docket. A docket that cannot be read is part of
 * the answer, so the proceeding's state is never lost with it.
 */
export const listIsirDocket = async (
  { cursor, ...request }: DocketRequest & { cursor?: string | undefined },
  readDocket: IsirDocketReader = readSharedIsirDocket,
) => {
  const read = await readDocket(request);
  if (read.isErr()) {
    return Result.ok(unavailableRead(read.error.reason));
  }
  const {
    docket: { details, filings, disputes },
    readAt,
  } = read.value;
  const { sourceUrl } = request;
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
    details,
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
  } satisfies ListedDocket);
};
