import * as v from "valibot";

import linkDecision from "@/api/handlers/case-law/matter-links/create";
import { createSafeId } from "@/api/lib/branded-types";
import { citedDecisions } from "@/api/tests/helpers/matter-citation-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  linkDecision,
  "a decision linked to a matter stays there with the lawyer's note, once even when it is sent twice, no other matter gets it, and an unknown decision is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids } = actors;
    const links = await citedDecisions(actors);
    const note = "Notice period";
    const input = (by: keyof typeof people, decisionId = links.uncited) =>
      request(linkDecision, {
        by,
        matter: ids.wsA1,
        method: "POST",
        route: "/v1/case/matter-links/:workspaceId",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(linkDecision.config.body, { decisionId, note }),
      });
    await expectRefusals(linkDecision, links.read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    const link = links.cited(links.uncited, note);
    await verify({
      read: links.read,
      before: links.before,
      refused: input("lawyer", createSafeId<"caseLawDecision">()),
      refusal: { code: 404, response: { message: "Decision not found" } },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: links.seededIds,
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, ...link }),
        readStoredTimestamps: links.storedAt,
      },
      created: (id) => links.added({ id, ...link }),
    });
  },
);
