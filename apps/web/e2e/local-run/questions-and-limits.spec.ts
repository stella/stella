import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import {
  agentLog,
  AGENTS,
  chooseRunOn,
  expandTranscript,
  messagesReceived,
  openNewChat,
  send,
  setComputerOnline,
  transcript,
} from "./computer";
import { localRunTags } from "./scenarios";

// The stand-in CLIs' question scenarios (`blocking_question` for Codex,
// `question` for Claude Code) ask which law governs the lease and answer
// "Using Czech law." once told.
const QUESTION_MODELS = {
  codex: "blocking_question",
  "claude-code": "question",
} as const;

test.beforeEach(async ({ request }) => {
  await setComputerOnline(request, true);
});

for (const agent of ["codex", "claude-code"] as const) {
  test(
    `${AGENTS[agent].name} asks a blocking question and goes on with the answer given in chat`,
    {
      tag: localRunTags({
        group: "chat",
        scenario: "question",
        harnesses: [agent],
      }),
    },
    async ({ page }) => {
      const log = agentLog(agent);
      await openNewChat(page);
      await chooseRunOn(page, {
        place: "computer",
        agent,
        model: QUESTION_MODELS[agent],
      });
      await send(page, "Which law applies?");

      const card = transcript(page).locator("[data-local-run-question]");
      await expect(card).toContainText("Which law governs the lease?", {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      const submit = card.getByRole("button", { name: "Submit answers" });
      await expect(submit).toBeDisabled();
      const czech = card.getByRole("button", { name: /^Czech/u });
      await czech.click();
      // The pick is the card's own state: it has to hold before the answer
      // can be sent.
      await expect(czech).toHaveAttribute("aria-pressed", "true");
      await submit.click();

      await expect(transcript(page)).toContainText("Using Czech law.", {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      // The answer reached the agent on the computer.
      expect(
        messagesReceived(log).some((message) => message.includes("Czech")),
      ).toBe(true);
      await expect(
        card.getByRole("button", { name: "Submit answers" }),
      ).toHaveCount(0);
    },
  );
}

test(
  "a computer turn that reaches the agent's usage limit says when it resets",
  {
    tag: localRunTags({
      group: "chat",
      scenario: "usage-limit",
      harnesses: ["codex"],
    }),
  },
  async ({ page, browserErrors }) => {
    // The development build echoes the turn's failure to the console.
    browserErrors.expectCaptured(/local_runner_limit_reached/u);
    await openNewChat(page);
    await chooseRunOn(page, {
      place: "computer",
      agent: "codex",
      model: "usage_limit",
    });
    await send(page, "Read the lease");

    const message = transcript(page).getByText(
      /reached its usage limit\. You can try again after/u,
    );
    await expect(message).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    // The reset as the member's locale writes a date and time (the stand-in
    // resets an hour after the turn).
    await expect(message).toHaveText(
      /You can try again after [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}\s?[AP]M\./u,
    );
  },
);

for (const { name, model, captured, text, did } of [
  {
    name: "not-started",
    model: "opened_wider",
    captured: /local_runner_permissions_not_kept/u,
    text: "Update stella desktop and the program AI uses (Codex).",
    did: null,
  },
  {
    name: "stopped",
    model: "settings_widened",
    // It names nothing beyond its kind, so the page reports no error.
    captured: null,
    text: "stella stopped AI because it could have done more than you allowed.",
    did: "I found one lease.",
  },
] as const) {
  test(
    `a computer turn whose agent does not keep to its permissions says so and keeps what it did: ${name}`,
    {
      tag: localRunTags({
        group: "chat",
        scenario: "permissions",
        case: name,
        harnesses: ["codex"],
      }),
    },
    async ({ page, browserErrors }) => {
      if (captured !== null) {
        browserErrors.expectCaptured(captured);
      }
      await openNewChat(page);
      await chooseRunOn(page, { place: "computer", agent: "codex", model });
      await send(page, "Read the lease");

      const shown = async () => {
        await expect(transcript(page)).toContainText(text, {
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        await expect(
          transcript(page).getByRole("button", { name: "Resend" }),
        ).toBeVisible();
        if (did !== null) {
          await expect(transcript(page)).toContainText(did);
          // The command it ran before the stop, in the answer's steps.
          await expandTranscript(page);
          await expect(transcript(page)).toContainText("lease.txt");
        }
      };
      await shown();
      await page.reload({ waitUntil: "commit" });
      await shown();
    },
  );
}
