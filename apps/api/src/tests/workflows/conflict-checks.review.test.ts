import { setSystemTime } from "bun:test";
import * as v from "valibot";

import decide from "@/api/handlers/conflict-checks/review";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  CONFLICT_CHECK_MISSING,
  conflictCheckActors,
  conflictCheckFeatures,
} from "@/api/tests/helpers/conflict-check-workflow";
import { expectRefusals, rlsActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  decide,
  "a potential conflict is cleared once by an administrator with a note, never by the lawyer who ran the check, and never on an outdated reading",
  async (verify, fixture) => {
    const decisionChanged = {
      code: 409,
      response: {
        code: "conflict_check_decision_changed",
        message: "The check's decision changed since it was read",
        hint: "Read the check again and decide on what it now says.",
      },
    };
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const { target, kept, decision, events, view } =
      await conflictCheckActors(actors);
    const note = "The former client agreed in writing";
    const input = (by: keyof typeof people, expectedRevision = 0) =>
      request(decide, {
        by,
        features: conflictCheckFeatures,
        method: "POST",
        route: "/v1/conflict-checks/:checkId/decision",
        params: { checkId: target.id },
        body: v.parse(decide.config.body, {
          decision: "cleared",
          expectedDecision: "pending",
          expectedRevision,
          note,
        }),
      });
    const read = async () => ({
      // The lawyer who ran it opens the check again.
      target: await decision(target.id, "lawyer"),
      kept: await decision(kept.id, "lawyer"),
      events: await events(),
    });
    const open = {
      decision: "pending",
      decisionRevision: 0,
      decisionNote: null,
      consentReference: null,
      decidedBy: null,
    };
    const cleared = {
      ...open,
      decision: "cleared",
      decisionRevision: 1,
      decisionNote: note,
    };
    const decidedAt = "2026-12-01T09:00:00.000Z";
    await expectRefusals(decide, read, [
      { input: input("stranger"), refusal: CONFLICT_CHECK_MISSING },
      { input: input("owner", 1), refusal: decisionChanged },
    ]);
    setSystemTime(new Date(decidedAt));
    try {
      await verify({
        read,
        before: { target: open, kept: open, events: new Set() },
        refused: input("lawyer"),
        refusal: {
          code: 403,
          response: {
            code: "conflict_check_review_required",
            message:
              "Only a reviewer can clear a check that found a potential conflict or did not search every record",
            hint: "Ask an owner or administrator of the organization to record this decision.",
          },
        },
        retry: () => input("owner"),
        replay: decisionChanged,
        success: {
          ...view(target),
          ...cleared,
          decidedBy: { userId: people.owner.userId, name: "User A1" },
          decidedAt,
        },
        after: {
          target: { ...cleared, decidedBy: { userId: people.owner.userId } },
          kept: open,
          events: new Set([
            {
              userId: people.owner.userId,
              action: AUDIT_ACTION.REVIEW,
              resourceType: AUDIT_RESOURCE_TYPE.CONFLICT_CHECK,
              resourceId: target.id,
            },
          ]),
        },
      });
    } finally {
      setSystemTime();
    }
  },
);
