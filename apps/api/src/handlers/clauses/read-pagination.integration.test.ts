import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { SEARCH_QUERY_PARAM_MAX_BYTES } from "@stll/api-contract/limits";

import type { SafeDb } from "@/api/db/safe-db";
import { clauseCategories, clauses } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import {
  listClausesHandler,
  listClausesQuerySchema,
} from "@/api/handlers/clauses/read";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { encodePaginationCursor } from "@/api/lib/pagination";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
const categoryId = toSafeId<"clauseCategory">(Bun.randomUUIDv7());
const seededClauseIds: SafeId<"clause">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  const scoped = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  safeDb = toSafeDbMock(driverScopedDb(scoped));
  await testDb.insert(clauseCategories).values({
    id: categoryId,
    organizationId: ids.orgA,
    name: "Cursor ordering",
  });
});

// Both searches and paginated reads use the category, in either test order.
afterEach(async () => {
  if (seededClauseIds.length > 0) {
    await testDb.delete(clauses).where(inArray(clauses.id, seededClauseIds));
    seededClauseIds.length = 0;
  }
});

afterAll(async () => {
  await testDb
    .delete(clauseCategories)
    .where(inArray(clauseCategories.id, [categoryId]));
  await releaseRlsFixture();
});

const seedClausesWithinOneMillisecond = async (count: number) => {
  const rows = Array.from({ length: count }, (_, index) => ({
    id: toSafeId<"clause">(Bun.randomUUIDv7()),
    timestamp: `2026-07-10T08:15:30.123${index.toString().padStart(3, "0")}`,
    title: `Cursor ordering ${index}`,
  }));
  seededClauseIds.push(...rows.map(({ id }) => id));

  await Promise.all(
    rows.map(async ({ id, timestamp, title }, index) => {
      await testDb.execute(sql`
        insert into clauses (
          id,
          organization_id,
          category_id,
          title,
          description,
          body,
          created_by,
          created_at,
          updated_at
        ) values (
          ${id},
          ${ids.orgA},
          ${categoryId},
          ${title},
          ${index === 0 ? "Short description" : null},
          ${JSON.stringify([{ text: index === 1 ? "First line\nSecond line" : "x".repeat(4096) }])}::text::jsonb,
          ${ids.userA1},
          ${timestamp}::timestamptz,
          ${timestamp}::timestamptz
        )
      `);
    }),
  );

  return rows;
};

describe("clause cursor ordering", () => {
  test("returns every row exactly once across page boundaries", async () => {
    const rows = await seedClausesWithinOneMillisecond(12);
    const expectedIds = rows.toReversed().map(({ id }) => id);
    const collectedIds: string[] = [];
    let cursor: string | undefined;
    const readPage = async (pageCursor: string | undefined) =>
      await Result.gen(() =>
        listClausesHandler({
          safeDb,
          organizationId: ids.orgA,
          query: {
            categoryId,
            limit: 3,
            ...(pageCursor === undefined ? {} : { cursor: pageCursor }),
          },
        }),
      );

    for (let pageNumber = 0; pageNumber < 12; pageNumber++) {
      const result = await readPage(cursor);
      if (Result.isError(result)) {
        throw result.error;
      }

      for (const item of result.value.items) {
        expect(item).not.toHaveProperty("body");
        if (item.id === rows[0]?.id) {
          expect(item.preview).toBe("Short description");
        } else if (item.id === rows[1]?.id) {
          expect(item.preview).toBe("First line");
        } else {
          expect(item.preview).toBe("x".repeat(160));
        }
      }
      collectedIds.push(...result.value.items.map(({ id }) => id));
      cursor = result.value.nextCursor ?? undefined;
      if (cursor === undefined) {
        break;
      }
    }

    expect(collectedIds).toEqual(expectedIds);
    expect(new Set(collectedIds).size).toBe(rows.length);
  });

  test("rejects a malformed compound cursor at the boundary", async () => {
    const result = await Result.gen(() =>
      listClausesHandler({
        safeDb,
        organizationId: ids.orgA,
        query: {
          categoryId,
          cursor: encodePaginationCursor([
            "2026-07-10T08:15:30.123456",
            "not-a-uuid",
          ]),
        },
      }),
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject({ status: 400 });
    }
  });
});

describe("clause search admission", () => {
  test("preserves the maximum query and refuses the next character", () => {
    const query = "gov".padEnd(SEARCH_QUERY_PARAM_MAX_BYTES, " ");
    expect(v.parse(listClausesQuerySchema, { q: query }).q).toBe(query);
    expect(
      v.safeParse(listClausesQuerySchema, { q: `${query}x` }).success,
    ).toBe(false);
  });

  test("accepted queries retain prefix, substring and search cursor behavior", async () => {
    const rows = await seedClausesWithinOneMillisecond(2);
    const titleMatch = rows.at(0) ?? panic("Search fixture has a title match");
    const contentMatch =
      rows.at(1) ?? panic("Search fixture has a content match");
    await testDb
      .update(clauses)
      .set({
        title: "Alpha governing clause",
        searchVector: sql`to_tsvector('english', '')`,
      })
      .where(eq(clauses.id, titleMatch.id));
    await testDb
      .update(clauses)
      .set({
        title: "Zulu terms",
        searchVector: sql`to_tsvector('english', 'Governing obligations')`,
      })
      .where(eq(clauses.id, contentMatch.id));

    const readContext = { safeDb, organizationId: ids.orgA };
    for (const { q, limit, expectedIds } of [
      {
        q: "gov".padEnd(SEARCH_QUERY_PARAM_MAX_BYTES, " "),
        limit: 10,
        expectedIds: [contentMatch.id],
      },
      {
        q: "vern",
        limit: 10,
        expectedIds: [titleMatch.id],
      },
      {
        q: "gov",
        limit: 1,
        expectedIds: [titleMatch.id],
      },
    ]) {
      const query = v.parse(listClausesQuerySchema, {
        categoryId,
        q,
        limit: String(limit),
        cursor: "ignored-while-searching",
      });
      expect(query.q).toBe(q);
      const result = await Result.gen(() =>
        listClausesHandler({
          ...readContext,
          query,
        }),
      );
      const page = result.unwrap();
      expect(page.items.map(({ id }) => id)).toEqual(expectedIds);
      expect(page.limit).toBe(limit);
      expect(page.nextCursor).toBeNull();
    }
  });
});
