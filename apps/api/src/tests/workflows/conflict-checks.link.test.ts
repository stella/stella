import { eq } from "drizzle-orm";

import { conflictChecks } from "@/api/db/schema";
import linkCheck from "@/api/handlers/conflict-checks/link";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  CONFLICT_CHECK_MISSING,
  conflictCheckActors,
  conflictCheckFeatures,
} from "@/api/tests/helpers/conflict-check-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  linkCheck,
  "a conflict check joins the matter it was run for, linking it again records nothing new, a matter of another firm cannot take it, and a lawyer cannot link a check a colleague ran",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids, testDb } = actors;
    const { target, kept, listed, events, view } =
      await conflictCheckActors(actors);
    await testDb
      .update(conflictChecks)
      .set({ runBy: people.owner.userId })
      .where(eq(conflictChecks.id, kept.id));
    const input = (
      by: keyof typeof people,
      workspaceId = ids.wsA1,
      checkId = target.id,
    ) =>
      request(linkCheck, {
        by,
        features: conflictCheckFeatures,
        method: "PUT",
        route: "/v1/conflict-checks/:checkId/matter/:workspaceId",
        params: { checkId, workspaceId },
      });
    const read = async () => ({
      checks: await listed(),
      events: await events(),
    });
    const seen = (check: typeof target) => ({ ...check, workspaceId: null });
    await expectRefusals(linkCheck, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger", ids.wsB1), refusal: CONFLICT_CHECK_MISSING },
      {
        input: input("lawyer", ids.wsA1, kept.id),
        refusal: CONFLICT_CHECK_MISSING,
      },
    ]);
    await verify({
      read,
      before: {
        checks: new Set([seen(target), seen(kept)]),
        events: new Set(),
      },
      refused: input("owner", ids.wsB1),
      refusal: {
        code: 404,
        response: { code: "not_found", message: "Matter not found" },
      },
      retry: () => input("owner"),
      replay: "same-success",
      success: { ...view(target), workspaceId: ids.wsA1 },
      after: {
        checks: new Set([{ ...target, workspaceId: ids.wsA1 }, seen(kept)]),
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.CONFLICT_CHECK,
            resourceId: target.id,
          },
        ]),
      },
    });
  },
);
