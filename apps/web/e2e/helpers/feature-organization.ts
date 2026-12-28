import { request as playwrightRequest } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { API_REQUEST_TIMEOUT_MS, E2E_API_ORIGIN } from "./api";
import { signInWithEmailOtp } from "./sign-in";
import { expect } from "./test";

const FIXTURE_PATH = path.resolve(
  import.meta.dirname,
  "../../../../.playwright/feature-access.json",
);
const fixtureSchema = v.object({
  organizationId: v.string(),
  email: v.string(),
});

/**
 * A signed-in request context in the organization that holds the features
 * other organizations have to be granted. The caller disposes of it.
 */
export const signInToFeatureOrganization = async (webOrigin: string) => {
  const { organizationId, email } = v.parse(
    fixtureSchema,
    JSON.parse(await readFile(FIXTURE_PATH, "utf-8")),
  );
  const api = await playwrightRequest.newContext({
    extraHTTPHeaders: { origin: webOrigin },
  });
  await signInWithEmailOtp(api, email);
  const active = await api.post(
    `${E2E_API_ORIGIN}/api/auth/organization/set-active`,
    { data: { organizationId }, timeout: API_REQUEST_TIMEOUT_MS },
  );
  expect(active.ok(), await active.text()).toBe(true);
  return api;
};
