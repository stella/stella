import { ok } from "node:assert";

import updateCode from "@/api/handlers/billing-codes/firm/update";
import listCodes from "@/api/handlers/billing-codes/list";
import { isHttpStatusResponse } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withFirmCodes } from "@/api/tests/helpers/billing-code-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateCode,
  "retiring a firm code leaves the matching matter code available and records one change across retries",
  async (verify, databaseUrl) => {
    await withFirmCodes(
      databaseUrl,
      async ({ context, matterContext, userId, read, firm, matter }) => {
        const change = { label: "Retired review", active: false, sortOrder: 7 };
        const input = (id: typeof firm.id) =>
          createTestHandlerContext<Parameters<typeof updateCode.handler>[0]>({
            ...context("PATCH", "owner"),
            body: { id, ...change },
          });
        const snapshot = async () => {
          const page = await listCodes.handler(
            createTestHandlerContext<Parameters<typeof listCodes.handler>[0]>({
              ...matterContext("GET", "member"),
              query: { type: "activity", active: true },
            }),
          );
          ok(!isHttpStatusResponse(page));
          return {
            ...(await read()),
            offered: new Set(page.items.map(({ id }) => id)),
            nextCursor: page.nextCursor,
          };
        };
        await verify({
          read: snapshot,
          before: {
            codes: new Set([matter, firm]),
            events: [],
            offered: new Set([matter.id, firm.id]),
            nextCursor: null,
          },
          refused: input(matter.id),
          refusal: {
            code: 404,
            response: {
              code: "billing_code_not_found",
              message: "Billing code not found",
            },
          },
          retry: () => input(firm.id),
          replay: "same-success",
          success: { id: firm.id },
          after: {
            codes: new Set([matter, { ...firm, ...change }]),
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: firm.id, userId },
            ],
            offered: new Set([matter.id]),
            nextCursor: null,
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
