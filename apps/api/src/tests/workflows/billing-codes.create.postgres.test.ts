import createCode from "@/api/handlers/billing-codes/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import {
  duplicateBillingCode,
  withBillingCodeWorkflow,
} from "@/api/tests/helpers/billing-code-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createCode,
  "a corrected matter activity code preserves existing time entries and code assignments",
  async (verify, databaseUrl) => {
    await withBillingCodeWorkflow(
      databaseUrl,
      async ({ context, userId, read, before, activity }) => {
        const next = {
          ...activity,
          code: "A2",
          label: "Drafting",
          active: false,
        };
        const input = (code: string) =>
          createTestHandlerContext<Parameters<typeof createCode.handler>[0]>({
            ...context("PUT", "owner"),
            body: { ...next, code },
          });
        await verify({
          read,
          before,
          refused: input(activity.code),
          refusal: duplicateBillingCode,
          retry: () => input(next.code),
          replay: "stored-response",
          seededIds: Object.keys(before.codes),
          created: (id) => ({
            ...before,
            codes: { ...before.codes, [id]: next },
            events: [{ action: AUDIT_ACTION.CREATE, resourceId: id, userId }],
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
