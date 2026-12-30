import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { ROUTE_ERROR_HEADING } from "../helpers/app-shell";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

test("combine models picker runs partial-failure consult, expands worker answer, resets one-shot, and hydrates on reload", async ({
  page,
}) => {
  await page.goto("/chat", { waitUntil: "commit" });

  const errorBoundary = page.getByRole("heading", {
    name: ROUTE_ERROR_HEADING,
  });

  const composer = page.getByRole("textbox", { name: /type your question/iu });
  await expect(composer).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(errorBoundary).toHaveCount(0);

  const modelChip = page.locator('[data-composer-chip="model"]');
  await modelChip.click();
  await page
    .getByRole("menuitem", { name: "Combine models", exact: true })
    .click();

  const candidateButtons = page.locator(
    '[role="dialog"] button[aria-pressed="false"]',
  );
  // At least two models can be chosen.
  await expect(candidateButtons.nth(1)).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  await candidateButtons.nth(0).click();
  await candidateButtons.nth(0).click();

  await expect(modelChip).toContainText("2 models");
  await page.keyboard.press("Escape");

  const runNonce = crypto.randomUUID();
  await composer.click();
  await composer.pressSequentially(
    `${MOCK_CHAT_PROMPT.consultPartialFailure} [${runNonce}]`,
  );
  await page.getByRole("button", { name: "Send message" }).click();

  await expect(page).toHaveURL(
    /\/chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
  );

  const transcript = page.getByRole("log");

  // Wait for the consult card and synthesized answer to finish.
  await expect(transcript).toContainText("Combined models", {
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(transcript).toContainText("Synthesized multi-model answer.", {
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(
    transcript.getByRole("button", { name: messages.common.regenerate }),
  ).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  // One-shot consult resets after send (no "2 models" badge left active).
  await expect(modelChip).not.toContainText("2 models");

  // One worker failed visibly and the other succeeded and expands to its full answer.
  await expect(transcript).toContainText("Failed");
  const expandWorkers = async () => {
    const triggers = transcript.locator("li button[aria-expanded]");
    await expect(triggers).toHaveCount(2);
    for (const index of [0, 1]) {
      const trigger = triggers.nth(index);
      await trigger.click();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
    }
    await expect(
      transcript.locator('li button[aria-expanded="true"]'),
    ).toHaveCount(2);
    await expect(transcript).toContainText("Final consulted analysis.");
  };
  await expandWorkers();
  await expect(transcript.getByRole("button", { name: "Resend" })).toHaveCount(
    0,
  );
  await expect(errorBoundary).toHaveCount(0);

  // Reload the thread and verify the persisted consult card + worker answer hydrate.
  await page.reload({ waitUntil: "commit" });
  await expect(transcript).toContainText("Combined models", {
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(transcript).toContainText("Synthesized multi-model answer.", {
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(transcript).toContainText("Failed");

  await expandWorkers();
  await expect(transcript.getByRole("button", { name: "Resend" })).toHaveCount(
    0,
  );
  await expect(errorBoundary).toHaveCount(0);
});
