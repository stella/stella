import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, sql, TransactionRollbackError } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import type { Transaction } from "@/api/db/root";
import { corpusIndexGenerations } from "@/api/db/schema";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CORPUS_PROJECTION_INTENT_RETENTION_REST_MS,
  type CorpusProjectionIntentRetentionCursor,
  corpusProjectionIntentRetentionResting,
  formatCorpusProjectionIntentRetentionCursor,
  parseCorpusProjectionIntentRetentionCursor,
  pruneCancelledCorpusProjectionIntentsTx,
} from "@/api/lib/legal-search/corpus-index-projection-intent-retention";
import { isRecord } from "@/api/lib/type-guards";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const INDEX_ID = "case_law_v5_cs_sk";
const BUILDING = "case_law_v5";
const RETIRED = "case_law_v6";
/** A second building generation, so walks cross generations. */
const OTHER = "case_law_v7";
/** The retired generation's one applied revision, seeded before it retired. */
const RETIRED_REVISION = 90_000;
const NOW = new Date("2026-12-11T12:00:00.000Z");

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

/** Commit `seed`, run `work` in a transaction that never commits, then remove the seed. */
const withSeed = async (
  seed: (tx: Transaction) => Promise<void>,
  work: (tx: Transaction) => Promise<void>,
) => {
  await db.transaction(async (tx) => {
    await seed(testTransaction(tx));
  });
  try {
    await inRolledBack(work);
  } finally {
    // The test schema installs no history delete guard.
    await db.execute(
      sql`DELETE FROM corpus_index_projection_intents WHERE generation <> ${RETIRED}`,
    );
  }
};

/** Run `work` in a transaction that never commits, so each case starts clean. */
const inRolledBack = async (work: (tx: Transaction) => Promise<void>) => {
  const outcome = await db
    .transaction(async (tx) => {
      await work(testTransaction(tx));
      tx.rollback();
    })
    .catch((error: unknown) => error);
  if (!(outcome instanceof TransactionRollbackError)) {
    throw outcome;
  }
};

const registerGeneration = async (generation: string) => {
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await registerGeneration(BUILDING);
  await registerGeneration(OTHER);
  await registerGeneration(RETIRED);
  await db.transaction(async (tx) => {
    await insertIntent(testTransaction(tx), {
      n: RETIRED_REVISION,
      kind: "applied",
      generation: RETIRED,
    });
  });
  await db
    .update(corpusIndexGenerations)
    .set({ status: "retired" })
    .where(
      and(
        eq(corpusIndexGenerations.family, "case_law"),
        eq(corpusIndexGenerations.generation, RETIRED),
      ),
    );
});

afterAll(async () => {
  await client.close();
});

const revisionId = (n: number) =>
  `00000000-0000-4000-a000-${n.toString(16).padStart(12, "0")}`;
const entityId = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

type Kind = "cancelled_old" | "cancelled_recent" | "applied";

/** One intent of `kind` in `generation`, at database time `now()` for its ages. */
const insertIntent = async (
  tx: Transaction,
  { n, kind, generation }: { n: number; kind: Kind; generation: string },
) => {
  const id = revisionId(n);
  const entity = entityId(n);
  const fingerprint = n.toString(16).padStart(64, "0");
  if (kind === "applied") {
    await tx.execute(sql`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         applied_at, created_at, updated_at)
      VALUES (${id}::uuid, 'case_law', ${generation}, ${entity}::uuid, 1,
        ${fingerprint}, ${INDEX_ID}, 'applied', 1, now(), now(), now(), now(), now())
    `);
    return;
  }
  // Older than the day's watermark, or well inside it.
  const cancelledAt =
    kind === "cancelled_old"
      ? sql`now() - interval '25 hours'`
      : sql`now() - interval '23 hours'`;
  await tx.execute(sql`
    INSERT INTO corpus_index_projection_intents
      (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
       cancelled_at, created_at, updated_at)
    VALUES (${id}::uuid, 'case_law', ${generation}, ${entity}::uuid, 1,
      ${fingerprint}, ${INDEX_ID}, 'cancelled', ${cancelledAt},
      ${cancelledAt}, ${cancelledAt})
  `);
};

const remainingIds = async (tx: Transaction): Promise<string[]> =>
  executedRows(
    await tx.execute(
      sql`SELECT id::text AS id FROM corpus_index_projection_intents ORDER BY id`,
    ),
  )
    .filter(isRecord)
    .map(({ id }) =>
      typeof id === "string" ? id : panic("Intent id is not text"),
    );

