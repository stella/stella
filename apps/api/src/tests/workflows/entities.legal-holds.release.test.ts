import * as v from "valibot";

import { entities } from "@/api/db/schema";
import releaseHold from "@/api/handlers/entities/legal-holds/release";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { legalHoldActors } from "@/api/tests/helpers/legal-hold-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  releaseHold,
  "releasing one document's hold is recorded once and leaves another document of the matter held, and a lawyer cannot release it",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids, testDb } = actors;
    const holds = legalHoldActors(actors);
    const released = await holds.place(holds.document);
    const beside = createSafeId<"entity">();
    await testDb.insert(entities).values({
      id: beside,
      workspaceId: ids.wsA1,
      kind: "document",
      name: "Rent schedule.docx",
    });
    const kept = await holds.place(holds.documentScope(beside));
    const releaseReason = "The proceedings ended";
    const input = (by: keyof typeof people, holdId = released.id) =>
      request(releaseHold, {
        by,
        matter: ids.wsA1,
        method: "POST",
        route:
          "/v1/entities/:workspaceId/entity/:entityId/legal-holds/:holdId/release",
        params: { workspaceId: ids.wsA1, holdId, entityId: ids.entityA1 },
        body: v.parse(releaseHold.config.body, { reason: releaseReason }),
      });
    await expectRefusals(releaseHold, holds.read, [
      { input: input("lawyer"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read: holds.read,
      before: {
        holds: new Set([released, kept]),
        matterHeld: true,
        documentHeld: true,
        events: new Set(),
      },
      // The other hold is on another document, so this address misses it.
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
        documentHeld: false,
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
