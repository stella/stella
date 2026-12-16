import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Transaction } from "@/api/db/root";
import { referenceRateChanges, referenceRateSeries } from "@/api/db/schema";
import { calculateLateInterest } from "@/api/lib/calculators/late-interest/engine";
import {
  PUBLISHED_COVERED_THROUGH,
  PUBLISHED_FETCHED_AT,
  readPublishedFixture,
} from "@/api/lib/reference-rates/published-history.test-helpers";
import { REFERENCE_RATE_SERIES } from "@/api/lib/reference-rates/series";
import type { ReferenceRateTransport } from "@/api/lib/reference-rates/store";
import {
  readReferenceRateHistory,
  refreshReferenceRateSeries,
} from "@/api/lib/reference-rates/store";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

// timeout: PGlite starts and applies every migration before the first test.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
}, 60_000);

afterAll(async () => {
  await client.close();
});

const serving =
  (documents: Record<string, string>): ReferenceRateTransport =>
  async (url) =>
    await Promise.resolve(
      documents[url] === undefined
        ? Result.ok({ status: 503, body: new ArrayBuffer(0) })
        : Result.ok({
            status: 200,
            body: new TextEncoder().encode(documents[url]).buffer,
          }),
    );

/** Reads as the request role does: SELECT only, through RLS. */
const readAsRequest = async <T>(
  read: (tx: Pick<Transaction, "select">) => Promise<T>,
): Promise<T> =>
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE stella`);
    return await read(testTransaction(tx));
  });

const cnbUrl = REFERENCE_RATE_SERIES["cz-cnb-repo"].sourceUrl;
const fetchedAt = new Date(PUBLISHED_FETCHED_AT);

describe("stored official rate history", () => {
  test("a refreshed history reads back from the database and calculates as fetched", async () => {
    const text = await readPublishedFixture("cz-cnb-repo");
    const ingestion = createIngestionRoleScopedDb(db);
    // Before any refresh, a calculation has nothing to read.
    expect(
      await readAsRequest(
        async (tx) => await readReferenceRateHistory(tx, "cz-cnb-repo"),
      ),
    ).toBeNull();

    // The history the publisher served on 8 December 2026, without its
    // last change: the store must add exactly that change later.
    const lines = text.trimEnd().split("\n");
    const earlier = lines.slice(0, -1).join("\n");
    expect(
      await refreshReferenceRateSeries({
        db: ingestion,
        seriesId: "cz-cnb-repo",
        transport: serving({ [cnbUrl]: earlier }),
        now: () => new Date("2026-11-01T08:00:00.000Z"),
      }),
    ).toEqual({ status: "refreshed", inserted: lines.length - 2 });
    expect(
      await refreshReferenceRateSeries({
        db: ingestion,
        seriesId: "cz-cnb-repo",
        transport: serving({ [cnbUrl]: text }),
        now: () => fetchedAt,
      }),
    ).toEqual({ status: "refreshed", inserted: 1 });

    // Reload through the request role, as a calculation reads it.
    const history = await readAsRequest(
      async (tx) => await readReferenceRateHistory(tx, "cz-cnb-repo"),
    );
    expect(history).toMatchObject({
      sourceUrl: cnbUrl,
      fetchedAt: PUBLISHED_FETCHED_AT,
      coveredThrough: PUBLISHED_COVERED_THROUGH,
    });
    expect(history?.changes.at(-1)).toEqual({
      effectiveFrom: "2026-11-06",
      ratePercent: "4",
    });
    const [stored] = await db
      .select({ fetchedAt: referenceRateChanges.fetchedAt })
      .from(referenceRateChanges)
      .where(sql`${referenceRateChanges.effectiveFrom} = '1995-12-08'`);
    expect(stored?.fetchedAt.toISOString()).toBe("2026-11-01T08:00:00.000Z");

    const result = calculateLateInterest(
      {
        jurisdiction: "CZ",
        relationship: "commercial",
        currency: "CZK",
        principal: "100000",
        dueDate: "2024-06-20",
        endDate: "2024-08-15",
        payments: [],
      },
      { "cz-cnb-repo": history },
    );
    expect(
      Result.isOk(result)
        ? result.value.options[0].totals.interestAccrued
        : panic(result.error.code),
    ).toBe("2263.01");
  });

  test("a failed or altered answer keeps the stored history and its coverage", async () => {
    const ingestion = createIngestionRoleScopedDb(db);
    const before = await readAsRequest(
      async (tx) => await readReferenceRateHistory(tx, "cz-cnb-repo"),
    );
    expect(
      await refreshReferenceRateSeries({
        db: ingestion,
        seriesId: "cz-cnb-repo",
        transport: serving({}),
        now: () => new Date("2026-12-09T08:00:00.000Z"),
      }),
    ).toMatchObject({ status: "failed", code: "fetch-failed" });
    const altered = (await readPublishedFixture("cz-cnb-repo")).replace(
      "20240628|4,75",
      "20240628|4,50",
    );
    expect(
      await refreshReferenceRateSeries({
        db: ingestion,
        seriesId: "cz-cnb-repo",
        transport: serving({ [cnbUrl]: altered }),
        now: () => new Date("2026-12-10T08:00:00.000Z"),
      }),
    ).toMatchObject({ status: "failed", code: "history-diverged" });
    const after = await readAsRequest(
      async (tx) => await readReferenceRateHistory(tx, "cz-cnb-repo"),
    );
    expect(after).toEqual(before);
    const [series] = await db
      .select({
        lastFailureCode: referenceRateSeries.lastFailureCode,
        lastCheckedAt: referenceRateSeries.lastCheckedAt,
      })
      .from(referenceRateSeries);
    expect(series).toEqual({
      lastFailureCode: "history-diverged",
      lastCheckedAt: new Date("2026-12-10T08:00:00.000Z"),
    });
  });

  test("the request role cannot write the official history", async () => {
    const attempt = await Result.tryPromise(
      async () =>
        await db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL ROLE stella`);
          await tx.execute(
            sql`UPDATE reference_rate_changes SET rate_percent = 99`,
          );
        }),
    );
    expect(Result.isError(attempt)).toBe(true);
  });
});
