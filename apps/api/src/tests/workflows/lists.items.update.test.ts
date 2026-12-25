import * as v from "valibot";

import { legalLists, legalListSections } from "@/api/db/schema";
import updateItem from "@/api/handlers/lists/items/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { matterList } from "@/api/tests/helpers/list-item-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  updateItem,
  "a fact filed under a section moves there with its description and keeps its place, and a section of another list is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, eventsAbout, ids, testDb } = actors;
    const list = await matterList(actors);
    const otherListId = createSafeId<"legalList">();
    await testDb
      .insert(legalLists)
      .values({ id: otherListId, workspaceId: ids.wsA1, name: "Issues" });
    const section = async (listId: typeof otherListId) => {
      const id = createSafeId<"legalListSection">();
      await testDb.insert(legalListSections).values({
        id,
        workspaceId: ids.wsA1,
        listId,
        name: "Payments",
        position: "a",
      });
      return id;
    };
    const sectionId = await section(list.listId);
    const elsewhere = await section(otherListId);
    const description = "Signed by both parties";
    const input = (by: keyof typeof people, target = sectionId) =>
      list.send(updateItem, {
        by,
        method: "PATCH",
        path: "/items",
        body: v.parse(updateItem.config.body, {
          listId: list.listId,
          itemEntityId: list.item.id,
          sectionId: target,
          description,
        }),
      });
    const read = async () => ({
      items: new Set(await list.items()),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM),
    });
    await expectRefusals(updateItem, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: { items: new Set([list.item, list.beside]), events: new Set() },
      refused: input("lawyer", elsewhere),
      refusal: {
        code: 404,
        response: { message: "List item or section not found" },
      },
      retry: input("lawyer"),
      success: { id: list.item.id },
      after: {
        items: new Set([{ ...list.item, sectionId, description }, list.beside]),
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
