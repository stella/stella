import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";

import { meRoute } from "@/api/handlers/me/routes";
import { resolveNotificationPreferences } from "@/api/lib/notifications/notification-preferences";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import { unique } from "@/api/tests/helpers/sso-identity-provider";

// timeout: real auth session creation runs against an in-process database.
setDefaultTimeout(120_000);

beforeAll(async () => {
  await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

describe("GET /v1/me/notification-preferences", () => {
  test("a member who changed nothing reads the defaults and no phone", async () => {
    const member = await createHumanSession({
      email: `notification-prefs-${unique()}@example.test`,
      orgName: `Firm ${unique()}`,
      orgSlugPrefix: "notification-prefs",
    });

    await using api = serveRoutesForTest(meRoute);
    const response = await api.fetch(
      new Request("http://localhost/me/notification-preferences", {
        headers: {
          cookie: member.cookieHeader,
          origin: "http://localhost:3000",
        },
      }),
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      preferences: resolveNotificationPreferences({}),
      pushDeviceRegistered: false,
    });
  });
});
