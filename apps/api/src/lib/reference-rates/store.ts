import { panic, Result, TaggedError } from "better-result";
import { asc, eq, sql } from "drizzle-orm";

import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import {
  referenceRateChanges,
  type ReferenceRateRefreshFailureCode,
  referenceRateSeries,
} from "@/api/db/schema";
import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { INGESTION_USER_AGENT } from "@/api/lib/case-law/ingestion-user-agent";
import { readBounded } from "@/api/lib/db/read-bounded";
import { halfYearEnd } from "@/api/lib/reference-rates/half-year";
import {
  canonicalPercent,
  parseBundesbankBaseRate,
  parseCnbRepoHistory,
  parseEcbSeriesCsv,
} from "@/api/lib/reference-rates/parse";
import type { ParsedRateChange } from "@/api/lib/reference-rates/parse";
import {
  REFERENCE_RATE_MAX_CHANGES,
  REFERENCE_RATE_SERIES,
  type ReferenceRateSeriesDefinition,
  type ReferenceRateSeriesId,
} from "@/api/lib/reference-rates/series";
import { isOutboundTransportFailure } from "@/api/lib/safe-outbound-fetch";

/** The day every publisher dates its rates in. */
const REFERENCE_RATE_TIME_ZONE = "Europe/Prague";

// The largest document is a web page of some 350 kilobytes; the cap bounds a
// source that answers with something else, the timeout one that does not
// answer.
const MAX_HISTORY_BYTES = 1_048_576;
const HISTORY_REQUEST_TIMEOUT_MS = 20_000;

/**
 * Why a publisher document could not be read. Only `unreachable` is the
 * publisher's: the request timed out or its connection failed. A request this
 * client `refused` (its address, a redirect, the size of the answer) and an
 * answer that is not text stay wrong until someone changes them.
 */
export type ReferenceRateFetchFailureKind =
  "unreachable" | "refused" | "undecodable";

export class ReferenceRateFetchError extends TaggedError(
  "ReferenceRateFetchError",
)<{
  message: string;
  kind: ReferenceRateFetchFailureKind;
  cause?: unknown;
}> {}

/** One publisher answer, whatever its status; only a history is decoded. */
type ReferenceRateAnswer = { status: number; body: ArrayBuffer };

/** Fetches one publisher document. */
export type ReferenceRateTransport = (
  url: string,
) => Promise<Result<ReferenceRateAnswer, ReferenceRateFetchError>>;

/** The production transport: bounded, and issued under the caller's permit. */
export const officialReferenceRateTransport =
  (permit: ThirdPartyOutboundPermit): ReferenceRateTransport =>
  async (url) => {
    const fetched = await safeOutboundFetchBytes({
      url,
      permit,
      maxBytes: MAX_HISTORY_BYTES,
      timeout: { type: "headers", ms: HISTORY_REQUEST_TIMEOUT_MS },
      headers: {
        accept: "text/csv, text/plain, text/html",
        "user-agent": INGESTION_USER_AGENT,
      },
    });
    if (Result.isError(fetched)) {
      return Result.err(
        new ReferenceRateFetchError({
          message: fetched.error.message,
          kind: isOutboundTransportFailure(fetched.error)
            ? "unreachable"
            : "refused",
          cause: fetched.error,
        }),
      );
    }
    const { status, body } = fetched.value;
    return Result.ok({ status, body });
  };

/**
 * Every publisher serves UTF-8; other bytes are refused, never
 * read as replacement characters.
 */
const decodeHistory = (body: ArrayBuffer) =>
  Result.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(body),
    catch: (cause) =>
      new ReferenceRateFetchError({
        message: "The answer is not UTF-8 text",
        kind: "undecodable",
        cause,
      }),
  });

const PARSERS = {
  "cnb-repo-history-text": parseCnbRepoHistory,
  "ecb-sdmx-csv": parseEcbSeriesCsv,
  "bundesbank-base-rate-html": parseBundesbankBaseRate,
} as const;

type StoredChange = { effectiveFrom: string; ratePercent: string };

export type RateHistoryPlan =
  | { type: "apply"; inserts: readonly ParsedRateChange[] }
  | { type: "diverged"; effectiveFrom: string };

/**
 * What a freshly published history adds to the stored one. Official rates
 * are never rewritten here: a stored change the publisher no longer lists, or
 * lists with another value, holds the whole update for a person to review.
 */
export const planRateHistoryUpdate = (
  stored: readonly StoredChange[],
  published: readonly ParsedRateChange[],
): RateHistoryPlan => {
  const publishedByDate = new Map(
    published.map((change) => [change.effectiveFrom, change.ratePercent]),
  );
  const storedDates = new Set<string>();
  for (const change of stored) {
    storedDates.add(change.effectiveFrom);
    if (
      publishedByDate.get(change.effectiveFrom) !==
      canonicalPercent(change.ratePercent)
    ) {
      return { type: "diverged", effectiveFrom: change.effectiveFrom };
    }
  }
  return {
    type: "apply",
    inserts: published.filter(
      (change) => !storedDates.has(change.effectiveFrom),
    ),
  };
};

