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
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

type ApprovalFixtures = {
  /** Chats to delete after the test; the others go with their document. */
  chatIds: Set<string>;
  /** Without it, an "always" left by another run answers the question. */
  asksFirst: undefined;
  /** Its own matter: a chat that names a matter goes out of reach with it. */
  matter: TestWorkspace;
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
  matter: async ({ page, request }, runFixture, testInfo) => {
    const matter = await createTestWorkspace(request, "waiting-question");
    try {
      await runFixture(matter);
    } finally {
      await leaveAfterSuccess(page, testInfo);
      await deleteTestWorkspace(request, matter.id);
    }
  },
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

/** The last words of the answer before `askApprovalAfterAnswer`'s question. */
const LAST_SECTION = "Section 40.";
const ASK_NOW = "e2e:ask-now";

/** Holds the rest of an answer back where its question comes, until the
 *  returned function lets it through: what comes before is then on screen
 *  however slow the machine is. */
const holdQuestion = async (page: Page) => {
  await page.addInitScript((askNow) => {
    const asked = new Promise<void>((resolve) => {
      window.addEventListener(askNow, () => resolve(), { once: true });
    });
    const plainFetch = window.fetch.bind(window);
    window.fetch = Object.assign(
      async (...request: Parameters<typeof fetch>) => {
        const response = await plainFetch(...request);
        const type = response.headers.get("content-type") ?? "";
        if (response.body === null || !type.includes("text/event-stream")) {
          return response;
        }
        let unfinished = "";
        const held = new TransformStream<string, string>({
          flush: (answer) => answer.enqueue(unfinished),
          transform: async (text, answer) => {
            const events = (unfinished + text).split("\n\n");
            unfinished = events.pop() ?? "";
            for (const event of events) {
              if (event.includes("TOOL_CALL_START")) {
                await asked;
              }
              answer.enqueue(`${event}\n\n`);
            }
          },
        });
        return new Response(
          response.body
            .pipeThrough(new TextDecoderStream())
            .pipeThrough(held)
            .pipeThrough(new TextEncoderStream()),
          response,
        );
      },
      window.fetch,
    );
  }, ASK_NOW);
  return async () => {
    await page.evaluate((askNow) => {
      window.dispatchEvent(new Event(askNow));
    }, ASK_NOW);
  };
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
  const roomAbove = async (element: Locator) => {
    const [area, box] = await Promise.all([
      scroller.evaluate((el) => el.getBoundingClientRect().top),
      element.evaluate((el) => el.getBoundingClientRect().top),
    ]);
    return box - area;
  };
  return {
    offset: async () => await scroller.evaluate((el) => el.scrollTop),
    distanceToEnd: async () =>
      await scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    scrollable: async () =>
      await scroller.evaluate((el) => el.scrollHeight - el.clientHeight),
    /** Resolves once the chat's messages keep their place on the screen: a smooth
     *  scroll is over, during which the browser drops a single turn of the
     *  wheel, and no row was added or changed its height. */
    atRest: async () => {
      await scroller.evaluate(async (el) => {
        const places = () =>
          [
            el.scrollTop,
            el.scrollHeight,
            ...Array.from(
              el.querySelectorAll("[data-chat-message-id]"),
              (message) => {
                const { bottom, top } = message.getBoundingClientRect();
                return `${top} ${bottom}`;
              },
            ),
          ].join(",");
        let last = places();
        for (let still = 0; still < 12; still++) {
          await new Promise((resolve) => {
            requestAnimationFrame(resolve);
          });
          const now = places();
          if (now !== last) {
            last = now;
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
    /** How far below the area's top `element` starts; negative above it. */
    roomAbove,
    /** How far `element` reaches above the area. */
    hiddenAbove: async (element: Locator) =>
      Math.max(0, -(await roomAbove(element))),
  };
};

/** Selects the first `word` in `text` with a double click where it stands. */
const selectWord = async (text: Locator, word: string) => {
  const { x, y } = await text.evaluate((element, wanted) => {
    const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) {
      const at = texts.currentNode.nodeValue?.indexOf(wanted) ?? -1;
      if (at !== -1) {
        const range = document.createRange();
        range.setStart(texts.currentNode, at);
        range.setEnd(texts.currentNode, at + wanted.length);
        const box = range.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) {
          throw new Error(`"${wanted}" is not drawn`);
        }
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }
    }
    throw new Error(`The text has no "${wanted}"`);
  }, word);
  await text.page().mouse.dblclick(x, y);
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

/** The round button in the status row that goes to the chat's end. */
const toEndOf = (chat: Locator, words: typeof messages | typeof german) =>
  chat.getByRole("button", { name: words.common.scrollToBottom, exact: true });

/** The corners and the middle of `button` are its own: nothing covers it, and
 *  the chat's transcript and its message field end before it begins. */
const standsClearOf = async (button: Locator, others: Locator[]) => {
  const own = await button.evaluate((element) => {
    const { bottom, left, right, top } = element.getBoundingClientRect();
    const middle = (top + bottom) / 2;
    return {
      bottom,
      left,
      right,
      top,
      uncovered: [left + 3, (left + right) / 2, right - 3].every((x) =>
        element.contains(document.elementFromPoint(x, middle)),
      ),
    };
  });
  expect(own.uncovered).toBe(true);
  for (const other of others) {
    const box = await other.evaluate((element) => {
      const { bottom, left, right, top } = element.getBoundingClientRect();
      return { bottom, left, right, top };
    });
    const apart =
      box.bottom <= own.top ||
      own.bottom <= box.top ||
      box.right <= own.left ||
      own.right <= box.left;
    expect(apart).toBe(true);
  }
};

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

      test(`the way to the end covers nothing and answers to the keys at ${width}px`, async ({
        baseURL,
        page,
        world,
      }) => {
        await readIn(page, language, baseURL ?? "http://localhost:3000");
        await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
        const chat = await CHATS[name].open(page, world);
        await askIn(chat);
        const bar = answersOf(chat, words.chat.approval.deny);
        await expect(bar).toBeVisible(ready);
        const scroller = await scrollerOf(bar);
        const field = messageField(chat);
        const toEnd = toEndOf(chat, words);
        await growAbove(bar, 300);
        await expect
          .poll(async () => await scroller.hiddenBelow(bar, field))
          .toBe(0);
        await scroller.atRest();
        await expect(toEnd).toHaveCount(0);

        await bar.hover();
        await page.mouse.wheel(0, -60);
        await expect(toEnd).toBeVisible();
        await expect(field).toBeFocused();
        await standsClearOf(toEnd, [
          chat.locator('[data-slot="chat-thread-scroll"]'),
          field,
        ]);

        // A browser may still be moving for the wheel.
        await scroller.atRest();
        const readingAt = await scroller.offset();
        for (let presses = 0; presses < 8; presses++) {
          await page.keyboard.press("Tab");
          if (await toEnd.evaluate((el) => el === document.activeElement)) {
            break;
          }
        }
        await expect(toEnd).toBeFocused();
        expect(await scroller.offset()).toBe(readingAt);
        await page.keyboard.press("Enter");
        await expect
          .poll(async () => await scroller.hiddenBelow(bar, field))
          .toBe(0);
        expect(await scroller.hiddenAbove(bar)).toBe(0);
        await expect(toEnd).toHaveCount(0);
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
    // The card fits just so: it is whole, and the room below it gives way.
    const card = chat.locator("[data-awaits-reader]");
    const field = messageField(chat);
    await expect
      .poll(async () =>
        Math.max(
          await scroller.hiddenAbove(card),
          await scroller.hiddenBelow(card, field),
        ),
      )
      .toBeLessThan(1);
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
      const askNow = await holdQuestion(page);
      const chat = await open(page, world);
      await askIn(chat, MOCK_CHAT_PROMPT.askApprovalAfterAnswer);
      const bar = answersOf(chat, deny);
      // The answer is followed while it is written.
      await expect(chat.getByText(LAST_SECTION)).toBeInViewport(ready);
      await expect(bar).toHaveCount(0);
      await askNow();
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
      await expect(toEndOf(chat, messages)).toHaveCount(0);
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
      const askNow = await holdQuestion(page);
      const chat = await open(page, world);
      await askIn(chat, MOCK_CHAT_PROMPT.askApprovalAfterAnswer);
      // The answer is still being written here.
      const section = chat.getByText(LAST_SECTION);
      await expect(section).toBeAttached(ready);
      const scroller = await scrollerOf(section);
      await section.hover();
      await page.mouse.wheel(0, -120);
      await expect.poll(scroller.distanceToEnd).toBeGreaterThan(100);
      await scroller.atRest();
      const readingAt = await scroller.offset();
      const bar = answersOf(chat, deny);
      await expect(bar).toHaveCount(0);

      await askNow();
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

      // The button says there is more below, and goes there.
      const field = messageField(chat);
      const toEnd = toEndOf(chat, messages);
      await expect(toEnd).toBeVisible();
      await expect(field).toBeFocused();
      await toEnd.click();
      await expect
        .poll(async () => await scroller.hiddenBelow(bar, field))
        .toBe(0);
      expect(await scroller.hiddenAbove(bar)).toBe(0);
      await expect(toEnd).toHaveCount(0);
      await growAbove(bar, 60);
      await expect
        .poll(async () => await scroller.hiddenBelow(bar, field))
        .toBe(0);
      await expect(toEnd).toHaveCount(0);

      // A mouse leaves the focus alone; a key takes it along, to the question
      // itself and no answer to it.
      const card = chat.locator("[data-awaits-reader]");
      await expect(card).not.toBeFocused();
      await bar.hover();
      await page.mouse.wheel(0, -120);
      await expect(toEnd).toBeVisible();
      await toEnd.press("Enter");
      await expect(card).toBeFocused();
      await expect(card).toHaveRole("group");
      await expect(card).toHaveAccessibleName(
        new RegExp(messages.chat.tool.counterparty_check, "u"),
      );
      await expect
        .poll(async () => await scroller.hiddenBelow(bar, field))
        .toBe(0);
      await expect(bar).toBeAttached();
    });
  });
}

test("document chat: a question that comes while text is selected shows its button, which brings the answers", async ({
  page,
  world,
}) => {
  await page.setViewportSize({ width: 390, height: VIEWPORT_HEIGHT });
  const askNow = await holdQuestion(page);
  const chat = await CHATS["document chat"].open(page, world);
  await askIn(chat, "Compare the contracts");
  await expect(
    chat.getByRole("button", { name: messages.common.regenerate, exact: true }),
  ).toBeVisible(ready);
  await askIn(chat);
  // Not the answer being written: that one is drawn anew as it goes on.
  const sent = chat.getByText(MOCK_CHAT_PROMPT.askApproval);
  await expect(sent).toBeInViewport(ready);
  // Two questions and two answers: the second answer has started, which adds
  // its row, and waits before its question.
  await expect(chat.locator("[data-chat-message-id]")).toHaveCount(4, ready);
  const scroller = await scrollerOf(sent);
  await scroller.atRest();
  await selectWord(sent, "Look");
  // Nobody writes now, so the question could take the focus.
  await expect(messageField(chat)).not.toBeFocused();
  const selected = async () =>
    await page.evaluate(() => document.getSelection()?.toString().trim());
  expect(await selected()).toBe("Look");
  const readingAt = await scroller.offset();

  await askNow();
  const toEnd = toEndOf(chat, messages);
  await expect(toEnd).toBeVisible(ready);
  const bar = answersOf(chat, deny);
  await expect(bar).toBeAttached();
  expect(await scroller.offset()).toBe(readingAt);
  expect(await selected()).toBe("Look");
  await toEnd.click();
  const field = messageField(chat);
  await expect.poll(async () => await scroller.hiddenBelow(bar, field)).toBe(0);
  expect(await scroller.hiddenAbove(bar)).toBe(0);
  await expect(toEnd).toHaveCount(0);
});

/** The changes to the template that wait below its chat. The mark of a step
 *  that still runs is `pending` too, and asks nothing. */
const suggestionsIn = (chat: Locator) =>
  chat
    .locator('[data-slot="chat-thread-scroll"] [data-status="pending"]')
    .filter({
      has: chat
        .page()
        .getByRole("button", { name: messages.common.accept, exact: true }),
    });

/** What stands below the question, and who put it there. */
const BELOW_THE_QUESTION = {
  "messages that wait their turn": {
    after: async (chat: Locator) => {
      for (const words of ["Then the deadlines", "Then the penalties"]) {
        await askIn(chat, words);
        await expect(chat.getByText(words)).toBeAttached(ready);
      }
      return chat.getByText("Then the penalties");
    },
    before: null,
    names: ["document chat", "template chat"],
  },
  "suggestion cards": {
    after: async (chat: Locator) => suggestionsIn(chat).last(),
    before: async (chat: Locator) => {
      await askIn(chat, MOCK_CHAT_PROMPT.editTemplate);
      await expect(suggestionsIn(chat)).toBeAttached(ready);
    },
    names: ["template chat"],
  },
} as const;

for (const [what, { after, before, names }] of Object.entries(
  BELOW_THE_QUESTION,
)) {
  for (const name of names) {
    test(`${name}: the whole question is in view with ${what} below it`, async ({
      page,
      world,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const chat = await CHATS[name].open(page, world);
      await before?.(chat);
      await askIn(chat);
      const bar = answersOf(chat, deny);
      await expect(bar).toBeVisible(ready);
      await after(chat);
      const question = chat.locator("[data-awaits-reader]");
      const scroller = await scrollerOf(bar);
      await scroller.atRest();
      // At the very end its first lines would be above the view.
      const toEnd = await scroller.distanceToEnd();
      const room = await scroller.roomAbove(question);
      expect(toEnd).toBeGreaterThan(room);
      expect(room).toBeGreaterThanOrEqual(0);
      expect(await scroller.hiddenBelow(question, messageField(chat))).toBe(0);
    });

    test(`${name}: a question is in view with ${what} below it, which stay in reach`, async ({
      page,
      world,
    }) => {
      // Low enough for what is below to fill most of the chat.
      await page.setViewportSize({ width: 390, height: 600 });
      const chat = await CHATS[name].open(page, world);
      await before?.(chat);
      await askIn(chat);
      const bar = answersOf(chat, deny);
      await expect(bar).toBeVisible(ready);
      const last = await after(chat);
      const scroller = await scrollerOf(bar);
      const field = messageField(chat);
      const toEnd = toEndOf(chat, messages);
      await scroller.atRest();
      expect(await scroller.distanceToEnd()).toBeGreaterThan(60);
      expect(await scroller.hiddenBelow(bar, field)).toBe(0);
      expect(await scroller.hiddenAbove(bar)).toBe(0);
      await expect(toEnd).toHaveCount(0);

      // The reader goes on to what is below and stays there.
      await bar.hover();
      await page.mouse.wheel(0, 1000);
      await expect.poll(scroller.distanceToEnd).toBeLessThan(1);
      await expect(last).toBeInViewport();
      const readingAt = await scroller.offset();
      await growAbove(bar, 40);
      await scroller.atRest();
      expect(await scroller.offset()).toBe(readingAt);
      await expect(toEnd).toHaveCount(0);

      // Once it is answered they follow the end again.
      await chat.getByRole("button", { name: deny, exact: true }).click(ready);
      await expect(bar).toHaveCount(0);
      await expect.poll(scroller.distanceToEnd).toBeLessThan(1);
    });
  }
}

/** The question that waits, as the chat gives it the focus. */
const waitingCard = (chat: Locator) => chat.locator("[data-awaits-reader]");

/** The Tab key from the card to `control`. */
const tabTo = async (control: Locator) => {
  const focused = async () =>
    await control.evaluate((element) => element === document.activeElement);
  for (let presses = 0; presses < 8 && !(await focused()); presses++) {
    await control.page().keyboard.press("Tab");
  }
  await expect(control).toBeFocused();
};

/** How far the ring of a focused control reaches outside its box. */
const RING_PX = 3;

/** What is left of the room around `card` in each box that cuts it off. */
const roomForRing = async (card: Locator) =>
  await card.evaluate((element) => {
    const own = element.getBoundingClientRect();
    const rooms: number[] = [];
    for (
      let box = element.parentElement;
      box !== null;
      box = box.parentElement
    ) {
      const style = getComputedStyle(box);
      const area = box.getBoundingClientRect();
      if (style.overflowX !== "visible") {
        rooms.push(own.left - area.left, area.right - own.right);
      }
      if (style.overflowY !== "visible") {
        rooms.push(own.top - area.top, area.bottom - own.bottom);
      }
    }
    return Math.min(...rooms);
  });

const shadowOf = async (control: Locator) =>
  await control.evaluate((element) => getComputedStyle(element).boxShadow);

for (const key of ["Space", "Enter"] as const) {
  for (const name of ["full page", "document chat"] as const) {
    test(`${name}: a question gives its card the focus, where ${key} answers nothing; Tab and Enter allow`, async ({
      chatIds,
      page,
      world,
    }) => {
      const { open, ownChatId } = CHATS[name];
      await page.setViewportSize({ width: 390, height: VIEWPORT_HEIGHT });
      const askNow = await holdQuestion(page);
      const chat = await open(page, world);
      // A new chat gives its field the focus once it has an address.
      await askIn(chat, "Compare the contracts");
      await expect(
        chat.getByRole("button", {
          name: messages.common.regenerate,
          exact: true,
        }),
      ).toBeVisible(ready);
      await askIn(chat);
      const sent = chat
        .getByRole("paragraph")
        .filter({ hasText: MOCK_CHAT_PROMPT.askApproval });
      await expect(sent).toBeInViewport(ready);
      // Nobody writes now.
      await sent.click();
      await expect(messageField(chat)).not.toBeFocused();

      await page.keyboard.down(key);
      await askNow();
      const card = waitingCard(chat);
      await expect(card).toBeFocused(ready);
      const chatId = await ownChatId?.(page);
      if (chatId) {
        chatIds.add(chatId);
      }
      const allow = chat.getByRole("button", { name: allowOnce, exact: true });
      // Playwright repeats a key that is down already.
      await page.keyboard.down(key);
      await page.keyboard.down(key);
      await page.keyboard.up(key);
      await page.keyboard.press(key);
      await settled(page);
      await expect(card).toBeFocused();
      await expect(allow).toBeVisible();

      // The key was the last thing used, so the card shows the ring of every
      // control, and nothing cuts it off.
      const scroller = await scrollerOf(card);
      await scroller.atRest();
      expect(await roomForRing(card)).toBeGreaterThanOrEqual(RING_PX);
      const ring = await shadowOf(card);

      await page.keyboard.down(key);
      await tabTo(allow);
      expect(ring).not.toBe("none");
      expect(await shadowOf(card)).not.toBe(ring);
      await page.keyboard.down(key);
      await page.keyboard.up(key);
      await settled(page);
      await expect(allow).toBeFocused();

      await page.keyboard.press("Enter");
      await expect(allow).toHaveCount(0, ready);
      await expect(
        chat.getByRole("button", {
          name: messages.common.regenerate,
          exact: true,
        }),
      ).toBeVisible(ready);
    });
  }
}

test("full page: the next question gives its card the focus once the first one is answered, and a repeated key answers nothing", async ({
  matter,
  page,
}) => {
  await page.goto(`/chat/workspaces/${matter.id}/new`, { waitUntil: "commit" });
  const chat = page.getByRole("main");
  await askIn(chat, MOCK_CHAT_PROMPT.twoQuestions);
  const card = waitingCard(chat);
  await expect(card).toBeVisible(ready);
  const answer = chat.getByPlaceholder("Your answer");
  await answer.fill("Buyer");
  const first = await card.getAttribute("data-awaits-reader");

  await page.keyboard.down("Enter");
  await expect(card).not.toHaveAttribute(
    "data-awaits-reader",
    first ?? "",
    ready,
  );
  await expect(card).toBeFocused(ready);
  await page.keyboard.down("Enter");
  await settled(page);
  await expect(card).toBeFocused();

  // Enter is still down.
  await tabTo(answer);
  await page.keyboard.type("Czech law");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await settled(page);
  await expect(answer).toBeFocused();
  await expect(answer).toHaveValue("Czech law");

  await page.keyboard.press("Enter");
  await expect(chat.getByText("Done.", { exact: true })).toBeVisible(ready);
});
