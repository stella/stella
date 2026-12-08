import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { organization } from "@/api/db/auth-schema";
import { contacts } from "@/api/db/schema";
import { listContactsPage } from "@/api/handlers/contacts/list-query";
import { toSafeId } from "@/api/lib/branded-types";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { encodePaginationCursor } from "@/api/lib/pagination";
import { executeRowsSafeDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const TIMEOUT = 120_000;
const orgId = toSafeId<"organization">("contact-list-org");

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const safeDb = () =>
  executeRowsSafeDb(
    async <T>(run: (tx: unknown) => Promise<T>) =>
      await db.transaction(async (tx) => Result.ok(await run(tx))),
  );

const page = async (cursor?: string) =>
  await listContactsPage({
    safeDb: safeDb(),
    organizationId: orgId,
    query: { limit: 2, ...(cursor === undefined ? {} : { cursor }) },
  });

// The longest display name the column holds, in characters that grow most
// once escaped and encoded: the cursor must not carry them.
const LONG_NAME = (letter: string) => `${letter}${"\u0001ž".repeat(255)}`;

// timeout: PGlite boots and applies the whole schema before the first test.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(organization).values({
    id: orgId,
    name: orgId,
    slug: orgId,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });
  await db.insert(contacts).values(
    ["a", "b", "c", "d", "e"].map((letter) => ({
      organizationId: orgId,
      type: "person" as const,
      displayName: LONG_NAME(letter),
    })),
  );
}, TIMEOUT);

afterAll(async () => {
  await client.close();
});

describe("contact list cursor", () => {
  test("pages through 512-character names with a cursor the shared cap admits", async () => {
    const names: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const listed = (await page(cursor)).unwrap();
      names.push(...listed.items.map((item) => item.displayName));
      if (listed.nextCursor === null) {
        break;
      }
      expect(v.is(paginationCursorSchema(), listed.nextCursor)).toBe(true);
      cursor = listed.nextCursor;
    }
    expect(names).toEqual(["a", "b", "c", "d", "e"].map(LONG_NAME));
  });

  test("refuses to continue after a deleted boundary instead of ending the list", async () => {
    const first = (await page()).unwrap();
    const boundary = first.items.at(-1);
    expect(boundary).toBeDefined();
    expect(first.nextCursor).not.toBeNull();
    await db
      .delete(contacts)
      .where(eq(contacts.id, boundary?.id ?? toSafeId<"contact">("none")));

    const next = await page(first.nextCursor ?? undefined);
    expect(Result.isError(next)).toBe(true);
    const error = next.isErr() ? next.error : null;
    expect(HandlerError.is(error) ? error.status : null).toBe(409);
  });

  test("refuses a cursor this listing did not issue instead of restarting the list", async () => {
    for (const cursor of [
      "bm90LWEtY3Vyc29y",
      encodePaginationCursor(["3f2504e0-4f89-41d3-9a0c-0305e82c3301"]),
    ]) {
      const next = await page(cursor);
      expect(Result.isError(next)).toBe(true);
      const error = next.isErr() ? next.error : null;
      expect(HandlerError.is(error) ? error.status : null).toBe(409);
    }
  });

  test("refuses to continue after the boundary was renamed instead of skipping or repeating rows", async () => {
    const first = (await page()).unwrap();
    const boundary = first.items.at(-1);
    expect(boundary).toBeDefined();
    expect(first.nextCursor).not.toBeNull();
    await db
      .update(contacts)
      .set({ displayName: LONG_NAME("y") })
      .where(eq(contacts.id, boundary?.id ?? toSafeId<"contact">("none")));

    const next = await page(first.nextCursor ?? undefined);
    expect(Result.isError(next)).toBe(true);
    const error = next.isErr() ? next.error : null;
    expect(HandlerError.is(error) ? error.status : null).toBe(409);
  });
});
