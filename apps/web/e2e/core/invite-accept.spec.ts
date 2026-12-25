import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { CORE_WORKFLOW } from "../core/workflows";
import { API_REQUEST_TIMEOUT_MS, E2E_API_ORIGIN } from "../helpers/api";
import {
  deleteAccountOf,
  enterMailedCode,
  requestCode,
} from "../helpers/auth-pages";
import { e2eEnv } from "../helpers/env";
import {
  readOrganizationMembers,
  readOrganizationSession,
} from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";

const sentInvitation = v.object({ id: v.string() });

test(
  "an invited person signs up from the link and joins with the role they were given",
  { tag: CORE_WORKFLOW.inviteAccept },
  async ({
    browser,
    browserErrors,
    colleague: member,
    ownOrganization,
    page,
    request,
  }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const email = `ludmila.horska-${randomUUID().slice(0, 8)}@stella.dev`;
    const membersPage = "/settings/organization/members";
    const invitedRow = page.getByRole("row").filter({ hasText: email });

    await page.goto(membersPage, { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Invite", exact: true })
      .first()
      .click(ready);
    const dialog = page.getByRole("dialog", { name: "Invite member" });
    await dialog.getByRole("textbox", { name: "Email address" }).fill(email);
    await dialog.getByRole("combobox", { name: "Role" }).click(ready);
    await page
      .getByRole("option", { name: "Intern", exact: true })
      .click(ready);
    const [sent] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            "/api/auth/organization/invite-member",
        ready,
      ),
      dialog
        .getByRole("button", { name: "Send invitation", exact: true })
        .click(ready),
    ]);
    expect(sent.ok()).toBe(true);
    const invitation = v.parse(sentInvitation, await sent.json());
    const link = `/auth/accept-invitation/${invitation.id}`;
    await expect(
      page
        .getByRole("region", { name: "Pending invitations" })
        .getByRole("row")
        .filter({ hasText: email }),
    ).toContainText("Intern", ready);
    const acceptAs = async (api: typeof request) => {
      const answer = await api.post(
        `${E2E_API_ORIGIN}/api/auth/organization/accept-invitation`,
        {
          data: { invitationId: invitation.id },
          headers: { origin: e2eEnv.webOrigin },
          timeout: API_REQUEST_TIMEOUT_MS,
        },
      );
      return { status: answer.status(), body: await answer.text() };
    };

    // The link reaches somebody else first.
    const other = await openBrowserOf({
      api: member.api,
      browser,
      browserErrors,
    });
    const invited = await openBrowserOf({ api: null, browser, browserErrors });
    const stopWatching = watchColleague(invited.context);
    const theirs = invited.page;
    try {
      browserErrors.expectCaptured(
        /status of 403 \(Forbidden\).*\/organization\/get-invitation/u,
      );
      await other.page.goto(link, { waitUntil: "commit" });
      await expect(
        other.page.getByRole("heading", {
          name: "This invitation is for another address",
          exact: true,
        }),
      ).toBeVisible(ready);
      await expect(other.page.getByText(email)).toHaveCount(0);
      await expect(
        other.page.getByRole("button", { name: "Join", exact: true }),
      ).toHaveCount(0);
      const refused = await acceptAs(member.api);
      expect(refused.status).toBe(403);
      expect(refused.body).not.toContain(email);

      await theirs.goto(link, { waitUntil: "commit" });
      await expect(
        theirs.getByRole("textbox", { name: "Email", exact: true }),
      ).toBeVisible(ready);
      await requestCode(theirs, email);
      await enterMailedCode(theirs, email);
      await expect(
        theirs.getByText(`${ownOrganization.email} invited you as an intern`),
      ).toBeVisible(ready);
      await theirs
        .getByRole("button", { name: "Join", exact: true })
        .click(ready);
      await expect(theirs).toHaveURL(/\/auth\/joined\/?$/u, ready);
      await theirs
        .getByRole("button", { name: "Open in the browser", exact: true })
        .click(ready);
      await expect(theirs).toHaveURL(/\/workspaces\/?$/u, ready);
      const joined = await readOrganizationSession(theirs.request);
      expect(joined.session.activeOrganizationId).toBe(
        ownOrganization.organizationId,
      );
      const members = await readOrganizationMembers(request);
      expect(members).toHaveLength(3);
      expect(
        members.find(({ user }) => user.id === joined.user.id),
      ).toMatchObject({
        role: "intern",
        user: { email },
      });

      // The owner sees them as a member, no longer as an invitation.
      await page.reload({ waitUntil: "commit" });
      await expect(invitedRow).toHaveCount(1, ready);
      await expect(invitedRow).toContainText("Intern");
      await expect(
        page.getByRole("region", { name: "Pending invitations" }),
      ).toHaveCount(0);

      // The link works once, on screen and in the API.
      browserErrors.expectCaptured(
        /status of 400 \(Bad Request\).*\/organization\/get-invitation/u,
      );
      await theirs.goto(link, { waitUntil: "commit" });
      await expect(
        theirs.getByRole("heading", {
          name: "This invitation is closed",
          exact: true,
        }),
      ).toBeVisible(ready);
      expect((await acceptAs(theirs.request)).status).toBe(400);
      expect(await readOrganizationMembers(request)).toEqual(members);
      await theirs.goto("/workspaces", { waitUntil: "commit" });
      await expect(theirs.locator('[data-slot="sidebar"]').first()).toBeVisible(
        ready,
      );
    } finally {
      stopWatching();
      // Closing a context runs its own checks, which may fail the journey.
      try {
        await Promise.all([other.close(), invited.close()]);
      } finally {
        await deleteAccountOf(email);
      }
    }
  },
);
