import { eq } from "drizzle-orm";
import * as v from "valibot";

import { entities } from "@/api/db/schema";
import createEntity from "@/api/handlers/entities/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { SEARCH_PROJECTION_KIND } from "@/api/lib/search/projection-repair-queue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { withPostgresActor } from "@/api/tests/helpers/postgres-actor-workflow";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createEntity,
  "a folder sent twice is stored once, and one below an unknown folder is refused",
  async (verify, databaseUrl) => {
    await withPostgresActor(databaseUrl, async (fixture) => {
      const { testDb } = fixture;
      const { context, trailOf, userId, workspaceId } = matterActor(fixture);
      const name = "Podání a přílohy";
      const input = (parentId: SafeId<"entity"> | null) =>
        createTestHandlerContext<Parameters<typeof createEntity.handler>[0]>({
          ...context({ method: "PUT", route: "/v1/entities/:workspaceId" }),
          params: { workspaceId },
          body: v.parse(createEntity.config.body, {
            kind: "folder",
            name,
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
          refused: input(createSafeId<"entity">()),
          refusal: { code: 404, response: { message: "Not found" } },
          retry: () => input(null),
          replay: "stored-response",
          seededIds: [],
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
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
