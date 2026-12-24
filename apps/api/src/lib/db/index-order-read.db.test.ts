import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { executedRows } from "@/api/lib/db/executed-rows";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { readInIndexOrder } from "./index-order-read";

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await getTestDb();
});

afterAll(async () => {
  await releaseTestDb();
});

type Handle = Pick<TestDatabase, "execute">;

const sortSettings = async (tx: Handle) => [
  executedRows(await tx.execute(sql`SHOW enable_sort`)),
  executedRows(await tx.execute(sql`SHOW enable_incremental_sort`)),
];

const SORTS_ON = [[{ enable_sort: "on" }], [{ enable_incremental_sort: "on" }]];
const SORTS_OFF = [
  [{ enable_sort: "off" }],
  [{ enable_incremental_sort: "off" }],
];

test("only the read itself runs without sorts", async () => {
  await testDb.transaction(async (tx) => {
    expect(
      await readInIndexOrder(tx, async () => await sortSettings(tx)),
    ).toEqual(SORTS_OFF);
    expect(await sortSettings(tx)).toEqual(SORTS_ON);
  });
});

test("a read that fails outside the database leaves sorts on", async () => {
  const failure = new TypeError("unreadable row");
  await testDb.transaction(async (tx) => {
    expect(
      await rejectionOf(
        readInIndexOrder(tx, async () => await Promise.reject(failure)),
      ),
    ).toBe(failure);
    expect(await sortSettings(tx)).toEqual(SORTS_ON);
  });
});

test("a read the database refuses reports its own error and leaves sorts on", async () => {
  await testDb.transaction(async (tx) => {
    const refusal = await rejectionOf(
      tx.transaction(
        async (savepoint) =>
          await readInIndexOrder(
            savepoint,
            async () => await savepoint.execute(sql`SELECT 1 / 0 AS quotient`),
          ),
      ),
    );
    expect(String(refusal)).toContain("quotient");
    expect(await sortSettings(tx)).toEqual(SORTS_ON);
  });
});
