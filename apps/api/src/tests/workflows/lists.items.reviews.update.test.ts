import * as v from "valibot";

import { legalListItemReviews } from "@/api/db/schema";
import reviewItem from "@/api/handlers/lists/items/reviews/update";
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
  reviewItem,
  "a reviewed fact shows the decision and keeps who decided it with their note, and a decision outside the vocabulary records nothing",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, eventsAbout, testDb } = actors;
    const list = await matterList(actors);
    const note = "The second page is missing";
    const decided = "changes_requested";
    const input = (by: keyof typeof people, decision: string = decided) =>
      list.send(reviewItem, {
        by,
        method: "PATCH",
        path: "/item-reviews",
        body: v.parse(reviewItem.config.body, {
          listId: list.listId,
          itemEntityId: list.item.id,
          decision,
          note,
        }),
      });
    const read = async () => ({
      items: new Set(await list.items()),
      history: await testDb
        .select({
          id: legalListItemReviews.id,
          itemEntityId: legalListItemReviews.itemEntityId,
          decision: legalListItemReviews.decision,
          note: legalListItemReviews.note,
          reviewerId: legalListItemReviews.reviewerId,
        })
        .from(legalListItemReviews),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM),
    });
    await expectRefusals(reviewItem, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: {
        items: new Set([list.item, list.beside]),
        history: [],
        events: new Set(),
      },
      refused: input("lawyer", "approved"),
      refusal: { code: 400, response: { message: "Invalid review decision" } },
      retry: input("lawyer"),
      seededIds: [list.item.id, list.beside.id, list.listId],
      created: (id) => ({
        items: new Set([{ ...list.item, reviewStatus: decided }, list.beside]),
        history: [
          {
            id,
            itemEntityId: list.item.id,
            decision: decided,
            note,
            reviewerId: people.lawyer.userId,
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
      }),
    });
  },
);
