import * as v from "valibot";

import decideProposal from "@/api/handlers/skills/proposals/review";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { teamSkill } from "@/api/tests/helpers/skill-review-workflow";

testRlsWriteWorkflow(
  decideProposal,
  "an accepted proposal becomes the skill's text for the whole firm once, a draft and the owner's own proposal cannot be accepted, and the other proposals keep waiting",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const skill = await teamSkill(actors);
    const submitted = await skill.propose("lawyer", "proposed");
    const draft = await skill.propose("lawyer", "draft");
    const ownersOwn = await skill.propose("owner", "proposed");
    const input = async (by: keyof typeof people, proposalId = submitted) =>
      request(decideProposal, {
        by,
        method: "POST",
        route: "/v1/skills/:skillId/proposals/:proposalId/review",
        params: { skillId: skill.skillId, proposalId },
        body: v.parse(decideProposal.config.body, {
          decision: "accepted",
          expectedUpdatedAt: await skill.version(proposalId),
        }),
      });
    await expectRefusals(decideProposal, skill.read, [
      { input: await input("intern"), refusal: FORBIDDEN },
      {
        input: await input("lawyer"),
        refusal: { code: 403, response: { message: "Forbidden" } },
      },
      {
        input: await input("stranger"),
        refusal: { code: 404, response: { message: "Skill not found" } },
      },
      {
        input: await input("owner", ownersOwn),
        refusal: {
          code: 403,
          response: {
            code: "skill_proposal_self_review",
            message:
              "You wrote this proposal, so another person who manages the skill must accept it. If you are its only manager, edit the skill directly or delete the proposal.",
          },
        },
      },
    ]);
    const waiting = [
      skill.proposal(draft, "lawyer", "draft"),
      skill.proposal(ownersOwn, "owner", "proposed"),
    ];
    const accepted = skill.proposal(submitted, "lawyer", "proposed");
    await verify({
      read: skill.read,
      before: {
        ...skill.before,
        proposals: new Set([accepted, ...waiting]),
      },
      refused: await input("owner", draft),
      refusal: {
        code: 409,
        response: {
          code: "skill_proposal_not_submitted",
          message:
            "Proposal is still a draft; its author must submit it for review first",
        },
      },
      retry: await input("owner"),
      storedSuccess: async () => ({
        id: submitted,
        status: "accepted",
        resultRevisionId: await skill.latest(),
      }),
      after: {
        ...skill.before,
        body: accepted.body,
        revisions: 2,
        proposals: new Set([
          {
            ...accepted,
            status: "accepted",
            baseIsCurrent: false,
            reviewerId: people.owner.userId,
          },
          ...waiting.map((proposal) => ({ ...proposal, baseIsCurrent: false })),
        ]),
        events: new Set([
          skill.recorded("owner", AUDIT_ACTION.REVIEW, submitted),
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
            resourceId: skill.skillId,
          },
        ]),
      },
    });
    await expectRefusals(decideProposal, skill.read, [
      {
        input: await input("owner"),
        refusal: {
          code: 409,
          response: {
            code: "skill_proposal_already_decided",
            message: "Proposal has already been decided",
          },
        },
      },
    ]);
  },
);
