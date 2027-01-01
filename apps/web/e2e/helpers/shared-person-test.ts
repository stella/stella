import { request as playwrightRequest } from "@playwright/test";

import { e2eEnv } from "./env";
import { signInWithEmailOtp } from "./sign-in";
import {
  createTemporaryOrganization,
  type TemporaryOrganization,
} from "./temporary-organization";
import { test as base } from "./test";
import { activateOrganization } from "./two-organizations-test";

/** Deleting the organization waits up to two minutes for the audit export. */
const SHARED_PERSON_TIMEOUT_MS = 240_000;

/**
 * `test` for one person and their organization, shared by all tests of a
 * worker: the server limits how many new accounts one address may ask for, and
 * how many codes one account. A test that signs out needs its `own` session,
 * which takes a code; the `shared` one deletes the organization afterwards.
 */
export const test = base.extend<
  { browserSession: "own" | "shared" },
  { person: TemporaryOrganization }
>({
  browserSession: ["own", { option: true }],
  person: [
    async ({ browserName }, runFixture) => {
      const person = await createTemporaryOrganization({
        label: `shared-${browserName}`,
        webUrl: e2eEnv.webOrigin,
      });
      try {
        await runFixture(person);
      } finally {
        await person.cleanup();
      }
    },
    { scope: "worker", timeout: SHARED_PERSON_TIMEOUT_MS },
  ],
  storageState: async ({ browserSession, person }, runFixture) => {
    if (browserSession === "shared") {
      await runFixture(await person.api.storageState());
      return;
    }
    const session = await playwrightRequest.newContext({
      storageState: { cookies: [], origins: [] },
      extraHTTPHeaders: { origin: new URL(e2eEnv.webOrigin).origin },
    });
    try {
      await signInWithEmailOtp(session, person.email);
      await activateOrganization(session, person.organizationId);
      await runFixture(await session.storageState());
    } finally {
      await session.dispose();
    }
  },
});
