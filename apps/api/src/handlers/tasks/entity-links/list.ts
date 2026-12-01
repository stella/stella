import { Result } from "better-result";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

const listEntityLinksParamsSchema = workspaceParams({
  taskId: resourceIdSchema("entity"),
});

const listEntityLinks = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "List every link one task has, in both directions, each with the " +
      "entity at the other end and its kind. Change them with " +
      "tasks.entity-links.create and tasks.entity-links.delete.",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "covered", by: "list_tasks" },
    access: "read",
    params: listEntityLinksParamsSchema,
  },
  async function* ({ workspaceId, params, safeDb }) {
    const entity = yield* Result.await(
      safeDb((tx) =>
        tx.query.entities.findFirst({
          where: {
            id: { eq: params.taskId },
            workspaceId: { eq: workspaceId },
            kind: { eq: "task" },
          },
          columns: { id: true },
        }),
      ),
    );
    if (!entity) {
      return Result.err(
        new HandlerError({ status: 404, message: "Task not found" }),
      );
    }

    const [asSource, asTarget] = yield* Result.await(
      safeDb(
        async (tx) =>
          await Promise.all([
            tx.query.entityLinks.findMany({
              where: {
                workspaceId: { eq: workspaceId },
                sourceEntityId: { eq: params.taskId },
              },
              with: {
                sourceEntity: {
                  columns: { id: true, name: true, kind: true },
                },
                targetEntity: {
                  columns: { id: true, name: true, kind: true },
                },
              },
              limit: LIMITS.taskEntityLinksPerDirectionMax,
            }),
            tx.query.entityLinks.findMany({
              where: {
                workspaceId: { eq: workspaceId },
                targetEntityId: { eq: params.taskId },
              },
              with: {
                sourceEntity: {
                  columns: { id: true, name: true, kind: true },
                },
                targetEntity: {
                  columns: { id: true, name: true, kind: true },
                },
              },
              limit: LIMITS.taskEntityLinksPerDirectionMax,
            }),
          ]),
      ),
    );

    const links = [];
    for (const link of [...asSource, ...asTarget]) {
      links.push({
        ...link,
        sourceEntity:
          link.sourceEntity === null
            ? null
            : {
                ...link.sourceEntity,
                resource: resourceRef({
                  type: RESOURCE_TYPE.ENTITY,
                  id: link.sourceEntity.id,
                }),
              },
        targetEntity:
          link.targetEntity === null
            ? null
            : {
                ...link.targetEntity,
                resource: resourceRef({
                  type: RESOURCE_TYPE.ENTITY,
                  id: link.targetEntity.id,
                }),
              },
      });
    }

    return Result.ok(links);
  },
);

export default listEntityLinks;
