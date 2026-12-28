import { eq } from "drizzle-orm";
import * as v from "valibot";

import { entities } from "@/api/db/schema";
import clipSource from "@/api/handlers/entities/clip";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { SEARCH_PROJECTION_KIND } from "@/api/lib/search/projection-repair-queue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  clipSource,
  "a clipped source is stored as a link with its address, and an intern stores none",
  async (verify, fixture) => {
    const { testDb, ids } = fixture;
    const { context, trailOf, userId, workspaceId } = matterActor(fixture);
    const title = "Nález sp. zn. I. ÚS 1826/11";
    const metadata = {
      url: "https://nalus.usoud.cz/Search/GetText.aspx?sz=1-1826-11",
      citation: "I. ÚS 1826/11",
      jurisdiction: "CZ",
    };
    const input = (role: "intern" | "owner") =>
      createTestHandlerContext<Parameters<typeof clipSource.handler>[0]>({
        ...context({ method: "POST", route: "/v1/entities/:workspaceId/clip" }),
        memberRole: sessionMemberRole(role),
        params: { workspaceId },
        body: v.parse(clipSource.config.body, { title, ...metadata }),
      });
    await withLostCommitEffects(async () => {
      await verify({
        read: async () => {
          const saved = await testDb
            .select({
              id: entities.id,
              kind: entities.kind,
              workspaceId: entities.workspaceId,
              metadata: entities.metadata,
              createdBy: entities.createdBy,
            })
            .from(entities)
            .where(eq(entities.name, title));
          return { saved, ...(await trailOf(saved.map(({ id }) => id))) };
        },
        before: { saved: [], events: [], marks: [] },
        refused: input("intern"),
        refusal: {
          code: 403,
          response: { code: "forbidden", message: "Forbidden" },
        },
        retry: input("owner"),
        seededIds: [ids.entityA1],
        createdResponse: {
          idKey: "entityId",
          expected: (entityId) => ({ entityId }),
        },
        created: (id) => ({
          saved: [
            { id, kind: "link", workspaceId, metadata, createdBy: userId },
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
