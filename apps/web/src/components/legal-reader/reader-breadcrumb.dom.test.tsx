import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterEach, expect, jest, mock, spyOn, test } from "bun:test";

import type { ReaderTextScale } from "@stll/decision-reader/reader-text-scale.logic";
import type {
  Block,
  HeadingBlock,
  HeadingLevel,
} from "@stll/legal-ast/document-ast";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register();
const { useState } = await import("react");
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { ReaderBreadcrumb } = await import("./reader-breadcrumb");
const { createReaderTextScale } =
  await import("@stll/decision-reader/reader-text-scale");
const { READER_TEXT_SCALE_DEFAULT } =
  await import("@stll/decision-reader/reader-text-scale.logic");
const { default: messages } = await import("@/i18n/langs/en.json");
const { analysisReaderOutline } =
  await import("@/features/case-law/components/case-viewer/analysis/reader-breadcrumb");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { WebReaderPresentationProvider } =
  await import("./web-reader-presentation");

// Analysis rows carry the AI mark, worded from the app's reader messages.
const AnalysisProviders = ({ children }: { children: ReactNode }) => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    <FormattingProvider locale="en" timeZone="UTC">
      <WebReaderPresentationProvider>
        <TooltipProvider>{children}</TooltipProvider>
      </WebReaderPresentationProvider>
    </FormattingProvider>
  </IntlProvider>
);

afterEach(() => {
  // Spies created in a test stay attached if it fails before restoring them.
  mock.restore();
  // React work left on a fake clock runs inside act and before cleanup, so
  // later renders in the file never wait behind it.
  act(() => {
    restoreRealTimers();
  });
  cleanup();
});

const path = (
  [
    { title: "Část druhá", level: 1 },
    { title: "Hlava I", level: 2 },
    { title: "Oddíl A", level: 3 },
    { title: "Díl 1", level: 4 },
    { title: "§ 5 Žádost o poskytnutí přímé platby", level: 5 },
  ] satisfies { title: string; level: HeadingLevel }[]
).map(({ title, level }, index) => ({
  anchorId: `heading-${index}`,
  title,
  level,
}));
const rows = path.map(({ anchorId, title }) => ({
  type: "heading" as const,
  anchorId,
  title,
}));
const mount = (onJump: (id: string) => void) =>
  render(
    <IntlProvider locale="en" messages={messages}>
      <TooltipProvider>
        <ReaderBreadcrumb
          activeAnchorId={path.at(-1)?.anchorId ?? null}
          onJump={onJump}
          rows={rows}
          trail={{ type: "document", segments: path }}
        />
      </TooltipProvider>
    </IntlProvider>,
  );

test("Contents stays attached to its trigger as the visible heading path changes", async () => {
  const reader = (visiblePath: typeof path) => (
    <IntlProvider locale="en" messages={messages}>
      <TooltipProvider>
        <ReaderBreadcrumb
          activeAnchorId={visiblePath.at(-1)?.anchorId ?? null}
          onJump={() => {}}
          rows={rows}
          trail={{ type: "document", segments: visiblePath }}
        />
      </TooltipProvider>
    </IntlProvider>
  );
  const { rerender } = render(reader([]));
  const trigger = screen.getByRole("button", { name: /^Contents$/u });
  await act(async () => fireEvent.click(trigger));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  for (const visiblePath of [path.slice(0, 1), path, []]) {
    rerender(reader(visiblePath));
    const current = screen.getByRole("button", { name: /^Contents/u });
    expect(current.getAttribute("aria-expanded")).toBe("true");
    expect(current === trigger).toBe(true);
    expect(
      screen.getByRole("dialog", { name: messages.statutes.outline }),
    ).toBeTruthy();
  }
});

test("scrolling keeps the breadcrumb in a pinned row outside the viewport", async () => {
  const { LegalReaderControls } = await import("./legal-reader-controls");
  const viewport = document.createElement("div");
  const content = document.createElement("article");
  const heading = document.createElement("h2");
  heading.dataset["anchor"] = "first";
  heading.getBoundingClientRect = () =>
    new DOMRect(0, 200 - viewport.scrollTop, 200, 24);
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 1000 },
  });
  content.append(heading);
  viewport.append(content);
  document.body.append(viewport);
  const reset = mock();
  const Controls = () => {
    const [scale, setScale] = useState<ReaderTextScale>(
      READER_TEXT_SCALE_DEFAULT,
    );
    const textScale = createReaderTextScale({
      initialScale: scale,
      onScaleChange: setScale,
    });
    return (
      <LegalReaderControls
        documentKind="decision"
        blocks={[
          {
            type: "heading",
            id: "first",
            anchorId: "first",
            level: 1,
            plainText: "First",
            inlines: [],
          },
        ]}
        content={content}
        textScale={{
          ...textScale,
          reset: () => {
            reset();
            textScale.reset();
          },
        }}
        viewport={viewport}
      />
    );
  };
  try {
    render(
      <IntlProvider locale="en" messages={messages}>
        <TooltipProvider>
          <Controls />
        </TooltipProvider>
      </IntlProvider>,
    );
    const navigation = screen.getByRole("navigation");
    const row = navigation.parentElement;
    expect(row?.classList.contains("absolute")).toBe(true);
    expect(viewport.contains(row)).toBe(false);
    for (const name of ["Zoom in", "Zoom out", "Reset zoom"]) {
      expect(row?.contains(screen.getByRole("button", { name }))).toBe(true);
    }
    const resetZoom = screen.getByRole("button", { name: "Reset zoom" });
    expect(resetZoom.getAttribute("aria-disabled")).toBe("true");
    await act(async () => fireEvent.click(resetZoom));
    expect(reset).not.toHaveBeenCalled();
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Zoom in" })),
    );
    expect(isDisabledControl(resetZoom)).toBe(false);
    await act(async () => fireEvent.click(resetZoom));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(resetZoom.getAttribute("aria-disabled")).toBe("true");
    await act(async () => fireEvent.click(resetZoom));
    expect(reset).toHaveBeenCalledTimes(1);
    await act(async () => {
      viewport.scrollTop = 200;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Contents: First" }),
      ).toBeTruthy(),
    );
    expect(navigation.parentElement === row).toBe(true);
    expect(row?.querySelectorAll("button").length).toBe(4);
  } finally {
    cleanup();
    viewport.remove();
  }
});

