import { ok } from "node:assert";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";

import list from "@/api/handlers/organization-settings/correspondence/allowed-senders/list";
import { encodePaginationCursor } from "@/api/lib/pagination";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { withAllowedSenderWorkflow } from "@/api/tests/helpers/allowed-sender-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { interceptSafeDb } from "@/api/tests/helpers/intercept-safe-db";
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
        const safeDb = interceptSafeDb(
          actor.safeDb,
          (run) => async (fn, retry) => {
            const result = await run(fn, retry);
            if (result.isOk()) {
              const page = structuredClone(result.value);
              ok(isRecord(page) && isUnknownArray(page["matterRows"]));
              // Senders sharing a matter tie on the only sort key.
              pages.push({ ...page, matterRows: new Set(page["matterRows"]) });
            }
            return result;
          },
        );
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

        const items = rows.map((row) => ({
          ...row,
          active: true,
          matterIds: Array.from(before.grants)
            .filter((grant) => grant.allowedSenderId === row.id)
            .map((grant) => grant.workspaceId)
            .toSorted(compareCodeUnit),
        }));
        await verify({
          read: async () => ({ stored: await read(), pages }),
          before: { stored: before, pages: [] },
          refused: input(encodePaginationCursor(["invalid"])),
          refusal: { code: 400, response: { message: "Invalid cursor" } },
          retry: input(),
          success: { items, limit: 3, nextCursor: null },
          after: {
            stored: before,
            pages: [{ rows, matterRows: before.grants }],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
