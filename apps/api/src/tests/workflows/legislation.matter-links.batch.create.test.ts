import * as v from "valibot";

import linkProvisions from "@/api/handlers/legislation/matter-links/batch/create";
import {
  citedProvisions,
  servePublicStatutes,
} from "@/api/tests/helpers/matter-citation-workflow";
import {
  expectNoChange,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  linkProvisions,
  "a selection of provisions is listed on the matter in the version it was cited in, a provision the statute does not have is named, and sending it twice adds none",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids, testDb } = actors;
    const citations = await citedProvisions(actors);
    const missing = citations.wanted("p9");
    const input = (
      by: keyof typeof people,
      items = [citations.wanted("p1"), citations.wanted("p2"), missing],
    ) =>
      request(linkProvisions, {
        by,
        matter: ids.wsA1,
        method: "POST",
        route: "/v1/legislation/matter-links/:workspaceId/batch",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(linkProvisions.config.body, { items }),
      });
    const rejected = [{ ...missing, reason: "not_found" }];
    using _statutes = servePublicStatutes(testDb);
    await expectNoChange(linkProvisions, citations.read, {
      input: input("lawyer", [missing]),
      value: { linked: [], existing: [], rejected },
    });
    await verify({
      read: citations.read,
      before: { own: new Set(), elsewhere: [], recorded: [] },
      refused: input("intern"),
      refusal: FORBIDDEN,
      retry: () => input("lawyer"),
      replay: "stored-response",
      storedSuccess: async () => ({
        linked: [await citations.stored("p1"), await citations.stored("p2")],
        existing: [],
        rejected,
      }),
      after: {
        own: new Set([citations.shownAs("p1"), citations.shownAs("p2")]),
        elsewhere: [],
        recorded: [citations.recorded, citations.recorded],
      },
    });
  },
);
