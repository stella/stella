import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { documentCitations, extractedContent } from "@/api/db/schema";
import {
  decodeCitationCursor,
  encodeCitationCursor,
  listEntityCitationsHandler,
} from "@/api/handlers/entities/citations/list";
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

test("cursor pagination reads citations beyond the first 100 and rejects malformed cursors", async () => {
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

  const safeDb = asTestRaw<SafeDb>(async (fn) =>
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
  expect(page1.value.nextCursor).toBe(encodeCitationCursor(99));
  expect(decodeCitationCursor(page1.value.nextCursor ?? "")).toBe(99);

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
    expect(badCursor.error.status).toBe(400);
  }
});
