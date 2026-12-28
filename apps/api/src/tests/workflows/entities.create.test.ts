import { eq } from "drizzle-orm";
import * as v from "valibot";

import { entities } from "@/api/db/schema";
import createEntity from "@/api/handlers/entities/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { SEARCH_PROJECTION_KIND } from "@/api/lib/search/projection-repair-queue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createEntity,
  "a folder is stored in its matter and owed to search, and a parent from another matter stores nothing",
  async (verify, fixture) => {
    const { testDb, ids } = fixture;
    const { context, trailOf, userId, workspaceId } = matterActor(fixture);
    const name = "Podání a přílohy";
    const input = (parentId: typeof ids.entityB1 | null) =>
      createTestHandlerContext<Parameters<typeof createEntity.handler>[0]>({
        ...context({ method: "POST", route: "/v1/entities/:workspaceId" }),
        params: { workspaceId },
        body: v.parse(createEntity.config.body, {
          kind: "folder",
          name: `  ${name}  `,
          parentId,
        }),
      });
    await withLostCommitEffects(async () => {
      await verify({
        read: async () => {
          const saved = await testDb
            .select({
              id: entities.id,
              kind: entities.kind,
              workspaceId: entities.workspaceId,
              parentId: entities.parentId,
              createdBy: entities.createdBy,
            })
            .from(entities)
            .where(eq(entities.name, name));
          return { saved, ...(await trailOf(saved.map(({ id }) => id))) };
        },
        before: { saved: [], events: [], marks: [] },
        refused: input(ids.entityB1),
        refusal: { code: 404, response: { message: "Not found" } },
        retry: () => input(null),
        replay: "stored-response",
        seededIds: [ids.entityA1, ids.entityB1],
        createdResponse: {
          idKey: "entityId",
          expected: (entityId) => ({ entityId }),
        },
        created: (id) => ({
          saved: [
            {
              id,
              kind: "folder",
              workspaceId,
              parentId: null,
              createdBy: userId,
            },
          ],
          events: [
            {
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
              resourceId: id,
            },
          ],
          marks: [{ kind: SEARCH_PROJECTION_KIND.entity, sourceId: id }],
        }),
      });
    });
  },
);
