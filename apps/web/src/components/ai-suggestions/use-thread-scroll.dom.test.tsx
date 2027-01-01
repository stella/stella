import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { createPortal } = await import("react-dom");
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { CHAT_THREAD_SCROLL_SLOT, restoreThreadScroll, useThreadScroll } =
  await import("./use-thread-scroll");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const HEIGHT = 2000;
const VIEW = 400;

const VERSION_2 = {
  threadKey: "chat-1",
  file: { entityId: "lease", fileFieldId: "file-v2" },
  lastMessageId: "answer-4",
};
const VERSION_1 = {
  ...VERSION_2,
  file: { entityId: "lease", fileFieldId: "file-v1" },
};
const ANNEX = {
  ...VERSION_2,
  file: { entityId: "annex", fileFieldId: "file-annex" },
};
type Shown = typeof VERSION_2;

/** The thread is drawn into a slot of the page, as beside a document, so its
 * box comes after the chat. */
const Chat = (shown: Shown) => {
  const { setScrollBox } = useThreadScroll(shown);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <>
      {slot !== null &&
        createPortal(
          <div
            data-slot={CHAT_THREAD_SCROLL_SLOT}
            ref={setScrollBox}
            role="log"
          >
            <div />
          </div>,
          slot,
        )}
      <section ref={setSlot} />
    </>
  );
};

// Nothing is laid out here: every box is a long chat in a short window.
Object.defineProperties(HTMLElement.prototype, {
  clientHeight: { configurable: true, get: () => VIEW },
  scrollHeight: { configurable: true, get: () => HEIGHT },
});

const open = (shown: Shown) => {
  const view = render(<Chat {...shown} />);
  return { chat: view.getByRole("log"), close: view.unmount };
};

/** Leaves a chat the member had scrolled to `scrollTop`. */
const leaveAt = (scrollTop: number) => {
  const { chat, close } = open(VERSION_2);
  chat.scrollTop = scrollTop;
  fireEvent.scroll(chat);
  close();
};

test("another version of the document leaves the member where they read", () => {
  leaveAt(300);

  expect(open(VERSION_1).chat.scrollTop).toBe(300);
});

test("a chat left at its newest message opens there again", () => {
  leaveAt(HEIGHT - VIEW);

  expect(open(VERSION_1).chat.scrollTop).toBe(HEIGHT);
});

test.each([
  ["the same file opened again", VERSION_2],
  ["another document", ANNEX],
  ["another chat", { ...VERSION_1, threadKey: "chat-2" }],
  ["a newer answer", { ...VERSION_1, lastMessageId: "answer-6" }],
])("%s starts at the newest message", (_name, shown) => {
  leaveAt(300);

  expect(open(shown).chat.scrollTop).toBe(HEIGHT);
});

test("a chat taken out of the page and put back stays where it was", () => {
  const { chat } = open(VERSION_2);
  chat.scrollTop = 300;
  fireEvent.scroll(chat);
  chat.scrollTop = 0;
  restoreThreadScroll(document.body);

  expect(chat.scrollTop).toBe(300);
});

test("a chat at its newest message stays there in a narrower place", () => {
  const { chat } = open(VERSION_2);
  chat.scrollTop = HEIGHT - VIEW;
  fireEvent.scroll(chat);
  const longer = HEIGHT + 900;
  Object.defineProperty(chat, "scrollHeight", { value: longer });
  chat.scrollTop = 0;
  restoreThreadScroll(document.body);

  expect(chat.scrollTop).toBe(longer);
});

test("the place is gone once another chat was open", () => {
  leaveAt(300);
  open(ANNEX).close();

  expect(open(VERSION_1).chat.scrollTop).toBe(HEIGHT);
});
