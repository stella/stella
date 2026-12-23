import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { documentCitations, extractedContent } from "@/api/db/schema";
import {
  decodeCitationCursor,
  listEntityCitationsHandler,
} from "@/api/handlers/entities/citations/list";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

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
