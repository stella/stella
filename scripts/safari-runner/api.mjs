// The made-up person's own line to the API, past Safari.
import { request } from "@playwright/test";

import { E2E_API_ORIGIN } from "../../apps/web/e2e/helpers/api";
import { signInWithEmailOtp } from "../../apps/web/e2e/helpers/sign-in";

export const openApi = async (email) => {
  const api = await request.newContext({
    extraHTTPHeaders: {
      origin: process.env.WEB_ORIGIN ?? "http://localhost:3000",
    },
  });
  await signInWithEmailOtp(api, email);
  const auth = `${E2E_API_ORIGIN}/api/auth/organization`;
  const [organization] = await (await api.get(`${auth}/list`)).json();
  const active = await api.post(`${auth}/set-active`, {
    data: { organizationId: organization.id },
  });
  if (!active.ok()) {
    throw new Error(`choosing the organization: ${active.status()}`);
  }
  return api;
};
