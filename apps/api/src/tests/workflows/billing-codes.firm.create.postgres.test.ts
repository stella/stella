import createCode from "@/api/handlers/billing-codes/firm/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import {
  duplicateBillingCode,
  withFirmCodes,
} from "@/api/tests/helpers/billing-code-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createCode,
  "a firm code can reuse an activity literal for a task without changing the matter code",
  async (verify, databaseUrl) => {
    await withFirmCodes(
      databaseUrl,
      async ({ context, userId, read, firm, matter }) => {
        const task = {
          type: "task",
          code: firm.code,
          label: "Review task",
        } as const;
        const input = (type: "task" | "activity") =>
          createTestHandlerContext<Parameters<typeof createCode.handler>[0]>({
            ...context("PUT", "owner"),
            body: { ...task, type },
          });
        const codes = new Set([matter, firm]);
        await verify({
          read,
          before: { codes, events: [] },
          refused: input(firm.type),
          refusal: duplicateBillingCode,
          retry: () => input(task.type),
          replay: "stored-response",
          seededIds: Array.from(codes, (code) => code.id),
          created: (id) => ({
            codes: new Set([
              ...codes,
              { ...task, id, workspaceId: null, active: true, sortOrder: 0 },
            ]),
            events: [{ action: AUDIT_ACTION.CREATE, resourceId: id, userId }],
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
