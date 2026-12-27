import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";

import update from "@/api/handlers/organization-settings/my-law-suggestions/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  lawMemberChange,
  withLawMember,
} from "@/api/tests/helpers/law-member-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "a member agrees that their own computer writes law suggestions, only on the answer they last read",
  async (verify, databaseUrl) => {
    await withLawMember(databaseUrl, async ({ context, read, state }) => {
      const agree = (revision: string | null) =>
        createTestHandlerContext<Parameters<typeof update.handler>[0]>({
          ...context,
          body: { answer: "agreed", revision },
        });
      const refusal = {
        code: 409,
        response: {
          code: API_VERSION_CONFLICT_ERROR_CODE,
          message: "Your law suggestions setting changed; reload and try again",
        },
      };
      await verify({
        read,
        before: { stored: [], events: [] },
        refused: agree("2098-02-01 06:00:00.000000+00"),
        refusal,
        retry: () => agree(null),
        // The first agreement moved the revision on.
        replay: refusal,
        storedSuccess: state,
        after: {
          stored: [{ answer: "agreed", stopped: "no" }],
          events: [lawMemberChange("agreed")],
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
