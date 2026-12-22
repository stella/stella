import { request as playwrightRequest } from "@playwright/test";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { organizationCreateOutputSchema } from "@stll/api-contract/organization-create";

import { CORE_WORKFLOW } from "../core/workflows";
import { readOrganizationSession } from "../helpers/member-test";
import { signInWithEmailOtp } from "../helpers/sign-in";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const API_BASE_URL = process.env["E2E_API_URL"] ?? "http://localhost:3001";
const WEB_BASE_URL = process.env["E2E_WEB_URL"] ?? "http://localhost:3000";

const createOrganizationSelectionSession = async ({
  email,
  primaryOrganization,
  secondaryOrganization,
}: {
  email: string;
  primaryOrganization: { name: string; slug: string };
  secondaryOrganization: { name: string; slug: string };
}) => {
  const requestOptions = {
    extraHTTPHeaders: { origin: new URL(WEB_BASE_URL).origin },
  };
  const loginApi = await playwrightRequest.newContext(requestOptions);
  try {
    await signInWithEmailOtp(loginApi, email);
    // Two real memberships make the route show its picker instead of
    // auto-selecting the sole organization. Neither create activates its
    // organization, so the stored session has none, as after a fresh sign-in.
    const primaryCreateResponse = await loginApi.post(
      `${API_BASE_URL}/v1/organizations`,
      {
        data: primaryOrganization,
        headers: {
          "Idempotency-Key": primaryOrganization.slug,
          [CAPABILITY_REQUEST_HEADER]: "organizations.create",
        },
      },
    );
    expect(primaryCreateResponse.ok(), await primaryCreateResponse.text()).toBe(
      true,
    );
    const secondaryCreateResponse = await loginApi.post(
      `${API_BASE_URL}/v1/organizations`,
      {
        data: secondaryOrganization,
        headers: {
          "Idempotency-Key": secondaryOrganization.slug,
          [CAPABILITY_REQUEST_HEADER]: "organizations.create",
        },
      },
    );
    expect(
      secondaryCreateResponse.ok(),
      await secondaryCreateResponse.text(),
    ).toBe(true);
    const storedSession = await loginApi.get(
      `${API_BASE_URL}/api/auth/get-session`,
      { params: { disableCookieCache: "true" } },
    );
    expect(storedSession.ok()).toBe(true);
    expect(await storedSession.json()).toMatchObject({
      session: { activeOrganizationId: null },
    });
    const { organizationId } = v.parse(
      organizationCreateOutputSchema,
      await primaryCreateResponse.json(),
    );
    return { organizationId, storageState: await loginApi.storageState() };
  } finally {
    await loginApi.dispose();
  }
};

test(
  "selecting an organization completes login and renders the destination",
  { tag: CORE_WORKFLOW.organizationLogin },
  async ({ page }) => {
    const testToken = randomUUID().slice(0, 8);
    const organizationName = `Northbridge Legal ${testToken}`;
    const { organizationId, storageState } =
      await createOrganizationSelectionSession({
        email: `organization-login-${testToken}@stella.dev`,
        primaryOrganization: {
          name: organizationName,
          slug: `northbridge-legal-${testToken}`,
        },
        secondaryOrganization: {
          name: `Northbridge Support ${testToken}`,
          slug: `northbridge-support-${testToken}`,
        },
      });
    await page.context().clearCookies();
    await page.context().addCookies(storageState.cookies);

    await page.goto("/auth/organization?redirectTo=%2Fchat", {
      waitUntil: "commit",
    });
    const organization = page.getByRole("button", {
      name: organizationName,
    });
    await expect(organization).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await organization.click();

    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    await expect(page).toHaveURL(/\/chat\/?$/u, ready);
    await expect(composer).toBeVisible(ready);
    await page.reload({ waitUntil: "commit" });
    await expect(composer).toBeVisible(ready);
    const { session } = await readOrganizationSession(page.request);
    expect(session.activeOrganizationId).toBe(organizationId);
  },
);