test("reader breadcrumb shows three heading levels and exposes hidden jump destinations on click", async () => {
  const jumps: string[] = [];
  mount((id) => {
    jumps.push(id);
  });
  expect(screen.queryByRole("button", { name: "Hlava I" })).toBeNull();
  expect(screen.getByRole("button", { name: "Část druhá" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Díl 1" })).toBeTruthy();
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Show more" })),
  );
  expect(
    screen.getByRole("dialog", { name: messages.common.showMore }),
  ).toBeTruthy();
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Hlava I" })),
  );
  expect(jumps).toEqual(["heading-1"]);
});

test("reader breadcrumb opens hidden levels on hover", async () => {
  mount(() => {});
  await act(async () =>
    fireEvent.mouseEnter(screen.getByRole("button", { name: "Show more" })),
  );
  expect(screen.getByRole("button", { name: "Oddíl A" })).toBeTruthy();
});

test("hovering the ellipsis shows hidden levels without moving focus into them", async () => {
  mount(() => {});
  const trigger = screen.getByRole("button", { name: "Show more" });
  trigger.focus();
  await act(async () => fireEvent.mouseEnter(trigger));
  const entry = screen.getByRole("button", { name: "Hlava I" });
  await waitFor(() => expect(entry.isConnected).toBe(true));
  expect(document.activeElement).toBe(trigger);
});

test("hidden levels stay open when the ellipsis is clicked after hover", async () => {
  mount(() => {});
  const trigger = screen.getByRole("button", { name: "Show more" });
  await act(async () => fireEvent.mouseEnter(trigger));
  expect(screen.getByRole("button", { name: "Hlava I" })).toBeTruthy();
  await act(async () => fireEvent.click(trigger));
  expect(screen.queryByRole("button", { name: "Hlava I" })).not.toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
});

test("reader breadcrumb jumps ancestors and opens Contents at the current provision", async () => {
  const positioned = spyOn(HTMLElement.prototype, "scrollIntoView");
  const jumps: string[] = [];
  mount((id) => {
    jumps.push(id);
  });
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Část druhá" })),
  );
  expect(jumps).toEqual(["heading-0"]);
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: /Contents: § 5/u })),
  );
  expect(jumps).toEqual(["heading-0"]);
  const currentTitle = path.at(-1)?.title;
  if (currentTitle === undefined) {
    throw new Error("Current heading is missing from fixture");
  }
  const current = screen.getByRole("button", { name: currentTitle });
  expect(current.getAttribute("aria-current")).toBe("location");
  expect(positioned.mock.contexts.includes(current)).toBe(true);
  // Focus is what a browser scrolls to last: landing it on the first row
  // would scroll the list back to its top after the reveal.
  await waitFor(() => expect(document.activeElement).toBe(current));
  positioned.mockRestore();
  await act(async () => fireEvent.click(current));
  expect(jumps).toEqual(["heading-0", "heading-4"]);
});

test("paragraph-only decisions retain completed analysis Contents across inspector-to-main remounts", async () => {
  const { LegalReaderBreadcrumb } = await import("./legal-reader-breadcrumb");
  const viewport = document.createElement("div");
  const content = document.createElement("article");
  const paragraph = document.createElement("p");
  paragraph.dataset["anchor"] = "paragraph-1";
  paragraph.getBoundingClientRect = () =>
    new DOMRect(0, 100 - viewport.scrollTop, 200, 24);
  content.append(paragraph);
  const childParagraph = document.createElement("p");
  childParagraph.dataset["anchor"] = "paragraph-2";
  childParagraph.getBoundingClientRect = () =>
    new DOMRect(0, 200 - viewport.scrollTop, 200, 24);
  content.append(childParagraph);
  viewport.append(content);
  document.body.append(viewport);
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 1000 },
  });
  viewport.scrollTop = 200;
  viewport.scrollTo = (options?: ScrollToOptions | number) => {
    if (options === undefined || typeof options === "number") {
      throw new Error("Expected breadcrumb scroll options");
    }
    viewport.scrollTop = Math.round(options.top ?? 0);
  };
  const completedAnalysisTree = [
    {
      id: "analysis-1",
      label: "Court reasoning",
      category: "reasoning",
      startAnchorId: "paragraph-1",
      endAnchorId: "paragraph-1",
      annotations: [],
      children: [
        {
          id: "analysis-2",
          label: "Outcome",
          category: "holding",
          startAnchorId: "paragraph-2",
          endAnchorId: "paragraph-2",
          annotations: [],
          children: [],
        },
      ],
    },
  ];
  const ReaderSurface = () => {
    const analysis = analysisReaderOutline(completedAnalysisTree);
    return (
      <LegalReaderBreadcrumb
        documentKind="decision"
        blocks={[
          {
            type: "paragraph",
            id: "paragraph-1",
            anchorId: "paragraph-1",
            plainText: "The court gives its reasons.",
            inlines: [{ type: "text", text: "The court gives its reasons." }],
          },
          {
            type: "paragraph",
            id: "paragraph-2",
            anchorId: "paragraph-2",
            plainText: "The appeal is dismissed.",
            inlines: [{ type: "text", text: "The appeal is dismissed." }],
          },
        ]}
        analysis={analysis}
        viewport={viewport}
        content={content}
      />
    );
  };
  const reader = (surface: "inspector" | "main") => (
    <AnalysisProviders>
      <ReaderSurface key={surface} />
    </AnalysisProviders>
  );
  try {
    const assertContentsAndJump = async () => {
      const trailName = "Contents: Outcome (AI-generated section)";
      await waitFor(() =>
        expect(screen.getByRole("button", { name: trailName })).toBeTruthy(),
      );
      const contents = screen.getByRole("button", { name: trailName });
      await act(async () => fireEvent.click(contents));
      expect(
        document
          .querySelector('[data-contents-anchor="paragraph-2"]')
          ?.getAttribute("aria-current"),
      ).toBe("location");
      await act(async () => fireEvent.click(contents));
      await act(async () =>
        fireEvent.click(
          within(screen.getByRole("navigation")).getByRole("button", {
            name: "Court reasoning (AI-generated section)",
          }),
        ),
      );
      expect(viewport.scrollTop).toBe(36);
    };
    const { rerender } = render(reader("inspector"));
    await assertContentsAndJump();
    viewport.scrollTop = 200;
    rerender(reader("main"));
    await assertContentsAndJump();
  } finally {
    viewport.remove();
  }
});

