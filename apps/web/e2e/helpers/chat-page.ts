import type { Page } from "@playwright/test";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { expect } from "./test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const THREAD_ROUTE = /\/chat\/(?:workspaces\/[0-9a-f-]{36}\/)?[0-9a-f-]{36}$/u;

export const ask = async (page: Page, question: string) => {
  await page
    .locator('[role="textbox"][contenteditable="true"]')
    .fill(question, ready);
  await page
    .getByRole("button", { name: messages.chat.sendPrompt })
    .click(ready);
};

/** The path of the chat's own page, once its first message opened it. */
export const openedThread = async (page: Page) => {
  await expect(page).toHaveURL(THREAD_ROUTE, ready);
  return new URL(page.url()).pathname;
};

/** Regenerate shows on the latest answer only, and only once it has finished. */
export const retryOf = (page: Page, question: string) =>
  page
    .getByRole("log")
    .locator("[data-chat-turn-id]")
    .filter({ has: page.getByText(question, { exact: true }) })
    .getByRole("button", { name: messages.common.regenerate, exact: true });

/** A new chat with these questions answered, one after the other. */
export const converse = async (page: Page, questions: readonly string[]) => {
  await page.goto("/chat", { waitUntil: "commit" });
  for (const question of questions) {
    await ask(page, question);
    await expect(page).toHaveURL(THREAD_ROUTE, ready);
    await expect(retryOf(page, question)).toBeVisible(ready);
  }
  return await openedThread(page);
};
