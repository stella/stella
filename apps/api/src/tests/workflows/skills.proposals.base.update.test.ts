import * as v from "valibot";

import moveToCurrent from "@/api/handlers/skills/proposals/base/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import {
  expectNoChange,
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
  moveToCurrent,
  "a proposal moved onto the skill's newest text is compared with that text and keeps its own words, another proposal stays on the old one, and moving it again records nothing",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const skill = await teamSkill(actors);
    const own = await skill.propose("lawyer", "proposed");
    const other = await skill.propose("lawyer", "proposed");
    const newest = "Check the notice period in days.";
    const baseRevisionId = await skill.editSkill(newest);
    const readAt = await skill.version(own);
    const input = (by: keyof typeof people, expectedUpdatedAt = readAt) =>
      request(moveToCurrent, {
        by,
        method: "PUT",
        route: "/v1/skills/:skillId/proposals/:proposalId/base",
        params: { skillId: skill.skillId, proposalId: own },
        body: v.parse(moveToCurrent.config.body, { expectedUpdatedAt }),
      });
    await expectRefusals(moveToCurrent, skill.read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: PROPOSAL_NOT_FOUND },
    ]);
    const outdated = (id: string) => ({
      ...skill.proposal(id, "lawyer", "proposed"),
      baseIsCurrent: false,
    });
    const before = {
      ...skill.before,
      body: newest,
      revisions: 2,
      proposals: new Set([outdated(own), outdated(other)]),
    };
    const answer = async () => ({
      id: own,
      updatedAt: new Date(await skill.version(own)),
      baseRevisionId,
    });
    await skill.grantLawyerEdit();
    await verify({
      read: skill.read,
      before,
      refused: input("lawyer", "2026-01-01T00:00:00.000Z"),
      refusal: {
        code: 409,
        response: {
          code: "version_conflict",
          message:
            "Proposal changed while you were editing. Keep a copy of your edits, reload the latest version and reconcile the changes.",
        },
      },
      retry: input("lawyer"),
      storedSuccess: answer,
      after: {
        ...before,
        proposals: new Set([
          { ...skill.proposal(own, "lawyer", "proposed"), baseBody: newest },
          outdated(other),
        ]),
        events: new Set([skill.recorded("lawyer", AUDIT_ACTION.UPDATE, own)]),
      },
    });
    await expectNoChange(moveToCurrent, skill.read, {
      input: input("lawyer", await skill.version(own)),
      value: await answer(),
    });
  },
);