/** An error's message with its causes', where the database's own words are. */
const errorText = (error: unknown): string =>
  error instanceof Error
    ? `${error.message} ${errorText(error.cause)}`
    : String(error);

/**
 * Projection revisions this transaction recorded. A transaction records one
 * at most (the log is keyed by transaction), so a seed and the work it seeds
 * for run in separate transactions.
 */
const revisionsOfThisTransaction = async (tx: Transaction): Promise<number> => {
  const row = executedRows(
    await tx.execute(
      sql`SELECT count(*)::int AS n FROM corpus_index_projection_revisions
          WHERE transaction_id = pg_current_xact_id()::text::bigint`,
    ),
  ).find(isRecord);
  const n = row?.["n"];
  return typeof n === "number" ? n : panic("Revision count is malformed");
};

/** Walk the heap as the ingestion role until the walk rests; returns the pages taken. */
const walk = async (tx: Transaction, pageCount: number) => {
  await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
  let cursor: CorpusProjectionIntentRetentionCursor =
    parseCorpusProjectionIntentRetentionCursor(null);
  let deleted = 0;
  for (let pages = 1; pages <= 10_000; pages += 1) {
    await tx.execute(sql`SAVEPOINT page`);
    const page = await pruneCancelledCorpusProjectionIntentsTx(tx, {
      from: cursor,
      pageCount,
      now: NOW,
    });
    await tx.execute(sql`RELEASE SAVEPOINT page`);
    deleted += page.deleted;
    // The cursor goes through its text form, as the runtime stores it.
    cursor = parseCorpusProjectionIntentRetentionCursor(
      formatCorpusProjectionIntentRetentionCursor(page.next),
    );
    if (cursor.restUntil !== null) {
      await tx.execute(sql`RESET ROLE`);
      return { deleted, pages, cursor };
    }
  }
  return panic("The retention walk never reached the end of the heap");
};

test("a walk deletes exactly the revisions cancelled more than a day ago, records no revision, then rests a day", async () => {
  const kinds: Kind[] = ["cancelled_old", "cancelled_recent", "applied"];
  await withSeed(
    async (tx) => {
      for (let n = 1; n <= 600; n += 1) {
        await insertIntent(tx, {
          n,
          kind: kinds[n % 3] ?? panic("kind"),
          generation: n % 2 === 0 ? BUILDING : OTHER,
        });
      }
    },
    async (tx) => {
      const { deleted, pages, cursor } = await walk(tx, 2);
      expect(deleted).toBe(200);
      expect(pages).toBeGreaterThan(1);
      expect(await remainingIds(tx)).toEqual(
        [
          ...Array.from({ length: 600 }, (_, i) => i + 1)
            .filter((n) => n % 3 !== 0)
            .map(revisionId),
          revisionId(RETIRED_REVISION),
        ].toSorted(),
      );
      // Removing cancelled revisions changes nothing a reader sees.
      expect(await revisionsOfThisTransaction(tx)).toBe(0);
      expect(cursor).toEqual({
        page: 0,
        restUntil: new Date(
          NOW.getTime() + CORPUS_PROJECTION_INTENT_RETENTION_REST_MS,
        ).toISOString(),
      });
      expect(corpusProjectionIntentRetentionResting(cursor, NOW)).toBe(true);
      expect(
        corpusProjectionIntentRetentionResting(
          cursor,
          new Date(NOW.getTime() + CORPUS_PROJECTION_INTENT_RETENTION_REST_MS),
        ),
      ).toBe(false);
    },
  );
});

const migrationStatements = (name: string): string[] =>
  readFileSync(
    new URL(`../../../drizzle/${name}/migration.sql`, import.meta.url),
    "utf-8",
  )
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim());

/**
 * The history delete guard as this change defines it, and its triggers from
 * the migration that creates them. The test schema leaves both out, as other
 * suites delete freely and replay the projection migrations themselves.
 */
