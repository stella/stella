import {
  type APIRequestContext,
  request as playwrightRequest,
} from "@playwright/test";
import { panic } from "better-result";
import * as v from "valibot";

import { observeRead } from "../core/evidence";
import { API_REQUEST_TIMEOUT_MS, E2E_API_ORIGIN } from "./api";
import { signInWithEmailOtp } from "./sign-in";
import { expect, test as base } from "./test";

// apps/api/scripts/seed-test-user.ts seeds this colleague as a member.
const MEMBER_EMAIL = "alice@stella.dev";

const sessionSchema = v.object({
  user: v.object({
    id: v.string(),
    name: v.string(),
    email: v.string(),
    preferredName: v.nullish(v.string()),
    wordEditShortcut: v.nullish(v.string()),
    timezoneId: v.nullish(v.string()),
  }),
  session: v.object({ activeOrganizationId: v.string() }),
});

export const readOrganizationSession = async (api: APIRequestContext) =>
  await observeRead("GET", async () => {
    const response = await api.get(`${E2E_API_ORIGIN}/api/auth/get-session`, {
      timeout: API_REQUEST_TIMEOUT_MS,
      params: { disableCookieCache: "true" },
    });
    expect(response.ok()).toBe(true);
    const session = v.parse(sessionSchema, await response.json());
    return { response, value: session };
  });

const memberList = v.object({
  members: v.array(
    v.object({
      id: v.string(),
      role: v.string(),
      user: v.object({ email: v.string(), id: v.string() }),
    }),
  ),
});

/** Everyone in the active organization of the person signed in on `api`. */
export const readOrganizationMembers = async (api: APIRequestContext) =>
  await observeRead("GET", async () => {
    const response = await api.get(
      `${E2E_API_ORIGIN}/api/auth/organization/list-members`,
      { timeout: API_REQUEST_TIMEOUT_MS },
    );
    expect(response.ok(), await response.text()).toBe(true);
    const { members } = v.parse(memberList, await response.json());
    return { response, value: members };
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
