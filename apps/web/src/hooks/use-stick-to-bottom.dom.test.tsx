import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { render, renderHook } = await import("@testing-library/react");
const { ConversationContent, ConversationScrollProvider } =
  await import("@/components/ai-elements/conversation");

const { useRevealTranscriptElement } =
  await import("@/hooks/use-stick-to-bottom");

const previousObserver = globalThis.ResizeObserver;
afterAll(async () => {
  globalThis.ResizeObserver = previousObserver;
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

type WaitingCardOptions = { cardTop: number; scrollTop: number };

/** A docked chat 300 px high, scrolled to `scrollTop`, whose card starts at
 *  `cardTop` in its content. Happy DOM lays nothing out, so this does. */
const revealWaitingCard = ({ cardTop, scrollTop }: WaitingCardOptions) => {
  let cardHeight = 100;
  const resized: (() => void)[] = [];
  const reveals: (ScrollLogicalPosition | undefined)[] = [];
  globalThis.ResizeObserver = class extends previousObserver {
    constructor(callback: ResizeObserverCallback) {
      super(callback);
      resized.push(() => callback([], this));
    }
  };
  const area = document.createElement("div");
  area.style.overflowY = "auto";
  const card = document.createElement("div");
  area.append(card);
  document.body.append(area);
  area.scrollTop = scrollTop;
  area.getBoundingClientRect = () => new DOMRect(0, 0, 300, VIEW_HEIGHT);
  Object.defineProperties(area, {
    clientHeight: { value: VIEW_HEIGHT },
    scrollHeight: { get: () => cardTop + cardHeight },
  });
  card.getBoundingClientRect = () =>
    new DOMRect(0, cardTop - area.scrollTop, 300, cardHeight);
  card.scrollIntoView = (options) => {
    reveals.push(typeof options === "object" ? options.block : undefined);
  };
  const { result } = renderHook(() => useRevealTranscriptElement());
  const stop = result.current(card);
  return {
    reveals,
    scrollTo: (top: number) => {
      area.scrollTop = top;
      area.dispatchEvent(new Event("scroll"));
    },
    growTo: (height: number) => {
      cardHeight = height;
      for (const report of resized) {
        report();
      }
    },
    remove: () => {
      stop?.();
      area.remove();
    },
  };
};

test("a waiting card is revealed by its answers, again each time it grows out of view", () => {
  const card = revealWaitingCard({ cardTop: 250, scrollTop: 0 });
  expect(card.reveals).toEqual(["end"]);

  card.growTo(200);
  card.growTo(320);

  expect(card.reveals).toEqual(["end", "end", "end"]);
  card.remove();
});

test("a waiting card in full view is not scrolled to when it grows inside it", () => {
  const card = revealWaitingCard({ cardTop: 0, scrollTop: 0 });

  card.growTo(200);

  expect(card.reveals).toEqual(["nearest"]);
  card.remove();
});

test("a card that arrives below a reader who is further up never pulls them down", () => {
  const card = revealWaitingCard({ cardTop: 900, scrollTop: 200 });

  card.growTo(200);

  expect(card.reveals).toEqual([]);
  card.remove();
});

test("a reader who scrolls up while the card waits is not pulled back", () => {
  const card = revealWaitingCard({ cardTop: 900, scrollTop: 700 });
  expect(card.reveals).toHaveLength(1);

  card.scrollTo(400);
  card.growTo(200);

  expect(card.reveals).toHaveLength(1);
  card.remove();
});