test("a headings-less decision marks its analysis trail as AI-generated", async () => {
  const { LegalReaderBreadcrumb } = await import("./legal-reader-breadcrumb");
  jest.useFakeTimers();
  const viewport = document.createElement("div");
  const content = document.createElement("article");
  const blocks = ["p-1", "p-2", "p-3"].map(
    (anchorId) =>
      ({
        type: "paragraph",
        id: anchorId,
        anchorId,
        plainText: `Paragraph ${anchorId}`,
        inlines: [],
      }) satisfies Block,
  );
  for (const [index, { anchorId }] of blocks.entries()) {
    const paragraph = document.createElement("p");
    paragraph.dataset["anchor"] = anchorId;
    paragraph.getBoundingClientRect = () =>
      new DOMRect(0, 100 + index * 100 - viewport.scrollTop, 200, 24);
    content.append(paragraph);
  }
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 1000 },
  });
  viewport.append(content);
  document.body.append(viewport);
  const tree = [
    {
      id: "a-1",
      label: "Facts",
      category: "facts",
      startAnchorId: "p-1",
      endAnchorId: "p-1",
      annotations: [],
      children: [
        {
          id: "a-2",
          label: "Procedural history",
          category: "procedural-history",
          startAnchorId: "p-2",
          endAnchorId: "p-2",
          annotations: [],
          children: [],
        },
      ],
    },
  ];
  const Reader = () => {
    const analysis = analysisReaderOutline(tree);
    return (
      <AnalysisProviders>
        <LegalReaderBreadcrumb
          documentKind="decision"
          analysis={analysis}
          blocks={blocks}
          content={content}
          viewport={viewport}
        />
      </AnalysisProviders>
    );
  };
  try {
    render(<Reader />);
    const navigation = screen.getByRole("navigation", {
      name: messages.statutes.outline,
    });
    // Before the first section, the trail shows nothing a model wrote.
    expect(navigation.querySelector('[data-slot="ai-label"]')).toBeNull();
    await act(async () => {
      viewport.scrollTop = 140;
      viewport.dispatchEvent(new Event("scroll"));
      jest.advanceTimersByTime(220);
    });
    const trigger = within(navigation).getByRole("button", {
      name: "Contents: Procedural history (AI-generated section)",
    });
    expect(trigger.textContent).toBe("Procedural history");
    expect(
      within(navigation).getByRole("button", {
        name: "Facts (AI-generated section)",
      }),
    ).toBeTruthy();
    const mark = navigation.querySelector("[data-breadcrumb-ai-mark]");
    expect(mark?.closest("li")).toBe(trigger.closest("li"));
    expect(mark?.querySelector('[data-slot="ai-label"]')?.textContent).toBe(
      messages.caseLaw.notesFilter.ai,
    );
    expect(navigation.querySelector('[aria-live="polite"]')?.textContent).toBe(
      "Facts (AI-generated section) › Procedural history (AI-generated section)",
    );
    await act(async () => {
      fireEvent.click(trigger);
    });
    await act(async () => {
      jest.advanceTimersToNextFrame();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // One Escape from the row the list focuses closes it: no row tooltip
    // opens on that focus to take the key first.
    const focused =
      document.activeElement ?? panic("Contents moved focus nowhere");
    expect(focused.closest('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
    await act(async () => {
      fireEvent.keyDown(focused, { key: "Escape" });
    });
    await act(async () => {
      jest.advanceTimersToNextFrame();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  } finally {
    cleanup();
    viewport.remove();
  }
});

test("reader breadcrumb follows the visible heading on scroll with throttled announcements", async () => {
  const { observeReaderBreadcrumb } =
    await import("./reader-breadcrumb-scroll");
  jest.useFakeTimers();
  const viewport = document.createElement("div");
  const content = document.createElement("article");
  viewport.append(content);
  document.body.append(viewport);
  for (const [index, { anchorId }] of path.entries()) {
    const heading = document.createElement("h2");
    heading.dataset["anchor"] = anchorId;
    heading.getBoundingClientRect = () =>
      new DOMRect(0, index * 100 - viewport.scrollTop, 200, 24);
    content.append(heading);
  }
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 1000 },
  });
  const changes: (string | null)[] = [];
  const stop = observeReaderBreadcrumb({
    viewport,
    content,
    anchors: path.map(({ anchorId }) => anchorId),
    onAnchorChange: (id) => {
      changes.push(id);
    },
  });
  expect(changes).toEqual(["heading-0"]);
  viewport.scrollTop = 250;
  viewport.dispatchEvent(new Event("scroll"));
  viewport.scrollTop = 350;
  viewport.dispatchEvent(new Event("scroll"));
  expect(changes).toEqual(["heading-0"]);
  jest.advanceTimersByTime(220);
  expect(changes).toEqual(["heading-0", "heading-4"]);
  stop();
  viewport.scrollTop = 150;
  viewport.dispatchEvent(new Event("scroll"));
  jest.advanceTimersByTime(220);
  expect(changes).toEqual(["heading-0", "heading-4"]);
  viewport.remove();
});

test("reader breadcrumb tracks headings in document order when anchors arrive in tree order", async () => {
  const { observeReaderBreadcrumb } =
    await import("./reader-breadcrumb-scroll");
  jest.useFakeTimers();
  const viewport = document.createElement("div");
  const content = document.createElement("article");
  viewport.append(content);
  document.body.append(viewport);
  for (const [anchorId, top] of [
    ["paragraph-2", 100],
    ["paragraph-10", 400],
  ] as const) {
    const paragraph = document.createElement("p");
    paragraph.dataset["anchor"] = anchorId;
    paragraph.getBoundingClientRect = () =>
      new DOMRect(0, top - viewport.scrollTop, 200, 24);
    content.append(paragraph);
  }
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 2000 },
  });
  const changes: (string | null)[] = [];
  // An analysis parent whose display anchor follows its child's anchor.
  const stop = observeReaderBreadcrumb({
    viewport,
    content,
    anchors: ["paragraph-10", "paragraph-2"],
    onAnchorChange: (id) => {
      changes.push(id);
    },
  });
  try {
    viewport.scrollTop = 400;
    viewport.dispatchEvent(new Event("scroll"));
    jest.advanceTimersByTime(220);
    expect(changes).toEqual([null, "paragraph-10"]);
  } finally {
    stop();
    viewport.remove();
  }
});

