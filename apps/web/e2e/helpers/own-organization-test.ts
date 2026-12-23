import type { APIRequestContext } from "@playwright/test";
import { panic } from "better-result";

import { readOrganizationSession } from "./member-test";
import {
  createTemporaryOrganization,
  type TemporaryOrganization,
} from "./temporary-organization";
import { test as base } from "./test";

/**
 * Creating and deleting the organization together. Deleting waits up to two
 * minutes for the audit export, and still has to run after a test timed out.
 */
const OWN_ORGANIZATION_TIMEOUT_MS = 240_000;

type OwnOrganizationFixtures = {
  ownOrganization: TemporaryOrganization;
  /** A second person in the organization, with the member role. */
  colleague: { api: APIRequestContext; userId: string };
};

/**
 * `test` in an organization nobody else uses. `page` and `request` belong to
 * its owner, and it is deleted once they are closed, so nothing left over from
 * another run is in it and the test itself cleans nothing up.
 */
export const test = base.extend<OwnOrganizationFixtures>({
  ownOrganization: [
    async ({ baseURL }, runFixture) => {
      const organization = await createTemporaryOrganization({
        label: "own-organization",
        webUrl:
          baseURL ??
          panic("An organization of its own requires a web base URL"),
      });
      try {
        await runFixture(organization);
      } finally {
        await organization.cleanup();
      }
    },
    { timeout: OWN_ORGANIZATION_TIMEOUT_MS },
  ],
  storageState: async ({ ownOrganization }, runFixture) => {
    await runFixture(await ownOrganization.api.storageState());
  },
  colleague: async ({ ownOrganization }, runFixture) => {
    const api = await ownOrganization.addMember("colleague");
    const { user } = await readOrganizationSession(api);
    await runFixture({ api, userId: user.id });
  },
});
