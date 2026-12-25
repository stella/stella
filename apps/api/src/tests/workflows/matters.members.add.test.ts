import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { workspaceMembers } from "@/api/db/schema";
import addMember from "@/api/handlers/workspaces/members/add";
import listMembers from "@/api/handlers/workspaces/members/list";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  addMember,
  "a colleague joins one matter once and no other, and a person of another firm cannot join it",
  async (verify, fixture) => {
    const { request, eventsAbout, people, ids, testDb } =
      await rlsActors(fixture);
    const colleague = ids.userAdmin;
    const input = (
      by: keyof typeof people,
      userId: (typeof people)[typeof by]["userId"],
    ) =>
      request(addMember, {
        by,
        matter: ids.wsA1,
        method: "PUT",
        route: "/v1/workspaces/:workspaceId/members",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(addMember.config.body, { userId }),
      });
    const read = async () => {
      const members = await shownBy(
        listMembers,
        v.array(v.object({ id: v.string(), userId: v.string() })),
        request(listMembers, {
          by: "owner",
          matter: ids.wsA1,
          method: "GET",
          route: "/v1/workspaces/:workspaceId/members",
          params: { workspaceId: ids.wsA1 },
        }),
      );
      return {
        members: new Set(members),
        elsewhere: await testDb
          .select({ id: workspaceMembers.id })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, ids.wsA2),
              eq(workspaceMembers.userId, colleague),
            ),
          ),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.WORKSPACE),
      };
    };
    const present = { id: ids.memberA1wsA1, userId: people.owner.userId };
    await expectRefusals(addMember, read, [
      { input: input("intern", colleague), refusal: FORBIDDEN },
      {
        input: input("stranger", people.stranger.userId),
        refusal: { code: 404, response: { message: "Workspace not found" } },
      },
    ]);
    await verify({
      read,
      before: { members: new Set([present]), elsewhere: [], events: new Set() },
      refused: input("owner", people.stranger.userId),
      refusal: {
        code: 400,
        response: { message: "User is not a member of this organization" },
      },
      retry: () => input("owner", colleague),
      replay: "stored-response",
      seededIds: [ids.memberA1wsA1, ids.memberAdminOrg],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, userId: colleague }),
        readStoredTimestamps: async () => {
          const [row] = await testDb
            .select({ createdAt: workspaceMembers.createdAt })
            .from(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.workspaceId, ids.wsA1),
                eq(workspaceMembers.userId, colleague),
              ),
            );
          return row ?? panic("The colleague did not join");
        },
      },
      created: (id) => ({
        members: new Set([present, { id, userId: colleague }]),
        elsewhere: [],
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
            resourceId: ids.wsA1,
          },
        ]),
      }),
    });
    await expectRefusals(addMember, read, [
      {
        input: input("owner", colleague),
        refusal: {
          code: 409,
          response: { message: "User is already a member of this workspace" },
        },
      },
    ]);
  },
);
