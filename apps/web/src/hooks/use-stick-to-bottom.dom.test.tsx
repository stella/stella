import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { fireEvent, render } = await import("@testing-library/react");
const { ConversationContent, ConversationScrollProvider } =
  await import("@/components/ai-elements/conversation");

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
  const { setScrollBox } = useThreadScroll(DOCKED_THREAD);
  return (
    <div data-slot="scroll-area-viewport" ref={setScrollBox}>
      <div />
    </div>
  );
};

const ConversationChat = () => (
  <ConversationScrollProvider>
    <ConversationContent />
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
  const view = render(chat);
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
    for (const report of resized) {
      report();
    }
  };
  const growTo = (height: number) => {
    growUntold(height);
    fireEvent.scroll(box);
  };
  growTo(contentHeight);
  return { box, close: view.unmount, growTo, growUntold };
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
});
