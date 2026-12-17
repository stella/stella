import { Result, TaggedError } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { organization } from "@/api/db/auth-schema";
import {
  abortableTx,
  abortTransaction,
  resultTx,
  transactionAbortError,
  withScopedResultTx,
} from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import { workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { TransactionRunner } from "@/api/lib/db/fenced-transaction";
import { transactionResult } from "@/api/lib/db/transaction-abort";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

/**
 * The mechanism every converted handler now depends on: a rejection raised
 * inside a transaction callback has to abort the transaction, and the abort has
 * to reach the caller as the same error the handler used to build by hand.
 *
 * Returning that rejection instead commits it, which is the whole defect class;
 * only a real transaction distinguishes the two, so this suite runs against a
 * live database rather than a mocked handle.
 */

let testDb: TestDatabase;
const seededOrganizationIds: SafeId<"organization">[] = [];

beforeAll(
  async () => {
    testDb = await getTestDb();
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  if (seededOrganizationIds.length > 0) {
    await deleteOrganizationsForTest(testDb, seededOrganizationIds);
  }
  await releaseTestDb();
});

const seedOrganization = async (): Promise<SafeId<"organization">> => {
  const organizationId = toSafeId<"organization">(`org_${Bun.randomUUIDv7()}`);
  await testDb.transaction(async (tx: TestDatabaseTransaction) => {
    await tx.execute(sql.raw("RESET ROLE"));
    await tx.insert(organization).values({
      id: organizationId,
      name: "Transaction abort organization",
      slug: `tx-abort-${Bun.randomUUIDv7()}`,
      createdAt: new Date(),
    });
  });
  seededOrganizationIds.push(organizationId);
  return organizationId;
};

/**
 * A `SafeDb` over the test database, matching the scoped factories' contract:
 * anything the callback throws that is not a driver error comes back wrapped,
 * carrying the thrown value as its cause.
 */
const testSafeDb: SafeDb = async (fn) =>
  await Result.tryPromise({
    try: async () =>
      await testDb.transaction(async (tx: TestDatabaseTransaction) => {
        await tx.execute(sql.raw("RESET ROLE"));
        return await fn(testTransaction(tx));
      }),
    catch: (cause) =>
      new DatabaseError({ message: "test transaction failed", cause }),
  });

const workspaceCount = async (organizationId: SafeId<"organization">) =>
  await testDb.$count(
    workspaces,
    eq(workspaces.organizationId, organizationId),
  );

const insertWorkspace = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  await tx.insert(workspaces).values({
    id: toSafeId<"workspace">(Bun.randomUUIDv7()),
    organizationId,
    name: "Abort matter",
    // The tail: a UUIDv7 starts with its millisecond.
    reference: Bun.randomUUIDv7().slice(-8),
  });
};

// The control: without it, "nothing was written" would also pass on a callback
// that writes nothing at all.
test("a callback that returns commits the rows it wrote", async () => {
  const organizationId = await seedOrganization();

  const outcome = await abortableTx(testSafeDb, async (tx) => {
    await insertWorkspace(tx, organizationId);
    return { ok: true };
  });

  expect(Result.isOk(outcome)).toBe(true);
  expect(await workspaceCount(organizationId)).toBe(1);
});

test("a HandlerError thrown after a write rolls that write back", async () => {
  const organizationId = await seedOrganization();

  const outcome = await abortableTx(testSafeDb, async (tx) => {
    await insertWorkspace(tx, organizationId);
    abortTransaction(
      new HandlerError({ status: 400, message: "Matter limit reached" }),
    );
  });

  expect(Result.isError(outcome)).toBe(true);
  if (!Result.isError(outcome)) {
    throw new TypeError("Expected the transaction to abort");
  }

  // The response is unchanged by the abort: the handler answers with the same
  // status and message it used to build from the returned failure value.
  expect(HandlerError.is(outcome.error)).toBe(true);
  if (!HandlerError.is(outcome.error)) {
    throw new TypeError("Expected the abort to surface as a HandlerError");
  }
  expect(outcome.error.status).toBe(400);
  expect(outcome.error.message).toBe("Matter limit reached");

  expect(await workspaceCount(organizationId)).toBe(0);
});

