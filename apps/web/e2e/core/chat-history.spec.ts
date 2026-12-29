import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { MOCK_CHAT_REPLY } from "@stll/api-contract/chat-mock-prompts";
import {
  CHAT_THREAD_PIN_STATE,
  CHAT_THREAD_READ_STATE,
} from "@stll/api-contract/chat-thread-state";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiGet, apiWrite } from "../helpers/api";
import { expectSavedTextTurns } from "../helpers/chat-history";
import { ask, converse, openedThread, retryOf } from "../helpers/chat-page";
import { plainDocumentText, readDocumentXml } from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import { expectUnknown } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const NOTICE = "Summarize the notice provisions.";
const DEADLINES = "Which deadlines apply to the buyer?";
const UNSENT = "Which notice period is the shortest?";
const ORIGINAL = "Supply agreement";
const COPY = "Notice provisions only";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

test(
  "a chat goes on from an earlier answer and both chats keep their place in the history",
  { tag: CORE_WORKFLOW.chatHistory },
  async ({ colleague, context, page, request }) => {
    const rename = async (path: string, title: string) => {
      await apiWrite(request, {
        method: "patch",
        path: "v1/chat/threads/:threadId/title",
        params: { threadId: path.slice(path.lastIndexOf("/") + 1) },
        body: { title },
      });
    };
    const readList = async () => {
      const { global } = await apiGet<ApiOk<"v1/chat/threads", "get">>(
        request,
        "/chat/threads",
      );
      return Object.fromEntries(
        global.map(({ title, pinState, readState }) => [
          title,
          { pinState, readState },
        ]),
      );
    };

    const original = await converse(page, [NOTICE, DEADLINES]);
    await rename(original, ORIGINAL);
    const turns = await expectSavedTextTurns(request, original, [
      NOTICE,
      DEADLINES,
    ]);

    // From the first answer: the copy ends there, the original keeps going.
    const answered = turns[1] ?? panic("The chat has no first answer");
    const firstAnswer = page
      .getByRole("log")
      .locator(`[data-chat-message-id="${answered.id}"]`);
    const chooseForAnswer = async (action: string) => {
      await firstAnswer.hover(ready);
      await firstAnswer
        .getByRole("button", { name: messages.common.actions })
        .click(ready);
      await page
        .getByRole("menuitem", { name: action, exact: true })
        .click(ready);
    };
    const [saved] = await Promise.all([
      page.waitForEvent("download", ready),
      chooseForAnswer(messages.common.export.title),
    ]);
    expect(
      plainDocumentText(
        await readDocumentXml(await readFile(await saved.path())),
      ),
      "the saved document holds the chosen answer",
    ).toContain(MOCK_CHAT_REPLY);

    await chooseForAnswer(messages.chat.forkFromHere);
    await expect(page).not.toHaveURL(new RegExp(`${original}$`, "u"), ready);
    const copy = await openedThread(page);
    await expect(
      page.getByRole("link", {
        name: messages.chat.forkedFrom
          .replaceAll(/<\/?bdi>/gu, "")
          .replace("{title}", () => ORIGINAL),
      }),
    ).toHaveAttribute("href", original, ready);
    const transcript = page.getByRole("log");
    await expect(transcript.getByText(NOTICE, { exact: true })).toBeVisible(
      ready,
    );
    await expect(
      transcript.getByText(DEADLINES, { exact: true }),
      "the copy ends at the chosen answer",
    ).toHaveCount(0);
    await expect(retryOf(page, NOTICE)).toBeVisible(ready);
    await expectSavedTextTurns(request, copy, [NOTICE]);
    expect(
      await expectSavedTextTurns(request, original, [NOTICE, DEADLINES]),
    ).toEqual(turns);
    await rename(copy, COPY);
    const unpinned = CHAT_THREAD_PIN_STATE.unpinned;
    const read = CHAT_THREAD_READ_STATE.read;
    await expect.poll(readList, ready).toEqual({
      [ORIGINAL]: { pinState: unpinned, readState: read },
      [COPY]: { pinState: unpinned, readState: read },
    });

    // The same person has the history open in a second window all along.
    const elsewhere = await context.newPage();
    const chatsOn = (where: typeof page) =>
      where
        .getByRole("main")
        .locator(
          'a[href^="/chat/"]:not([href="/chat/history"], [href="/chat/new"])',
        );
    for (const where of [elsewhere, page]) {
      await where.goto("/chat/history", { waitUntil: "commit" });
      await expect(chatsOn(where)).toContainText([COPY, ORIGINAL], ready);
    }
    const choose = async (title: string, action: string) => {
      const row = page
        .getByRole("main")
        .getByRole("listitem")
        .filter({ has: page.getByText(title, { exact: true }) });
      await row.hover(ready);
      await row
        .getByRole("button", { name: messages.common.actions, exact: true })
        .click(ready);
      await page
        .getByRole("menuitem", { name: action, exact: true })
        .click(ready);
    };

    const expectPinned = async (where: typeof page) => {
      await expect(chatsOn(where), "the pinned chat comes first").toContainText(
        [ORIGINAL, COPY],
        ready,
      );
      await expect(
        where
          .getByRole("main")
          .getByText(messages.navigation.pinned, { exact: true }),
      ).toBeVisible(ready);
    };
    // Each action moves or marks a row, so the next one waits for its result.
    await choose(ORIGINAL, messages.common.pin);
    await expectPinned(page);
    await choose(COPY, messages.common.markAsUnread);
    const expectShown = async (where: typeof page) => {
      await expectPinned(where);
      await expect(
        chatsOn(where).filter({ hasText: messages.common.unread }),
        "one chat waits to be read",
      ).toHaveText(new RegExp(COPY, "u"), ready);
    };
    await expectShown(page);
    await expectShown(elsewhere);
    await page.reload({ waitUntil: "commit" });
    await expectShown(page);
    expect(await readList()).toEqual({
      [ORIGINAL]: {
        pinState: CHAT_THREAD_PIN_STATE.pinned,
        readState: read,
      },
      [COPY]: {
        pinState: unpinned,
        readState: CHAT_THREAD_READ_STATE.unread,
      },
    });

    // Opening the chat reads it, and unpinning puts it back by its date.
    await chatsOn(page).filter({ hasText: COPY }).click(ready);
    await expect(retryOf(page, NOTICE)).toBeVisible(ready);
    await expect
      .poll(readList, ready)
      .toHaveProperty([COPY, "readState"], read);
    await page.goBack({ waitUntil: "commit" });
    await expectPinned(page);
    await expect(
      chatsOn(page).filter({ hasText: messages.common.unread }),
      "the chat that was opened is read",
    ).toHaveCount(0, ready);
    await choose(ORIGINAL, messages.common.unpin);
    for (const where of [page, elsewhere]) {
      await expect(chatsOn(where)).toContainText([COPY, ORIGINAL], ready);
      await expect(
        chatsOn(where).filter({ hasText: messages.common.unread }),
      ).toHaveCount(0, ready);
    }

    // The chat is deleted here while the second window has it open: a message
    // from there reaches no chat, and what was written stays there to copy.
    await elsewhere.goto(copy, { waitUntil: "commit" });
    await expect(retryOf(elsewhere, NOTICE)).toBeVisible(ready);
    await choose(COPY, messages.chat.deleteThread);
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: messages.common.delete, exact: true })
      .click(ready);
    await expect(chatsOn(page)).toHaveText([new RegExp(ORIGINAL, "u")], ready);
    await ask(elsewhere, UNSENT);
    await expect(
      elsewhere.getByText(messages.chat.noLongerAvailable, {
        exact: true,
      }),
    ).toBeVisible(ready);
    await expect(
      elsewhere.getByRole("main").getByText(UNSENT, { exact: true }),
    ).toBeVisible(ready);
    await expect(
      elsewhere.getByRole("main").locator('[contenteditable="true"]'),
    ).toHaveCount(0, ready);
    expect(
      Object.keys(await readList()),
      "the message did not store the chat again",
    ).toEqual([ORIGINAL]);
    await elsewhere.close();

    // The owner shared neither chat: to a colleague they do not exist, and
    // what the colleague tries leaves nothing behind.
    const beforeAttempts = await readList();
    const colleagueCopy = randomUUID();
    await expectUnknown({
      api: colleague.api,
      hidden: {
        chat: original.slice(original.lastIndexOf("/") + 1),
        answer: answered.id,
      },
      missing: { chat: randomUUID(), answer: randomUUID() },
      status: 404,
      calls: ({ chat, answer }) => [
        {
          method: "POST",
          path: `/chat/threads/${chat}/export`,
          data: { messageId: answer, format: "docx", citationStyle: "none" },
        },
        {
          method: "POST",
          path: `/chat/threads/${chat}/fork`,
          data: { newThreadId: colleagueCopy, upToMessageId: answer },
        },
        {
          method: "PATCH",
          path: `/chat/threads/${chat}/pin-state`,
          data: { pinState: CHAT_THREAD_PIN_STATE.pinned },
        },
        {
          method: "PATCH",
          path: `/chat/threads/${chat}/read-state`,
          data: { readState: CHAT_THREAD_READ_STATE.unread },
        },
      ],
    });
    expect(
      await readList(),
      "the owner's history is as it was before the colleague tried",
    ).toEqual(beforeAttempts);
    expect(
      await expectSavedTextTurns(request, original, [NOTICE, DEADLINES]),
    ).toEqual(turns);
    const theirs = await apiGet<ApiOk<"v1/chat/threads", "get">>(
      colleague.api,
      "/chat/threads",
    );
    expect(theirs.global, "the colleague holds no copy").toEqual([]);
  },
);
