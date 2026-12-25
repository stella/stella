import { asc } from "drizzle-orm";
import * as v from "valibot";

import { legalListItemSourceDecisions } from "@/api/db/schema";
import verifySource from "@/api/handlers/lists/items/sources/verification/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { matterList } from "@/api/tests/helpers/list-item-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  verifySource,
  "a source a lawyer rejects shows who rejected it and keeps the decision, the fact's other source stays unverified, and a source of another fact is not reached",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, eventsAbout, testDb } = actors;
    const list = await matterList(actors);
    const source = await list.cite(list.item.id, "Signed on Monday");
    const other = await list.cite(list.item.id, "Signed on Tuesday");
    const input = (by: keyof typeof people, itemEntityId = list.item.id) =>
      list.send(verifySource, {
        by,
        method: "PATCH",
        path: "/item-sources",
        body: v.parse(verifySource.config.body, {
          id: source.id,
          listId: list.listId,
          itemEntityId,
          status: "rejected",
        }),
      });
    const read = async () => ({
      sources: new Set(await list.sources(list.item.id)),
      history: await testDb
        .select({
          sourceId: legalListItemSourceDecisions.sourceId,
          decision: legalListItemSourceDecisions.decision,
          actorId: legalListItemSourceDecisions.actorId,
        })
        .from(legalListItemSourceDecisions)
        .orderBy(asc(legalListItemSourceDecisions.createdAt)),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM),
    });
    await expectRefusals(verifySource, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: {
        sources: new Set([source, other]),
        history: [],
        events: new Set(),
      },
      refused: input("lawyer", list.beside.id),
      refusal: {
        code: 404,
        response: { message: "List item source not found" },
      },
      retry: input("lawyer"),
      success: { id: source.id },
      after: {
        sources: new Set([
          {
            ...source,
            verificationStatus: "rejected",
            verifiedBy: people.lawyer.userId,
          },
          other,
        ]),
        history: [
          {
            sourceId: source.id,
            decision: "rejected",
            actorId: people.lawyer.userId,
          },
        ],
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
            resourceId: list.item.id,
          },
        ]),
      },
    });
  },
);
