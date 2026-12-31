import { afterAll, beforeAll, expect, test } from "bun:test";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";

import { skillBuildsRoute } from "@/api/handlers/skill-builds/routes";
import { mount } from "@/api/http/route";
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

let db: TestDatabase;
// timeout: migrate the in-process authentication database.
beforeAll(
  async () => {
    db = await initAgentAuthTestDb();
  },
  { timeout: 120_000 },
);
afterAll(async () => await releaseAgentAuthTestDb());

// timeout: establish a session through the authentication and organization routes.
test(
  "opening citation review for a new skill writes nothing",
  async () => {
    const member = await createHumanSession({
      email: `review-${unique()}@example.test`,
      orgName: `Firm ${unique()}`,
      orgSlugPrefix: "review",
    });
    const skillId = await insertTestSkill(db, {
      organizationId: toSafeId<"organization">(member.organizationId),
      userId: toSafeId<"user">(member.userId),
    });
    await using api = serveRoutesForTest(
      mount([skillBuildsRoute], { prefix: STELLA_API_VERSION_PREFIX }),
    );
    const response = await api.fetch(
      new Request(
        `http://localhost${STELLA_API_VERSION_PREFIX}/skill-builds/skills/${skillId}/citation-review`,
        {
          headers: {
            cookie: member.cookieHeader,
            origin: "http://localhost:3000",
          },
        },
      ),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ review: null });
  },
  { timeout: 120_000 },
);
