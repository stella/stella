import { request } from "@playwright/test";
// The made-up person's own line to the API, past Safari. One person gets six
// codes an hour, so the steps of a run share this sign-in.
import { existsSync } from "node:fs";

import { E2E_API_ORIGIN } from "../../apps/web/e2e/helpers/api";
import { signInWithEmailOtp } from "../../apps/web/e2e/helpers/sign-in";

export const openApi = async (email) => {
  const kept = process.env.API_STATE;
  const again = kept !== undefined && existsSync(kept);
  const api = await request.newContext({
    extraHTTPHeaders: {
      origin: process.env.WEB_ORIGIN ?? "http://localhost:3000",
    },
    ...(again ? { storageState: kept } : {}),
  });
  if (again) {
    return api;
  }
  await signInWithEmailOtp(api, email);
  const auth = `${E2E_API_ORIGIN}/api/auth/organization`;
  const [organization] = await (await api.get(`${auth}/list`)).json();
  const active = await api.post(`${auth}/set-active`, {
    data: { organizationId: organization.id },
  });
  if (!active.ok()) {
    throw new Error(`choosing the organization: ${active.status()}`);
  }
  if (kept !== undefined) {
    await api.storageState({ path: kept });
  }
  return api;
};
