import * as v from "valibot";

import releaseHold from "@/api/handlers/workspaces/legal-holds/release";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  HOLD_TARGET_MISSING,
  legalHoldActors,
} from "@/api/tests/helpers/legal-hold-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  releaseHold,
  "releasing the hold on a matter is recorded once and leaves the hold on its document in force, and a lawyer cannot release it",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids } = actors;
    const holds = legalHoldActors(actors);
    const released = await holds.place(holds.matter);
    const kept = await holds.place(holds.document);
    const releaseReason = "The proceedings ended";
    const input = (by: keyof typeof people, holdId = released.id) =>
      request(releaseHold, {
        by,
        matter: ids.wsA1,
        method: "POST",
        route: "/v1/workspaces/:workspaceId/legal-holds/:holdId/release",
        params: { workspaceId: ids.wsA1, holdId },
        body: v.parse(releaseHold.config.body, { reason: releaseReason }),
      });
    await expectRefusals(releaseHold, holds.read, [
      { input: input("lawyer"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: HOLD_TARGET_MISSING },
    ]);
    await verify({
      read: holds.read,
      before: {
        holds: new Set([released, kept]),
        matterHeld: true,
        documentHeld: true,
        events: new Set(),
      },
      // The other hold has another scope, so this address does not reach it.
      refused: input("owner", kept.id),
      refusal: {
        code: 404,
        response: {
          code: "legal_hold_not_found",
          message: "Legal hold not found.",
        },
      },
      retry: () => input("owner"),
      replay: "same-success",
      success: { id: released.id, status: "released" },
      after: {
        holds: new Set([
          { ...released, releasedBy: people.owner.userId, releaseReason },
          kept,
        ]),
        matterHeld: true,
        documentHeld: true,
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.LEGAL_HOLD_RELEASED,
            resourceType: AUDIT_RESOURCE_TYPE.LEGAL_HOLD,
            resourceId: released.id,
          },
        ]),
      },
    });
  },
);
