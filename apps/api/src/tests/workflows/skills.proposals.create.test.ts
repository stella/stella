import * as v from "valibot";

import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract";

import proposeChange from "@/api/handlers/skills/proposals/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  SKILL_BODY,
  teamSkill,
} from "@/api/tests/helpers/skill-review-workflow";

testRlsWriteWorkflow(
  proposeChange,
  "a rule a lawyer submits, also twice, waits once for review added to the skill's text while the skill stays as it was, and one without a reason is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const skill = await teamSkill(actors);
    const input = (by: keyof typeof people, summary = "Address") =>
      request(proposeChange, {
        by,
        method: "POST",
        route: "/v1/skills/:skillId/proposals",
        params: { skillId: skill.skillId },
        body: v.parse(proposeChange.config.body, {
          submitRule: "Check the address.",
          summary,
        }),
      });
    await expectRefusals(proposeChange, skill.read, [
      { input: input("intern"), refusal: FORBIDDEN },
      {
        input: input("stranger"),
        refusal: { code: 404, response: { message: "Skill not found" } },
      },
    ]);
    await verify({
      read: skill.read,
      before: skill.before,
      refused: input("lawyer", " "),
      refusal: {
        code: 422,
        response: {
          code: API_VALIDATION_ERROR_CODE,
          message: "To submit a rule, include a summary and omit body.",
        },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",

      seededIds: [skill.skillId, skill.revisionId],
      created: (id) => ({
        ...skill.before,
        proposals: new Set([
          skill.proposal(
            id,
            "lawyer",
            "proposed",
            `${SKILL_BODY}\n\nCheck the address.\n`,
          ),
        ]),
        events: new Set([skill.recorded("lawyer", AUDIT_ACTION.CREATE, id)]),
      }),
    });
  },
);
