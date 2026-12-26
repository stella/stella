import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, sql, TransactionRollbackError } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { organization, user } from "@/api/db/auth-schema";
import {
  chatMessages,
  chatMessageSearchDocuments,
  chatThreads,
  chatThreadSearchDocuments,
  contacts,
  entities,
  entityVersions,
  searchProjectionRepairQueue,
  workspaceContacts,
  workspaces,
} from "@/api/db/schema";
import type { SearchProjectionKind } from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  drainSearchProjectionRepairQueue,
  enqueueChatThreadSearchRepairs,
  enqueueContactSearchRepairs,
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
  flushSearchRepairs,
  SEARCH_PROJECTION_REPAIR_BATCH_SIZE,
} from "@/api/lib/search/projection-repair-queue";
import type {
  SearchProjectionRepairClaim,
  SearchProjectionRepairDeps,
  SearchProjectionRepairOutcome,
  SearchProjectionRepairResult,
} from "@/api/lib/search/projection-repair-queue";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";
import { pgliteSearchRepairDeps } from "@/api/tests/search/projection-repair-pglite";

// The queue is now the only durable record that a projection is behind, so
// what is asserted here is the part no type can hold: that the mark commits
// with the mutation and disappears with it, that a repeat edit produces one
// pending repair rather than a queue of them, that a repair which cannot be
// made stops occupying the batch, and that an edit landing mid-repair is not
// deleted as already handled. The party-removal case is the one that had no
// detectable trace at all before this table existed.

const ORGANIZATION_ID = "org-projection-repair-queue";
const SEED_AT = new Date("2026-01-01T00:00:00.000Z");

