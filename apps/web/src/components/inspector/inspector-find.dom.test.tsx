import type { ComponentProps, ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

GlobalRegistrator.register({ url: "http://localhost:3000/law" });

// Happy DOM has ranges but no CSS Custom Highlight API. Keep its real ranges
// so assertions exercise the text and offsets the reader would paint.
class ReaderHighlight extends Set<Range> {
  constructor(...ranges: Range[]) {
    super(ranges);
  }
}
const highlights = new Map<string, ReaderHighlight>();
const readerCss = CSS;
Object.defineProperty(readerCss, "highlights", {
  configurable: true,
  value: highlights,
});
// Happy DOM creates a new CSS object on each getter access; a browser retains
// one registry across all readers and every render.
Object.defineProperty(globalThis, "CSS", {
  configurable: true,
  value: readerCss,
});
Object.defineProperty(globalThis, "Highlight", {
  configurable: true,
  value: ReaderHighlight,
});

// Happy DOM never reports an intersection. These readers are a few
// paragraphs long, so the whole text sits on screen: every block the find
// watches is reported visible, as a browser's first observation would.
class OnScreenObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly scrollMargin = "0px";
  readonly thresholds = [0];
  private readonly callback: IntersectionObserverCallback;
  private connected = true;
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element) {
    queueMicrotask(() => {
      if (!this.connected) {
        return;
      }
      const rect = target.getBoundingClientRect();
      this.callback(
        [
          {
            boundingClientRect: rect,
            intersectionRatio: 1,
            intersectionRect: rect,
            isIntersecting: true,
            rootBounds: null,
            target,
            time: 0,
          },
        ],
        this,
      );
    });
  }
  disconnect() {
    this.connected = false;
  }
  takeRecords() {
    return [];
  }
  unobserve() {}
}
Object.defineProperty(globalThis, "IntersectionObserver", {
  configurable: true,
  value: OnScreenObserver,
});

const { Profiler, useRef } = await import("react");
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { InspectorFindBar, useInspectorFind } = await import("./inspector-find");
const { WebDecisionReader: DecisionText } =
  await import("@/components/legal-reader/web-decision-reader");
const { ScrollArea } = await import("@stll/ui/scroll-area");
const { toSafeId } = await import("@/lib/safe-id");
const { TEXT_ABSENCE_REASON, TEXT_FIELD_TYPE } =
  await import("@stll/api-contract/case-law-text-field");
const { DECISION_IDENTIFIER_TYPES } =
  await import("@stll/legal-ast/decision-identifier");
const messages = (await import("@/i18n/langs/en.json")).default;

