import type { Locator, Page } from "@playwright/test";
import path from "node:path";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDelete, apiGet } from "../helpers/api";
import { openedThread } from "../helpers/chat-page";
import {
  createDockedChatWorld,
  deleteDockedChatWorld,
} from "../helpers/docked-chat-fixtures";
import type { DockedChatWorld } from "../helpers/docked-chat-fixtures";
import { openGlobalSearch } from "../helpers/global-search";
import { expect, test as base } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

type ApprovalFixtures = {
  /** Chats to delete after the test; the others go with their document. */
  chatIds: Set<string>;
  /** Without it, an "always" left by another run answers the question. */
  asksFirst: undefined;
};

/** The step `MOCK_CHAT_PROMPT.askApproval` asks for. */
const ASKED_TOOL = "counterparty_check";

const test = base.extend<ApprovalFixtures, { world: DockedChatWorld }>({
  chatIds: async ({ page, request }, runFixture, testInfo) => {
    const ids = new Set<string>();
    await runFixture(ids);
    // An open chat reads itself again once it is deleted. After a failure the
    // page stays for its screenshot.
    if (testInfo.status === testInfo.expectedStatus) {
      await page.goto("about:blank", { waitUntil: "commit" });
    }
    for (const id of ids) {
      await apiDelete(request, `/chat/threads/${id}`);
    }
  },
  asksFirst: [
    async ({ request }, runFixture) => {
      const { grants } = await apiGet<{
        grants: { id: string; toolName: string | null }[];
      }>(request, "/chat/tool-grants");
      for (const { id, toolName } of grants) {
        if (toolName === ASKED_TOOL) {
          await apiDelete(request, `/chat/tool-grants/${id}`);
        }
      }
      await runFixture(undefined);
    },
    { auto: true },
  ],
  world: [
    async ({ playwright }, runFixture) => {
      const request = await playwright.request.newContext({
        storageState: path.resolve(
          import.meta.dirname,
          "../../../../.playwright/storage-state.json",
        ),
      });
      const world = await createDockedChatWorld(request);
      try {
        await runFixture(world);
      } finally {
        await deleteDockedChatWorld(request, world);
        await request.dispose();
      }
    },
    { scope: "worker" },
  ],
});

const THREAD_ID = /^[0-9a-f-]{36}$/u;
const SIDE_PANEL = '[data-slot="inspector-chat-panel"]';
const DOCUMENT_TEXT = "Stella E2E test document.";

const dockedChat = async (page: Page, url: string) => {
  await page.goto(url, { waitUntil: "commit" });
  // The chat sends the document as it is read here, so it has to be open.
  await expect(
    page.locator(".layout-run-text", { hasText: DOCUMENT_TEXT }),
  ).toBeVisible(ready);
  return page.locator('[data-slot="docked-chat-column"]');
};

/**
 * `open` returns the chat under test: another one can be mounted beside it.
 * `maxPresses` is how many times Shift+Tab may be pressed from the message
 * field to the last of the answers on the chat's second question.
 */
const CHATS = {
  "full page": {
    maxPresses: 6,
    open: async (page: Page) => {
      await page.goto("/chat", { waitUntil: "commit" });
      return page.getByRole("main");
    },
    ownChatId: async (page: Page) => path.basename(await openedThread(page)),
  },
  "side panel": {
    maxPresses: 4,
    open: async (page: Page) => {
      await page.goto("/chat", { waitUntil: "commit" });
      await openGlobalSearch(page);
      await page
        .locator('[data-command-action-id="new-chat"]')
        .first()
        .click(ready);
      return page.locator(SIDE_PANEL);
    },
    ownChatId: async (page: Page) => {
      const panel = page.locator(SIDE_PANEL);
      await expect(panel).toHaveAttribute("data-chat-thread-id", THREAD_ID);
      return await panel.getAttribute("data-chat-thread-id");
    },
  },
  "document chat": {
    maxPresses: 4,
    open: async (page: Page, world: DockedChatWorld) =>
      await dockedChat(page, world.document.path),
    ownChatId: null,
  },
  "template chat": {
    maxPresses: 4,
    open: async (page: Page, world: DockedChatWorld) =>
      await dockedChat(
        page,
        `/knowledge/templates?template=${world.templateId}`,
      ),
    ownChatId: null,
  },
};

const SENDS = [
  async (chat: Locator) => {
    await chat.page().keyboard.press("Enter");
  },
  async (chat: Locator) => {
    await chat
      .getByRole("button", { name: messages.chat.sendPrompt })
      .click(ready);
  },
];

const { allowOnce, allowInConversation, alwaysAllow, deny } =
  messages.chat.approval;
/** Every answer the question offers. The width of the chat decides their order. */
const ANSWERS = [allowOnce, allowInConversation, alwaysAllow, deny];

const focusedText = async (page: Page) =>
  await page.evaluate(() => document.activeElement?.textContent ?? "");

/** What Shift+Tab stops at from the message field until it met every answer. */
const stopsToEveryAnswer = async (page: Page, maxPresses: number) => {
  const stops: string[] = [];
  while (
    stops.length < maxPresses &&
    !ANSWERS.every((answer) => stops.includes(answer))
  ) {
    await page.keyboard.press("Shift+Tab");
    stops.push(await focusedText(page));
  }
  return stops;
};

for (const [name, { maxPresses, open, ownChatId }] of Object.entries(CHATS)) {
  test(`${name}: a question leaves the keys in the message field, and Shift+Tab reaches its answers`, async ({
    chatIds,
    page,
    world,
  }) => {
    const chat = await open(page, world);
    const composer = chat.locator('[role="textbox"][contenteditable="true"]');
    const allow = chat.getByRole("button", { name: allowOnce, exact: true });
    for (const send of SENDS) {
      await composer.click(ready);
      await composer.pressSequentially(MOCK_CHAT_PROMPT.askApproval);
      await send(chat);
      await expect(allow).toBeVisible(ready);
      const chatId = await ownChatId?.(page);
      if (chatId) {
        chatIds.add(chatId);
      }
      await expect(composer).toBeFocused();

      // Sent words leave the field empty: a second Enter answers nothing.
      await expect(composer).toHaveText("");
      await page.keyboard.press("Enter");
      await expect(composer).toBeFocused();

      const shown = (
        await chat
          .locator('[data-slot="decision-bar"]')
          .filter({ has: allow })
          .getByRole("button")
          .allTextContents()
      ).map((answer) => answer.trim());
      expect(shown.toSorted()).toEqual(ANSWERS.toSorted());

      const stops = await stopsToEveryAnswer(page, maxPresses);
      // From the first answer on, every answer is on the way and nothing else.
      const answers = stops.slice(
        stops.findIndex((stop) => ANSWERS.includes(stop)),
      );
      expect(answers).toEqual(shown.toReversed());

      // Regenerate shows on the latest answer only, once its turn is over.
      const finished = chat.getByRole("button", {
        name: messages.common.regenerate,
        exact: true,
      });
      await expect(finished).toHaveCount(0);
      await chat.getByRole("button", { name: deny, exact: true }).click(ready);
      await expect(finished).toBeVisible(ready);
      await expect(allow).toHaveCount(0);
    }
  });
}
