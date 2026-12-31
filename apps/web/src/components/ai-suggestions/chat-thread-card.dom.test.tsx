import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ChatThreadRef } from "@/lib/chat-thread-ref";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const React = await import("react");
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const messages = (await import("@/i18n/langs/en.json")).default;
const { DockedChatStackProvider } =
  await import("@/components/chat/docked-chat-stack");
const { DockedComposer } = await import("@/components/chat/docked-composer");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { ChatThreadCard } = await import("./host");

const READER_TEXT = "§ 3a Strop podpory se uplatní na projekty";
const ANSWER_TEXT = "Answer about the support cap";

const portals: HTMLElement[] = [];

afterEach(() => {
  cleanup();
  for (const portal of portals.splice(0)) {
    portal.remove();
  }
});
afterAll(unregisterDomEnvironment);

/**
 * A reader with the document chat floating over it: the reader text, the
 * composer column (composer and the open thread card), and a menu portalled
 * beside the app root the way popups mount.
 */
const renderOpenThread = (persistedThread: ChatThreadRef | null = null) => {
  const collapses: string[] = [];
  const Host = () => {
    const scrollRef = React.useRef<HTMLDivElement>(null);
    return (
      <IntlProvider locale="en" messages={messages}>
        <TooltipProvider>
          <DockedChatStackProvider>
            <p>{READER_TEXT}</p>
            <DockedComposer bar={<textarea aria-label="Message" dir="ltr" />} />
            <ChatThreadCard
              onCollapse={() => {
                collapses.push("collapse");
              }}
              persistedThread={persistedThread}
              scrollRef={scrollRef}
            >
              <p>{ANSWER_TEXT}</p>
            </ChatThreadCard>
          </DockedChatStackProvider>
        </TooltipProvider>
      </IntlProvider>
    );
  };
  const view = render(
    <ChatThreadTestRouter>
      <Host />
    </ChatThreadTestRouter>,
  );
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  menu.textContent = "Model";
  document.body.append(menu);
  portals.push(menu);
  return {
    collapses,
    cue: () =>
      view.container.ownerDocument.querySelector("[data-collapse-cue]"),
    menu,
    view,
  };
};

test("a local thread can be collapsed but has no full-chat destination", () => {
  const { view } = renderOpenThread();
  expect(
    view.queryByRole("link", { name: messages.inspector.moveToMain }),
  ).toBeNull();
  expect(
    view.getByRole("button", { name: messages.chat.hideThread }),
  ).toBeTruthy();
});

test.each([
  { scope: "global", url: "/chat/notes" },
  { scope: "workspace", url: "/chat/workspaces/review/notes" },
])("opens the same saved $scope thread next to collapse", ({ scope, url }) => {
  const threadId = toChatThreadId("notes");
  const { view, collapses } = renderOpenThread(
    scope === "global"
      ? { scope, threadId }
      : { scope: "workspace", workspaceId: "review", threadId },
  );
  const link = view.getByRole("link", { name: messages.inspector.moveToMain });
  expect(link.getAttribute("href")).toBe(url);
  fireEvent.click(view.getByRole("button", { name: messages.chat.hideThread }));
  expect(collapses).toEqual(["collapse"]);
});

const press = (target: Element) => {
  fireEvent.pointerDown(target, { button: 0 });
};

test("reading, selecting and using other controls leave the open chat unchanged", () => {
  const { collapses, cue, menu, view } = renderOpenThread();
  const dialog = view.getByRole("dialog", { name: messages.chat.aiThread });
  const reader = view.getByText(READER_TEXT);

  for (const target of [
    reader,
    reader,
    view.getByRole("textbox", { name: "Message" }),
    view.getByText(ANSWER_TEXT),
    menu,
  ]) {
    press(target);
    expect(cue()).toBeNull();
    expect(view.getByRole("dialog", { name: messages.chat.aiThread })).toBe(
      dialog,
    );
  }
  expect(collapses).toEqual([]);
});
