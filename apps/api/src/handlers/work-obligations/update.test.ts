import { expect, test } from "bun:test";

import { member } from "@/api/db/auth-schema";
import {
  WORK_OBLIGATION_STATUS,
  workObligations,
  workspaceMembers,
  workspaces,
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

  const rowsOf = (table: unknown): unknown[] => {
    switch (table) {
      case workspaces:
        return [{ organizationId: "organization-1" }];
      case member:
      case workspaceMembers:
        return [{ userId: nextOwnerUserId }];
      default:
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
    }
  };

  const { safeDb, scopedDb } = createScopedDbMock(
    {
      execute: async () => [{ id: workspaceId }],
      select: () => ({
        from: (table: unknown) => {
          const rows = rowsOf(table);
          const lock = async () => {
            lockOrder.push(table);
            return rows;
          };
          // Awaited as it is, a limited read takes no lock.
          // oxlint-disable-next-line typescript/promise-function-async -- a query builder is awaited or chained, an async function could not be chained
          const limit = () =>
            Object.assign(Promise.resolve(rows), { for: lock });
          return {
            where: () => ({ for: lock, limit, orderBy: () => ({ limit }) }),
          };
        },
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
  expect(lockOrder).toEqual([
    workspaces,
    member,
    workspaceMembers,
    workObligations,
  ]);
});
