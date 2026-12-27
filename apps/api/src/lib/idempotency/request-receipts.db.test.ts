import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, TransactionRollbackError } from "drizzle-orm";
import * as v from "valibot";

import { moneySchema } from "@stll/api-contract/billing-money";
import { rejectionOf } from "@stll/property-testing/rejection";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  contacts,
  requestIdempotencyReceipts as receipts,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { status } from "@/api/http/status";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import {
  createOrganizationScopedTestDb,
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  driverScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { verifyStoredResponse } from "@/api/tests/helpers/write-workflow";
import { scheduledMeasurementDatabase } from "@/api/tests/query-perf/scheduled-run";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

import {
  REQUEST_RECEIPT_RETENTION_BATCH_SIZE,
  runWithRequestReceipt,
  sweepExpiredRequestReceipts,
} from "./request-receipts";
import type { HandlerRequestReceipt } from "./request-receipts";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
beforeAll(async () => {
  fixture = await getRlsFixture();
});
// The sweep reads every receipt, and the tests name their request keys.
beforeEach(async () => {
  await fixture.testDb.delete(receipts);
});

afterAll(releaseRlsFixture);

test("state-specific retention drains bounded mixed expiry batches and leaves the replay window intact", async () => {
  const { testDb, ids } = fixture;
  const scopedDb = createScopedDb(testDb, [], ids.orgA, ids.userA1);
  const now = new Date("2026-01-10T12:00:00Z");
  const rows = ["completed", "pending"].flatMap((state) =>
    Array.from(
      { length: REQUEST_RECEIPT_RETENTION_BATCH_SIZE + 1 },
      (_, index) => ({
        id: createSafeId<"requestIdempotencyReceipt">(),
        organizationId: ids.orgA,
        userId: ids.userA1,
        idempotencyKey: `${state}-${index}`,
        route: "/retention-test",
        requestFingerprint: "a".repeat(64),
        ...(state === "completed"
          ? {
              state: "completed" as const,
              responseCode: 200,
              completedAt: new Date("2026-01-01T00:00:00Z"),
              claimedAt: new Date("2026-01-01T00:00:00Z"),
            }
          : {
              state: "pending" as const,
              claimedAt: new Date("2026-01-10T11:00:00Z"),
            }),
      }),
    ),
  );
  const live = [
    {
      id: createSafeId<"requestIdempotencyReceipt">(),
      idempotencyKey: "live-completed",
      state: "completed" as const,
      responseCode: 200,
      completedAt: now,
      claimedAt: new Date("2026-01-10T11:00:00Z"),
      organizationId: ids.orgA,
      userId: ids.userA1,
      route: "/retention-test",
      requestFingerprint: "a".repeat(64),
    },
    {
      id: createSafeId<"requestIdempotencyReceipt">(),
      idempotencyKey: "live-pending",
      state: "pending" as const,
      claimedAt: now,
      organizationId: ids.orgA,
      userId: ids.userA1,
      route: "/retention-test",
      requestFingerprint: "a".repeat(64),
    },
  ];
  await scopedDb(
    async (tx) => await tx.insert(receipts).values([...rows, ...live]),
  );
  const sweep = async () =>
    await sweepExpiredRequestReceipts({
      db: asTestRaw<SchedulerDb>(testDb),
      now,
      signal: new AbortController().signal,
      deadline: Number.POSITIVE_INFINITY,
    });
  const captured = await Result.tryPromise({
    try: async () =>
      await testDb.transaction(async (tx) => {
        const deleted = await sweepExpiredRequestReceipts({
          db: asTestRaw<SchedulerDb>(
            scheduledMeasurementDatabase(testTransaction(tx)),
          ),
          now,
          signal: new AbortController().signal,
          deadline: Number.POSITIVE_INFINITY,
        });
        expect(deleted).toEqual({
          deleted: REQUEST_RECEIPT_RETENTION_BATCH_SIZE,
          hasMore: true,
        });
        tx.rollback();
      }),
    catch: (error: unknown) => error,
  });
  expect(
    captured.isErr() && captured.error instanceof TransactionRollbackError,
  ).toBe(true);
  expect(await sweep()).toEqual({
    deleted: REQUEST_RECEIPT_RETENTION_BATCH_SIZE,
    hasMore: true,
  });
  expect(await sweep()).toEqual({
    deleted: REQUEST_RECEIPT_RETENTION_BATCH_SIZE,
    hasMore: true,
  });
  expect(await sweep()).toEqual({ deleted: 2, hasMore: false });
  expect(await sweep()).toEqual({ deleted: 0, hasMore: false });
  const retained = await scopedDb(
    async (tx) => await tx.select({ id: receipts.id }).from(receipts),
  );
  expect(retained.map(({ id }) => id).toSorted()).toEqual(
    live.map(({ id }) => id).toSorted(),
  );
});

test("a handler that commits its own receipt answers repeats while it runs and after it ends", async () => {
  const { testDb, ids } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [], ids.orgA, ids.userA1),
  );
  const startedAt = new Date("2026-01-10T12:00:00Z");
  const receipt = async (key: string) =>
    await scopedDb((tx) =>
      tx
        .select({ state: receipts.state, claimedAt: receipts.claimedAt })
        .from(receipts)
        .where(eq(receipts.idempotencyKey, key)),
    );
  const written: string[] = [];
  // Once the first run has started, the runner itself only renews the claim.
  let running = false;
  const renewed = Promise.withResolvers<undefined>();
  const runnerDb: ScopedDb = async (fn) => {
    const result = await scopedDb(fn);
    if (running) {
      renewed.resolve(undefined);
    }
    return result;
  };
  const request = async (
    key: string,
    work: () => Promise<void>,
    outcome: "stored" | "refused" = "stored",
  ) =>
    await runWithRequestReceipt({
      scopedDb: runnerDb,
      organizationId: ids.orgA,
      userId: ids.userA1,
      key,
      route: "/long-copy",
      fingerprint: "a".repeat(64),
      now: startedAt,
      commit: "handler",
      claimRenewalMs: 5,
      responseStatus: () => (outcome === "stored" ? 200 : 409),
      run: async (db, owned) => {
        await work();
        if (outcome === "refused") {
          return { copyId: null };
        }
        const copyId = createSafeId<"contact">();
        const completed = await Result.tryPromise(
          async () =>
            await db(async (tx) => {
              await tx.insert(contacts).values({
                id: copyId,
                organizationId: ids.orgA,
                type: "person",
                displayName: key,
              });
              (await owned?.complete(tx, { copyId }))?.unwrap();
            }),
        );
        if (completed.isErr()) {
          return status(409, { copyId: null });
        }
        written.push(copyId);
        return { copyId };
      },
    });

  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const first = request("long", async () => {
    entered.resolve(undefined);
    await release.promise;
  });
  await entered.promise;
  running = true;
  // A long run keeps its claim young, so retention leaves it alone.
  await renewed.promise;
  const claimedAt = (await receipt("long")).at(0)?.claimedAt.getTime();
  expect(claimedAt).toBeGreaterThan(startedAt.getTime());
  const overlapping = await request("long", async () => undefined);
  expect(overlapping.isErr()).toBe(true);
  if (overlapping.isErr()) {
    expect(overlapping.error).toMatchObject({
      status: 409,
      code: "idempotency_in_progress",
    });
  }
  release.resolve(undefined);
  const answered: unknown = (await first).unwrap();
  expect(answered).toEqual({ copyId: written.at(0) });
  expect(await receipt("long")).toMatchObject([{ state: "completed" }]);

  const repeated: unknown = (
    await request("long", async () => undefined)
  ).unwrap();
  await verifyStoredResponse(repeated, { value: { copyId: written.at(0) } });
  expect(written).toHaveLength(1);

  // A refusal releases the key, so the next attempt runs.
  await request("refused", async () => undefined, "refused");
  expect(await receipt("refused")).toEqual([]);

  // So does a success that stored nothing.
  const review = async () =>
    await runWithRequestReceipt({
      scopedDb,
      organizationId: ids.orgA,
      userId: ids.userA1,
      key: "skipped",
      route: "/long-copy",
      fingerprint: "a".repeat(64),
      commit: "handler",
      responseStatus: () => 200,
      run: async (_db, owned) => {
        owned?.skip();
        return { copyId: null };
      },
    });
  expect((await review()).unwrap()).toEqual({ copyId: null });
  expect(await receipt("skipped")).toEqual([]);
  expect((await review()).unwrap()).toEqual({ copyId: null });

  // A claim that is gone at the end takes the write with it.
  const lost = await request("lost", async () => {
    await scopedDb(
      async (tx) =>
        await tx.delete(receipts).where(eq(receipts.idempotencyKey, "lost")),
    );
  });
  expect(lost.unwrap()).toEqual(status(409, { copyId: null }));
  const copies = await scopedDb((tx) =>
    tx
      .select({ name: contacts.displayName })
      .from(contacts)
      .where(inArray(contacts.displayName, ["long", "lost", "refused"])),
  );
  expect(copies).toEqual([{ name: "long" }]);
});

