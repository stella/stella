import { request as playwrightRequest } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";

import { API_REQUEST_TIMEOUT_MS, E2E_API_ORIGIN } from "./api";
import { deleteTestOrganization, readOrganizations } from "./organization";
import { signInWithEmailOtp } from "./sign-in";
import { deleteTemporaryUser } from "./temporary-organization";
import { expect, test as base } from "./test";

/**
 * Deleting an organization waits up to two minutes for its audit export, and
 * still has to run after a test timed out.
 */
const NEWCOMER_TIMEOUT_MS = 240_000;

/** Deletes the account of `email` with every organization it created. */
const removeNewcomer = async (email: string, webUrl: string) => {
  const api = await playwrightRequest.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: { origin: new URL(webUrl).origin },
  });
  try {
    await signInWithEmailOtp(api, email);
    for (const { id: organizationId } of await readOrganizations(api)) {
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