export type ReferenceRateRefreshOutcome =
  | { status: "refreshed"; inserted: number }
  | {
      status: "failed";
      code: "fetch-failed";
      detail: string;
      /**
       * The publisher did not answer, or answered that it cannot serve now
       * (HTTP 429 or 5xx): a later run may succeed unchanged.
       */
      publisherUnavailable: boolean;
    }
  | {
      status: "failed";
      code: Exclude<ReferenceRateRefreshFailureCode, "fetch-failed">;
      detail: string;
    };

const publisherCannotServeNow = (status: number): boolean =>
  status === 429 || status >= 500;

// Overlapping runs converge without a lock: each change is keyed by its
// series and day and inserts once, and either run's status write is true.
const ensureSeries = async (
  tx: Transaction,
  seriesId: ReferenceRateSeriesId,
) => {
  // audit: skip - Public official rate data from the publisher; no member data changes.
  await tx
    .insert(referenceRateSeries)
    .values({
      id: seriesId,
      sourceUrl: REFERENCE_RATE_SERIES[seriesId].sourceUrl,
    })
    .onConflictDoUpdate({
      target: referenceRateSeries.id,
      set: { sourceUrl: REFERENCE_RATE_SERIES[seriesId].sourceUrl },
    });
};

const recordFailure = async (
  db: IngestionScopedDb,
  seriesId: ReferenceRateSeriesId,
  code: ReferenceRateRefreshFailureCode,
  now: Date,
) => {
  await db(async (tx) => {
    await ensureSeries(tx, seriesId);
    // audit: skip - Public official rate data from the publisher; no member data changes.
    await tx
      .update(referenceRateSeries)
      .set({
        lastCheckedAt: now,
        lastFailureAt: now,
        lastFailureCode: code,
        updatedAt: now,
      })
      .where(eq(referenceRateSeries.id, seriesId));
  });
};

/**
 * Reads one series' complete history from its publisher and stores the
 * changes not stored yet: one small request per series and run, and one
 * short write transaction per series.
 */
export const refreshReferenceRateSeries = async ({
  db,
  seriesId,
  transport,
  now = () => new Date(),
}: {
  db: IngestionScopedDb;
  seriesId: ReferenceRateSeriesId;
  transport: ReferenceRateTransport;
  now?: () => Date;
}): Promise<ReferenceRateRefreshOutcome> => {
  const definition = REFERENCE_RATE_SERIES[seriesId];
  const fetched = await transport(definition.sourceUrl);
  const fetchedAt = now();
  if (Result.isOk(fetched) && fetched.value.status !== 200) {
    await recordFailure(db, seriesId, "fetch-failed", fetchedAt);
    return {
      status: "failed",
      code: "fetch-failed",
      detail: `The publisher answered HTTP ${String(fetched.value.status)}`,
      publisherUnavailable: publisherCannotServeNow(fetched.value.status),
    };
  }
  const history = fetched.andThen(({ body }) => decodeHistory(body));
  if (Result.isError(history)) {
    await recordFailure(db, seriesId, "fetch-failed", fetchedAt);
    return {
      status: "failed",
      code: "fetch-failed",
      detail: `The publisher's history was not read (${history.error.kind}): ${history.error.message}`,
      publisherUnavailable: history.error.kind === "unreachable",
    };
  }
  const parsed = PARSERS[definition.format](history.value, definition);
  if (Result.isError(parsed)) {
    await recordFailure(db, seriesId, "parse-failed", fetchedAt);
    return {
      status: "failed",
      code: "parse-failed",
      detail: parsed.error.message,
    };
  }
  const plan = await db(async (tx) => {
    await ensureSeries(tx, seriesId);
    const stored = await tx
      .select({
        effectiveFrom: referenceRateChanges.effectiveFrom,
        ratePercent: referenceRateChanges.ratePercent,
      })
      .from(referenceRateChanges)
      .where(eq(referenceRateChanges.seriesId, seriesId));
    const planned = planRateHistoryUpdate(stored, parsed.value);
    if (planned.type === "diverged") {
      // audit: skip - Public official rate data from the publisher; no member data changes.
      await tx
        .update(referenceRateSeries)
        .set({
          lastCheckedAt: fetchedAt,
          lastFailureAt: fetchedAt,
          lastFailureCode: "history-diverged",
          updatedAt: fetchedAt,
        })
        .where(eq(referenceRateSeries.id, seriesId));
      return planned;
    }
    if (planned.inserts.length > 0) {
      // audit: skip - Public official rate data from the publisher; no member data changes.
      await tx
        .insert(referenceRateChanges)
        .values(
          planned.inserts.map((change) => ({
            seriesId,
            effectiveFrom: change.effectiveFrom,
            ratePercent: change.ratePercent,
            fetchedAt,
          })),
        )
        .onConflictDoNothing();
    }
    // audit: skip - Public official rate data from the publisher; no member data changes.
    await tx
      .update(referenceRateSeries)
      .set({
        lastCheckedAt: fetchedAt,
        lastSuccessAt: fetchedAt,
        lastFailureAt: null,
        lastFailureCode: null,
        updatedAt: fetchedAt,
      })
      .where(eq(referenceRateSeries.id, seriesId));
    return planned;
  });
  switch (plan.type) {
    case "diverged":
      return {
        status: "failed",
        code: "history-diverged",
        detail: `The publisher's history differs from the stored one at ${plan.effectiveFrom}`,
      };
    case "apply":
      return { status: "refreshed", inserted: plan.inserts.length };
    default:
      plan satisfies never;
      return panic("Unknown reference-rate plan");
  }
};