for (const jump of ["contents", "ancestor"]) {
  for (const scrollHeight of jump === "contents" ? [1000, 500] : [1000]) {
    for (const fraction of [0.0625, 0.4375, 0.9375]) {
      test(`${jump} jumps activate their selected heading with fractional geometry ${fraction} and document height ${scrollHeight}`, async () => {
        const { LegalReaderBreadcrumb } =
          await import("./legal-reader-breadcrumb");
        const viewport = document.createElement("div");
        const content = document.createElement("article");
        const viewportTop = 17.375;
        viewport.scrollTop = jump === "ancestor" ? 400 : 0;
        viewport.getBoundingClientRect = () =>
          new DOMRect(0, viewportTop, 400, 300);
        Object.defineProperties(viewport, {
          clientHeight: { value: 300 },
          scrollHeight: { value: scrollHeight },
        });
        // Model the browser's integer scroll position without rounding the headings.
        viewport.scrollTo = (options?: ScrollToOptions | number) => {
          if (options === undefined || typeof options === "number") {
            throw new Error("Expected breadcrumb scroll options");
          }
          viewport.scrollTop = Math.max(
            0,
            Math.min(
              viewport.scrollHeight - viewport.clientHeight,
              Math.round(options.top ?? 0),
            ),
          );
          viewport.dispatchEvent(new Event("scroll"));
        };
        for (const [index, { anchorId }] of path.entries()) {
          const heading = document.createElement("h2");
          heading.dataset["anchor"] = anchorId;
          heading.getBoundingClientRect = () =>
            new DOMRect(
              0,
              viewportTop + index * 100 + fraction - viewport.scrollTop,
              200,
              24,
            );
          content.append(heading);
        }
        viewport.append(content);
        document.body.append(viewport);
        try {
          render(
            <IntlProvider locale="en" messages={messages}>
              <TooltipProvider>
                <LegalReaderBreadcrumb
                  documentKind="decision"
                  blocks={path.map(
                    ({ anchorId, title, level }) =>
                      ({
                        type: "heading",
                        id: anchorId,
                        anchorId,
                        level,
                        plainText: title,
                        inlines: [{ type: "text", text: title }],
                      }) satisfies HeadingBlock,
                  )}
                  viewport={viewport}
                  content={content}
                />
              </TooltipProvider>
            </IntlProvider>,
          );
          const target = path.at(jump === "ancestor" ? 3 : 4);
          if (target === undefined) {
            throw new Error("Jump target is missing from fixture");
          }
          if (jump === "contents") {
            await act(async () =>
              fireEvent.click(
                screen.getByRole("button", { name: /^Contents:/u }),
              ),
            );
          }
          jest.useFakeTimers();
          await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: target.title }));
            jest.advanceTimersByTime(220);
          });
          expect(
            screen.getByRole("button", {
              name: `Contents: ${target.title}`,
            }),
          ).toBeTruthy();
        } finally {
          cleanup();
          viewport.remove();
        }
      });
    }
  }
}

