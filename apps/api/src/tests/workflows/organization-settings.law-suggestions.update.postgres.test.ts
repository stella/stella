import update from "@/api/handlers/organization-settings/law-suggestions/update";
import { ownAIKeyRequiredError } from "@/api/lib/ai-config-response";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLawSuggestionOwners } from "@/api/tests/helpers/law-suggestions-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "an administrator turns law suggestions on with the organization's own AI key, and is refused without one while members' computers are off",
  async (verify, databaseUrl) => {
    await withLawSuggestionOwners(
      databaseUrl,
      async ({ owner, read, organizationId, userId }) => {
        const turnOn = (which: "keyed" | "keyless") =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...owner(which),
            body: { enabled: true },
          });
        const { code, message, status } = ownAIKeyRequiredError();
        await verify({
          read,
          before: { keyed: false, keyless: false, events: [] },
          refused: turnOn("keyless"),
          refusal: { code: status, response: { code, message } },
          retry: () => turnOn("keyed"),
          replay: "same-success",
          success: { enabled: true },
          after: {
            keyed: true,
            keyless: false,
            events: [
              {
                userId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: organizationId,
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