test("a database failure is not mistaken for an abort", async () => {
  const organizationId = await seedOrganization();

  const outcome = await abortableTx(testSafeDb, async (tx) => {
    await insertWorkspace(tx, organizationId);
    // A duplicate primary key: the driver rejects, and the failure must reach
    // the caller as the database error it is, not as a handler rejection.
    const duplicateId = toSafeId<"workspace">(Bun.randomUUIDv7());
    await tx.insert(workspaces).values({
      id: duplicateId,
      organizationId,
      name: "Abort matter",
      reference: Bun.randomUUIDv7().slice(0, 8),
    });
    await tx.insert(workspaces).values({
      id: duplicateId,
      organizationId,
      name: "Abort matter",
      reference: Bun.randomUUIDv7().slice(0, 8),
    });
    return { ok: true };
  });

  expect(Result.isError(outcome)).toBe(true);
  if (!Result.isError(outcome)) {
    throw new TypeError("Expected the duplicate insert to fail");
  }
  expect(HandlerError.is(outcome.error)).toBe(false);
  expect(await workspaceCount(organizationId)).toBe(0);
});

class WorkspaceFixtureRefusal extends TaggedError("WorkspaceFixtureRefusal")<{
  message: string;
}> {}

test("resultTx rolls back a typed refusal of any error type and returns it as itself", async () => {
  const organizationId = await seedOrganization();
  const refusal = new WorkspaceFixtureRefusal({ message: "No slug left" });

  const outcome = await resultTx(testSafeDb, async (tx) => {
    await insertWorkspace(tx, organizationId);
    return Result.err(refusal);
  });

  expect(outcome.isErr() && outcome.error).toBe(refusal);
  expect(await workspaceCount(organizationId)).toBe(0);

  const committed = await resultTx(testSafeDb, async (tx) => {
    await insertWorkspace(tx, organizationId);
    return Result.ok("written");
  });

  expect(committed).toEqual(Result.ok("written"));
  expect(await workspaceCount(organizationId)).toBe(1);
});

const testRunner: TransactionRunner<Transaction> = async (body) =>
  await testDb.transaction(async (tx: TestDatabaseTransaction) => {
    await tx.execute(sql.raw("RESET ROLE"));
    return await body(testTransaction(tx));
  });

// The refusal travels in a box matched by reference, so no value is lost to
// an equality check: NaN is not equal to itself, and undefined or a falsy
// value would read as "no refusal".
const REFUSAL_VALUES = [
  Number.NaN,
  undefined,
  null,
  0,
  "",
  false,
  new HandlerError({ status: 409, message: "Slug taken" }),
];

test("any refusal value rolls back and comes back as itself", async () => {
  for (const value of REFUSAL_VALUES) {
    const organizationId = await seedOrganization();

    const throughResultTx = await resultTx(testSafeDb, async (tx) => {
      await insertWorkspace(tx, organizationId);
      return Result.err(value);
    });
    const throughRunner = await transactionResult(testRunner, async (tx) => {
      await insertWorkspace(tx, organizationId);
      return Result.err(value);
    });

    for (const outcome of [throughResultTx, throughRunner]) {
      expect(outcome.isErr()).toBe(true);
      expect(outcome.isErr() && outcome.error).toBe(value);
    }
    expect(await workspaceCount(organizationId)).toBe(0);
  }
});

test("withScopedResultTx on the caller's transaction hands the refusal back without aborting it", async () => {
  const organizationId = await seedOrganization();
  const refusal = new HandlerError({ status: 409, message: "Turn running" });

  const outer = await abortableTx(testSafeDb, async (tx) => {
    const joined = await withScopedResultTx({ tx }, async (joinedTx) => {
      await insertWorkspace(joinedTx, organizationId);
      return Result.err(refusal);
    });
    // Still usable: the refusal threw nothing through it.
    await insertWorkspace(tx, organizationId);
    return { joined };
  });

  expect(outer.isOk() && outer.value.joined).toEqual(Result.err(refusal));
  // The caller's transaction decided: it committed both writes.
  expect(await workspaceCount(organizationId)).toBe(2);
});

test("transactionAbortError hands back a non-abort error unchanged", () => {
  const databaseError = new DatabaseError({ message: "connection reset" });

  expect(transactionAbortError(databaseError)).toBe(databaseError);
});
