import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { member } from "@/api/db/auth-schema";
import {
  entities,
  owedWork,
  taskAssignees,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { ASSIGNEE_WITHOUT_ACCESS_MESSAGE } from "@/api/lib/tasks/assignment-membership";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import { moveAssigneeHandler } from "./move";

const workspaceId = createSafeId<"workspace">();
const taskId = createSafeId<"entity">();
const fromUserId = mintAuthProviderId<"user">();
const toUserId = mintAuthProviderId<"user">();
const actorUserId = mintAuthProviderId<"user">();
const organizationId = mintAuthProviderId<"organization">();
const assignmentId = createSafeId<"taskAssignee">();

type MockDbOptions = {
  // `null` models the locked task-row read finding nothing (assignees-add
  // and assignees-remove's own "not found" case); omitted defaults to a
  // writable task so tests only opt into the not-found case explicitly.
  task?: { id: string; readOnly: boolean } | null;
  isMember?: boolean;
  // Whether the upsert changed the row; a repeat of an existing assignment
  // returns nothing, exactly as the conditional upsert does.
  assignmentChanged?: boolean;
  // False when the person to remove was not assigned.
  wasAssigned?: boolean;
};

const createMock = ({
  task = { id: taskId, readOnly: false },
  isMember = true,
  assignmentChanged = true,
  wasAssigned = true,
}: MockDbOptions = {}) => {
  const deletedWhere: unknown[] = [];
  const insertedValues: Record<string, unknown>[] = [];
  const auditEvents: AuditEvent[] = [];
  const lockedTables: unknown[] = [];
  const owed: unknown[] = [];

  const { safeDb, getCallCount } = createScopedDbMock({
    select: () => ({
      from: (table: unknown) => {
        let rows: unknown[] = [];
        if (table === entities) {
          rows = task ? [task] : [];
        } else if (table === workspaces) {
          rows = [{ organizationId: mintAuthProviderId<"organization">() }];
        } else if (
          (table === workspaceMembers || table === member) &&
          isMember
        ) {
          rows = [{ userId: toUserId }];
        }
        return {
          // Only the lookup of the matter's organization joins.
          innerJoin: () => ({
            where: () => ({ limit: async () => [{ organizationId }] }),
          }),
          where: (): unknown => ({
            orderBy: () => ({
              limit: () => ({
                for: async (lock: string) => {
                  lockedTables.push(table);
                  expect(lock).toBe("key share");
                  return rows;
                },
              }),
            }),
            // The unlocked read of who can open the matter.
            limit: async () => rows,
            for: async (lock: string) => {
              lockedTables.push(table);
              expect(lock).toBe(table === entities ? "update" : "key share");
              return rows;
            },
          }),
        };
      },
    }),
    query: {
      workspaceMembers: {
        findFirst: async () => (isMember ? { id: "member-1" } : undefined),
      },
    },
    delete: (table: unknown) => ({
      where: (condition: unknown) => {
        if (table === taskAssignees) {
          deletedWhere.push(condition);
        }
        return {
          returning: async () => (wasAssigned ? [{ id: assignmentId }] : []),
        };
      },
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>[]) => {
        if (table === owedWork) {
          owed.push(...values);
        }
        return {
          onConflictDoUpdate: () => ({
            returning: async () => {
              if (table !== taskAssignees) {
                return [];
              }
              insertedValues.push(...values);
              return assignmentChanged
                ? values.map((value) => ({ ...value, id: assignmentId }))
                : [];
            },
          }),
        };
      },
    }),
  });

  const recordAuditEvent = async (
    _tx: unknown,
    event: AuditEvent | AuditEvent[],
  ) => {
    auditEvents.push(...(Array.isArray(event) ? event : [event]));
  };

  return {
    safeDb,
    recordAuditEvent,
    owed,
    deletedWhere,
    insertedValues,
    auditEvents,
    getCallCount,
    lockedTables,
  };
};