/** One stored series, as a calculation reads it. */
export type ReferenceRateHistory = {
  seriesId: ReferenceRateSeriesId;
  sourceUrl: string;
  /** When the publisher last confirmed this history, ISO instant. */
  fetchedAt: string;
  /** The last day the history is known complete for (Prague date). */
  coveredThrough: string;
  changes: readonly ParsedRateChange[];
};

/**
 * The last day a history confirmed on `confirmedOn` is complete for. A series
 * stated anew for every half-year ends with the last half-year it lists, so a
 * publisher late with the next rate never extends the previous one.
 */
export const historyCoveredThrough = (
  listing: ReferenceRateSeriesDefinition["listing"],
  confirmedOn: Temporal.PlainDate,
  changes: readonly Pick<ParsedRateChange, "effectiveFrom">[],
): Temporal.PlainDate => {
  switch (listing) {
    case "changes":
      return confirmedOn;
    case "every-half-year": {
      const last =
        changes.at(-1) ?? panic("A confirmed history lists at least one rate");
      const listedThrough = halfYearEnd(
        Temporal.PlainDate.from(last.effectiveFrom),
      );
      return Temporal.PlainDate.compare(listedThrough, confirmedOn) < 0
        ? listedThrough
        : confirmedOn;
    }
    default:
      listing satisfies never;
      return panic("Unknown reference-rate listing");
  }
};

type ReadTransaction = Pick<Transaction, "select">;

/**
 * The stored history of one series, or null when no refresh has succeeded
 * yet. A history is complete through the Prague day it was last confirmed,
 * or less when the publisher has not listed the current half-year yet.
 */
export const readReferenceRateHistory = async (
  tx: ReadTransaction,
  seriesId: ReferenceRateSeriesId,
): Promise<ReferenceRateHistory | null> => {
  const [series] = await tx
    .select({
      sourceUrl: referenceRateSeries.sourceUrl,
      lastSuccessAt: referenceRateSeries.lastSuccessAt,
    })
    .from(referenceRateSeries)
    .where(eq(referenceRateSeries.id, seriesId));
  if (series === undefined) {
    return null;
  }
  if (series.lastSuccessAt === null) {
    return null;
  }
  const read = await readBounded(
    tx
      .select({
        effectiveFrom: referenceRateChanges.effectiveFrom,
        ratePercent: sql<string>`${referenceRateChanges.ratePercent}::text`,
      })
      .from(referenceRateChanges)
      .where(eq(referenceRateChanges.seriesId, seriesId))
      .orderBy(asc(referenceRateChanges.effectiveFrom)),
    REFERENCE_RATE_MAX_CHANGES,
  );
  // Every stored change came from a parsed history, which never exceeds the
  // cap; a longer stored history means the store itself is broken.
  const changes =
    read.type === "complete"
      ? read.rows
      : panic("Stored reference-rate history exceeds its cap", {
          seriesId,
          cap: read.cap,
        });
  const lastSuccessAt = series.lastSuccessAt;
  return {
    seriesId,
    sourceUrl: series.sourceUrl,
    fetchedAt: lastSuccessAt.toISOString(),
    coveredThrough: historyCoveredThrough(
      REFERENCE_RATE_SERIES[seriesId].listing,
      Temporal.Instant.fromEpochMilliseconds(lastSuccessAt.getTime())
        .toZonedDateTimeISO(REFERENCE_RATE_TIME_ZONE)
        .toPlainDate(),
      changes,
    ).toString(),
    changes: changes.map((change) => ({
      effectiveFrom: change.effectiveFrom,
      ratePercent:
        canonicalPercent(change.ratePercent) ??
        panic(`Stored rate ${change.ratePercent} is not a percentage`),
    })),
  };
};
