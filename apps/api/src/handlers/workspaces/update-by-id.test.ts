import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { TimerWorkspaceChange } from "@/api/lib/push/timer-activity-queue";
import { aggregateRecorder } from "@/api/tests/fixtures/aggregate-lock-order";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import updateWorkspace, { updateWorkspaceHandler } from "./update";

type UpdateWorkspaceCtx = Parameters<typeof updateWorkspace.handler>[0];

const createContext = ({
  body,
  safeDb,
  scopedDb,
}: {
  body: UpdateWorkspaceCtx["body"];
  safeDb: UpdateWorkspaceCtx["safeDb"];
  scopedDb: UpdateWorkspaceCtx["scopedDb"];
}): UpdateWorkspaceCtx =>
  asTestRaw<UpdateWorkspaceCtx>({
    body,
    safeDb,
    scopedDb,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    request: new Request("https://api.example.test/v1/workspaces/ws_test123"),
    route: "/v1/workspaces/:workspaceId" satisfies ApiRoutePath,
    session: {
      activeOrganizationId: toSafeId<"organization">("org_test123"),
    },
    user: { id: toSafeId<"user">("user_test123") },
    workspaceId: toSafeId<"workspace">("ws_test123"),
  });

/** The actor's current role and reach, read after the matter lock. */
const authoritySelect = {
  from: () => ({
    innerJoin: () => ({
      where: () => ({
        limit: async () => [
          {
            role: "owner",
            workspaceId: "ws_test123",
            workspaceStatus: "active",
          },
        ],
      }),
    }),
  }),
};

const readsAuthority = (fields: Record<string, unknown> | undefined) =>
  fields !== undefined && "role" in fields;

