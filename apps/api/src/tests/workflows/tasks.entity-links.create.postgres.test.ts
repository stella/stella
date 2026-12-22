import { eq } from "drizzle-orm";
import * as v from "valibot";

import { entityLinks } from "@/api/db/schema";
import createEntityLink from "@/api/handlers/tasks/entity-links/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createEntityLink,
  "linking refuses a read-only task as target and preserves its existing document link on retry",
  async (verify, databaseUrl) => {
    await withTaskWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        scopedDb,
        writable,
        locked,
        documentId,
        read,
        before,
      }) => {
        await scopedDb(async (tx) => {
          await tx
            .delete(entityLinks)
            .where(eq(entityLinks.id, writable.link.id));
        });
        const input = (targetEntityId: SafeId<"entity">) =>
          createTestHandlerContext<
            Parameters<typeof createEntityLink.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/tasks/${workspaceId}/links`,
                {
                  method: "POST",
                },
              ),
              "/v1/tasks/:workspaceId/links",
            ),
            params: { workspaceId },
            query: {},
            body: v.parse(createEntityLink.config.body, {
              sourceEntityId: writable.task.id,
              targetEntityId,
            }),
          });
        await verify({
          read: async () => {
            const state = await read();
            return {
              ...state,
              links: new Set(
                [...state.links].map(({ id, ...pair }) =>
                  id === locked.link.id ? { ...pair, id } : pair,
                ),
              ),
            };
          },
          before: { ...before, links: new Set([locked.link]) },
          refused: input(locked.task.id),
          refusal: { code: 409, response: { message: "Task is read-only" } },
          retry: () => input(documentId),
          replay: "stored-response",
          success: { success: true },
          after: {
            ...before,
            links: new Set([
              locked.link,
              {
                sourceEntityId: writable.task.id,
                targetEntityId: documentId,
                linkType: "related",
              },
            ]),
            events: [
              {
                action: AUDIT_ACTION.UPDATE,
                resourceId: writable.task.id,
                userId,
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
