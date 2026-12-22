import { deepStrictEqual } from "node:assert";

import updateList from "@/api/handlers/lists/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withListWrites } from "@/api/tests/helpers/list-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateList,
  "overlapping list renames record each committed name and leave the adjacent list intact",
  async (verify, databaseUrl) => {
    await withListWrites(
      databaseUrl,
      async ({
        read,
        actorUserId,
        context,
        pending,
        target,
        others,
        before,
      }) => {
        const first = "Diligence draft";
        const last = "Diligence final";
        const input = (
          body: { name: string; status?: string },
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof updateList.handler>[0]>({
            ...context("owner", compete),
            body: { id: target.id, ...body },
          });
        const event = {
          action: AUDIT_ACTION.UPDATE,
          resourceId: target.id,
          userId: actorUserId,
        };
        const success = { id: target.id };
        const after = {
          lists: new Set([{ ...target, name: last }, ...others]),
          events: [
            { ...event, changes: { name: { old: target.name, new: first } } },
            { ...event, changes: { name: { old: first, new: last } } },
          ],
        };
        await verify({
          read,
          before,
          refused: input({ name: first, status: "unknown" }),
          refusal: { code: 400, response: { message: "Invalid List status" } },
          retry: input(
            { name: first },
            async () => await updateList.handler(input({ name: last })),
          ),
          success,
          after,
        });
        deepStrictEqual(await Promise.all(pending), [success]);
        deepStrictEqual(
          await updateList.handler(input({ name: last })),
          success,
        );
        deepStrictEqual(await read(), after);
      },
      "rename",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
