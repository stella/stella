import type { Page } from "@playwright/test";

import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import {
  agentLog,
  AGENTS,
  chooseRunOn,
  composer,
  expandTranscript,
  expectTurnsFinished,
  messagesReceived,
  openNewChat,
  send,
  setComputerOnline,
  stopButton,
  THREAD_URL,
  transcript,
} from "./computer";
import { localRunTags } from "./scenarios";

// The stand-in CLIs' `steered` scenario starts a command, waits for a
// message written mid-turn (Codex `turn/steer`, Claude Code a user line it
// echoes back), then answers "Checked the annex as well.".
// `steered_over_approval` asks to run `rm draft.md` first and waits for the
// message after the member's decision.
const STEER_TEXT = "Also check the annex";
const STEERED_LABEL = "Sent while the agent was working";

/**
 * The steered message's own caption in the answer, once the finished turn's
 * steps are open (the turn's live status can say the same while it works).
 */
const expectSteeredInAnswer = async (page: Page) => {
  await expectTurnsFinished(page, 1);
  await expandTranscript(page);
  const steered = transcript(page)
    .locator("figure")
    .filter({ has: page.locator("figcaption", { hasText: STEERED_LABEL }) });
  await expect(steered).toBeVisible();
  // The member's words exactly as written: no character lost, no markup.
  await expect(steered.locator("p")).toHaveText(STEER_TEXT);
};

/**
 * Whether the agent was handed `STEER_TEXT` as a value of its own, exactly:
 * a quoted JSON string, so a lost character or wrapping markup misses.
 */
const agentReceivedSteerText = (log: ReturnType<typeof agentLog>) =>
  messagesReceived(log).some((message) =>
    message.includes(JSON.stringify(STEER_TEXT)),
  );

/**
 * The composer's send while a turn runs, named for what it does: shown once a
 * draft is typed, it says the turn takes the message once the turn can.
 */
const steerButton = (page: Page) =>
  page.getByRole("button", { name: "Send to the agent while it works" });

const typeIntoComposer = async (page: Page, text: string) => {
  await composer(page).focus();
  await composer(page).pressSequentially(text);
};

/**
 * The first send of a new chat moves to the chat's own page, and its turn
 * starts there: a draft is typed into that page's composer once the turn
 * runs, as a member sees Stop before writing on.
 */
const waitForWorkingTurn = async (page: Page) => {
  await expect(page).toHaveURL(THREAD_URL, {
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(stopButton(page)).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
};

test.beforeEach(async ({ request }) => {
  await setComputerOnline(request, true);
});

for (const agent of ["codex", "claude-code"] as const) {
  const { name } = AGENTS[agent];

  test(
    `${name} takes a message tapped in while it works`,
    {
      tag: localRunTags({
        group: "capability",
        scenario: "steer",
        harnesses: [agent],
        case: "while-working",
      }),
    },
    async ({ page }) => {
      const log = agentLog(agent);
      await openNewChat(page);
      await chooseRunOn(page, { place: "computer", agent, model: "steered" });
      await send(page, "Review the lease");
      await waitForWorkingTurn(page);

      // While the agent works, the send beside Stop (a phone's only send)
      // steers, as Enter does.
      await typeIntoComposer(page, STEER_TEXT);
      await expect(steerButton(page)).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await steerButton(page).click();

      await expect(transcript(page)).toContainText(
        "Checked the annex as well.",
        {
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        },
      );
      // The message sits in the answer as the member's own words, and the
      // turn was not stopped and started again: one answer holds both.
      await expectSteeredInAnswer(page);
      expect(agentReceivedSteerText(log)).toBe(true);
      await expect(steerButton(page)).toHaveCount(0);
    },
  );

  test(
    `${name} takes a message typed while a new chat opens, as written`,
    {
      tag: localRunTags({
        group: "capability",
        scenario: "steer",
        harnesses: [agent],
        case: "while-the-chat-opens",
      }),
    },
    async ({ page }) => {
      const log = agentLog(agent);
      await openNewChat(page);
      await chooseRunOn(page, { place: "computer", agent, model: "steered" });
      await send(page, "Review the lease");
      // No wait for the chat's own page: the member writes on at once, while
      // the first send moves the new chat there.
      await typeIntoComposer(page, STEER_TEXT);
      await expect(page).toHaveURL(THREAD_URL, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await expect(composer(page)).toHaveText(STEER_TEXT);
      await expect(steerButton(page)).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await steerButton(page).click();

      await expect(transcript(page)).toContainText(
        "Checked the annex as well.",
        {
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        },
      );
      await expectSteeredInAnswer(page);
      expect(agentReceivedSteerText(log)).toBe(true);
    },
  );

  test(
    `${name} is told no to its request when a message is sent over it, and goes on with the message`,
    {
      tag: localRunTags({
        group: "capability",
        scenario: "steer",
        harnesses: [agent],
        case: "over-a-request",
      }),
    },
    async ({ page }) => {
      const log = agentLog(agent);
      await openNewChat(page);
      await chooseRunOn(page, {
        place: "computer",
        agent,
        model: "steered_over_approval",
      });
      await send(page, "Remove the draft");
      await expect(
        transcript(page).getByRole("button", { name: "Allow once" }),
      ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });

      await typeIntoComposer(page, STEER_TEXT);
      await composer(page).press("Enter");

      // The request is declined in the transcript, as the member's own Deny
      // would decline it, and the message follows it in the same answer.
      await expect(transcript(page)).toContainText(
        "Left the draft and checked the annex.",
        { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
      );
      await expectSteeredInAnswer(page);
      await expect(
        transcript(page)
          .locator('[data-slot="chat-step-list"]')
          .getByText("Denied", { exact: true }),
      ).toBeVisible();
      await expect(
        transcript(page).getByRole("button", { name: "Allow once" }),
      ).toHaveCount(0);
      // The agent heard the decision, then the message.
      await expect
        .poll(() => log.entries().some((entry) => "decision" in entry))
        .toBe(true);
      expect(agentReceivedSteerText(log)).toBe(true);
    },
  );
}

test(
  "Cmd/Ctrl+Enter queues a message until the working turn ends",
  {
    tag: localRunTags({
      group: "chat",
      scenario: "queued-message",
      harnesses: ["codex"],
    }),
  },
  async ({ page }) => {
    const log = agentLog("codex");
    await openNewChat(page);
    await chooseRunOn(page, {
      place: "computer",
      agent: "codex",
      model: "slow_text",
    });
    await send(page, "Answer slowly");
    await waitForWorkingTurn(page);

    await typeIntoComposer(page, STEER_TEXT);
    await expect(steerButton(page)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await composer(page).press("ControlOrMeta+Enter");
    const queued = page.getByText(
      "Queued: sends when the current response finishes",
    );
    await expect(queued).toBeVisible();

    // Sent as the next message once the turn ends, never into the turn.
    await expect(queued).toHaveCount(0, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS * 2,
    });
    await expect(
      transcript(page).getByText(STEER_TEXT, { exact: true }),
    ).toBeVisible();
    await expect(transcript(page).getByText(STEERED_LABEL)).toHaveCount(0);
    expect(
      messagesReceived(log).some((message) => message.includes("turn/steer")),
    ).toBe(false);
  },
);
