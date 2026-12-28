import type { Page } from "@playwright/test";

import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import { apiGet } from "../helpers/api";
import { enterMailedCode, requestCode } from "../helpers/auth-pages";
import { setUpAuthenticator } from "../helpers/authenticator-setup";
import { loseFirstReply } from "../helpers/lost-reply";
import { readOrganizationSession } from "../helpers/member-test";
import { newMatterButton } from "../helpers/new-matter-button";
import { test as base } from "../helpers/own-organization-test";
import { apiAnswer, openBrowserOf } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const TEST_TIMEOUT_MS = 240_000;

const OLD_ADDRESS = "/admin/two-factor";
const RULE_PAGE = "/settings/organization/two-factor";
const SECURITY_PAGE = "/settings/account/security";
const RULE = "/organization-settings/two-factor";

// The rule is changed only soon after a sign-in, so the owner signs in on
// screen. An authenticator replaces the session it is set up in, so both people
// do that in a browser of their own and keep the other session for the cleanup.
const test = base.extend({
  storageState: async ({ ownOrganization: _organization }, runFixture) => {
    await runFixture({ cookies: [], origins: [] });
  },
});

const expectAt = async (page: Page, path: string, message?: string) => {
  await expect(page, message).toHaveURL(
    ({ pathname }) => pathname === path,
    ready,
  );
};

test(
  "an organization that requires an authenticator lets a member in only with one",
  { tag: CORE_WORKFLOW.twoFactorRequired },
  async ({
    browser,
    browserErrors,
    colleague,
    ownOrganization: { email },
    page,
  }) => {
    // timeout: two people sign in with mailed codes and set up authenticators.
    test.setTimeout(TEST_TIMEOUT_MS);
    const { user: member } = await readOrganizationSession(colleague.api);
    const rule = async () => {
      const { memberCounts, requirement } = await apiGet<
        ApiOk<"v1/organization-settings/two-factor", "get">
      >(page.request, RULE);
      return { ...memberCounts, requirement };
    };
    const toggle = page.getByRole("switch", {
      name: "Require two-factor authentication",
      exact: true,
    });
    const notSetUp = page.getByText(member.email, { exact: true });

    await page.goto(`/auth?redirectTo=${encodeURIComponent(OLD_ADDRESS)}`, {
      waitUntil: "commit",
    });
    await requestCode(page, email);
    await enterMailedCode(page, email);
    await expectAt(page, RULE_PAGE);
    await expect(
      page.getByText(
        "0 with an authenticator app, 0 through SSO, 2 not set up",
        { exact: true },
      ),
    ).toBeVisible(ready);
    await expect(notSetUp).toBeVisible();

    // An owner without an authenticator would lock themselves out.
    browserErrors.expectCaptured(
      /status of 400 \(Bad Request\).*\/v1\/organization-settings\/two-factor\/policy/u,
    );
    await toggle.click(ready);
    await expect(
      page
        .getByText(
          "Set up two-factor authentication for your own account first, or sign in through your organization's SSO.",
        )
        .first(),
      "an owner without an authenticator is told to set one up first",
    ).toBeVisible(ready);
    await expect(toggle).not.toBeChecked(ready);
    expect(await rule()).toMatchObject({ requirement: "optional" });

    await page.goto(SECURITY_PAGE, { waitUntil: "commit" });
    await setUpAuthenticator(page, email);

    // The rule is saved, but the page never hears of it.
    await page.goto(RULE_PAGE, { waitUntil: "commit" });
    await expect(toggle).not.toBeChecked(ready);
    await loseFirstReply(page, { method: "PUT", path: `/v1${RULE}/policy` });
    await toggle.click(ready);
    await expect
      .poll(async () => await rule(), ready)
      .toEqual({
        enrolled: 1,
        not_set_up: 1,
        requirement: "required",
        sso_identity: 0,
      });
    await page.reload({ waitUntil: "commit" });
    await expect(toggle).toBeChecked(ready);

    const matters = async () =>
      await apiAnswer(colleague.api, { method: "GET", path: "/workspaces" });
    const expectHeld = async () => {
      const answer = await matters();
      expectRefused({ call: "the list of matters", answer, status: 403 });
      expect(answer.body).toContain(TWO_FACTOR_SETUP_REQUIRED_CODE);
    };
    await expectHeld();

    // Taken back, the rule holds nobody; set again, it does.
    await toggle.click(ready);
    await expect(
      page.getByText("Two-factor authentication is no longer required").first(),
    ).toBeVisible(ready);
    await expect(toggle).not.toBeChecked(ready);
    expect((await matters()).status).toBe(200);
    await toggle.click(ready);
    await expect(
      page.getByText("Two-factor authentication is now required").first(),
    ).toBeVisible(ready);
    await expect(toggle).toBeChecked(ready);
    await expectHeld();

    // The colleague's page asks for matters and its other lists, and is
    // refused as well.
    browserErrors.expectCaptured(
      /status of 403 \(Forbidden\)(?: \(https?:\/\/[^/()\s]+\/v1\/inbox\/count\)$|.*\/(?:v1\/(?:workspaces|chat|notifications|organization-settings)\/|v1\/(?:notifications|organization-settings)\)|api\/auth\/organization\/get-active-member-role))/u,
    );
    const other = await openBrowserOf({
      api: null,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(other.context);
    const theirs = other.page;
    try {
      await theirs.goto(
        `/auth?redirectTo=${encodeURIComponent(SECURITY_PAGE)}`,
        { waitUntil: "commit" },
      );
      await requestCode(theirs, member.email);
      await enterMailedCode(theirs, member.email);
      await expectAt(theirs, SECURITY_PAGE);
      await theirs.goto("/workspaces", { waitUntil: "commit" });
      await expectAt(
        theirs,
        SECURITY_PAGE,
        "the colleague is held on the account security page",
      );
      await setUpAuthenticator(theirs, member.email);
      await theirs.goto("/workspaces", { waitUntil: "commit" });
      await expect(
        newMatterButton(theirs),
        "the colleague gets on to their matters",
      ).toBeVisible(ready);
      await expectAt(theirs, "/workspaces");
      expect(
        (
          await apiAnswer(theirs.request, {
            method: "GET",
            path: "/workspaces",
          })
        ).status,
      ).toBe(200);
    } finally {
      stopWatching();
      await other.close();
    }

    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByText(
        "2 with an authenticator app, 0 through SSO, 0 not set up",
        { exact: true },
      ),
    ).toBeVisible(ready);
    await expect(notSetUp).toHaveCount(0);
    await expect(toggle).toBeChecked();
    expect(await rule()).toEqual({
      enrolled: 2,
      not_set_up: 0,
      requirement: "required",
      sso_identity: 0,
    });
  },
);
