import type { Locator, Page } from "@playwright/test";
import { panic } from "better-result";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import {
  expectSavedTextTurns,
  readChatAnswers,
  readChatHistory,
} from "../helpers/chat-history";
import { ask, converse, openedThread, retryOf } from "../helpers/chat-page";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

// Tall enough for each whole chat: a message scrolled under the top edge is
// pinned there without its edit action.
test.use({ viewport: { width: 1280, height: 1600 } });

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

/** The page shows these messages and no other, in this order. */
const expectShownTurns = async (
  page: Page,
  saved: Awaited<ReturnType<typeof expectSavedTextTurns>>,
) => {
  const messages = page.getByRole("log").locator("[data-chat-message-id]");
  await expect(messages).toHaveCount(saved.length, ready);
  await expect(messages).toContainText(
    saved.map(({ text }) => text),
    ready,
  );
};

type Answers = {
  side: string;
  /** Null while the assistant waits for it. */
  law: string | null;
};

const SIDE_QUESTION = "Which side?";
const LAW_QUESTION = "Which law?";

const expectSavedAnswers = async (
  page: Page,
  thread: string,
  { side, law }: Answers,
) => {
  const given = [
    [{ question: SIDE_QUESTION, answer: side }],
    ...(law === null ? [] : [[{ question: LAW_QUESTION, answer: law }]]),
  ];
  await expect
    .poll(async () => await readChatAnswers(page.request, thread), ready)
    .toEqual([
      {
        role: "user",
        text: MOCK_CHAT_PROMPT.twoQuestions,
        questions: [],
        results: [],
      },
      {
        role: "assistant",
        text: expect.stringMatching(
          law === null
            ? /^I’ll look in \[.+\]\(.+\)\.$/u
            : /^I’ll look in \[.+\]\(.+\)\.Done\.$/u,
        ),
        questions: law === null ? [...given, null] : given,
        results: given,
      },
    ]);
};

/** An answered card, by the question it asked. */
const answeredCard = (page: Page, question: string) =>
  page
    .getByRole("log")
    .locator("div")
    .filter({ hasText: question })
    .filter({ has: page.getByRole("button", { name: "Edit answers" }) })
    // The card is the innermost element that holds both.
    .last();

const submitAnswer = async (transcript: Locator, answer: string) => {
  const submit = transcript.getByRole("button", { name: "Submit answers" });
  await expect(submit).toBeVisible(ready);
  await transcript.getByPlaceholder("Your answer").fill(answer);
  await submit.click();
};

test(
  "answering a question again continues the chat from the new answer",
  { tag: CORE_WORKFLOW.answerAgain },
  async ({ page, request }, testInfo) => {
    const matter = await createTestWorkspace(request, "Supply agreement");
    try {
      const transcript = page.getByRole("log");
      const answerAgain = async (
        question: string,
        { from, to }: { from: string; to: string },
      ) => {
        await answeredCard(page, question)
          .getByRole("button", { name: "Edit answers" })
          .click(ready);
        const input = transcript.getByPlaceholder("Your answer");
        await expect(input).toHaveValue(from);
        await input.fill(to);
        await transcript
          .getByRole("button", { name: "Re-run from here" })
          .click();
      };

      await page.goto(`/chat/workspaces/${matter.id}/new`, {
        waitUntil: "commit",
      });
      await ask(page, MOCK_CHAT_PROMPT.twoQuestions);
      await expect(transcript.getByText(SIDE_QUESTION)).toBeVisible(ready);
      const thread = await openedThread(page);
      await submitAnswer(transcript, "Buyer");
      await expect(transcript.getByText(LAW_QUESTION)).toBeVisible(ready);
      await submitAnswer(transcript, "Czech law");
      await expectSavedAnswers(page, thread, {
        side: "Buyer",
        law: "Czech law",
      });

      // The first question again: the assistant goes back to it, so it has to
      // ask the second one anew.
      await answerAgain(SIDE_QUESTION, { from: "Buyer", to: "Seller" });
      await expectSavedAnswers(page, thread, { side: "Seller", law: null });
      await expect(transcript.getByPlaceholder("Your answer")).toHaveValue(
        "",
        ready,
      );
      await submitAnswer(transcript, "Austrian law");
      await expectSavedAnswers(page, thread, {
        side: "Seller",
        law: "Austrian law",
      });

      // The last question again, right after stopping a later reply: the
      // answer before it stays, and the later message goes.
      await ask(page, MOCK_CHAT_PROMPT.continuous);
      const stoppedReply = transcript.getByText("This mock reply streams back");
      await expect(stoppedReply).toBeVisible(ready);
      const stop = page.getByRole("button", { name: "Stop", exact: true });
      await stop.click(ready);
      await expect(stop).toBeHidden(ready);
      await answerAgain(LAW_QUESTION, {
        from: "Austrian law",
        to: "Swiss law",
      });
      const latest = { side: "Seller", law: "Swiss law" };
      await expectSavedAnswers(page, thread, latest);

      const replaced = [
        "Buyer",
        "Czech law",
        "Austrian law",
        MOCK_CHAT_PROMPT.continuous,
      ];
      const expectShown = async () => {
        for (const [question, answer] of [
          [SIDE_QUESTION, latest.side],
          [LAW_QUESTION, latest.law],
        ] as const) {
          await expect(
            answeredCard(page, question).getByText(answer, { exact: true }),
          ).toBeVisible(ready);
        }
        for (const text of [latest.side, latest.law, "Done."]) {
          await expect(transcript.getByText(text, { exact: true })).toHaveCount(
            1,
            ready,
          );
        }
        for (const text of replaced) {
          await expect(transcript.getByText(text, { exact: true })).toHaveCount(
            0,
          );
        }
        await expect(stoppedReply).toHaveCount(0);
        await expect(
          transcript.getByRole("button", { name: "Edit answers" }),
        ).toHaveCount(2, ready);
      };
      await expectShown();

      await page.reload({ waitUntil: "commit" });
      await expectShown();
      await expectSavedAnswers(page, thread, latest);
      // Nowhere in the stored chat, not only not in its answers.
      const stored = JSON.stringify(
        await readChatHistory(page.request, thread),
      );
      for (const text of replaced) {
        expect(stored).not.toContain(text);
      }
    } finally {
      await deleteTestWorkspace(request, matter.id, {
        leave: { page, testInfo },
      });
    }
  },
);

