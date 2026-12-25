import { panic } from "better-result";
import * as v from "valibot";

import rejectCandidate from "@/api/handlers/lists/generation-candidates/rejection/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { matterList } from "@/api/tests/helpers/list-item-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  rejectCandidate,
  "rejecting a run's last open candidate settles the run and adds no item, another run keeps waiting, and a candidate is not rejected through another run",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, eventsAbout } = actors;
    const list = await matterList(actors);
    const run = await list.generate(["The deposit was paid"]);
    const other = await list.generate(["The keys were handed over"]);
    const [candidate = panic("The run has no candidate")] = run.candidates;
    const input = (by: keyof typeof people, runId = run.runId) =>
      list.send(rejectCandidate, {
        by,
        method: "POST",
        path: "/generation-candidates/reject",
        body: v.parse(rejectCandidate.config.body, {
          listId: list.listId,
          runId,
          candidateId: candidate.id,
        }),
      });
    const read = async () => ({
      run: await list.proposals(run.runId),
      other: await list.proposals(other.runId),
      items: new Set(await list.items()),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.LEGAL_LIST_GENERATION),
    });
    const beside = {
      other: { runStatus: "review", items: other.candidates },
      items: new Set([list.item, list.beside]),
    };
    const refusal = {
      code: 409,
      response: { message: "Candidate is not pending" },
    };
    await expectRefusals(rejectCandidate, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal },
    ]);
    await verify({
      read,
      before: {
        ...beside,
        run: { runStatus: "review", items: [candidate] },
        events: new Set(),
      },
      refused: input("lawyer", other.runId),
      refusal,
      retry: () => input("lawyer"),
      replay: "stored-response",
      success: { id: candidate.id },
      after: {
        ...beside,
        run: {
          runStatus: "committed",
          items: [{ ...candidate, status: "rejected" }],
        },
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_GENERATION,
            resourceId: run.runId,
          },
        ]),
      },
    });
  },
);