test("a handler either completes its receipt or skips it", async () => {
  const { testDb, ids } = fixture;
  const scopedDb = createOrganizationScopedTestDb(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
  });
  const stateOf = async (key: string) => ({
    receipts: await scopedDb((tx) =>
      tx
        .select({ state: receipts.state })
        .from(receipts)
        .where(eq(receipts.idempotencyKey, key)),
    ),
    contacts: await scopedDb((tx) =>
      tx
        .select({ name: contacts.displayName })
        .from(contacts)
        .where(eq(contacts.displayName, key)),
    ),
  });
  const request = async (
    key: string,
    work: (
      receipt: HandlerRequestReceipt,
      store: () => Promise<void>,
    ) => Promise<void>,
  ) =>
    await runWithRequestReceipt({
      scopedDb,
      organizationId: ids.orgA,
      userId: ids.userA1,
      key,
      route: "/long-copy",
      fingerprint: "a".repeat(64),
      commit: "handler",
      responseStatus: () => 200,
      run: async (db, owned) => {
        const receipt = owned ?? panic("A keyed request owns a receipt");
        await work(receipt, async () => {
          await db(async (tx) => {
            await tx.insert(contacts).values({
              id: createSafeId<"contact">(),
              organizationId: ids.orgA,
              type: "person",
              displayName: key,
            });
            (await receipt.complete(tx, { name: key })).unwrap();
          });
        });
        return { name: key };
      },
    });

  expect(
    await rejectionOf(
      request("stored-then-skipped", async (receipt, store) => {
        await store();
        receipt.skip();
      }),
    ),
  ).toMatchObject({ message: "A request receipt is already completed" });
  // The write is there, so its key still answers a repeat.
  expect(await stateOf("stored-then-skipped")).toEqual({
    receipts: [{ state: "completed" }],
    contacts: [{ name: "stored-then-skipped" }],
  });

  expect(
    await rejectionOf(
      request("skipped-then-stored", async (receipt, store) => {
        receipt.skip();
        await store();
      }),
    ),
  ).toMatchObject({ message: "A request receipt is already skipped" });
  expect(await stateOf("skipped-then-stored")).toEqual({
    receipts: [],
    contacts: [],
  });
});