test("plain scrolling selects the last visible heading at maximum scroll", async () => {
  const { observeReaderBreadcrumb } =
    await import("./reader-breadcrumb-scroll");
  jest.useFakeTimers();
  const viewport = document.createElement("div");
  const content = document.createElement("article");
  viewport.getBoundingClientRect = () => new DOMRect(0, 17.375, 400, 300);
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 500 },
  });
  for (const [index, { anchorId }] of path.entries()) {
    const heading = document.createElement("h2");
    heading.dataset["anchor"] = anchorId;
    heading.getBoundingClientRect = () =>
      new DOMRect(
        0,
        17.375 + index * 100 + 0.4375 - viewport.scrollTop,
        200,
        24,
      );
    content.append(heading);
  }
  const changes: (string | null)[] = [];
  const stop = observeReaderBreadcrumb({
    viewport,
    content,
    anchors: path.map(({ anchorId }) => anchorId),
    onAnchorChange: (id) => {
      changes.push(id);
    },
  });
  try {
    expect(changes).toEqual(["heading-0"]);
    viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
    viewport.dispatchEvent(new Event("scroll"));
    jest.advanceTimersByTime(220);
    expect(changes).toEqual(["heading-0", "heading-4"]);
  } finally {
    stop();
  }
});

test("viewport-only resizing updates the breadcrumb when the document fits", async () => {
  const { observeReaderBreadcrumb } =
    await import("./reader-breadcrumb-scroll");
  jest.useFakeTimers();
  const originalObserver = globalThis.ResizeObserver;
  const resizeCallbacks = new Map<Element, () => void>();
  globalThis.ResizeObserver = class {
    private readonly callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }
    observe(element: Element) {
      resizeCallbacks.set(element, () => this.callback([], this));
    }
    unobserve(element: Element) {
      resizeCallbacks.delete(element);
    }
    disconnect() {
      resizeCallbacks.clear();
    }
  };
  try {
    const viewport = document.createElement("div");
    const content = document.createElement("article");
    let height = 300;
    viewport.getBoundingClientRect = () => new DOMRect(0, 17.375, 400, height);
    Object.defineProperties(viewport, {
      clientHeight: { get: () => height },
      scrollHeight: { value: 500 },
    });
    for (const [index, { anchorId }] of path.entries()) {
      const heading = document.createElement("h2");
      heading.dataset["anchor"] = anchorId;
      heading.getBoundingClientRect = () =>
        new DOMRect(0, 17.375 + index * 100, 200, 24);
      content.append(heading);
    }
    const changes: (string | null)[] = [];
    const stop = observeReaderBreadcrumb({
      viewport,
      content,
      anchors: path.map(({ anchorId }) => anchorId),
      onAnchorChange: (id) => {
        changes.push(id);
      },
    });
    try {
      expect(changes).toEqual(["heading-0"]);
      height = 500;
      resizeCallbacks.get(viewport)?.();
      jest.advanceTimersByTime(220);
      expect(changes).toEqual(["heading-0", "heading-4"]);
      expect(viewport.scrollTop).toBe(0);
    } finally {
      stop();
    }
  } finally {
    globalThis.ResizeObserver = originalObserver;
  }
});

test("the breadcrumb rebinds when the reader DOM is replaced", async () => {
  const { useReaderElement } = await import("./use-reader-element");
  const { LegalReaderBreadcrumb } = await import("./legal-reader-breadcrumb");
  jest.useFakeTimers();
  const blocks = [
    {
      type: "heading",
      id: "first",
      anchorId: "first",
      level: 1,
      plainText: "First",
      inlines: [],
    },
    {
      type: "heading",
      id: "last",
      anchorId: "last",
      level: 1,
      plainText: "Last",
      inlines: [],
    },
  ] satisfies HeadingBlock[];
  const ReaderHarness = ({ generation }: { generation: number }) => {
    const { element: viewport, attach: attachViewport } =
      useReaderElement<HTMLDivElement>();
    const { element: content, attach: attachContent } =
      useReaderElement<HTMLElement>();
    return (
      <IntlProvider locale="en" messages={messages}>
        <TooltipProvider>
          <div key={generation} data-reader-viewport="" ref={attachViewport}>
            <article ref={attachContent}>
              {blocks.map(({ anchorId, plainText }) => (
                <h2 key={anchorId} data-anchor={anchorId}>
                  {plainText}
                </h2>
              ))}
            </article>
          </div>
          <LegalReaderBreadcrumb
            documentKind="decision"
            blocks={blocks}
            content={content}
            viewport={viewport}
          />
        </TooltipProvider>
      </IntlProvider>
    );
  };
  const scrollReader = async (scrollTop: number) => {
    const viewport = document.querySelector<HTMLElement>(
      "[data-reader-viewport]",
    );
    if (viewport === null) {
      throw new Error("Reader viewport is missing");
    }
    Object.defineProperties(viewport, {
      clientHeight: { value: 300 },
      scrollHeight: { value: 1000 },
    });
    viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
    for (const [index, heading] of viewport.querySelectorAll("h2").entries()) {
      heading.getBoundingClientRect = () =>
        new DOMRect(0, 200 + index * 200 - viewport.scrollTop, 200, 24);
    }
    await act(async () => {
      viewport.scrollTop = scrollTop;
      viewport.dispatchEvent(new Event("scroll"));
      jest.advanceTimersByTime(220);
    });
    return viewport;
  };
  const { rerender } = render(<ReaderHarness generation={0} />);
  const oldViewport = await scrollReader(200);
  expect(screen.getByRole("button", { name: "Contents: First" })).toBeTruthy();
  rerender(<ReaderHarness generation={1} />);
  const nextViewport = await scrollReader(400);
  expect(oldViewport.isConnected).toBe(false);
  expect(nextViewport).not.toBe(oldViewport);
  expect(screen.getByRole("button", { name: "Contents: Last" })).toBeTruthy();
  await act(async () => {
    oldViewport.dispatchEvent(new Event("scroll"));
    jest.advanceTimersByTime(220);
  });
  expect(screen.getByRole("button", { name: "Contents: Last" })).toBeTruthy();
});

