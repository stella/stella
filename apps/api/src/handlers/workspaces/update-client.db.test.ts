import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";

import type { SafeDb } from "@/api/db/safe-db";
import {
  searchProjectionRepairQueue,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { updateWorkspaceHandler } from "./update";
import type { UpdateWorkspaceHandlerProps } from "./update";

let testDb: TestDatabase;
let ids: TestIds;
let workspaceId: SafeId<"workspace">;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  workspaceId = toSafeId<"workspace">(Bun.randomUUIDv7());
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId: ids.orgA,
    clientId: ids.contactA,
    name: "Latest matter name",
    reference: "REF-STALE-CLIENT-UNDO",
    color: "blue",
  });
  // The updating member is assigned, so the update reaches the matter.
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId, userId: ids.userA1 });
}, 60_000);

afterAll(async () => {
  await releaseTestDb();
});

test("stale client preconditions preserve the latest assignment and skip side effects", async () => {
  const auditEvents: unknown[] = [];
  const safeDb = asTestRaw<SafeDb>(
    createSafeDb(testDb, [workspaceId], ids.orgA, ids.userA1),
  );
  const callUpdate = async (expectedClientId: string | null) =>
    await Result.gen(() =>
      updateWorkspaceHandler({
        actor: { userId: ids.userA1, authority: sessionMemberRole("member") },
        safeDb,
        organizationId: ids.orgA,
        workspaceId,
        recordAuditEvent: async (_tx, event) => {
          auditEvents.push(event);
        },
        body: {
          expectedClientId:
            expectedClientId === null
              ? null
              : toSafeId<"contact">(expectedClientId),
          clientId: ids.contactA2,
          name: "Stale undo name",
          color: "red",
        },
      }),
    );

  const queueBefore = await testDb
    .select()
    .from(searchProjectionRepairQueue)
    .where(
      and(
        eq(searchProjectionRepairQueue.kind, "workspace"),
        eq(searchProjectionRepairQueue.sourceId, workspaceId),
      ),
    );

  for (const expectedClientId of [ids.contactA2, null]) {
    const result = await callUpdate(expectedClientId);
    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      panic("A stale expected client assignment must conflict");
    }
    expect(result.error).toMatchObject({
      status: 409,
      code: API_VERSION_CONFLICT_ERROR_CODE,
    });
  }

  const workspaceRows = await testDb
    .select({
      clientId: workspaces.clientId,
      name: workspaces.name,
      color: workspaces.color,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  const workspace = workspaceRows.at(0);
  const queueAfter = await testDb
    .select()
    .from(searchProjectionRepairQueue)
    .where(
      and(
        eq(searchProjectionRepairQueue.kind, "workspace"),
        eq(searchProjectionRepairQueue.sourceId, workspaceId),
      ),
    );

  expect(workspace).toEqual({
    clientId: ids.contactA,
    name: "Latest matter name",
    color: "blue",
  });
  expect(auditEvents).toEqual([]);
  expect(queueAfter).toEqual(queueBefore);
});

test("a body without writable fields leaves the matter unchanged", async () => {
  const auditEvents: unknown[] = [];
  const safeDb = asTestRaw<SafeDb>(
    createSafeDb(testDb, [workspaceId], ids.orgA, ids.userA1),
  );
  const readWorkspace = async () =>
    await testDb
      .select({
        clientId: workspaces.clientId,
        name: workspaces.name,
        color: workspaces.color,
      })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
  const before = await readWorkspace();

  const callUpdate = async (body: { expectedClientId?: SafeId<"contact"> }) =>
    await Result.gen(() =>
      updateWorkspaceHandler({
        actor: { userId: ids.userA1, authority: sessionMemberRole("member") },
        safeDb,
        organizationId: ids.orgA,
        workspaceId,
        recordAuditEvent: async (_tx, event) => {
          auditEvents.push(event);
        },
        body,
      }),
    );

  expect((await callUpdate({})).isOk()).toBe(true);
  expect((await callUpdate({ expectedClientId: ids.contactA })).isOk()).toBe(
    true,
  );

  expect(await readWorkspace()).toEqual(before);
  expect(auditEvents).toEqual([]);
});

const updateAs = async (body: UpdateWorkspaceHandlerProps["body"]) => {
  const refreshed: unknown[] = [];
  const result = await Result.gen(() =>
    updateWorkspaceHandler({
      actor: { userId: ids.userA1, authority: sessionMemberRole("member") },
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(testDb, [workspaceId], ids.orgA, ids.userA1),
      ),
      organizationId: ids.orgA,
      workspaceId,
      recordAuditEvent: async () => {},
      body,
      scheduleTimerActivityRefresh: (workspace) => {
        refreshed.push(workspace);
      },
    }),
  );
  return { result, refreshed };
};

test.each([
  { matter: "a client matter", client: "own" },
  { matter: "a personal matter", client: "none" },
])(
  "$matter refuses another organization's contact as its client",
  async ({ client }) => {
    const clientId = client === "own" ? ids.contactA : null;
    const thisMatter = eq(workspaces.id, workspaceId);
    await testDb.update(workspaces).set({ clientId }).where(thisMatter);
    try {
      const { result } = await updateAs({ clientId: ids.contactB });
      expect(result.isErr() ? result.error : null).toMatchObject({
        status: 404,
        message: "Client not found",
      });
      expect(
        await testDb
          .select({ clientId: workspaces.clientId })
          .from(workspaces)
          .where(thisMatter),
      ).toEqual([{ clientId }]);
    } finally {
      await testDb
        .update(workspaces)
        .set({ clientId: ids.contactA })
        .where(thisMatter);
    }
  },
);

test("only a new name refreshes the running timers that show it", async () => {
  const name = "Latest matter name";
  const thisMatter = eq(workspaces.id, workspaceId);
  try {
    for (const body of [{ color: "green" }, { name }]) {
      const { result, refreshed } = await updateAs(body);
      expect(result.isOk()).toBe(true);
      expect(refreshed).toEqual([]);
    }
    expect(
      await testDb
        .select({ color: workspaces.color })
        .from(workspaces)
        .where(thisMatter),
    ).toEqual([{ color: "green" }]);
    const renamed = await updateAs({ name: "Renamed matter" });
    expect(renamed.result.isOk()).toBe(true);
    expect(renamed.refreshed).toEqual([
      { organizationId: ids.orgA, workspaceId },
    ]);
  } finally {
    await testDb
      .update(workspaces)
      .set({ name, color: "blue" })
      .where(thisMatter);
  }
});
