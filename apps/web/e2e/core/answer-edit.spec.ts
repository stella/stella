import type { Locator, Page } from "@playwright/test";

import {
  MOCK_CHAT_PROMPT,
  MOCK_CHAT_REPLY,
} from "@stll/api-contract/chat-mock-prompts";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { messageText, readChatHistory } from "../helpers/chat-history";
import { ask, openedThread, retryOf } from "../helpers/chat-page";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const FOLLOW_UP = "Which deadlines apply to the buyer?";

/** Drags the mouse from the first character of the text to its last. */
const dragOver = async (page: Page, text: Locator) => {
  await text.scrollIntoViewIfNeeded();
  const { from, to } = await text.evaluate((node) => {
    const words = document.createRange();
    words.selectNodeContents(node);
    const lines = [...words.getClientRects()];
    const first = lines.at(0) ?? words.getBoundingClientRect();
    const last = lines.at(-1) ?? first;
    return {
      from: { x: first.left + 1, y: first.top + first.height / 2 },
      to: { x: last.right - 1, y: last.top + last.height / 2 },
    };
  });
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.up();
};

test(
  "a chat goes on after an edit to an answer that links its matter",
  { tag: CORE_WORKFLOW.answerEdit },
  async ({ page, request }, testInfo) => {
    const matter = await createTestWorkspace(request, "Supply agreement");
    try {
      const transcript = page.getByRole("log");
      const readTurns = async (thread: string) => {
        const history = await readChatHistory(page.request, thread);
        return history.messages.map(({ id, role, parts }) => ({
          id,
          role,
          text: messageText({ parts }),
        }));
      };

      await page.goto(`/chat/workspaces/${matter.id}/new`, {
        waitUntil: "commit",
      });
      await ask(page, MOCK_CHAT_PROMPT.twoQuestions);
      const thread = await openedThread(page);
      for (const [question, answer] of [
        ["Which side?", "Buyer"],
        ["Which law?", "Czech law"],
      ] as const) {
        await expect(transcript.getByText(question)).toBeVisible(ready);
        await transcript
          .getByPlaceholder(messages.chat.askUser.placeholder)
          .fill(answer);
        await transcript
          .getByRole("button", { name: messages.chat.askUser.submit })
          .click(ready);
      }
      await expect(retryOf(page, MOCK_CHAT_PROMPT.twoQuestions)).toBeVisible(
        ready,
      );
      const before = await readTurns(thread);
      const answer = before.at(1);
      expect(answer).toEqual({
        id: expect.stringMatching(/\S/u),
        role: "assistant",
        text: expect.stringMatching(
          new RegExp(
            `^I’ll look in \\[.+\\]\\(.*${matter.id}.*\\)\\.Done\\.$`,
            "u",
          ),
        ),
      });

      // The whole sentence, so the changed words include the link.
      const sentence = transcript
        .getByRole("paragraph")
        .filter({ hasText: "I’ll look in" });
      await dragOver(page, sentence);
      // What a quote or a copy takes: the matter's name without its icon.
      const linked = /\[(?<name>[^\]]+)\]/u.exec(answer?.text ?? "");
      const linkedName = linked?.groups?.["name"] ?? "";
      const selected = await page.evaluate(() =>
        String(document.getSelection()),
      );
      expect(selected.split(/\s+/u).join(" ").replace(" .", ".").trim()).toBe(
        `I’ll look in ${linkedName}.`,
      );
      await page
        .getByRole("button", { name: messages.chat.answerEdit.formatKind })
        .click(ready);
      await page
        .getByRole("button", { name: messages.folio.bold, exact: true })
        .click(ready);
      const proposal = page.getByRole("dialog", {
        name: messages.chat.answerEdit.ask,
      });
      await proposal
        .getByRole("button", { name: messages.common.accept, exact: true })
        .click(ready);
      await expect(proposal).toBeHidden(ready);

      const edited = before.map((turn) =>
        turn.id === answer?.id
          ? {
              ...turn,
              text: turn.text.replace(
                /^(?<sentence>.+)Done\.$/u,
                "**$<sentence>**Done.",
              ),
            }
          : turn,
      );
      await expect
        .poll(async () => await readTurns(thread), ready)
        .toEqual(edited);

      const editedLabel = transcript.getByRole("button", {
        name: messages.chat.answerEdit.editedLabel,
      });
      const editedLink = transcript
        .locator('[data-streamdown="strong"]')
        .filter({ hasText: "I’ll look in" })
        .getByRole("link");
      await expect(editedLabel).toBeVisible(ready);
      await expect(editedLink).toBeVisible(ready);

      // On the same page: the next turn is built from the edited answer.
      await ask(page, FOLLOW_UP);
      const answered = [
        ...edited,
        { id: expect.stringMatching(/\S/u), role: "user", text: FOLLOW_UP },
        {
          id: expect.stringMatching(/\S/u),
          role: "assistant",
          text: MOCK_CHAT_REPLY,
        },
      ];
      const expectAnswered = async () => {
        await expect(retryOf(page, FOLLOW_UP)).toBeVisible(ready);
        await expect(
          transcript.getByText(MOCK_CHAT_REPLY, { exact: true }),
        ).toHaveCount(1, ready);
        await expect(editedLabel).toBeVisible(ready);
        await expect(editedLink).toBeVisible(ready);
        await expect
          .poll(async () => await readTurns(thread), ready)
          .toEqual(answered);
      };
      await expectAnswered();
      await page.reload({ waitUntil: "commit" });
      await expectAnswered();
    } finally {
      await deleteTestWorkspace(request, matter.id, {
        leave: { page, testInfo },
      });
    }
  },
);
