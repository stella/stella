import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  documentCitations,
  extractedContent,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import {
  decodeCitationCursor,
  listEntityCitationsHandler,
} from "@/api/handlers/entities/citations/list";
import { readEntityByIdHandler } from "@/api/handlers/entities/get";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import {
  createScopedQuery,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  await fixture.testDb
    .delete(documentCitations)
    .where(eq(documentCitations.entityId, fixture.ids.entityA1));
  await releaseRlsFixture();
});

test("cursor pagination reads citations beyond 100, rejects malformed cursors, and rejects stale cursors after re-extraction", async () => {
  const { ids, testDb, scopedQuery } = fixture;
  const timestamp = sql`(SELECT ${extractedContent.extractedAt} FROM ${extractedContent} WHERE ${extractedContent.entityId} = ${ids.entityA1})`;

  await testDb
    .delete(documentCitations)
    .where(eq(documentCitations.entityId, ids.entityA1));

  const rows = Array.from({ length: 120 }, (_, ordinal) => ({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId: ids.entityA1,
    entityVersionId: ids.entityVersionA1,
    extractedAt: timestamp,
    ordinal,
    start: ordinal * 25,
    end: ordinal * 25 + 18,
    rawText: `ECLI:EU:C:2022:${String(ordinal + 1).padStart(3, "0")}`,
    page: 1,
    jurisdiction: "EU",
    kind: "decision" as const,
    identifier: {
      type: "ecli" as const,
      value: `ECLI:EU:C:2022:${String(ordinal + 1).padStart(3, "0")}`,
    },
    resolution: "unresolved" as const,
  }));
  await testDb.insert(documentCitations).values(rows);

  const safeDb = asTestRaw<SafeDb>(
    async (fn: Parameters<typeof scopedQuery>[2]) =>
      Result.ok(await scopedQuery([ids.wsA1], ids.orgA, fn)),
  );

  const page1 = await Result.gen(() =>
    listEntityCitationsHandler({
      safeDb,
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
    }),
  );
  expect(page1.isOk()).toBe(true);
  if (!page1.isOk()) {
    return;
  }
  expect(page1.value.items).toHaveLength(100);
  expect(page1.value.hasMore).toBe(true);
  const decoded = decodeCitationCursor(page1.value.nextCursor ?? "");
  expect(decoded).toMatchObject({
    entityVersionId: ids.entityVersionA1,
    ordinal: 99,
  });

  const page2 = await Result.gen(() =>
    listEntityCitationsHandler({
      safeDb,
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
      cursor: page1.value.nextCursor ?? undefined,
    }),
  );
  expect(page2.isOk()).toBe(true);
  if (!page2.isOk()) {
    return;
  }
  expect(page2.value.items).toHaveLength(20);
  expect(page2.value.items.at(0)?.ordinal).toBe(100);
  expect(page2.value.items.at(-1)?.ordinal).toBe(119);
  expect(page2.value.hasMore).toBe(false);
  expect(page2.value.nextCursor).toBeNull();

  // Malformed cursor fails with 400 invalid_cursor.
  const badCursor = await Result.gen(() =>
    listEntityCitationsHandler({
      safeDb,
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
      cursor: "not-a-valid-cursor",
    }),
  );
  expect(badCursor.isErr()).toBe(true);
  if (badCursor.isErr()) {
    expect(HandlerError.is(badCursor.error)).toBe(true);
    if (HandlerError.is(badCursor.error)) {
      expect(badCursor.error.status).toBe(400);
      expect(badCursor.error.code).toBe("invalid_cursor");
    }
  }

  // Re-extraction shifts extracted_at by 1 microsecond: the previous cursor must be rejected as stale.
  await testDb
    .update(extractedContent)
    .set({
      extractedAt: sql`${extractedContent.extractedAt} + interval '1 microsecond'`,
    })
    .where(eq(extractedContent.entityId, ids.entityA1));

  const staleCursor = await Result.gen(() =>
    listEntityCitationsHandler({
      safeDb,
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
      cursor: page1.value.nextCursor ?? undefined,
    }),
  );
  expect(staleCursor.isErr()).toBe(true);
  if (staleCursor.isErr()) {
    expect(HandlerError.is(staleCursor.error)).toBe(true);
    if (HandlerError.is(staleCursor.error)) {
      expect(staleCursor.error.status).toBe(400);
      expect(staleCursor.error.code).toBe("invalid_cursor");
    }
  }
});