afterEach(() => {
  cleanup();
  highlights.clear();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const readerText = {
  prefix: "Odpověd",
  suffix: "nosti",
  firstEnding: " se nelze vyhnout.",
  liabilityParagraph: "Pravidla odpovědnosti za škodu.",
  damagesParagraph: "Náhrada škody je samostatný nárok.",
};

type ReaderOptions = {
  citationQuery?: string;
  content?: ReactNode;
  enabled?: boolean;
  initialQuery?: string;
  name: string;
};
const openCitedPassageLabel = "Open cited passage";
const Reader = ({
  citationQuery,
  content,
  enabled = true,
  initialQuery,
  name,
}: ReaderOptions) => {
  const panelRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const find = useInspectorFind({
    contentRef,
    enabled,
    highlightKey: name,
    initialQuery,
    panelRef,
  });
  return (
    <section aria-label={name} ref={panelRef}>
      <InspectorFindBar find={find} />
      {citationQuery !== undefined && (
        <button
          type="button"
          onClick={() => find.openFindAtQuery(citationQuery)}
        >
          {openCitedPassageLabel}
        </button>
      )}
      <div ref={contentRef}>
        {content === undefined ? (
          <>
            <p>
              <span>{readerText.prefix}</span>
              <strong>{readerText.suffix}</strong>
              {readerText.firstEnding}
            </p>
            <p>{readerText.liabilityParagraph}</p>
            <p>{readerText.damagesParagraph}</p>
          </>
        ) : (
          content
        )}
      </div>
    </section>
  );
};

const renderReaders = (
  readers: ReaderOptions[],
  { onCommit }: { onCommit?: () => void } = {},
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = (options: ReaderOptions[]) => (
    <Profiler id="readers" onRender={() => onCommit?.()}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <WebReaderPresentationProvider>
              {options.map((reader) => (
                <Reader key={reader.name} {...reader} />
              ))}
            </WebReaderPresentationProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </Profiler>
  );
  const screen = render(view(readers));
  return {
    ...screen,
    rerenderReaders: (options: ReaderOptions[]) =>
      screen.rerender(view(options)),
  };
};

const highlightText = (name: string) =>
  [...(highlights.get(name) ?? [])].map((range) => range.toString());
const activeRange = (name: string) =>
  [...(highlights.get(`stella-inspector-find-active-${name}`) ?? [])].at(0);
const matchCounter = (current: number, total: number) =>
  messages.folio.findReplace.matchCounter
    .replace("{current}", () => String(current))
    .replace("{total}", () => String(total));

const textDecision = (overrides: { documentAst?: DocumentAst } = {}) => {
  const absent = {
    reason: TEXT_ABSENCE_REASON.NOT_PUBLISHED,
    type: TEXT_FIELD_TYPE.ABSENT,
  } as const;
  return {
    caseNumber: "1 As 1/2026",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    country: "CZE",
    court: "Test court",
    courtAbbreviation: null,
    courtTier: "other",
    documentAst: null,
    documentPending: false,
    documentReadFailed: false,
    documentUnavailable: false,
    fulltext: "Odpovědnosti za škodu se nelze vyhnout.",
    id: toSafeId<"caseLawDecision">("9b1f0f3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"),
    judges: [],
    language: "cs",
    sourceAttributionUrl: null,
    bodySource: { textSource: "host" },
    ...overrides,
    textFields: {
      abstract: absent,
      headnote: absent,
      legalSentence: absent,
      summary: absent,
    },
  } satisfies ComponentProps<typeof DecisionText>["decision"];
};

test("a rendered decision paints only CSS find ranges and Escape leaves no search marks", async () => {
  const decision = textDecision();
  const screen = renderReaders([
    {
      content: (
        <DecisionText
          surface="development"
          decision={decision}
          decisionId="decision"
        />
      ),
      initialQuery: "odpovědnost",
      name: "decision",
    },
  ]);
  await waitFor(() =>
    expect(highlightText("stella-inspector-find-decision")).toEqual([
      "Odpovědnosti",
    ]),
  );
  expect(screen.getByText(matchCounter(1, 1))).toBeTruthy();
  expect(
    screen.container.querySelector("mark, [data-reader-match-index]"),
  ).toBeNull();
  fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("searchbox") === null).toBe(true),
  );
  expect(highlights.size).toBe(0);
  expect(
    screen.container.querySelector("mark, [data-reader-match-index]"),
  ).toBeNull();
  expect(screen.getByText(decision.fulltext)).toBeTruthy();
});

test("search terms open the bar and navigate morphology matches across inline markup", async () => {
  const screen = renderReaders([
    { initialQuery: "odpovědnost", name: "decision" },
  ]);
  const input = screen.getByRole("searchbox", {
    name: messages.folio.findReplace.findText,
  });
  expect(input.getAttribute("value")).toBe("odpovědnost");
  await waitFor(() =>
    expect(screen.getByText(matchCounter(1, 2))).toBeTruthy(),
  );
  expect(highlightText("stella-inspector-find-decision")).toEqual([
    "Odpovědnosti",
    "odpovědnosti",
  ]);
  const first = activeRange("decision");
  expect(first?.startContainer.textContent).toBe("Odpověd");
  expect(first?.endContainer.textContent).toBe("nosti");
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.nextMatch }),
  );
  await waitFor(() =>
    expect(screen.getByText(matchCounter(2, 2))).toBeTruthy(),
  );
  expect(activeRange("decision")?.startContainer).not.toBe(
    first?.startContainer,
  );
  expect(activeRange("decision")?.toString()).toBe("odpovědnosti");
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.previousMatch }),
  );
  await waitFor(() =>
    expect(screen.getByText(matchCounter(1, 2))).toBeTruthy(),
  );
  expect(activeRange("decision")?.startContainer).toBe(first?.startContainer);
});