test(
  "editing a sent message replaces it and everything after it",
  { tag: CORE_WORKFLOW.editMessage },
  async ({ page }) => {
    const opening = "Summarize the notice provisions.";
    // Wrap a right-to-left question in the English interface.
    const original =
      "ما المواعيد النهائية التي تنطبق على المشتري بموجب هذا العقد وكيف تتغير إذا تأخر البائع في تسليم البضاعة؟";
    const later = "Who bears the delivery costs?";
    const edited = "Which deadlines apply to the seller?";
    const thread = await converse(page, [opening]);
    const links = page.locator("[data-turn-link]");
    await expect(links).toHaveCount(0);
    const first = page.getByRole("log").getByText(opening, { exact: true });
    const start = await first.evaluate(
      (node) => node.getBoundingClientRect().left,
    );
    await ask(page, original);
    await expect(retryOf(page, original)).toBeVisible(ready);
    await expect(links).toHaveCount(2);
    expect(
      await first.evaluate((node) => node.getBoundingClientRect().left),
    ).toBeCloseTo(start, 0);
    await ask(page, later);
    await expect(retryOf(page, later)).toBeVisible(ready);
    const before = await expectSavedTextTurns(page.request, thread, [
      opening,
      original,
      later,
    ]);

    const transcript = page.getByRole("log");
    const message = transcript
      .locator("[data-chat-message-id]")
      .filter({ has: page.getByText(original, { exact: true }) });
    await message.hover();
    const pencil = message.getByRole("button", { name: "Edit message" });
    const end = await message
      .getByText(original, { exact: true })
      .evaluate((node) => {
        const words = document.createRange();
        words.selectNodeContents(node);
        const lines = [...words.getClientRects()];
        const last = lines.at(-1) ?? words.getBoundingClientRect();
        return {
          left: last.left,
          middle: last.top + last.height / 2,
          lines: lines.length,
        };
      });
    const button = await pencil.evaluate((node) => {
      const { bottom, right, top } = node.getBoundingClientRect();
      return { bottom, right, top };
    });
    expect(end.lines).toBeGreaterThan(1);
    expect(button.right).toBeLessThanOrEqual(end.left);
    expect(end.left - button.right).toBeLessThanOrEqual(8);
    expect(button.top).toBeLessThan(end.middle);
    expect(button.bottom).toBeGreaterThan(end.middle);
    await pencil.click(ready);
    const form = transcript.locator("[data-chat-message-edit]");
    const input = form.getByRole("textbox", { name: "Edited message" });
    await expect(input).toHaveText(original);
    await input.fill(edited);
    await form.getByRole("button", { name: "Send message" }).click();

    const after = await expectSavedTextTurns(page.request, thread, [
      opening,
      edited,
    ]);
    // The turn before the edited message is untouched; no replaced answer
    // stands in for the new one.
    expect(after.slice(0, 2)).toEqual(before.slice(0, 2));
    expect(before.map(({ id }) => id)).not.toContain(after.at(-1)?.id);

    const expectShown = async () => {
      await expect(retryOf(page, edited)).toBeVisible(ready);
      await expectShownTurns(page, after);
    };
    await expectShown();
    await page.reload({ waitUntil: "commit" });
    await expectShown();
    expect(
      await expectSavedTextTurns(page.request, thread, [opening, edited]),
    ).toEqual(after);
  },
);

test(
  "retrying the latest answer replaces only that answer",
  { tag: CORE_WORKFLOW.regenerate },
  async ({ page }) => {
    const questions = [
      "Summarize the notice provisions.",
      "Which deadlines apply to the buyer?",
    ];
    const latest = questions.at(-1) ?? panic("The chat has no question");
    const thread = await converse(page, questions);
    const before = await expectSavedTextTurns(page.request, thread, questions);
    const replaced = before.at(-1) ?? panic("The chat has no answer");

    await retryOf(page, latest).click();
    // Both answers read the same, so the stored message tells them apart.
    await expect
      .poll(async () => {
        const { messages } = await readChatHistory(page.request, thread);
        return messages.map(({ id }) => id);
      }, ready)
      .not.toContain(replaced.id);
    const after = await expectSavedTextTurns(page.request, thread, questions);
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));

    const messageOf = (id: string) =>
      page.locator(`[data-chat-message-id="${id}"]`);
    await expect(retryOf(page, latest)).toBeVisible(ready);
    await expect(messageOf(replaced.id)).toHaveCount(0, ready);
    await expectShownTurns(page, after);
    await page.reload({ waitUntil: "commit" });
    await expect(retryOf(page, latest)).toBeVisible(ready);
    await expectShownTurns(page, after);
    for (const { id, text } of after) {
      await expect(messageOf(id)).toContainText(text);
    }
    await expect(messageOf(replaced.id)).toHaveCount(0);
    expect(await expectSavedTextTurns(page.request, thread, questions)).toEqual(
      after,
    );
  },
);
