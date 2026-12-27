/**
 * Every comment written on a list item ends up in `comments` as it was
 * written, and only there: nothing is lost, doubled or brought back.
 */
import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql, type SQLChunk, TransactionRollbackError } from "drizzle-orm";

import type { Verdict } from "@stll/db-load-gate/health";

import {
  comments,
  entities,
  legalListItemComments,
  legalListItems,
  legalLists,
  owedWork,
  workspaces,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { READ_COMMITTED_BEGIN } from "@/api/lib/db/raw-transaction";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
  type TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import { createListCommentMove } from "./list-comment-move";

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
      return "SAVEPOINT list_comment_move";
    case "COMMIT":
      return "RELEASE SAVEPOINT list_comment_move";
    case "ROLLBACK":
      return "ROLLBACK TO SAVEPOINT list_comment_move";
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
    sql`DELETE FROM database_backfill_states WHERE name LIKE 'list-comments-into-comments%'`,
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

const move = async (transaction: TestDatabaseTransaction) => {
  const repair = createListCommentMove({
    readVerdict: async () => NORMAL,
    sleep: async () => {},
    log: () => undefined,
    batchSize: 2,
  });
  const connection = onlineConnection(transaction);
  expect((await repair.repair(connection)).type).toBe("complete");
  return (await repair.readCompletion(connection)).type;
};

const seed = async (transaction: TestDatabaseTransaction, count: number) => {
  const organizationId = toSafeId<"organization">(`org-${Bun.randomUUIDv7()}`);
  const userId = toSafeId<"user">(`user-${Bun.randomUUIDv7()}`);
  const workspaceId = createSafeId<"workspace">();
  const listId = createSafeId<"legalList">();
  const itemEntityId = createSafeId<"entity">();
  await transaction.execute(
    sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${organizationId}, 'Move fixture', ${organizationId}, now())`,
  );
  await transaction.execute(
    sql`INSERT INTO "user" (id, name, email) VALUES (${userId}, 'Move fixture', ${`${userId}@stella.dev`})`,
  );
  await transaction.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Matter",
    reference: "M-1",
  });
  await transaction
    .insert(entities)
    .values({ id: itemEntityId, workspaceId, kind: "task", name: "Fact" });
  await transaction
    .insert(legalLists)
    .values({ id: listId, workspaceId, name: "Facts", createdBy: userId });
  await transaction.insert(legalListItems).values({
    entityId: itemEntityId,
    workspaceId,
    listId,
    position: "a",
    addedBy: userId,
  });
  const written = Array.from({ length: count }, (_, i) => ({
    id: createSafeId<"legalListItemComment">(),
    workspaceId,
    listId,
    itemEntityId,
    body: `Comment ${i}`,
    // The last author's account is gone.
    authorId: i === count - 1 ? null : userId,
    createdAt: new Date(Date.UTC(2026, 10, 1 + i)),
  }));
  await transaction.insert(legalListItemComments).values(written);
  const left = async () =>
    (
      await transaction
        .select({ id: legalListItemComments.id })
        .from(legalListItemComments)
        .where(eq(legalListItemComments.workspaceId, workspaceId))
    ).map(({ id }) => id);
  const moved = async () =>
    await transaction
      .select({
        id: sql<string>`${comments.id}`,
        workspaceId: comments.workspaceId,
        entityId: comments.entityId,
        body: comments.body,
        authorId: comments.authorId,
        createdAt: comments.createdAt,
        editedAt: comments.editedAt,
      })
      .from(comments)
      .where(eq(comments.workspaceId, workspaceId))
      .orderBy(comments.id);
  const asMoved = written.map(({ id, body, authorId, createdAt }) => ({
    id: String(id),
    workspaceId,
    entityId: itemEntityId,
    body,
    authorId,
    createdAt,
    editedAt: null,
  }));
  return { asMoved, left, moved, organizationId, workspaceId, written };
};

test("each comment is moved once, as it was written, over several batches", async () => {
  await withFixture(async (transaction) => {
    const { asMoved, left, moved } = await seed(transaction, 5);
    expect(await move(transaction)).toBe("complete");
    expect(await moved()).toEqual(asMoved);
    expect(await left()).toEqual([]);
  });
});

test("a moved comment its author deletes stays deleted", async () => {
  await withFixture(async (transaction) => {
    const { asMoved, moved } = await seed(transaction, 2);
    await move(transaction);
    await transaction
      .delete(comments)
      .where(sql`${comments.id} = ${asMoved[0]?.id}`);
    await forgetFinishedPasses(transaction);
    await move(transaction);
    expect(await moved()).toEqual(asMoved.slice(1));
  });
});

test("a comment whose mentions are still owed waits, and the move says so", async () => {
  await withFixture(async (transaction) => {
    const { asMoved, left, moved, organizationId, workspaceId, written } =
      await seed(transaction, 2);
    const [waiting] = written;
    if (waiting === undefined) {
      throw new TypeError("Expected a comment");
    }
    await transaction.insert(owedWork).values({
      kind: "list_comment_mention",
      sourceId: waiting.id,
      organizationId,
      payload: { commentId: waiting.id, workspaceId },
      runAt: sql`now()`,
    });
    expect(await move(transaction)).toBe("pending");
    expect(await left()).toEqual([waiting.id]);
    expect(await moved()).toEqual(asMoved.slice(1));

    await transaction.delete(owedWork).where(eq(owedWork.sourceId, waiting.id));
    expect(await move(transaction)).toBe("complete");
    expect(await left()).toEqual([]);
    expect(await moved()).toEqual(asMoved);
  });
});