test("Contents consumes Escape and restores focus to its trigger", async () => {
  let outerEscapes = 0;
  const onOuterKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      outerEscapes += 1;
    }
  };
  window.addEventListener("keydown", onOuterKeyDown);
  try {
    mount(() => {});
    const trigger = screen.getByRole("button", { name: /^Contents:/u });
    await act(async () => fireEvent.click(trigger));
    const popup = screen.getByRole("dialog");
    await act(async () => {
      popup.focus();
      fireEvent.keyDown(popup, { key: "Escape" });
    });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(outerEscapes).toBe(0);
  } finally {
    window.removeEventListener("keydown", onOuterKeyDown);
  }
});

test("reader breadcrumb uses translated Arabic chrome and isolates source titles", async () => {
  const { default: arabic } = await import("@/i18n/langs/ar.json");
  render(
    <IntlProvider locale="ar" messages={arabic}>
      <TooltipProvider>
        <div dir="rtl">
          <ReaderBreadcrumb
            activeAnchorId={path.at(-1)?.anchorId ?? null}
            onJump={() => {}}
            rows={rows}
            trail={{ type: "document", segments: path }}
          />
        </div>
      </TooltipProvider>
    </IntlProvider>,
  );
  expect(
    screen.getByRole("navigation", { name: arabic.statutes.outline }),
  ).toBeTruthy();
  const more = screen.getByRole("button", { name: arabic.common.showMore });
  await act(async () => fireEvent.click(more));
  expect(
    screen.getByRole("dialog", { name: arabic.common.showMore }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Hlava I" }).querySelector("bdi")
      ?.textContent,
  ).toBe("Hlava I");
  await act(async () =>
    fireEvent.keyDown(
      screen.getByRole("dialog", {
        name: arabic.common.showMore,
      }),
      { key: "Escape" },
    ),
  );
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", {
        name: `${arabic.statutes.outline}: ${path.at(-1)?.title ?? panic("The Arabic breadcrumb fixture needs a current heading")}`,
      }),
    ),
  );
  expect(
    screen.getByRole("dialog", { name: arabic.statutes.outline }),
  ).toBeTruthy();
});

/**
 * Stands in for layout, which happy-dom does not do: the trail's width and
 * each crumb's measured width, handed to the trail as its resize observer
 * would. Install before mounting; `restore` puts the real observer back.
 */
const fakeTrailLayout = (
  measured: (part: "label" | "full", anchorId: string) => number,
) => {
  const originalObserver = globalThis.ResizeObserver;
  const callbacks: (() => void)[] = [];
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      callbacks.push(() => callback([], this));
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const resizeTo = async (width: number) => {
    const navigation = screen.getByRole("navigation");
    Object.defineProperty(navigation, "clientWidth", {
      value: width,
      configurable: true,
    });
    const stub = (part: "label" | "full") => {
      for (const element of navigation.querySelectorAll<HTMLElement>(
        `[data-breadcrumb-${part}]`,
      )) {
        const anchorId = element.getAttribute(`data-breadcrumb-${part}`) ?? "";
        element.getBoundingClientRect = () =>
          new DOMRect(0, 0, measured(part, anchorId), 16);
      }
    };
    stub("label");
    stub("full");
    await act(async () => {
      for (const resize of callbacks) {
        resize();
      }
    });
  };
  return {
    resizeTo,
    restore: () => {
      globalThis.ResizeObserver = originalObserver;
    },
  };
};

const currentCrumb = () =>
  screen.getByRole("button", { name: /Contents: § 5/u });

test("reader breadcrumb gives outer levels to the menu before the current title, and keeps every level reachable", async () => {
  const current = path.at(-1) ?? panic("The fixture needs a current heading");
  // Outer levels are labels alone (100px); the current heading is "§ 5"
  // (44px) and, with its title, 176px. The measurer is the crumb's own button,
  // so these widths hold its padding.
  const { resizeTo, restore } = fakeTrailLayout((part, anchorId) => {
    if (anchorId !== current.anchorId) {
      return 100;
    }
    return part === "label" ? 44 : 176;
  });
  try {
    mount(() => {});
    const navigation = screen.getByRole("navigation");

    await resizeTo(600);
    expect(screen.getByRole("button", { name: "Část druhá" }).style.width).toBe(
      "100px",
    );
    expect(screen.getByRole("button", { name: "Díl 1" }).style.width).toBe(
      "100px",
    );
    expect(currentCrumb().style.width).toBe("176px");
    expect(
      [...currentCrumb().querySelectorAll("bdi")].map(
        (part) => part.textContent,
      ),
    ).toEqual(["§ 5", "Žádost o poskytnutí přímé platby"]);

    // The current title keeps a readable part; the outermost level folds.
    await resizeTo(300);
    expect(screen.queryByRole("button", { name: "Část druhá" })).toBeNull();
    expect(screen.getByRole("button", { name: "Díl 1" }).style.width).toBe(
      "100px",
    );
    expect(currentCrumb().style.width).toBe("124px");
    expect(currentCrumb().querySelectorAll("bdi")).toHaveLength(2);
    // The menu stands where the folded levels were, and lists them in order.
    const more = screen.getByRole("button", { name: messages.common.showMore });
    expect(navigation.querySelector("ol > li")?.contains(more)).toBe(true);
    await act(async () => fireEvent.click(more));
    expect(
      within(screen.getByRole("dialog", { name: messages.common.showMore }))
        .getAllByRole("button")
        .map((entry) => entry.getAttribute("aria-label")),
    ).toEqual(["Část druhá", "Hlava I", "Oddíl A"]);
    await act(async () =>
      fireEvent.keyDown(
        screen.getByRole("dialog", { name: messages.common.showMore }),
        {
          key: "Escape",
        },
      ),
    );

    // Only the current label is left, and it is never folded.
    await resizeTo(120);
    expect(screen.queryByRole("button", { name: "Díl 1" })).toBeNull();
    expect(currentCrumb().style.width).toBe("44px");
    expect(
      [...currentCrumb().querySelectorAll("bdi")].map(
        (part) => part.textContent,
      ),
    ).toEqual(["§ 5"]);
    expect(navigation.querySelector('[aria-live="polite"]')?.textContent).toBe(
      path.map(({ title }) => title).join(" › "),
    );
  } finally {
    cleanup();
    restore();
  }
});

