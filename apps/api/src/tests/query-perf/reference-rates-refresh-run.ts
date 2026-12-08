import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";

import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { referenceRateChanges, referenceRateSeries } from "@/api/db/schema";
import {
  parseCnbRepoHistory,
  parseEcbSeriesCsv,
} from "@/api/lib/reference-rates/parse";
import { readPublishedFixture } from "@/api/lib/reference-rates/published-history.test-helpers";
import { REFERENCE_RATE_SERIES } from "@/api/lib/reference-rates/series";
import type { ReferenceRateTransport } from "@/api/lib/reference-rates/store";
import {
  createRefreshReferenceRatesTask,
  REFRESH_REFERENCE_RATES_TASK,
} from "@/api/lib/scheduler/tasks/reference-rates-refresh";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const HISTORY_SERIES = "query-perf-history";
const FETCHED_AT = new Date("2026-12-08T10:14:30.000Z");

const publishedChanges = async () => {
  const cnb = parseCnbRepoHistory(
    await readPublishedFixture("cz-cnb-repo"),
    REFERENCE_RATE_SERIES["cz-cnb-repo"],
  );
  const ecb = parseEcbSeriesCsv(
    await readPublishedFixture("ecb-mro"),
    REFERENCE_RATE_SERIES["ecb-mro"],
  );
  return Result.isOk(cnb) && Result.isOk(ecb)
    ? { "cz-cnb-repo": cnb.value, "ecb-mro": ecb.value }
    : panic("The published fixtures parse");
};

/**
 * One routine refresh: both series stored up to their previous change, the
 * publishers now listing one more. Another series' history grows beside them,
 * so a statement that scans the shared tables shows up as growth.
 */
export const measureReferenceRateRefreshHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  const published = await publishedChanges();
  const documents: Readonly<Record<string, string>> = {
    [REFERENCE_RATE_SERIES["cz-cnb-repo"].sourceUrl]:
      await readPublishedFixture("cz-cnb-repo"),
    [REFERENCE_RATE_SERIES["ecb-mro"].sourceUrl]:
      await readPublishedFixture("ecb-mro"),
  };
  const transport: ReferenceRateTransport = async (url) =>
    await Promise.resolve(
      documents[url] === undefined
        ? Result.ok({ status: 404, text: "" })
        : Result.ok({ status: 200, text: documents[url] }),
    );
  const measurements = [];
  for (const history of [1000, 10_000]) {
    const seriesIds = [...Object.keys(published), HISTORY_SERIES];
    // db-await-in-loop: isolated scenarios run sequentially, each seeding its own history.
    await db.insert(referenceRateSeries).values(
      seriesIds.map((id) => ({
        id,
        sourceUrl: "https://publisher.example/rates",
        lastCheckedAt: FETCHED_AT,
        lastSuccessAt: FETCHED_AT,
      })),
    );
    // db-await-in-loop: the stored histories land before the run is captured.
    await db.insert(referenceRateChanges).values(
      Object.entries(published).flatMap(([seriesId, changes]) =>
        changes.slice(0, -1).map(({ effectiveFrom, ratePercent }) => ({
          seriesId,
          effectiveFrom,
          ratePercent,
          fetchedAt: FETCHED_AT,
        })),
      ),
    );
    // db-await-in-loop: the growing neighbour history.
    await db.execute(sql`INSERT INTO reference_rate_changes (
        series_id, effective_from, rate_percent, fetched_at
      )
      SELECT ${HISTORY_SERIES}, date '1900-01-01' + n, 1.25, ${FETCHED_AT}
      FROM generate_series(1, ${history}) n`);
    // db-await-in-loop: current statistics before the task is captured.
    await db.execute(
      sql`ANALYZE reference_rate_series, reference_rate_changes`,
    );
    const task = createRefreshReferenceRatesTask({
      // The replay's context runs each unit of work in a savepoint of its
      // rolled-back measurement transaction.
      database: (context) =>
        asTestRaw<IngestionScopedDb>(
          async (work: Parameters<IngestionScopedDb>[0]) =>
            await context.db.transaction(asTestRaw(work)),
        ),
      transport: () => transport,
    });
    // db-await-in-loop: one measured run per independently seeded history size.
    const measured = await measureScheduledTaskReplay({
      openClient,
      label: REFRESH_REFERENCE_RATES_TASK,
      task,
      now: new Date("2026-12-08T12:00:00Z"),
    });
    measurements.push({ history, ...measured });
    // db-await-in-loop: each scenario removes its own rows before the next seeds.
    await db.execute(sql`DELETE FROM reference_rate_changes`);
    // db-await-in-loop: paired with the row cleanup above.
    await db.execute(sql`DELETE FROM reference_rate_series`);
  }
  return measurements;
};