test("typing replaces search terms and Escape removes every reader highlight", async () => {
  const screen = renderReaders([
    { initialQuery: "odpovědnost", name: "statute" },
  ]);
  await waitFor(() =>
    expect(highlightText("stella-inspector-find-statute")).toHaveLength(2),
  );
  const input = screen.getByRole("searchbox", {
    name: messages.folio.findReplace.findText,
  });
  fireEvent.change(input, { target: { value: "náhrada" } });
  await waitFor(() =>
    expect(highlightText("stella-inspector-find-statute")).toEqual(["Náhrada"]),
  );
  expect(activeRange("statute")?.toString()).toBe("Náhrada");
  expect(screen.getByText(matchCounter(1, 1))).toBeTruthy();
  fireEvent.keyDown(input, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("searchbox") === null).toBe(true),
  );
  expect([...highlights.keys()]).toEqual([]);
});

test("without the Highlight API find still counts and steps, painting nothing", async () => {
  const descriptors = {
    css: Object.getOwnPropertyDescriptor(readerCss, "highlights"),
    highlight: Object.getOwnPropertyDescriptor(globalThis, "Highlight"),
  };
  Reflect.deleteProperty(readerCss, "highlights");
  Reflect.deleteProperty(globalThis, "Highlight");
  try {
    const screen = renderReaders([
      { initialQuery: "odpovědnost", name: "decision" },
    ]);
    await waitFor(() =>
      expect(screen.getByText(matchCounter(1, 2))).toBeTruthy(),
    );
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.nextMatch }),
    );
    await waitFor(() =>
      expect(screen.getByText(matchCounter(2, 2))).toBeTruthy(),
    );
    expect(highlights.size).toBe(0);
  } finally {
    if (descriptors.css !== undefined) {
      Object.defineProperty(readerCss, "highlights", descriptors.css);
    }
    if (descriptors.highlight !== undefined) {
      Object.defineProperty(globalThis, "Highlight", descriptors.highlight);
    }
  }
});

test("a typed query commits once, already counted", async () => {
  let commits = 0;
  const screen = renderReaders(
    [{ initialQuery: "odpovědnost", name: "statute" }],
    {
      onCommit: () => {
        commits += 1;
      },
    },
  );
  // Opening with search terms counts the text on the first frame.
  await waitFor(() =>
    expect(screen.getByText(matchCounter(1, 2))).toBeTruthy(),
  );
  const input = screen.getByRole("searchbox", {
    name: messages.folio.findReplace.findText,
  });

  commits = 0;
  fireEvent.change(input, { target: { value: "náhrada" } });
  expect(screen.getByText(matchCounter(1, 1))).toBeTruthy();
  expect(activeRange("statute")?.toString()).toBe("Náhrada");
  expect(commits).toBe(1);

  commits = 0;
  fireEvent.change(input, { target: { value: "nenalezeno" } });
  expect(screen.getByText(messages.common.noResults)).toBeTruthy();
  expect(highlightText("stella-inspector-find-statute")).toEqual([]);
  expect(commits).toBe(1);
});

