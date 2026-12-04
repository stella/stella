import { panic, Result } from "better-result";

import { readingOfSourceTotal } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";

import {
  sourceTotalOriginOf,
  type SourceTotalReadOrigin,
} from "@/api/handlers/case-law/ingestion/source-totals";
import { errorTag } from "@/api/lib/errors/error-tag";

export const POLL_OUTCOME = {
  RECORDED: "recorded",
  /**
   * The adapter's implementation answers null because its publisher exposes
   * no readable count — `SourceAdapter.getTotalCount` defines null as exactly
   * that. Not a failure: a sweep over every adapter would otherwise always end
   * in one, whatever the count-capable sources did.
   */
  NO_COUNT: "no-count",
  FAILED: "failed",
} as const;

export type PollOutcome = (typeof POLL_OUTCOME)[keyof typeof POLL_OUTCOME];

export type PollResult = {
  adapterKey: string;
  outcome: PollOutcome;
  line: string;
};

type PollSourceTotalOnceOptions = {
  adapter: SourceAdapter;
  /**
   * The clock read when the publisher answers: that moment dates the figure
   * and orders the read against others, however long the poll waited first.
   */
  now: () => Date;
  timeoutMs: number;
  /** Records one total; false when no source carries the adapter key. */
  recordTotal: (options: {
    adapterKey: string;
    total: number;
    asOf: Date;
    origin: SourceTotalReadOrigin;
    readAt: Date;
  }) => Promise<boolean>;
  /** Records that the publisher's total could not be read. */
  recordUnreadable: (options: {
    adapterKey: string;
    at: Date;
    errorTag: string;
  }) => Promise<void>;
  /** Where an operator sees a failure's full error. */
  reportError: (message: string, error: unknown) => void;
};

/**
 * One operator-run probe against one publisher, read by the same rule as the
 * standing sweep. A poll that yields no usable number leaves the stored total
 * as it is, since a failed probe is not a statement that it changed, and
 * records since when the publisher's total cannot be read.
 */
export const pollSourceTotalOnce = async ({
  adapter,
  now,
  timeoutMs,
  recordTotal,
  recordUnreadable,
  reportError,
}: PollSourceTotalOnceOptions): Promise<PollResult> => {
  const adapterKey = adapter.key;
  // The adapter classifies its own answer, so this reads a disposition rather
  // than inferring one: a broken probe moves the exit code and a permanently
  // countless source never does. A throw is this probe's own failure.
  const count = await adapter
    .getTotalCount(AbortSignal.timeout(timeoutMs))
    .catch((error: unknown) => {
      reportError(`${adapterKey}: poll failed`, error);
      return { type: "probe-failed", errorTag: errorTag(error) } as const;
    });
  const asOf = now();
  const reading = readingOfSourceTotal({ adapterKey, count });
  switch (reading.type) {
    case "no-count":
      return {
        adapterKey,
        outcome: POLL_OUTCOME.NO_COUNT,
        line: `${adapterKey}: exposes no count, nothing recorded`,
      };
    case "unreadable": {
      const recorded = await Result.tryPromise({
        try: async () =>
          await recordUnreadable({
            adapterKey,
            at: asOf,
            errorTag: reading.errorTag,
          }),
        catch: (error: unknown) => error,
      });
      if (Result.isError(recorded)) {
        reportError(
          `${adapterKey}: recording the failed read failed:`,
          recorded.error,
        );
      }
      return {
        adapterKey,
        outcome: POLL_OUTCOME.FAILED,
        line: Result.isError(recorded)
          ? `${adapterKey}: total unreadable (${reading.errorTag}), nothing recorded`
          : `${adapterKey}: total unreadable (${reading.errorTag}), recorded as unreadable`,
      };
    }
    case "total":
      break;
    default: {
      reading satisfies never;
      return panic(
        `Unhandled source total reading: ${JSON.stringify(reading)}`,
      );
    }
  }
  // The writer owns what counts as a usable number, so its rules are not
  // restated here — but its rejection must not escape. The probes run
  // together, so a throw would reject the whole batch and lose the result of
  // every other adapter, including the ones that succeeded.
  const { basis, total } = reading;
  const origin = sourceTotalOriginOf(basis);
  const write = await Result.tryPromise({
    try: async () =>
      await recordTotal({ adapterKey, total, asOf, origin, readAt: asOf }),
    catch: (error: unknown) => error,
  });
  if (Result.isError(write)) {
    reportError(`${adapterKey}: poll write failed:`, write.error);
    return {
      adapterKey,
      outcome: POLL_OUTCOME.FAILED,
      line: `${adapterKey}: poll write failed, nothing recorded`,
    };
  }
  return write.value
    ? {
        adapterKey,
        outcome: POLL_OUTCOME.RECORDED,
        line: `${adapterKey}: recorded ${total.toLocaleString()} (${origin})`,
      }
    : {
        adapterKey,
        outcome: POLL_OUTCOME.FAILED,
        line: `${adapterKey}: no case-law source configured, not recorded`,
      };
};
