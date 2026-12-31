import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const LONG_REVIEW_REQUEST = Array.from(
  { length: 24 },
  (_, index) =>
    `Review provision ${String(index + 1)} of the agreement for its statutory grounds, the interests it protects, and the consequences of invalidity.`,
).join("\n\n");

test("transcript fade appears only while content remains below the viewport", async ({
  page,
}) => {
  await page.setViewportSize({ width: 960, height: 540 });
  await page.goto("/chat", { waitUntil: "commit" });
  const composer = page.locator('[role="textbox"][contenteditable="true"]');
  await expect(composer).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await composer.fill(LONG_REVIEW_REQUEST);
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/u, {
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  const transcript = page.getByRole("log");
  await expect(
    transcript.getByRole("button", { name: messages.common.regenerate }),
  ).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  const viewport = transcript.locator('[data-slot="scroll-area-viewport"]');
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
  });
  await transcript
    .getByRole("button", { name: messages.common.showMore })
    .click();
  await expect(
    transcript.getByRole("button", { name: messages.common.showLess }),
  ).toBeVisible();
  const fade = page.locator("[data-chat-bottom-fade]");
  await expect(fade).toBeVisible();
  await expect(
    transcript.getByText(/^Review provision 1 of the agreement/u).first(),
  ).toBeInViewport();
  expect(
    await viewport.evaluate(
      (element) => element.scrollHeight - element.clientHeight,
    ),
  ).toBeGreaterThan(200);
  await viewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(fade).toBeHidden();

  await viewport.hover();
  await page.mouse.wheel(0, -300);
  await expect(fade).toBeVisible();
  const clearance = await viewport.evaluate((element) => {
    const content = element.querySelector('[data-slot="conversation-content"]');
    const fadeElement = document.querySelector("[data-chat-bottom-fade]");
    if (content === null || fadeElement === null) {
      throw new Error("Transcript clearance elements are missing");
    }
    return {
      padding: Number.parseFloat(getComputedStyle(content).paddingBottom),
      fade: fadeElement.getBoundingClientRect().height,
    };
  });
  expect(clearance.padding).toBeGreaterThanOrEqual(clearance.fade);
  await viewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(fade).toBeHidden();

  await composer.fill(MOCK_CHAT_PROMPT.cancel);
  await page.getByRole("button", { name: "Send message" }).click();
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await expect(stop).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(
    transcript.getByText("This mock reply streams back", { exact: false }),
  ).toBeVisible();
  await expect(fade).toBeHidden();
  await stop.click();
  await expect(stop).toBeHidden({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(fade).toBeHidden();
});
