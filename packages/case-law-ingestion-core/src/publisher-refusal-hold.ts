// parser-output-unchanged: Refused documents are remembered in the source config; an answer that is read parses as before.
import * as v from "valibot";

import { Temporal } from "@stll/time";

const MINUTE_IN_MS = 60_000;
export const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000;

/** The first hold after a refusal that names no time; each further one doubles. */
export const PUBLISHER_REFUSAL_BASE_HOLD_MS = 15 * MINUTE_IN_MS;
/** The longest hold the doubling reaches. */
export const PUBLISHER_REFUSAL_MAX_HOLD_MS = 6 * 60 * MINUTE_IN_MS;

export const PUBLISHER_REFUSAL_UNTIL = "reconciliationPublisherRefusedUntil";
/** The run of refusals behind the stored deadline. */
export const PUBLISHER_REFUSAL_RUN = "publisherRefusalRun";
/** The listed item refused last. It outlives its hold and a served listing. */
export const PUBLISHER_REFUSED_ITEM = "publisherRefusedItem";

export const REFUSED_DOCUMENTS = "publisherRefusedDocuments";
export const MAX_REFUSED_DOCUMENTS = 256;
/** The stored deadline at that limit: the last instant a timestamp column takes. */
export const REFUSAL_STOPPED_UNTIL_MS = Temporal.Instant.from(
  "9999-12-31T23:59:59.999Z",
).epochMilliseconds;
const documentsSchema = v.record(
  v.pipe(v.string(), v.regex(/^[0-9a-f]{32}$/u)),
  v.picklist([401, 403, 451]),
);
export const refusedDocuments = (config: SourceConfig) =>
  v.parse(documentsSchema, config?.[REFUSED_DOCUMENTS] ?? {});

const publisherRefusalRunSchema = v.object({
  /**
   * Refusals in a row without an answer served between them. Zero when the
   * source only waits out a hold that its publisher's gate already had.
   */
  refusals: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  sinceMs: v.pipe(v.number(), v.safeInteger()),
});

type PublisherRefusalRun = v.InferOutput<typeof publisherRefusalRunSchema>;

type SourceConfig = Record<string, unknown> | null | undefined;

/** The stored deadline, passed or not. */
export const storedPublisherRefusalDeadline = (
  config: SourceConfig,
): number | undefined => {
  const until = config?.[PUBLISHER_REFUSAL_UNTIL];
  return typeof until === "number" ? until : undefined;
};

export const publisherRefusalHoldUntil = (
  config: SourceConfig,
  nowMs: number,
): number | undefined => {
  const until = storedPublisherRefusalDeadline(config);
  return until !== undefined && until > nowMs ? until : undefined;
};

const publisherRefusalRun = (
  config: SourceConfig,
): PublisherRefusalRun | undefined => {
  const parsed = v.safeParse(
    publisherRefusalRunSchema,
    config?.[PUBLISHER_REFUSAL_RUN],
  );
  return parsed.success ? parsed.output : undefined;
};

export type EndedPublisherRefusalHold = {
  untilMs: number;
  run: PublisherRefusalRun | undefined;
};

/** The stored hold whose deadline has passed and whose end is not recorded. */
export const endedPublisherRefusalHold = (
  config: SourceConfig,
  nowMs: number,
): EndedPublisherRefusalHold | undefined => {
  const untilMs = storedPublisherRefusalDeadline(config);
  return untilMs === undefined || untilMs > nowMs
    ? undefined
    : { untilMs, run: publisherRefusalRun(config) };
};

type NextPublisherRefusalHoldOptions = {
  config: SourceConfig;
  nowMs: number;
  /** What the refusal's Retry-After asks for; null when it carried none. */
  retryAfterMs: number | null;
  /**
   * How long the publisher's request gate still holds. A duration, so the
   * gate's own clock never sets the deadline; it runs from `nowMs`.
   */
  gateRemainingMs?: number | undefined;
  /** A source's own fixed hold, in place of the doubling one. */
  minimumHoldMs: number | undefined;
  /** The gate's hold stopped the request before the publisher saw it. */
  unasked?: boolean;
};

/**
 * The hold a refusal starts. The first one lasts as long as the publisher's
 * Retry-After, or the base hold without one. A publisher that refuses again
 * with nothing served in between is asked half as often each time, whatever
 * its Retry-After says. No hold ever ends before the one already stored.
 */
export const nextPublisherRefusalHold = ({
  config,
  nowMs,
  retryAfterMs,
  gateRemainingMs,
  minimumHoldMs,
  unasked = false,
}: NextPublisherRefusalHoldOptions): {
  untilMs: number;
  run: PublisherRefusalRun;
} => {
  const gateUntilMs =
    gateRemainingMs === undefined ? 0 : nowMs + Math.max(0, gateRemainingMs);
  const prior = publisherRefusalRun(config);
  const openUntilMs = publisherRefusalHoldUntil(config, nowMs);
  const sinceMs = prior?.sinceMs ?? nowMs;
  if (unasked) {
    return {
      untilMs: Math.min(
        MAX_DATE_EPOCH_MS,
        Math.max(gateUntilMs, openUntilMs ?? 0),
      ),
      run: { refusals: prior?.refusals ?? 0, sinceMs },
    };
  }
  // A second refusal inside an open hold belongs to that hold.
  const refusals =
    openUntilMs === undefined
      ? (prior?.refusals ?? 0) + 1
      : Math.max(1, prior?.refusals ?? 1);
  const askedMs = Math.max(0, retryAfterMs ?? 0);
  const doubledMs = Math.min(
    PUBLISHER_REFUSAL_MAX_HOLD_MS,
    PUBLISHER_REFUSAL_BASE_HOLD_MS * 2 ** (refusals - 1),
  );
  const ownMs =
    minimumHoldMs ?? (refusals === 1 && askedMs > 0 ? 0 : doubledMs);
  return {
    untilMs: Math.min(
      MAX_DATE_EPOCH_MS,
      Math.max(nowMs + ownMs, nowMs + askedMs, gateUntilMs, openUntilMs ?? 0),
    ),
    run: { refusals, sinceMs },
  };
};
