/**
 * The all-time carry loses no use and counts none twice. Templates carry a
 * former lifetime counter; library rows recorded before the all-time count
 * hold uses no recount has counted all time, some with no recount due until
 * their window moves. After the carry and the next recount, the library usage
 * read path gives every item its uses whatever their age and its last use,
 * the templates' former counters hold nothing (so dropping them loses
 * nothing), and a rerun and a later recount change nothing. How the recount
 * counts recorded uses, purges and erasure is tested against PostgreSQL in
 * library-usage.postgres.test.ts.
 */

import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql, type SQLChunk, TransactionRollbackError } from "drizzle-orm";

import type { Verdict } from "@stll/db-load-gate/health";

import {
  BUILT_IN_STYLE_USAGE_ITEM_ID,
  libraryUsageEvents,
  libraryUsageItems,
  templates,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { READ_COMMITTED_BEGIN } from "@/api/lib/db/raw-transaction";
import { readLibraryUsage } from "@/api/lib/templates/library-usage/read";
import { recountLibraryUsageItems } from "@/api/lib/templates/library-usage/recount";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
  type TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import { createLibraryUsageAllTimeCarry } from "./library-usage-all-time-carry";

let database: TestDatabase;
beforeAll(async () => {
  database = await getTestDb();
});
afterAll(async () => {
  await releaseTestDb();
});

const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;

// The repair owns its transactions; savepoints keep their commit and
// rollback while the surrounding test rolls the fixture back.
const translateTransactionControl = (query: string) => {
  switch (query) {
    case "BEGIN":
    case READ_COMMITTED_BEGIN:
      return "SAVEPOINT all_time_carry";
    case "COMMIT":
      return "RELEASE SAVEPOINT all_time_carry";
    case "ROLLBACK":
      return "ROLLBACK TO SAVEPOINT all_time_carry";
    default:
      return query;
  }
};

const onlineConnection = (transaction: TestDatabaseTransaction) => {
  const run = async (query: string, params: readonly unknown[]) => {
    const statement = translateTransactionControl(query);
    const chunks: SQLChunk[] = [];
    for (const [index, segment] of statement.split(/\$(\d+)/gu).entries()) {
      chunks.push(
        index % 2 === 0
          ? sql.raw(segment)
          : sql`${params[Number(segment) - 1]}`,
      );
    }
    return (await transaction.execute(sql.join(chunks))).rows;
  };
  return {
    query: async (query: string, params: readonly unknown[] = []) =>
      await run(query, params),
    execute: async (query: string, params: readonly unknown[] = []) => {
      await run(query, params);
    },
    release: () => undefined,
  };
};

/** Forget the finished passes, so the next run walks the tables again. */
const forgetFinishedPasses = async (transaction: TestDatabaseTransaction) => {
  await transaction.execute(
    sql`DELETE FROM database_backfill_states WHERE name LIKE 'library-usage-all-time-%'`,
  );
};

const withFixture = async (
  work: (transaction: TestDatabaseTransaction) => Promise<void>,
) => {
  const result = await Result.tryPromise({
    try: async () =>
      await database.transaction(async (transaction) => {
        await transaction.execute(sql`RESET ROLE`);
        await forgetFinishedPasses(transaction);
        await work(transaction);
        transaction.rollback();
      }),
    catch: (error) => error,
  });
  if (result.isErr() && !(result.error instanceof TransactionRollbackError)) {
    throw result.error;
  }
};

const carry = () =>
  createLibraryUsageAllTimeCarry({
    readVerdict: async () => NORMAL,
    sleep: async () => {},
    log: () => undefined,
    batchSize: 2,
  });

const completions = async (transaction: TestDatabaseTransaction) => {
  const connection = onlineConnection(transaction);
  return await Promise.all(
    carry().map(
      async (backfill) => (await backfill.readCompletion(connection)).type,
    ),
  );
};

const runCarry = async (transaction: TestDatabaseTransaction) => {
  const connection = onlineConnection(transaction);
  for (const backfill of carry()) {
    expect((await backfill.repair(connection)).type).toBe("complete");
  }
};

const ORG = toSafeId<"organization">(`org-${Bun.randomUUIDv7()}`);
const USER = toSafeId<"user">(`user-${Bun.randomUUIDv7()}`);
const at = (iso: string) => new Date(iso);
/** When the recount runs: a day the old rows' windows have not moved yet. */
const RECOUNT_AT = at("2026-12-09T08:00:00Z");
/** A recount the previous release scheduled for when the window moves. */
const WINDOW_MOVES = at("2099-01-01T00:00:00Z");

const seedOrganization = async (transaction: TestDatabaseTransaction) => {
  await transaction.execute(
    sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ORG}, 'Carry fixture', ${ORG}, now())`,
  );
  await transaction.execute(
    sql`INSERT INTO "user" (id, name, email) VALUES (${USER}, 'Carry fixture', ${`${USER}@stella.dev`})`,
  );
};

/** A template with its former lifetime counter. */
const seedTemplate = async (
  transaction: TestDatabaseTransaction,
  useCount: number,
  lastUsedAt: Date | null,
): Promise<SafeId<"template">> => {
  const id = toSafeId<"template">(Bun.randomUUIDv7());
  await transaction.insert(templates).values({
    id,
    organizationId: ORG,
    name: "Services agreement",
    fileName: "services-agreement.docx",
    s3Key: buildTemplateS3Key(ORG, id),
    sizeBytes: 1024,
    createdBy: USER,
    useCount,
    lastUsedAt,
  });
  return id;
};

type ItemRef = { kind: "template"; id: string } | { kind: "built_in_style" };

const keyOf = (item: ItemRef) =>
  item.kind === "template"
    ? {
        itemKind: "template" as const,
        itemId: item.id,
        templateId: toSafeId<"template">(item.id),
      }
    : { itemKind: "style_set" as const, itemId: BUILT_IN_STYLE_USAGE_ITEM_ID };

/** A usage row with the uses it recorded, counted all time or not yet. */
const seedRow = async (
  transaction: TestDatabaseTransaction,
  item: ItemRef,
  {
    usedAt,
    counted,
    refreshDueAt,
    allTimeUses = 0,
    lastUsedAt = null,
  }: {
    usedAt: readonly Date[];
    counted: boolean;
    refreshDueAt: Date | null;
    allTimeUses?: number;
    lastUsedAt?: Date | null;
  },
) => {
  const key = keyOf(item);
  await transaction.insert(libraryUsageItems).values({
    organizationId: ORG,
    ...key,
    refreshDueAt,
    allTimeUses,
    lastUsedAt,
  });
  for (const [index, occurredAt] of usedAt.entries()) {
    await transaction.insert(libraryUsageEvents).values({
      organizationId: ORG,
      itemKind: key.itemKind,
      itemId: key.itemId,
      operationKey: `entity:${key.itemId}-${String(index)}`,
      userId: USER,
      occurredAt,
      allTimeCounted: counted,
    });
  }
};

const allTimeOf = async (
  transaction: TestDatabaseTransaction,
  kind: "template" | "style_set",
  itemIds: readonly string[],
) => {
  const usageOf = await readLibraryUsage(testTransaction(transaction), {
    organizationId: ORG,
    kind,
    itemIds,
  });
  return itemIds.map((itemId) => usageOf(itemId).allTime);
};

const recountAll = async (
  transaction: TestDatabaseTransaction,
  items: readonly ItemRef[],
) => {
  await recountLibraryUsageItems(testTransaction(transaction), {
    keys: items.map((item) => {
      const { itemKind, itemId } = keyOf(item);
      return { organizationId: ORG, itemKind, itemId };
    }),
    now: RECOUNT_AT,
  });
};

const formerCounters = async (transaction: TestDatabaseTransaction) =>
  (
    await transaction.execute(
      sql`SELECT count(*)::integer AS unmoved FROM templates
          WHERE organization_id = ${ORG}
            AND (use_count <> 0 OR last_used_at IS NOT NULL)`,
    )
  ).rows.map((row) => asTestRaw<{ unmoved: number }>(row).unmoved);

test("carries every template's former counter and every recorded use into the all-time count, once", async () => {
  await withFixture(async (transaction) => {
    await seedOrganization(transaction);
    // Counted by the former counter, then recorded twice before the
    // all-time count, its recount waiting for the window to move.
    const recordedBefore = await seedTemplate(
      transaction,
      7,
      at("2026-11-01T08:00:00Z"),
    );
    await seedRow(
      transaction,
      { kind: "template", id: recordedBefore },
      {
        usedAt: [at("2026-12-07T09:00:00Z"), at("2026-12-08T10:00:00Z")],
        counted: false,
        refreshDueAt: WINDOW_MOVES,
      },
    );
    // Counted by the former counter only: no use recorded since.
    const formerOnly = await seedTemplate(
      transaction,
      5,
      at("2026-10-01T08:00:00Z"),
    );
    // A former counter beside a row whose uses a recount already counted.
    const countedSince = await seedTemplate(
      transaction,
      3,
      at("2026-09-01T08:00:00Z"),
    );
    await seedRow(
      transaction,
      { kind: "template", id: countedSince },
      {
        usedAt: [at("2026-12-09T07:00:00Z"), at("2026-12-09T07:30:00Z")],
        counted: true,
        refreshDueAt: WINDOW_MOVES,
        allTimeUses: 2,
        lastUsedAt: at("2026-12-09T07:30:00Z"),
      },
    );
    // Never used: nothing to carry, and no row is made for it.
    const unused = await seedTemplate(transaction, 0, null);
    // A kind without a former counter: its recorded uses alone, with no
    // recount due at all.
    await seedRow(
      transaction,
      { kind: "built_in_style" },
      {
        usedAt: [
          at("2026-12-07T09:00:00Z"),
          at("2026-12-07T10:00:00Z"),
          at("2026-12-08T11:00:00Z"),
        ],
        counted: false,
        refreshDueAt: null,
      },
    );

    expect(await completions(transaction)).toEqual([
      "incomplete",
      "incomplete",
    ]);
    await runCarry(transaction);
    expect(await completions(transaction)).toEqual(["complete", "complete"]);
    // The former counters were moved, not copied.
    expect(await formerCounters(transaction)).toEqual([0]);

    const templateIds = [recordedBefore, formerOnly, countedSince, unused];
    const items: ItemRef[] = [
      ...templateIds.map((id) => ({ kind: "template" as const, id })),
      { kind: "built_in_style" },
    ];
    await recountAll(transaction, items);
    const expected = [
      { uses: 9, lastUsedAt: at("2026-12-08T10:00:00Z") },
      { uses: 5, lastUsedAt: at("2026-10-01T08:00:00Z") },
      { uses: 5, lastUsedAt: at("2026-12-09T07:30:00Z") },
      { uses: 0, lastUsedAt: null },
    ];
    const expectedStyle = [{ uses: 3, lastUsedAt: at("2026-12-08T11:00:00Z") }];
    expect(await allTimeOf(transaction, "template", templateIds)).toEqual(
      expected,
    );
    expect(
      await allTimeOf(transaction, "style_set", [BUILT_IN_STYLE_USAGE_ITEM_ID]),
    ).toEqual(expectedStyle);

    // Running the carry and the recount again changes nothing.
    await forgetFinishedPasses(transaction);
    await runCarry(transaction);
    await recountAll(transaction, items);
    expect(await allTimeOf(transaction, "template", templateIds)).toEqual(
      expected,
    );
    expect(
      await allTimeOf(transaction, "style_set", [BUILT_IN_STYLE_USAGE_ITEM_ID]),
    ).toEqual(expectedStyle);

    // Dropping the former counters loses nothing the read path gives.
    await transaction.execute(
      sql`ALTER TABLE templates DROP COLUMN use_count, DROP COLUMN last_used_at`,
    );
    expect(await allTimeOf(transaction, "template", templateIds)).toEqual(
      expected,
    );
  });
});
