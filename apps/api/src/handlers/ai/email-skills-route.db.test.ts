import { afterAll, beforeAll, expect, test } from "bun:test";

import { emailAIRoute } from "@/api/handlers/ai/routes";
import { toSafeId } from "@/api/lib/branded-types";
import { insertTestSkill } from "@/api/tests/helpers/agent-skill-db";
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

// timeout: sign in through the authentication and organization routes.
test(
  "the pane and linked chat read skill choices without writing or returning instructions",
  async () => {
    const member = await createHumanSession({
      email: `email-skills-${unique()}@example.test`,
      orgName: `Firm ${unique()}`,
      orgSlugPrefix: "email-skills",
    });
    const body = "Fixture instructions for a chosen skill";
    await insertTestSkill(testDb, {
      organizationId: toSafeId<"organization">(member.organizationId),
      userId: toSafeId<"user">(member.userId),
      slug: "check-draft",
      body,
    });
    await using api = serveRoutesForTest(emailAIRoute);
    const read = async (query: string) => {
      const response = await api.fetch(
        new Request(`http://localhost/ai/email-skills${query}`, {
          headers: {
            cookie: member.cookieHeader,
            origin: "http://localhost:3000",
          },
        }),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const menu: unknown = await response.json();
      expect(menu).toMatchObject({
        skills: expect.arrayContaining([
          expect.objectContaining({ slug: "check-draft", needs: null }),
        ]),
      });
      expect(JSON.stringify(menu)).not.toContain(body);
    };
    await read("");
    await read("?purpose=chat");
  },
  { timeout: 120_000 },
);
