import { ROUTE_ERROR_HEADING } from "../helpers/app-shell";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

// Marker recognized by the mock AI adapter (apps/api/src/dev/register-mock-ai.ts,
// E2E_CONSULT_PARTIAL_FAILURE_MARKER): first consulted worker streams a paced
// live preview and finishes, second returns an empty completion (`Failed`), and
// the synthesizer emits the final answer.
const CONSULT_PARTIAL_FAILURE_MARKER =
  "Combine models with one worker failing please";

test("combine models picker runs partial-failure consult, expands worker answer, resets one-shot, and hydrates on reload", async ({
  page,
}) => {
  await page.goto("/chat", { waitUntil: "commit" });

  const errorBoundary = page.getByRole("heading", {
    name: ROUTE_ERROR_HEADING,
  });
  await expect(errorBoundary).toHaveCount(0);

  const composer = page.getByRole("textbox", { name: /type your question/iu });
  await expect(composer).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  // Open the "Combine models" picker and select the first two available models.
  // Exact: the prompt sent below opens with the same words, and a button that
  // shows it would match a substring.
  const combineButton = page.getByRole("button", {
    name: "Combine models",
    exact: true,
  });
  await expect(combineButton).toBeVisible();
  await combineButton.click();

  const candidateButtons = page.locator(
    '[role="dialog"] button[aria-pressed="false"]',
  );
  await expect(candidateButtons.first()).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  expect(await candidateButtons.count()).toBeGreaterThanOrEqual(2);

  await candidateButtons.nth(0).click();
  await candidateButtons.nth(0).click();

  await expect(combineButton).toContainText("2 models");
  await page.keyboard.press("Escape");

  const runNonce = crypto.randomUUID();
  await composer.click();
  await composer.pressSequentially(
    `${CONSULT_PARTIAL_FAILURE_MARKER} [${runNonce}]`,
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
  await expect(transcript.getByRole("button", { name: "Retry" })).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  // One-shot consult resets after send (no "2 models" badge left active).
  await expect(combineButton).not.toContainText("2 models");

  // One worker failed visibly and the other succeeded and expands to its full answer.
  await expect(transcript).toContainText("Failed");
  const workerTriggers = transcript.locator("li button[aria-expanded]");
  await expect(workerTriggers).toHaveCount(2);

  // Expand both worker rows and assert the succeeded worker's answer is shown.
  await workerTriggers.nth(0).click();
  await workerTriggers.nth(1).click();
  await expect(transcript).toContainText("Final consulted analysis.");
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

  const reloadedTriggers = transcript.locator("li button[aria-expanded]");
  await expect(reloadedTriggers).toHaveCount(2);
  await reloadedTriggers.nth(0).click();
  await reloadedTriggers.nth(1).click();
  await expect(transcript).toContainText("Final consulted analysis.");
  await expect(transcript.getByRole("button", { name: "Resend" })).toHaveCount(
    0,
  );
  await expect(errorBoundary).toHaveCount(0);
});
