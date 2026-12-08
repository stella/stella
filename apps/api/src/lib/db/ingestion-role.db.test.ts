import { afterEach, beforeEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Transaction } from "@/api/db/types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let db: ReturnType<typeof drizzle>;

beforeEach(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

afterEach(async () => {
  await client?.close();
  client = undefined;
});

const roleOf = async (tx: Transaction) =>
  executedRows(await tx.execute(sql`SELECT current_user AS role`)).at(0);

test("the work runs as the ingestion role and the transaction gets its own role back", async () => {
  await db.transaction(async (raw) => {
    const tx = asTestRaw<Transaction>(raw);
    const before = await roleOf(tx);
    expect(await asIngestionRole(tx, async () => await roleOf(tx))).toEqual({
      role: "stella_ingestion",
    });
    expect(await roleOf(tx)).toEqual(before);
  });
});

test("a throw inside the work reaches the caller as itself, and the transaction keeps its own role", async () => {
  await db.transaction(async (raw) => {
    const tx = asTestRaw<Transaction>(raw);
    const before = await roleOf(tx);
    const failure = new Error("work failed");
    const thrown = await asIngestionRole(tx, async () => {
      throw failure;
    }).catch((error: unknown) => error);
    expect(thrown).toBe(failure);
    expect(await roleOf(tx)).toEqual(before);
  });
});

test("a failed statement inside the work keeps its SQLSTATE, and the transaction goes on as its own role", async () => {
  await db.transaction(async (raw) => {
    const tx = asTestRaw<Transaction>(raw);
    const before = await roleOf(tx);
    const thrown = await asIngestionRole(
      tx,
      async () => await tx.execute(sql.raw("SELEC 1")),
    ).catch((error: unknown) => error);
    expect(getPgErrorCode(thrown)).toBe(PG_ERROR.SYNTAX_ERROR);
    expect(await roleOf(tx)).toEqual(before);
  });
});

test("a handle outside a transaction is refused before the work runs", async () => {
  let ran = false;
  const thrown = await asIngestionRole(db, async () => {
    ran = true;
    return await Promise.resolve(ran);
  }).catch((error: unknown) => error);
  expect(getPgErrorCode(thrown)).toBe(PG_ERROR.NO_ACTIVE_SQL_TRANSACTION);
  expect(ran).toBe(false);
});

test("under a role already set, the work returns to that role", async () => {
  await db.transaction(async (raw) => {
    const tx = asTestRaw<Transaction>(raw);
    await tx.execute(sql`SELECT set_config('role', 'stella', true)`);
    await asIngestionRole(tx, async () => await roleOf(tx));
    expect(await roleOf(tx)).toEqual({ role: "stella" });
  });
});
