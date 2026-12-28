import { eq } from "drizzle-orm";
import * as v from "valibot";

import { legalListGenerationSources } from "@/api/db/schema";
import startGeneration from "@/api/handlers/lists/generations/create";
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
  startGeneration,
  "a generation started over a document waits on the list with its instruction and that document's version, once even when it is sent twice, and adds no item",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, eventsAbout, ids, testDb } = actors;
    const list = await matterList(actors);
    const instruction = "List every payment";
    const input = (
      by: keyof typeof people,
      entityVersionId = ids.entityVersionA1,
    ) =>
      list.send(startGeneration, {
        by,
        method: "POST",
        path: "/generations",
        body: v.parse(startGeneration.config.body, {
          listId: list.listId,
          instruction,
          sources: [{ entityId: ids.entityA1, entityVersionId }],
        }),
      });
    const read = async () => ({
      runs: await list.runs(),
      read: await testDb
        .select({
          runId: legalListGenerationSources.runId,
          sourceEntityId: legalListGenerationSources.sourceEntityId,
          sourceEntityVersionId:
            legalListGenerationSources.sourceEntityVersionId,
        })
        .from(legalListGenerationSources)
        .where(eq(legalListGenerationSources.listId, list.listId)),
      items: new Set(await list.items()),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.LEGAL_LIST_GENERATION),
    });
    const items = new Set([list.item, list.beside]);
    await expectRefusals(startGeneration, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: { runs: [], read: [], items, events: new Set() },
      refused: input("lawyer", list.otherVersionId),
      refusal: { code: 404, response: { message: "List or source not found" } },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: [list.listId, ids.entityA1, ids.entityVersionA1],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, status: "running" }),
      },
      created: (id) => ({
        runs: [{ id, status: "running", instruction }],
        read: [{ runId: id, ...list.cited }],
        items,
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.EXECUTE,
            resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_GENERATION,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
