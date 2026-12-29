import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql, TransactionRollbackError } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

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

type Write =
  | { kind: "row"; set: SQL }
  | { kind: "redact" | "clear-redacted" | "retire" | "restore" };

// Every way a write reaches an input: the listing-only marker through the
// ingestion writers' expression or a plain metadata write, the redaction,
// an attempted clear of redacted_at (refused once erased), the retirement
// through an alias, a writer claiming the column outright, and a write that
// names no input.
const writeArbitrary: fc.Arbitrary<Write> = fc.oneof(
  fc.constant<Write>({
    kind: "row",
    set: sql`metadata = ${metadataMarkedListingOnly(sql`metadata`)}`,
  }),
  fc.constant<Write>({ kind: "row", set: sql`metadata = '{}'::jsonb` }),
  fc.constant<Write>({ kind: "redact" }),
  fc.constant<Write>({ kind: "clear-redacted" }),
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
    case "redact":
      await tx.execute(
        sql`UPDATE case_law_decisions SET redacted_at = statement_timestamp() WHERE id = ${id}`,
      );
      return;
    case "clear-redacted":
      await tx.execute(
        sql`UPDATE case_law_decisions SET redacted_at = NULL WHERE id = ${id}`,
      );
      return;
    case "retire":
      await tx.execute(sql`INSERT INTO case_law_decision_aliases
          (retired_decision_id, canonical_decision_id, pair_kind)
        VALUES (${id}, ${canonical}, 'republished') ON CONFLICT DO NOTHING`);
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
      redacted: boolean;
    }>(sql`
      SELECT published AS stored,
        case_law_published(redacted_at, listing_only, retired_at) AS derived,
        CASE WHEN listing_only IS NULL THEN NULL
          ELSE redacted_at IS NULL AND listing_only = false AND retired_at IS NULL
        END AS expected,
        redacted_at IS NOT NULL AS redacted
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
                let redacted = false;
                for (const write of writes) {
                  if (write.kind === "clear-redacted" && redacted) {
                    const before = await publishedOf(tx, id);
                    // db-await-in-loop: each write is the step whose refusal and unchanged state the property checks.
                    const refused = await rejectionOf(
                      tx.transaction(async (savepoint) => {
                        await apply(savepoint, { id, canonical }, write);
                      }),
                    );
                    expect(Bun.inspect(refused)).toContain(
                      "Cannot clear redacted_at on an erased case-law decision",
                    );
                    const state = await publishedOf(tx, id);
                    expect(state).toEqual(before);
                    expect(state?.stored).not.toBeNull();
                    expect(state?.stored).toBe(state?.derived);
                    expect(state?.stored).toBe(state?.expected);
                    continue;
                  }
                  // db-await-in-loop: each write is the step whose result the property checks.
                  await apply(tx, { id, canonical }, write);
                  if (write.kind === "redact") {
                    redacted = true;
                  }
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

    // A row stored before `listing_only` is derived must read as unknown,
    // never as published: the rule answers NULL whatever the other inputs.
    // (The listing-only backfill test covers such a row and the write that
    // derives both columns.)
    test("the rule is unknown exactly while listing-only is", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const rows = await db.execute<{
          redacted: boolean;
          listingOnly: boolean | null;
          retired: boolean;
          published: boolean | null;
        }>(sql`
          SELECT redacted, listing_only AS "listingOnly", retired,
            case_law_published(
              CASE WHEN redacted THEN statement_timestamp() END,
              listing_only,
              CASE WHEN retired THEN statement_timestamp() END
            ) AS published
          FROM (VALUES (false), (true)) AS r(redacted),
            (VALUES (false), (true), (NULL::boolean)) AS l(listing_only),
            (VALUES (false), (true)) AS t(retired)`);
        expect(rows).toHaveLength(12);
        for (const row of rows) {
          expect(row.published).toBe(
            row.listingOnly === null
              ? null
              : !row.redacted && !row.listingOnly && !row.retired,
          );
        }
      });
    });
  });
}
