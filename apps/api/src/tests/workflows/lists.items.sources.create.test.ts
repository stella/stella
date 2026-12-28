import * as v from "valibot";

import attachSource from "@/api/handlers/lists/items/sources/create";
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
  attachSource,
  "a fact cites the passage it rests on once even when the request is sent twice, and a version the document never had is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, eventsAbout } = actors;
    const list = await matterList(actors);
    const locator = { type: "docx-block", blockId: "p1", start: 0, end: 12 };
    const quote = "Signed today";
    const input = (
      by: keyof typeof people,
      sourceEntityVersionId = list.cited.sourceEntityVersionId,
    ) =>
      list.send(attachSource, {
        by,
        method: "POST",
        path: "/item-sources",
        body: v.parse(attachSource.config.body, {
          listId: list.listId,
          itemEntityId: list.item.id,
          sourceEntityId: list.cited.sourceEntityId,
          sourceEntityVersionId,
          locator,
          quote,
        }),
      });
    const read = async () => ({
      sources: await list.sources(list.item.id),
      beside: await list.sources(list.beside.id),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM),
    });
    await expectRefusals(attachSource, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: { sources: [], beside: [], events: new Set() },
      refused: input("lawyer", list.otherVersionId),
      refusal: {
        code: 404,
        response: { message: "List item or source not found" },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: [list.item.id, ...Object.values(list.cited)],
      created: (id) => ({
        sources: [
          {
            id,
            ...list.cited,
            locator,
            quote,
            verificationStatus: "unverified",
            verifiedBy: null,
          },
        ],
        beside: [],
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
            resourceId: list.item.id,
          },
        ]),
      }),
    });
  },
);
