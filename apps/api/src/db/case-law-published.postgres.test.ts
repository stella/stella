import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql, TransactionRollbackError } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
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

const insertSource = async (tx: Transaction) => {
  const sourceId = createSafeId<"caseLawSource">();
  await tx.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name)
    VALUES (${sourceId}, ${`published-${sourceId}`}, 'published fixture')`);
  return sourceId;
};

const insertDecision = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  claimed: boolean | null,
) => {
  const id = createSafeId<"caseLawDecision">();
  await tx.execute(sql`INSERT INTO case_law_decisions
    (id, source_id, case_number, court, country, language, metadata, published)
    VALUES (${id}, ${sourceId}, ${`published-${id}`}, 'fixture court',
      'POL', 'pl', '{}'::jsonb, ${claimed})`);
  return id;
};

type Write = { kind: "row"; set: SQL } | { kind: "retire" | "restore" };

// Every way a write reaches an input: the listing-only marker through the
// ingestion writers' expression or a plain metadata write, the redaction,
// the retirement through an alias, a writer claiming the column outright,
// and a write that names no input.
const writeArbitrary: fc.Arbitrary<Write> = fc.oneof(
  fc.constant<Write>({
    kind: "row",
    set: sql`metadata = ${metadataMarkedListingOnly(sql`metadata`)}`,
  }),
  fc.constant<Write>({ kind: "row", set: sql`metadata = '{}'::jsonb` }),
  fc.constant<Write>({
    kind: "row",
    set: sql`redacted_at = statement_timestamp()`,
  }),
  fc.constant<Write>({ kind: "row", set: sql`redacted_at = NULL` }),
  fc.constantFrom<Write>({ kind: "retire" }, { kind: "restore" }),
  fc.constantFrom<Write>(
    { kind: "row", set: sql`published = true` },
    { kind: "row", set: sql`published = false` },
    { kind: "row", set: sql`published = NULL` },
  ),
  fc.constant<Write>({ kind: "row", set: sql`court = court || '.'` }),
);

const apply = async (
  tx: Transaction,
  { id, canonical }: { id: string; canonical: string },
  write: Write,
) => {
  switch (write.kind) {
    case "row":
      await tx.execute(
        sql`UPDATE case_law_decisions SET ${write.set} WHERE id = ${id}`,
      );
      return;
    case "retire":
      await tx.execute(sql`INSERT INTO case_law_decision_aliases
          (retired_decision_id, canonical_decision_id)
        VALUES (${id}, ${canonical}) ON CONFLICT DO NOTHING`);
      return;
    case "restore":
      await tx.execute(
        sql`DELETE FROM case_law_decision_aliases WHERE retired_decision_id = ${id}`,
      );
      return;
  }
};

/** The stored column beside the rule, written out here independently. */
const publishedOf = async (tx: Transaction, id: string) =>
  (
    await tx.execute<{
      stored: boolean | null;
      derived: boolean | null;
      expected: boolean | null;
    }>(sql`
      SELECT published AS stored,
        case_law_published(redacted_at, listing_only, retired_at) AS derived,
        CASE WHEN listing_only IS NULL THEN NULL
          ELSE redacted_at IS NULL AND listing_only = false AND retired_at IS NULL
        END AS expected
      FROM case_law_decisions WHERE id = ${id}`)
  ).at(0);

// Independent sessions and installed migration triggers need the
// Postgres-gated runner's fully migrated database.
if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law published column (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("case-law published column (postgres)", () => {
    test("the stored column equals the rule after any sequence of writes", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await assertProperty(
          "the stored column equals the rule after any sequence of writes",
          fc.asyncProperty(
            fc.constantFrom(true, false, null),
            fc.array(writeArbitrary, { minLength: 1, maxLength: 8 }),
            async (claimed, writes) => {
              await rolledBack(db, async (tx) => {
                const sourceId = await insertSource(tx);
                const canonical = await insertDecision(tx, sourceId, null);
                const id = await insertDecision(tx, sourceId, claimed);
                const inserted = await publishedOf(tx, id);
                expect(inserted?.stored).toBe(true);
                for (const write of writes) {
                  // db-await-in-loop: each write is the step whose result the property checks.
                  await apply(tx, { id, canonical }, write);
                  const state = await publishedOf(tx, id);
                  expect(state?.stored).not.toBeNull();
                  expect(state?.stored).toBe(state?.derived);
                  expect(state?.stored).toBe(state?.expected);
                }
              });
            },
          ),
          { numRuns: 40 },
        );
      });
    });

    // A row written before either column holds NULL in both until the
    // listing-only backfill names `listing_only`; that one write derives both.
    test("a row the backfill has not reached stays unknown until it is", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await rolledBack(db, async (tx) => {
          const id = await insertDecision(tx, await insertSource(tx), null);
          await tx.execute(sql`SET LOCAL session_replication_role = replica`);
          await tx.execute(sql`UPDATE case_law_decisions
            SET listing_only = NULL, published = NULL WHERE id = ${id}`);
          await tx.execute(sql`SET LOCAL session_replication_role = origin`);

          await tx.execute(sql`UPDATE case_law_decisions
            SET redacted_at = NULL WHERE id = ${id}`);
          expect(await publishedOf(tx, id)).toEqual({
            stored: null,
            derived: null,
            expected: null,
          });

          await tx.execute(sql`UPDATE case_law_decisions
            SET listing_only = case_law_listing_only(metadata) WHERE id = ${id}`);
          expect(await publishedOf(tx, id)).toEqual({
            stored: true,
            derived: true,
            expected: true,
          });
        });
      });
    });
  });
}
