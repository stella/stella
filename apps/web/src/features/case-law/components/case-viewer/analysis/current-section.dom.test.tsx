import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { READER_BREADCRUMB_CLEARANCE } from "@stll/decision-reader/reader-landing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import type { OutlineItem } from "@stll/ui/outline-rail";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { HeaderCurrentSection } =
  await import("@/components/legal-reader/header-current-section");
const { ReaderSectionProvider, ReaderSectionRail } =
  await import("@/components/legal-reader/reader-section-provider");
const { ChromeHeaderSectionSlot } = await import("@/lib/chrome-header-actions");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MarginNotes } = await import("@/components/legal-reader/margin-notes");
const { CurrentSection } = await import("./current-section");

const Providers = ({ children }: { children: ReactNode }) => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    <FormattingProvider locale="en" timeZone="UTC">
      <WebReaderPresentationProvider>{children}</WebReaderPresentationProvider>
    </FormattingProvider>
  </IntlProvider>
);

afterEach(() => {
  mock.restore();
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const CONTAINER_TOP = 100;

const heading = (id: string): OutlineItem => ({
  id,
  label: `Section ${id}`,
  level: 0,
});

/** The second heading is one a model wrote. */
const outline = {
  anchorById: new Map([
    ["first", "first"],
    ["second", "second"],
  ]),
  items: [
    heading("first"),
    {
      ...heading("second"),
      ai: { label: "AI" },
    },
  ],
};

const aiMarks = (root: ParentNode) =>
  root.querySelectorAll('[data-slot="ai-label"]').length;

type SectionOffsets = { first: number; second: number };

/** A reader scrolled to `scrollTop`, its two headings at the given offsets. */
const reader = (offsets: SectionOffsets, scrollTop: number) => {
  const { container } = render(<div />);
  container.getBoundingClientRect = () =>
    new DOMRect(0, CONTAINER_TOP, 400, 600);
  const scrollTo = mock(() => undefined);
  container.scrollTo = scrollTo;
  Object.defineProperty(container, "scrollTop", { value: scrollTop });
  // Far from its end, where the last section would be current whatever its
  // place.
  Object.defineProperty(container, "clientHeight", { value: 600 });
  Object.defineProperty(container, "scrollHeight", { value: 5000 });
  const current = { ...offsets };
  const addBlock = (id: keyof typeof current) => {
    const block = container.ownerDocument.createElement("p");
    block.id = id;
    block.dataset["anchor"] = id;
    block.getBoundingClientRect = () =>
      new DOMRect(0, CONTAINER_TOP + current[id], 400, 24);
    container.append(block);
  };
  addBlock("first");
  addBlock("second");
  return { container, offsets: current, scrollTo };
};

/** The same two headings, a model's both, the second inside the first. */
const nestedOutline = {
  anchorById: outline.anchorById,
  items: [
    { ...heading("first"), ai: { label: "AI" } },
    { ...heading("second"), ai: { label: "AI" }, level: 1 },
  ],
};

/** The notes column's control. */
const mount = (
  sectionOffsets: SectionOffsets,
  scrollTop = 300,
  sections = outline,
) => {
  const { container, offsets, scrollTo } = reader(sectionOffsets, scrollTop);
  const view = render(
    <Providers>
      <ReaderSectionProvider
        content={container}
        outline={sections}
        viewport={container}
      >
        <CurrentSection />
      </ReaderSectionProvider>
    </Providers>,
  );
  return {
    container,
    // The section's own button comes first; a mark may stand beside it.
    control:
      view.getAllByRole("button", { hidden: true }).at(0) ??
      panic("The margin shows no section"),
    root: view.container,
    offsets,
    scrollTo,
  };
};

describe("the section held above the notes", () => {
  test("a heading a jump just landed is the section the reader is on", () => {
    const { control } = mount({
      first: -400,
      second: READER_BREADCRUMB_CLEARANCE,
    });
    expect(control.textContent).toContain("Section second");
  });

  test("says a model wrote the heading, and nothing beside the court's own", () => {
    const written = mount({ first: -400, second: READER_BREADCRUMB_CLEARANCE });
    expect(aiMarks(written.root)).toBe(1);
    cleanup();
    const printed = mount({
      first: -400,
      second: READER_BREADCRUMB_CLEARANCE + 100,
    });
    expect(aiMarks(printed.root)).toBe(0);
  });

  test("unfolds the part that holds the section before landing on it", () => {
    const { container, control } = mount({
      first: -400,
      second: READER_BREADCRUMB_CLEARANCE,
    });
    const block =
      container.querySelector("#second") ?? panic("The text lost a heading");
    const folded = container.ownerDocument.createElement("div");
    folded.setAttribute("hidden", "until-found");
    block.replaceWith(folded);
    folded.append(block);
    fireEvent.click(control);
    expect(block.closest("[hidden]")).toBeNull();
  });

  test("clicking the section lands its heading at the top of the text", () => {
    const { control, scrollTo } = mount(
      { first: -400, second: READER_BREADCRUMB_CLEARANCE },
      300,
    );
    fireEvent.click(control);
    expect(scrollTo).toHaveBeenCalledWith({ top: 300, behavior: "instant" });
    expect(control.textContent).toContain("Section second");
  });

  test("a heading still further down the text is not current yet", () => {
    const { control } = mount({
      first: -400,
      second: READER_BREADCRUMB_CLEARANCE + 100,
    });
    expect(control.textContent).toContain("Section first");
  });

  test("nothing shows until a heading has reached the top", () => {
    const { control } = mount({
      first: READER_BREADCRUMB_CLEARANCE + 100,
      second: READER_BREADCRUMB_CLEARANCE + 500,
    });
    expect(control.closest("[inert]")).not.toBeNull();
  });

  test("nothing shows at the start, where the first heading is in full view", () => {
    const { control } = mount({ first: 0, second: 400 }, 0);
    expect(control.closest("[inert]")).not.toBeNull();
  });

  test("scrolling a heading past the top makes it the section", async () => {
    const { container, control, offsets } = mount({
      first: -400,
      second: READER_BREADCRUMB_CLEARANCE + 100,
    });
    expect(control.textContent).toContain("Section first");
    offsets.second = -100;
    fireEvent.scroll(container);
    await waitFor(() => {
      expect(control.textContent).toContain("Section second");
    });
  });
});

describe("the section above a note that shows the same name", () => {
  const original = globalThis.IntersectionObserver;
  const observers = new Set<IntersectionObserverProbe>();
  class IntersectionObserverProbe extends original {
    readonly targets = new Set<Element>();
    private readonly report: IntersectionObserverCallback;
    constructor(callback: IntersectionObserverCallback) {
      super(callback);
      this.report = callback;
      observers.add(this);
    }
    override observe(target: Element) {
      this.targets.add(target);
    }
    override unobserve(target: Element) {
      this.targets.delete(target);
    }
    override disconnect() {
      this.targets.clear();
      observers.delete(this);
    }
    see(isIntersecting: boolean, ratio = isIntersecting ? 1 : 0) {
      const box = new DOMRect();
      this.report(
        [...this.targets].map((target) => ({
          boundingClientRect: box,
          intersectionRatio: ratio,
          intersectionRect: box,
          isIntersecting,
          rootBounds: null,
          target,
          time: 0,
        })),
        this,
      );
    }
  }
  const see = (isIntersecting: boolean, ratio?: number) => {
    act(() => {
      for (const observer of observers) {
        observer.see(isIntersecting, ratio);
      }
    });
  };
  const mountWithNote = (name: string) => {
    const { container } = reader(
      { first: -400, second: READER_BREADCRUMB_CLEARANCE },
      300,
    );
    const view = render(
      <Providers>
        <ReaderSectionProvider
          content={container}
          outline={outline}
          viewport={container}
        >
          <CurrentSection />
          <span data-note-heading={name}>{name}</span>
        </ReaderSectionProvider>
      </Providers>,
    );
    const line = view.container.querySelector(
      '[data-slot="reader-current-section"]',
    );
    return line ?? panic("The margin holds no section");
  };

  beforeEach(() => {
    globalThis.IntersectionObserver = IntersectionObserverProbe;
  });
  afterEach(() => {
    observers.clear();
    globalThis.IntersectionObserver = original;
  });

  test("steps back while the note shows it, and returns once it is gone", () => {
    const line = mountWithNote("section second");
    see(true);
    expect(line.classList).toContain("opacity-0");
    // Still there for the keyboard, which brings it back into view.
    expect(line.hasAttribute("inert")).toBe(false);
    see(false);
    expect(line.classList).toContain("opacity-100");
  });

  test("stays while the edge cuts the note that shows it", () => {
    const line = mountWithNote("section second");
    see(true, 0.5);
    expect(line.classList).toContain("opacity-100");
  });

  test("stays beside a note of another name", () => {
    const line = mountWithNote("Section third");
    see(true);
    expect(line.classList).toContain("opacity-100");
  });
});

describe("the section beside the title in the top row", () => {
  const mountHeader = (sectionOffsets: SectionOffsets, scrollTop: number) => {
    const { container, scrollTo } = reader(sectionOffsets, scrollTop);
    const view = render(
      <Providers>
        <header>
          <ChromeHeaderSectionSlot />
        </header>
        <ReaderSectionProvider
          content={container}
          outline={outline}
          viewport={container}
        >
          <HeaderCurrentSection />
        </ReaderSectionProvider>
      </Providers>,
    );
    return { scrollTo, view };
  };

  test("names the section being read and leads back to its start", () => {
    const { scrollTo, view } = mountHeader({ first: -400, second: -20 }, 500);
    const control = view.getByRole("button", { name: "Section second (AI)" });
    expect(control.closest("header")).not.toBeNull();
    fireEvent.click(control);
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  test("says a model wrote the heading, and nothing beside the court's own", () => {
    const { view } = mountHeader({ first: -400, second: -20 }, 500);
    expect(aiMarks(view.container)).toBe(1);
    expect(view.container.querySelector("[aria-live]")?.textContent).toBe(
      "Section second (AI)",
    );
    cleanup();
    const printed = mountHeader({ first: -400, second: 400 }, 500);
    expect(aiMarks(printed.view.container)).toBe(0);
  });

  test("adds nothing to the row before a section is scrolled into", () => {
    const { view } = mountHeader({ first: 0, second: 400 }, 0);
    expect(view.queryByRole("button")).toBeNull();
  });
});

/** A control's name: what labels it, else its words. */
const spokenName = (control: HTMLElement): string => {
  const labels = control.getAttribute("aria-labelledby")?.split(" ") ?? [];
  return labels.length > 0
    ? labels
        .map(
          (id) =>
            control.ownerDocument.querySelector(`[id="${id}"]`)?.textContent,
        )
        .join(" ")
    : (control.getAttribute("aria-label") ?? control.textContent);
};

test("no place names a generated heading without its author", () => {
  const { container } = reader({ first: -400, second: -20 }, 300);
  const view = render(
    <Providers>
      <header>
        <ChromeHeaderSectionSlot />
      </header>
      <ReaderSectionProvider
        content={container}
        outline={nestedOutline}
        viewport={container}
      >
        <HeaderCurrentSection />
        <CurrentSection />
        <ReaderSectionRail
          items={nestedOutline.items}
          labels={{ collapse: String, expand: String }}
          onJump={() => undefined}
          resolvePct={(id) => (id === "first" ? 10 : 60)}
          scrollContainerRef={{ current: container }}
        />
        <MarginNotes
          items={[
            {
              accentVar: "--option-violet",
              ai: { label: "AI" },
              depth: 0,
              heading: "Section second",
              id: "card",
              kind: "card",
              startAnchorId: "second",
              text: "",
            },
          ]}
          placement="inline"
        />
      </ReaderSectionProvider>
    </Providers>,
  );
  const named = view.getAllByRole("button", {
    hidden: true,
    name: /Section (?:first|second)/u,
  });
  // The top row, the margin, and a tick and an entry for each section, with
  // the control that folds the first.
  expect(named).toHaveLength(7);
  for (const control of named) {
    const name = spokenName(control);
    expect(name.match(/Section \w+/gu)?.length).toBe(
      name.match(/\(AI\)/gu)?.length ?? 0,
    );
  }
  // Every text of its own says it too, whatever it stands in.
  const said = view.container.textContent;
  expect(said.match(/Section (?:first|second)(?! \(AI\))/gu)).toBeNull();
  // One for the margin's section and its parent, two in the list, one in the
  // row, one in the note.
  expect(aiMarks(view.container)).toBe(5);
});

test("a generated parent carries its own mark above a heading the court printed", () => {
  const { root } = mount({ first: -400, second: -20 }, 300, {
    ...nestedOutline,
    items: [
      { ...heading("first"), ai: { label: "AI" } },
      { ...heading("second"), level: 1 },
    ],
  });
  expect(aiMarks(root)).toBe(1);
  const mark = root.querySelector('[data-slot="heading-ai-mark"]');
  expect(mark?.parentElement?.textContent).toContain("Section first (AI)");
});

test("the hint of a cut parent heading names its author", async () => {
  const { root } = mount({ first: -400, second: -20 }, 300, nestedOutline);
  const parent =
    [...root.querySelectorAll('[data-slot="truncated-text"]')]
      .filter((element) => element instanceof HTMLElement)
      .find(({ textContent }) => textContent === "Section first") ??
    panic("Missing parent heading");
  Object.defineProperties(parent, {
    clientWidth: { configurable: true, value: 40 },
    scrollWidth: { configurable: true, value: 200 },
  });
  act(() => parent.focus());
  await waitFor(() =>
    expect(
      root.ownerDocument.querySelector('[data-slot="tooltip-popup"]')
        ?.textContent,
    ).toContain("Section first (AI)"),
  );
});

test("the rail, the top row and the margin follow one reading of the text", async () => {
  const { container, offsets } = reader({ first: -400, second: 400 }, 300);
  const listen = spyOn(container, "addEventListener");
  const view = render(
    <Providers>
      <header>
        <ChromeHeaderSectionSlot />
      </header>
      <ReaderSectionProvider
        content={container}
        outline={outline}
        viewport={container}
      >
        <HeaderCurrentSection />
        <CurrentSection />
        <ReaderSectionRail
          items={outline.items}
          labels={{ collapse: String, expand: String }}
          onJump={() => undefined}
          resolvePct={(id) => (id === "first" ? 10 : 60)}
          scrollContainerRef={{ current: container }}
        />
      </ReaderSectionProvider>
    </Providers>,
  );
  const activeTick = () =>
    view.container
      .querySelector('[data-outline-ticks] [aria-current="true"]')
      ?.getAttribute("aria-label");
  expect(activeTick()).toBe("Section first");
  expect(listen.mock.calls.filter(([type]) => type === "scroll")).toHaveLength(
    1,
  );
  offsets.second = -20;
  fireEvent.scroll(container);
  await waitFor(() => {
    expect(activeTick()).toBe("Section second (AI)");
  });
});
