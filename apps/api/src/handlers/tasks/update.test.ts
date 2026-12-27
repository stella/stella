import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { entities, searchProjectionRepairQueue } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import {
  updateTaskBodySchema,
  updateTaskHandler,
} from "@/api/lib/tasks/update-task";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

const TASK_FEATURES_DISABLED = {
  governedWorkflow: false,
  legalLists: false,
} as const;

test("clears a task name and queues the new title for search", async () => {
  const taskId = createSafeId<"entity">();
  const workspaceId = createSafeId<"workspace">();
  const userId = mintAuthProviderId<"user">();
  const updatedAt = new Date("2026-01-01T10:00:00.000Z");
  const writtenNames: unknown[] = [];
  const queuedTables: unknown[] = [];
  const { safeDb } = createScopedDbMock({
    select: () => ({
      from: (table: unknown) =>
        createSelectQueryMock(
          table === entities
            ? [{ id: taskId, name: "Prepare filing", updatedAt }]
            : [],
        ).from(),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        writtenNames.push(values["name"]);
        return {
          where: () => ({ returning: async () => [{ id: taskId }] }),
        };
      },
    }),
    insert: (table: unknown) => ({
      select: () => ({
        onConflictDoUpdate: async () => {
          queuedTables.push(table);
        },
      }),
    }),
  });

  const result = await withDeferredCommitEffects(
    async () =>
      await Result.gen(() =>
        updateTaskHandler({
          safeDb,
          workspaceId,
          userId,
          recordAuditEvent: async () => {},
          body: v.parse(updateTaskBodySchema, {
            taskId,
            name: "",
            expectedUpdatedAt: updatedAt.toISOString(),
          }),
          features: TASK_FEATURES_DISABLED,
        }),
      ),
    // The test transaction is a double, so there is no real queue to flush.
    () => false,
  );
  expect(result.isOk()).toBe(true);
  expect(writtenNames).toEqual([""]);
  expect(queuedTables).toEqual([searchProjectionRepairQueue]);
});

describe("updateTaskHandler feature compatibility", () => {
  test("rejects non-task item types while Legal Lists is disabled", async () => {
    const taskId = createSafeId<"entity">();
    const workspaceId = createSafeId<"workspace">();
    const userId = mintAuthProviderId<"user">();
    const { safeDb } = createScopedDbMock({
      update: () => {
        throw new Error("database should not be accessed");
      },
    });

    const result = await Result.gen(() =>
      updateTaskHandler({
        safeDb,
        workspaceId,
        userId,
        recordAuditEvent: async () => {},
        body: { taskId, listItemType: "fact" },
        features: TASK_FEATURES_DISABLED,
      }),
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject({
        status: 404,
        message: "Legal Lists are disabled",
      });
    }
  });

  test("permits the ordinary task item type while Legal Lists is disabled", async () => {
    const taskId = createSafeId<"entity">();
    const workspaceId = createSafeId<"workspace">();
    const userId = mintAuthProviderId<"user">();
    const { safeDb } = createScopedDbMock({
      execute: async () => [{ id: workspaceId }],
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: () => ({
              for: async () =>
                table === entities ? [{ listItemType: "task" }] : [],
            }),
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({ returning: async () => [{ id: taskId }] }),
        }),
      }),
    });

    const result = await Result.gen(() =>
      updateTaskHandler({
        safeDb,
        workspaceId,
        userId,
        recordAuditEvent: async () => {},
        body: { taskId, listItemType: "task" },
        features: TASK_FEATURES_DISABLED,
      }),
    );

    expect(Result.isOk(result)).toBe(true);
  });
});
