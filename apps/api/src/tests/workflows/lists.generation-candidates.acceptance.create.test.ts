import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { withTestConfig } from "@stll/test-state";

import { legalListGenerationCandidates } from "@/api/db/schema";
import { env } from "@/api/env";
import acceptCandidate from "@/api/handlers/lists/generation-candidates/acceptance/create";
import { matterList } from "@/api/tests/helpers/list-item-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  acceptCandidate,
  "an accepted candidate becomes one fact of the list with the passage it cites even when it is accepted twice, the open candidate stays open, and a rejected one adds nothing",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, testDb } = actors;
    const list = await matterList(actors);
    const { runId, candidates } = await list.generate([
      "The deposit was paid",
      "The keys were handed over",
      "The weather was fine",
    ]);
    const [accepted, open, declined] = candidates;
    if (!accepted || !open || !declined) {
      return panic("The run lacks a candidate");
    }
    await testDb
      .update(legalListGenerationCandidates)
      .set({ status: "rejected" })
      .where(eq(legalListGenerationCandidates.id, declined.id));
    const input = (by: keyof typeof people, candidateId = accepted.id) =>
      list.send(acceptCandidate, {
        by,
        method: "POST",
        path: "/generation-candidates/accept",
        body: v.parse(acceptCandidate.config.body, {
          listId: list.listId,
          runId,
          candidateId,
        }),
      });
    const read = async () => {
      const items = await list.items();
      return {
        proposals: await list.proposals(runId),
        items: new Set(
          await Promise.all(
            items.map(async ({ id, name, itemType }) => ({
              id,
              name,
              itemType,
              cites: (await list.sources(id)).map(({ quote }) => quote),
            })),
          ),
        ),
      };
    };
    const rejected = { ...declined, status: "rejected" };
    const present = [list.item, list.beside].map(({ id, name, itemType }) => ({
      id,
      name,
      itemType,
      cites: [],
    }));
    const refusal = {
      code: 409,
      response: { message: "Candidate is not pending" },
    };
    await withTestConfig(env, async ({ setConfig }) => {
      setConfig("FEATURE_LEGAL_LISTS", true);
      await expectRefusals(acceptCandidate, read, [
        { input: input("intern"), refusal: FORBIDDEN },
        {
          input: input("stranger"),
          refusal: { code: 404, response: { message: "Candidate not found" } },
        },
      ]);
      await verify({
        read,
        before: {
          proposals: { runStatus: "review", items: [accepted, open, rejected] },
          items: new Set(present),
        },
        refused: input("lawyer", declined.id),
        refusal,
        retry: () => input("lawyer"),
        replay: "stored-response",
        seededIds: [list.item.id, list.beside.id, runId, accepted.id],
        createdResponse: {
          idKey: "entityId",
          expected: (entityId) => ({ entityId }),
        },
        created: (id) => ({
          proposals: {
            runStatus: "review",
            items: [
              { ...accepted, status: "accepted", acceptedEntityId: id },
              open,
              rejected,
            ],
          },
          items: new Set([
            ...present,
            {
              id,
              name: accepted.name,
              itemType: accepted.itemType,
              cites: [accepted.name],
            },
          ]),
        }),
      });
    });
  },
);
