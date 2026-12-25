import {
  PROFESSIONAL_USE_STATEMENT_VERSION,
  PROFESSIONAL_USE_STATUS,
} from "@stll/api-contract/professional-use";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet } from "../helpers/api";
import { codeInput, enterMailedCode, requestCode } from "../helpers/auth-pages";
import {
  readOrganizationMembers,
  readOrganizationSession,
} from "../helpers/member-test";
import { test } from "../helpers/newcomer-test";
import { apiAnswer } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const TEAM = "Javorová Chambers";
const MATTER = "Lease of the mill house";

test(
  "a new person signs up, opens a first matter and finds it after signing in again",
  { tag: CORE_WORKFLOW.signUp },
  async ({ newcomer: { email }, page }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const statement = page.getByText(
      "By creating an account, you confirm that you use stella for professional purposes and understand that stella is a tool for legal professionals and not a substitute for legal advice.",
    );
    const heading = (name: string) =>
      page.getByRole("heading", { name, exact: true });
    const sidebar = page.locator('[data-slot="sidebar"]').first();

    await page.goto("/auth", { waitUntil: "commit" });
    await requestCode(page, email);
    await expect(statement).toBeVisible(ready);

    // The code page survives a reload: same address, same code.
    await page.reload({ waitUntil: "commit" });
    await expect(codeInput(page)).toBeVisible(ready);
    await expect(page.getByText(email).first()).toBeVisible(ready);
    await expect(statement).toBeVisible(ready);
    await enterMailedCode(page, email);

    await expect(heading("Name your team")).toBeVisible(ready);
    await page
      .getByRole("textbox", { name: "Team name", exact: true })
      .fill(TEAM);
    const forward = page.locator("[data-step-action=primary]");
    await forward.click(ready);
    for (const step of [
      "Where do you practice?",
      "Use the AI you already pay for",
      "Invite your team",
    ]) {
      await expect(heading(step)).toBeVisible(ready);
      await forward.click(ready);
    }
    await expect(heading("You're set")).toBeVisible(ready);
    await page
      .getByRole("button", { name: "Open in the browser", exact: true })
      .click(ready);
    await expect(sidebar).toBeVisible(ready);
    await expect(page).not.toHaveURL(/\/onboarding/u);

    const { session, user } = await readOrganizationSession(page.request);
    expect(await readOrganizationMembers(page.request)).toEqual([
      {
        id: expect.any(String),
        role: "owner",
        user: { email, id: user.id },
      },
    ]);
    expect(await apiGet(page.request, "/me/professional-use")).toMatchObject({
      status: PROFESSIONAL_USE_STATUS.accepted,
      statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION,
    });

    await page.goto("/workspaces", { waitUntil: "commit" });
    await page
      .getByRole("main")
      .getByRole("button", { name: "Create your first matter", exact: true })
      .click(ready);
    const dialog = page.getByRole("dialog", {
      name: "New matter",
      exact: true,
    });
    await dialog.getByRole("textbox", { name: "Matter name" }).fill(MATTER);
    await dialog
      .getByRole("button", { name: "Create new matter", exact: true })
      .click(ready);
    await expect(page).toHaveURL(/\/workspaces\/[0-9a-f-]{36}/u, ready);
    const matterId =
      /\/workspaces\/([0-9a-f-]{36})/u.exec(page.url())?.at(1) ?? "";

    const account = sidebar.getByRole("button").filter({ hasText: email });
    await account.click(ready);
    await expect(
      page.getByRole("menu").getByText(TEAM, { exact: true }).first(),
    ).toBeVisible(ready);
    await page
      .getByRole("menuitem", { name: "Sign out", exact: true })
      .click(ready);
    await expect(
      page.getByRole("textbox", { name: "Email", exact: true }),
    ).toBeVisible(ready);
    await expect(page.getByText(MATTER)).toHaveCount(0);
    const signedOut = await apiAnswer(page.request, {
      method: "GET",
      path: `/workspaces/${matterId}`,
    });
    expect(signedOut.status).toBe(401);
    expect(signedOut.body).not.toContain(MATTER);

    await requestCode(page, email);
    await enterMailedCode(page, email);
    await expect(sidebar).toBeVisible(ready);
    const again = await readOrganizationSession(page.request);
    expect(again.user.id).toBe(user.id);
    expect(again.session.activeOrganizationId).toBe(
      session.activeOrganizationId,
    );
    const matter = await apiGet<ApiOk<"v1/workspaces/:workspaceId", "get">>(
      page.request,
      `/workspaces/${matterId}`,
    );
    expect(matter.name).toBe(MATTER);
    await page.goto("/workspaces", { waitUntil: "commit" });
    await expect(
      page.getByRole("main").getByText(MATTER, { exact: true }).first(),
    ).toBeVisible(ready);
  },
);