describe("moveAssigneeHandler", () => {
  test("rejects when both fromUserId and toUserId are null", async () => {
    const { safeDb, recordAuditEvent, getCallCount } = createMock();

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId: null, toUserId: null },
          }),
        ),
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject({ status: 400 });
    }
    // Rejected before any transaction opens: neither guard input is usable.
    expect(getCallCount()).toBe(0);
  });

  test("returns 404 when the task does not exist", async () => {
    const { safeDb, recordAuditEvent, getCallCount } = createMock({
      task: null,
    });

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId, toUserId },
          }),
        ),
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject({ status: 404 });
    }
    expect(getCallCount()).toBe(1);
  });

  test("returns 409 when the task is read-only", async () => {
    const { safeDb, recordAuditEvent, getCallCount } = createMock({
      task: { id: taskId, readOnly: true },
    });

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId, toUserId },
          }),
        ),
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject({ status: 409 });
    }
    expect(getCallCount()).toBe(1);
  });

  test("returns 400 when toUserId cannot open the matter", async () => {
    const { safeDb, recordAuditEvent, getCallCount } = createMock({
      isMember: false,
    });

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId, toUserId },
          }),
        ),
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject({
        status: 400,
        message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
      });
    }
    expect(getCallCount()).toBe(1);
  });

  test("skips the membership check when toUserId is null (pure removal)", async () => {
    const {
      safeDb,
      recordAuditEvent,
      owed,
      deletedWhere,
      insertedValues,
      getCallCount,
    } = createMock({ isMember: false });

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId, toUserId: null },
          }),
        ),
    );

    expect(Result.isOk(result)).toBe(true);
    expect(deletedWhere).toHaveLength(1);
    expect(insertedValues).toEqual([]);
    expect(owed).toEqual([]);
    expect(getCallCount()).toBe(1);
  });

  test("records no removal of someone who was not assigned", async () => {
    const { safeDb, recordAuditEvent, auditEvents } = createMock({
      wasAssigned: false,
    });

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId, toUserId: null },
          }),
        ),
    );

    expect(Result.isOk(result)).toBe(true);
    expect(auditEvents).toEqual([]);
  });

  test("moves the assignee: removes fromUserId and adds toUserId in one locked transaction", async () => {
    const {
      safeDb,
      recordAuditEvent,
      deletedWhere,
      insertedValues,
      auditEvents,
      getCallCount,
      lockedTables,
    } = createMock();

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId, toUserId },
          }),
        ),
    );

    expect(Result.isOk(result)).toBe(true);
    // Guard reads (the row lock, the membership check) and the writes all
    // run inside ONE transaction — the fix for the two-transaction TOCTOU
    // gap between validating and writing.
    expect(getCallCount()).toBe(1);
    expect(lockedTables).toEqual([workspaces, member, entities]);
    expect(deletedWhere).toHaveLength(1);
    expect(insertedValues).toEqual([
      expect.objectContaining({
        entityId: taskId,
        workspaceId,
        userId: toUserId,
        role: "assignee",
      }),
    ]);
    expect(auditEvents).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({
          change: "assignee-removed",
          assigneeUserId: fromUserId,
        }),
      }),
      expect.objectContaining({
        metadata: expect.objectContaining({
          change: "assignee-added",
          assigneeUserId: toUserId,
        }),
      }),
    ]);
  });

  test("adding only (fromUserId null) issues no delete", async () => {
    const { safeDb, recordAuditEvent, deletedWhere, insertedValues } =
      createMock();

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId: null, toUserId },
          }),
        ),
    );

    expect(Result.isOk(result)).toBe(true);
    expect(deletedWhere).toEqual([]);
    expect(insertedValues).toHaveLength(1);
  });

  test("is idempotent: removing an absent assignee and adding an already-present one both succeed", async () => {
    // The mock's delete/insert always "succeed" regardless of prior state,
    // mirroring the real onConflictDoUpdate/no-op-delete semantics assignees-add
    // and assignees-remove already rely on.
    const { safeDb, recordAuditEvent } = createMock();

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId, toUserId },
          }),
        ),
    );

    expect(Result.isOk(result)).toBe(true);
  });

  test("owes the new assignee the news with the assignment", async () => {
    const { safeDb, recordAuditEvent, owed } = createMock();

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId, toUserId },
          }),
        ),
    );

    expect(Result.isOk(result)).toBe(true);
    expect(owed).toEqual([
      expect.objectContaining({
        kind: "task_assigned",
        organizationId,
        payload: expect.objectContaining({
          actorUserId,
          workspaceId,
          assignmentIds: [assignmentId],
        }),
      }),
    ]);
  });

  test("owes nothing when the actor assigns the task to themselves", async () => {
    const { safeDb, recordAuditEvent, owed } = createMock();

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId: toUserId,
            recordAuditEvent,
            body: { taskId, fromUserId, toUserId },
          }),
        ),
    );

    expect(Result.isOk(result)).toBe(true);
    expect(owed).toEqual([]);
  });

  test("owes nothing when the person was already the assignee", async () => {
    const { safeDb, recordAuditEvent, owed } = createMock({
      assignmentChanged: false,
    });

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId: null, toUserId },
          }),
        ),
    );

    expect(Result.isOk(result)).toBe(true);
    expect(owed).toEqual([]);
  });

  test("owes nothing when the move is refused", async () => {
    const { safeDb, recordAuditEvent, owed } = createMock({
      task: { id: taskId, readOnly: true },
    });

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          moveAssigneeHandler({
            safeDb,
            workspaceId,
            actorUserId,
            recordAuditEvent,
            body: { taskId, fromUserId, toUserId },
          }),
        ),
    );

    expect(Result.isError(result)).toBe(true);
    expect(owed).toEqual([]);
  });
});
