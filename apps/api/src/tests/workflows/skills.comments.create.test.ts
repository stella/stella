import * as v from "valibot";

import commentOnSkill from "@/api/handlers/skills/comments/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { teamSkill } from "@/api/tests/helpers/skill-review-workflow";

testRlsWriteWorkflow(
  commentOnSkill,
  "a comment on a proposal quotes the words it was written on, once even when it is sent twice, and is there for the skill's owner, and one past the end of the text is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const skill = await teamSkill(actors);
    const proposalId = await skill.propose("owner", "proposed");
    const text = skill.proposal(proposalId, "owner", "proposed").body;
    const quoted = "the address";
    const rangeStart = text.indexOf(quoted);
    const input = (
      by: keyof typeof people,
      rangeEnd = rangeStart + quoted.length,
    ) =>
      request(commentOnSkill, {
        by,
        method: "POST",
        route: "/v1/skills/:skillId/comments",
        params: { skillId: skill.skillId },
        body: v.parse(commentOnSkill.config.body, {
          proposalId,
          rangeStart,
          rangeEnd,
          body: "Which address?",
        }),
      });
    await expectRefusals(commentOnSkill, skill.read, [
      { input: input("intern"), refusal: FORBIDDEN },
      {
        input: input("stranger"),
        refusal: { code: 404, response: { message: "Skill not found" } },
      },
    ]);
    const before = {
      ...skill.before,
      proposals: new Set([skill.proposal(proposalId, "owner", "proposed")]),
    };
    await skill.grantLawyerEdit();
    await verify({
      read: skill.read,
      before,
      refused: input("lawyer", text.length + 1),
      refusal: {
        code: 400,
        response: { message: "Comment range is outside the commented text" },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",

      seededIds: [skill.skillId, skill.revisionId, proposalId],
      created: (id) => ({
        ...before,
        comments: new Set([
          {
            id,
            revisionId: skill.revisionId,
            proposalId,
            anchorText: quoted,
            body: "Which address?",
            authorId: people.lawyer.userId,
          },
        ]),
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_COMMENT,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
