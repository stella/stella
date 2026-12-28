import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";

import stop from "@/api/handlers/organization-settings/my-law-suggestions/stop/create";
import { agreeToLawSuggestions } from "@/api/lib/agent-skills/law-member-computers";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  lawMemberChange,
  withLawMember,
} from "@/api/tests/helpers/law-member-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  stop,
  "a member who agreed stops law suggestions on their computer until the next day, and one who did not is refused",
  async (verify, databaseUrl) => {
    await withLawMember(databaseUrl, async (fixture) => {
      const { context, otherContext, read, state } = fixture;
      const input = (of: typeof context) =>
        createTestHandlerContext<Parameters<typeof stop.handler>[0]>({ ...of });
      await context.scopedDb(async (tx) => {
        await agreeToLawSuggestions(tx, {
          member: {
            organizationId: context.session.activeOrganizationId,
            userId: context.user.id,
          },
          revision: null,
          now: new Date("2026-01-01T00:00:00Z"),
          recordAuditEvent: context.audit,
        });
      });
      await verify({
        read,
        before: {
          stored: [{ answer: "agreed", stopped: "no" }],
          events: [lawMemberChange("agreed")],
        },
        refused: input(otherContext),
        refusal: {
          code: 409,
          response: {
            code: API_VERSION_CONFLICT_ERROR_CODE,
            message:
              "Your law suggestions setting changed; reload and try again",
          },
        },
        retry: input(context),
        storedSuccess: state,
        after: {
          stored: [{ answer: "agreed", stopped: "until_next_day" }],
          events: [
            lawMemberChange("agreed"),
            lawMemberChange("stopped_for_today"),
          ],
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