const uuid = (suffix: number): string =>
  `00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;

const workspaceId = (suffix: number): SafeId<"workspace"> =>
  toSafeId<"workspace">(uuid(suffix));
const contactId = (suffix: number): SafeId<"contact"> =>
  toSafeId<"contact">(uuid(suffix));
const entityId = (suffix: number): SafeId<"entity"> =>
  toSafeId<"entity">(uuid(suffix));

const threadId = (suffix: number): SafeId<"chatThread"> =>
  toSafeId<"chatThread">(uuid(suffix));
const messageId = (suffix: number): SafeId<"chatMessage"> =>
  toSafeId<"chatMessage">(uuid(suffix));

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

type RepairLog = {
  failing: Set<string>;
  repaired: string[];
};

const repairDeps = (log: RepairLog): SearchProjectionRepairDeps => {
  const record = async ({
    sourceId,
  }: SearchProjectionRepairClaim): Promise<SearchProjectionRepairResult> => {
    if (log.failing.has(sourceId)) {
      throw new Error(`repair refused for ${sourceId}`);
    }
    log.repaired.push(sourceId);
    return "repaired";
  };
  return {
    db: asTestRaw<SearchProjectionRepairDeps["db"]>(db),
    repair: {
      "chat-thread": record,
      contact: record,
      entity: record,
      workspace: record,
    },
  };
};

const emptyLog = (): RepairLog => ({ failing: new Set(), repaired: [] });

const queueRows = async () =>
  await db
    .select({
      attempts: searchProjectionRepairQueue.attempts,
      kind: searchProjectionRepairQueue.kind,
      revision: searchProjectionRepairQueue.revision,
      sourceId: searchProjectionRepairQueue.sourceId,
    })
    .from(searchProjectionRepairQueue)
    .orderBy(searchProjectionRepairQueue.sourceId);

const seedWorkspace = async (id: SafeId<"workspace">) => {
  await db.insert(workspaces).values({
    createdAt: SEED_AT,
    id,
    lastActivityAt: SEED_AT,
    name: `Matter ${id}`,
    organizationId: toSafeId<"organization">(ORGANIZATION_ID),
    reference: `ref-${id}`,
  });
  return id;
};

const seedContact = async (id: SafeId<"contact">) => {
  await db.insert(contacts).values({
    createdAt: SEED_AT,
    displayName: `Contact ${id}`,
    id,
    organizationId: toSafeId<"organization">(ORGANIZATION_ID),
    type: "person",
    updatedAt: SEED_AT,
  });
  return id;
};

const seedEntities = async (
  ids: readonly SafeId<"entity">[],
  entityWorkspaceId: SafeId<"workspace">,
) => {
  await db.insert(entities).values(
    ids.map((id) => ({
      createdAt: SEED_AT,
      id,
      name: `Document ${id}`,
      updatedAt: SEED_AT,
      workspaceId: entityWorkspaceId,
    })),
  );
  return ids;
};

const seedEntity = async (
  id: SafeId<"entity">,
  entityWorkspaceId: SafeId<"workspace">,
) => {
  await seedEntities([id], entityWorkspaceId);
  return id;
};

const USER_ID = toSafeId<"user">("user-projection-repair-queue");

const seedThread = async (id: SafeId<"chatThread">, title: string) => {
  await db
    .insert(user)
    .values({
      createdAt: SEED_AT,
      email: "projection-repair@example.invalid",
      emailVerified: true,
      id: USER_ID,
      name: "Projection repair",
      updatedAt: SEED_AT,
    })
    .onConflictDoNothing();
  await db.insert(chatThreads).values({
    createdAt: SEED_AT,
    id,
    organizationId: toSafeId<"organization">(ORGANIZATION_ID),
    title,
    updatedAt: SEED_AT,
    userId: USER_ID,
  });
  return id;
};

const messageText = (text: string) =>
  toPersistedChatMessageContentV3({ data: [{ content: text, type: "text" }] });

const seedMessage = async (
  id: SafeId<"chatMessage">,
  thread: SafeId<"chatThread">,
  text: string,
) => {
  await db.insert(chatMessages).values({
    content: messageText(text),
    createdAt: SEED_AT,
    id,
    role: "user",
    threadId: thread,
    userId: USER_ID,
  });
  return id;
};

const markThread = async (id: SafeId<"chatThread">) => {
  await transactionScopedDb(db)(
    async (tx) => await enqueueChatThreadSearchRepairs(tx, [id]),
  );
};

const indexedThread = async (id: SafeId<"chatThread">) => ({
  messages: (
    await db
      .select({ text: chatMessageSearchDocuments.searchableText })
      .from(chatMessageSearchDocuments)
      .where(eq(chatMessageSearchDocuments.threadId, id))
  ).map(({ text }) => text),
  thread: await db
    .select({
      text: chatThreadSearchDocuments.searchableText,
      title: chatThreadSearchDocuments.title,
    })
    .from(chatThreadSearchDocuments)
    .where(eq(chatThreadSearchDocuments.threadId, id)),
});

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
}, 300_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  // Every seeded source hangs off the organization, so one cascading truncate
  // isolates each test without paying for a second PGlite instance. The queue
  // takes no foreign key to its sources, which is the point of it, so it is
  // named explicitly rather than swept up by the cascade.
  await db.execute(
    sql.raw(
      'TRUNCATE TABLE "organization", "search_projection_repair_queue" CASCADE',
    ),
  );
  await db.insert(organization).values({
    createdAt: SEED_AT,
    id: ORGANIZATION_ID,
    name: "Projection repair queue",
    slug: ORGANIZATION_ID,
  });
});

test("the dirty mark rolls back with the mutation that wrote it", async () => {
  const matter = await seedWorkspace(workspaceId(1));
  const document = await seedEntity(entityId(10), matter);

  // bun-types declares `.rejects.toThrow` as void, so awaiting it trips
  // type-aware lint; capture the rejection explicitly instead.
  const rejection: unknown = await Promise.allSettled([
    db.transaction(async (tx) => {
      await enqueueEntitySearchRepairs(testTransaction(tx), [document]);
      throw new Error("mutation failed after enqueue");
    }),
  ]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );

  expect(rejection).toBeInstanceOf(Error);
  expect(rejection).toMatchObject({ message: "mutation failed after enqueue" });

  expect(await queueRows()).toEqual([]);

  await db.transaction(async (tx) => {
    await enqueueEntitySearchRepairs(testTransaction(tx), [document]);
  });

  expect(await queueRows()).toMatchObject([
    { attempts: 0, kind: "entity", sourceId: document },
  ]);
});

test("repeat edits collapse onto one row and reset its schedule", async () => {
  const matter = await seedWorkspace(workspaceId(1));
  const document = await seedEntity(entityId(10), matter);

  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [document]),
  );
  const first = (await queueRows()).at(0);

  // A row already backed off is due again once the source changes: the new
  // edit has not been tried, whatever happened to the previous one.
  await db
    .update(searchProjectionRepairQueue)
    .set({ attempts: 4, nextAttemptAt: new Date(Date.now() + 3_600_000) })
    .where(eq(searchProjectionRepairQueue.sourceId, document));
  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [document, document]),
  );

  const rows = await queueRows();
  expect(rows).toHaveLength(1);
  expect(rows.at(0)?.attempts).toBe(0);
  expect(rows.at(0)?.revision).not.toBe(first?.revision);

  const log = emptyLog();
  const outcome = await drainSearchProjectionRepairQueue({
    deps: repairDeps(log),
  });
  expect(outcome).toEqual({ failed: 0, repaired: 1 });
  expect(log.repaired).toEqual([document]);
});

test("a drained repair removes its row; a failed one backs off out of the batch", async () => {
  const matter = await seedWorkspace(workspaceId(1));
  const healthy = await seedEntity(entityId(10), matter);
  const poison = await seedEntity(entityId(11), matter);

  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [healthy, poison]),
  );

  const log = emptyLog();
  log.failing.add(poison);
  const first = await drainSearchProjectionRepairQueue({
    deps: repairDeps(log),
  });

  expect(first).toEqual({ failed: 1, repaired: 1 });
  expect(log.repaired).toEqual([healthy]);
  expect(await queueRows()).toMatchObject([
    { attempts: 1, kind: "entity", sourceId: poison },
  ]);

  // The failed row keeps its place in the queue but not in the next batch,
  // so it cannot starve the work behind it.
  const secondLog = emptyLog();
  secondLog.failing.add(poison);
  expect(
    await drainSearchProjectionRepairQueue({ deps: repairDeps(secondLog) }),
  ).toEqual({ failed: 0, repaired: 0 });
  expect(await queueRows()).toHaveLength(1);
});

test("overlapping failures spend one retry and a late flush respects the delay", async () => {
  const document = await seedEntity(
    entityId(10),
    await seedWorkspace(workspaceId(1)),
  );
  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [document]),
  );
  const log = emptyLog();
  log.failing.add(document);
  const deps = repairDeps(log);
  const flush = async () =>
    await flushSearchRepairs({ deps, kind: "entity", sourceIds: [document] });
  const races: SearchProjectionRepairOutcome[] = [];
  const outcome = await drainSearchProjectionRepairQueue({
    deps: {
      db: deps.db,
      repair: {
        ...deps.repair,
        entity: async (claim, lookup) => {
          races.push(await flush());
          return await deps.repair.entity(claim, lookup);
        },
      },
    },
  });
  expect(races).toEqual([{ failed: 1, repaired: 0 }]);
  expect(outcome).toEqual({ failed: 1, repaired: 0 });
  expect(await queueRows()).toMatchObject([{ attempts: 1 }]);
  expect(await flush()).toEqual({ failed: 0, repaired: 0 });
});

test("an unfinished repair keeps its mark on the schedule of a failed one", async () => {
  const document = await seedEntity(
    entityId(10),
    await seedWorkspace(workspaceId(1)),
  );
  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [document]),
  );
  const deps = repairDeps(emptyLog());
  expect(
    await drainSearchProjectionRepairQueue({
      deps: {
        db: deps.db,
        repair: { ...deps.repair, entity: async () => "unfinished" },
      },
    }),
  ).toEqual({ failed: 1, repaired: 0 });
  expect(await queueRows()).toMatchObject([
    { attempts: 1, kind: "entity", sourceId: document },
  ]);
  // Not due before its delay has passed.
  expect(await drainSearchProjectionRepairQueue({ deps })).toEqual({
    failed: 0,
    repaired: 0,
  });
});

test("a permanently failing repair parks at the attempt cap and un-parks on a real edit", async () => {
  const matter = await seedWorkspace(workspaceId(1));
  const poison = await seedEntity(entityId(10), matter);

  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [poison]),
  );
  // One failure away from the cap (REPAIR_MAX_ATTEMPTS = 8), due now.
  await db
    .update(searchProjectionRepairQueue)
    .set({ attempts: 7, nextAttemptAt: new Date() })
    .where(eq(searchProjectionRepairQueue.sourceId, poison));

  const capping = emptyLog();
  capping.failing.add(poison);
  expect(
    await drainSearchProjectionRepairQueue({ deps: repairDeps(capping) }),
  ).toEqual({ failed: 1, repaired: 0 });
  expect((await queueRows()).at(0)?.attempts).toBe(8);

  // Parked: never claimable again, even long after any finite backoff.
  const parked = emptyLog();
  parked.failing.add(poison);
  expect(
    await drainSearchProjectionRepairQueue({ deps: repairDeps(parked) }),
  ).toEqual({ failed: 0, repaired: 0 });
  expect(await queueRows()).toHaveLength(1);

  expect(
    await flushSearchRepairs({
      deps: repairDeps(parked),
      kind: "entity",
      sourceIds: [poison],
    }),
  ).toEqual({ failed: 0, repaired: 0 });
  expect(await queueRows()).toMatchObject([{ attempts: 8 }]);

  // A real edit re-marks the row, resetting the schedule and un-parking it.
  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [poison]),
  );
  const fresh = emptyLog();
  expect(
    await drainSearchProjectionRepairQueue({ deps: repairDeps(fresh) }),
  ).toEqual({ failed: 0, repaired: 1 });
  expect(await queueRows()).toEqual([]);
});

test("a queued source that no longer exists is dropped, not resurrected", async () => {
  const matter = await seedWorkspace(workspaceId(1));
  const document = await seedEntity(entityId(10), matter);

  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [document]),
  );
  await db.delete(entities).where(eq(entities.id, document));

  // The upsert helpers this stands in for read their source and write
  // nothing when it is gone; the queue row goes with the repair either way.
  const log = emptyLog();
  expect(
    await drainSearchProjectionRepairQueue({ deps: repairDeps(log) }),
  ).toEqual({ failed: 0, repaired: 1 });
  expect(await queueRows()).toEqual([]);
});

test("an edit that lands mid-repair survives the repair it raced", async () => {
  const matter = await seedWorkspace(workspaceId(1));
  const document = await seedEntity(entityId(10), matter);

  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [document]),
  );
  const log = emptyLog();
  const deps = repairDeps(log);
  const racing: SearchProjectionRepairDeps = {
    db: deps.db,
    repair: {
      ...deps.repair,
      entity: async (claim, lookup) => {
        await transactionScopedDb(db)(
          async (tx) => await enqueueEntitySearchRepairs(tx, [document]),
        );
        return await deps.repair.entity(claim, lookup);
      },
    },
  };

  expect(await drainSearchProjectionRepairQueue({ deps: racing })).toEqual({
    failed: 0,
    repaired: 1,
  });
  expect(await queueRows()).toMatchObject([
    { attempts: 0, kind: "entity", sourceId: document },
  ]);
});

test("a drain claims at most one batch and leaves the rest queued", async () => {
  const matter = await seedWorkspace(workspaceId(1));
  const overflow = SEARCH_PROJECTION_REPAIR_BATCH_SIZE + 3;
  const documents = await seedEntities(
    Array.from({ length: overflow }, (_unused, index) => entityId(100 + index)),
    matter,
  );
  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, documents),
  );

  const log = emptyLog();
  expect(
    await drainSearchProjectionRepairQueue({ deps: repairDeps(log) }),
  ).toEqual({ failed: 0, repaired: SEARCH_PROJECTION_REPAIR_BATCH_SIZE });
  expect(await queueRows()).toHaveLength(
    overflow - SEARCH_PROJECTION_REPAIR_BATCH_SIZE,
  );
});

/** Due marks of one kind, a second apart, the first `afterSeconds` after the seed time. */
const queueDue = async ({
  afterSeconds,
  count,
  firstId,
  kind,
}: {
  afterSeconds: number;
  count: number;
  firstId: number;
  kind: SearchProjectionKind;
}): Promise<string[]> => {
  const marks = Array.from({ length: count }, (_unused, index) => ({
    enqueuedAt: new Date(SEED_AT.getTime() + (afterSeconds + index) * 1000),
    kind,
    nextAttemptAt: SEED_AT,
    organizationId: toSafeId<"organization">(ORGANIZATION_ID),
    revision: Bun.randomUUIDv7(),
    sourceId: uuid(firstId + index),
  }));
  await db.insert(searchProjectionRepairQueue).values(marks);
  return marks.map(({ sourceId }) => sourceId);
};

test("a kind with a full batch due does not hold up a later mark of another kind", async () => {
  const chats = await queueDue({
    afterSeconds: 0,
    count: 3 * SEARCH_PROJECTION_REPAIR_BATCH_SIZE,
    firstId: 1000,
    kind: "chat-thread",
  });
  const documents = await queueDue({
    afterSeconds: 3600,
    count: 2,
    firstId: 2000,
    kind: "entity",
  });
  const matters = await queueDue({
    afterSeconds: 7200,
    count: 1,
    firstId: 3000,
    kind: "workspace",
  });

  const log = emptyLog();
  await drainSearchProjectionRepairQueue({ deps: repairDeps(log) });

  // The two other kinds wait for no chat, and the chats take all they leave.
  expect(log.repaired.toSorted()).toEqual(
    [
      ...chats.slice(0, SEARCH_PROJECTION_REPAIR_BATCH_SIZE - 3),
      ...documents,
      ...matters,
    ].toSorted(),
  );
});

test("kinds that all have a full batch due share it evenly, oldest first", async () => {
  const share = SEARCH_PROJECTION_REPAIR_BATCH_SIZE / 4;
  const queued = [
    await queueDue({
      afterSeconds: 0,
      count: 40,
      firstId: 1000,
      kind: "chat-thread",
    }),
    await queueDue({
      afterSeconds: 100,
      count: 40,
      firstId: 2000,
      kind: "entity",
    }),
    await queueDue({
      afterSeconds: 200,
      count: 40,
      firstId: 3000,
      kind: "contact",
    }),
    await queueDue({
      afterSeconds: 300,
      count: 40,
      firstId: 4000,
      kind: "workspace",
    }),
  ];

  const log = emptyLog();
  await drainSearchProjectionRepairQueue({ deps: repairDeps(log) });

  expect(log.repaired.toSorted()).toEqual(
    queued.flatMap((ids) => ids.slice(0, share)).toSorted(),
  );
});

test("marks of a kind this version does not know stay, and all others are repaired", async () => {
  const documents = await queueDue({
    afterSeconds: 3600,
    count: 3,
    firstId: 1000,
    kind: "entity",
  });
  const log = emptyLog();
  const left: string[] = [];

  const [settled] = await Promise.allSettled([
    db.transaction(async (tx) => {
      // The version that adds a kind admits it first; older rows than any other.
      await tx.execute(sql`ALTER TABLE search_projection_repair_queue
        DROP CONSTRAINT search_projection_repair_kind_values_check`);
      await tx.execute(sql`INSERT INTO search_projection_repair_queue
        (kind, source_id, organization_id, revision, enqueued_at, next_attempt_at)
        SELECT 'later-kind', gen_random_uuid(), ${ORGANIZATION_ID},
          gen_random_uuid(), ${SEED_AT.toISOString()}::timestamptz,
          ${SEED_AT.toISOString()}::timestamptz
        FROM generate_series(1, ${SEARCH_PROJECTION_REPAIR_BATCH_SIZE}::integer)`);
      await drainSearchProjectionRepairQueue({
        deps: {
          ...repairDeps(log),
          db: asTestRaw<SearchProjectionRepairDeps["db"]>(tx),
        },
      });
      const rows = await tx
        .select({ kind: searchProjectionRepairQueue.kind })
        .from(searchProjectionRepairQueue);
      left.push(...rows.map(({ kind }) => kind));
      // The constraint is back for the next test.
      tx.rollback();
    }),
  ]);

  expect(settled).toMatchObject({
    reason: expect.any(TransactionRollbackError),
    status: "rejected",
  });
  expect(log.repaired.toSorted()).toEqual(documents.toSorted());
  expect(left).toEqual(
    Array.from(
      { length: SEARCH_PROJECTION_REPAIR_BATCH_SIZE },
      () => "later-kind",
    ),
  );
});

test("a claim reads the queue once and sorts thousands of due marks in memory", async () => {
  await queueDue({
    afterSeconds: 0,
    count: 4000,
    firstId: 10_000,
    kind: "chat-thread",
  });
  await queueDue({
    afterSeconds: 0,
    count: 1000,
    firstId: 20_000,
    kind: "entity",
  });
  await db.execute(sql`ANALYZE search_projection_repair_queue`);
  const claims: { params: unknown[]; query: string }[] = [];
  const observed = drizzle({
    client,
    logger: {
      logQuery: (query, params) => {
        if (query.includes("row_number()")) {
          claims.push({ params, query });
        }
      },
    },
  });
  await drainSearchProjectionRepairQueue({
    deps: {
      ...repairDeps(emptyLog()),
      db: asTestRaw<SearchProjectionRepairDeps["db"]>(observed),
    },
  });

  expect(claims).toHaveLength(1);
  const claim = claims.at(0) ?? panic("The drain claimed nothing");
  const { rows } = await client.query<{ "QUERY PLAN": string }>(
    `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${claim.query}`,
    claim.params,
  );
  const plan = rows.map((row) => row["QUERY PLAN"]);
  expect(
    plan.filter((line) => line.includes("on search_projection_repair_queue")),
  ).toHaveLength(1);
  const sorts = plan.filter((line) => line.includes("Sort Method:"));
  expect(sorts).not.toHaveLength(0);
  expect(sorts.filter((line) => line.includes("Disk:"))).toEqual([]);
});

test("removing a party marks its matter, which nothing else records", async () => {
  const matter = await seedWorkspace(workspaceId(1));
  const party = await seedContact(contactId(20));
  await db.insert(workspaceContacts).values({
    contactId: party,
    organizationId: toSafeId<"organization">(ORGANIZATION_ID),
    role: "opposing_party",
    workspaceId: matter,
  });

  // The matter's searchable text folds in each party's name, but removing a
  // party moves no timestamp on any surviving row: the matter's own columns
  // are untouched and the join row is gone. Only this mark is left.
  await db.transaction(async (tx) => {
    await tx
      .delete(workspaceContacts)
      .where(
        and(
          eq(workspaceContacts.workspaceId, matter),
          eq(workspaceContacts.contactId, party),
        ),
      );
    await enqueueWorkspaceSearchRepairs(testTransaction(tx), [matter]);
  });

  const survivor = await db
    .select({ lastActivityAt: workspaces.lastActivityAt })
    .from(workspaces)
    .where(eq(workspaces.id, matter));
  expect(survivor.at(0)?.lastActivityAt).toEqual(SEED_AT);

  const kind: SearchProjectionKind = "workspace";
  expect(await queueRows()).toMatchObject([{ kind, sourceId: matter }]);

  const log = emptyLog();
  expect(
    await flushSearchRepairs({
      deps: repairDeps(log),
      kind,
      sourceIds: [matter],
    }),
  ).toEqual({
    failed: 0,
    repaired: 1,
  });
  expect(log.repaired).toEqual([matter]);
  expect(await queueRows()).toEqual([]);
});

test("a flush repairs only the sources it was handed", async () => {
  const matter = await seedWorkspace(workspaceId(1));
  const party = await seedContact(contactId(20));
  const document = await seedEntity(entityId(10), matter);

  await transactionScopedDb(db)(
    async (tx) => await enqueueWorkspaceSearchRepairs(tx, [matter]),
  );
  await transactionScopedDb(db)(
    async (tx) => await enqueueContactSearchRepairs(tx, [party]),
  );
  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [document]),
  );

  const log = emptyLog();
  expect(
    await flushSearchRepairs({
      deps: repairDeps(log),
      kind: "workspace",
      sourceIds: [matter],
    }),
  ).toEqual({
    failed: 0,
    repaired: 1,
  });
  expect(log.repaired).toEqual([matter]);
  expect((await queueRows()).map(({ kind }) => kind).toSorted()).toEqual([
    "contact",
    "entity",
  ]);
});

test("a second worker for a settled contact preserves a later matter retry", async () => {
  const party = await seedContact(contactId(20));
  const matter = await seedWorkspace(workspaceId(1));
  await db
    .update(workspaces)
    .set({ clientId: party })
    .where(eq(workspaces.id, matter));
  await transactionScopedDb(db)(
    async (tx) => await enqueueContactSearchRepairs(tx, [party]),
  );
  const deps = pgliteSearchRepairDeps(client);
  const failed = emptyLog();
  failed.failing.add(matter);
  const snapshots: Awaited<ReturnType<typeof queueRows>>[] = [];
  const delayed = await drainSearchProjectionRepairQueue({
    deps: {
      db: deps.db,
      repair: {
        ...deps.repair,
        contact: async (claim, lookup) => {
          await flushSearchRepairs({
            deps,
            kind: "contact",
            sourceIds: [party],
          });
          await transactionScopedDb(db)(
            async (tx) => await enqueueWorkspaceSearchRepairs(tx, [matter]),
          );
          await flushSearchRepairs({
            deps: repairDeps(failed),
            kind: "workspace",
            sourceIds: [matter],
          });
          snapshots.push(await queueRows());
          return await deps.repair.contact(claim, lookup);
        },
      },
    },
  });
  expect(delayed).toEqual({ failed: 0, repaired: 1 });
  expect(snapshots).toMatchObject([
    [{ kind: "workspace", sourceId: matter, attempts: 1 }],
  ]);
  expect(snapshots).toEqual([await queueRows()]);
});

// The production collaborators, not recording stand-ins: each kind's rebuild
// must read and write through the connection the drain was handed. The
// projections are asserted in this database, so a rebuild that reached for
// any other connection leaves them missing here.
test("a drain rebuilds every projection kind on the connection it is handed", async () => {
  const party = await seedContact(contactId(20));
  const matter = await seedWorkspace(workspaceId(1));
  await db
    .update(workspaces)
    .set({ clientId: party })
    .where(eq(workspaces.id, matter));
  const document = await seedEntity(entityId(10), matter);
  const version = toSafeId<"entityVersion">(uuid(30));
  await db.insert(entityVersions).values({
    createdAt: SEED_AT,
    entityId: document,
    id: version,
    versionNumber: 1,
    workspaceId: matter,
  });
  await db
    .update(entities)
    .set({ currentVersionId: version })
    .where(eq(entities.id, document));

  const chat = await seedThread(threadId(40), "Lease questions");
  await seedMessage(messageId(41), chat, "When does the lease end?");

  await transactionScopedDb(db)(
    async (tx) => await enqueueContactSearchRepairs(tx, [party]),
  );
  await transactionScopedDb(db)(
    async (tx) => await enqueueWorkspaceSearchRepairs(tx, [matter]),
  );
  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, [document]),
  );
  await markThread(chat);

  expect(
    await drainSearchProjectionRepairQueue({
      deps: pgliteSearchRepairDeps(client),
    }),
  ).toEqual({ failed: 0, repaired: 4 });

  expect(await queueRows()).toEqual([]);
  const projected = await db.execute<{ kind: string; id: string }>(sql`
    SELECT 'contact' AS kind, contact_id::text AS id FROM contact_search_documents
    UNION ALL
    SELECT 'workspace', workspace_id::text FROM workspace_search_documents
    UNION ALL
    SELECT 'entity', entity_id::text FROM search_documents
    UNION ALL
    SELECT 'chat-thread', thread_id::text FROM chat_thread_search_documents
    ORDER BY kind
  `);
  expect(projected.rows).toEqual([
    { kind: "chat-thread", id: chat },
    { kind: "contact", id: party },
    { kind: "entity", id: document },
    { kind: "workspace", id: matter },
  ]);
});

test("a chat repair of an earlier edit writes nothing once a later edit is marked", async () => {
  const chat = await seedThread(threadId(40), "Lease questions");
  const message = await seedMessage(messageId(41), chat, "Rent of the office");
  await markThread(chat);
  const deps = pgliteSearchRepairDeps(client);

  // The later edit lands between two steps of the first repair: after it has
  // read the old message, before it writes the chat's own document.
  let steps = 0;
  const outcome = await drainSearchProjectionRepairQueue({
    deps: pgliteSearchRepairDeps(client, {
      beforeTransaction: async () => {
        steps += 1;
        if (steps !== 3) {
          return;
        }
        await db
          .update(chatMessages)
          .set({ content: messageText("Rent of the warehouse") })
          .where(eq(chatMessages.id, message));
        await markThread(chat);
        await flushSearchRepairs({
          deps,
          kind: "chat-thread",
          sourceIds: [chat],
        });
      },
    }),
  });

  expect(steps).toBe(3);
  expect(outcome).toEqual({ failed: 0, repaired: 1 });
  expect(await indexedThread(chat)).toEqual({
    messages: ["Rent of the warehouse"],
    thread: [{ text: "Rent of the warehouse", title: "Lease questions" }],
  });
  expect(await queueRows()).toEqual([]);
});

test.each([1, 2, 3])(
  "a chat repair whose chat is deleted before its step %i writes nothing and is done",
  async (deletedBefore) => {
    const chat = await seedThread(threadId(40), "Lease questions");
    await seedMessage(messageId(41), chat, "Rent of the office");
    await markThread(chat);

    let steps = 0;
    const outcome = await drainSearchProjectionRepairQueue({
      deps: pgliteSearchRepairDeps(client, {
        beforeTransaction: async () => {
          steps += 1;
          if (steps === deletedBefore) {
            await db.delete(chatThreads).where(eq(chatThreads.id, chat));
          }
        },
      }),
    });

    expect(steps).toBe(deletedBefore);
    expect(outcome).toEqual({ failed: 0, repaired: 1 });
    expect(await indexedThread(chat)).toEqual({ messages: [], thread: [] });
    expect(await queueRows()).toEqual([]);
  },
);

// The thread's time comes from the clock of the server that wrote it, so a
// later edit can carry an earlier time.
test("a chat repair writes the last edit whatever time it carries", async () => {
  const chat = await seedThread(threadId(40), "Lease questions");
  const message = await seedMessage(messageId(41), chat, "Rent of the office");
  await markThread(chat);
  const deps = pgliteSearchRepairDeps(client);
  await drainSearchProjectionRepairQueue({ deps });

  await db
    .update(chatThreads)
    .set({
      title: "Warehouse questions",
      updatedAt: new Date(SEED_AT.getTime() - 1000),
    })
    .where(eq(chatThreads.id, chat));
  await db
    .update(chatMessages)
    .set({ content: messageText("Rent of the warehouse") })
    .where(eq(chatMessages.id, message));
  await markThread(chat);
  await drainSearchProjectionRepairQueue({ deps });

  expect(await indexedThread(chat)).toEqual({
    messages: ["Rent of the warehouse"],
    thread: [{ text: "Rent of the warehouse", title: "Warehouse questions" }],
  });
});
