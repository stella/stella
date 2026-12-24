import { createRef, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { toSafeId } from "@/lib/safe-id";

import type { ReaderAnnotation } from "./reader-annotations-query";

GlobalRegistrator.register({ url: "https://app.example.test/reader" });
const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { MenuItem } = await import("@stll/ui/menu");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { AnnotationToolbar } = await import("./annotation-toolbar");

const PASSAGE = "Selected passage";
const LANGUAGE_ROW = "Answer in Czech";
const ANSWER_ROWS = [messages.common.askInChat, LANGUAGE_ROW];

/** Another reader's shared mark: the bar offers the AI actions alone. */
const FOREIGN_MARK = {
  id: toSafeId<"legalReaderAnnotation">("mark-1"),
  groupId: null,
  authorId: "user-colleague",
  authorImage: null,
  authorName: "Colleague",
  blockAnchorId: "p1",
  body: null,
  color: "yellow",
  createdAt: "2026-01-01T00:00:00.000Z",
  endOffset: PASSAGE.length,
  kind: "highlight",
  mine: false,
  quote: PASSAGE,
  quotePrefix: "",
  quoteSuffix: "",
  startOffset: 0,
  style: "highlight",
  updatedAt: "2026-01-01T00:00:00.000Z",
  visibility: "shared",
} as const satisfies ReaderAnnotation;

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

/** The bar over someone else's mark, or over words selected just now. */
const show = async ({ overMark }: { overMark: boolean }) => {
  const rootRef = createRef<HTMLDivElement>();
  const chosen: string[] = [];
  const Reader = () => {
    const [marked, setMarked] = useState(overMark);
    return (
      <>
        <div ref={rootRef}>
          <p data-anchor="p1">
            <span data-annotation-id={FOREIGN_MARK.id}>{PASSAGE}</span>
          </p>
        </div>
        <AnnotationToolbar
          activeAnnotation={marked ? FOREIGN_MARK : null}
          activeSpans={[
            {
              blockAnchorId: "p1",
              endOffset: PASSAGE.length,
              quote: PASSAGE,
              quotePrefix: "",
              quoteSuffix: "",
              startOffset: 0,
            },
          ]}
          controller={{
            create: async () => Result.ok(undefined),
            redo: async () => undefined,
            remove: async () => Result.ok(undefined),
            undo: async () => undefined,
            update: async () => Result.ok(undefined),
          }}
          explainOptions={
            <MenuItem
              onClick={() => {
                chosen.push(LANGUAGE_ROW);
              }}
            >
              {LANGUAGE_ROW}
            </MenuItem>
          }
          mode="authenticated"
          onActivateAnnotation={() => undefined}
          onClearActive={() => setMarked(false)}
          scrollContainerRef={rootRef}
          target={{
            type: "decision",
            id: "decision",
            caseNumber: "1 Test 2/2091",
            caseNumberType: "case-number",
            country: "CZ",
            court: "Fictional court",
            decisionDate: null,
            decisionType: null,
            ecli: null,
            name: null,
            paragraphNumberByAnchorId: new Map(),
          }}
        />
      </>
    );
  };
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
          <Reader />
        </ActionCapabilitiesProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const root = rootRef.current;
  if (root === null) {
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
  if (!overMark) {
    const range = document.createRange();
    range.selectNodeContents(view.getByText(PASSAGE));
    document.getSelection()?.addRange(range);
    fireEvent.pointerUp(view.getByText(PASSAGE));
  }
  await nextFrame();
  await nextFrame();
  return { chosen, view };
};

type View = Awaited<ReturnType<typeof show>>["view"];

const barIsShown = (view: View) =>
  view.queryByRole("button", { name: messages.readerAnswers.explain }) !== null;

const openAiMenu = async (view: View) => {
  fireEvent.click(
    view.getByRole("button", { name: messages.common.showOptions }),
  );
  return await view.findByRole("menu");
};

test.each(ANSWER_ROWS)(
  "a press on %s keeps the bar of someone else's mark until the row acts",
  async (name) => {
    const { chosen, view } = await show({ overMark: true });
    await openAiMenu(view);
    const row = view.getByRole("menuitem", { name });
    await act(async () => {
      fireEvent.pointerDown(row, { button: 0 });
    });
    expect(row.isConnected).toBe(true);
    expect(view.queryByRole("menu")).not.toBeNull();
    if (name === LANGUAGE_ROW) {
      fireEvent.click(row);
      expect(chosen).toEqual([LANGUAGE_ROW]);
    }
  },
);

test("a press on the text still closes the bar of someone else's mark", async () => {
  const { view } = await show({ overMark: true });
  expect(barIsShown(view)).toBe(true);
  await act(async () => {
    fireEvent.pointerDown(view.getByText(PASSAGE), { button: 0 });
  });
  expect(barIsShown(view)).toBe(false);
});

test.each([{ overMark: true }, { overMark: false }])(
  "Escape closes the AI menu first and the bar next (%o)",
  async (bar) => {
    const { view } = await show(bar);
    await openAiMenu(view);
    // The app's React root is the document, where a menu's own Escape cannot
    // keep the key from the bar's listener beside it.
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "Escape" });
    });
    await nextFrame();
    expect(view.queryByRole("menu")).toBeNull();
    expect(barIsShown(view)).toBe(true);
    const chevron = view.getByRole("button", {
      name: messages.common.showOptions,
    });
    expect(document.activeElement === chevron).toBe(true);

    await act(async () => {
      fireEvent.keyDown(document.body, { key: "Escape" });
    });
    await nextFrame();
    expect(barIsShown(view)).toBe(false);
  },
);