test("closing one reader clears its highlights while the neighboring reader retains its query", async () => {
  const screen = renderReaders([
    { initialQuery: "odpovědnost", name: "decision" },
    { initialQuery: "náhrada", name: "statute" },
  ]);
  await waitFor(() => expect(highlights.size).toBe(4));
  const decision = within(screen.getByRole("region", { name: "decision" }));
  const statute = within(screen.getByRole("region", { name: "statute" }));
  fireEvent.click(
    decision.getByRole("button", { name: messages.folio.findReplace.close }),
  );
  await waitFor(() =>
    expect(decision.queryByRole("searchbox") === null).toBe(true),
  );
  expect(highlights.has("stella-inspector-find-decision")).toBe(false);
  expect(highlights.has("stella-inspector-find-active-decision")).toBe(false);
  expect(statute.getByRole("searchbox").getAttribute("value")).toBe("náhrada");
  expect(highlightText("stella-inspector-find-statute")).toEqual(["Náhrada"]);
  expect(activeRange("statute")?.toString()).toBe("Náhrada");
});

test("opening without search terms keeps the bar closed until the reader receives Find", async () => {
  const screen = renderReaders([{ name: "decision" }]);
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(highlights.size).toBe(0);
  const pane = screen.getByRole("region", { name: "decision" });
  // Happy DOM cannot lay out a visible pane. Supply the browser's visibility
  // boundary to the real find ownership registry, rather than bypassing it.
  Object.defineProperty(pane, "offsetParent", { value: document.body });
  fireEvent.keyDown(pane, { key: "f", code: "KeyF", ctrlKey: true });
  await waitFor(() => expect(screen.getByRole("searchbox")).toBeTruthy());
  expect(screen.getByRole("searchbox").getAttribute("value")).toBe("");
  expect(highlights.size).toBe(0);
});

test("a cited search passage opens a closed find bar with its query and highlights", async () => {
  const screen = renderReaders([
    { citationQuery: "odpovědnost", name: "decision" },
  ]);
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(highlights.size).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "Open cited passage" }));
  await waitFor(() =>
    expect(highlightText("stella-inspector-find-decision")).toEqual([
      "Odpovědnosti",
      "odpovědnosti",
    ]),
  );
  expect(screen.getByRole("searchbox").getAttribute("value")).toBe(
    "odpovědnost",
  );
  expect(screen.getByText(matchCounter(1, 2))).toBeTruthy();
});

test("reopening the same cited query scrolls back to its first match while Find only focuses the bar", async () => {
  const scroll = mock(() => {});
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scroll;
  try {
    const screen = renderReaders([
      { citationQuery: "odpovědnost", name: "decision" },
    ]);
    const pane = screen.getByRole("region", { name: "decision" });
    Object.defineProperty(pane, "offsetParent", { value: document.body });
    const citation = screen.getByRole("button", { name: "Open cited passage" });
    fireEvent.click(citation);
    await waitFor(() =>
      expect(screen.getByText(matchCounter(1, 2))).toBeTruthy(),
    );
    expect(scroll).toHaveBeenCalledTimes(1);
    const first = activeRange("decision");
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.nextMatch }),
    );
    expect(screen.getByText(matchCounter(2, 2))).toBeTruthy();
    fireEvent.click(citation);
    expect(screen.getByText(matchCounter(1, 2))).toBeTruthy();
    expect(activeRange("decision")?.startContainer).toBe(first?.startContainer);

    citation.focus();
    pane.dispatchEvent(new Event("wheel"));
    scroll.mockClear();
    fireEvent.keyDown(pane, { key: "f", code: "KeyF", ctrlKey: true });
    expect(document.activeElement).toBe(screen.getByRole("searchbox"));
    expect(scroll).not.toHaveBeenCalled();
    citation.focus();
    fireEvent.click(citation);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(activeRange("decision")?.startContainer).toBe(first?.startContainer);
    expect(highlightText("stella-inspector-find-decision")).toEqual([
      "Odpovědnosti",
      "odpovědnosti",
    ]);
  } finally {
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  }
});

