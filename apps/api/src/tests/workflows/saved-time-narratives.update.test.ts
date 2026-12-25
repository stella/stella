import { setSystemTime } from "bun:test";
import * as v from "valibot";

import updateNarrative from "@/api/handlers/saved-time-narratives/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { billingActors, expectRefusals } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { savedNarratives } from "@/api/tests/helpers/saved-narrative-workflow";

testRlsWriteWorkflow(
  updateNarrative,
  "an intern rewords their own saved narrative and keeps its name, and neither a colleague's nor their own is open to anyone else",
  async (verify, fixture) => {
    const missing = {
      code: 404,
      response: { message: "Saved time narrative not found" },
    };
    const actors = await billingActors(fixture);
    const { people, request } = actors;
    const { own, colleague, createdAt, read } = await savedNarratives(actors);
    const narrative = "Call with the client about the deadline";
    const input = (by: keyof typeof people, id = own.id) =>
      request(updateNarrative, {
        by,
        method: "PATCH",
        route: "/v1/saved-time-narratives/:id",
        params: { id },
        body: v.parse(updateNarrative.config.body, { narrative }),
      });
    const updatedAt = "2026-12-01T09:00:00.000Z";
    await expectRefusals(updateNarrative, read, [
      { input: input("owner"), refusal: missing },
      { input: input("stranger"), refusal: missing },
    ]);
    setSystemTime(new Date(updatedAt));
    try {
      await verify({
        read,
        before: { own: [own], colleague: [colleague], events: new Set() },
        refused: input("intern", colleague.id),
        refusal: missing,
        retry: input("intern"),
        success: {
          ...own,
          narrative,
          createdAt: createdAt.toISOString(),
          updatedAt,
        },
        after: {
          own: [{ ...own, narrative }],
          colleague: [colleague],
          events: new Set([
            {
              userId: people.intern.userId,
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.SAVED_TIME_NARRATIVE,
              resourceId: own.id,
            },
          ]),
        },
      });
    } finally {
      setSystemTime();
    }
  },
);
