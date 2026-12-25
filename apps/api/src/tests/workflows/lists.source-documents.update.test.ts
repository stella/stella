import * as v from "valibot";

import { entities } from "@/api/db/schema";
import readKinds from "@/api/handlers/lists/source-documents/list";
import setKind from "@/api/handlers/lists/source-documents/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { matterList } from "@/api/tests/helpers/list-item-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  setKind,
  "a document marked as testimony reads as testimony on the list, another document stays a record, and marking it again records nothing",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, eventsAbout, ids, testDb } = actors;
    const list = await matterList(actors);
    const beside = createSafeId<"entity">();
    await testDb.insert(entities).values({
      id: beside,
      workspaceId: ids.wsA1,
      kind: "document",
      name: "Minutes.docx",
    });
    const input = (by: keyof typeof people, documentEntityId = ids.entityA1) =>
      list.send(setKind, {
        by,
        method: "PATCH",
        path: "/source-documents",
        body: v.parse(setKind.config.body, {
          listId: list.listId,
          documentEntityId,
          sourceKind: "testimony",
        }),
      });
    const read = async () => {
      const { documents } = await shownBy(
        readKinds,
        v.object({
          documents: v.array(
            v.object({ documentEntityId: v.string(), sourceKind: v.string() }),
          ),
        }),
        list.send(readKinds, {
          by: "owner",
          method: "POST",
          path: "/source-documents/kinds",
          body: v.parse(readKinds.config.body, {
            listId: list.listId,
            documentEntityIds: [ids.entityA1, beside],
          }),
        }),
      );
      return {
        kinds: new Map(
          documents.map((row) => [row.documentEntityId, row.sourceKind]),
        ),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.LEGAL_LIST),
      };
    };
    await expectRefusals(setKind, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: {
        kinds: new Map([
          [ids.entityA1, "document"],
          [beside, "document"],
        ]),
        events: new Set(),
      },
      // An item of the list is in the matter, but it is no document.
      refused: input("lawyer", list.item.id),
      refusal: {
        code: 404,
        response: {
          code: "list_or_document_not_found",
          message: `No list ${list.listId} with a document ${list.item.id} in this matter.`,
        },
      },
      retry: () => input("lawyer"),
      replay: "same-success",
      success: {
        listId: list.listId,
        documentEntityId: ids.entityA1,
        sourceKind: "testimony",
      },
      after: {
        kinds: new Map([
          [ids.entityA1, "testimony"],
          [beside, "document"],
        ]),
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST,
            resourceId: list.listId,
          },
        ]),
      },
    });
  },
);