test("Escape in the copy menu closes it, returns the focus and keeps the words", async () => {
  const { view } = await show({ overMark: false });
  const chevron = view.getByRole("button", {
    name: messages.legalReader.copyFormats,
  });
  fireEvent.click(chevron);
  const option = view.getByRole("button", {
    name: messages.legalReader.copyMenu.textOnly,
  });
  act(() => option.focus());
  await act(async () => {
    fireEvent.keyDown(option, { key: "Escape" });
  });
  await nextFrame();
  expect(option.isConnected).toBe(false);
  expect(barIsShown(view)).toBe(true);
  expect(document.activeElement === chevron).toBe(true);
  expect(document.getSelection()?.toString()).toBe(PASSAGE);

  await act(async () => {
    fireEvent.keyDown(document.body, { key: "Escape" });
  });
  await nextFrame();
  expect(barIsShown(view)).toBe(false);
});

test("a reader inside a dialog keeps Escape for its own copy menu", async () => {
  const { view } = await show({ overMark: false });
  view.container.dataset["slot"] = "dialog-popup";
  view.container.dataset["open"] = "";
  fireEvent.click(
    view.getByRole("button", { name: messages.legalReader.copyFormats }),
  );
  const option = view.getByRole("button", {
    name: messages.legalReader.copyMenu.textOnly,
  });
  fireEvent.keyDown(document.body, { key: "Escape" });
  await nextFrame();
  expect(option.isConnected).toBe(false);
  expect(barIsShown(view)).toBe(true);
});

test.each([{ overMark: true }, { overMark: false }])(
  "Escape under an open dialog is the dialog's, not the bar's (%o)",
  async (bar) => {
    const { view } = await show(bar);
    const dialog = document.createElement("div");
    dialog.dataset["slot"] = "alert-dialog-popup";
    dialog.dataset["open"] = "";
    document.body.append(dialog);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });
      await nextFrame();
      expect(barIsShown(view)).toBe(true);
    } finally {
      dialog.remove();
    }
    fireEvent.keyDown(document.body, { key: "Escape" });
    await nextFrame();
    expect(barIsShown(view)).toBe(false);
  },
);