test("repeated Escape leaves the find bar open while a single Escape closes it", async () => {
  const screen = renderReaders([
    { initialQuery: "odpovědnost", name: "decision" },
  ]);
  await waitFor(() => expect(highlights.size).toBe(2));
  const input = screen.getByRole("searchbox");
  fireEvent.keyDown(input, { key: "Escape", repeat: true });
  expect(screen.queryByRole("searchbox")).not.toBeNull();
  expect(highlights.has("stella-inspector-find-decision")).toBe(true);

  fireEvent.keyDown(input, { key: "Escape", repeat: false });
  await waitFor(() =>
    expect(screen.queryByRole("searchbox") === null).toBe(true),
  );
  expect(highlights.has("stella-inspector-find-decision")).toBe(false);
});

test("Escape inside one pane leaves its neighbor's find bar and highlights intact", async () => {
  const screen = renderReaders([
    { initialQuery: "odpovědnost", name: "decision" },
    { initialQuery: "náhrada", name: "statute" },
  ]);
  await waitFor(() => expect(highlights.size).toBe(4));
  const decision = within(screen.getByRole("region", { name: "decision" }));
  const statute = within(screen.getByRole("region", { name: "statute" }));
  fireEvent.keyDown(decision.getByRole("searchbox"), { key: "Escape" });
  await waitFor(() =>
    expect(decision.queryByRole("searchbox") === null).toBe(true),
  );
  expect(highlights.has("stella-inspector-find-decision")).toBe(false);
  expect(highlights.has("stella-inspector-find-active-decision")).toBe(false);
  expect(statute.getByRole("searchbox").getAttribute("value")).toBe("náhrada");
  expect(highlightText("stella-inspector-find-statute")).toEqual(["Náhrada"]);
  expect(activeRange("statute")?.toString()).toBe("Náhrada");
});

test("an initial search query survives while the reader waits for its text", async () => {
  const screen = renderReaders([
    {
      content: null,
      enabled: false,
      initialQuery: "odpovědnost",
      name: "decision",
    },
  ]);
  expect(highlights.size).toBe(0);
  screen.rerenderReaders([
    {
      enabled: true,
      initialQuery: "odpovědnost",
      name: "decision",
    },
  ]);
  await waitFor(() =>
    expect(highlightText("stella-inspector-find-decision")).toEqual([
      "Odpovědnosti",
      "odpovědnosti",
    ]),
  );
  expect(screen.getByRole("searchbox").getAttribute("value")).toBe(
    "odpovědnost",
  );
  expect(screen.getByText(matchCounter(1, 2))).toBeTruthy();
});

const readerAst = (blocks: DocumentAst["blocks"]) =>
  ({
    blocks,
    metadata: {
      caseNumber: "1 As 1/2026",
      court: "Test court",
      decisionDate: null,
      decisionType: "Judgment",
      ecli: null,
      keywords: [],
      statutes: [],
    },
    source: { documentId: "1", printUrl: "", system: "test", webUrl: "" },
    version: 1,
  }) satisfies DocumentAst;

test.each([
  {
    spaced: "x\u00a0y\u00a0z\u00a0q",
    plainText: "xyzq",
    query: "y",
    joins: 0,
  },
  {
    spaced: "O d ů v o d n ě n í :",
    plainText: "Odůvodnění:",
    query: "Odůvodnění",
    joins: 10,
  },
  {
    spaced: "Text x y z q text",
    plainText: "Text xyzq text",
    query: "xyzq",
    joins: 3,
  },
])(
  "find marks the drawn heading $plainText",
  async ({ spaced, plainText, query, joins }) => {
    const screen = renderReaders([
      {
        content: (
          <DecisionText
            surface="development"
            decision={textDecision({
              documentAst: readerAst([
                {
                  anchorId: "p-1",
                  id: "b1",
                  inlines: [{ text: spaced, type: "text" }],
                  level: 2,
                  plainText,
                  type: "heading",
                },
              ]),
            })}
            decisionId="decision"
          />
        ),
        initialQuery: query,
        name: "decision",
      },
    ]);
    expect(
      screen.container.querySelectorAll(
        '[data-reader-elided="letter-spacing"]',
      ),
    ).toHaveLength(joins);
    await waitFor(() =>
      expect(screen.getByText(matchCounter(1, 1))).toBeTruthy(),
    );
    const range = activeRange("decision");
    expect(range).toBeDefined();
    const drawn = range?.cloneContents();
    for (const elided of drawn?.querySelectorAll("[data-reader-elided]") ??
      []) {
      elided.remove();
    }
    expect(drawn?.textContent).toBe(query);
  },
);

