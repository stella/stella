import type { Locator, Page, TestInfo } from "@playwright/test";
import path from "node:path";
import * as v from "valibot";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import german from "../../src/i18n/langs/de.json" with { type: "json" };
import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDelete, apiGet } from "../helpers/api";
import { openedThread } from "../helpers/chat-page";
import {
  createDockedChatWorld,
  deleteDockedChatWorld,
} from "../helpers/docked-chat-fixtures";
import type { DockedChatWorld } from "../helpers/docked-chat-fixtures";
import { openGlobalSearch } from "../helpers/global-search";
import { setPresentationPrefs } from "../helpers/presentation-prefs";
import { contractJson, respond } from "../helpers/route-mock";
import { expect, test as base } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

type ApprovalFixtures = {
  /** Chats to delete after the test; the others go with their document. */
  chatIds: Set<string>;
  /** Without it, an "always" left by another run answers the question. */
  asksFirst: undefined;
  /** Its own document for each test: a question left waiting in the chat
   *  would queue the next test's message. */
  world: DockedChatWorld;
};

/** The step `MOCK_CHAT_PROMPT.askApproval` asks for. */
const ASKED_TOOL = "counterparty_check";

/** An open chat reads itself again once it is deleted. After a failure the
 *  page stays for its screenshot. */
const leaveAfterSuccess = async (page: Page, testInfo: TestInfo) => {
  if (testInfo.status === testInfo.expectedStatus) {
    await page.goto("about:blank", { waitUntil: "commit" });
  }
};

