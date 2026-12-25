import * as v from "valibot";

import linkDecisions from "@/api/handlers/case-law/matter-links/batch/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { citedDecisions } from "@/api/tests/helpers/matter-citation-workflow";
import {
  expectNoChange,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  linkDecisions,
  "a selection links the new decision, leaves the one already linked as it was, names the unknown one, and links nothing more when it is sent twice",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids, testDb } = actors;
    const links = await citedDecisions(actors);
    const unknown = createSafeId<"caseLawDecision">();
    const input = (
      by: keyof typeof people,
      decisionIds = [ids.caseLawDecisionA, links.uncited, unknown],
    ) =>
      request(linkDecisions, {
        by,
        matter: ids.wsA1,
        method: "POST",
        route: "/v1/case/matter-links/:workspaceId/batch",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(linkDecisions.config.body, {
          items: decisionIds.map((decisionId) => ({
            decisionId,
            note: "Notice period",
          })),
        }),
      });
    const rejected = [{ decisionId: unknown, reason: "not_found" }];
    await expectNoChange(linkDecisions, links.read, {
      input: input("lawyer", [unknown]),
      value: { linked: [], existing: [], rejected },
    });
    const link = links.cited(links.uncited, "Notice period");
    const stored = async (decisionId: typeof unknown) =>
      await testDb.query.caseLawMatterLinks.findMany({
        where: {
          workspaceId: { eq: ids.wsA1 },
          decisionId: { eq: decisionId },
        },
      });
    // The new link has an ID of its own, so it is compared without it.
    const read = async () => {
      const { links: held, events } = await links.read();
      return {
        links: new Set(Array.from(held, ({ id: _id, ...rest }) => rest)),
        events: Array.from(events, ({ resourceId, ...event }) => ({
          ...event,
          isHeld: Array.from(held, ({ id }) => id).includes(resourceId),
        })),
      };
    };
    const before = await read();
    await verify({
      read,
      before,
      refused: input("intern"),
      refusal: FORBIDDEN,
      retry: () => input("lawyer"),
      replay: "stored-response",
      storedSuccess: async () => ({
        linked: await stored(links.uncited),
        existing: await stored(ids.caseLawDecisionA),
        rejected,
      }),
      after: {
        links: new Set([...before.links, link]),
        events: [
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK,
            isHeld: true,
          },
        ],
      },
    });
  },
);