const FIRST_EXTRACTION = "first extraction";
const SECOND_EXTRACTION = "second extraction";

/** Replace the document's text, and with it every citation read from it. */
const replaceExtraction = async (
  database: TestDatabase,
  { count, name }: { count: number; name: string },
) => {
  const { ids } = fixture;
  await database
    .delete(documentCitations)
    .where(eq(documentCitations.entityId, ids.entityA1));
  await database
    .update(extractedContent)
    .set({
      extractedAt: sql`${extractedContent.extractedAt} + interval '1 microsecond'`,
      citationsOutcome: "indexed",
    })
    .where(eq(extractedContent.entityId, ids.entityA1));
  await database.insert(documentCitations).values(
    Array.from({ length: count }, (_, ordinal) => ({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
      entityVersionId: ids.entityVersionA1,
      extractedAt: sql`(SELECT ${extractedContent.extractedAt} FROM ${extractedContent} WHERE ${extractedContent.entityId} = ${ids.entityA1})`,
      ordinal,
      start: ordinal * 25,
      end: ordinal * 25 + 18,
      rawText: `${name} ${String(ordinal)}`,
      kind: "decision" as const,
      identifier: { type: "case-number" as const, value: "21 Cdo 1234/2020" },
      resolution: "unresolved" as const,
    })),
  );
};

/**
 * Reads as the member does, with the document extracted again just before the
 * `nth` statement that reads its extraction or citations.
 */
const readingWhileExtractedAgain = (nth: number) => {
  const { ids, testDb } = fixture;
  let reads = 0;
  const raced = actBeforeStatement(testDb, {
    matches: (statement) => {
      if (!/extracted_content|document_citations/u.test(statement)) {
        return false;
      }
      reads += 1;
      return reads === nth;
    },
    act: async (database) => {
      // The worker writes as the owner; the member's role only reads.
      const role = await database.execute<{ name: string }>(
        sql`SELECT current_user AS name`,
      );
      await database.execute(sql`RESET ROLE`);
      await replaceExtraction(database, {
        count: 130,
        name: SECOND_EXTRACTION,
      });
      await database.execute(
        sql`SET LOCAL ROLE ${sql.identifier(role.rows.at(0)?.name ?? panic("A session has a role"))}`,
      );
    },
  });
  const scopedQuery = createScopedQuery(raced.database);
  return {
    acted: raced.acted,
    safeDb: asTestRaw<SafeDb>(async (fn: Parameters<typeof scopedQuery>[2]) =>
      Result.ok(await scopedQuery([ids.wsA1], ids.orgA, fn)),
    ),
  };
};

const settledDb = () => {
  const { ids, scopedQuery } = fixture;
  return asTestRaw<SafeDb>(async (fn: Parameters<typeof scopedQuery>[2]) =>
    Result.ok(await scopedQuery([ids.wsA1], ids.orgA, fn)),
  );
};

const extractionOf = ({ rawText }: { rawText: string }) =>
  rawText.replace(/ \d+$/u, "");

const isStaleCursor = (error: unknown) =>
  HandlerError.is(error) && error.code === "invalid_cursor";

// The statement the re-extraction lands before; a reader with fewer
// statements leaves the later places without an effect.
const PLACES = [1, 2, 3];