const installDeleteGuards = async (tx: Transaction) => {
  const guard = migrationStatements(
    "20261211221707_corpus_index_projection_intent_retention",
  ).filter((statement) =>
    statement.includes(
      'CREATE OR REPLACE FUNCTION public."guard_corpus_index_projection_history_delete"',
    ),
  );
  const triggers = migrationStatements(
    "20260825142000_corpus_index_projection_intents",
  ).filter(
    (statement) =>
      statement.startsWith("CREATE TRIGGER") &&
      statement.includes("_delete_guard"),
  );
  expect(guard).toHaveLength(1);
  expect(triggers).toHaveLength(2);
  for (const statement of [...guard, ...triggers]) {
    await tx.execute(sql.raw(statement));
  }
};

test("the guard lets a cancelled revision go and still refuses every other intent and state delete outside a retiring or retired generation", async () => {
  await inRolledBack(async (tx) => {
    await installDeleteGuards(tx);
    await insertIntent(tx, {
      n: 2,
      kind: "cancelled_recent",
      generation: BUILDING,
    });
    await tx.execute(
      sql`DELETE FROM corpus_index_projection_intents WHERE status = 'cancelled'`,
    );
    expect(await remainingIds(tx)).toEqual([revisionId(RETIRED_REVISION)]);
    await insertIntent(tx, { n: 1, kind: "applied", generation: BUILDING });
    await tx.execute(sql`SAVEPOINT refused`);
    const refused = await tx
      .execute(
        sql`DELETE FROM corpus_index_projection_intents WHERE status = 'applied'`,
      )
      .catch((error: unknown) => error);
    expect(errorText(refused)).toContain(
      "requires a retiring or retired generation",
    );
    await tx.execute(sql`ROLLBACK TO SAVEPOINT refused`);
    await tx.execute(sql`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status)
      VALUES ('case_law', ${BUILDING}, ${entityId(9)}::uuid, 'upsert', 1,
        ${"9".padStart(64, "0")}, ${INDEX_ID}, 'eligible')
    `);
    const state = await tx
      .execute(sql`DELETE FROM corpus_index_projection_states`)
      .catch((error: unknown) => error);
    expect(errorText(state)).toContain(
      "requires a retiring or retired generation",
    );
  });
});

test("deleting a retired generation's applied revision still records a projection revision", async () => {
  await inRolledBack(async (tx) => {
    await tx.execute(
      sql`DELETE FROM corpus_index_projection_intents WHERE generation = ${RETIRED}`,
    );
    expect(await revisionsOfThisTransaction(tx)).toBe(1);
  });
});

test("the database function refuses page ranges outside its bounds and roles without execute", async () => {
  for (const [from, count] of [
    [-1, 1],
    [0, 0],
    [0, 4097],
  ] as const) {
    await inRolledBack(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
      const refused = await tx
        .execute(
          sql`SELECT * FROM public.prune_cancelled_corpus_index_projection_intents(${from}::bigint, ${count}::integer)`,
        )
        .catch((error: unknown) => error);
      expect(errorText(refused)).toContain("takes 1 to 4096 heap pages");
    });
  }
  await inRolledBack(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE stella_public_law_reader`);
    const denied = await tx
      .execute(
        sql`SELECT * FROM public.prune_cancelled_corpus_index_projection_intents(0, 1)`,
      )
      .catch((error: unknown) => error);
    expect(errorText(denied)).toContain("permission denied");
  });
});

test(
  "any mix of revisions and page sizes keeps exactly the rows that are not old cancellations",
  async () => {
    await assertProperty(
      "any mix of revisions and page sizes keeps exactly the rows that are not old cancellations",
      fc.asyncProperty(
        fc.array(
          fc.constantFrom<Kind>("cancelled_old", "cancelled_recent", "applied"),
          { minLength: 0, maxLength: 120 },
        ),
        fc.integer({ min: 1, max: 4 }),
        async (kinds, pageCount) => {
          await inRolledBack(async (tx) => {
            for (const [index, kind] of kinds.entries()) {
              await insertIntent(tx, {
                n: index + 1,
                kind,
                generation: index % 2 === 0 ? BUILDING : OTHER,
              });
            }
            await walk(tx, pageCount);
            expect(await remainingIds(tx)).toEqual(
              [
                ...kinds
                  .map((kind, index) => ({ kind, id: revisionId(index + 1) }))
                  .filter(({ kind }) => kind !== "cancelled_old")
                  .map(({ id }) => id),
                revisionId(RETIRED_REVISION),
              ].toSorted(),
            );
          });
        },
      ),
      { numRuns: 15 },
    );
  },
  propertyTestTimeout(120_000),
);
