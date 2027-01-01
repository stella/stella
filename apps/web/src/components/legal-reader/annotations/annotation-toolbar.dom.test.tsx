import { createRef } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "https://app.example.test/reader" });
const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AnnotationToolbar } = await import("./annotation-toolbar");
const { cleanSelectionText } = await import("./reader-copy-text.logic");

const SELECTED_TEXT = "Selected passage";
/** Chrome the reader prints beside the document: no anchored block. */
const NOTICE_TEXT = "The AI model did not answer in time.";

const originalRects = Object.getOwnPropertyDescriptor(
  Range.prototype,
  "getClientRects",
);

afterEach(async () => {
  if (originalRects !== undefined) {
    Object.defineProperty(Range.prototype, "getClientRects", originalRects);
  }
  document.getSelection()?.removeAllRanges();
  await act(async () => cleanup());
});
afterAll(async () => await unregisterDomEnvironment());

test("copy text preserves block boundaries while normalizing inline whitespace", () => {
  const root = document.createElement("div");
  root.innerHTML =
    "<p>First   paragraph<span data-reader-chrome>Page 2</span></p><p>Second\tparagraph</p>";
  const range = document.createRange();
  range.selectNodeContents(root);

  expect(cleanSelectionText(range)).toBe("First paragraph\nSecond paragraph");
});

/** Selects the fixture's words with the bar at `top` and opens Copy. */
const openCopyMenu = async (top: number) => {
  const rootRef = createRef<HTMLDivElement>();
  const onClearActiveCalls: string[] = [];
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <div ref={rootRef}>
          <p>{SELECTED_TEXT}</p>
        </div>
        <AnnotationToolbar
          activeAnnotation={null}
          activeSpans={[]}
          controller={{
            create: async () => Result.ok(undefined),
            redo: async () => undefined,
            remove: async () => Result.ok(undefined),
            undo: async () => undefined,
            update: async () => Result.ok(undefined),
          }}
          mode="guest"
          onActivateAnnotation={() => undefined}
          onClearActive={() => {
            onClearActiveCalls.push("clear");
          }}
          scrollContainerRef={rootRef}
          target={{
            type: "statute",
            id: "statute",
            country: "CZ",
            eli: "https://example.test/statute",
            provisionByAnchorId: new Map(),
            documentType: null,
            officialTitle: "Statute",
            title: "Statute",
            versionValidFrom: null,
          }}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
  const root = rootRef.current;
  const leaf = view.getByText(SELECTED_TEXT);
  const text = leaf.firstChild;
  if (root === null || text === null) {
    throw new TypeError("Selection fixture is missing");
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
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 16);
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => {
      const rect = new DOMRect(200, top, 140, 20);
      return {
        0: rect,
        length: 1,
        item: () => rect,
        [Symbol.iterator]: () => [rect][Symbol.iterator](),
      };
    },
  });
  document.getSelection()?.addRange(range);
  await act(async () => {
    fireEvent.pointerUp(leaf, { clientX: 250, clientY: top + 10 });
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
    });
  });
  const trigger = view.getByRole("button", { name: "Copy" });
  const bar = trigger.closest(".reader-chrome");
  if (!(bar instanceof HTMLElement)) {
    throw new TypeError("Missing selection toolbar");
  }
  bar.getBoundingClientRect = () => new DOMRect(200, top, 300, 36);
  fireEvent.click(
    view.getByRole("button", { name: messages.legalReader.copyFormats }),
  );
  return { bar, onClearActiveCalls, view };
};

test.each([100, 650])(
  "copy menu uses viewport coordinates outside the toolbar at y=%s",
  async (top) => {
    const { bar, onClearActiveCalls, view } = await openCopyMenu(top);
    const option = view.getByRole("button", {
      name: messages.legalReader.copyMenu.textOnly,
    });
    const menu = option.closest(".fixed");
    expect(menu?.parentElement === document.body).toBe(true);
    expect(bar.contains(menu)).toBe(false);
    expect(menu).toHaveProperty("style.left", "200px");
    if (top === 100) {
      expect(menu).toHaveProperty("style.top", "140px");
    } else {
      expect(menu).toHaveProperty(
        "style.bottom",
        `${window.innerHeight - top + 4}px`,
      );
    }
    onClearActiveCalls.length = 0;
    fireEvent.pointerDown(option);
    await act(async () => {
      fireEvent.pointerUp(option);
      await new Promise((resolve) => {
        requestAnimationFrame(resolve);
      });
    });
    expect(onClearActiveCalls).toEqual([]);
    expect(
      view.getByRole("button", {
        name: messages.legalReader.copyMenu.textOnly,
      }) === option,
    ).toBe(true);
    expect(document.getSelection()?.toString()).toBe(SELECTED_TEXT);
  },
);

