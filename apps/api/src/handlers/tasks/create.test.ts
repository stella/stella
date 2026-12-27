import { Result } from "better-result";
import { describe, expect, mock, test } from "bun:test";
import * as v from "valibot";

import { member } from "@/api/db/auth-schema";
import {
  entities,
  entityVersions,
  owedWork,
  taskAssignees,
  workObligations,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  FEATURE_REGISTRY,
  LEGAL_LISTS_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createTaskEntityHandler } from "@/api/lib/tasks/create-task-entity";
import { entityVersionInsertResult } from "@/api/tests/helpers/entity-version-insert-mock";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";
import {
  createScopedDbMock,
  createSelectQueryMock,
  toSafeDbMock,
} from "@/api/tests/scoped-db-mock";

import { createTaskForFeatures } from "./create";

const TASK_FEATURES_ENABLED = {
  governedWorkflow: true,
  legalLists: true,
} as const;
const TASK_FEATURES_DISABLED = {
  governedWorkflow: false,
  legalLists: false,
} as const;
const createTaskHandler = createTaskForFeatures(TASK_FEATURES_ENABLED).handler;

type CreateTaskCtx = Parameters<typeof createTaskHandler>[0];

const workspaceId = toSafeId<"workspace">("ws_test123");
const userId = toSafeId<"user">("user_abc");
const sourceEntityId = toSafeId<"entity">(
  "11111111-1111-4111-8111-111111111248",
);
const assignmentId = toSafeId<"taskAssignee">(
  "22222222-2222-4222-8222-222222222248",
);

/** Mock scopedDb that throws if called (validates early return). */
const throwingScopedDb = () =>
  scopedDbDouble(
    mock(() => {
      throw new Error("scopedDb should not be called");
    }),
  );

/** Mock scopedDb that resolves successfully. */
const resolvingScopedDb = () => {
  const answer = mock(async () => ({ entityId: "fake" }));
  return { answer, scopedDb: scopedDbDouble(answer) };
};

const createHandlerContext = ({
  body,
  safeDb,
  scopedDb,
}: {
  body: CreateTaskCtx["body"];
  safeDb: CreateTaskCtx["safeDb"];
  scopedDb: CreateTaskCtx["scopedDb"];
}): CreateTaskCtx =>
  asTestRaw<CreateTaskCtx>({
    workspaceId,
    featureAccessSnapshot: createFeatureAccessSnapshot({
      organizationId: "org_test123",
      userId,
      decisions: new Map([
        [
          LEGAL_LISTS_FEATURE_ID,
          decideFeatureAccess({
            registry: FEATURE_REGISTRY,
            featureId: LEGAL_LISTS_FEATURE_ID,
            grants: {
              [LEGAL_LISTS_FEATURE_ID]: [
                { type: "organization", organizationId: "org_test123" },
              ],
            },
            organizationId: "org_test123",
            userId,
            membership: true,
            user: { email: "member@example.test", emailVerified: true },
          }),
        ],
      ]),
    }),
    user: { id: userId },
    session: {
      activeOrganizationId: toSafeId<"organization">("org_test123"),
    },
    memberRole: sessionMemberRole("owner"),
    body,
    request: new Request(`https://example.test/v1/tasks/${workspaceId}`, {
      method: "PUT",
    }),
    route: "/v1/tasks/:workspaceId" satisfies ApiRoutePath,
    safeDb,
    scopedDb,
  });

