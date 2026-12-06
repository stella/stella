import { panic, Result } from "better-result";
import type { ReservedSQL } from "bun";
import {
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawSources,
  SOURCE_TOTAL_ORIGIN,
  STORED_TOTAL_REFRESH_OUTCOME,
} from "@/api/db/schema";
import type { SourceTotalOrigin } from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import type { TransactionOf } from "@/api/db/scoped";
import { createSourceStoredTotalAdmission } from "@/api/handlers/case-law/ingestion/source-total-admission";
import {
  countSourceOnDedicatedConnection,
  countSourceThroughIngestionRole,
  invalidateSourceStoredTotalTx,
  readSourceReportedTotals,
  recordSourceReportedTotalUnreadable,
  recordSourceStoredTotalWithoutBudget,
  refreshNextSourceStoredTotal,
  refreshSourceStoredTotal,
  setSourceReportedTotal,
  SOURCE_STORED_TOTAL_GLOBAL_SPACING,
  SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
  SourceReportedTotalError,
  sourceStoredTotalNextRefreshAt,
  sourceStoredTotalRefreshClaim,
} from "@/api/handlers/case-law/ingestion/source-totals";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  type CycleDeadline,
  startCycleDeadline,
} from "@/api/lib/legal-search/cycle-deadline";
import { logger } from "@/api/lib/observability/logger";
import {
  copyIngestionTablePrivileges,
  type GatedTestDb,
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// The trio is nullable in the schema and only this module keeps it whole, so
// what is asserted here is the writer's invariant rather than the columns:
// a set lands as all three, a rewrite replaces all three, a value no
// publisher could state is refused, and a key no source carries writes
// nothing at all.

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
let db: GatedTestDb;

const scopedDb: ScopedDb = async (callback) =>
  await db.transaction(
    async (tx) => await callback(asTestRaw<Transaction>(tx)),
  );

describe.skipIf(!enabled)("source totals on PostgreSQL 18", () => {
  if (databaseUrl === undefined) {
    if (enabled) {
      panic("Stored-total PostgreSQL tests require DATABASE_URL");
    }
    return;
  }
  const url = databaseUrl;
  const fixture = openGatedTestDatabase(url, { max: 1 });
  db = fixture.db;
  const schema = `source_totals_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  fixture.cleanUp(async () => {
    await db.execute(sql.raw(`DROP SCHEMA ${schema} CASCADE`));
  });
  beforeEach(async () => {
    // Each scenario owns its durable global spacing history in this isolated schema.
    await db.execute(sql`TRUNCATE case_law_decisions, case_law_sources`);
  });
  beforeAll(async () => {
    const version = (
      await db.execute(
        sql`SELECT current_setting('server_version_num')::int AS version`,
        "objects",
      )
    ).at(0)?.["version"];
    expect(version).toBeGreaterThanOrEqual(180_000);
    expect(version).toBeLessThan(190_000);
    await db.execute(sql.raw(`CREATE SCHEMA ${schema}`));
    await db.execute(
      sql.raw(
        `CREATE TABLE ${schema}.case_law_sources (LIKE public.case_law_sources INCLUDING ALL)`,
      ),
    );
    await db.execute(
      sql.raw(
        `CREATE TABLE ${schema}.case_law_decisions (LIKE public.case_law_decisions INCLUDING ALL)`,
      ),
    );
    await copyIngestionTablePrivileges({
      sourceDb: db,
      targetDb: db,
      targetSchema: schema,
      tableNames: ["case_law_sources", "case_law_decisions"],
    });
    await db.execute(sql.raw(`SET search_path TO ${schema}, public`));
  });

  const seedSource = async (): Promise<string> => {
    const id = createSafeId<"caseLawSource">();
    const adapterKey = `source-totals-${id}`;
    await db
      .insert(caseLawSources)
      .values({ id, adapterKey, name: "source totals fixture" });
    return adapterKey;
  };

  const readTrio = async (adapterKey: string) =>
    (
      await db
        .select({
          reportedTotal: caseLawSources.reportedTotal,
          reportedTotalAsOf: caseLawSources.reportedTotalAsOf,
          reportedTotalOrigin: caseLawSources.reportedTotalOrigin,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.adapterKey, adapterKey))
        .limit(1)
    ).at(0);

  test("a set lands as the whole trio and reads back", async () => {
    const adapterKey = await seedSource();
    const asOf = new Date("2026-08-11T09:00:00.000Z");

    const applied = await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total: 903_412,
      asOf,
      origin: SOURCE_TOTAL_ORIGIN.OPERATOR,
    });

    expect(applied).toBe(true);
    const rows = await readSourceReportedTotals(scopedDb);
    expect(rows.find((row) => row.adapterKey === adapterKey)).toEqual({
      adapterKey,
      reportedTotal: 903_412,
      reportedTotalAsOf: asOf,
      reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.OPERATOR,
    });
  });

  test("an unreadable total keeps since when, and the next read clears it", async () => {
    const adapterKey = await seedSource();
    const readOutcome = async () =>
      (
        await db
          .select({
            readAt: caseLawSources.reportedTotalReadAt,
            unreadableSince: caseLawSources.reportedTotalUnreadableSince,
            errorTag: caseLawSources.reportedTotalErrorTag,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.adapterKey, adapterKey))
          .limit(1)
      ).at(0);
    const first = new Date("2026-08-01T00:00:00.000Z");
    const later = new Date("2026-08-02T00:00:00.000Z");

    await recordSourceReportedTotalUnreadable({
      scopedDb,
      adapterKey,
      at: first,
      errorTag: "http-status",
    });
    await recordSourceReportedTotalUnreadable({
      scopedDb,
      adapterKey,
      at: later,
      errorTag: "x".repeat(100),
    });
    // The run started at the first failure; the latest attempt and its tag,
    // bounded to the column, are what changed.
    expect(await readOutcome()).toEqual({
      readAt: later,
      unreadableSince: first,
      errorTag: "x".repeat(64),
    });

    // A figure recorded by hand is no read of the publisher: the run of
    // failed reads stands beside it.
    await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total: 11,
      asOf: new Date("2026-08-02T12:00:00.000Z"),
      origin: SOURCE_TOTAL_ORIGIN.OPERATOR,
    });
    expect(await readOutcome()).toEqual({
      readAt: later,
      unreadableSince: first,
      errorTag: "x".repeat(64),
    });

    const read = new Date("2026-08-03T00:00:00.000Z");
    await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total: 12,
      asOf: read,
      origin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
      readAt: read,
    });
    expect(await readOutcome()).toEqual({
      readAt: read,
      unreadableSince: null,
      errorTag: null,
    });
  });

  test("a read that commits after a newer one leaves the newer outcome standing", async () => {
    const adapterKey = await seedSource();
    const readOutcome = async () =>
      (
        await db
          .select({
            readAt: caseLawSources.reportedTotalReadAt,
            unreadableSince: caseLawSources.reportedTotalUnreadableSince,
            errorTag: caseLawSources.reportedTotalErrorTag,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.adapterKey, adapterKey))
          .limit(1)
      ).at(0);
    const older = new Date("2026-08-01T10:00:00.000Z");
    const newer = new Date("2026-08-01T10:01:00.000Z");

    // The newer good read commits first; the older failure arrives late.
    await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total: 12,
      asOf: newer,
      origin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
      readAt: newer,
    });
    await recordSourceReportedTotalUnreadable({
      scopedDb,
      adapterKey,
      at: older,
      errorTag: "http-status",
    });
    expect(await readOutcome()).toEqual({
      readAt: newer,
      unreadableSince: null,
      errorTag: null,
    });

    // The newer failure commits first; the older good read arrives late.
    const latest = new Date("2026-08-01T10:03:00.000Z");
    await recordSourceReportedTotalUnreadable({
      scopedDb,
      adapterKey,
      at: latest,
      errorTag: "timeout",
    });
    await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total: 13,
      asOf: new Date("2026-08-01T10:02:00.000Z"),
      origin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
      readAt: new Date("2026-08-01T10:02:00.000Z"),
    });
    expect(await readOutcome()).toEqual({
      readAt: latest,
      unreadableSince: latest,
      errorTag: "timeout",
    });
  });

  test("a read that commits after a newer read keeps the newer figure", async () => {
    const adapterKey = await seedSource();
    const newer = new Date("2026-08-01T10:01:00.000Z");
    await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total: 120,
      asOf: newer,
      origin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
      readAt: newer,
    });
    await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total: 100,
      asOf: new Date("2026-08-01T10:00:00.000Z"),
      origin: SOURCE_TOTAL_ORIGIN.LISTING_CENSUS,
      readAt: new Date("2026-08-01T10:00:00.000Z"),
    });
    expect(await readTrio(adapterKey)).toEqual({
      reportedTotal: 120,
      reportedTotalAsOf: newer,
      reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
    });
    const [read] = await db
      .select({ readAt: caseLawSources.reportedTotalReadAt })
      .from(caseLawSources)
      .where(eq(caseLawSources.adapterKey, adapterKey));
    expect(read?.readAt).toEqual(newer);
  });

  test("a later set replaces every member, origin included", async () => {
    const adapterKey = await seedSource();
    await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total: 10,
      asOf: new Date("2026-08-01T00:00:00.000Z"),
      origin: SOURCE_TOTAL_ORIGIN.OPERATOR,
    });

    const asOf = new Date("2026-08-11T12:00:00.000Z");
    await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total: 11,
      asOf,
      origin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
      readAt: asOf,
    });

    expect(await readTrio(adapterKey)).toEqual({
      reportedTotal: 11,
      reportedTotalAsOf: asOf,
      reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
    });
  });

  // 2_147_483_648 is one past the `integer` column's range: without the
  // writer's own bound it satisfies every "positive whole number" check and is
  // refused by PostgreSQL instead, mid-transaction.
  test.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 2,
    2_147_483_648,
  ])("a total of %p is refused and writes nothing", async (total) => {
    const adapterKey = await seedSource();

    const rejection = await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total,
      asOf: new Date("2026-08-11T09:00:00.000Z"),
      origin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
      readAt: new Date("2026-08-11T09:00:00.000Z"),
    }).catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(SourceReportedTotalError);

    expect(await readTrio(adapterKey)).toEqual({
      reportedTotal: null,
      reportedTotalAsOf: null,
      reportedTotalOrigin: null,
    });
  });

  // The other side of the bound: the largest value the column can hold must
  // still go through, so the guard cannot drift into rejecting valid totals.
  test("the column's largest value is accepted", async () => {
    const adapterKey = await seedSource();

    const applied = await setSourceReportedTotal({
      scopedDb,
      adapterKey,
      total: 2_147_483_647,
      asOf: new Date("2026-08-11T09:00:00.000Z"),
      origin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
      readAt: new Date("2026-08-11T09:00:00.000Z"),
    });

    expect(applied).toBe(true);
    expect((await readTrio(adapterKey))?.reportedTotal).toBe(2_147_483_647);
  });

  test("an adapter key no source carries reports back, and writes nothing", async () => {
    const present = await seedSource();

    const applied = await setSourceReportedTotal({
      scopedDb,
      adapterKey: `${present}-absent`,
      total: 7,
      asOf: new Date("2026-08-11T09:00:00.000Z"),
      origin: SOURCE_TOTAL_ORIGIN.OPERATOR,
    });

    expect(applied).toBe(false);
    expect(await readTrio(present)).toEqual({
      reportedTotal: null,
      reportedTotalAsOf: null,
      reportedTotalOrigin: null,
    });
  });

  // The origin values live in two places by necessity: the TypeScript union and
  // the column's check constraint. Exercising every declared member against the
  // real constraint binds the two — a member added to one and not the other
  // fails here rather than at a write.
  test.each(Object.values(SOURCE_TOTAL_ORIGIN))(
    "the database accepts the declared origin %p",
    async (origin) => {
      const adapterKey = await seedSource();

      const asOf = new Date("2026-08-11T09:00:00.000Z");
      // A figure recorded by hand is no read, so it carries no read time.
      const applied = await setSourceReportedTotal(
        origin === SOURCE_TOTAL_ORIGIN.OPERATOR
          ? { scopedDb, adapterKey, total: 3, asOf, origin }
          : { scopedDb, adapterKey, total: 3, asOf, origin, readAt: asOf },
      );

      expect(applied).toBe(true);
      expect((await readTrio(adapterKey))?.reportedTotalOrigin).toBe(origin);
    },
  );

  test("the database refuses an origin outside the declared set", async () => {
    const adapterKey = await seedSource();

    const rejection = await db
      .update(caseLawSources)
      .set({
        reportedTotal: 5,
        reportedTotalAsOf: new Date("2026-08-11T09:00:00.000Z"),
        // SAFETY: the point of this test is the value the union forbids, so
        // the cast is what lets the constraint be the thing under test.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- exercising the database's own guard against an unlisted origin
        reportedTotalOrigin: "guessed" as SourceTotalOrigin,
      })
      .where(eq(caseLawSources.adapterKey, adapterKey))
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect(await readTrio(adapterKey)).toEqual({
      reportedTotal: null,
      reportedTotalAsOf: null,
      reportedTotalOrigin: null,
    });
  });

  // The writer always sets the three together, so only a path that bypasses it
  // can split them. That is exactly what the constraint exists for.
  test.each([
    ["total alone", { reportedTotal: 5 }],
    ["date alone", { reportedTotalAsOf: new Date("2026-08-11T09:00:00.000Z") }],
    ["origin alone", { reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.OPERATOR }],
  ])("the database refuses a partial trio: %s", async (_label, patch) => {
    const adapterKey = await seedSource();

    const rejection = await db
      .update(caseLawSources)
      .set(patch)
      .where(eq(caseLawSources.adapterKey, adapterKey))
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect(await readTrio(adapterKey)).toEqual({
      reportedTotal: null,
      reportedTotalAsOf: null,
      reportedTotalOrigin: null,
    });
  });

  test("the database refuses a non-positive total written around the writer", async () => {
    const adapterKey = await seedSource();

    const rejection = await db
      .update(caseLawSources)
      .set({
        reportedTotal: 0,
        reportedTotalAsOf: new Date("2026-08-11T09:00:00.000Z"),
        reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.OPERATOR,
      })
      .where(eq(caseLawSources.adapterKey, adapterKey))
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect(await readTrio(adapterKey)).toEqual({
      reportedTotal: null,
      reportedTotalAsOf: null,
      reportedTotalOrigin: null,
    });
  });

  // ── the stored count ──────────────────────────────────────────────────────
  //
  // The same module owns the numerator, and what is asserted here is again the
  // writer's invariant rather than the column: it counts at most once per
  // interval, a count it cannot finish leaves the previous figure standing, and
  // a replay converges instead of fighting a concurrent worker.

  const NOW = new Date("2026-09-19T12:00:00.000Z");

  const seedCountedSource = async (rows: number, dueAt = NOW) => {
    let id = createSafeId<"caseLawSource">();
    // Phase-focused fixtures leave room for independently tested deployment spacing.
    while (
      sourceStoredTotalNextRefreshAt(
        id,
        new Date(NOW.getTime() + 1),
      ).getTime() <
      NOW.getTime() + 2 * SOURCE_STORED_TOTAL_GLOBAL_SPACING
    ) {
      id = createSafeId<"caseLawSource">();
    }
    const adapterKey = `stored-total-${id}`;
    await db.insert(caseLawSources).values({
      id,
      adapterKey,
      name: "stored total fixture",
      storedTotalNextRefreshAt: dueAt,
    });
    if (rows > 0) {
      await db.insert(caseLawDecisions).values(
        Array.from({ length: rows }, (_, index) => ({
          caseNumber: `${adapterKey}-${index}`,
          country: "CZE",
          court: "Court",
          language: "cs",
          sourceId: id,
        })),
      );
    }
    return id;
  };

  const readStoredPair = async (sourceId: SafeId<"caseLawSource">) =>
    (
      await db
        .select({
          storedTotal: caseLawSources.storedTotal,
          storedTotalAsOf: caseLawSources.storedTotalAsOf,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0);

  const readOutcome = async (sourceId: SafeId<"caseLawSource">) =>
    (
      await db
        .select({
          outcome: caseLawSources.storedTotalLastOutcome,
          since: caseLawSources.storedTotalLastOutcomeSince,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0);

  const readScheduledDue = async (sourceId: SafeId<"caseLawSource">) => {
    const due = (
      await db
        .select({ due: caseLawSources.storedTotalNextRefreshAt })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0)?.due;
    if (due === null || due === undefined) {
      return panic("Expected durable source refresh schedule");
    }
    return due;
  };
  const readEligibleDue = readScheduledDue;
  const setDue = async (sourceId: SafeId<"caseLawSource">, due: Date) => {
    await db
      .update(caseLawSources)
      .set({ storedTotalNextRefreshAt: due })
      .where(eq(caseLawSources.id, sourceId));
  };

  const countInTest = async (sourceId: SafeId<"caseLawSource">) =>
    (
      await db
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
        .limit(100)
    ).length;

  const refreshForTest = async ({
    now,
    deadline = startCycleDeadline({ budgetMs: 10 * 60_000 }),
    ...options
  }: Omit<
    Parameters<typeof refreshSourceStoredTotal>[0],
    "acquireAdmission" | "readDatabaseNow" | "deadline"
  > & { now: Date } & Partial<
      Pick<
        Parameters<typeof refreshSourceStoredTotal>[0],
        "acquireAdmission" | "deadline"
      >
    >) =>
    await refreshSourceStoredTotal({
      ...options,
      deadline,
      readDatabaseNow: async () => now,
      acquireAdmission: options.acquireAdmission ?? (async () => "granted"),
      countSource: options.countSource ?? countInTest,
    });
  test("an explicitly due cycle counts the source and stamps the pair", async () => {
    const sourceId = await seedCountedSource(3);

    expect(await refreshForTest({ scopedDb, sourceId, now: NOW })).toBe(
      "refreshed",
    );
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 3,
      storedTotalAsOf: NOW,
    });
  });

  test("a source is not recounted before its own next phase", async () => {
    const sourceId = await seedCountedSource(2);
    await refreshForTest({ scopedDb, sourceId, now: NOW });

    // The corpus grows, but the source phase is not due.
    await db.insert(caseLawDecisions).values({
      caseNumber: `${sourceId}-late`,
      country: "CZE",
      court: "Court",
      language: "cs",
      sourceId,
    });
    const withinInterval = new Date(
      (await readEligibleDue(sourceId)).getTime() - 1,
    );

    expect(
      await refreshForTest({ scopedDb, sourceId, now: withinInterval }),
    ).toBe("fresh");
    // Proven by the figure, not by the return value: the old count stands.
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 2,
      storedTotalAsOf: NOW,
    });
  });

  test("the source phase boundary recounts", async () => {
    const sourceId = await seedCountedSource(1);
    await refreshForTest({ scopedDb, sourceId, now: NOW });
    await db.insert(caseLawDecisions).values({
      caseNumber: `${sourceId}-second`,
      country: "CZE",
      court: "Court",
      language: "cs",
      sourceId,
    });
    const atBoundary = await readEligibleDue(sourceId);
    // The obsolete rolling 24-hour guard would refuse this fixed phase.
    expect(atBoundary.getTime()).toBeLessThan(
      NOW.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
    );
    expect(atBoundary.getTime()).toBeGreaterThanOrEqual(
      NOW.getTime() + SOURCE_STORED_TOTAL_GLOBAL_SPACING,
    );

    expect(await refreshForTest({ scopedDb, sourceId, now: atBoundary })).toBe(
      "refreshed",
    );
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 2,
      storedTotalAsOf: atBoundary,
    });
  });

  test("replaying a refresh is a fixed point", async () => {
    const sourceId = await seedCountedSource(4);
    await refreshForTest({ scopedDb, sourceId, now: NOW });
    const first = await readStoredPair(sourceId);

    await refreshForTest({ scopedDb, sourceId, now: NOW });

    expect(await readStoredPair(sourceId)).toEqual(first);
  });

  test("a count that cannot finish leaves the previous figure standing", async () => {
    const sourceId = await seedCountedSource(2);
    await refreshForTest({ scopedDb, sourceId, now: NOW });
    const past = await readEligibleDue(sourceId);

    const warn = spyOn(logger, "warn");
    try {
      expect(
        await refreshForTest({
          scopedDb,
          sourceId,
          now: past,
          countSource: async () => {
            throw Object.assign(
              new Error("canceling statement due to statement timeout"),
              { code: "57014" },
            );
          },
        }),
      ).toBe("unavailable");
      // The warning preserves the SQLSTATE while the durable attempt backs off retries.
      expect(warn).toHaveBeenCalledWith(
        "case_law.source_stored_total.unavailable",
        expect.objectContaining({ sourceId, "error.cause.pg_code": "57014" }),
      );
    } finally {
      warn.mockRestore();
    }
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 2,
      storedTotalAsOf: NOW,
    });
  });

  // ── the role that actually runs it ────────────────────────────────────────
  //
  // Every test above runs as the database owner, which holds every column. In
  // production this module runs as `stella_ingestion`, whose UPDATE on
  // `case_law_sources` is granted column by column, so a column added without a
  // grant is refused with 42501 and the refresh reports "unavailable" rather
  // than raising. That is how `stored_total` shipped: counted on every cycle,
  // written on none. These run the real writers under the real role.

  const ingestionScopedDb: ScopedDb = async (callback) =>
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
      return await callback(asTestRaw<Transaction>(tx));
    });

  test("the ingestion role counts a source and writes the stored pair", async () => {
    const sourceId = await seedCountedSource(3);
    const countedAt = new Date("2026-09-22T08:00:00.000Z");
    await setDue(sourceId, countedAt);

    expect(
      await refreshForTest({
        scopedDb: ingestionScopedDb,
        sourceId,
        now: countedAt,
        countSource: async (id) =>
          await ingestionScopedDb(
            async (tx) =>
              (
                await tx
                  .select({ id: caseLawDecisions.id })
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.sourceId, id))
                  .limit(100)
              ).length,
          ),
      }),
    ).toBe("refreshed");
    // A refused UPDATE would surface as "unavailable", and one that matched no
    // row as "fresh", so the figure is what proves the write landed.
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 3,
      storedTotalAsOf: countedAt,
    });
  });

  test("the exact count bridge reads under the ingestion role", async () => {
    const sourceId = await seedCountedSource(3);
    const observedRoles: string[] = [];
    const dedicatedDb = markRlsDatabase({
      transaction: async <T>(
        fn: (tx: TransactionOf<typeof db>) => Promise<T>,
      ): Promise<T> =>
        await db.transaction(async (tx) => {
          const value = await fn(tx);
          const role = (
            await tx.execute(sql`SELECT current_user AS role`, "objects")
          ).at(0)?.["role"];
          if (typeof role === "string") {
            observedRoles.push(role);
          }
          return value;
        }),
    });

    const total = await countSourceThroughIngestionRole({
      database: dedicatedDb,
      sourceId,
    });
    expect(total).toEqual(Result.ok(3));
    expect(observedRoles).toEqual(["stella_ingestion"]);
  });

  test("the ingestion role writes the reported trio", async () => {
    const sourceId = createSafeId<"caseLawSource">();
    const adapterKey = `reported-total-role-${sourceId}`;
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey,
      name: "reported total role fixture",
    });
    const asOf = new Date("2026-09-22T08:30:00.000Z");

    expect(
      await setSourceReportedTotal({
        scopedDb: ingestionScopedDb,
        adapterKey,
        total: 42,
        asOf,
        origin: "adapter-poll",
        readAt: asOf,
      }),
    ).toBe(true);
    expect(await readTrio(adapterKey)).toEqual({
      reportedTotal: 42,
      reportedTotalAsOf: asOf,
      reportedTotalOrigin: "adapter-poll",
    });
  });

  test("the ingestion role is refused a source column outside the grant", async () => {
    const sourceId = await seedCountedSource(0);

    const refusal = await db
      .transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
        await tx.execute(
          sql`UPDATE case_law_sources SET name = 'renamed' WHERE id = ${sourceId}`,
        );
        return "no rejection";
      })
      // Drizzle wraps the driver error, so the refusal is on the cause chain.
      .catch((error: unknown) => {
        const messages: string[] = [];
        let current = error;
        while (current instanceof Error) {
          messages.push(current.message);
          current = current.cause;
        }
        return messages.join(" | ");
      });

    expect(refusal).toContain("permission denied");
  });

  test("a worker holding a stale as-of loses to the one that already wrote", async () => {
    const sourceId = await seedCountedSource(5);
    const fresher = new Date(
      NOW.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS * 3,
    );
    // The winner stamps a fresh as-of first.
    await refreshForTest({ scopedDb, sourceId, now: fresher });

    // The loser started its cycle earlier and carries an older `now`. Its
    // compare-and-set matches no row, so it writes nothing rather than moving
    // the figure backwards.
    expect(await refreshForTest({ scopedDb, sourceId, now: NOW })).toBe(
      "fresh",
    );
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 5,
      storedTotalAsOf: fresher,
    });
  });

  test("a concurrent refresh cannot replace a count observed before its write", async () => {
    const sourceId = await seedCountedSource(2);
    const timestamp = { later: NOW };

    const result = await refreshForTest({
      scopedDb,
      sourceId,
      now: NOW,
      countSource: async (id) => {
        timestamp.later = await readEligibleDue(id);
        await refreshForTest({
          scopedDb,
          sourceId: id,
          now: timestamp.later,
        });
        return 1;
      },
    });

    expect(result).toBe("superseded");
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 2,
      storedTotalAsOf: timestamp.later,
    });
  });

  test("a failed attempt backs off at just under the interval and retries at its boundary", async () => {
    const sourceId = await seedCountedSource(0);
    let calls = 0;
    const countSource = async () => {
      calls += 1;
      throw Object.assign(new Error("statement timeout"), { code: "57014" });
    };
    expect(
      await refreshForTest({ scopedDb, sourceId, now: NOW, countSource }),
    ).toBe("unavailable");
    const attempted = (
      await db
        .select({ at: caseLawSources.storedTotalAttemptedAt })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0)?.at;
    expect(attempted).toEqual(NOW);
    const due = await readEligibleDue(sourceId);
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: null,
      storedTotalAsOf: null,
    });
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: new Date(due.getTime() - 1),
        countSource,
      }),
    ).toBe("fresh");
    expect(calls).toBe(1);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: new Date(due),
        countSource,
      }),
    ).toBe("unavailable");
    expect(calls).toBe(2);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: new Date(due.getTime() + 1),
        countSource,
      }),
    ).toBe("fresh");
    expect(calls).toBe(2);
  });

  const interruptionCases = [
    {
      label: "phase minus eleven minutes",
      id: "0199a111-1111-7111-8111-000000000000",
      crossesMidnight: false,
    },
    {
      label: "phase across UTC midnight",
      id: "0199a111-1111-7111-8111-00000000003b",
      crossesMidnight: true,
    },
  ].flatMap((scenario) =>
    ["crash", "failed count without a backoff write"].map(
      (interruption) =>
        [
          `${interruption}: ${scenario.label} keeps a full daily backoff across reopening`,
          scenario,
          interruption,
        ] as const,
    ),
  );
  test.each(interruptionCases)("%s", async (_label, scenario, interruption) => {
    const sourceId = toSafeId<"caseLawSource">(scenario.id);
    const phase = sourceStoredTotalNextRefreshAt(
      sourceId,
      new Date("2026-09-20T00:00:00Z"),
    );
    const attempted = new Date(phase.getTime() - 11 * 60_000);
    const asOf = new Date(
      attempted.getTime() - SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
    );
    if (scenario.crossesMidnight) {
      expect(attempted.toISOString().slice(0, 10)).not.toBe(
        phase.toISOString().slice(0, 10),
      );
    }
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `interrupted-${sourceId}`,
      name: "Interrupted stored-total fixture",
      storedTotal: 7,
      storedTotalAsOf: asOf,
      storedTotalNextRefreshAt: attempted,
    });
    await withGatedTestClients(url, async ({ openClient }) => {
      const worker = openClient();
      await worker.db.execute(sql.raw(`SET search_path TO ${schema}, public`));
      const workerScope: ScopedDb = async (callback) =>
        await worker.db.transaction(
          async (tx) => await callback(asTestRaw<Transaction>(tx)),
        );
      if (interruption === "crash") {
        expect(
          await workerScope(
            async (tx) =>
              await sourceStoredTotalRefreshClaim({
                tx,
                sourceId,
                now: attempted,
              }),
          ),
        ).toHaveLength(1);
        return;
      }
      let transactions = 0;
      const rejectPostClaimWrite: ScopedDb = async (callback) => {
        transactions += 1;
        if (transactions > 2) {
          throw new Error("Post-claim backoff storage unavailable");
        }
        return await workerScope(callback);
      };
      let failedCounts = 0;
      expect(
        await refreshForTest({
          scopedDb: rejectPostClaimWrite,
          sourceId,
          now: attempted,
          countSource: async () => {
            failedCounts += 1;
            throw Object.assign(new Error("statement timeout"), {
              code: "57014",
            });
          },
        }),
      ).toBe("unavailable");
      // The candidate read and the claim; the third is the outcome record,
      // refused like every write after the claim. The backoff needs none.
      expect(transactions).toBe(3);
      expect(failedCounts).toBe(1);
    });
    expect((await readOutcome(sourceId))?.outcome).toBeNull();
    const failureDue = await readScheduledDue(sourceId);
    expect(failureDue.getTime()).toBeGreaterThanOrEqual(
      attempted.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
    );
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 7,
      storedTotalAsOf: asOf,
    });
    await withGatedTestClients(url, async ({ openClient }) => {
      const worker = openClient();
      await worker.db.execute(sql.raw(`SET search_path TO ${schema}, public`));
      const restartScope: ScopedDb = async (callback) =>
        await worker.db.transaction(
          async (tx) => await callback(asTestRaw<Transaction>(tx)),
        );
      let counts = 0;
      const countSource = async () => {
        counts += 1;
        return 9;
      };
      const outcomes = await Promise.all(
        [
          phase,
          new Date(
            attempted.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS - 1,
          ),
        ].map(
          async (now) =>
            await refreshForTest({
              scopedDb: restartScope,
              sourceId,
              now,
              countSource,
            }),
        ),
      );
      expect(outcomes).toEqual(["fresh", "fresh"]);
      expect(counts).toBe(0);
      expect(await readStoredPair(sourceId)).toEqual({
        storedTotal: 7,
        storedTotalAsOf: asOf,
      });
      expect(
        await refreshForTest({
          scopedDb: restartScope,
          sourceId,
          now: failureDue,
          countSource,
        }),
      ).toBe("refreshed");
      expect(counts).toBe(1);
      expect(await readScheduledDue(sourceId)).toEqual(
        sourceStoredTotalNextRefreshAt(
          sourceId,
          new Date(failureDue.getTime() + 1),
        ),
      );
    });
  });

  test("overlapping independent workers claim once before invoking the estimator", async () => {
    const sourceId = await seedCountedSource(0);
    await withGatedTestClients(url, async ({ openClient }) => {
      const firstDb = openClient().db;
      const secondDb = openClient().db;
      const locker = await openClient().sql.reserve();
      await firstDb.execute(sql.raw(`SET search_path TO ${schema}, public`));
      await secondDb.execute(sql.raw(`SET search_path TO ${schema}, public`));
      const entered = [
        Promise.withResolvers<undefined>(),
        Promise.withResolvers<undefined>(),
      ];
      const firstEntered = entered[0] ?? panic("Missing first-worker barrier");
      const secondEntered =
        entered[1] ?? panic("Missing second-worker barrier");
      let firstTransactions = 0;
      let secondTransactions = 0;
      const firstScope: ScopedDb = async (callback) =>
        await firstDb.transaction(async (tx) => {
          if (firstTransactions++ === 0) {
            firstEntered.resolve(undefined);
          }
          return await callback(asTestRaw<Transaction>(tx));
        });
      const secondScope: ScopedDb = async (callback) =>
        await secondDb.transaction(async (tx) => {
          if (secondTransactions++ === 0) {
            secondEntered.resolve(undefined);
          }
          return await callback(asTestRaw<Transaction>(tx));
        });
      const firstPid = (
        await firstDb.execute(sql`SELECT pg_backend_pid() AS pid`, "objects")
      ).at(0)?.["pid"];
      const secondPid = (
        await secondDb.execute(sql`SELECT pg_backend_pid() AS pid`, "objects")
      ).at(0)?.["pid"];
      if (typeof firstPid !== "number" || typeof secondPid !== "number") {
        throw new TypeError("Expected PostgreSQL backend identifiers");
      }
      expect(firstPid).not.toBe(secondPid);
      await locker.unsafe("BEGIN");
      await locker.unsafe(
        `SELECT id FROM ${schema}.case_law_sources WHERE id = $1 FOR UPDATE`,
        [sourceId],
      );
      let calls = 0;
      const countSource = async () => {
        calls += 1;
        return 7;
      };
      const first = refreshForTest({
        scopedDb: firstScope,
        sourceId,
        now: NOW,
        countSource,
      });
      const second = refreshForTest({
        scopedDb: secondScope,
        sourceId,
        now: NOW,
        countSource,
      });
      try {
        await Promise.all([firstEntered.promise, secondEntered.promise]);
        // Observe both server-side waits before releasing the row: a
        // read-then-update mutation must have read the old row twice.
        await waitForExternalState({
          description: "both refreshes wait on the row lock",
          timeoutMs: 3000,
          read: async () =>
            (
              await locker.unsafe<{ blocked: boolean }[]>(
                "SELECT cardinality(pg_blocking_pids($1::int)) > 0 AND cardinality(pg_blocking_pids($2::int)) > 0 AS blocked",
                [firstPid, secondPid],
              )
            ).at(0)?.blocked === true,
        });
        expect(calls).toBe(0);
      } finally {
        await locker.unsafe("COMMIT");
        await locker.release();
      }
      expect((await Promise.all([first, second])).toSorted()).toEqual([
        "fresh",
        "refreshed",
      ]);
      expect(calls).toBe(1);
      expect(await readStoredPair(sourceId)).toEqual({
        storedTotal: 7,
        storedTotalAsOf: NOW,
      });
    });
  });

  test("a stale provider result cannot overwrite a newer attempt's count", async () => {
    const sourceId = await seedCountedSource(0);
    const barrier = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const first = refreshForTest({
      scopedDb,
      sourceId,
      now: NOW,
      countSource: async () => {
        started.resolve(undefined);
        await barrier.promise;
        return 11;
      },
    });

    await started.promise;
    const later = await readEligibleDue(sourceId);
    try {
      expect(
        await refreshForTest({
          scopedDb,
          sourceId,
          now: later,
          countSource: async () => 22,
        }),
      ).toBe("refreshed");
    } finally {
      barrier.resolve(undefined);
      expect(await first).toBe("superseded");
    }
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 22,
      storedTotalAsOf: later,
    });
  });

  test("initial scheduling batches distinct source phases and preserves scheduled rows", async () => {
    const recent = await seedCountedSource(0);
    const unmeasured = await seedCountedSource(0);
    const scheduled = await seedCountedSource(0);
    await db
      .update(caseLawSources)
      .set({
        storedTotal: 0,
        storedTotalAsOf: NOW,
        storedTotalNextRefreshAt: null,
      })
      .where(eq(caseLawSources.id, recent));
    await db
      .update(caseLawSources)
      .set({
        storedTotalAsOf: null,
        storedTotalAttemptedAt: null,
        storedTotalNextRefreshAt: null,
      })
      .where(eq(caseLawSources.id, unmeasured));
    const future = new Date(
      NOW.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS * 3,
    );
    await setDue(scheduled, future);
    let admissions = 0;
    expect(
      await refreshNextSourceStoredTotal({
        scopedDb,
        deadline: startCycleDeadline({ budgetMs: 10 * 60_000 }),
        readDatabaseNow: async () => NOW,
        acquireAdmission: async (phase) => {
          if (phase === "start") {
            return "granted";
          }
          admissions += 1;
          return "held";
        },
        countSource: async () => panic("Held initialization must not count"),
      }),
    ).toBe("held");
    expect(admissions).toBe(1);
    expect(await readScheduledDue(recent)).toEqual(
      sourceStoredTotalNextRefreshAt(recent, new Date(NOW.getTime() + 1)),
    );
    expect(await readScheduledDue(unmeasured)).toEqual(
      sourceStoredTotalNextRefreshAt(
        unmeasured,
        new Date(NOW.getTime() - SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS + 1),
      ),
    );
    expect(await readScheduledDue(scheduled)).toEqual(future);
  });

  test("legacy successes resume their own phase while independent due sources remain eligible", async () => {
    const first = await seedCountedSource(0);
    const second = await seedCountedSource(0);
    await db
      .update(caseLawSources)
      .set({
        storedTotal: 10,
        storedTotalAsOf: NOW,
        storedTotalNextRefreshAt: null,
      })
      .where(eq(caseLawSources.id, first));
    const old = new Date(
      NOW.getTime() - SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS * 2,
    );
    await db
      .update(caseLawSources)
      .set({ storedTotal: 8, storedTotalAsOf: old })
      .where(eq(caseLawSources.id, second));
    let calls = 0;
    const countSource = async () => {
      calls += 1;
      return 20;
    };
    await setDue(
      second,
      new Date(NOW.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS),
    );
    expect(
      await refreshNextSourceStoredTotal({
        scopedDb,
        deadline: startCycleDeadline({ budgetMs: 10 * 60_000 }),
        readDatabaseNow: async () => new Date(NOW.getTime() + 1),
        acquireAdmission: async () =>
          panic("Future legacy phase must not request admission"),
        countSource,
      }),
    ).toBe("fresh");
    expect(calls).toBe(0);
    expect(await readEligibleDue(first)).toEqual(
      sourceStoredTotalNextRefreshAt(first, new Date(NOW.getTime() + 1)),
    );
    expect(await readStoredPair(second)).toEqual({
      storedTotal: 8,
      storedTotalAsOf: old,
    });
    expect(
      (
        await db
          .select({ at: caseLawSources.storedTotalAttemptedAt })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, second))
          .limit(1)
      ).at(0)?.at,
    ).toBeNull();
    await setDue(second, new Date(NOW.getTime() + 1));
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: second,
        now: new Date(NOW.getTime() + 1),
        countSource,
      }),
    ).toBe("refreshed");
    expect(calls).toBe(1);
    expect(await readStoredPair(first)).toEqual({
      storedTotal: 10,
      storedTotalAsOf: NOW,
    });
    expect(await readStoredPair(second)).toEqual({
      storedTotal: 20,
      storedTotalAsOf: new Date(NOW.getTime() + 1),
    });
    const phase = await readScheduledDue(first);
    expect(phase.getTime()).toBeLessThan(
      NOW.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
    );
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: first,
        now: phase,
        countSource,
      }),
    ).toBe("refreshed");
    expect(calls).toBe(2);
    expect(await readStoredPair(first)).toEqual({
      storedTotal: 20,
      storedTotalAsOf: phase,
    });
  });

  test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    "invalid count %s preserves the last pair and durable backoff",
    async (value) => {
      const sourceId = await seedCountedSource(0);
      await db
        .update(caseLawSources)
        .set({ storedTotal: 3, storedTotalAsOf: NOW })
        .where(eq(caseLawSources.id, sourceId));
      const attemptedAt = new Date(
        NOW.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
      );
      await setDue(sourceId, attemptedAt);
      let calls = 0;
      const countSource = async () => {
        calls += 1;
        return value;
      };
      expect(
        await refreshForTest({
          scopedDb,
          sourceId,
          now: attemptedAt,
          countSource,
        }),
      ).toBe("unavailable");
      expect(
        await refreshForTest({
          scopedDb,
          sourceId,
          now: new Date(attemptedAt.getTime() + 1),
          countSource,
        }),
      ).toBe("fresh");
      expect(calls).toBe(1);
      expect(await readStoredPair(sourceId)).toEqual({
        storedTotal: 3,
        storedTotalAsOf: NOW,
      });
      expect(
        (
          await db
            .select({ at: caseLawSources.storedTotalAttemptedAt })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
            .limit(1)
        ).at(0)?.at,
      ).toEqual(attemptedAt);
    },
  );

  test("exact counts track insert, delete, source reassignment and replay", async () => {
    const first = await seedCountedSource(600);
    const second = await seedCountedSource(200);
    const ingestionDb = markRlsDatabase({
      transaction: async <T>(
        fn: (tx: TransactionOf<typeof db>) => Promise<T>,
      ): Promise<T> => await db.transaction(fn),
    });
    let calls = 0;
    const countSource = async (sourceId: SafeId<"caseLawSource">) => {
      calls += 1;
      const total = await countSourceThroughIngestionRole({
        database: ingestionDb,
        sourceId,
      });
      return total;
    };
    const assertCount = async (
      sourceId: SafeId<"caseLawSource">,
      expected: number,
    ) => {
      const row = await readStoredPair(sourceId);
      expect(row?.storedTotal).toBe(expected);
    };
    await db.execute(sql`ANALYZE case_law_decisions`);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: first,
        now: NOW,
        countSource,
      }),
    ).toBe("refreshed");
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: second,
        now: new Date(NOW.getTime() + SOURCE_STORED_TOTAL_GLOBAL_SPACING),
        countSource,
      }),
    ).toBe("refreshed");
    await assertCount(first, 600);
    await assertCount(second, 200);
    const deleted = await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, first))
      .limit(100);
    await db.delete(caseLawDecisions).where(
      inArray(
        caseLawDecisions.id,
        deleted.map(({ id }) => id),
      ),
    );
    const reassigned = await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, first))
      .limit(100);
    await db
      .update(caseLawDecisions)
      .set({ sourceId: second })
      .where(
        inArray(
          caseLawDecisions.id,
          reassigned.map(({ id }) => id),
        ),
      );
    await db.execute(sql`ANALYZE case_law_decisions`);
    const later = new Date(
      Math.max(
        (await readEligibleDue(first)).getTime(),
        (await readEligibleDue(second)).getTime(),
      ),
    );
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: first,
        now: later,
        countSource,
      }),
    ).toBe("refreshed");
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: second,
        now: new Date(later.getTime() + SOURCE_STORED_TOTAL_GLOBAL_SPACING),
        countSource,
      }),
    ).toBe("refreshed");
    await assertCount(first, 400);
    await assertCount(second, 300);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: first,
        now: later,
        countSource,
      }),
    ).toBe("fresh");
    expect(calls).toBe(4);
    await assertCount(first, 400);
  });
  test("an old successful count cannot write after a newer failed attempt", async () => {
    const sourceId = await seedCountedSource(0);
    const originalAsOf = new Date(
      NOW.getTime() - SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
    );
    await db
      .update(caseLawSources)
      .set({ storedTotal: 3, storedTotalAsOf: originalAsOf })
      .where(eq(caseLawSources.id, sourceId));
    const barrier = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const old = refreshForTest({
      scopedDb,
      sourceId,
      now: NOW,
      countSource: async () => {
        started.resolve(undefined);
        await barrier.promise;
        return 11;
      },
    });

    await started.promise;
    const newer = await readEligibleDue(sourceId);
    try {
      expect(
        await refreshForTest({
          scopedDb,
          sourceId,
          now: newer,
          countSource: async () => {
            throw Object.assign(new Error("new attempt timed out"), {
              code: "57014",
            });
          },
        }),
      ).toBe("unavailable");
    } finally {
      barrier.resolve(undefined);
      expect(await old).toBe("superseded");
    }
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 3,
      storedTotalAsOf: originalAsOf,
    });
    expect(
      (
        await db
          .select({ at: caseLawSources.storedTotalAttemptedAt })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
          .limit(1)
      ).at(0)?.at,
    ).toEqual(newer);
    expect(await readScheduledDue(sourceId)).toEqual(
      sourceStoredTotalNextRefreshAt(
        sourceId,
        new Date(newer.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS),
      ),
    );
  });

  test("first unmeasured observation is immediately admitted at its most recent source phase", async () => {
    const sourceId = await seedCountedSource(0);
    await db
      .update(caseLawSources)
      .set({ storedTotalNextRefreshAt: null })
      .where(eq(caseLawSources.id, sourceId));
    let admissions = 0;
    let counts = 0;
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        acquireAdmission: async (phase) => {
          if (phase === "start") {
            return "granted";
          }
          admissions += 1;
          return "granted";
        },
        countSource: async () => {
          counts += 1;
          return 9;
        },
      }),
    ).toBe("refreshed");
    expect(admissions).toBe(1);
    expect(counts).toBe(1);
    expect(await readScheduledDue(sourceId)).toEqual(
      sourceStoredTotalNextRefreshAt(sourceId, new Date(NOW.getTime() + 1)),
    );
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 9,
      storedTotalAsOf: NOW,
    });
  });

  test("due work admits before claiming and counts only after grant", async () => {
    const sourceId = await seedCountedSource(0);
    const admission = Promise.withResolvers<"granted" | "held">();
    const entered = Promise.withResolvers<undefined>();
    let counts = 0;
    const refresh = refreshForTest({
      scopedDb,
      sourceId,
      now: NOW,
      acquireAdmission: async (phase) => {
        if (phase === "start") {
          return "granted";
        }
        entered.resolve(undefined);
        return await admission.promise;
      },
      countSource: async () => {
        counts += 1;
        return 9;
      },
    });
    try {
      await entered.promise;
      expect(counts).toBe(0);
      await withGatedTestClients(url, async ({ openClient }) => {
        const observer = openClient().db;
        await observer.execute(sql.raw(`SET search_path TO ${schema}, public`));
        const observed = (
          await observer
            .select({
              attempted: caseLawSources.storedTotalAttemptedAt,
              due: caseLawSources.storedTotalNextRefreshAt,
            })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
            .limit(1)
        ).at(0);
        expect(observed?.attempted).toBeNull();
        expect(observed?.due).toEqual(NOW);
      });
    } finally {
      admission.resolve("granted");
    }
    expect(await refresh).toBe("refreshed");
    expect(counts).toBe(1);
    expect(await readScheduledDue(sourceId)).toEqual(
      sourceStoredTotalNextRefreshAt(sourceId, new Date(NOW.getTime() + 1)),
    );
  });

  test("held admission preserves the original attempt and due slot for immediate retry", async () => {
    const sourceId = await seedCountedSource(0);
    const previous = new Date(
      NOW.getTime() - SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS * 2,
    );
    await db
      .update(caseLawSources)
      .set({
        storedTotal: 3,
        storedTotalAsOf: previous,
        storedTotalAttemptedAt: previous,
      })
      .where(eq(caseLawSources.id, sourceId));
    let counts = 0;
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        acquireAdmission: async () => "held",
        countSource: async () => {
          counts += 1;
          return 9;
        },
      }),
    ).toBe("held");
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 3,
      storedTotalAsOf: previous,
    });
    expect(await readScheduledDue(sourceId)).toEqual(NOW);
    expect(
      (
        await db
          .select({ at: caseLawSources.storedTotalAttemptedAt })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
          .limit(1)
      ).at(0)?.at,
    ).toEqual(previous);
    expect(counts).toBe(0);
    const reopened = new Date(NOW.getTime() + 1);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: reopened,
        acquireAdmission: async () => "granted",
        countSource: async () => {
          counts += 1;
          return 9;
        },
      }),
    ).toBe("refreshed");
    expect(counts).toBe(1);
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 9,
      storedTotalAsOf: reopened,
    });
  });

  test("very overdue work is refreshed without skipping its source", async () => {
    const sourceId = await seedCountedSource(0);
    let admissions = 0;
    const late = new Date(
      NOW.getTime() + 4 * SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
    );
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: late,
        acquireAdmission: async (phase) => {
          if (phase === "start") {
            return "granted";
          }
          admissions += 1;
          return "granted";
        },
        countSource: async () => 9,
      }),
    ).toBe("refreshed");
    expect(admissions).toBe(1);
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 9,
      storedTotalAsOf: late,
    });
    expect(await readScheduledDue(sourceId)).toEqual(
      sourceStoredTotalNextRefreshAt(sourceId, new Date(late.getTime() + 1)),
    );
  });

  test("most-overdue source phases drain one per cycle in order across hold and restart", async () => {
    // This schema belongs to this suite; remove earlier fixtures from this queue.
    await db
      .update(caseLawSources)
      .set({
        storedTotalNextRefreshAt: new Date(
          NOW.getTime() + 10 * SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
        ),
      })
      .where(sql`true`);
    const unsorted = Array.from({ length: 24 }, (_, index) => {
      const id = toSafeId<"caseLawSource">(
        `0198e331-e578-7000-8000-${(index + 1).toString(16).padStart(12, "0")}`,
      );
      const phase = sourceStoredTotalNextRefreshAt(
        id,
        new Date(NOW.getTime() - SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS + 1),
      );
      return {
        id,
        due: new Date(
          phase.getTime() - 3 * SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
        ),
      };
    });
    const tied = new Date(
      Math.min(...unsorted.map(({ due }) => due.getTime())),
    );
    const entries = unsorted
      .map((entry, index) => (index < 2 ? { id: entry.id, due: tied } : entry))
      .toSorted((left, right) => {
        const difference = left.due.getTime() - right.due.getTime();
        if (difference !== 0) {
          return difference;
        }
        if (left.id === right.id) {
          return 0;
        }
        return left.id < right.id ? -1 : 1;
      });
    expect(
      new Set(entries.map(({ due }) => Math.floor(due.getTime() / 3_600_000)))
        .size,
    ).toBeGreaterThan(1);
    const previous = new Date(
      NOW.getTime() - 5 * SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
    );
    await db.insert(caseLawSources).values(
      entries.toReversed().map(({ id, due }) => ({
        id,
        adapterKey: `phased-${id}`,
        name: "Phased source",
        storedTotalNextRefreshAt: due,
        storedTotalAttemptedAt: previous,
      })),
    );
    const oldest = entries.at(0) ?? panic("Missing oldest source");
    const counted: SafeId<"caseLawSource">[] = [];
    let admissions = 0;
    const countSource = async (sourceId: SafeId<"caseLawSource">) => {
      counted.push(sourceId);
      return 9;
    };
    expect(
      await refreshNextSourceStoredTotal({
        scopedDb,
        deadline: startCycleDeadline({ budgetMs: 10 * 60_000 }),
        readDatabaseNow: async () => NOW,
        acquireAdmission: async (phase) => {
          if (phase === "start") {
            return "granted";
          }
          admissions += 1;
          return "held";
        },
        countSource,
      }),
    ).toBe("held");
    expect(counted).toEqual([]);
    expect(await readScheduledDue(oldest.id)).toEqual(oldest.due);
    expect(
      (
        await db
          .select({ at: caseLawSources.storedTotalAttemptedAt })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, oldest.id))
          .limit(1)
      ).at(0)?.at,
    ).toEqual(previous);
    await withGatedTestClients(url, async ({ openClient }) => {
      const restartedDb = openClient().db;
      await restartedDb.execute(
        sql.raw(`SET search_path TO ${schema}, public`),
      );
      const restartScope: ScopedDb = async (callback) =>
        await restartedDb.transaction(
          async (tx) => await callback(asTestRaw<Transaction>(tx)),
        );
      const acquireAdmission = async (phase?: "reserve" | "start") => {
        if (phase === "start") {
          return "granted" as const;
        }
        admissions += 1;
        return "granted" as const;
      };
      for (const [index, expected] of entries.entries()) {
        const cycleNow = new Date(
          NOW.getTime() + index * SOURCE_STORED_TOTAL_GLOBAL_SPACING,
        );
        const before = counted.length;
        // db-await-in-loop: a bounded 24-source matrix proves each cycle drains exactly one durable overdue source.
        expect(
          await refreshNextSourceStoredTotal({
            scopedDb: restartScope,
            deadline: startCycleDeadline({ budgetMs: 10 * 60_000 }),
            readDatabaseNow: async () => cycleNow,
            acquireAdmission,
            countSource,
          }),
        ).toBe("refreshed");
        expect(counted.length).toBe(before + 1);
        expect(counted.at(-1)).toBe(expected.id);
        // db-await-in-loop: verify each processed source advances only its own durable fixed phase.
        expect(await readScheduledDue(expected.id)).toEqual(
          sourceStoredTotalNextRefreshAt(
            expected.id,
            new Date(cycleNow.getTime() + 1),
          ),
        );
      }
      const cycleNow = new Date(
        NOW.getTime() +
          (entries.length - 1) * SOURCE_STORED_TOTAL_GLOBAL_SPACING,
      );
      expect(
        await refreshNextSourceStoredTotal({
          scopedDb: restartScope,
          deadline: startCycleDeadline({ budgetMs: 10 * 60_000 }),
          readDatabaseNow: async () => cycleNow,
          acquireAdmission: async () => "granted",
          countSource,
        }),
      ).toBe("fresh");
    });
    expect(counted).toEqual(entries.map(({ id }) => id));
    expect(admissions).toBe(entries.length + 1);
  });
  test("concurrent independent workers share one durable global slot across overdue sources and restart", async () => {
    const sources = await Promise.all(
      Array.from({ length: 6 }, async () => await seedCountedSource(0)),
    );
    let counts = 0;
    await withGatedTestClients(url, async ({ openClient }) => {
      const workers = Array.from({ length: 4 }, () => openClient());
      const pids: number[] = [];
      const scopes: ScopedDb[] = [];
      for (const worker of workers) {
        // db-await-in-loop: each worker must own an independent backend in the same fixture schema.
        await worker.db.execute(
          sql.raw(`SET search_path TO ${schema}, public`),
        );
        const pid = (
          await worker.db.execute(
            sql`SELECT pg_backend_pid() AS pid`,
            "objects",
          )
        ).at(0)?.["pid"];
        if (typeof pid !== "number") {
          panic("Missing independent worker pid");
        }
        pids.push(pid);
        scopes.push(
          async (callback) =>
            await worker.db.transaction(
              async (tx) => await callback(asTestRaw<Transaction>(tx)),
            ),
        );
      }
      expect(new Set(pids).size).toBe(workers.length);
      const locker = await openClient().sql.reserve();
      await locker.unsafe("BEGIN");
      await locker.unsafe(
        `SELECT id FROM ${schema}.case_law_sources FOR UPDATE`,
      );
      const entered = Promise.withResolvers<undefined>();
      const released = Promise.withResolvers<undefined>();
      let admissions = 0;
      const pending = scopes.map(async (scope, index) => {
        const sourceId =
          sources.at(index) ?? panic("Missing concurrent source");
        return await refreshForTest({
          scopedDb: scope,
          sourceId,
          now: NOW,
          acquireAdmission: async (phase) => {
            if (phase === "start") {
              return "granted";
            }
            admissions += 1;
            if (admissions === scopes.length) {
              entered.resolve(undefined);
            }
            await released.promise;
            return "granted";
          },
          countSource: async () => {
            counts += 1;
            return 13;
          },
        });
      });
      try {
        await entered.promise;
        released.resolve(undefined);
        // Each claimant must reach a server-side lock before the decisive
        // rows are released.
        const expression = pids
          .map((pid) => `cardinality(pg_blocking_pids(${pid})) > 0`)
          .join(" AND ");
        await waitForExternalState({
          description: "every claimant waits on the row lock",
          timeoutMs: 3000,
          read: async () =>
            (
              await locker.unsafe<{ blocked: unknown }[]>(
                `SELECT ${expression} AS blocked`,
              )
            ).at(0)?.blocked === true,
        });
        expect(counts).toBe(0);
      } finally {
        released.resolve(undefined);
        await locker.unsafe("COMMIT");
        await locker.release();
      }
      const outcomes = await Promise.all(pending);
      expect(outcomes.filter((value) => value === "refreshed")).toHaveLength(1);
      expect(outcomes.filter((value) => value === "fresh")).toHaveLength(
        workers.length - 1,
      );
      expect(counts).toBe(1);
      const claimed = await db
        .select({ id: caseLawSources.id })
        .from(caseLawSources)
        .where(
          sql`${caseLawSources.storedTotalAttemptedAt} = ${NOW.toISOString()}::timestamptz`,
        );
      expect(claimed).toHaveLength(1);
    });
    await withGatedTestClients(url, async ({ openClient }) => {
      const restarted = openClient();
      await restarted.db.execute(
        sql.raw(`SET search_path TO ${schema}, public`),
      );
      const restartScope: ScopedDb = async (callback) =>
        await restarted.db.transaction(
          async (tx) => await callback(asTestRaw<Transaction>(tx)),
        );
      const countSource = async () => {
        counts += 1;
        return 17;
      };
      let restartedAdmissions = 0;
      const refresh = async (now: Date) =>
        await refreshNextSourceStoredTotal({
          scopedDb: restartScope,
          deadline: startCycleDeadline({ budgetMs: 10 * 60_000 }),
          readDatabaseNow: async () => now,
          acquireAdmission: async (phase) => {
            if (phase === "start") {
              return "granted";
            }
            restartedAdmissions += 1;
            return "granted";
          },
          countSource,
        });
      expect(await refresh(NOW)).toBe("fresh");
      expect(
        await refresh(
          new Date(NOW.getTime() + SOURCE_STORED_TOTAL_GLOBAL_SPACING - 1),
        ),
      ).toBe("fresh");
      expect(counts).toBe(1);
      expect(restartedAdmissions).toBe(0);
      expect(
        await refresh(
          new Date(NOW.getTime() + SOURCE_STORED_TOTAL_GLOBAL_SPACING),
        ),
      ).toBe("refreshed");
      expect(counts).toBe(2);
      expect(
        await refresh(
          new Date(NOW.getTime() + SOURCE_STORED_TOTAL_GLOBAL_SPACING),
        ),
      ).toBe("fresh");
      expect(counts).toBe(2);
      expect(restartedAdmissions).toBe(1);
    });
  });

  test("a failed count consumes global spacing while a held admission leaves it immediately available", async () => {
    const first = await seedCountedSource(0);
    const second = await seedCountedSource(0);
    let calls = 0;
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: first,
        now: NOW,
        acquireAdmission: async () => "held",
        countSource: async () => panic("Held admission must not count"),
      }),
    ).toBe("held");
    expect(
      (
        await db
          .select({ attempted: caseLawSources.storedTotalAttemptedAt })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, first))
      ).at(0)?.attempted,
    ).toBeNull();
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: first,
        now: NOW,
        countSource: async () => {
          calls += 1;
          throw Object.assign(new Error("count timed out"), {
            code: "57014",
          });
        },
      }),
    ).toBe("unavailable");
    const failedDue = await readScheduledDue(first);
    expect(failedDue).toEqual(
      sourceStoredTotalNextRefreshAt(
        first,
        new Date(NOW.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS),
      ),
    );
    const countSource = async () => {
      calls += 1;
      return 19;
    };
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: second,
        now: new Date(NOW.getTime() + SOURCE_STORED_TOTAL_GLOBAL_SPACING - 1),
        countSource,
      }),
    ).toBe("fresh");
    expect(calls).toBe(1);
    const boundary = new Date(
      NOW.getTime() + SOURCE_STORED_TOTAL_GLOBAL_SPACING,
    );
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: second,
        now: boundary,
        countSource,
      }),
    ).toBe("refreshed");
    expect(calls).toBe(2);
    expect(await readStoredPair(second)).toEqual({
      storedTotal: 19,
      storedTotalAsOf: boundary,
    });
  });

  test("an admission exception preserves the due pair and attempt because no count started", async () => {
    const sourceId = await seedCountedSource(0);
    const previous = new Date(
      NOW.getTime() - SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
    );
    await db
      .update(caseLawSources)
      .set({
        storedTotal: 3,
        storedTotalAsOf: previous,
        storedTotalAttemptedAt: previous,
      })
      .where(eq(caseLawSources.id, sourceId));
    let admissions = 0;
    let counts = 0;
    const acquireAdmission = async (phase?: "reserve" | "start") => {
      if (phase === "start") {
        return "granted" as const;
      }
      admissions += 1;
      throw Object.assign(new Error("budget admission failed"), {
        code: "57014",
      });
    };
    const countSource = async () => {
      counts += 1;
      return 9;
    };
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        acquireAdmission,
        countSource,
      }),
    ).toBe("unavailable");
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 3,
      storedTotalAsOf: previous,
    });
    expect(await readScheduledDue(sourceId)).toEqual(NOW);
    expect(
      (
        await db
          .select({ at: caseLawSources.storedTotalAttemptedAt })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
          .limit(1)
      ).at(0)?.at,
    ).toEqual(previous);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: new Date(NOW.getTime() + 1),
        acquireAdmission,
        countSource,
      }),
    ).toBe("unavailable");
    expect(admissions).toBe(2);
    expect(counts).toBe(0);
  });

  // ── how a refresh of a due source ended ───────────────────────────────────

  /** Room for the count's whole budget, so a refusal is the gate's. */
  const roomyDeadline = () => startCycleDeadline({ budgetMs: 10 * 60_000 });

  test("a refreshed source records refreshed, dated by its claim", async () => {
    const sourceId = await seedCountedSource(1);
    expect(await refreshForTest({ scopedDb, sourceId, now: NOW })).toBe(
      "refreshed",
    );
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.REFRESHED,
      since: NOW,
    });
  });

  test("a source not yet due records nothing", async () => {
    const sourceId = await seedCountedSource(
      1,
      new Date(NOW.getTime() + 60_000),
    );
    expect(await refreshForTest({ scopedDb, sourceId, now: NOW })).toBe(
      "fresh",
    );
    expect(await readOutcome(sourceId)).toEqual({
      outcome: null,
      since: null,
    });
  });

  test("a due source held by another source's recent refresh records spaced", async () => {
    const sourceId = await seedCountedSource(1);
    const other = await seedCountedSource(0, new Date(NOW.getTime() + 60_000));
    await db
      .update(caseLawSources)
      .set({ storedTotalAttemptedAt: new Date(NOW.getTime() - 60_000) })
      .where(eq(caseLawSources.id, other));
    let admissions = 0;
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        acquireAdmission: async () => {
          admissions += 1;
          return "granted";
        },
      }),
    ).toBe("fresh");
    expect(admissions).toBe(0);
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.SPACED,
      since: NOW,
    });
  });

  test("a claim lost to another source's claim records spaced", async () => {
    const sourceId = await seedCountedSource(1);
    const other = await seedCountedSource(0, new Date(NOW.getTime() + 60_000));
    let reads = 0;
    expect(
      await refreshSourceStoredTotal({
        scopedDb,
        deadline: startCycleDeadline({ budgetMs: 10 * 60_000 }),
        sourceId,
        acquireAdmission: async () => "granted",
        countSource: countInTest,
        // The second read is the claim's: another source's claim lands first.
        readDatabaseNow: async (tx) => {
          reads += 1;
          if (reads === 2) {
            await tx
              .update(caseLawSources)
              .set({ storedTotalAttemptedAt: new Date(NOW.getTime() - 1000) })
              .where(eq(caseLawSources.id, other));
          }
          return NOW;
        },
      }),
    ).toBe("fresh");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.SPACED,
      since: NOW,
    });
    expect((await readStoredPair(sourceId))?.storedTotal).toBeNull();
  });

  test("a claim lost to another worker on the same source records nothing", async () => {
    const sourceId = await seedCountedSource(1);
    let reads = 0;
    expect(
      await refreshSourceStoredTotal({
        scopedDb,
        deadline: startCycleDeadline({ budgetMs: 10 * 60_000 }),
        sourceId,
        acquireAdmission: async () => "granted",
        countSource: countInTest,
        // The second read is the claim's: another worker claims this source first.
        readDatabaseNow: async (tx) => {
          reads += 1;
          if (reads === 2) {
            await sourceStoredTotalRefreshClaim({ tx, sourceId, now: NOW });
          }
          return NOW;
        },
      }),
    ).toBe("fresh");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: null,
      since: null,
    });
  });

  test("a gate refusal with time to spare records held by the gate", async () => {
    const sourceId = await seedCountedSource(1);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        deadline: roomyDeadline(),
        acquireAdmission: async () => "held",
      }),
    ).toBe("held");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_GATE,
      since: NOW,
    });
  });

  /** The runner's own admission, reading the given load verdict. */
  const realAdmission = (
    deadline: CycleDeadline,
    kind: "normal" | "stop" | "unknown" = "normal",
  ) => {
    const admit = createSourceStoredTotalAdmission({
      readVerdict: async () => await Promise.resolve({ kind, signals: [] }),
    });
    return async (phase?: "reserve" | "start") =>
      await admit({ deadline, ...(phase === undefined ? {} : { phase }) });
  };

  test("a refusal with too little time left records held at the deadline", async () => {
    const sourceId = await seedCountedSource(1);
    const deadline = startCycleDeadline({ budgetMs: 60_000 });
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        deadline,
        acquireAdmission: realAdmission(deadline),
      }),
    ).toBe("held");
    expect((await readOutcome(sourceId))?.outcome).toBe(
      STORED_TOTAL_REFRESH_OUTCOME.HELD_DEADLINE,
    );
  });

  test("a load verdict that says wait records held by the gate", async () => {
    const sourceId = await seedCountedSource(1);
    const deadline = roomyDeadline();
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        deadline,
        acquireAdmission: realAdmission(deadline, "stop"),
      }),
    ).toBe("held");
    expect((await readOutcome(sourceId))?.outcome).toBe(
      STORED_TOTAL_REFRESH_OUTCOME.HELD_GATE,
    );
  });

  test("an unreadable load verdict records unavailable, not held by the gate", async () => {
    const sourceId = await seedCountedSource(1);
    const deadline = roomyDeadline();
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        deadline,
        acquireAdmission: realAdmission(deadline, "unknown"),
      }),
    ).toBe("held");
    expect((await readOutcome(sourceId))?.outcome).toBe(
      STORED_TOTAL_REFRESH_OUTCOME.UNAVAILABLE,
    );
  });

  /**
   * A refresh that read the source as due at `NOW`, while another refresh in
   * its own transactions runs to its end before the first one's admission
   * answers; the first is then held by the gate.
   */
  const refreshOvertakenAtAdmission = async (
    sourceId: SafeId<"caseLawSource">,
    overtake: () => Promise<void>,
    held: "held" | "out_of_time" = "held",
  ) =>
    await refreshForTest({
      scopedDb,
      sourceId,
      now: NOW,
      deadline: roomyDeadline(),
      acquireAdmission: async (phase) => {
        if (phase === "start") {
          return "granted";
        }
        await overtake();
        return held;
      },
    });

  test("a hold that fails to write leaves one outcome: unavailable", async () => {
    const sourceId = await seedCountedSource(1);
    let transactions = 0;
    // The second transaction is the hold write, after the due read.
    const holdRefused: ScopedDb = async (callback) => {
      transactions += 1;
      if (transactions === 2) {
        throw new Error("hold write refused");
      }
      return await scopedDb(callback);
    };
    expect(
      await refreshForTest({
        scopedDb: holdRefused,
        sourceId,
        now: NOW,
        deadline: roomyDeadline(),
        acquireAdmission: async () => "held",
      }),
    ).toBe("unavailable");
    expect(transactions).toBe(3);
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.UNAVAILABLE,
      since: NOW,
    });
  });

  test("a late hold from a refresh another one overtook is dropped", async () => {
    const sourceId = await seedCountedSource(2);
    const later = new Date(NOW.getTime() + 1000);
    expect(
      await refreshOvertakenAtAdmission(sourceId, async () => {
        expect(await refreshForTest({ scopedDb, sourceId, now: later })).toBe(
          "refreshed",
        );
      }),
    ).toBe("held");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.REFRESHED,
      since: later,
    });
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: 2,
      storedTotalAsOf: later,
    });
  });

  test("the slot alone drops a late hold when both refreshes read the same instant", async () => {
    const sourceId = await seedCountedSource(2);
    expect(
      await refreshOvertakenAtAdmission(sourceId, async () => {
        expect(await refreshForTest({ scopedDb, sourceId, now: NOW })).toBe(
          "refreshed",
        );
      }),
    ).toBe("held");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.REFRESHED,
      since: NOW,
    });
  });

  test("an outcome older than the recorded one is dropped on the same slot", async () => {
    const sourceId = await seedCountedSource(2);
    const later = new Date(NOW.getTime() + 1000);
    expect(
      await refreshOvertakenAtAdmission(
        sourceId,
        async () => {
          expect(
            await refreshForTest({
              scopedDb,
              sourceId,
              now: later,
              deadline: roomyDeadline(),
              acquireAdmission: async () => "held",
            }),
          ).toBe("held");
        },
        "out_of_time",
      ),
    ).toBe("held");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_GATE,
      since: later,
    });
  });

  test("a late outcome that lands over a repeated one gives way to the next refresh that ends otherwise", async () => {
    const sourceId = await seedCountedSource(2);
    const stalled = new Date(NOW.getTime() + 1000);
    const repeated = new Date(NOW.getTime() + 2000);
    const next = new Date(NOW.getTime() + 3000);
    const heldAt = async (now: Date) =>
      await refreshForTest({
        scopedDb,
        sourceId,
        now,
        deadline: roomyDeadline(),
        acquireAdmission: async () => "held",
      });
    expect(await heldAt(NOW)).toBe("held");
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: stalled,
        deadline: roomyDeadline(),
        acquireAdmission: async () => {
          // A repeated outcome keeps the time it began: the row says NOW.
          expect(await heldAt(repeated)).toBe("held");
          return "out_of_time";
        },
      }),
    ).toBe("held");
    // The stalled refresh read the source after that outcome began, on the
    // same slot, so its outcome lands; the count and the slot are untouched.
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_DEADLINE,
      since: stalled,
    });
    expect(await readScheduledDue(sourceId)).toEqual(NOW);
    expect(await readStoredPair(sourceId)).toEqual({
      storedTotal: null,
      storedTotalAsOf: null,
    });
    expect(await heldAt(next)).toBe("held");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_GATE,
      since: next,
    });
  });

  test("a cycle that ends after the selection records its source as held by the deadline", async () => {
    const sourceId = await seedCountedSource(1);
    const ending = new AbortController();
    const deadline = startCycleDeadline({
      budgetMs: 10 * 60_000,
      abortEarlyOn: [ending.signal],
    });
    let transactions = 0;
    // The first transaction is the selection; the cycle ends as it commits.
    const endsAfterSelection: ScopedDb = async (callback) => {
      transactions += 1;
      const value = await scopedDb(callback);
      if (transactions === 1) {
        ending.abort();
      }
      return value;
    };
    expect(
      await refreshNextSourceStoredTotal({
        scopedDb: endsAfterSelection,
        deadline,
        readDatabaseNow: async () => NOW,
        acquireAdmission: async () =>
          panic("A cycle past its end must not request admission"),
        countSource: async () => panic("A cycle past its end must not count"),
      }),
    ).toBe("held");
    expect(transactions).toBe(2);
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_DEADLINE,
      since: NOW,
    });
  });

  /** Another source's refresh started within the global spacing. */
  const closeGlobalSpacing = async () => {
    const recent = await seedCountedSource(
      0,
      new Date(NOW.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS),
    );
    await db
      .update(caseLawSources)
      .set({ storedTotalAttemptedAt: new Date(NOW.getTime() - 1000) })
      .where(eq(caseLawSources.id, recent));
  };

  /** A refresh pass that finds its source due and the spacing closed. */
  const spacedRefreshPass = async (passDb: ScopedDb, now: Date) =>
    await refreshNextSourceStoredTotal({
      scopedDb: passDb,
      deadline: startCycleDeadline({ budgetMs: 10 * 60_000 }),
      readDatabaseNow: async () => now,
      acquireAdmission: async () =>
        panic("A spaced source must not request admission"),
      countSource: async () => panic("A spaced source must not count"),
    });

  test.each([
    {
      ending: "a refused write",
      sqlState: "23514",
      diagnostic: "spaced outcome refused",
      severity: "error",
      grade: "defect",
      reason: "tagged_failure",
    },
    {
      ending: "the write's statement timeout",
      sqlState: "57014",
      diagnostic: "canceling statement due to statement timeout",
      severity: "warn",
      grade: "transient",
      reason: "pg_statement_budget_exhausted",
    },
    {
      ending: "a cancel by request",
      sqlState: "57014",
      diagnostic: "canceling statement due to user request",
      severity: "error",
      grade: "defect",
      reason: "pg_query_canceled",
    },
  ] as const)(
    "a spaced outcome lost to $ending is graded $grade, and the scheduling and the selection stand",
    async (refusal) => {
      const overdue = await seedCountedSource(
        1,
        new Date(NOW.getTime() - 1000),
      );
      const unscheduled = await seedCountedSource(0);
      await db
        .update(caseLawSources)
        .set({ storedTotalNextRefreshAt: null })
        .where(eq(caseLawSources.id, unscheduled));
      await closeGlobalSpacing();
      // The database refuses the spaced outcome itself, with the SQLSTATE
      // and the server diagnostic under test.
      await db.execute(
        sql.raw(
          `CREATE FUNCTION test_refuse_spaced_outcome() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN IF NEW.stored_total_last_outcome = 'spaced' THEN RAISE EXCEPTION USING ERRCODE = TG_ARGV[0], MESSAGE = TG_ARGV[1]; END IF; RETURN NEW; END $fn$`,
        ),
      );
      await db.execute(
        sql.raw(
          `CREATE TRIGGER test_refuse_spaced_outcome BEFORE UPDATE ON case_law_sources FOR EACH ROW EXECUTE FUNCTION test_refuse_spaced_outcome('${refusal.sqlState}', '${refusal.diagnostic}')`,
        ),
      );
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      const error = spyOn(logger, "error").mockImplementation(() => {});
      const unrecorded = (spy: typeof warn) =>
        spy.mock.calls.filter(
          ([event]) =>
            event === "case_law.source_stored_total.outcome_unrecorded",
        );
      try {
        expect(await spacedRefreshPass(scopedDb, NOW)).toBe("fresh");
        const [observed, quiet] =
          refusal.severity === "error" ? [error, warn] : [warn, error];
        expect(unrecorded(observed)).toHaveLength(1);
        expect(unrecorded(observed)[0]?.[1]).toMatchObject({
          "failure.grade": refusal.grade,
          "failure.reason": refusal.reason,
        });
        expect(unrecorded(quiet)).toHaveLength(0);
      } finally {
        warn.mockRestore();
        error.mockRestore();
        await db.execute(
          sql`DROP TRIGGER test_refuse_spaced_outcome ON case_law_sources`,
        );
        await db.execute(sql`DROP FUNCTION test_refuse_spaced_outcome()`);
      }
      expect(await readOutcome(overdue)).toEqual({
        outcome: null,
        since: null,
      });
      // The first slot set in the same transaction stays.
      expect((await readScheduledDue(unscheduled)).getTime()).toBeGreaterThan(
        0,
      );
    },
  );

  test("the selection records spaced for the most overdue source while the spacing is closed", async () => {
    const overdue = await seedCountedSource(1, new Date(NOW.getTime() - 2000));
    const alsoDue = await seedCountedSource(1, new Date(NOW.getTime() - 1000));
    await closeGlobalSpacing();
    let transactions = 0;
    const counted: ScopedDb = async (callback) => {
      transactions += 1;
      return await scopedDb(callback);
    };
    const spacedPass = async (now: Date) =>
      await spacedRefreshPass(counted, now);
    const rowVersion = async () =>
      (
        await db.execute(
          sql`SELECT xmin::text AS version FROM case_law_sources WHERE id = ${overdue}`,
          "objects",
        )
      ).at(0)?.["version"];
    expect(await spacedPass(NOW)).toBe("fresh");
    // The selection's own transaction, and no other.
    expect(transactions).toBe(1);
    expect(await readOutcome(overdue)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.SPACED,
      since: NOW,
    });
    expect(await readOutcome(alsoDue)).toEqual({ outcome: null, since: null });
    // Still spaced on the next pass: the row already says so and is not written.
    const version = await rowVersion();
    expect(await spacedPass(new Date(NOW.getTime() + 1))).toBe("fresh");
    expect(transactions).toBe(2);
    expect(await rowVersion()).toBe(version);
    expect(await readOutcome(overdue)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.SPACED,
      since: NOW,
    });
  });

  test("a run without a cycle budget holds its own due source once, never a more overdue one", async () => {
    const overdue = await seedCountedSource(1, new Date(NOW.getTime() - 2000));
    const alsoDue = await seedCountedSource(1, new Date(NOW.getTime() - 1000));
    const notDue = await seedCountedSource(1, new Date(NOW.getTime() + 60_000));
    let transactions = 0;
    const counted: ScopedDb = async (callback) => {
      transactions += 1;
      return await scopedDb(callback);
    };
    const rowVersion = async () =>
      (
        await db.execute(
          sql`SELECT xmin::text AS version FROM case_law_sources WHERE id = ${alsoDue}`,
          "objects",
        )
      ).at(0)?.["version"];
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await recordSourceStoredTotalWithoutBudget({
        scopedDb: counted,
        sourceId: alsoDue,
        readDatabaseNow: async () => NOW,
      });
      // One short transaction for a first slot, one for the hold.
      expect(transactions).toBe(2);
      expect(await readOutcome(alsoDue)).toEqual({
        outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_NO_BUDGET,
        since: NOW,
      });
      expect(await readOutcome(overdue)).toEqual({
        outcome: null,
        since: null,
      });
      // Already held for want of a budget: the row is not written again.
      const version = await rowVersion();
      await recordSourceStoredTotalWithoutBudget({
        scopedDb: counted,
        sourceId: alsoDue,
        readDatabaseNow: async () => new Date(NOW.getTime() + 1),
      });
      expect(transactions).toBe(4);
      expect(await rowVersion()).toBe(version);
      expect(await readOutcome(alsoDue)).toEqual({
        outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_NO_BUDGET,
        since: NOW,
      });
      // A run whose own source is not due holds nothing.
      await recordSourceStoredTotalWithoutBudget({
        scopedDb: counted,
        sourceId: notDue,
        readDatabaseNow: async () => NOW,
      });
      expect(await readOutcome(notDue)).toEqual({
        outcome: null,
        since: null,
      });
      expect(await readOutcome(overdue)).toEqual({
        outcome: null,
        since: null,
      });
      expect(
        warn.mock.calls.filter(
          ([event]) => event === "case_law.source_stored_total.no_cycle_budget",
        ),
      ).toHaveLength(3);
    } finally {
      warn.mockRestore();
    }
  });

  test("a run without a cycle budget schedules a source with no slot and holds it when due", async () => {
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `stored-total-${sourceId}`,
      name: "unscheduled stored total fixture",
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await recordSourceStoredTotalWithoutBudget({
        scopedDb,
        sourceId,
        readDatabaseNow: async () => NOW,
      });
    } finally {
      warn.mockRestore();
    }
    const slot = (
      await db
        .select({ next: caseLawSources.storedTotalNextRefreshAt })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0)?.next;
    // A first slot falls within one interval up to now, so it is due.
    expect(slot).toBeInstanceOf(Date);
    expect(slot?.getTime()).toBeLessThanOrEqual(NOW.getTime());
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_NO_BUDGET,
      since: NOW,
    });
  });

  test("a run without a cycle budget dates its hold after a claim under way, and holds no claimed source", async () => {
    const sourceId = await seedCountedSource(1, new Date(NOW.getTime() - 1000));
    const claimedAt = new Date(NOW.getTime() - 500);
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await withGatedTestClients(url, async ({ openClient }) => {
        const locker = await openClient().sql.reserve();
        let clockReads = 0;
        let pending: Promise<void> | undefined;
        await locker.unsafe("BEGIN");
        try {
          // A refresh claims the source under the claim lock, as the claim
          // does: dated before the hold would be, with the slot moved on.
          await locker.unsafe(
            "SELECT pg_advisory_xact_lock(hashtextextended('case-law-source-stored-total', 0))",
          );
          await locker.unsafe(
            `UPDATE ${schema}.case_law_sources SET stored_total_attempted_at = $2::timestamptz, stored_total_next_refresh_at = $3::timestamptz WHERE id = $1`,
            [
              sourceId,
              claimedAt.toISOString(),
              new Date(
                NOW.getTime() + SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
              ).toISOString(),
            ],
          );
          pending = recordSourceStoredTotalWithoutBudget({
            scopedDb,
            sourceId,
            readDatabaseNow: async () => {
              clockReads += 1;
              return NOW;
            },
          });
          await waitForExternalState({
            description: "the hold waits on the claim lock",
            timeoutMs: 3000,
            read: async () =>
              (
                await locker.unsafe<{ waiting: boolean }[]>(
                  "SELECT count(*) > 0 AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
                )
              ).at(0)?.waiting === true,
          });
          // Only the first-slot transaction has read the clock.
          expect(clockReads).toBe(1);
        } finally {
          await locker.unsafe("COMMIT");
          await locker.release();
        }
        await pending;
        expect(clockReads).toBe(2);
      });
      // The claimed source is no longer due, so its claim's own outcome
      // is not fenced out by a later hold.
      expect(await readOutcome(sourceId)).toEqual({
        outcome: null,
        since: null,
      });
    } finally {
      warn.mockRestore();
    }
  });

  test("a run without a cycle budget stops waiting on a stalled claim and holds nothing", async () => {
    const sourceId = await seedCountedSource(1, new Date(NOW.getTime() - 1000));
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await withGatedTestClients(url, async ({ openClient }) => {
        const locker = await openClient().sql.reserve();
        let clockReads = 0;
        await locker.unsafe("BEGIN");
        try {
          await locker.unsafe(
            "SELECT pg_advisory_xact_lock(hashtextextended('case-law-source-stored-total', 0))",
          );
          // Settles while the claim still holds its lock.
          await recordSourceStoredTotalWithoutBudget({
            scopedDb,
            sourceId,
            readDatabaseNow: async () => {
              clockReads += 1;
              return NOW;
            },
          });
          // The hold never read the clock: only the first-slot transaction did.
          expect(clockReads).toBe(1);
        } finally {
          await locker.unsafe("ROLLBACK");
          await locker.release();
        }
      });
      expect(await readOutcome(sourceId)).toEqual({
        outcome: null,
        since: null,
      });
    } finally {
      warn.mockRestore();
    }
  });

  test("a run without a cycle budget never holds the claim lock while it waits on a row", async () => {
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `stored-total-${sourceId}`,
      name: "row-locked unscheduled stored total fixture",
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await withGatedTestClients(url, async ({ openClient }) => {
        const rowHolder = await openClient().sql.reserve();
        const prober = await openClient().sql.reserve();
        let pending: Promise<void> | undefined;
        await rowHolder.unsafe("BEGIN");
        try {
          await rowHolder.unsafe(
            `SELECT id FROM ${schema}.case_law_sources WHERE id = $1 FOR UPDATE`,
            [sourceId],
          );
          pending = recordSourceStoredTotalWithoutBudget({
            scopedDb,
            sourceId,
            readDatabaseNow: async () => NOW,
          });
          await waitForExternalState({
            description: "the first slot waits on the held row",
            timeoutMs: 3000,
            read: async () =>
              (
                await rowHolder.unsafe<{ waiting: boolean }[]>(
                  "SELECT count(*) > 0 AS waiting FROM pg_locks WHERE locktype IN ('transactionid', 'tuple') AND NOT granted",
                )
              ).at(0)?.waiting === true,
          });
          // A real claim takes its lock at once meanwhile.
          await prober.unsafe("BEGIN");
          const claimable = await prober.unsafe<{ locked: boolean }[]>(
            "SELECT pg_try_advisory_xact_lock(hashtextextended('case-law-source-stored-total', 0)) AS locked",
          );
          await prober.unsafe("ROLLBACK");
          expect(claimable.at(0)?.locked).toBe(true);
        } finally {
          await rowHolder.unsafe("ROLLBACK");
          await rowHolder.release();
          await prober.release();
        }
        await pending;
      });
    } finally {
      warn.mockRestore();
    }
  });

  test("a source removed during its count keeps no outcome, and its next refresh records its own", async () => {
    const sourceId = await seedCountedSource(2);
    expect(await refreshForTest({ scopedDb, sourceId, now: NOW })).toBe(
      "refreshed",
    );
    const rowVersion = async () =>
      (
        await db.execute(
          sql`SELECT xmin::text AS version FROM case_law_sources WHERE id = ${sourceId}`,
          "objects",
        )
      ).at(0)?.["version"];
    const removed: { version?: unknown } = {};
    const due = await readEligibleDue(sourceId);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: due,
        countSource: async (id) => {
          // The removal commits in its own transaction while the count runs.
          await db.transaction(async (tx) => {
            await invalidateSourceStoredTotalTx(asTestRaw<Transaction>(tx), id);
          });
          expect(await readOutcome(id)).toEqual({ outcome: null, since: null });
          removed.version = await rowVersion();
          return 5;
        },
      }),
    ).toBe("superseded");
    // No write of the set-aside attempt passed its fence.
    expect(await rowVersion()).toBe(removed.version);
    expect(await readOutcome(sourceId)).toEqual({ outcome: null, since: null });
    expect((await readStoredPair(sourceId))?.storedTotal).toBeNull();
    // The removal schedules the source at its own clock, in microseconds.
    const next = new Date((await readEligibleDue(sourceId)).getTime() + 1);
    // A refresh held at that slot still records its outcome.
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: next,
        deadline: roomyDeadline(),
        acquireAdmission: async () => "held",
      }),
    ).toBe("held");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_GATE,
      since: next,
    });
    expect(await refreshForTest({ scopedDb, sourceId, now: next })).toBe(
      "refreshed",
    );
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.REFRESHED,
      since: next,
    });
  });

  test("an admission lost when the claim is taken records held at the claim", async () => {
    const sourceId = await seedCountedSource(1);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        acquireAdmission: async (phase) =>
          phase === "start" ? "held" : "granted",
      }),
    ).toBe("held");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_CLAIM,
      since: NOW,
    });
  });

  test("a claimed count that fails records count failed", async () => {
    const sourceId = await seedCountedSource(1);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        countSource: async () => {
          throw Object.assign(
            new Error("canceling statement due to statement timeout"),
            { code: "57014" },
          );
        },
      }),
    ).toBe("unavailable");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.COUNT_FAILED,
      since: NOW,
    });
    expect((await readStoredPair(sourceId))?.storedTotal).toBeNull();
  });

  test("a claimed count's failure is recorded after an outcome since its due read", async () => {
    const sourceId = await seedCountedSource(1);
    const tailAt = new Date(NOW.getTime() + 1000);
    const claimAt = new Date(NOW.getTime() + 2000);
    let reads = 0;
    expect(
      await refreshSourceStoredTotal({
        scopedDb,
        sourceId,
        deadline: roomyDeadline(),
        // The due read at NOW, then the claim's read.
        readDatabaseNow: async () => {
          reads += 1;
          return reads === 1 ? NOW : claimAt;
        },
        acquireAdmission: async (phase) => {
          if (phase === undefined) {
            // While this refresh waits on its admission, a cycle's tail reads
            // the source as due and runs out of time.
            expect(
              await refreshForTest({
                scopedDb,
                sourceId,
                now: tailAt,
                acquireAdmission: async () => "out_of_time",
              }),
            ).toBe("held");
            expect(await readOutcome(sourceId)).toEqual({
              outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_DEADLINE,
              since: tailAt,
            });
          }
          return "granted";
        },
        countSource: async () => {
          throw Object.assign(
            new Error("canceling statement due to statement timeout"),
            { code: "57014" },
          );
        },
      }),
    ).toBe("unavailable");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.COUNT_FAILED,
      since: claimAt,
    });
  });

  test("a failure before the claim records unavailable", async () => {
    const sourceId = await seedCountedSource(1);
    expect(
      await refreshForTest({
        scopedDb,
        sourceId,
        now: NOW,
        acquireAdmission: async () => {
          throw Object.assign(new Error("budget admission failed"), {
            code: "57014",
          });
        },
      }),
    ).toBe("unavailable");
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.UNAVAILABLE,
      since: NOW,
    });
  });

  test("a repeated outcome keeps the time it began, and a new one restarts it", async () => {
    const sourceId = await seedCountedSource(1);
    const held = {
      scopedDb,
      sourceId,
      deadline: roomyDeadline(),
      acquireAdmission: async () => "held" as const,
    };
    await refreshForTest({ ...held, now: NOW });
    const rowVersion = async () =>
      (
        await db.execute(
          sql`SELECT xmin::text AS version FROM case_law_sources WHERE id = ${sourceId}`,
          "objects",
        )
      ).at(0)?.["version"];
    const firstVersion = await rowVersion();
    const later = new Date(NOW.getTime() + 60_000);
    await refreshForTest({ ...held, now: later });
    // The same outcome again costs no row write.
    expect(await rowVersion()).toBe(firstVersion);
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.HELD_GATE,
      since: NOW,
    });
    const latest = new Date(NOW.getTime() + 120_000);
    expect(await refreshForTest({ scopedDb, sourceId, now: latest })).toBe(
      "refreshed",
    );
    expect(await readOutcome(sourceId)).toEqual({
      outcome: STORED_TOTAL_REFRESH_OUTCOME.REFRESHED,
      since: latest,
    });
  });

  test("the ingestion role records an outcome", async () => {
    const sourceId = await seedCountedSource(1);
    expect(
      await refreshForTest({
        scopedDb: ingestionScopedDb,
        sourceId,
        now: NOW,
        deadline: roomyDeadline(),
        acquireAdmission: async () => "held",
      }),
    ).toBe("held");
    expect((await readOutcome(sourceId))?.outcome).toBe(
      STORED_TOTAL_REFRESH_OUTCOME.HELD_GATE,
    );
  });

  test("the production dedicated count executes under its 120-second statement budget and stores exact zero", async () => {
    const populated = await seedCountedSource(3);
    const empty = await seedCountedSource(0);
    const budgets: number[] = [];
    const pids: number[] = [];
    const prepareConnection = async (connection: ReservedSQL) => {
      await connection.unsafe(`SET search_path TO ${schema}, public`);
      const settings = (
        await connection.unsafe<{ budget: number; pid: number }[]>(
          "SELECT (extract(epoch FROM current_setting('statement_timeout')::interval) * 1000)::int AS budget, pg_backend_pid() AS pid",
        )
      ).at(0);
      if (settings === undefined) {
        panic("Missing dedicated count settings");
      }
      budgets.push(settings.budget);
      pids.push(settings.pid);
    };
    expect(
      await countSourceOnDedicatedConnection(populated, {
        prepareConnection,
      }),
    ).toEqual(Result.ok(3));
    expect(
      await refreshForTest({
        scopedDb,
        sourceId: empty,
        now: NOW,
        countSource: async (sourceId) =>
          await countSourceOnDedicatedConnection(sourceId, {
            prepareConnection,
          }),
      }),
    ).toBe("refreshed");
    expect(await readStoredPair(empty)).toEqual({
      storedTotal: 0,
      storedTotalAsOf: NOW,
    });
    expect(budgets).toEqual([120_000, 120_000]);
    const fixturePid = (
      await db.execute(sql`SELECT pg_backend_pid() AS pid`, "objects")
    ).at(0)?.["pid"];
    for (const pid of pids) {
      expect(pid).not.toBe(fixturePid);
    }
  });

  test("the production database clock ignores a worker wall clock that is a month ahead", async () => {
    const sourceId = await seedCountedSource(0);
    const before = (
      await db.execute(sql`SELECT clock_timestamp() AS now`, "objects")
    ).at(0)?.["now"];
    if (!(before instanceof Date)) {
      panic("Expected PostgreSQL database clock Date");
    }
    await setDue(sourceId, new Date(before.getTime() - 1));
    setSystemTime(new Date(before.getTime() + 30 * 24 * 60 * 60_000));
    try {
      expect(
        await refreshSourceStoredTotal({
          scopedDb,
          deadline: startCycleDeadline({ budgetMs: 10 * 60_000 }),
          sourceId,
          acquireAdmission: async () => "granted",
          countSource: async () => 0,
        }),
      ).toBe("refreshed");
    } finally {
      setSystemTime();
    }
    const after = (
      await db.execute(sql`SELECT clock_timestamp() AS now`, "objects")
    ).at(0)?.["now"];
    if (!(after instanceof Date)) {
      panic("Expected PostgreSQL database clock Date");
    }
    const row = await readStoredPair(sourceId);
    expect(row?.storedTotalAsOf?.getTime()).toBeGreaterThanOrEqual(
      before.getTime(),
    );
    expect(row?.storedTotalAsOf?.getTime()).toBeLessThanOrEqual(
      after.getTime(),
    );
    expect(row?.storedTotal).toBe(0);
  });
});