test.each([
  { by: "the route", route: 201, answer: { created: true } },
  { by: "the answer", route: 200, answer: status(201, { created: true }) },
])(
  "a handler's own receipt repeats the status set by $by",
  async ({ by, route, answer }) => {
    const { testDb, ids } = fixture;
    const send = async () =>
      await runWithRequestReceipt({
        scopedDb: createOrganizationScopedTestDb(testDb, {
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
        organizationId: ids.orgA,
        userId: ids.userA1,
        key: `status set by ${by}`,
        route: "/created",
        fingerprint: "a".repeat(64),
        commit: "handler",
        responseStatus: () => route,
        run: async (db, owned) => {
          await db(async (tx) => (await owned?.complete(tx, answer))?.unwrap());
          return answer;
        },
      });
    const first: unknown = (await send()).unwrap();
    expect(first).toEqual(answer);
    const repeated: unknown = (await send()).unwrap();
    if (!(repeated instanceof Response)) {
      return panic("The repeated request must answer from its receipt");
    }
    expect(repeated.status).toBe(201);
    expect(await repeated.json()).toEqual({ created: true });
    return undefined;
  },
);

test("HTTP monetary responses recheck current authority for fresh requests and stored receipts", async () => {
  const { testDb, ids } = fixture;
  const scopedDb = createOrganizationScopedTestDb(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
  });
  let billingAccess = true;
  let authorized = true;
  let redacted = false;
  let authorizations = 0;
  const reconciled: unknown[] = [];
  const createdIds: ReturnType<typeof createSafeId<"contact">>[] = [];
  const endpoint = createSafeRootHandler(
    {
      effect: "read",
      contract: "patch",
      permissions: { workspace: ["read"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "health_infra" },
      idempotency: { type: "replay" },
      moneyResponse: v.looseObject({ renamed: v.nullable(moneySchema) }),
    },
    async function* ({ safeDb }) {
      const id = createSafeId<"contact">();
      createdIds.push(id);
      yield* Result.await(
        safeDb(
          async (tx) =>
            await tx.insert(contacts).values({
              id,
              organizationId: ids.orgA,
              type: "person",
              displayName: "Response fixture",
            }),
        ),
      );
      return Result.ok(status(201, { renamed: redacted ? null : cents(123) }));
    },
    {
      reconcileWrite: async (_ctx, body) => {
        reconciled.push(body);
      },
      authorize: async () => {
        authorizations += 1;
        return authorized
          ? Result.ok(undefined)
          : Result.err(
              new HandlerError({
                status: 403,
                message: "Current membership required",
              }),
            );
      },
    },
  );
  await using server = serveForTest(
    createHttpApp({
      middleware: [],
      routes: routes({
        "/response-fixture": {
          POST: {
            access: "public",
            config: { effect: "write" },
            run: async ({ ctx }) =>
              await endpoint.handler(
                asTestRaw(
                  createTestHandlerContext({
                    audit: NO_AUDIT,
                    scopedDb,
                    safeDb: safeDbFromScoped(scopedDb),
                    memberRole: sessionMemberRole("member", billingAccess),
                    session: { activeOrganizationId: ids.orgA },
                    user: { id: ids.userA1 },
                    request: ctx.request,
                    set: ctx.set,
                    route: "/response-fixture",
                    body: {},
                    params: {},
                    query: {},
                  }),
                ),
              ),
          },
        },
      }),
    }),
  );
  const invoke = async (key: string) =>
    await server.fetch("https://example.test/response-fixture", {
      method: "POST",
      headers: { "Idempotency-Key": key },
    });
  const first = await invoke("money-allowed");
  expect(first.status).toBe(201);
  expect(await first.json()).toEqual({ renamed: 123 });
  expect(createdIds).toHaveLength(1);
  const replay = await invoke("money-allowed");
  expect(replay.status).toBe(201);
  expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
  expect(await replay.json()).toEqual({ renamed: 123 });
  expect(authorizations).toBe(2);
  expect(createdIds).toHaveLength(1);

  billingAccess = false;
  const deniedReplay = await invoke("money-allowed");
  expect(deniedReplay.status).toBe(403);
  expect(await deniedReplay.json()).toMatchObject({ message: "Forbidden" });
  expect(authorizations).toBe(3);
  expect(createdIds).toHaveLength(1);
  const deniedFresh = await invoke("money-denied");
  expect(deniedFresh.status).toBe(403);
  expect(await deniedFresh.json()).toMatchObject({ message: "Forbidden" });
  expect(authorizations).toBe(4);
  expect(createdIds).toHaveLength(2);
  expect(
    await scopedDb(
      async (tx) =>
        await tx
          .select({ id: contacts.id })
          .from(contacts)
          .where(inArray(contacts.id, createdIds)),
    ),
  ).toEqual(createdIds.slice(0, 1).map((id) => ({ id })));
  expect(
    await scopedDb(
      async (tx) =>
        await tx
          .select({ key: receipts.idempotencyKey })
          .from(receipts)
          .where(
            inArray(receipts.idempotencyKey, ["money-allowed", "money-denied"]),
          ),
    ),
  ).toEqual([{ key: "money-allowed" }]);

  authorized = false;
  billingAccess = true;
  const deniedAuthorization = await invoke("money-allowed");
  expect(deniedAuthorization.status).toBe(403);
  expect(await deniedAuthorization.json()).toMatchObject({
    message: "Current membership required",
  });
  expect(authorizations).toBe(5);
  expect(createdIds).toHaveLength(2);
  authorized = true;
  const retained = await invoke("money-allowed");
  expect(retained.headers.get("Idempotency-Replayed")).toBe("true");
  expect(await retained.json()).toEqual({ renamed: 123 });

  billingAccess = false;
  redacted = true;
  for (const attempt of ["fresh", "replay"]) {
    const answer = await invoke("money-redacted");
    expect(answer.status, attempt).toBe(201);
    expect(await answer.json()).toEqual({ renamed: null });
    expect(answer.headers.get("Idempotency-Replayed"), attempt).toBe(
      attempt === "replay" ? "true" : null,
    );
  }
  expect(createdIds).toHaveLength(3);
  expect(authorizations).toBe(8);
  expect(reconciled).toEqual([
    { renamed: 123 },
    { renamed: 123 },
    { renamed: 123 },
    { renamed: null },
    { renamed: null },
  ]);
  const unkeyed = await server.fetch("https://example.test/response-fixture", {
    method: "POST",
  });
  expect(unkeyed.status).toBe(201);
  expect(reconciled).toHaveLength(6);
  expect(reconciled.at(-1)).toEqual({ renamed: null });
  authorized = false;
  const refused = await server.fetch("https://example.test/response-fixture", {
    method: "POST",
  });
  expect(refused.status).toBe(403);
  expect(reconciled).toHaveLength(6);
});
