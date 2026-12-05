import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";

import { SECURITY_EMAIL_LOG_RETENTION_DAYS } from "@stll/api-contract/security-email-log";

import { securityEmailLog } from "@/api/db/schema";
import { meRoute } from "@/api/handlers/me/routes";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import { unique } from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real auth session creation runs against an in-process database.
setDefaultTimeout(120_000);

let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

describe("GET /v1/me/security-emails", () => {
  test("returns the authenticated account's metadata-only security email log", async () => {
    const owner = await createHumanSession({
      email: `security-emails-owner-${unique()}@example.test`,
      orgName: `Firm ${unique()}`,
      orgSlugPrefix: "security-emails",
    });
    const entryId = Bun.randomUUIDv7();
    await db.insert(securityEmailLog).values({
      id: entryId,
      userId: owner.userId,
      kind: "two_factor_enabled",
      outcome: "accepted",
      providerMessageId: "ses-internal-msg-id",
    });

    await using api = serveRoutesForTest(meRoute);
    const response = await api.fetch(
      new Request("http://localhost/me/security-emails", {
        headers: {
          cookie: owner.cookieHeader,
          origin: "http://localhost:3000",
        },
      }),
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      items: [
        {
          id: entryId,
          kind: "two_factor_enabled",
          outcome: "accepted",
          createdAt: expect.any(String),
        },
      ],
      retentionDays: SECURITY_EMAIL_LOG_RETENTION_DAYS,
    });
  });
});
