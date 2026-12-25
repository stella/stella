import type { APIRequestContext } from "@playwright/test";
import { readFile } from "node:fs/promises";
import * as v from "valibot";

import { CORE_WORKFLOW } from "../core/workflows";
import { API_REQUEST_TIMEOUT_MS, E2E_API_ORIGIN } from "../helpers/api";
import { codeInput, enterMailedCode, requestCode } from "../helpers/auth-pages";
import { createAuthenticator } from "../helpers/authenticator";
import { readOrganizationSession } from "../helpers/member-test";
import { test as base } from "../helpers/own-organization-test";
import { apiAnswer, openBrowserOf } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { observeRead } from "./evidence";

const SECURITY_PAGE = "/settings/account/security";
const OTHER_DEVICE = {
  name: "Firefox on Windows",
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0",
};

const deviceList = v.array(
  v.object({ id: v.string(), userAgent: v.nullish(v.string()) }),
);

// The owner signs in on screen. The organization keeps its own session for the
// cleanup, which no step here ends.
const test = base.extend({
  storageState: async ({ ownOrganization: _organization }, runFixture) => {
    await runFixture({ cookies: [], origins: [] });
  },
});

test(
  "an authenticator guards sign-in, a recovery code works once and a device can be signed out",
  { tag: CORE_WORKFLOW.twoFactor },
  async ({ browser, browserErrors, ownOrganization: { email }, page }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const signInPath = `/auth?redirectTo=${encodeURIComponent(SECURITY_PAGE)}`;
    const readDevices = async () =>
      await observeRead("GET", async () => {
        const response = await page.request.get(
          `${E2E_API_ORIGIN}/api/auth/list-sessions`,
          {
            timeout: API_REQUEST_TIMEOUT_MS,
          },
        );
        expect(response.ok(), await response.text()).toBe(true);
        return { response, value: v.parse(deviceList, await response.json()) };
      });

    await page.goto(signInPath, { waitUntil: "commit" });
    await requestCode(page, email);
    await enterMailedCode(page, email);
    const turnOn = page.getByRole("button", { name: "Turn on", exact: true });
    await turnOn.click(ready);

    const dialog = page.getByRole("dialog", {
      name: "Set up two-factor authentication",
    });
    await dialog
      .getByRole("button", {
        name: "Enable two-factor authentication",
        exact: true,
      })
      .click(ready);
    await expect(codeInput(page)).toBeVisible(ready);
    await enterMailedCode(page, email);
    await expect(dialog.getByText("Setup key", { exact: true })).toBeVisible(
      ready,
    );
    const authenticator = createAuthenticator(
      (await dialog.locator("code").textContent()) ?? "",
    );
    await dialog.getByRole("button", { name: "Next", exact: true }).click();
    await codeInput(page).fill(authenticator.code());
    await expect(dialog.getByText("Save your backup codes")).toBeVisible(ready);
    const [download] = await Promise.all([
      page.waitForEvent("download", ready),
      dialog
        .getByRole("button", { name: "Download as text file", exact: true })
        .click(),
    ]);
    const recoveryCodes = (await readFile(await download.path(), "utf-8"))
      .split("\n")
      .filter((line) => line !== "");
    const [recoveryCode = ""] = recoveryCodes;
    expect(new Set(recoveryCodes).size).toBeGreaterThan(1);
    await expect(dialog.getByText(recoveryCode, { exact: true })).toBeVisible();
    await dialog
      .getByRole("button", { name: "I have saved these codes", exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByRole("button", {
        name: "Regenerate backup codes",
        exact: true,
      }),
    ).toBeVisible(ready);
    await expect(turnOn).toHaveCount(0);

    await page.goto("/workspaces", { waitUntil: "commit" });
    await page
      .locator('[data-slot="sidebar"]')
      .first()
      .getByRole("button")
      .filter({ hasText: email })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Sign out", exact: true })
      .click(ready);
    await expect(
      page.getByRole("textbox", { name: "Email", exact: true }),
    ).toBeVisible(ready);

    // The mailed code alone opens nothing.
    await page.goto(signInPath, { waitUntil: "commit" });
    await requestCode(page, email);
    await enterMailedCode(page, email);
    const challenge = page.getByRole("heading", {
      name: "Verify your identity",
      exact: true,
    });
    await expect(challenge).toBeVisible(ready);
    const expectSignedOut = async (api: APIRequestContext) => {
      expectRefused({
        call: "the list of matters",
        answer: await apiAnswer(api, { method: "GET", path: "/workspaces" }),
        status: 401,
      });
    };
    await expectSignedOut(page.request);

    browserErrors.expectCaptured(/status of 401 \(Unauthorized\)/u);
    await codeInput(page).fill(authenticator.wrongCode());
    await expect(
      page.getByText("Invalid verification code. Try again.").first(),
    ).toBeVisible(ready);
    await expect(codeInput(page)).toHaveValue("");
    await expectSignedOut(page.request);
    await codeInput(page).fill(authenticator.code());
    await expect(
      page.getByRole("button", {
        name: "Regenerate backup codes",
        exact: true,
      }),
    ).toBeVisible(ready);
    const mine = await readOrganizationSession(page.request);

    const other = await openBrowserOf({
      api: null,
      browser,
      browserErrors,
      userAgent: OTHER_DEVICE.userAgent,
    });
    const theirs = other.page;
    const enterRecoveryCode = async () => {
      await theirs.goto("/auth", { waitUntil: "commit" });
      await requestCode(theirs, email);
      await enterMailedCode(theirs, email);
      await theirs
        .getByRole("button", { name: "Use a backup code instead", exact: true })
        .click(ready);
      await theirs
        .getByRole("textbox", { name: "Enter backup code", exact: true })
        .fill(recoveryCode);
      await theirs
        .getByRole("button", { name: "Verify", exact: true })
        .click(ready);
    };
    try {
      await enterRecoveryCode();
      await expect(theirs.locator('[data-slot="sidebar"]').first()).toBeVisible(
        ready,
      );
      expect((await readOrganizationSession(theirs.request)).user.id).toBe(
        mine.user.id,
      );
      const isOther = ({
        userAgent,
      }: {
        userAgent?: string | null | undefined;
      }) => userAgent === OTHER_DEVICE.userAgent;
      const before = await readDevices();
      expect(before.filter(isOther)).toHaveLength(1);

      await page.reload({ waitUntil: "commit" });
      const actions = page.getByRole("button", {
        name: `More actions: ${OTHER_DEVICE.name}`,
        exact: true,
      });
      await actions.click(ready);
      await page
        .getByRole("menuitem", { name: "Sign out", exact: true })
        .click(ready);
      await expect(page.getByText("Device signed out").first()).toBeVisible(
        ready,
      );
      await expect(
        actions,
        "the signed-out device leaves the list",
      ).toHaveCount(0, ready);
      const deviceIds = (devices: typeof before) =>
        devices.map(({ id }) => id).toSorted();
      expect(deviceIds(await readDevices())).toEqual(
        deviceIds(before.filter((device) => !isOther(device))),
      );

      await expectSignedOut(other.context.request);
      await theirs.reload({ waitUntil: "commit" });
      await expect(
        theirs.getByRole("textbox", { name: "Email", exact: true }),
      ).toBeVisible(ready);
      await enterRecoveryCode();
      await expect(
        theirs.getByText("Invalid backup code. Try again.").first(),
      ).toBeVisible(ready);
      await expectSignedOut(other.context.request);
    } finally {
      await other.close();
    }
  },
);