test("a run-on caption still marks a find inside a caption line", async () => {
  const caption = [
    "\n",
    "ČESKÉ REPUBLIKY\t              21 Cdo 1484/2004",
    " ",
    "\n",
    "ČESKÁ REPUBLIKA ",
    " ",
    "\n",
    "ROZSUDEK",
    " ",
    "\n",
    "JMÉNEM REPUBLIKY",
  ];
  const screen = renderReaders([
    {
      content: (
        <DecisionText
          surface="development"
          decision={textDecision({
            documentAst: readerAst([
              {
                anchorId: "p-1",
                id: "b1",
                inlines: [{ text: "NEJVYŠŠÍ SOUD", type: "text" }],
                plainText: "NEJVYŠŠÍ SOUD",
                type: "paragraph",
              },
              {
                anchorId: "p-2",
                id: "b2",
                inlines: caption.map((text) => ({ text, type: "text" })),
                plainText:
                  "ČESKÉ REPUBLIKY\t 21 Cdo 1484/2004 ČESKÁ REPUBLIKA ROZSUDEK JMÉNEM REPUBLIKY",
                type: "paragraph",
              },
              {
                anchorId: "p-3",
                id: "b3",
                inlines: [
                  {
                    text: "Nejvyšší soud České republiky rozhodl takto:",
                    type: "text",
                  },
                ],
                plainText: "Nejvyšší soud České republiky rozhodl takto:",
                type: "paragraph",
              },
            ]),
          })}
          decisionId="decision"
        />
      ),
      initialQuery: "ROZSUDEK",
      name: "decision",
    },
  ]);
  await waitFor(() =>
    expect(screen.getByText(matchCounter(1, 1))).toBeTruthy(),
  );
  expect(highlightText("stella-inspector-find-decision")).toEqual(["ROZSUDEK"]);
  expect(
    activeRange("decision")?.startContainer.parentElement?.closest("h1"),
  ).toBe(screen.container.querySelector("header h1"));
});

const HARD_WRAPPED_LINES = [
  "Stěžovatel se ústavní stížností, která splňuje formální náležitosti",
  "stanovené zákonem č. 182/1993 Sb., o Ústavním soudu, domáhal zrušení",
  "v záhlaví uvedeného rozsudku, neboť podle jeho názoru jím obecné",
  "soudy porušily jeho základní právo na spravedlivý proces zaručené",
  "čl. 36 odst. 1 Listiny základních práv a svobod. Krajský soud podle",
  "stěžovatele nepřihlédl k důkazům, které navrhl, a své rozhodnutí",
  "řádně neodůvodnil, ačkoli tak byl povinen učinit podle ustanovení",
  "§ 157 odst. 2 občanského soudního řádu.",
  "Ústavní soud si vyžádal spis a vyjádření účastníků řízení. Krajský",
  "soud ve svém vyjádření uvedl, že poměry stěžovatele posoudil podle",
  "ustálené judikatury a v souladu se zákonem.",
];

test("a hard-wrapped decision finds words inside both drawn paragraphs", async () => {
  const screen = renderReaders([
    {
      content: (
        <DecisionText
          surface="development"
          decision={textDecision({
            documentAst: readerAst(
              HARD_WRAPPED_LINES.map((text, index) => ({
                anchorId: `p-${String(index)}`,
                id: `b${String(index)}`,
                inlines: [{ text, type: "text" }],
                plainText: text,
                type: "paragraph",
              })),
            ),
          })}
          decisionId="decision"
        />
      ),
      initialQuery: "Krajský",
      name: "decision",
    },
  ]);
  await waitFor(() =>
    expect(screen.getByText(matchCounter(1, 2))).toBeTruthy(),
  );
  expect(highlightText("stella-inspector-find-decision")).toEqual([
    "Krajský",
    "Krajský",
  ]);
});

