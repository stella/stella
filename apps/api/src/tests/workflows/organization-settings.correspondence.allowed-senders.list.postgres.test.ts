import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";

import list from "@/api/handlers/organization-settings/correspondence/allowed-senders/list";
import { encodePaginationCursor } from "@/api/lib/pagination";
import { withAllowedSenderWorkflow } from "@/api/tests/helpers/allowed-sender-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  list,
  "an owner can recover from an invalid cursor and see the shared mailboxes with their exact matter grants",
  async (verify, databaseUrl) => {
    await withAllowedSenderWorkflow(
      databaseUrl,
      async ({ context, read, before }) => {
        const actor = context();
        // Listing has no durable mutation. Observe the page loaded from storage
        // before projection, and independently recheck permissions and grants.
        const pages: unknown[] = [];
        const safeDb: typeof actor.safeDb = async (run, retry) => {
          const result = await actor.safeDb(run, retry);
          if (result.isOk()) {
            pages.push(structuredClone(result.value));
          }
          return result;
        };
        const input = (cursor?: string) =>
          createTestHandlerContext<Parameters<typeof list.handler>[0]>({
            ...actor,
            safeDb,
            query: v.parse(list.config.query, { cursor, limit: "3" }),
          });
        const rows = Array.from(
          before.approvals,
          ({ id, address, scope, approvedAt, approvedBy }) => ({
            id,
            address,
            scope,
            approvedAt,
            approvedBy,
            revokedAt: null,
          }),
        ).toSorted((a, b) => compareCodeUnit(a.id, b.id));
        const matterRows = Array.from(before.grants).toSorted((a, b) =>
          compareCodeUnit(a.workspaceId, b.workspaceId),
        );
        const items = rows.map((row) => ({
          ...row,
          active: true,
          matterIds: matterRows
            .filter((grant) => grant.allowedSenderId === row.id)
            .map((grant) => grant.workspaceId),
        }));
        await verify({
          read: async () => ({ stored: await read(), pages }),
          before: { stored: before, pages: [] },
          refused: input(encodePaginationCursor(["invalid"])),
          refusal: { code: 400, response: { message: "Invalid cursor" } },
          retry: input(),
          success: { items, limit: 3, nextCursor: null },
          after: { stored: before, pages: [{ rows, matterRows }] },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
