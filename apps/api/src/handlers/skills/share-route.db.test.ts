import { afterAll, beforeAll, expect, test } from "bun:test";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";

import { skillsRoute } from "@/api/handlers/skills/routes";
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
  "reviewing a private skill before sharing writes nothing",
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
      mount([skillsRoute], { prefix: STELLA_API_VERSION_PREFIX }),
    );
    const response = await api.fetch(
      new Request(
        `http://localhost${STELLA_API_VERSION_PREFIX}/skills/${skillId}/share`,
        {
          headers: {
            cookie: member.cookieHeader,
            origin: "http://localhost:3000",
          },
        },
      ),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      files: [],
      reviewId: expect.any(String),
    });
    const grants = await api.fetch(
      new Request(
        `http://localhost${STELLA_API_VERSION_PREFIX}/skills/access/list?skillId=${skillId}&sharing=yes`,
        {
          headers: {
            cookie: member.cookieHeader,
            origin: "http://localhost:3000",
          },
        },
      ),
    );
    expect(grants.status, await grants.clone().text()).toBe(200);
    expect(await grants.json()).toMatchObject({ canAdmin: true, grants: [] });
  },
  { timeout: 120_000 },
);
