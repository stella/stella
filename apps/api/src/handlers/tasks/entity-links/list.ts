import { Result } from "better-result";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

const listEntityLinksParamsSchema = workspaceParams({
  taskId: resourceIdSchema("entity"),
});

const listEntityLinksQuerySchema = v.strictObject({
  cursor: v.optional(resourceIdSchema("entityLink")),
});

const listEntityLinks = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "List the links one task has, in both directions, each with the " +
      "entity at the other end and its kind. Change them with " +
      "tasks.entity-links.create and tasks.entity-links.delete. Pass " +
      "nextCursor back as cursor for the next page.",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "covered", by: "list_tasks" },
    access: "read",
    params: listEntityLinksParamsSchema,
    query: listEntityLinksQuerySchema,
  },
  async function* ({ workspaceId, params, query, safeDb }) {
    const loaded = yield* Result.await(
      safeDb(async (tx) => {
        const entity = await tx.query.entities.findFirst({
          where: {
            id: { eq: params.taskId },
            workspaceId: { eq: workspaceId },
            kind: { eq: "task" },
          },
          columns: { id: true },
        });
        if (!entity) {
          return null;
        }
        return await readCursorPage(
          (limit) =>
            tx.query.entityLinks.findMany({
              where: {
                workspaceId: { eq: workspaceId },
                OR: [
                  { sourceEntityId: { eq: params.taskId } },
                  { targetEntityId: { eq: params.taskId } },
                ],
                ...(query.cursor !== undefined && {
                  id: { gt: query.cursor },
                }),
              },
              with: {
                sourceEntity: {
                  columns: { id: true, name: true, kind: true },
                },
                targetEntity: {
                  columns: { id: true, name: true, kind: true },
                },
              },
              orderBy: { id: "asc" },
              limit,
            }),
          {
            limit: LIMITS.taskEntityLinksPerDirectionMax,
            cursorForItem: ({ id }) => id,
          },
        );
      }),
    );
    if (loaded === null) {
      return Result.err(
        new HandlerError({ status: 404, message: "Task not found" }),
      );
    }

    const links = [];
    for (const link of loaded.items) {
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

    return Result.ok({ items: links, nextCursor: loaded.nextCursor });
  },
);

export default listEntityLinks;
