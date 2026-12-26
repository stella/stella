import { runApiScript } from "../helpers/api-script";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import {
  type Agent,
  agentLog,
  AGENTS,
  answers,
  choosePermission,
  chooseRunOn,
  chosenPermission,
  expectRunOn,
  expectTurnsFinished,
  messagesReceived,
  modelsOffered,
  openNewChat,
  send,
  setComputerOnline,
  stopButton,
  THREAD_URL,
  transcript,
  widestPermission,
} from "./computer";
import { chatAnswerRanOn, chatTexts, proveLocalRun } from "./evidence";
import { localRunTags } from "./scenarios";

// The stand-in CLIs' scenarios, named by the models they list
// (packages/agent-engine/scripts/fake-*-by-model.ts), and what they answer.
const ANSWERS = {
  codex: {
    model: "text",
    answer: "Lease one is the office lease; lease two is the warehouse.",
  },
  "claude-code": { model: "tool_calls", answer: "Found two leases." },
} as const satisfies Record<Agent, { model: string; answer: string }>;

test.beforeEach(async ({ request }) => {
  await setComputerOnline(request, true);
});

for (const agent of ["codex", "claude-code"] as const) {
  test(
    `a new chat set to run on the computer with ${AGENTS[agent].name} answers from the computer on its first send`,
    {
      tag: localRunTags({
        group: "chat",
        scenario: "first-send",
        harnesses: [agent],
      }),
    },
    async ({ page, request }) => {
      const log = agentLog(agent);
      const prompt = `Which leases do we hold? (${agent} first send)`;
      await openNewChat(page);
      await chooseRunOn(page, {
        place: "computer",
        agent,
        model: ANSWERS[agent].model,
      });

      await send(page, prompt);

      await expect(page).toHaveURL(THREAD_URL, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await expect(answers(page, ANSWERS[agent].answer)).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await expectTurnsFinished(page, 1);
      const thread = new URL(page.url()).pathname;
      await proveLocalRun({
        page,
        agent,
        log,
        handed: prompt,
        ranOn: async () => await chatAnswerRanOn(request, thread),
        result: {
          read: async () => await chatTexts(request, thread),
          saved: [
            { role: "user", text: prompt },
            {
              role: "assistant",
              text: expect.stringContaining(ANSWERS[agent].answer),
            },
          ],
        },
      });

      // The page that loaded again keeps the chat's place and its answer.
      await expect(answers(page, ANSWERS[agent].answer)).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await expectRunOn(page, {
        place: "computer",
        agent,
        model: ANSWERS[agent].model,
      });
    },
  );
}

test(
  "the model chip offers the models of the agent chosen in the where chip, and no other's",
  {
    tag: localRunTags({
      group: "chat",
      scenario: "model-menu",
      harnesses: ["codex", "claude-code"],
    }),
  },
  async ({ page }) => {
    // `blocking_question` is a scenario of the Codex stand-in alone, `question`
    // of the Claude Code one.
    const models = ["blocking_question", "question"];
    await openNewChat(page);
    await chooseRunOn(page, {
      place: "computer",
      agent: "codex",
      model: "text",
    });
    expect(await modelsOffered(page, "codex", models)).toEqual([true, false]);

    await chooseRunOn(page, {
      place: "computer",
      agent: "claude-code",
      model: "tool_calls",
    });
    expect(await modelsOffered(page, "claude-code", models)).toEqual([
      false,
      true,
    ]);
  },
);

test(
  "the elapsed time of a computer turn counts up while it runs",
  {
    tag: localRunTags({
      group: "chat",
      scenario: "elapsed-time",
      harnesses: ["codex"],
    }),
  },
  async ({ page }) => {
    await page.clock.install();
    await openNewChat(page);
    await chooseRunOn(page, {
      place: "computer",
      agent: "codex",
      model: "slow_text",
    });
    await send(page, "Count while you answer");

    const status = page.locator("[data-turn-live-status]");
    await expect(status).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await page.clock.runFor(5000);
    // The phase and the count are separate nodes, read as one text.
    await expect(status).toHaveText(/\D(?:[5-9]|\d{2,})s$/u);
    await stopButton(page).click();
  },
);

test(
  "Stop ends a computer turn mid-answer and the agent is interrupted",
  {
    tag: localRunTags({
      group: "capability",
      scenario: "interrupt",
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

    // The first words stream before Stop.
    await expect(answers(page, "Lease one")).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await stopButton(page).click();

    await expect(
      transcript(page).getByRole("status").filter({ hasText: "Stopped" }),
    ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
    await expect
      .poll(() =>
        messagesReceived(log).some((message) =>
          message.includes('"turn/interrupt"'),
        ),
      )
      .toBe(true);
    await expect(answers(page, "the warehouse.")).toHaveCount(0);
  },
);

/** Give the organization a cloud model of its own, or take it away again. */
const ownCloudModel = async (change: "set" | "unset") => {
  await runApiScript("set-seeded-own-model.ts", [change], {
    timeoutMs: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
};

test.describe("where new chats start", () => {
  // The rest of the suite has no cloud model.
  test.afterEach(async () => {
    await ownCloudModel("unset");
  });

  test(
    "new chats start on the last Run on choice, and on Ask whatever permission was chosen before",
    {
      tag: localRunTags({
        group: "chat",
        scenario: "new-chat-defaults",
        harnesses: ["claude-code"],
      }),
    },
    async ({ page }) => {
      await openNewChat(page);
      await chooseRunOn(page, {
        place: "computer",
        agent: "claude-code",
        model: "tool_calls",
      });
      const widest = await widestPermission(page);
      test.info().annotations.push({ type: "permission", description: widest });
      await choosePermission(page, widest);
      expect(await chosenPermission(page)).toEqual([widest]);
      await send(page, "Remember where this ran");
      await expect(answers(page, ANSWERS["claude-code"].answer)).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await expectTurnsFinished(page, 1);

      await openNewChat(page);
      await expectRunOn(page, {
        place: "computer",
        agent: "claude-code",
        model: "tool_calls",
      });
      expect(await chosenPermission(page)).toEqual(["ask"]);

      // Back in the cloud, the next new chat starts there while a model can
      // answer, though the computer is ready.
      await ownCloudModel("set");
      await openNewChat(page);
      const remembered = page.waitForResponse(
        (response) =>
          response.ok() &&
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            "/v1/organization-settings/my-chat-run-on",
        { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
      );
      await chooseRunOn(page, { place: "cloud" });
      await remembered;
      await openNewChat(page);
      await expectRunOn(page, { place: "cloud" });

      // With no model there any more, it starts where it can be answered.
      await ownCloudModel("unset");
      await openNewChat(page);
      await expectRunOn(page, {
        place: "computer",
        agent: "codex",
        model: ANSWERS.codex.model,
      });
    },
  );
});
