import { expect, test } from "@playwright/test";

import type { HarnessStatus } from "../../src/mainview/harness-install-status";
import { SETTINGS_WINDOW_MIN_WIDTH } from "../desktop-window-sizes";
import {
  openSettingsWindow,
  unexpectedNativeCalls,
} from "./desktop-window-harness";
import { tauriInvocations } from "./tauri-ipc";

const harnesses: HarnessStatus[] = [
  { harness: "codex", state: { state: "ready", active: "0.180.0" } },
  { harness: "claude-code", state: { state: "ready", active: "2.1.354" } },
];
const email = "alex@example.com";
const connected = {
  state: "connected",
  email,
  accounts: [],
  sessionStored: true,
  plan: null,
} as const;
const signedIn = { state: "signed_in", version: "1.6.4" } as const;

test.afterEach(async ({ page }) => {
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

for (const platform of ["mac", "windows"] as const) {
  test(`subscription links, versions and keyboard actions on ${platform}`, async ({
    page,
  }) => {
    await openSettingsWindow(page, "agents", {
      platform,
      language: "en",
      scheme: platform === "mac" ? "dark" : "light",
      width: SETTINGS_WINDOW_MIN_WIDTH,
      agentFocus: "codex",
      subscriptions: {
        chatGpt: { ...connected, accounts: [] },
        claudeCode: { state: "signed_in", email: null, plan: null },
        antigravity: signedIn,
        harnesses,
      },
    });
    const group = page.locator('[data-settings-target="agents"]');
    const chat = group.locator('[data-settings-target="agents-codex"]');
    await expect(chat).toBeFocused();
    await expect(chat.getByText(email)).toBeVisible();
    const rows = group.getByRole("listitem");
    await expect(rows).toHaveCount(3);
    for (const row of await rows.all()) {
      await expect(
        row.locator('[data-slot="settings-row-control"]'),
      ).toHaveText("Signed in");
    }
    expect(
      await rows.evaluateAll(
        (items) => new Set(items.map((item) => item.clientHeight)).size,
      ),
    ).toBe(1);
    await expect(
      rows.last().getByRole("button", { name: "Antigravity" }),
    ).toHaveCount(1);
    await expect(rows.last().locator('[aria-haspopup="menu"]')).toHaveCount(0);
    const detail = chat.locator('[data-slot="dotted-detail"]');
    const version = page.getByText("Codex 0.180.0 installed");
    await expect(version).toBeHidden();
    await page.keyboard.press("Tab");
    await expect(detail).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(version).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(version).toBeHidden();
    await page.keyboard.press("Tab");
    const menu = chat.getByRole("button", { name: "Actions for ChatGPT" });
    await expect(menu).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("menuitem", { name: "Manage usage" }),
    ).toBeVisible();
    await page.keyboard.press("End");
    await expect(
      page.getByRole("menuitem", { name: "Sign out" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect
      .poll(
        async () =>
          (await tauriInvocations(page)).filter(
            (call) => call.command === "chatgpt_auth_disconnect",
          ).length,
      )
      .toBe(1);
    await expect(menu).toBeFocused();
  });
}

test("expired and signed-out rows keep the sign-in action and announce a terminal check", async ({
  page,
}) => {
  await openSettingsWindow(page, "agents", {
    platform: "windows",
    language: "en",
    scheme: "light",
    subscriptions: {
      chatGpt: {
        state: "needs_reconnect",
        email: null,
        sessionStored: false,
        accounts: [],
      },
      claudeCode: { state: "signed_out" },
      antigravity: { state: "signed_out", version: "1.6.4" },
      afterCheck: signedIn,
      harnesses,
    },
  });
  const group = page.locator('[data-settings-target="agents"]');
  await expect(group.getByText("Expired. Sign in again.")).toBeVisible();
  await expect(
    group.getByRole("button", { name: "Sign in", exact: true }),
  ).toHaveCount(2);
  const terminal = group.getByRole("listitem").last();
  const live = terminal.getByRole("status");
  await expect(live).toContainText("Run agy");
  await terminal.getByRole("button", { name: "Check again" }).click();
  await expect(live).toHaveText("Signed in");
  await expect(
    terminal.getByRole("button", { name: "Check again" }),
  ).toHaveCount(0);
});

test("install, retry and an older terminal keep their own instructions", async ({
  page,
}) => {
  await openSettingsWindow(page, "agents", {
    platform: "mac",
    language: "en",
    scheme: "dark",
    subscriptions: {
      chatGpt: { ...connected, accounts: [] },
      claudeCode: { state: "not_installed" },
      antigravity: { state: "too_old", version: "1.4.0" },
      harnesses: [
        {
          harness: "codex",
          state: {
            state: "failed",
            active: "0.179.0",
            reason: "download_failed",
          },
        },
        { harness: "claude-code", state: { state: "not_installed" } },
      ],
    },
  });
  const group = page.locator('[data-settings-target="agents"]');
  await expect(group.getByRole("alert")).toContainText(
    "Version 0.179.0 stays in use.",
  );
  await expect(group.getByRole("button", { name: "Try again" })).toBeEnabled();
  await expect(
    group.getByRole("button", { name: "Install", exact: true }),
  ).toBeEnabled();
  await expect(group.getByRole("status")).toContainText("Update Antigravity");
});

test("a Claude API key offers sign-out directly and ChatGPT retains all three account choices", async ({
  page,
}) => {
  await openSettingsWindow(page, "agents", {
    platform: "windows",
    language: "en",
    scheme: "light",
    subscriptions: {
      chatGpt: {
        state: "failed",
        reason: "different_account",
        accounts: [{ id: "remembered", email }],
        sessionStored: false,
      },
      claudeCode: { state: "api_key" },
      antigravity: signedIn,
      harnesses,
    },
  });
  const chat = page.locator('[data-settings-target="agents-codex"]');
  for (const name of [
    "Sign in",
    `Continue as ${email}`,
    "Use a different account",
  ]) {
    await expect(chat.getByRole("button", { name, exact: true })).toBeEnabled();
  }
  const claude = page.locator('[data-settings-target="agents-claude-code"]');
  await expect(claude.locator('[aria-haspopup="menu"]')).toHaveCount(0);
  await claude.getByRole("button", { name: "Sign out" }).click();
  await expect
    .poll(
      async () =>
        (await tauriInvocations(page)).filter(
          (call) => call.command === "claude_code_auth_sign_out",
        ).length,
    )
    .toBe(1);
});
