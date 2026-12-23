import { panic } from "better-result";

import { isOptInAdapterInactive } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { SourceTotalCount } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  assertRegisteredPublisherGate,
  type RegisteredPublisherGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import { readIngestionAdapterActivation } from "@/api/env-ingestion";
import { loadAdapterByKey } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry-lazy";

// The slowest total is the NSS full-range count, which the source itself
// takes tens of seconds to produce; the budget must exceed the adapter's
// own request timeout or the probe aborts first and reports a false blind
// spot.
const SOURCE_TOTAL_TIMEOUT = 120_000;

/**
 * The denominator this report prints beside a held count, or null where there
 * is none.
 *
 * Both non-count answers collapse here, and deliberately: a coverage
 * percentage needs a denominator, and neither a publisher that states no total
 * nor a probe that broke supplies one. The distinction is kept by the standing
 * totals sweep, which acts on it; this report only renders what it has.
 */
const remoteTotalOf = (answer: SourceTotalCount): number | null => {
  switch (answer.type) {
    case "count":
      return answer.total;
    case "no-count-endpoint":
    case "probe-failed":
      return null;
    default: {
      answer satisfies never;
      return panic(`Unhandled source total: ${JSON.stringify(answer)}`);
    }
  }
};

type SourceTotalOutcome =
  { status: "ok"; total: number | null } | { status: "failed" };

type GetSourceTotalOptions = {
  /** The gate this process registered; its publisher requests wait on it. */
  publisherGate: RegisteredPublisherGate;
  activation?: ReturnType<typeof readIngestionAdapterActivation>;
  recordedTotal?: number | null;
};

/**
 * Use the selected total for adapters that require a source lease to probe.
 * Other adapters can fetch their publisher total with a bounded timeout.
 * A key with no registered adapter returns null.
 */
export const getSourceTotal = async (
  adapterKey: string,
  {
    publisherGate,
    activation = readIngestionAdapterActivation(),
    recordedTotal = null,
  }: GetSourceTotalOptions,
): Promise<SourceTotalOutcome> => {
  assertRegisteredPublisherGate(publisherGate);
  try {
    const adapter = await loadAdapterByKey(adapterKey);
    if (!adapter) {
      return { status: "ok", total: null };
    }
    if (adapter.reconciliation.publisherRefusalHoldMs !== undefined) {
      return { status: "ok", total: recordedTotal };
    }
    if (isOptInAdapterInactive(adapterKey, activation)) {
      return { status: "ok", total: null };
    }
    const answer = await adapter.getTotalCount(
      AbortSignal.timeout(SOURCE_TOTAL_TIMEOUT),
    );
    return {
      status: "ok",
      total: remoteTotalOf(answer),
    };
  } catch {
    return { status: "failed" };
  }
};
