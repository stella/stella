import * as v from "valibot";

import changeProposal from "@/api/handlers/skills/proposals/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  PROPOSAL_NOT_FOUND,
  teamSkill,
} from "@/api/tests/helpers/skill-review-workflow";

testRlsWriteWorkflow(
  changeProposal,
  "a lawyer's reworded draft goes to review with its new text while the skill and a colleague's draft stay as they were, and an edit of a copy read earlier is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const skill = await teamSkill(actors);
    const own = await skill.propose("lawyer", "draft");
    const theirs = await skill.propose("owner", "draft");
    const readAt = await skill.version(own);
    const theirsReadAt = await skill.version(theirs);
    const body = "Check the notice period and the address.";
    const input = (
      by: keyof typeof people,
      proposalId = own,
      expectedUpdatedAt = readAt,
    ) =>
      request(changeProposal, {
        by,
        method: "PATCH",
        route: "/v1/skills/:skillId/proposals/:proposalId",
        params: { skillId: skill.skillId, proposalId },
        body: v.parse(changeProposal.config.body, {
          body,
          status: "proposed",
          expectedUpdatedAt,
        }),
      });
    await expectRefusals(changeProposal, skill.read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: PROPOSAL_NOT_FOUND },
      {
        input: input("lawyer", theirs, theirsReadAt),
        refusal: { code: 403, response: { message: "Forbidden" } },
      },
    ]);
    const beside = skill.proposal(theirs, "owner", "draft");
    const before = {
      ...skill.before,
      proposals: new Set([skill.proposal(own, "lawyer", "draft"), beside]),
    };
    await verify({
      read: skill.read,
      before,
      refused: input("lawyer", own, "2026-01-01T00:00:00.000Z"),
      refusal: {
        code: 409,
        response: {
          code: "version_conflict",
          message:
            "Proposal changed while you were editing. Keep a copy of your edits, reload the latest version and reconcile the changes.",
        },
      },
      retry: input("lawyer"),
      storedSuccess: async () => ({
        id: own,
        updatedAt: new Date(await skill.version(own)),
      }),
      after: {
        ...before,
        proposals: new Set([
          skill.proposal(own, "lawyer", "proposed", body),
          beside,
        ]),
        events: new Set([skill.recorded("lawyer", AUDIT_ACTION.UPDATE, own)]),
      },
    });
  },
);
