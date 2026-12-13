import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { COVERAGE_COUNT_FRESH_WITHIN_MS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import {
  caseLawCoverageSummaries,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { readCaseLawCoverageHandler } from "@/api/handlers/case-law/decisions/coverage";
import { coverageSnapshotSchema } from "@/api/handlers/case-law/public-response-schemas";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { unmeasuredSourceCensus } from "@/api/lib/case-law/completeness-census";
import { publisherCensusOf } from "@/api/lib/case-law/completeness-census-contract";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import {
  CASE_LAW_COVERAGE_FIXTURE,
  CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
} from "@/api/tests/helpers/case-law-coverage-fixture";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const GENERATED_AT = new Date(CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.generatedAt);
const afterSeconds = (seconds: number) =>
  new Date(GENERATED_AT.getTime() + seconds * 1000);
// The fixture's response is served one minute after the answer was computed.
const SERVED_AT = afterSeconds(60);
const WITHHELD_DESCRIPTOR = {
  license: "restricted",
  attribution: null,
  allowsRedistribution: false,
  allowsDerivedAi: false,
} as const;

const createReaderDb = async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  const readDb = asTestRaw<CaseLawPublicReadDb>(
    async (read: Parameters<CaseLawPublicReadDb>[0]) =>
      await withPublicLawReaderRole(
        db,
        async (tx) => await read(asTestRaw<CaseLawPublicReadTransaction>(tx)),
      ),
  );
  return { client, db, readDb };
};

// timeout: embedded PostgreSQL builds the complete migration schema for this test.
test("coverage reads only the stored answer as the corpus grows, including on a cold request", async () => {
  const client = await createTestPglite();
  const statements: string[] = [];
  let measuring = false;
  const db = drizzle({
    client,
    logger: {
      logQuery: (query) => {
        if (measuring) {
          statements.push(query);
        }
      },
    },
  });
  const readDb = asTestRaw<CaseLawPublicReadDb>(
    async (read: Parameters<CaseLawPublicReadDb>[0]) =>
      await withPublicLawReaderRole(db, async (tx) => {
        measuring = true;
        try {
          return await read(asTestRaw<CaseLawPublicReadTransaction>(tx));
        } finally {
          measuring = false;
        }
      }),
  );
  const sourceId = createSafeId<"caseLawSource">();
  try {
    await db.insert(caseLawSources).values(caseLawSourceRow({ id: sourceId }));
    statements.length = 0;
    expect(await readCaseLawCoverageHandler(readDb, SERVED_AT)).toEqual({
      message: "Coverage is unavailable",
    });
    expect(statements).toHaveLength(1);
    await db.insert(caseLawCoverageSummaries).values({
      key: "current",
      sourcePolicy: "[]",
      answer: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      generatedAt: GENERATED_AT,
    });
    const measure = async (additional: number) => {
      await db.insert(caseLawDecisions).values(
        Array.from({ length: additional }, (_, index) => ({
          sourceId,
          caseNumber: `Coverage fixture ${additional}-${index}`,
          country: "CZE",
          language: "cs",
          court: "Nejvyšší soud",
          fulltext: "Published decision text",
        })),
      );
      statements.length = 0;
      const answer = await readCaseLawCoverageHandler(readDb, SERVED_AT);
      expect(answer).toEqual(CASE_LAW_COVERAGE_FIXTURE);
      // The allowed relation is the budget: any corpus read fails even if
      // it uses a fixed statement count or a warm process-local cache.
      expect(statements).toHaveLength(1);
      expect(statements.at(0)).toContain(
        "stella_case_law_coverage_summary_v2()",
      );
      expect(statements.at(0)).not.toMatch(
        /case_law_(?:decisions|sources|search_documents)/u,
      );
      return statements.length;
    };
    const at10 = await measure(10);
    const at100 = await measure(90);
    expect([at10, at100]).toEqual([1, 1]);

    await db
      .update(caseLawSources)
      .set({ descriptor: WITHHELD_DESCRIPTOR })
      .where(eq(caseLawSources.id, sourceId));
    statements.length = 0;
    const revoked = await readCaseLawCoverageHandler(readDb, SERVED_AT);
    expect(revoked).toEqual({ message: "Coverage is unavailable" });
    expect(statements).toHaveLength(1);
  } finally {
    await client.close();
  }
}, 120_000);

// timeout: embedded PostgreSQL builds the complete migration schema for this test.
test("coverage returns unavailable when a stored answer does not match the current schema", async () => {
  const { client, db, readDb } = await createReaderDb();
  try {
    await db.insert(caseLawCoverageSummaries).values({
      key: "current",
      sourcePolicy: "[]",
      answer: sql`'{"countries": []}'::jsonb`,
      generatedAt: GENERATED_AT,
    });
    expect(await readCaseLawCoverageHandler(readDb, SERVED_AT)).toEqual({
      message: "Coverage is unavailable",
    });
    await db
      .update(caseLawCoverageSummaries)
      .set({ answer: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE })
      .where(eq(caseLawCoverageSummaries.key, "current"));
    expect(await readCaseLawCoverageHandler(readDb, SERVED_AT)).toEqual(
      CASE_LAW_COVERAGE_FIXTURE,
    );
  } finally {
    await client.close();
  }
}, 120_000);

// timeout: embedded PostgreSQL builds the complete migration schema for this test.
test("a stored answer from before the publisher census reads as not measured yet", async () => {
  const { client, db, readDb } = await createReaderDb();
  const preCensus = {
    ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
    countries: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries.map(
      ({ censusVerdict: _verdict, ...country }) => ({
        ...country,
        sources: country.sources.map(
          ({ publisherCensus: _census, ...source }) => ({
            ...source,
            adapterKey: ADAPTER_KEYS.CZ_NS,
          }),
        ),
      }),
    ),
  };
  try {
    await db.insert(caseLawCoverageSummaries).values({
      key: "current",
      sourcePolicy: "[]",
      answer: preCensus,
      generatedAt: GENERATED_AT,
    });
    const answer = await readCaseLawCoverageHandler(readDb, SERVED_AT);
    if ("message" in answer) {
      throw new Error("A pre-census summary must stay readable");
    }
    for (const country of answer.countries) {
      expect(country.censusVerdict).toBe("unmeasured");
      for (const source of country.sources) {
        expect(source.publisherCensus).toEqual(
          publisherCensusOf(unmeasuredSourceCensus(ADAPTER_KEYS.CZ_NS)),
        );
      }
    }
  } finally {
    await client.close();
  }
}, 120_000);

// timeout: embedded PostgreSQL builds the complete migration schema for this test.
test("coverage serves the last permitted answer as refresh pending until a refresh lands", async () => {
  const { client, db, readDb } = await createReaderDb();
  const countedSourceId = createSafeId<"caseLawSource">();
  try {
    // Counted by the snapshot: it existed when the answer was computed.
    await db
      .insert(caseLawSources)
      .values(caseLawSourceRow({ id: countedSourceId }));
    await db.insert(caseLawCoverageSummaries).values({
      key: "current",
      sourcePolicy: "[]",
      answer: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      generatedAt: GENERATED_AT,
    });

    // Up to three refresh intervals still read as current; a day does not.
    expect(await readCaseLawCoverageHandler(readDb, afterSeconds(900))).toEqual(
      {
        ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
        freshness: { status: "current", ageSeconds: 900 },
      },
    );
    expect(
      await readCaseLawCoverageHandler(readDb, afterSeconds(86_400)),
    ).toEqual({
      ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      freshness: { status: "refresh_pending", ageSeconds: 86_400 },
    });

    const expires =
      Date.parse(CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.totals.stored.asOf) +
      COVERAGE_COUNT_FRESH_WITHIN_MS;
    expect(
      await readCaseLawCoverageHandler(readDb, new Date(expires)),
    ).toMatchObject({
      totals: { stored: { decisions: 300 } },
    });
    const aged = await readCaseLawCoverageHandler(
      readDb,
      new Date(expires + 1),
    );
    expect(aged).toMatchObject({ totals: { stored: { decisions: 300 } } });
    if (!("message" in aged)) {
      for (const country of aged.countries) {
        if (country.stored.asOf === null) {
          expect(country.stored.decisions).toBe(0);
          expect(country.sources.at(0)?.storedDecisions).toBeNull();
          continue;
        }
        expect(country.stored.decisions).toBe(150);
        expect(country.sources.at(0)?.health).toMatchObject({
          storedCount: "stale",
        });
      }
    }

    const storedAsOf = new Date(
      GENERATED_AT.getTime() - COVERAGE_COUNT_FRESH_WITHIN_MS,
    ).toISOString();
    const snapshot = CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE;
    await db
      .update(caseLawCoverageSummaries)
      .set({
        answer: {
          ...snapshot,
          countsFreshness: { status: "current", fold: 2, foldedAt: null },
          countries: snapshot.countries.map((country) =>
            country.stored.asOf === null
              ? country
              : {
                  ...country,
                  sources: country.sources.map((source) => ({
                    ...source,
                    storedAsOf,
                    completeness: {
                      state: "complete",
                      stored: 150,
                      storedAsOf,
                      reported: 150,
                      reportedAsOf: snapshot.generatedAt,
                      reportedBy: "publisher",
                      publisherStatement: { type: "stated-total" },
                    },
                  })),
                },
          ),
        },
      })
      .where(eq(caseLawCoverageSummaries.key, "current"));
    const expired = await readCaseLawCoverageHandler(readDb, SERVED_AT);
    expect(expired).toMatchObject({
      countsFreshness: { status: "stale", fold: 2, foldedAt: null },
      freshness: { status: "refresh_pending" },
      totals: { stored: { decisions: 300 }, searchable: 100 },
    });
    if (!("message" in expired)) {
      expect(expired.countries.at(0)?.sources.at(0)).toMatchObject({
        storedDecisions: 150,
        storedAsOf,
        health: { storedCount: "stale" },
        completeness: {
          state: "unverified",
          reasons: [{ type: "held-count-stale", asOf: storedAsOf }],
        },
      });
    }
    await db
      .update(caseLawCoverageSummaries)
      .set({ answer: snapshot })
      .where(eq(caseLawCoverageSummaries.key, "current"));

    // Withheld from the start and added after the answer: nothing of it was
    // counted, so the answer stands, pending the refresh under the new policy.
    await db.insert(caseLawSources).values(
      caseLawSourceRow({
        adapterKey: ADAPTER_KEYS.SK_US,
        descriptor: WITHHELD_DESCRIPTOR,
        createdAt: afterSeconds(30),
      }),
    );
    expect(await readCaseLawCoverageHandler(readDb, SERVED_AT)).toEqual({
      ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      freshness: { status: "refresh_pending", ageSeconds: 60 },
    });

    // A counted source losing redistribution takes the whole answer with it:
    // its share of the index figures cannot be subtracted exactly.
    await db
      .update(caseLawSources)
      .set({ descriptor: WITHHELD_DESCRIPTOR })
      .where(eq(caseLawSources.id, countedSourceId));
    expect(await readCaseLawCoverageHandler(readDb, SERVED_AT)).toEqual({
      message: "Coverage is unavailable",
    });
  } finally {
    await client.close();
  }
}, 120_000);

/**
 * The reader of releases before the versioned function: the original function
 * parsed directly as the stored answer. It must keep answering during a
 * rolling deploy exactly as it did.
 */
const readPreviousCoverage = async (
  readDb: CaseLawPublicReadDb,
): Promise<unknown> =>
  await readDb(async (tx) => {
    const row = executedRows(
      await tx.execute(
        sql`SELECT public.stella_case_law_coverage_summary() AS answer`,
      ),
    ).at(0);
    const answer = isRecord(row) ? row["answer"] : null;
    if (answer === null) {
      return { message: "Coverage is unavailable" };
    }
    const parsed = v.safeParse(coverageSnapshotSchema, answer);
    return parsed.success
      ? parsed.output
      : { message: "Coverage is unavailable" };
  });

// timeout: embedded PostgreSQL builds the complete migration schema for this test.
test("the previous release's reader keeps its answers beside the versioned one", async () => {
  const { client, db, readDb } = await createReaderDb();
  const countedSourceId = createSafeId<"caseLawSource">();
  try {
    await db
      .insert(caseLawSources)
      .values(caseLawSourceRow({ id: countedSourceId }));
    expect(await readPreviousCoverage(readDb)).toEqual({
      message: "Coverage is unavailable",
    });
    await db.insert(caseLawCoverageSummaries).values({
      key: "current",
      sourcePolicy: "[]",
      answer: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      generatedAt: GENERATED_AT,
    });
    expect(await readPreviousCoverage(readDb)).toEqual(
      CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
    );
    expect(await readCaseLawCoverageHandler(readDb, SERVED_AT)).toEqual(
      CASE_LAW_COVERAGE_FIXTURE,
    );

    // The original refuses on any policy difference; the versioned reader
    // serves the same answer as pending a refresh.
    await db.insert(caseLawSources).values(
      caseLawSourceRow({
        adapterKey: ADAPTER_KEYS.SK_US,
        descriptor: WITHHELD_DESCRIPTOR,
        createdAt: afterSeconds(30),
      }),
    );
    expect(await readPreviousCoverage(readDb)).toEqual({
      message: "Coverage is unavailable",
    });
    expect(await readCaseLawCoverageHandler(readDb, SERVED_AT)).toEqual({
      ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      freshness: { status: "refresh_pending", ageSeconds: 60 },
    });
  } finally {
    await client.close();
  }
}, 120_000);
