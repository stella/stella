import { afterAll, beforeAll, expect, test } from "bun:test";
import * as v from "valibot";

import { agentSkillResources } from "@/api/db/schema";
import updateSkillResource from "@/api/handlers/skills/resources/update";
import { skillsRoute } from "@/api/handlers/skills/routes";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import {
  handlerFailure,
  insertTestSkill,
  skillBase,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import { unique } from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;

// timeout: create the in-process authentication database and run migrations.
beforeAll(
  async () => {
    testDb = await initAgentAuthTestDb();
  },
  { timeout: 120_000 },
);
afterAll(async () => await releaseAgentAuthTestDb());

const reviewSchema = v.object({
  changes: v.object({
    files: v.tuple([v.object({ id: v.string(), path: v.string() })]),
  }),
});

// timeout: sign in through the real authentication and organization routes.
test(
  "reviewing a draft and opening one of its files write nothing",
  async () => {
    const author = await createHumanSession({
      email: `skill-draft-${unique()}@example.test`,
      orgName: `Firm ${unique()}`,
      orgSlugPrefix: "skill-draft",
    });
    const userId = toSafeId<"user">(author.userId);
    const organizationId = toSafeId<"organization">(author.organizationId);
    const skillId = await insertTestSkill(testDb, { organizationId, userId });
    const path = "references/notice.md";
    await testDb.insert(agentSkillResources).values({
      id: createSafeId<"agentSkillResource">(),
      organizationId,
      skillId,
      path,
      content: "Published",
      sizeBytes: 9,
    });
    const saved = await updateSkillResource.handler(
      skillHandlerContext<Parameters<typeof updateSkillResource.handler>[0]>({
        organizationId,
        testDb,
        userId,
        params: { skillId },
        body: {
          path,
          content: "Revised",
          expectedCopyVersion: await skillBase(testDb, skillId),
        },
      }),
    );
    expect(handlerFailure(saved)).toBeNull();

    // The route table runs a declared read against a read-only database.
    await using api = serveRoutesForTest(skillsRoute);
    const read = async (address: string): Promise<unknown> => {
      const response = await api.fetch(
        new Request(`http://localhost/skills/${skillId}/draft${address}`, {
          headers: {
            cookie: author.cookieHeader,
            origin: "http://localhost:3000",
          },
        }),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return await response.json();
    };
    const { changes } = v.parse(reviewSchema, await read(""));
    const [file] = changes.files;
    expect(file.path).toBe(path);
    expect(await read(`/files/${file.id}`)).toMatchObject({
      after: "Revised",
      before: "Published",
    });
  },
  { timeout: 120_000 },
);