describe("createTaskHandler validation", () => {
  test("invalid status returns 400 before DB call", async () => {
    const scopedDb = throwingScopedDb();

    const result = await createTaskHandler(
      createHandlerContext({
        body: { name: "Test task", status: "bogus" },
        safeDb: toSafeDbMock(scopedDb),
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Invalid task status" },
    });
  });

  test("invalid priority returns 400 before DB call", async () => {
    const scopedDb = throwingScopedDb();

    const result = await createTaskHandler(
      createHandlerContext({
        body: { name: "Test task", priority: "critical" },
        safeDb: toSafeDbMock(scopedDb),
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Invalid task priority" },
    });
  });

  test("invalid list item type returns 400 before DB call", async () => {
    const scopedDb = throwingScopedDb();

    const result = await createTaskHandler(
      createHandlerContext({
        body: { name: "Test item", listItemType: "unknown" },
        safeDb: toSafeDbMock(scopedDb),
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Invalid list item type" },
    });
  });

  test("invalid status checked before invalid priority", async () => {
    const scopedDb = throwingScopedDb();

    const result = await createTaskHandler(
      createHandlerContext({
        body: {
          name: "Test task",
          status: "bogus",
          priority: "critical",
        },
        safeDb: toSafeDbMock(scopedDb),
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Invalid task status" },
    });
  });

  test("rejects a working target after the hard deadline before DB access", async () => {
    const scopedDb = throwingScopedDb();

    const result = await createTaskHandler(
      createHandlerContext({
        body: {
          name: "File response",
          workingTargetDate: "2026-09-11",
          hardDeadlineDate: "2026-09-10",
        },
        safeDb: toSafeDbMock(scopedDb),
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Working target cannot be after the hard deadline" },
    });
  });

  test("rejects workflow-only fields while Governed Workflow is disabled", async () => {
    const scopedDb = throwingScopedDb();

    const result = await Result.gen(() =>
      createTaskEntityHandler({
        safeDb: toSafeDbMock(scopedDb),
        workspaceId,
        userId,
        recordAuditEvent: async () => {},
        body: { name: "File response", ownerUserId: userId },
        features: TASK_FEATURES_DISABLED,
      }),
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject({
        status: 404,
        message: "Governed Workflow is disabled",
      });
    }
  });

  test("rejects List-only fields while Legal Lists is disabled", async () => {
    const scopedDb = throwingScopedDb();

    const result = await Result.gen(() =>
      createTaskEntityHandler({
        safeDb: toSafeDbMock(scopedDb),
        workspaceId,
        userId,
        recordAuditEvent: async () => {},
        body: { name: "Witness fact", listItemType: "fact" },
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

  test("stores an unnamed task and assigns its workspace-member creator", async () => {
    const assigneeRows: Record<string, unknown>[] = [];
    const storedNames: unknown[] = [];
    const owed: unknown[] = [];
    const { safeDb } = createScopedDbMock({
      execute: async () => [{ id: workspaceId }],
      $count: async () => 0,
      select: () => ({
        from: (table: unknown) =>
          table === workspaces
            ? createSelectQueryMock([{ organizationId: "org_test123" }]).from()
            : createSelectQueryMock(
                table === workspaceMembers || table === member
                  ? [{ userId }]
                  : [],
              ).from(),
      }),
      insert: (table: unknown) => ({
        values: (
          values: Record<string, unknown> | Record<string, unknown>[],
        ) => {
          if (table === taskAssignees) {
            assigneeRows.push(...(Array.isArray(values) ? values : [values]));
          }
          if (table === entities && !Array.isArray(values)) {
            storedNames.push(values["name"]);
          }
          if (table === owedWork) {
            owed.push(...[values].flat());
          }
          return table === entityVersions
            ? entityVersionInsertResult(values)
            : {
                onConflictDoUpdate: () => ({
                  returning: async () =>
                    (Array.isArray(values) ? values : [values]).map(
                      (value) => ({ ...value, id: assignmentId }),
                    ),
                }),
              };
        },
        select: () => ({ onConflictDoUpdate: async () => [] }),
      }),
      update: () => ({
        set: () => ({ where: async () => [] }),
      }),
    });

    const result = await Result.gen(() =>
      createTaskEntityHandler({
        safeDb,
        workspaceId,
        userId,
        recordAuditEvent: async () => {},
        body: v.parse(
          createTaskForFeatures(TASK_FEATURES_DISABLED).config.body,
          { name: "" },
        ),
        features: TASK_FEATURES_DISABLED,
      }),
    );

    expect(Result.isOk(result)).toBe(true);
    expect(storedNames).toEqual([""]);
    expect(assigneeRows).toEqual([
      expect.objectContaining({ userId, role: "assignee" }),
    ]);
    // Assigning yourself is not news.
    expect(owed).toEqual([]);
  });

  test("owes a colleague assigned at creation the news", async () => {
    const colleagueId = toSafeId<"user">("user_colleague");
    const owed: unknown[] = [];
    const { safeDb } = createScopedDbMock({
      execute: async () => [{ id: workspaceId }],
      $count: async () => 0,
      select: () => ({
        from: (table: unknown) =>
          table === workspaces
            ? createSelectQueryMock([{ organizationId: "org_test123" }]).from()
            : createSelectQueryMock(
                table === workspaceMembers || table === member
                  ? [{ userId }, { userId: colleagueId }]
                  : [],
              ).from(),
      }),
      insert: (table: unknown) => ({
        values: (
          values: Record<string, unknown> | Record<string, unknown>[],
        ) => {
          if (table === owedWork) {
            owed.push(...[values].flat());
          }
          return table === entityVersions
            ? entityVersionInsertResult(values)
            : {
                onConflictDoUpdate: () => ({
                  returning: async () =>
                    (Array.isArray(values) ? values : [values]).map(
                      (value) => ({ ...value, id: assignmentId }),
                    ),
                }),
              };
        },
        select: () => ({ onConflictDoUpdate: async () => [] }),
      }),
      update: () => ({
        set: () => ({ where: async () => [] }),
      }),
    });

    const result = await withLostCommitEffects(
      async () =>
        await Result.gen(() =>
          createTaskEntityHandler({
            safeDb,
            workspaceId,
            userId,
            recordAuditEvent: async () => {},
            body: {
              name: "Draft the reply",
              assigneeIds: [colleagueId, userId],
            },
            features: TASK_FEATURES_DISABLED,
          }),
        ),
    );

    if (!Result.isOk(result)) {
      expect.unreachable("the task was not created");
    }
    expect(owed).toEqual([
      expect.objectContaining({
        kind: "task_assigned",
        organizationId: "org_test123",
        payload: expect.objectContaining({
          actorUserId: userId,
          workspaceId,
          assignmentIds: [assignmentId],
        }),
      }),
    ]);
  });

  test("valid status and priority proceeds to DB call", async () => {
    const { answer, scopedDb } = resolvingScopedDb();

    await createTaskHandler(
      createHandlerContext({
        body: {
          name: "Test task",
          status: "in_progress",
          priority: "high",
        },
        safeDb: toSafeDbMock(scopedDb),
        scopedDb,
      }),
    );

    expect(answer).toHaveBeenCalledTimes(1);
  });

  test("defaults status to 'open' and priority to 'none'", async () => {
    const { answer, scopedDb } = resolvingScopedDb();

    await createTaskHandler(
      createHandlerContext({
        body: { name: "Test task" },
        safeDb: toSafeDbMock(scopedDb),
        scopedDb,
      }),
    );

    expect(answer).toHaveBeenCalledTimes(1);
  });

  test("creates unassigned work for an authorized caller without workspace membership", async () => {
    const obligationRows: Record<string, unknown>[] = [];
    const { safeDb } = createScopedDbMock({
      execute: async () => [{ id: workspaceId }],
      $count: async () => 0,
      select: () => ({
        from: (table: unknown) =>
          createSelectQueryMock(
            table === workspaces ? [{ organizationId: "org_test123" }] : [],
          ).from(),
      }),
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => {
          if (table === workObligations) {
            obligationRows.push(values);
          }
          return table === entityVersions
            ? entityVersionInsertResult(values)
            : undefined;
        },
        select: () => ({ onConflictDoUpdate: async () => [] }),
      }),
      update: () => ({
        set: () => ({
          where: async () => [],
        }),
      }),
    });

    const result = await Result.gen(() =>
      createTaskEntityHandler({
        safeDb,
        workspaceId,
        userId,
        recordAuditEvent: async () => {},
        body: { name: "Firm-admin task" },
        features: TASK_FEATURES_ENABLED,
        workObligationSource: {
          type: "document",
          entityId: sourceEntityId,
          description: "Inbox signal: filing deadline",
        },
      }),
    );

    expect(result).toMatchObject({ status: "ok" });
    expect(obligationRows).toEqual([
      expect.objectContaining({
        ownerUserId: null,
        sourceEntityId,
        sourceDescription: "Inbox signal: filing deadline",
        sourceType: "document",
        status: "unassigned",
      }),
    ]);
  });

  test("rejects governed fields on a row that cannot hold governed work", async () => {
    const scopedDb = throwingScopedDb();

    const result = await Result.gen(() =>
      createTaskEntityHandler({
        safeDb: toSafeDbMock(scopedDb),
        workspaceId,
        userId,
        recordAuditEvent: async () => {},
        body: {
          name: "Witness fact",
          listItemType: "fact",
          ownerUserId: userId,
        },
        features: TASK_FEATURES_ENABLED,
      }),
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject({
        status: 400,
        message: "A fact row cannot carry governed work",
      });
    }
  });

  test("a non-task List row is created without governed work", async () => {
    const obligationRows: Record<string, unknown>[] = [];
    const { safeDb } = createScopedDbMock({
      execute: async () => [{ id: workspaceId, enabled: true }],
      $count: async () => 0,
      select: () => ({
        from: (table: unknown) =>
          createSelectQueryMock(
            table === workspaces ? [{ organizationId: "org_test123" }] : [],
          ).from(),
      }),
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => {
          if (table === workObligations) {
            obligationRows.push(values);
          }
          return table === entityVersions
            ? entityVersionInsertResult(values)
            : undefined;
        },
        select: () => ({ onConflictDoUpdate: async () => [] }),
      }),
      update: () => ({
        set: () => ({ where: async () => [] }),
      }),
    });

    const result = await Result.gen(() =>
      createTaskEntityHandler({
        safeDb,
        workspaceId,
        userId,
        recordAuditEvent: async () => {},
        body: { name: "Witness fact", listItemType: "fact" },
        features: TASK_FEATURES_ENABLED,
      }),
    );

    expect(result).toMatchObject({ status: "ok" });
    expect(obligationRows).toEqual([]);
  });

  test("all valid TASK_STATUSES pass validation", async () => {
    const validStatuses = [
      "open",
      "in_progress",
      "in_review",
      "done",
      "cancelled",
    ];

    for (const taskStatus of validStatuses) {
      const { answer, scopedDb } = resolvingScopedDb();

      await createTaskHandler(
        createHandlerContext({
          body: { name: "Test task", status: taskStatus },
          safeDb: toSafeDbMock(scopedDb),
          scopedDb,
        }),
      );

      expect(answer).toHaveBeenCalledTimes(1);
    }
  });

  test("all valid ENTITY_PRIORITIES pass validation", async () => {
    const validPriorities = ["none", "urgent", "high", "medium", "low"];

    for (const priority of validPriorities) {
      const { answer, scopedDb } = resolvingScopedDb();

      await createTaskHandler(
        createHandlerContext({
          body: { name: "Test task", priority },
          safeDb: toSafeDbMock(scopedDb),
          scopedDb,
        }),
      );

      expect(answer).toHaveBeenCalledTimes(1);
    }
  });

  test("all supported List item types pass validation", async () => {
    const itemTypes = ["task", "fact", "issue", "requirement", "event"];

    for (const listItemType of itemTypes) {
      const { answer, scopedDb } = resolvingScopedDb();

      await createTaskHandler(
        createHandlerContext({
          body: { name: "Test item", listItemType },
          safeDb: toSafeDbMock(scopedDb),
          scopedDb,
        }),
      );

      expect(answer).toHaveBeenCalledTimes(1);
    }
  });
});
