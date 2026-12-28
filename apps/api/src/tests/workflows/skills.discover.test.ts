import * as v from "valibot";

import discoverSkill from "@/api/handlers/skills/discover";
import { hashSkillPackageContent } from "@/api/lib/agent-skills/content-hash";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  NOTICE_SKILL,
  NOTICE_SKILL_SOURCE,
  serveSkillSources,
} from "@/api/tests/helpers/skill-library-workflow";

testRlsWriteWorkflow(
  discoverSkill,
  "looking at a skill's address shows what it is and which exact text it holds without installing it, and an address that does not answer says so",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, testDb } = actors;
    const url = "https://skills.example.test/notice/SKILL.md";
    const missing = "https://skills.example.test/missing/SKILL.md";
    const sources = serveSkillSources({ [url]: NOTICE_SKILL_SOURCE });
    try {
      const input = (by: keyof typeof people, address = url) =>
        request(discoverSkill, {
          by,
          method: "POST",
          route: "/v1/skills/discover-url",
          body: v.parse(discoverSkill.config.body, { url: address }),
        });
      const read = async () => ({
        installed: await testDb.query.agentSkills.findMany({
          columns: { id: true, contentHash: true },
        }),
        answered: sources.mock.calls
          .map(([{ url: asked }]) => asked.toString())
          .filter((asked) => asked === url),
      });
      const { installed } = await read();
      await expectRefusals(discoverSkill, read, [
        { input: input("intern"), refusal: FORBIDDEN },
      ]);
      await verify({
        read,
        before: { installed, answered: [] },
        refused: input("lawyer", missing),
        refusal: {
          code: 400,
          response: {
            code: "skill_source_unreachable",
            message: "Source is unreachable",
          },
        },
        retry: input("lawyer"),
        success: {
          commitSha: null,
          invalidSkillCount: 0,
          repositoryUrl: null,
          skills: [
            {
              compatibility: null,
              description: NOTICE_SKILL.description,
              integrity: {
                type: "content-hash",
                value: hashSkillPackageContent({
                  ...NOTICE_SKILL,
                  version: null,
                  license: null,
                  compatibility: null,
                  metadata: {},
                  resources: [],
                }),
              },
              license: null,
              name: NOTICE_SKILL.name,
              path: null,
              sourceUrl: url,
              version: null,
            },
          ],
        },
        after: { installed, answered: [url] },
      });
    } finally {
      sources.mockRestore();
    }
  },
);
