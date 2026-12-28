import { deepStrictEqual } from "node:assert";

import createList from "@/api/handlers/lists/create";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withListWrites } from "@/api/tests/helpers/list-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createList,
  "after an intern is refused only one concurrent creation can take the last list slot",
  async (verify, databaseUrl) => {
    await withListWrites(
      databaseUrl,
      async ({ read, actorUserId, context, pending, lists, before }) => {
        const body = {
          name: "Completion",
          description: "Closing items",
          purpose: "requirements" as const,
        };
        const input = (
          role: "intern" | "owner",
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof createList.handler>[0]>({
            ...context(role, compete),
            body: { ...body },
          });
        const created = { ...body, status: "active" };
        await verify({
          read,
          before,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          replay: "stored-response",
          retry: () =>
            input(
              "owner",
              async () => await createList.handler(input("owner")),
            ),
          seededIds: lists.map(({ id }) => id),
          created: (id) => ({
            lists: new Set([
              ...lists,
              { ...created, id, createdBy: actorUserId },
            ]),
            events: [
              {
                action: AUDIT_ACTION.CREATE,
                resourceId: id,
                userId: actorUserId,
                changes: { created: { old: null, new: created } },
              },
            ],
          }),
        });
        const [competing] = await Promise.all(pending);
        deepStrictEqual(unwrapStatus(competing), {
          code: 400,
          value: { message: "Lists limit reached for this workspace" },
        });
      },
      "create",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
