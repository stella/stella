import {
  type APIRequestContext,
  request as playwrightRequest,
} from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { API_REQUEST_TIMEOUT_MS, E2E_API_ORIGIN } from "./api";
import { deleteTestOrganization } from "./organization";
import { signInWithEmailOtp } from "./sign-in";
import { deleteTemporaryUser } from "./temporary-organization";
import { expect, test as base } from "./test";

/**
 * Deleting an organization waits up to two minutes for its audit export, and
 * still has to run after a test timed out.
 */
const NEWCOMER_TIMEOUT_MS = 240_000;

const organizationList = v.array(v.object({ id: v.string() }));

/** The organizations of the person signed in on `api`. */
const readOrganizationIds = async (api: APIRequestContext) => {
  const response = await api.get(
    `${E2E_API_ORIGIN}/api/auth/organization/list`,
    { timeout: API_REQUEST_TIMEOUT_MS },
  );
  expect(response.ok(), await response.text()).toBe(true);
  return v
    .parse(organizationList, await response.json())
    .map((organization) => organization.id);
};

/** Deletes the account of `email` with every organization it created. */
const removeNewcomer = async (email: string, webUrl: string) => {
  const api = await playwrightRequest.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: { origin: new URL(webUrl).origin },
  });
  try {
    await signInWithEmailOtp(api, email);
    for (const organizationId of await readOrganizationIds(api)) {
      const activated = await api.post(
        `${E2E_API_ORIGIN}/api/auth/organization/set-active`,
        { data: { organizationId }, timeout: API_REQUEST_TIMEOUT_MS },
      );
      expect(activated.ok(), await activated.text()).toBe(true);
      await deleteTestOrganization(api, organizationId);
    }
    await deleteTemporaryUser(api, email);
  } finally {
    await api.dispose();
  }
};

type NewcomerFixtures = {
  /** An address nobody has used. Its account may only create organizations. */
  newcomer: { email: string };
};

/** `test` for somebody without an account: `page` starts signed out. */
export const test = base.extend<NewcomerFixtures>({
  newcomer: [
    async ({ baseURL }, runFixture) => {
      const webUrl =
        baseURL ?? panic("A newcomer's account requires a web base URL");
      const email = `newcomer-${randomUUID().slice(0, 8)}@stella.dev`;
      try {
        await runFixture({ email });
      } finally {
        await removeNewcomer(email, webUrl);
      }
    },
    { timeout: NEWCOMER_TIMEOUT_MS },
  ],
  // Depends on the newcomer, so the browser closes before the account goes.
  storageState: async ({ newcomer: _newcomer }, runFixture) => {
    await runFixture({ cookies: [], origins: [] });
  },
});
