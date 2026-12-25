import { Result } from "better-result";
import { expect, test } from "bun:test";
import { eq, getColumns } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import { chatThreads, entities, featureEnrolments } from "@/api/db/schema";
import { readInSnapshot } from "@/api/db/scoped";
import { resolveFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import { toSafeId } from "@/api/lib/branded-types";
import { readAllPages } from "@/api/lib/db/read-all-pages";
import { readBounded } from "@/api/lib/db/read-bounded";
import type { FeatureRegistry } from "@/api/lib/feature-access/registry";
import { chatThreadSearchRepairMark } from "@/api/lib/search/projection-repair-queue";
import {
  createScopedDbMock,
  createSelectQueryMock,
  toSafeDbMock,
  withSavepoints,
} from "@/api/tests/scoped-db-mock";

const organizationId = toSafeId<"organization">("org-a");
const userId = "user-a";
const featureId = "time-billing";
const identity = { email: "member@example.test", emailVerified: true };

test("shared admission fixtures resolve every registry size with empty or explicit enrolments", async () => {
  for (const invitationCount of [0, 1, 3, 8]) {
    const invitationFeatures = Array.from(
      { length: invitationCount },
      (_, index) =>
        [
          `invitation-${String(index)}`,
          { enrolment: "invitation" as const },
        ] as const,
    );
    for (const entries of [
      invitationFeatures,
      invitationFeatures.toReversed(),
    ]) {
      const registry = {
        ...Object.fromEntries(entries),
        [featureId]: { enrolment: "self-serve" },
      } as const satisfies FeatureRegistry;
      for (const enrolled of [false, true]) {
        const database = createScopedDbMock(
          {},
          {
            featureAccess: {
              identity,
              ...(enrolled
                ? { enrolments: [{ featureId, organizationId, userId }] }
                : {}),
            },
          },
        );
        const snapshot = await database.scopedDb(
          async (tx) =>
            await resolveFeatureAccessSnapshot({
              tx,
              organizationId,
              userId,
              registry,
              grants: {},
            }),
        );
        expect(snapshot.decisions.size).toBe(invitationCount + 1);
        expect(snapshot.decisions.get(featureId)?.status).toBe(
          enrolled ? "enabled" : "hidden",
        );
        for (const [invitationId] of entries) {
          expect(snapshot.decisions.get(invitationId)?.status).toBe("hidden");
        }
        expect(database.getCallCount()).toBe(1);
      }
    }
  }
});

test("default enrolment reads never consume a resource fixture with matching projection keys", async () => {
  const resourceId = toSafeId<"entity">("resource");
  let resourceQueries = 0;
  const database = createScopedDbMock({
    select: () => {
      resourceQueries += 1;
      return {
        from: () => ({
          where: () => ({ limit: async () => [{ featureId: resourceId }] }),
        }),
      };
    },
  });
  for (const [name, column] of Object.entries(getColumns(featureEnrolments))) {
    const selection = { [name]: column };
    const rows = await database.scopedDb(
      async (tx) =>
        await tx
          .select(selection)
          .from(featureEnrolments)
          .where(undefined)
          .limit(1),
    );
    expect(rows).toEqual([]);
  }
  expect(resourceQueries).toBe(0);
  const resourceRows = await database.scopedDb(
    async (tx) =>
      await tx
        .select({ featureId: entities.id })
        .from(entities)
        .where(undefined)
        .limit(1),
  );
  expect(resourceRows).toEqual([{ featureId: resourceId }]);
  expect(resourceQueries).toBe(1);
});

test("select fixtures retain synchronous query methods through every awaitable stage", async () => {
  const rows = [{ id: "first" }, { id: "second" }, { id: "third" }];
  const query = createSelectQueryMock(rows);
  expect(await query.from()).toEqual(rows);
  expect(await query.from().where()).toEqual(rows);
  expect(await query.from().where().for()).toEqual(rows);
  expect(await query.from().where().limit(2)).toEqual(rows.slice(0, 2));
  expect(await query.from().where().limit(2).for()).toEqual(rows.slice(0, 2));
  expect(await query.from().where().orderBy().offset(1).limit(1)).toEqual(
    rows.slice(1, 2),
  );
  expect(await query.from().where().offset(1).limit(2).for()).toEqual(
    rows.slice(1),
  );
  expect(await query.from().innerJoin().where()).toEqual(rows);
  expect(await query.from().leftJoin().where()).toEqual(rows);
});

test("select fixtures expose the exact bounded-read sentinel without losing their query methods", async () => {
  const rows = [{ id: "first" }, { id: "second" }];
  expect(
    await readBounded(createSelectQueryMock(rows).from().where(), 1),
  ).toEqual({ type: "overflow", cap: 1 });
  expect(
    await readBounded(createSelectQueryMock(rows).from().where(), 2),
  ).toEqual({ type: "complete", rows });
});

test("a complete read runs on the double only when it is opened as a snapshot", async () => {
  const statements: unknown[] = [];
  const safeDb = toSafeDbMock(
    createScopedDbMock({
      execute: async (statement: unknown) => {
        statements.push(statement);
        return await Promise.resolve([{ isolation: "read committed" }]);
      },
    }).scopedDb,
  );
  const read = async (tx: Transaction) =>
    await readAllPages({
      tx,
      pageRows: 1,
      maxRows: 1,
      pageAfter: () => ({ limit: async () => await Promise.resolve([]) }),
    });

  expect((await readInSnapshot(safeDb, read)).unwrap()).toMatchObject({
    type: "complete",
    rows: [],
  });
  expect(statements).toEqual([]);
  expect(Result.isError(await safeDb(read))).toBe(true);

  await readInSnapshot(safeDb, async (tx) => await tx.execute("SELECT 1"));
  expect(statements.at(-1)).toBe("SELECT 1");
});

test("a savepoint inside a snapshot read has the snapshot too", async () => {
  const { safeDb } = createScopedDbMock(withSavepoints({}));
  const readInSavepoint = async (tx: Transaction) =>
    await tx.transaction(
      async (savepoint) =>
        await readAllPages({
          tx: savepoint,
          pageRows: 1,
          maxRows: 1,
          pageAfter: () => ({ limit: async () => await Promise.resolve([]) }),
        }),
    );

  expect(
    (await readInSnapshot(safeDb, readInSavepoint)).unwrap(),
  ).toMatchObject({ type: "complete", rows: [] });
  expect(Result.isError(await safeDb(readInSavepoint))).toBe(true);
});

test("a statement reaches the test's own answer with a common table and without one", async () => {
  const threadId = toSafeId<"chatThread">("thread-a");
  const written: unknown[] = [];
  const { scopedDb } = createScopedDbMock({
    insert: () => ({ values: async () => await Promise.resolve() }),
    select: () => createSelectQueryMock([]),
    update: (table: unknown) => ({
      set: (values: unknown) => ({
        where: () => {
          written.push({ table, values });
          return { returning: async () => await Promise.resolve(["answer"]) };
        },
      }),
    }),
  });

  const answers: unknown = await scopedDb(async (tx) => {
    const statements = [
      tx,
      tx.with(chatThreadSearchRepairMark(tx, threadId)),
    ].map(
      async (statement) =>
        await statement
          .update(chatThreads)
          .set({ title: "Renamed" })
          .where(eq(chatThreads.id, threadId))
          .returning(),
    );
    return await Promise.all(statements);
  });

  const write = { table: chatThreads, values: { title: "Renamed" } };
  expect(written).toEqual([write, write]);
  expect(answers).toEqual([["answer"], ["answer"]]);
});

test("a test that scripts a common table keeps its script", async () => {
  const scripted = {
    select: () => createSelectQueryMock([{ id: "scripted" }]),
  };
  const { scopedDb } = createScopedDbMock({ with: () => scripted });

  const statements: unknown = await scopedDb(
    async (tx) => await Promise.resolve(tx.with()),
  );
  expect(statements).toBe(scripted);
});
