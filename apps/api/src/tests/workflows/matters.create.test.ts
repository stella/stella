import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { workspaceMembers, workspaces } from "@/api/db/schema";
import createMatter from "@/api/handlers/workspaces/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { SEARCH_PROJECTION_KIND } from "@/api/lib/search/projection-repair-queue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { expectRefusals } from "@/api/tests/helpers/rls-actors";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createMatter,
  "a matter is created once for its client with its creator assigned, and an unknown client or a colleague of another firm creates none",
  async (verify, fixture) => {
    const { testDb, ids } = fixture;
    const { context, trailOf, organizationId, userId } = matterActor(fixture);
    const name = "Vymáhání pohledávky Lipová";
    const reference = "2026/0417";
    const input = (
      clientId: typeof ids.contactA,
      memberUserIds: (typeof userId)[] = [],
    ) =>
      createTestHandlerContext<Parameters<typeof createMatter.handler>[0]>({
        ...context({ method: "PUT", route: "/v1/workspaces" }),
        body: v.parse(createMatter.config.body, {
          name,
          reference,
          clientId,
          memberUserIds,
        }),
      });
    const read = async () => {
      const saved = await testDb
        .select({
          id: workspaces.id,
          reference: workspaces.reference,
          clientId: workspaces.clientId,
          member: workspaceMembers.userId,
        })
        .from(workspaces)
        .innerJoin(
          workspaceMembers,
          eq(workspaceMembers.workspaceId, workspaces.id),
        )
        .where(
          and(
            eq(workspaces.organizationId, organizationId),
            eq(workspaces.name, name),
          ),
        );
      return { saved, ...(await trailOf(saved.map(({ id }) => id))) };
    };
    await expectRefusals(createMatter, read, [
      {
        input: input(ids.contactA, [ids.userA2, ids.userB1]),
        refusal: {
          code: 400,
          response: {
            message: "Some users are not members of this organization",
          },
        },
      },
    ]);
    await withLostCommitEffects(async () => {
      await verify({
        read,
        before: { saved: [], events: [], marks: [] },
        refused: input(ids.contactB),
        refusal: { code: 404, response: { message: "Client not found" } },
        retry: () => input(ids.contactA),
        replay: "stored-response",
        seededIds: [ids.wsA1, ids.wsA2, ids.wsB1],
        created: (id) => ({
          saved: [{ id, reference, clientId: ids.contactA, member: userId }],
          events: [
            {
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
              resourceId: id,
            },
          ],
          marks: [{ kind: SEARCH_PROJECTION_KIND.workspace, sourceId: id }],
        }),
      });
    });
  },
);
