import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { act, fireEvent, render } = await import("@testing-library/react");
const {
  ConversationContent,
  ConversationScrollButton,
  ConversationScrollProvider,
} = await import("@/components/ai-elements/conversation");

const { chatEnd } = await import("@/hooks/chat-question-focus");
const { useThreadScroll } =
  await import("@/components/ai-suggestions/use-thread-scroll");

const previousObserver = globalThis.ResizeObserver;
const previousFrame = globalThis.requestAnimationFrame;
afterAll(async () => {
  globalThis.ResizeObserver = previousObserver;
  globalThis.requestAnimationFrame = previousFrame;
  await unregisterDomEnvironment();
});

test("tracks both transcript padding and viewport resizing", () => {
  const boxes = new Map<string, ResizeObserverBoxOptions | undefined>();
  globalThis.ResizeObserver = class extends previousObserver {
    override observe(target: Element, options?: ResizeObserverOptions) {
      if (target instanceof HTMLElement && target.dataset["slot"]) {
        boxes.set(target.dataset["slot"], options?.box);
      }
      super.observe(target, options);
    }
  };
  render(
    <ConversationScrollProvider>
      <ConversationContent />
    </ConversationScrollProvider>,
  );
  expect(boxes.get("conversation-content")).toBe("border-box");
  expect(boxes.get("scroll-area-viewport")).toBe("border-box");
});

const VIEW_HEIGHT = 300;
const DOCKED_THREAD = {
  threadKey: "chat",
  file: undefined,
  lastMessageId: "answer",
};

const DockedChat = () => {
  const { scrollToEnd, setScrollBox } = useThreadScroll(DOCKED_THREAD);
  return (
    <>
      <div data-slot="scroll-area-viewport" ref={setScrollBox}>
        <div />
        <div {...chatEnd} />
      </div>
      <ConversationScrollButton scrollToEnd={scrollToEnd} />
    </>
  );
};

const ConversationChat = () => (
  <ConversationScrollProvider>
    <ConversationContent />
    <ConversationScrollButton />
  </ConversationScrollProvider>
);

/** The chat's scroll box 300 px high. Happy DOM lays nothing out and reports
 *  no size, so this does. */
const openChat = (chat: ReactNode) => {
  let contentHeight = 1000;
  const resized: (() => void)[] = [];
  globalThis.ResizeObserver = class extends previousObserver {
    constructor(callback: ResizeObserverCallback) {
      super(callback);
      resized.push(() => callback([], this));
    }
  };
  globalThis.requestAnimationFrame = (callback) => {
    callback(0);
    return 0;
  };
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      {chat}
    </IntlProvider>,
  );
  const box = view.container.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  );
  if (box === null) {
    throw new TypeError("The chat has no scroll box");
  }
  Object.defineProperties(box, {
    clientHeight: { value: VIEW_HEIGHT },
    scrollHeight: { get: () => contentHeight },
  });
  box.scrollTo = (options) => {
    const top = typeof options === "object" ? (options.top ?? 0) : 0;
    box.scrollTop = Math.min(top, contentHeight - VIEW_HEIGHT);
  };
  /** The browser tells of the app's own scroll only later. */
  const growUntold = (height: number) => {
    contentHeight = height;
    act(() => {
      for (const report of resized) {
        report();
      }
    });
  };
  const growTo = (height: number) => {
    growUntold(height);
    fireEvent.scroll(box);
  };
  growTo(contentHeight);
  /** A card that waits comes into the chat and ends at `end` in it, with
   *  `room` below it, which a docked composer may cover. */
  const ask = (
    end: number,
    { height = 100, isCovered = false, room = 0 } = {},
  ) => {
    const card = document.createElement("div");
    card.dataset["awaitsReader"] = "approval";
    card.getBoundingClientRect = () =>
      new DOMRect(0, end - height - box.scrollTop, 100, height);
    const content =
      box.querySelector('[data-slot="conversation-content"]') ??
      box.firstElementChild;
    if (!content) {
      throw new TypeError("The chat has no content");
    }
    content.append(card);
    content.getBoundingClientRect = () =>
      new DOMRect(0, 0, 100, end + room - box.scrollTop);
    content.toggleAttribute("data-docked-composer-clearance", isCovered);
    card.tabIndex = -1;
    return card;
  };
  const toEnd = () =>
    view.queryByRole("button", { name: messages.common.scrollToBottom });
  return { ask, box, close: view.unmount, growTo, growUntold, toEnd };
};