test("the bar acts on the document's text, not on words selected in the reader's chrome", async () => {
  const rootRef = createRef<HTMLDivElement>();
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <div ref={rootRef}>
          <p data-anchor="p1">{SELECTED_TEXT}</p>
          <p>{NOTICE_TEXT}</p>
        </div>
        <AnnotationToolbar
          activeAnnotation={null}
          activeSpans={[]}
          controller={{
            create: async () => Result.ok(undefined),
            redo: async () => undefined,
            remove: async () => Result.ok(undefined),
            undo: async () => undefined,
            update: async () => Result.ok(undefined),
          }}
          mode="guest"
          onActivateAnnotation={() => undefined}
          onClearActive={() => undefined}
          scrollContainerRef={rootRef}
          target={{
            type: "statute",
            id: "statute",
            country: "CZ",
            eli: "https://example.test/statute",
            provisionByAnchorId: new Map(),
            documentType: null,
            officialTitle: "Statute",
            title: "Statute",
            versionValidFrom: null,
          }}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
  const root = rootRef.current;
  if (root === null) {
    throw new TypeError("Selection fixture is missing");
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
  const selectAll = async (element: HTMLElement) => {
    const text = element.firstChild;
    if (text === null) {
      throw new TypeError("Selection fixture is missing its text");
    }
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, text.textContent?.length ?? 0);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    await act(async () => {
      fireEvent.pointerUp(element, { clientX: 250, clientY: 110 });
      await new Promise((resolve) => {
        requestAnimationFrame(resolve);
      });
    });
  };

  await selectAll(view.getByText(NOTICE_TEXT));
  expect(view.queryByRole("button", { name: "Copy" })).toBeNull();

  await selectAll(view.getByText(SELECTED_TEXT));
  expect(view.getByRole("button", { name: "Copy" })).toBeTruthy();
});

test("copy preview scrolls the whole citation and stays open while it scrolls", async () => {
  const { view } = await openCopyMenu(100);
  const option = view.getByRole("button", {
    name: messages.legalReader.copyMenu.quoteWithCitation,
  });
  fireEvent.mouseEnter(option);
  const pane = option
    .closest(".fixed")
    ?.querySelector('[data-slot="preview-pane"]');
  const viewport = pane?.querySelector('[data-slot="scroll-area-viewport"]');
  if (!(pane instanceof HTMLElement) || !(viewport instanceof HTMLElement)) {
    throw new TypeError("Missing copy preview scroll container");
  }
  // The pane takes the wheel rather than letting it fall through, and
  // nothing inside it clips.
  expect(pane.className).not.toContain("pointer-events-none");
  expect(pane.querySelector(".overflow-hidden")).toBeNull();
  // The quotation and the citation after it are both in the scroller.
  expect(viewport.textContent).toContain(SELECTED_TEXT);
  expect(viewport.textContent).toContain("Statute");
  // The host follows document scrolls to keep the bar on its words; one
  // inside the preview must not re-read the selection and close the menu.
  await act(async () => {
    fireEvent.scroll(viewport);
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
    });
  });
  expect(
    view.queryByRole("button", {
      name: messages.legalReader.copyMenu.quoteWithCitation,
    }),
  ).not.toBeNull();
  expect(document.getSelection()?.toString()).toBe(SELECTED_TEXT);
});

test("a copied statute preserves each cell and the publisher's raised signs", () => {
  const root = document.createElement("article");
  root.innerHTML =
    "<h4>§ 5a</h4><table><tr><td>10<sup>6</sup></td><td><sup>222</sup>Rn</td><td>10<sup><b>−6</b></sup></td></tr></table><p>CO<sub>2</sub> Art. 18<sup>3a</sup> note<sup data-script-role='note-mark'>1)</sup> 2026<sup data-script-role='note-mark'>3)</sup></p>";
  const range = document.createRange();
  range.selectNodeContents(root);
  expect(cleanSelectionText(range, "statute")).toBe(
    "§ 5a\n10^6\n222Rn\n10^-6\nCO2 Art. 18^3a note1) 2026 3)",
  );
  expect(cleanSelectionText(range, "decision")).toContain(
    "10^-6\nCO2 Art. 183a",
  );
  expect(root.querySelector("td")?.textContent).toBe("106");
});

test("a copied statute keeps a linked note call apart from its number", () => {
  const root = document.createElement("div");
  root.innerHTML =
    "<p>Nr. 1782/2003<a href='#note-E0002'><sup>(2)</sup></a> 10<a href='#art_6'><sup>6</sup></a></p>";
  const range = document.createRange();
  range.selectNodeContents(root);
  expect(cleanSelectionText(range, "statute")).toBe("Nr. 1782/2003 (2) 10^6");
});

test.each(["copy", "dragstart"])(
  "a native %s exports the selected power as text",
  async (eventName) => {
    const { view } = await openCopyMenu(100);
    const passage = view.getByText(SELECTED_TEXT);
    passage.innerHTML = "10<sup>−6</sup> Bq";
    const range = document.createRange();
    range.selectNodeContents(passage);
    const selection = document.getSelection();
    await act(async () => {
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    const transfer = new DataTransfer();
    const event =
      eventName === "copy"
        ? new ClipboardEvent(eventName, {
            bubbles: true,
            cancelable: true,
            clipboardData: transfer,
          })
        : new Event(eventName, { bubbles: true });
    if (eventName === "dragstart") {
      Object.defineProperty(event, "dataTransfer", { value: transfer });
    }
    await act(async () => {
      passage.dispatchEvent(event);
    });
    expect(transfer.getData("text/plain")).toBe("10^-6 Bq");
  },
);
