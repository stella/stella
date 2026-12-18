import {
  type APIRequestContext,
  request as playwrightRequest,
} from "@playwright/test";
import { panic } from "better-result";
import * as v from "valibot";

import { observeRead } from "../core/evidence";
import { E2E_API_ORIGIN } from "./api";
import { signInWithEmailOtp } from "./sign-in";
import { expect, test as base } from "./test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

// apps/api/scripts/seed-test-user.ts seeds this colleague as a member.
const MEMBER_EMAIL = "alice@stella.dev";

const sessionSchema = v.object({
  user: v.object({ id: v.string() }),
  session: v.object({ activeOrganizationId: v.string() }),
});

export const readOrganizationSession = async (api: APIRequestContext) =>
  await observeRead("GET", async () => {
    const response = await api.get(`${E2E_API_ORIGIN}/api/auth/get-session`, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      params: { disableCookieCache: "true" },
    });
    expect(response.ok()).toBe(true);
    const session = v.parse(sessionSchema, await response.json());
    return { response, value: session };
  });

type MemberFixtures = {
  member: { api: APIRequestContext; userId: string };
};

export const test = base.extend<MemberFixtures>({
  member: async ({ request, baseURL }, runFixture) => {
    const owner = await readOrganizationSession(request);
    const organizationId = owner.session.activeOrganizationId;
    const api = await playwrightRequest.newContext({
      extraHTTPHeaders: {
        origin: new URL(
          baseURL ?? panic("Member sign-in requires a web base URL"),
        ).origin,
      },
    });
    try {
      await signInWithEmailOtp(api, MEMBER_EMAIL);
      const activation = await api.post(
        `${E2E_API_ORIGIN}/api/auth/organization/set-active`,
        { data: { organizationId } },
      );
      expect(activation.ok()).toBe(true);
      const colleague = await readOrganizationSession(api);
      expect(colleague.session.activeOrganizationId).toBe(organizationId);
      expect(colleague.user.id).not.toBe(owner.user.id);
      await runFixture({ api, userId: colleague.user.id });
    } finally {
      await api.dispose();
    }
  },
});
