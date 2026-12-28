import { panic } from "better-result";
import * as v from "valibot";

import placeHold from "@/api/handlers/workspaces/legal-holds/place";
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
  placeHold,
  "a hold on a matter keeps the matter and its documents from deletion, and only an administrator can place it",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids } = actors;
    const { matter: scope, placedAt, read } = legalHoldActors(actors);
    const reason = "Court ordered preservation";
    const input = (by: keyof typeof people) =>
      request(placeHold, {
        by,
        matter: ids.wsA1,
        method: "POST",
        route: "/v1/workspaces/:workspaceId/legal-holds",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(placeHold.config.body, { reason: `  ${reason}  ` }),
      });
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
      refusal: HOLD_TARGET_MISSING,
      retry: input("owner"),
      seededIds: [ids.wsA1],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({
          id,
          scope: scope.scopeType,
          workspaceId: ids.wsA1,
          entityId: null,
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