const test = base.extend<ApprovalFixtures>({
  chatIds: async ({ page, request }, runFixture, testInfo) => {
    const ids = new Set<string>();
    await runFixture(ids);
    await leaveAfterSuccess(page, testInfo);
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
  // Its own document for each test: a question left waiting in the chat would
  // queue the next test's message.
  world: async ({ page, request }, runFixture, testInfo) => {
    const world = await createDockedChatWorld(request);
    try {
      await runFixture(world);
    } finally {
      await leaveAfterSuccess(page, testInfo);
      await deleteDockedChatWorld(request, world);
    }
  },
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

const PHONE_MAX_WIDTH = 768;
const CLOSE_IN_ANY_LANGUAGE = new RegExp(
  `^(?:${messages.common.close}|${german.common.close})$`,
  "u",
);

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
    open: async (page: Page, world: DockedChatWorld) => {
      const chat = await dockedChat(
        page,
        `/knowledge/templates?template=${world.templateId}`,
      );
      // On a phone the template's fields open over its chat.
      if ((page.viewportSize()?.width ?? 0) < PHONE_MAX_WIDTH) {
        await page
          .getByRole("button", { name: CLOSE_IN_ANY_LANGUAGE })
          .click(ready);
      }
      return chat;
    },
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
        await answersOf(chat, allowOnce).getByRole("button").allTextContents()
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

const VIEWPORT_HEIGHT = 780;

const messageField = (chat: Locator) =>
  chat.locator('[role="textbox"][contenteditable="true"]');

const askIn = async (
  chat: Locator,
  prompt: string = MOCK_CHAT_PROMPT.askApproval,
) => {
  await messageField(chat).click(ready);
  await messageField(chat).pressSequentially(prompt);
  await chat.page().keyboard.press("Enter");
};

/** The chat's own scroll container, found from something inside it. */
const scrollerOf = async (inside: Locator) => {
  const scroller = await inside.evaluateHandle((element) => {
    let current = element.parentElement;
    while (
      current !== null &&
      !["auto", "scroll"].includes(getComputedStyle(current).overflowY)
    ) {
      current = current.parentElement;
    }
    if (current === null) {
      throw new Error("The chat has no scroll container");
    }
    return current;
  });
  return {
    offset: async () => await scroller.evaluate((el) => el.scrollTop),
    distanceToEnd: async () =>
      await scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    scrollable: async () =>
      await scroller.evaluate((el) => el.scrollHeight - el.clientHeight),
    /** Resolves once a smooth scroll is over: while one runs, the browser
     *  drops a single turn of the wheel. */
    atRest: async () => {
      await scroller.evaluate(async (el) => {
        let last = el.scrollTop;
        for (let still = 0; still < 12; still++) {
          await new Promise((resolve) => {
            requestAnimationFrame(resolve);
          });
          if (el.scrollTop !== last) {
            last = el.scrollTop;
            still = 0;
          }
        }
      });
    },
    /** How far `element` reaches below the area, or under the message field. */
    hiddenBelow: async (element: Locator, field: Locator) => {
      const [area, box, composer] = await Promise.all([
        scroller.evaluate((el) => el.getBoundingClientRect().bottom),
        element.evaluate((el) => el.getBoundingClientRect().bottom),
        field.evaluate((el) => el.getBoundingClientRect().top),
      ]);
      return Math.max(0, box - Math.min(area, composer));
    },
    /** How far `element` reaches above the area. */
    hiddenAbove: async (element: Locator) => {
      const [area, box] = await Promise.all([
        scroller.evaluate((el) => el.getBoundingClientRect().top),
        element.evaluate((el) => el.getBoundingClientRect().top),
      ]);
      return Math.max(0, area - box);
    },
  };
};

/** Two frames: a resize is reported, and answered, by the second one. */
const settled = async (page: Page) => {
  await page.evaluate(
    async () =>
      await new Promise((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(resolve);
        });
      }),
  );
};

/** The card gets higher above its answers, as when its layout changes. */
const growAbove = async (bar: Locator, pixels: number) => {
  await bar.evaluate((element, height) => {
    if (element.parentElement === null) {
      throw new Error("The answers have no card");
    }
    const { style } = element.parentElement;
    style.paddingTop = `${Number.parseFloat(style.paddingTop || "0") + height}px`;
  }, pixels);
};

const sessionSchema = v.looseObject({
  user: v.looseObject({ locale: v.nullable(v.string()) }),
});

/** Reads in `language` without writing it to the account other tests share. */
const readIn = async (page: Page, language: "de" | "en", url: string) => {
  await setPresentationPrefs({
    context: page.context(),
    patch: { visitorLocale: language },
    url,
  });
  await page.route(
    ({ pathname }) => pathname === "/api/auth/get-session",
    async (route) => {
      const response = await route.fetch();
      const session = v.parse(sessionSchema, await response.json());
      await respond(
        route,
        contractJson(sessionSchema, {
          ...session,
          user: { ...session.user, locale: language },
        }),
        { response },
      );
    },
  );
};

/** The bar that offers `answer`, in a chat where one question waits. */
const answersOf = (chat: Locator, answer: string) =>
  chat.locator('[data-slot="decision-bar"]').filter({
    has: chat.page().getByRole("button", { name: answer, exact: true }),
  });

for (const [name, language, words] of [
  ["document chat", "en", messages],
  ["document chat", "de", german],
  ["template chat", "en", messages],
  ["template chat", "de", german],
] as const) {
  test.describe(`${name} in ${language}`, () => {
    for (const width of [390, 360]) {
      test(`every answer to a question stands above the message field at ${width}px`, async ({
        baseURL,
        page,
        world,
      }) => {
        await readIn(page, language, baseURL ?? "http://localhost:3000");
        await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
        const chat = await CHATS[name].open(page, world);
        // The second one comes below the first one and its answer.
        for (const windowWidth of [width, width - 8]) {
          await page.setViewportSize({
            width: windowWidth,
            height: VIEWPORT_HEIGHT,
          });
          await askIn(chat);
          const bar = answersOf(chat, words.chat.approval.deny);
          await expect(bar).toHaveAttribute(
            "data-layout",
            /^(?:stack|pairs)$/u,
            ready,
          );
          const scroller = await scrollerOf(bar);
          expect(await scroller.scrollable()).toBeGreaterThan(0);
          const field = messageField(chat);
          await expect
            .poll(async () => await scroller.hiddenBelow(bar, field))
            .toBe(0);
          await expect(field).toBeFocused();

          // It stays there while the bar is measured again.
          await page.setViewportSize({
            width: windowWidth - 4,
            height: VIEWPORT_HEIGHT,
          });
          await settled(page);
          expect(await scroller.hiddenBelow(bar, field)).toBe(0);
          await chat
            .getByRole("button", {
              name: words.chat.approval.deny,
              exact: true,
            })
            .click(ready);
          await expect(bar).toHaveCount(0);
        }
      });
    }
  });
}

for (const name of ["document chat", "template chat"] as const) {
  test(`${name}: a waiting question that grows stays in view, and a reader who scrolled up stays where they are`, async ({
    page,
    world,
  }) => {
    await page.setViewportSize({ width: 390, height: VIEWPORT_HEIGHT });
    const chat = await CHATS[name].open(page, world);
    await askIn(chat);
    const bar = answersOf(chat, deny);
    await expect(bar).toBeVisible(ready);
    const scroller = await scrollerOf(bar);
    const field = messageField(chat);
    await expect
      .poll(async () => await scroller.hiddenBelow(bar, field))
      .toBe(0);

    const grow = async (pixels: number) => {
      await growAbove(bar, pixels);
      await settled(page);
    };
    // Growing again while the last scroll still runs: one way, to the end.
    const offsets = await bar.evaluate(async (element) => {
      const area = element.closest(".overflow-y-auto");
      if (area === null || element.parentElement === null) {
        throw new Error("The chat has no scroll container");
      }
      const { style } = element.parentElement;
      const seen: number[] = [];
      for (let frame = 0; frame < 90; frame++) {
        if (frame < 40 && frame % 8 === 0) {
          style.paddingTop = `${3 * (frame + 8)}px`;
        }
        await new Promise((resolve) => {
          requestAnimationFrame(resolve);
        });
        seen.push(area.scrollTop);
      }
      return seen;
    });
    expect(offsets).toEqual(offsets.toSorted((a, b) => a - b));
    await expect
      .poll(async () => await scroller.hiddenBelow(bar, field))
      .toBe(0);
    // Higher than the area: the answers are the part in view.
    await grow(400);
    await expect
      .poll(async () => await scroller.hiddenBelow(bar, field))
      .toBe(0);
    expect(await scroller.hiddenAbove(bar)).toBe(0);
    // A lower window leaves the chat a lower area.
    await page.setViewportSize({ width: 390, height: 600 });
    await expect
      .poll(async () => await scroller.hiddenBelow(bar, field))
      .toBe(0);
    await expect(field).toBeFocused();

    await bar.hover();
    await scroller.atRest();
    await page.mouse.wheel(0, -250);
    await expect.poll(scroller.distanceToEnd).toBeGreaterThan(200);
    await settled(page);
    const readingAt = await scroller.offset();
    await page.setViewportSize({ width: 384, height: 600 });
    await settled(page);
    expect(await scroller.offset()).toBe(readingAt);
    await grow(60);
    expect(await scroller.offset()).toBe(readingAt);
    await expect(field).toBeFocused();
  });
}

/**
 * Windows whose chat stacks the answers; each step makes them measure again.
 * The chat scrolls by less than the answers would shrink to in one row: a chat
 * that scrolls further gets its place back from the browser's scroll anchoring.
 */
const MEASURED_AGAIN = [
  { height: 780, name: "document chat", widths: [390, 386, 382] },
  { height: 500, name: "side panel", widths: [1000, 900, 800] },
] as const;

for (const { height, name, widths } of MEASURED_AGAIN) {
  test(`${name}: measuring the answers again moves neither a reader at the end nor one further up`, async ({
    chatIds,
    page,
    world,
  }) => {
    const { open, ownChatId } = CHATS[name];
    await page.setViewportSize({ width: widths[0], height });
    const chat = await open(page, world);
    await askIn(chat);
    const bar = answersOf(chat, deny);
    await expect(bar).toHaveAttribute(
      "data-layout",
      /^(?:stack|pairs)$/u,
      ready,
    );
    const chatId = await ownChatId?.(page);
    if (chatId) {
      chatIds.add(chatId);
    }
    const scroller = await scrollerOf(bar);
    await expect.poll(scroller.scrollable).toBeGreaterThan(25);
    const toEnd = chat.getByRole("button", {
      name: messages.common.scrollToBottom,
    });

    await bar.hover();
    await page.mouse.wheel(0, 1000);
    await expect.poll(scroller.distanceToEnd).toBeLessThan(1);
    await page.setViewportSize({ width: widths[1], height });
    await settled(page);
    expect(await scroller.distanceToEnd()).toBeLessThan(1);
    await expect(toEnd).toHaveCount(0);

    await scroller.atRest();
    await page.mouse.wheel(0, -20);
    await expect.poll(scroller.distanceToEnd).toBeGreaterThan(15);
    await settled(page);
    const readingAt = await scroller.offset();
    await page.setViewportSize({ width: widths[2], height });
    await settled(page);
    expect(await scroller.offset()).toBe(readingAt);

    // Back at the end, the reader follows what comes next.
    await bar.hover();
    await page.mouse.wheel(0, 1000);
    await expect.poll(scroller.distanceToEnd).toBeLessThan(1);
    await growAbove(bar, 40);
    await expect.poll(scroller.distanceToEnd).toBeLessThan(1);
    await expect(toEnd).toHaveCount(0);
  });
}

for (const [name, width] of [
  ["side panel", 1000],
  ["document chat", 390],
  ["template chat", 390],
] as const) {
  test.describe(`${name}: a question after an answer of several views`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
    });

    test("is in view for a reader at the end", async ({
      chatIds,
      page,
      world,
    }) => {
      const { open, ownChatId } = CHATS[name];
      const chat = await open(page, world);
      await askIn(chat, MOCK_CHAT_PROMPT.askApprovalAfterAnswer);
      const bar = answersOf(chat, deny);
      // The answer is followed while it is written.
      await expect(chat.getByText("Section 12.")).toBeInViewport(ready);
      await expect(bar).toHaveCount(0);
      await expect(bar).toBeAttached(ready);
      const chatId = await ownChatId?.(page);
      if (chatId) {
        chatIds.add(chatId);
      }
      const scroller = await scrollerOf(bar);
      expect(await scroller.scrollable()).toBeGreaterThan(VIEWPORT_HEIGHT);
      const field = messageField(chat);
      await expect
        .poll(async () => await scroller.hiddenBelow(bar, field))
        .toBe(0);
      expect(await scroller.hiddenAbove(bar)).toBe(0);
      await expect(field).toBeFocused();
      await growAbove(bar, 60);
      await expect
        .poll(async () => await scroller.hiddenBelow(bar, field))
        .toBe(0);
    });

    test("leaves a reader who scrolled up where they are", async ({
      chatIds,
      page,
      world,
    }) => {
      const { open, ownChatId } = CHATS[name];
      const chat = await open(page, world);
      await askIn(chat, MOCK_CHAT_PROMPT.askApprovalAfterAnswer);
      // The answer is still being written here.
      const section = chat.getByText("Section 12.");
      await expect(section).toBeAttached(ready);
      const scroller = await scrollerOf(section);
      await section.hover();
      await page.mouse.wheel(0, -120);
      await expect.poll(scroller.distanceToEnd).toBeGreaterThan(100);
      await scroller.atRest();
      const readingAt = await scroller.offset();
      const bar = answersOf(chat, deny);
      await expect(bar).toHaveCount(0);

      await expect(bar).toBeAttached(ready);
      const chatId = await ownChatId?.(page);
      if (chatId) {
        chatIds.add(chatId);
      }
      await scroller.atRest();
      expect(await scroller.offset()).toBe(readingAt);
      await growAbove(bar, 60);
      await scroller.atRest();
      expect(await scroller.offset()).toBe(readingAt);
    });
  });
}

test("document chat: a reader who turns the wheel up while the chat still scrolls is not pulled back", async ({
  page,
  world,
}) => {
  await page.setViewportSize({ width: 390, height: VIEWPORT_HEIGHT });
  const chat = await CHATS["document chat"].open(page, world);
  await askIn(chat);
  const bar = answersOf(chat, deny);
  await expect(bar).toBeVisible(ready);
  const scroller = await scrollerOf(bar);
  await scroller.atRest();
  await bar.hover();

  await growAbove(bar, 80);
  await page.mouse.wheel(0, -20);
  await scroller.atRest();
  const readingAt = await scroller.offset();
  await growAbove(bar, 60);
  await scroller.atRest();
  expect(await scroller.offset()).toBe(readingAt);
});