describe.each([
  ["conversation", <ConversationChat key="conversation" />],
  ["docked chat", <DockedChat key="docked" />],
])("%s", (_name, chat) => {
  test("a reader at the end stays there however much arrives at once", () => {
    const { box, close, growTo } = openChat(chat);
    growTo(2400);

    expect(box.scrollTop).toBe(2400 - VIEW_HEIGHT);
    close();
  });

  test("a wheel turned up before the view moved keeps the reader there", () => {
    const { box, close, growTo } = openChat(chat);
    const readingAt = box.scrollTop;
    fireEvent.wheel(box, { deltaY: -20 });
    growTo(1200);

    expect(box.scrollTop).toBe(readingAt);
    close();
  });

  test("the app's own scroll, told after a wheel turned up, is not the reader's return", () => {
    const { box, close, growTo, growUntold } = openChat(chat);
    growUntold(1200);
    fireEvent.wheel(box, { deltaY: -120 });
    fireEvent.scroll(box);
    growTo(1400);

    expect(box.scrollTop).toBe(1200 - VIEW_HEIGHT);
    close();
  });

  test("a reader who scrolled up a little is not moved by what arrives", () => {
    const { box, close, growTo } = openChat(chat);
    box.scrollTop = 650;
    fireEvent.scroll(box);
    growTo(1200);

    expect(box.scrollTop).toBe(650);
    close();
  });

  test("the way to the end shows only while the reader is further up", () => {
    const { box, close, growTo, toEnd } = openChat(chat);
    growTo(1200);
    expect(toEnd()).toBeNull();

    box.scrollTop = 650;
    fireEvent.scroll(box);
    expect(toEnd()).not.toBeNull();
    growTo(1400);
    expect(toEnd()).not.toBeNull();

    box.scrollTop = 1400 - VIEW_HEIGHT;
    fireEvent.scroll(box);
    expect(toEnd()).toBeNull();
    close();
  });

  test("the way to the end goes there and follows what comes next", () => {
    const { box, close, growTo, toEnd } = openChat(chat);
    box.scrollTop = 200;
    fireEvent.scroll(box);
    const button = toEnd();
    if (button === null) {
      throw new TypeError("The chat shows no way to its end");
    }
    fireEvent.click(button);
    expect(box.scrollTop).toBe(1000 - VIEW_HEIGHT);
    expect(toEnd()).toBeNull();

    growTo(1400);
    expect(box.scrollTop).toBe(1400 - VIEW_HEIGHT);
    expect(toEnd()).toBeNull();
    close();
  });

  test("a chat that fits its view has no way to the end", () => {
    const { box, close, growTo, toEnd } = openChat(chat);
    box.scrollTop = 200;
    fireEvent.scroll(box);
    growTo(VIEW_HEIGHT);
    expect(toEnd()).toBeNull();
    close();
  });

  test("a question with more below it is where a following reader is", () => {
    const { ask, box, close, growTo, toEnd } = openChat(chat);
    ask(1176);
    growTo(2000);
    expect(box.scrollTop).toBe(1200 - VIEW_HEIGHT);
    expect(toEnd()).toBeNull();

    box.scrollTop = 1500;
    fireEvent.scroll(box);
    growTo(2100);
    expect(box.scrollTop).toBe(1500);
    expect(toEnd()).toBeNull();
    close();
  });

  test("a question ends above the room a floating composer covers", () => {
    const { ask, box, close, growTo } = openChat(chat);
    ask(1176, { isCovered: true, room: 128 });
    growTo(2000);
    expect(box.scrollTop).toBe(1200 + 128 - VIEW_HEIGHT);
    close();
  });

  test("a question that fits is whole, whatever room is left below it", () => {
    const { ask, box, close, growTo } = openChat(chat);
    ask(1176, { height: 290, room: 16 });
    growTo(2000);
    expect(box.scrollTop).toBe(1176 - 290);
    close();
  });

  test("the answers stay clear of the composer where the question does not fit above it", () => {
    const { ask, box, close, growTo } = openChat(chat);
    ask(1176, { height: 290, isCovered: true, room: 128 });
    growTo(2000);
    expect(box.scrollTop).toBe(1176 + 128 - VIEW_HEIGHT);
    close();
  });

  test.each([
    ["the keyboard", 0],
    ["the mouse", 1],
  ])(
    "pressed from %s, the way to the end takes the focus along only from the keyboard",
    (_what, detail) => {
      const { ask, box, close, growTo, toEnd } = openChat(chat);
      growTo(1200);
      const pressed = () => {
        box.scrollTop = 200;
        fireEvent.scroll(box);
        const button = toEnd();
        if (button === null) {
          throw new TypeError("The chat shows no way to its end");
        }
        button.focus();
        fireEvent.click(button, { detail });
        const focused = document.activeElement;
        fireEvent.scroll(box);
        return focused;
      };
      const isFromKeys = detail === 0;
      const end = box.querySelector("[data-chat-end]");
      expect(end).not.toBeNull();
      expect(pressed() === end).toBe(isFromKeys);
      const card = ask(900);
      expect(pressed() === card).toBe(isFromKeys);
      close();
    },
  );

  test("text selected in the chat holds it, text in the message field does not", () => {
    const { box, close, growTo, toEnd } = openChat(chat);
    const field = document.createElement("p");
    field.textContent = "A message being written";
    document.body.append(field);
    const selection = document.getSelection();
    selection?.selectAllChildren(field);
    growTo(1200);
    expect(box.scrollTop).toBe(1200 - VIEW_HEIGHT);

    const answer = document.createElement("p");
    answer.textContent = "The notice period";
    box.firstElementChild?.append(answer);
    selection?.selectAllChildren(answer);
    growTo(1400);
    expect(box.scrollTop).toBe(1200 - VIEW_HEIGHT);
    expect(toEnd()).not.toBeNull();

    selection?.removeAllRanges();
    field.remove();
    close();
  });
});
