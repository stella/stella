import updateBillingCode from "@/api/handlers/billing-codes/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withBillingCodeWorkflow } from "@/api/tests/helpers/billing-code-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateBillingCode,
  "a duplicate activity code refuses the entire change and a unique replacement preserves recorded time",
  async (verify, databaseUrl) => {
    await withBillingCodeWorkflow(
      databaseUrl,
      async ({
        context,
        read,
        activityId,
        userId,
        before,
        activity,
        addActivity,
      }) => {
        const { id, sibling } = await addActivity();
        const codes = { ...before.codes, [id]: sibling };
        const change = { label: "Prior research", active: false };
        const input = (code: string) =>
          createTestHandlerContext<
            Parameters<typeof updateBillingCode.handler>[0]
          >({
            ...context("PATCH", "owner"),
            body: { id: activityId, code, ...change },
          });
        await verify({
          read,
          before: { ...before, codes },
          refused: input(sibling.code),
          refusal: {
            code: 409,
            response: {
              code: "billing_code_exists",
              message: "A billing code with this code already exists",
            },
          },
          retry: () => input("A3"),
          replay: "same-success",
          success: { id: activityId },
          after: {
            codes: {
              ...codes,
              [activityId]: { ...activity, code: "A3", ...change },
            },
            entries: before.entries,
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: activityId, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
