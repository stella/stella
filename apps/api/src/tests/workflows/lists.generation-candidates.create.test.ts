import * as v from "valibot";

import submitCandidates from "@/api/handlers/lists/generation-candidates/create";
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
  submitCandidates,
  "submitted candidates wait for a decision in their order with the passages they cite and add no item, and a candidate citing a version the run never read refuses them all",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, eventsAbout, ids } = actors;
    const list = await matterList(actors);
    const { runId } = await list.generate([]);
    const names = ["The deposit was paid", "The keys were handed over"];
    const input = (
      by: keyof typeof people,
      lastVersion = ids.entityVersionA1,
    ) =>
      list.send(submitCandidates, {
        by,
        method: "POST",
        path: "/generation-candidates",
        body: v.parse(submitCandidates.config.body, {
          listId: list.listId,
          runId,
          candidates: names.map((name, index) => ({
            name,
            itemType: "fact",
            sources: [
              {
                entityId: ids.entityA1,
                entityVersionId:
                  index === 0 ? ids.entityVersionA1 : lastVersion,
                locator: { type: "document" },
                quote: name,
              },
            ],
          })),
        }),
      });
    const read = async () => ({
      proposals: await list.proposals(runId),
      items: new Set(await list.items()),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.LEGAL_LIST_GENERATION),
    });
    const items = new Set([list.item, list.beside]);
    await expectRefusals(submitCandidates, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: {
        proposals: { runStatus: "running", items: [] },
        items,
        events: new Set(),
      },
      refused: input("lawyer", list.otherVersionId),
      refusal: {
        code: 409,
        response: { message: "Generation is not writable" },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: [runId, list.listId, ids.entityA1],
      createdPair: {
        list: "ids",
        beside: { status: "review" },
        state: (first, second) => ({
          proposals: {
            runStatus: "review",
            items: names.map((name, index) => ({
              id: index === 0 ? first : second,
              name,
              itemType: "fact",
              status: "pending",
              acceptedEntityId: null,
              sources: [{ ...list.cited, quote: name }],
            })),
          },
          items,
          events: new Set([
            {
              userId: people.lawyer.userId,
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_GENERATION,
              resourceId: runId,
            },
          ]),
        }),
      },
    });
  },
);
