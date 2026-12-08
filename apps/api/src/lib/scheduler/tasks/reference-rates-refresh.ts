import { panic, Result } from "better-result";

import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import { REFERENCE_RATE_SERIES_IDS } from "@/api/lib/reference-rates/series";
import type { ReferenceRateSeriesId } from "@/api/lib/reference-rates/series";
import type { ReferenceRateTransport } from "@/api/lib/reference-rates/store";
import {
  officialReferenceRateTransport,
  refreshReferenceRateSeries,
} from "@/api/lib/reference-rates/store";
import type {
  SchedulerTask,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import { SchedulerTaskFailure } from "@/api/lib/scheduler/types";

export const REFRESH_REFERENCE_RATES_TASK = "referenceRates.refresh" as const;

/**
 * Reads every official rate series statutory calculations use from its
 * publisher, one after another: one small request per series, one short write.
 * A series that fails keeps its stored history and its earlier coverage date,
 * so calculations past that date answer "rate unavailable" instead of guessing.
 */
export const createRefreshReferenceRatesTask =
  ({
    database,
    transport: openTransport,
  }: {
    database: (context: SchedulerTaskContext) => IngestionScopedDb;
    transport: () => ReferenceRateTransport;
  }): SchedulerTask =>
  async (context) => {
    const { logger, signal } = context;
    const db = database(context);
    const transport = openTransport();
    const failed: ReferenceRateSeriesId[] = [];
    for (const seriesId of REFERENCE_RATE_SERIES_IDS) {
      signal.throwIfAborted();
      const attempt = await Result.tryPromise(
        async () =>
          await refreshReferenceRateSeries({ db, seriesId, transport }),
      );
      // An aborted run stops here; any other rejection fails this series only.
      signal.throwIfAborted();
      const outcome = Result.isError(attempt)
        ? ({
            status: "failed",
            code: "unexpected-error",
            detail: "The refresh stopped with an unexpected error",
          } as const)
        : attempt.value;
      switch (outcome.status) {
        case "refreshed":
          logger.info("scheduler.reference_rate_series_refreshed", {
            "reference_rate.series": seriesId,
            "reference_rate.inserted": outcome.inserted,
          });
          break;
        case "failed":
          failed.push(seriesId);
          logger.warn("scheduler.reference_rate_series_failed", {
            "reference_rate.series": seriesId,
            "reference_rate.failure_code": outcome.code,
            "reference_rate.detail": outcome.detail,
          });
          break;
        default:
          outcome satisfies never;
          return panic("Unknown reference-rate refresh outcome", outcome);
      }
    }
    return failed.length === 0
      ? Result.ok()
      : Result.err(
          new SchedulerTaskFailure({
            message: `Reference-rate refresh failed for ${failed.join(", ")}`,
            cause: failed,
          }),
        );
  };

export const refreshReferenceRatesTask = createRefreshReferenceRatesTask({
  database: () => getCaseLawIngestionDb(),
  transport: () =>
    officialReferenceRateTransport(grantThirdPartyOutboundPermit()),
});
