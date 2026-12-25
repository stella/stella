import { panic } from "better-result";
import * as v from "valibot";

import placeHold from "@/api/handlers/entities/legal-holds/place";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { legalHoldActors } from "@/api/tests/helpers/legal-hold-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  placeHold,
  "a hold on one document keeps it from deletion with its reason on record, and neither a lawyer nor another firm can place it",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids } = actors;
    const { document: scope, placedAt, read } = legalHoldActors(actors);
    const reason = "Court ordered preservation";
    const input = (by: keyof typeof people) => {
      const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(placeHold, {
        by,
        matter,
        method: "POST",
        route: "/v1/entities/:workspaceId/entity/:entityId/legal-holds",
        params: { workspaceId: matter, entityId: ids.entityA1 },
        body: v.parse(placeHold.config.body, { reason: `  ${reason}  ` }),
      });
    };
    const free = {
      holds: new Set(),
      matterHeld: false,
      documentHeld: false,
      events: new Set(),
    };
    await expectRefusals(placeHold, read, [
      { input: input("lawyer"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: free,
      refused: input("stranger"),
      refusal: NOT_FOUND,
      retry: input("owner"),
      seededIds: [ids.entityA1, ids.wsA1],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({
          id,
          scope: scope.scopeType,
          workspaceId: ids.wsA1,
          entityId: ids.entityA1,
          reasonAccess: "granted",
          reason,
        }),
        createdAtKey: "placedAt",
        timestampFormat: "iso",
        readStoredTimestamps: async (id) =>
          (await placedAt(id)) ?? panic("The hold is not stored"),
      },
      created: (id) => ({
        holds: new Set([
          { id, ...scope, reason, releasedBy: null, releaseReason: null },
        ]),
        // A document on hold also keeps the matter around it.
        matterHeld: true,
        documentHeld: true,
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.LEGAL_HOLD_PLACED,
            resourceType: AUDIT_RESOURCE_TYPE.LEGAL_HOLD,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