test("once the menu leaves the bar, the contents control stays a full touch target and reaches every level", async () => {
  const current = path.at(-1) ?? panic("The fixture needs a current heading");
  // "§ 5" alone (36px, padding included) is narrower than a touch target.
  const { resizeTo, restore } = fakeTrailLayout((part, anchorId) => {
    if (anchorId !== current.anchorId) {
      return 100;
    }
    return part === "label" ? 36 : 176;
  });
  try {
    mount(() => {});
    const navigation = screen.getByRole("navigation");
    // Too narrow for the menu beside the current label, then narrower than
    // the label itself, which the bar clips rather than shrink the control.
    for (const width of [60, 30]) {
      await resizeTo(width);
      expect(
        screen.queryByRole("button", { name: messages.common.showMore }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "Díl 1" })).toBeNull();
      // The control stands alone, with no separator before it.
      const entries = navigation.querySelectorAll("ol > li");
      expect(entries).toHaveLength(1);
      expect(entries[0]?.firstElementChild).toBe(currentCrumb());
      expect(currentCrumb().style.width).toBe("44px");
    }

    await act(async () => fireEvent.click(currentCrumb()));
    const contents = screen.getByRole("dialog", {
      name: messages.statutes.outline,
    });
    expect(
      [...contents.querySelectorAll<HTMLElement>("[data-contents-anchor]")].map(
        (row) => row.dataset["contentsAnchor"],
      ),
    ).toEqual(path.map(({ anchorId }) => anchorId));
  } finally {
    cleanup();
    restore();
  }
});

test("Contents remains reachable while introductory paragraphs precede the first visible heading", async () => {
  const { LegalReaderBreadcrumb } = await import("./legal-reader-breadcrumb");
  const viewport = document.createElement("div");
  const content = document.createElement("article");
  const intro = document.createElement("p");
  intro.textContent = "Introductory wording";
  const heading = document.createElement("h2");
  heading.dataset["anchor"] = "first";
  heading.getBoundingClientRect = () => new DOMRect(0, 200, 200, 24);
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 1000 },
  });
  content.append(intro, heading);
  viewport.append(content);
  document.body.append(viewport);
  try {
    render(
      <IntlProvider locale="en" messages={messages}>
        <TooltipProvider>
          <LegalReaderBreadcrumb
            documentKind="decision"
            blocks={[
              {
                type: "heading",
                id: "first",
                anchorId: "first",
                level: 1,
                plainText: "First heading",
                inlines: [],
              },
            ]}
            viewport={viewport}
            content={content}
          />
        </TooltipProvider>
      </IntlProvider>,
    );
    expect(
      screen.getByRole("navigation").querySelector('[aria-live="polite"]')
        ?.textContent,
    ).toBe("");
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Contents" })),
    );
    expect(screen.getByRole("button", { name: "First heading" })).toBeTruthy();
  } finally {
    cleanup();
    viewport.remove();
  }
});

