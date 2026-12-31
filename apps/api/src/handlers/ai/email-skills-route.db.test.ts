import { afterAll, beforeAll, expect, test } from "bun:test";

import { workspaceMembers, workspaces } from "@/api/db/schema";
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
    const mine = {
      organizationId: toSafeId<"organization">(member.organizationId),
      userId: toSafeId<"user">(member.userId),
    };
    await insertTestSkill(testDb, {
      ...mine,
      slug: "check-draft",
      body,
    });
    // A matter-bound installation shadows the built-in for an active
    // chat, even though it cannot itself run outside that matter.
    const workspaceId = toSafeId<"workspace">(Bun.randomUUIDv7());
    await testDb.insert(workspaces).values({
      id: workspaceId,
      organizationId: mine.organizationId,
      name: "Lease",
      reference: workspaceId,
    });
    await insertTestSkill(testDb, {
      ...mine,
      binding: { boundWorkspaceId: workspaceId, boundClientId: null },
      slug: "skill-builder",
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
      return menu;
    };
    const builtIn = {
      skills: expect.arrayContaining([
        expect.objectContaining({ slug: "skill-builder", installedId: null }),
      ]),
    };
    // An installation outside this person's access cannot shadow anything.
    expect(await read("?purpose=chat")).toMatchObject(builtIn);
    await testDb
      .insert(workspaceMembers)
      .values({ workspaceId, userId: mine.userId });
    expect(await read("")).toMatchObject(builtIn);
    expect(await read("?purpose=chat")).not.toMatchObject(builtIn);
  },
  { timeout: 120_000 },
);
