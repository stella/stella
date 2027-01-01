import { createRef } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

import type { ReaderAnnotation } from "./reader-annotations-query";

GlobalRegistrator.register({ url: "https://app.example.test/reader" });
const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { claimQueuedChatSend, settleQueuedChatSend } =
  await import("@/features/chat/queued-chat-sends");
const { AnnotationToolbar } = await import("./annotation-toolbar");
const { selectionAnchorsFrom } = await import("./selection-anchor");

/** A saved highlight on the letters of "10 raised 25 Bq per s raised -1". */
const SAVED = {
  id: toSafeId<"legalReaderAnnotation">("mark-1"),
  groupId: null,
  authorId: "user-reader",
  authorImage: null,
  authorName: "Reader",
  blockAnchorId: "par_1",
  body: null,
  color: "yellow",
  createdAt: "2026-01-01T00:00:00.000Z",
  endOffset: 21,
  kind: "highlight",
  mine: false,
  quote: "1025 Bq per s-1",
  quotePrefix: "Under ",
  quoteSuffix: "",
  startOffset: 6,
  style: "highlight",
  updatedAt: "2026-01-01T00:00:00.000Z",
  visibility: "shared",
} as const satisfies ReaderAnnotation;

const BETWEEN_POWERS = " Bq per s";

const STATUTE = {
  type: "statute",
  id: "statute",
  country: "CZ",
  eli: "https://example.test/statute",
  provisionByAnchorId: new Map(),
  documentType: null,
  officialTitle: "Statute",
  title: "Statute",
  versionValidFrom: null,
} as const;

const originalRects = Object.getOwnPropertyDescriptor(
  Range.prototype,
  "getClientRects",
);
beforeEach(() => {
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => {
      const rect = new DOMRect(200, 100, 140, 20);
      return {
        0: rect,
        length: 1,
        item: () => rect,
        [Symbol.iterator]: () => [rect][Symbol.iterator](),
      };
    },
  });
});
afterEach(async () => {
  document.getSelection()?.removeAllRanges();
  await act(async () => cleanup());
  useChatDraftStore.setState({ draftsByThreadKey: {} });
  useInspectorTabsStore.setState({ tabs: [] });
  if (originalRects !== undefined) {
    Object.defineProperty(Range.prototype, "getClientRects", originalRects);
  }
});
afterAll(async () => await unregisterDomEnvironment());

const nextFrame = async () =>
  await act(async () => {
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
    });
  });

type ShowOptions = { block?: string; over: "mark" | "selection" };

/** The bar over the saved highlight, or over the same words selected now. */
const show = async ({ block = "par_1", over }: ShowOptions) => {
  const rootRef = createRef<HTMLDivElement>();
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ActionCapabilitiesProvider
          value={resolveActionCapabilities({
            role: "member",
            ai: true,
            deepl: false,
            ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
            desktop: "none",
            settings: undefined,
          })}
        >
          <div ref={rootRef}>
            <p data-anchor={block}>
              <span data-reader-chrome>(1)</span>
              {SAVED.quotePrefix}
              <span data-annotation-id={SAVED.id}>
                10<sup>25</sup>
                {BETWEEN_POWERS}
                <sup>-1</sup>
              </span>
            </p>
          </div>
          <AnnotationToolbar
            activeAnnotation={over === "mark" ? SAVED : null}
            activeSpans={over === "mark" ? [SAVED] : []}
            controller={{
              create: async () => Result.ok(undefined),
              redo: async () => undefined,
              remove: async () => Result.ok(undefined),
              undo: async () => undefined,
              update: async () => Result.ok(undefined),
            }}
            mode="authenticated"
            onActivateAnnotation={() => undefined}
            onClearActive={() => undefined}
            scrollContainerRef={rootRef}
            target={STATUTE}
          />
        </ActionCapabilitiesProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const root = rootRef.current;
  const passage = root?.querySelector("[data-annotation-id]") ?? null;
  if (root === null || passage === null) {
    throw new TypeError("Reader fixture is missing");
  }
  root.getBoundingClientRect = () => new DOMRect(0, 0, 900, 768);
  for (
    let node: HTMLElement | null = root;
    node !== null;
    node = node.parentElement
  ) {
    node.style.overflowX = "visible";
    node.style.overflowY = "visible";
  }
  if (over === "selection") {
    const range = document.createRange();
    range.selectNodeContents(passage);
    document.getSelection()?.addRange(range);
    fireEvent.pointerUp(passage);
  }
  await nextFrame();
  await nextFrame();
  return { root, view };
};

type View = Awaited<ReturnType<typeof show>>["view"];

/** The thread the bar opened beside the statute. */
const openedThread = () => {
  const tab = useInspectorTabsStore
    .getState()
    .tabs.findLast(({ type }) => type === "chat");
  if (tab === undefined) {
    throw new TypeError("No chat was opened");
  }
  return { scope: "global", threadId: toChatThreadId(tab.id) } as const;
};

const explained = async (view: View) => {
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: messages.readerAnswers.explain }),
    );
  });
  const thread = openedThread();
  const sent = claimQueuedChatSend(thread);
  settleQueuedChatSend(thread, "sent");
  return sent;
};

test.each([{ over: "mark" }, { over: "selection" }] as const)(
  "a statute's power is explained as it reads (%o)",
  async ({ over }) => {
    const { view } = await show({ over });
    expect(await explained(view)).toContain("“10^25 Bq per s^-1”");
  },
);

test.each([{ over: "mark" }, { over: "selection" }] as const)(
  "a statute's power is asked about as it reads (%o)",
  async ({ over }) => {
    const { view } = await show({ over });
    fireEvent.click(
      view.getByRole("button", { name: messages.common.showOptions }),
    );
    await view.findByRole("menu");
    await act(async () => {
      fireEvent.click(
        view.getByRole("menuitem", { name: messages.common.askInChat }),
      );
    });
    expect(JSON.stringify(useChatDraftStore.getState())).toContain(
      "“10^25 Bq per s^-1”",
    );
  },
);

test("a passage whose block is gone is explained as it was saved", async () => {
  const { view } = await show({ block: "par_2", over: "mark" });
  expect(await explained(view)).toContain("“1025 Bq per s-1”");
});

test("a selection of the power is still measured on the saved mark's letters", async () => {
  const { root } = await show({ over: "selection" });
  const selection = document.getSelection();
  if (selection === null) {
    throw new TypeError("Selection is missing");
  }
  const { blockAnchorId, endOffset, quote, quotePrefix, startOffset } = SAVED;
  expect(selectionAnchorsFrom(selection, root)).toEqual([
    {
      blockAnchorId,
      endOffset,
      quote,
      quotePrefix,
      quoteSuffix: "",
      startOffset,
    },
  ]);
});