/**
 * Records every move to a match. Happy DOM has no scroller around the
 * reader, so each one lands in the element's own scrollIntoView.
 */
const recordScrolls = () => {
  const scrolledTo: string[] = [];
  const own = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollIntoView",
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value(this: HTMLElement) {
      scrolledTo.push(this.textContent);
    },
  });
  const restore = () => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    if (own !== undefined) {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", own);
    }
  };
  return { restore, scrolledTo };
};

test("a query with no matches does not scroll when later text introduces a match", async () => {
  const { restore, scrolledTo } = recordScrolls();
  try {
    const screen = renderReaders([
      { initialQuery: "pozdější", name: "decision" },
    ]);
    await waitFor(() =>
      expect(screen.getByText(messages.common.noResults)).toBeTruthy(),
    );
    expect(highlightText("stella-inspector-find-decision")).toEqual([]);
    expect(scrolledTo).toEqual([]);

    const text =
      screen.getByText(readerText.damagesParagraph).parentElement ??
      panic("The reader did not render its text");
    const note = text.ownerDocument.createElement("p");
    note.textContent = "Pozdější znění přidalo shodu.";
    text.append(note);
    await act(async () => {
      await flushMicrotasks();
    });
    await waitFor(() =>
      expect(screen.getByText(matchCounter(1, 1))).toBeTruthy(),
    );
    expect(highlightText("stella-inspector-find-decision")).toEqual([
      "Pozdější",
    ]);
    expect(scrolledTo).toEqual([]);

    fireEvent.click(
      screen.getByRole("button", { name: messages.common.nextMatch }),
    );
    await waitFor(() => expect(scrolledTo).toHaveLength(1));
    expect(scrolledTo.at(0)).toBe(note.textContent);
  } finally {
    restore();
  }
});

test("Next and Previous take the reader back to a lone match, while repaints leave the view alone", async () => {
  const { restore, scrolledTo } = recordScrolls();
  try {
    const screen = renderReaders([
      { initialQuery: "samostatný", name: "decision" },
    ]);
    await waitFor(() =>
      expect(screen.getByText(matchCounter(1, 1))).toBeTruthy(),
    );
    await waitFor(() => expect(scrolledTo).toHaveLength(1));

    // The text changing under the open bar repaints the marks only.
    const text =
      screen.getByText(readerText.damagesParagraph).parentElement ??
      panic("The reader did not render its text");
    const note = text.ownerDocument.createElement("p");
    note.textContent = "Poznámka pod textem.";
    text.append(note);
    await act(async () => {
      await flushMicrotasks();
    });
    expect(scrolledTo).toHaveLength(1);

    // The reader has scrolled away; each explicit step returns to the match,
    // though it stays the first of one.
    for (const name of [
      messages.common.nextMatch,
      messages.common.previousMatch,
    ]) {
      const before = scrolledTo.length;
      fireEvent.click(screen.getByRole("button", { name }));
      await waitFor(() => expect(scrolledTo).toHaveLength(before + 1));
      expect(scrolledTo.at(-1)).toBe(readerText.damagesParagraph);
      expect(screen.getByText(matchCounter(1, 1))).toBeTruthy();
    }
  } finally {
    restore();
  }
});

