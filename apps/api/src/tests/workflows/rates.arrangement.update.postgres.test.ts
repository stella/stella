import update from "@/api/handlers/rates/arrangement/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withArrangementWorkflow } from "@/api/tests/helpers/arrangement-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "only one first configuration can replace an empty matter arrangement",
  async (verify, databaseUrl) => {
    await withArrangementWorkflow(
      databaseUrl,
      async ({ read, input, workspaceId, userId }) => {
        const stale = {
          code: 409,
          response: {
            code: "billing_arrangement_stale",
            hint: "Call rates.arrangement.get, then retry rates.arrangement.update with its revision or 0 if arrangement is null.",
            message: "Billing arrangement changed; reload and try again",
          },
        };
        const saved = { mode: "hourly", currency: "EUR", revision: 1 };
        await verify({
          read,
          before: { configuration: { arrangement: null }, events: [] },
          refused: input(1),
          refusal: stale,
          retry: () => input(0),
          replay: stale,
          success: saved,
          after: {
            configuration: { arrangement: saved },
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: workspaceId, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
