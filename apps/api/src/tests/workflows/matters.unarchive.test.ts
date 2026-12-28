import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { workspaces } from "@/api/db/schema";
import readMatter from "@/api/handlers/workspaces/get";
import reopenMatter from "@/api/handlers/workspaces/unarchive";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { FORBIDDEN, rlsActors, shownBy } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  reopenMatter,
  "an archived matter is active again once for everyone on it while the other archived matter stays closed, and an intern cannot reopen it",
  async (verify, fixture) => {
    const { request, eventsAbout, people, ids, testDb } =
      await rlsActors(fixture);
    await testDb
      .update(workspaces)
      .set({ status: WORKSPACE_STATUS.archived })
      .where(inArray(workspaces.id, [ids.wsA1, ids.wsA2]));
    const input = (by: "intern" | "owner") =>
      request(reopenMatter, {
        by,
        matter: ids.wsA1,
        method: "POST",
        route: "/v1/workspaces/:workspaceId/unarchive",
        params: { workspaceId: ids.wsA1 },
      });
    const shownTo = async (by: "intern" | "owner") => {
      const { status } = await shownBy(
        readMatter,
        v.object({ status: v.string() }),
        request(readMatter, {
          by,
          matter: ids.wsA1,
          method: "GET",
          route: "/v1/workspaces/:workspaceId",
          params: { workspaceId: ids.wsA1 },
        }),
      );
      return status;
    };
    const { archived, active } = WORKSPACE_STATUS;
    const otherMatter = [{ status: archived }];
    await verify({
      read: async () => ({
        owner: await shownTo("owner"),
        intern: await shownTo("intern"),
        otherMatter: await testDb
          .select({ status: workspaces.status })
          .from(workspaces)
          .where(eq(workspaces.id, ids.wsA2)),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.WORKSPACE),
      }),
      before: {
        owner: archived,
        intern: archived,
        otherMatter,
        events: new Set(),
      },
      refused: input("intern"),
      refusal: FORBIDDEN,
      retry: () => input("owner"),
      replay: "same-success",
      success: { success: true },
      after: {
        owner: active,
        intern: active,
        otherMatter,
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
            resourceId: ids.wsA1,
          },
        ]),
      },
    });
  },
);