test.each(PLACES)(
  "a continuation returns its remaining rows or refuses the cursor, with the document extracted again before read %d",
  async (nth) => {
    const { ids, testDb } = fixture;
    const position = { workspaceId: ids.wsA1, entityId: ids.entityA1 };
    await replaceExtraction(testDb, { count: 120, name: FIRST_EXTRACTION });
    const start = (
      await Result.gen(() =>
        listEntityCitationsHandler({ ...position, safeDb: settledDb() }),
      )
    ).unwrap();
    const raced = readingWhileExtractedAgain(nth);
    const rest = await Result.gen(() =>
      listEntityCitationsHandler({
        ...position,
        safeDb: raced.safeDb,
        cursor: start.nextCursor ?? undefined,
      }),
    );
    if (nth === 1) {
      expect(raced.acted()).toBe(true);
    }
    if (rest.isErr()) {
      expect(isStaleCursor(rest.error)).toBe(true);
      return;
    }
    expect(rest.value.items.map(({ ordinal }) => ordinal)).toEqual(
      Array.from({ length: 20 }, (_, index) => 100 + index),
    );
    expect(new Set(rest.value.items.map(extractionOf))).toEqual(
      new Set([FIRST_EXTRACTION]),
    );
    expect(rest.value.hasMore).toBe(false);
  },
);

test.each(PLACES)(
  "the preview's cursor continues the extraction it shows, with the document extracted again before read %d",
  async (nth) => {
    const { ids, testDb } = fixture;
    const position = { workspaceId: ids.wsA1, entityId: ids.entityA1 };
    await replaceExtraction(testDb, { count: 120, name: FIRST_EXTRACTION });
    const raced = readingWhileExtractedAgain(nth);
    const preview = (
      await Result.gen(() =>
        readEntityByIdHandler({ ...position, safeDb: raced.safeDb }),
      )
    ).unwrap();
    if (nth === 1) {
      expect(raced.acted()).toBe(true);
    }
    const shown = new Set(preview.citations?.map(extractionOf));
    expect(shown.size).toBe(1);
    expect(preview.hasMoreCitations).toBe(true);
    const rest = await Result.gen(() =>
      listEntityCitationsHandler({
        ...position,
        safeDb: settledDb(),
        cursor: preview.nextCitationsCursor ?? undefined,
      }),
    );
    if (rest.isErr()) {
      expect(isStaleCursor(rest.error)).toBe(true);
      return;
    }
    expect(new Set(rest.value.items.map(extractionOf))).toEqual(shown);
  },
);

test("a document says whether its failed lookup is going to be repeated", async () => {
  const { ids, testDb } = fixture;
  const ofDocument = eq(searchProjectionRepairQueue.sourceId, ids.entityA1);
  const storeOutcome = async (citationsOutcome: "failed" | "indexed") =>
    await testDb
      .update(extractedContent)
      .set({ citationsOutcome })
      .where(eq(extractedContent.entityId, ids.entityA1));
  const readRetry = async () => {
    const { citationsRetry, citationsStatus } = (
      await Result.gen(() =>
        readEntityByIdHandler({
          safeDb: settledDb(),
          workspaceId: ids.wsA1,
          entityId: ids.entityA1,
        }),
      )
    ).unwrap();
    return { citationsRetry, citationsStatus };
  };
  const failed = { citationsStatus: "failed" as const };

  await testDb.delete(searchProjectionRepairQueue).where(ofDocument);
  await storeOutcome("failed");
  expect(await readRetry()).toEqual({ ...failed, citationsRetry: "none" });

  await testDb.insert(searchProjectionRepairQueue).values({
    kind: "entity",
    sourceId: ids.entityA1,
    organizationId: ids.orgA,
    revision: Bun.randomUUIDv7(),
  });
  expect(await readRetry()).toEqual({ ...failed, citationsRetry: "pending" });

  await testDb
    .update(searchProjectionRepairQueue)
    .set({ nextAttemptAt: sql`'infinity'::timestamptz` })
    .where(ofDocument);
  expect(await readRetry()).toEqual({ ...failed, citationsRetry: "none" });

  await storeOutcome("indexed");
  expect(await readRetry()).toEqual({
    citationsRetry: undefined,
    citationsStatus: "indexed",
  });
  await testDb.delete(searchProjectionRepairQueue).where(ofDocument);
});
