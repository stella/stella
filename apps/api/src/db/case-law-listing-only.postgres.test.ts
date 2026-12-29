import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql, TransactionRollbackError } from "drizzle-orm";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  metadataMarkedListingOnly,
  PARTIAL_OBSERVATION_FIELD,
  PARTIAL_OBSERVATION_KEY,
  storedObservationHasDetailSqlFor,
} from "@/api/lib/legal-search/partial-observation-sql";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type Transaction = Parameters<Parameters<GatedTestDb["transaction"]>[0]>[0];

/** Runs `work` and rolls it back, so no fixture outlives its test. */
const rolledBack = async (
  db: GatedTestDb,
  work: (tx: Transaction) => Promise<void>,
): Promise<void> => {
  const outcome = await Result.tryPromise({
    try: async () =>
      await db.transaction(async (tx) => {
        await work(tx);
        tx.rollback();
      }),
    catch: (error) => error,
  });
  expect(
    outcome.isErr() && outcome.error instanceof TransactionRollbackError,
  ).toBe(true);
};

const marker = (value: unknown) =>
  JSON.stringify({
    [PARTIAL_OBSERVATION_KEY]: {
      [PARTIAL_OBSERVATION_FIELD.IS_LISTING_ONLY]: value,
    },
  });

// Every stored shape the marker takes, including the malformed ones the
// publication predicate already has to read.
const METADATA = [
  null,
  "{}",
  marker(true),
  marker(false),
  marker("true"),
  marker(null),
  JSON.stringify({ [PARTIAL_OBSERVATION_KEY]: "listing" }),
  JSON.stringify({ [PARTIAL_OBSERVATION_KEY]: [true] }),
  JSON.stringify({ other: { isListingOnly: true } }),
] as const;

const metadataValue = (index: number) => {
  const value = METADATA[index];
  return value === null || value === undefined
    ? sql`NULL::jsonb`
    : sql`${value}::text::jsonb`;
};

// A write of one kind: metadata set to a stored shape, the marker set the way
// the ingestion writers set it, a writer claiming the column outright, or a
// write that names neither.
const writeArbitrary = fc.oneof(
  fc
    .integer({ min: 0, max: METADATA.length - 1 })
    .map((index) => sql`metadata = ${metadataValue(index)}`),
  fc.constant(sql`metadata = ${metadataMarkedListingOnly(sql`metadata`)}`),
  fc.constantFrom(
    sql`listing_only = true`,
    sql`listing_only = false`,
    sql`listing_only = NULL`,
  ),
  fc.constant(sql`court = court || '.'`),
);

const insertSource = async (tx: Transaction) => {
  const sourceId = createSafeId<"caseLawSource">();
  await tx.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name)
    VALUES (${sourceId}, ${`listing-only-${sourceId}`}, 'listing-only fixture')`);
  return sourceId;
};

const insertDecision = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  metadataIndex: number,
  claimed: boolean | null,
) => {
  const id = createSafeId<"caseLawDecision">();
  await tx.execute(sql`INSERT INTO case_law_decisions
    (id, source_id, case_number, court, country, language, metadata, listing_only)
    VALUES (${id}, ${sourceId}, ${`listing-only-${id}`}, 'fixture court',
      'POL', 'pl', ${metadataValue(metadataIndex)}, ${claimed})`);
  return id;
};

/**
 * The stored column beside the derivation and beside the publication
 * predicate's marker test, which it must negate exactly.
 */
const listingOnlyOf = async (tx: Transaction, id: string) =>
  (
    await tx.execute<{
      stored: boolean | null;
      derived: boolean;
      hasDetail: boolean;
    }>(sql`
      SELECT listing_only AS stored,
        case_law_listing_only(metadata) AS derived,
        ${sql.raw(storedObservationHasDetailSqlFor("metadata"))} AS "hasDetail"
      FROM case_law_decisions WHERE id = ${id}`)
  ).at(0);

// Independent sessions and installed migration triggers need the
// Postgres-gated runner's fully migrated database.
if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law listing-only column (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("case-law listing-only column (postgres)", () => {
    // The trigger reads the metadata the write and the earlier triggers
    // leave; that is only the final metadata while no trigger rewrites it.
    test("no trigger function on decisions assigns metadata", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const rows = await db.execute<{ name: string; source: string }>(sql`
          SELECT t.tgname AS name, p.prosrc AS source
          FROM pg_trigger t
          JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE t.tgrelid = 'public.case_law_decisions'::regclass
            AND NOT t.tgisinternal`);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.map(({ name }) => name)).toContain(
          "case_law_decisions_zz_listing_only",
        );
        const assigning = rows
          .filter(({ source }) =>
            /\bNEW\s*\.\s*"?metadata"?\s*:?=/iu.test(source),
          )
          .map(({ name }) => name);
        expect(assigning).toEqual([]);
      });
    });

    test("the stored column equals the derivation after any sequence of writes", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await assertProperty(
          "the stored column equals the derivation after any sequence of writes",
          fc.asyncProperty(
            fc.integer({ min: 0, max: METADATA.length - 1 }),
            fc.constantFrom(true, false, null),
            fc.array(writeArbitrary, { minLength: 1, maxLength: 8 }),
            async (initial, claimed, writes) => {
              await rolledBack(db, async (tx) => {
                const id = await insertDecision(
                  tx,
                  await insertSource(tx),
                  initial,
                  claimed,
                );
                const inserted = await listingOnlyOf(tx, id);
                expect(inserted?.stored).toBe(inserted?.derived);
                expect(inserted?.stored).toBe(!inserted?.hasDetail);
                for (const write of writes) {
                  // db-await-in-loop: each write is the step whose result the property checks.
                  await tx.execute(
                    sql`UPDATE case_law_decisions SET ${write} WHERE id = ${id}`,
                  );
                  const state = await listingOnlyOf(tx, id);
                  expect(state?.stored).toBe(state?.derived);
                  expect(state?.stored).toBe(!state?.hasDetail);
                }
              });
            },
          ),
          { numRuns: 40 },
        );
      });
    });

    test("marking a row listing-only through the writers' expression sets the column", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await rolledBack(db, async (tx) => {
          const id = await insertDecision(tx, await insertSource(tx), 1, null);
          expect((await listingOnlyOf(tx, id))?.stored).toBe(false);
          await tx.execute(sql`UPDATE case_law_decisions
            SET metadata = ${metadataMarkedListingOnly(sql`metadata`)}
            WHERE id = ${id}`);
          expect(await listingOnlyOf(tx, id)).toEqual({
            stored: true,
            derived: true,
            hasDetail: false,
          });
        });
      });
    });
  });
}