test("removing the active match from the text moves the active mark but not the view", async () => {
  const { restore, scrolledTo } = recordScrolls();
  try {
    const screen = renderReaders([
      { initialQuery: "odpovědnost", name: "decision" },
    ]);
    await waitFor(() =>
      expect(screen.getByText(matchCounter(1, 2))).toBeTruthy(),
    );
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.nextMatch }),
    );
    await waitFor(() =>
      expect(screen.getByText(matchCounter(2, 2))).toBeTruthy(),
    );
    expect(scrolledTo.at(-1)).toBe(readerText.liabilityParagraph);
    const scrolls = scrolledTo.length;

    // A toggle in the text takes the paragraph with the active match away;
    // the remaining match becomes active where it already is on screen.
    screen.getByText(readerText.liabilityParagraph).remove();
    await waitFor(() =>
      expect(screen.getByText(matchCounter(1, 1))).toBeTruthy(),
    );
    await act(async () => {
      await flushMicrotasks();
    });
    expect(activeRange("decision")?.toString()).toBe("Odpovědnosti");
    expect(scrolledTo).toHaveLength(scrolls);

    // Asking for the next match still takes the reader there.
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.nextMatch }),
    );
    await waitFor(() => expect(scrolledTo).toHaveLength(scrolls + 1));
  } finally {
    restore();
  }
});

const TABLE_MATCH = "19 000";
const DecisionWithTable = () => (
  <DecisionText
    surface="development"
    decision={textDecision({
      documentAst: readerAst([
        {
          anchorId: "t-1",
          id: "b1",
          plainText: `Celkem ${TABLE_MATCH}`,
          rows: [
            ["Celkem", TABLE_MATCH].map((text) => ({
              inlines: [{ text, type: "text" }],
              plainText: text,
            })),
          ],
          type: "table",
        },
      ]),
    })}
    decisionId="decision"
  />
);

/** Happy DOM draws nothing, and a match without a box is never scrolled to. */
const placeMatch = (rect: DOMRect) => {
  const own = Object.getOwnPropertyDescriptor(
    Range.prototype,
    "getClientRects",
  );
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [rect],
  });
  return () => {
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    if (own !== undefined) {
      Object.defineProperty(Range.prototype, "getClientRects", own);
    }
  };
};

test("a match in a table moves a page that scrolls as a whole", async () => {
  const { restore, scrolledTo } = recordScrolls();
  const unplaceMatch = placeMatch(new DOMRect(0, 900, 40, 20));
  try {
    renderReaders([
      {
        content: <DecisionWithTable />,
        initialQuery: TABLE_MATCH,
        name: "decision",
      },
    ]);
    await waitFor(() => expect(scrolledTo).toEqual([TABLE_MATCH]));
  } finally {
    unplaceMatch();
    restore();
  }
});

for (const { around, name } of [
  {
    around: (content: ReactNode) => (
      <ScrollArea axis="vertical" data-testid="reader">
        {content}
      </ScrollArea>
    ),
    name: "an inspector pane",
  },
  {
    around: (content: ReactNode) => (
      <div data-testid="reader" style={{ overflowY: "auto" }}>
        {content}
      </div>
    ),
    name: "a reading page",
  },
]) {
  test(`a match in a table moves the table and ${name}, and nothing around them`, async () => {
    const { restore, scrolledTo } = recordScrolls();
    // 500 px past the left edge of the table's box, 900 px down the reader.
    const unplaceMatch = placeMatch(new DOMRect(500, 900, 40, 20));
    const moves: { box: string; options: unknown }[] = [];
    const scrollTo = spyOn(Element.prototype, "scrollTo").mockImplementation(
      function (this: Element, options: unknown) {
        moves.push({
          box: this.closest("[data-reader-table]") ? "table" : "reader",
          options,
        });
      },
    );
    try {
      renderReaders([
        {
          content: around(<DecisionWithTable />),
          initialQuery: TABLE_MATCH,
          name: "decision",
        },
      ]);
      await waitFor(() =>
        expect(moves).toEqual([
          { box: "table", options: { behavior: "smooth", left: 520 } },
          { box: "reader", options: { behavior: "smooth", top: 910 } },
        ]),
      );
      expect(scrolledTo).toEqual([]);
    } finally {
      scrollTo.mockRestore();
      unplaceMatch();
      restore();
    }
  });
}