test("Contents places streamed analysis sections among the headings without moving the open list", async () => {
  const { LegalReaderBreadcrumb } = await import("./legal-reader-breadcrumb");
  jest.useFakeTimers();
  const viewport = document.createElement("div");
  const content = document.createElement("article");
  const blocks = [
    {
      type: "heading",
      id: "b0",
      anchorId: "b0",
      level: 1,
      plainText: "USNESENÍ",
      inlines: [],
    },
    {
      type: "paragraph",
      id: "b1",
      anchorId: "b1",
      plainText: "The court decided.",
      inlines: [],
    },
    {
      type: "heading",
      id: "b2",
      anchorId: "b2",
      level: 1,
      plainText: "Odůvodnění:",
      inlines: [],
    },
    {
      type: "paragraph",
      id: "b3",
      anchorId: "b3",
      plainText: "The complaint is manifestly unfounded.",
      inlines: [],
    },
  ] satisfies Block[];
  for (const [index, { anchorId }] of blocks.entries()) {
    const element = document.createElement(index % 2 === 0 ? "h2" : "p");
    element.dataset["anchor"] = anchorId;
    element.getBoundingClientRect = () =>
      new DOMRect(0, 100 + index * 100 - viewport.scrollTop, 200, 24);
    content.append(element);
  }
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 1000 },
  });
  viewport.append(content);
  document.body.append(viewport);
  const section = (id: string, label: string, anchorId: string) => ({
    id,
    label,
    category: "reasoning",
    startAnchorId: anchorId,
    endAnchorId: anchorId,
    annotations: [],
    children: [],
  });
  const firstSection = [section("a-1", "Heading and operative part", "b0")];
  const bothSections = [
    ...firstSection,
    section("a-2", "Reasons for dismissal", "b3"),
  ];
  const Reader = ({ tree }: { tree: typeof bothSections | null }) => {
    const analysis = analysisReaderOutline(tree);
    return (
      <AnalysisProviders>
        <LegalReaderBreadcrumb
          documentKind="decision"
          analysis={analysis}
          blocks={blocks}
          content={content}
          viewport={viewport}
        />
      </AnalysisProviders>
    );
  };
  const rowAt = (anchorId: string) =>
    document.querySelector<HTMLElement>(`[data-contents-anchor="${anchorId}"]`);
  const positioned = spyOn(HTMLElement.prototype, "scrollIntoView");
  // Reading under the second heading, so Contents opens on a current row.
  viewport.scrollTop = 240;
  try {
    const { rerender } = render(<Reader tree={null} />);
    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Contents: Odůvodnění:" }),
      ),
    );
    const dialog = screen.getByRole("dialog", {
      name: messages.statutes.outline,
    });
    expect(
      [...dialog.querySelectorAll("[data-contents-anchor]")].map(
        (row) => row.textContent,
      ),
    ).toEqual(["USNESENÍ", "Odůvodnění:"]);
    expect(dialog.querySelector('[data-slot="ai-label"]')).toBeNull();
    const heading = rowAt("b2");
    heading?.focus();
    const reveals = positioned.mock.calls.length;

    rerender(<Reader tree={firstSection} />);
    rerender(<Reader tree={bothSections} />);
    expect(rowAt("b2")).toBe(heading);
    expect(document.activeElement).toBe(heading);
    expect(positioned.mock.calls.length).toBe(reveals);
    expect(
      [...dialog.querySelectorAll<HTMLElement>("[data-contents-anchor]")].map(
        (row) => row.dataset["contentsAnchor"],
      ),
    ).toEqual(["b0", "b2", "b3"]);
    const shared = screen.getByRole("button", {
      name: "USNESENÍ (AI-generated section: Heading and operative part)",
    });
    expect(shared.querySelector("bdi")?.textContent).toBe("USNESENÍ");
    expect(
      screen.getByRole("button", {
        name: "Reasons for dismissal (AI-generated section)",
      }),
    ).toBe(rowAt("b3") ?? panic("The analysis row is missing"));
    for (const anchorId of ["b0", "b3"]) {
      const label = rowAt(anchorId)
        ?.closest("li")
        ?.querySelector('[data-slot="ai-label"]');
      expect(label?.textContent).toBe(messages.caseLaw.notesFilter.ai);
    }
    expect(
      rowAt("b2")?.closest("li")?.querySelector('[data-slot="ai-label"]'),
    ).toBeNull();

    await act(async () => fireEvent.keyDown(dialog, { key: "Escape" }));
    await act(async () => {
      viewport.scrollTop = 340;
      viewport.dispatchEvent(new Event("scroll"));
      jest.advanceTimersByTime(220);
    });
    // The section being read is current in Contents; the trail keeps the
    // document's own heading.
    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Contents: Odůvodnění:" }),
      ),
    );
    expect(rowAt("b3")?.getAttribute("aria-current")).toBe("location");
    expect(rowAt("b2")?.hasAttribute("aria-current")).toBe(false);
    expect(
      screen
        .getByRole("navigation", { name: messages.statutes.outline })
        .querySelector("[data-breadcrumb-ai-mark]"),
    ).toBeNull();
  } finally {
    positioned.mockRestore();
    cleanup();
    viewport.remove();
  }
});

test.each(["contents", "hidden"])(
  "%s rows let long titles grow without overlapping the following row",
  async (surface) => {
    const longPath = path.map((entry) => ({
      ...entry,
      title: `${entry.title}: Podmínky poskytování přímých plateb zemědělcům a požadavky na způsobilost žádosti`,
    }));
    render(
      <IntlProvider locale="en" messages={messages}>
        <TooltipProvider>
          <ReaderBreadcrumb
            activeAnchorId={longPath.at(-1)?.anchorId ?? null}
            onJump={() => {}}
            rows={longPath.map(({ anchorId, title }) => ({
              type: "heading",
              anchorId,
              title,
            }))}
            trail={{ type: "document", segments: longPath }}
          />
        </TooltipProvider>
      </IntlProvider>,
    );
    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", {
          name:
            surface === "contents" ? /^Contents/u : messages.common.showMore,
        }),
      ),
    );
    const dialog = screen.getByRole("dialog", {
      name:
        surface === "contents"
          ? messages.statutes.outline
          : messages.common.showMore,
    });
    const buttons = within(dialog).getAllByRole("button");
    expect(buttons.length).toBeGreaterThan(1);
    // Happy DOM has no layout engine. Auto height at both breakpoints, with
    // normal wrapping and padding, lets each row reserve all its text's height.
    for (const button of buttons) {
      expect(button.classList.contains("h-auto")).toBe(true);
      expect(button.classList.contains("sm:h-auto")).toBe(true);
      expect(button.classList.contains("whitespace-normal")).toBe(true);
      expect(button.classList.contains("py-2")).toBe(true);
      expect(
        [...button.classList].filter((name) =>
          /^(?:sm:)?h-(?!auto$)/u.test(name),
        ),
      ).toEqual([]);
    }
  },
);
