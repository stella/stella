import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

import { codeInput, enterMailedCode } from "./auth-pages";
import { createAuthenticator } from "./authenticator";
import { whileSessionIsReplaced } from "./repeated-session-refusal";
import { expect } from "./test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

/**
 * Sets up an authenticator app on the account security page `page` shows, and
 * returns it with the recovery codes the person saved.
 */
export const setUpAuthenticator = async (page: Page, email: string) => {
  await page.getByRole("button", { name: "Turn on", exact: true }).click(ready);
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
  await whileSessionIsReplaced(page, async () => {
    await codeInput(page).fill(authenticator.code());
    await expect(dialog.getByText("Save your backup codes")).toBeVisible(ready);
  });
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
  return { authenticator, recoveryCode };
};