describe("updateWorkspace", () => {
  test("rejects client changes to contacts outside the active organization", async () => {
    const workspaceSelect = {
      from: () => ({
        where: async () => [
          {
            id: "ws_test123",
            name: "Workspace",
            clientId: "contact_existing",
            reference: null,
            billingReference: null,
            color: null,
          },
        ],
      }),
    };
    const clientSelect = {
      from: () => ({
        where: () => ({
          for: () => ({
            limit: async () => [],
          }),
        }),
      }),
    };
    let selectCount = 0;

    const { getCallCount, safeDb, scopedDb } = createScopedDbMock({
      execute: aggregateRecorder().tx.execute,
      select: (fields?: Record<string, unknown>) => {
        if (readsAuthority(fields)) {
          return authoritySelect;
        }
        selectCount++;
        return selectCount === 1 ? workspaceSelect : clientSelect;
      },
    });

    const result = await updateWorkspace.handler(
      createContext({
        body: {
          clientId: toSafeId<"contact">(Bun.randomUUIDv7()),
        },
        safeDb,
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 404,
      response: { message: "Client not found" },
    });
    expect(getCallCount()).toBe(1);
  });

  test("looks up the contact when attaching a client to a personal matter", async () => {
    const workspaceRow = {
      id: "ws_test123",
      name: "Workspace",
      clientId: null,
      reference: null,
      billingReference: null,
      color: null,
      leadUserId: null,
    };
    const { safeDb, scopedDb } = createScopedDbMock({
      execute: aggregateRecorder().tx.execute,
      select: (fields?: Record<string, unknown>) =>
        readsAuthority(fields)
          ? authoritySelect
          : {
              from: () => ({
                // oxlint-disable-next-line typescript/promise-function-async -- async would wrap the row promise and drop the locking chain the contact lookup uses
                where: () =>
                  Object.assign(Promise.resolve([workspaceRow]), {
                    for: () => ({ limit: async () => [] }),
                  }),
              }),
            },
    });

    const result = await updateWorkspace.handler(
      createContext({
        body: {
          clientId: toSafeId<"contact">(Bun.randomUUIDv7()),
        },
        safeDb,
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 404,
      response: { message: "Client not found" },
    });
  });

  test("schedules a Live Activity refresh when a matter is renamed", async () => {
    const workspaceRow = {
      id: "ws_test123",
      name: "Old Matter Name",
      clientId: null,
      reference: null,
      billingReference: null,
      billingNarrativeLanguage: null,
      color: null,
      documentNamingEnabled: false,
      leadUserId: null,
      storedVisibility: "organization" as const,
    };
    const { safeDb } = createScopedDbMock({
      execute: aggregateRecorder().tx.execute,
      select: (fields?: Record<string, unknown>) =>
        readsAuthority(fields)
          ? authoritySelect
          : {
              from: () => ({
                where: async () => [workspaceRow],
              }),
            },
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ id: workspaceRow.id }],
          }),
        }),
      }),
      insert: () => ({
        select: () => ({
          onConflictDoUpdate: async () => [],
        }),
      }),
    });

    const scheduled: TimerWorkspaceChange[] = [];
    const organizationId = toSafeId<"organization">("org_test123");
    const workspaceId = toSafeId<"workspace">("ws_test123");

    const result = await Result.gen(async function* () {
      return yield* updateWorkspaceHandler({
        actor: {
          userId: toSafeId<"user">("user_test123"),
          authority: sessionMemberRole("owner"),
        },
        safeDb,
        organizationId,
        workspaceId,
        recordAuditEvent: async () => {},
        body: { name: "Renamed Matter" },
        scheduleTimerActivityRefresh: (workspace) => {
          scheduled.push(workspace);
        },
      });
    });

    expect(result.isOk()).toBe(true);
    expect(scheduled).toEqual([{ organizationId, workspaceId }]);
  });

  test("does not schedule a Live Activity refresh when the matter name is unchanged", async () => {
    const workspaceRow = {
      id: "ws_test123",
      name: "Existing Matter",
      clientId: null,
      reference: null,
      billingReference: null,
      billingNarrativeLanguage: null,
      color: null,
      documentNamingEnabled: false,
      leadUserId: null,
      storedVisibility: "organization" as const,
    };
    const createDb = () =>
      createScopedDbMock({
        execute: aggregateRecorder().tx.execute,
        select: (fields?: Record<string, unknown>) =>
          readsAuthority(fields)
            ? authoritySelect
            : {
                from: () => ({
                  where: async () => [workspaceRow],
                }),
              },
        update: () => ({
          set: () => ({
            where: () => ({
              returning: async () => [{ id: workspaceRow.id }],
            }),
          }),
        }),
        insert: () => ({
          select: () => ({
            onConflictDoUpdate: async () => [],
          }),
        }),
      });

    const scheduled: TimerWorkspaceChange[] = [];
    const organizationId = toSafeId<"organization">("org_test123");
    const workspaceId = toSafeId<"workspace">("ws_test123");

    const colorOnly = await Result.gen(async function* () {
      return yield* updateWorkspaceHandler({
        actor: {
          userId: toSafeId<"user">("user_test123"),
          authority: sessionMemberRole("owner"),
        },
        safeDb: createDb().safeDb,
        organizationId,
        workspaceId,
        recordAuditEvent: async () => {},
        body: { color: "#123456" },
        scheduleTimerActivityRefresh: (workspace) => {
          scheduled.push(workspace);
        },
      });
    });

    const sameName = await Result.gen(async function* () {
      return yield* updateWorkspaceHandler({
        actor: {
          userId: toSafeId<"user">("user_test123"),
          authority: sessionMemberRole("owner"),
        },
        safeDb: createDb().safeDb,
        organizationId,
        workspaceId,
        recordAuditEvent: async () => {},
        body: { name: "Existing Matter" },
        scheduleTimerActivityRefresh: (workspace) => {
          scheduled.push(workspace);
        },
      });
    });

    expect(colorOnly.isOk()).toBe(true);
    expect(sameName.isOk()).toBe(true);
    expect(scheduled).toEqual([]);
  });
});
