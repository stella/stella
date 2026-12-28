import { afterAll, beforeAll, expect, test } from "bun:test";

import { agentSkillLawMemberSettings } from "@/api/db/schema";
import { organizationSettingsRoute } from "@/api/handlers/organization-settings/routes";
import { toSafeId } from "@/api/lib/branded-types";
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

// timeout: sign in through the real authentication and organization routes.
test(
  "reading one's own law suggestions writes nothing, before and after an answer",
  async () => {
    const member = await createHumanSession({
      email: `law-suggestions-${unique()}@example.test`,
      orgName: `Firm ${unique()}`,
      orgSlugPrefix: "law-suggestions",
    });

    // The route table runs a declared read against a read-only database.
    await using api = serveRoutesForTest(organizationSettingsRoute);
    const read = async (): Promise<unknown> => {
      const response = await api.fetch(
        new Request(
          "http://localhost/organization-settings/my-law-suggestions",
          {
            headers: {
              cookie: member.cookieHeader,
              origin: "http://localhost:3000",
            },
          },
        ),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return await response.json();
    };
    expect(await read()).toMatchObject({
      answer: "never_asked",
      revision: null,
    });
    await testDb.insert(agentSkillLawMemberSettings).values({
      organizationId: toSafeId<"organization">(member.organizationId),
      userId: toSafeId<"user">(member.userId),
      answer: "agreed",
      answeredAt: new Date("2026-01-01T00:00:00Z"),
    });
    expect(await read()).toMatchObject({ answer: "agreed", running: "idle" });
  },
  { timeout: 120_000 },
);
