import { expect, test } from "bun:test";

import {
  WORK_OBLIGATION_STATUS,
  workObligations,
  workspaceMembers,
} from "@/api/db/schema";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import updateWorkObligation from "./update";

// Membership removal locks in this order too, and a stored result cannot show
// it. What an update stores is proven in transitions.integration.test.ts.
test("locks the delegated owner's membership before the obligation", async () => {
  const workspaceId = toSafeId<"workspace">(
    "0198fa3d-fc8d-7000-8000-000000000001",
  );
  const entityId = toSafeId<"entity">("0198fa3d-fc8d-7000-8000-000000000002");
  const actorUserId = toSafeId<"user">("0198fa3d-fc8d-7000-8000-000000000003");
  const previousOwnerUserId = toSafeId<"user">(
    "0198fa3d-fc8d-7000-8000-000000000004",
  );
  const nextOwnerUserId = toSafeId<"user">(
    "0198fa3d-fc8d-7000-8000-000000000005",
  );
  const lockOrder: unknown[] = [];

  const { safeDb, scopedDb } = createScopedDbMock(
    {
      execute: async () => [{ id: workspaceId }],
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: () => ({
              for: async () => {
                lockOrder.push(table);
                if (table === workspaceMembers) {
                  return [{ userId: nextOwnerUserId }];
                }
                return [
                  {
                    entityId,
                    workspaceId,
                    ownerUserId: previousOwnerUserId,
                    status: WORK_OBLIGATION_STATUS.ACTIVE,
                    acknowledgedAt: new Date("2026-08-01T00:00:00Z"),
                    acknowledgedByUserId: previousOwnerUserId,
                    type: "task",
                    workingTargetDate: null,
                    hardDeadlineDate: null,
                    sourceType: "manual",
                    sourceEntityId: null,
                    sourceDescription: null,
                  },
                ];
              },
            }),
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({ returning: async () => [{ entityId }] }),
        }),
      }),
      insert: () => ({ values: async () => undefined }),
    },
    { visibleResources: { entity: [entityId] } },
  );

  const result = await updateWorkObligation.handler(
    createTestHandlerContext<
      Parameters<typeof updateWorkObligation.handler>[0]
    >({
      audit: auditRecorderDouble(() => {}),
      body: { ownerUserId: nextOwnerUserId, reason: "Coverage handoff" },
      memberRole: sessionMemberRole("owner"),
      params: { workspaceId, entityId },
      route:
        "/v1/work-obligations/:workspaceId/:entityId" satisfies ApiRoutePath,
      safeDb,
      scopedDb,
      user: { id: actorUserId },
      workspaceId,
    }),
  );

  expect(result).toEqual({ success: true });
  expect(lockOrder).toEqual([workspaceMembers, workObligations]);
});
