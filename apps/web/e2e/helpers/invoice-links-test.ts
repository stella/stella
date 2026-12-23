import { request as playwrightRequest } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { E2E_API_ORIGIN } from "./api";
import { signInWithEmailOtp } from "./sign-in";
import { expect, test as base } from "./test";

const FEATURE_ACCESS_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../../.playwright/feature-access.json",
);

const fixtureSchema = v.object({
  invoiceLinks: v.object({ organizationId: v.string(), email: v.string() }),
});

/**
 * `test` as the owner of the organization that may send invoice links, which
 * apps/api/scripts/seed-e2e-feature-access.ts creates. Access is granted when
 * the API starts, so a test cannot create this organization, and sent invoices
 * stay on record in it. Each test therefore works in a new matter for a new
 * client and leaves the organization's settings as they are.
 */
export const test = base.extend({
  storageState: async ({ baseURL }, runFixture) => {
    const { invoiceLinks } = v.parse(
      fixtureSchema,
      JSON.parse(await readFile(FEATURE_ACCESS_FIXTURE, "utf-8")),
    );
    const api = await playwrightRequest.newContext({
      storageState: { cookies: [], origins: [] },
      extraHTTPHeaders: {
        origin: new URL(baseURL ?? panic("Signing in requires a web base URL"))
          .origin,
      },
    });
    try {
      await signInWithEmailOtp(api, invoiceLinks.email);
      const active = await api.post(
        `${E2E_API_ORIGIN}/api/auth/organization/set-active`,
        { data: { organizationId: invoiceLinks.organizationId } },
      );
      expect(active.ok(), await active.text()).toBe(true);
      await runFixture(await api.storageState());
    } finally {
      await api.dispose();
    }
  },
});
