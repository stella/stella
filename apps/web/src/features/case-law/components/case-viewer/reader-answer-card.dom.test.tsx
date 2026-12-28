import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import type {
  ReaderAnswer,
  ReaderAnswerCitation,
} from "@stll/api-contract/reader-answers";
import type { Block } from "@stll/legal-ast/document-ast";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { MarginItem } from "@/components/legal-reader/margin-notes";
import type { AnchoredNote } from "@/components/legal-reader/margin-notes.logic";
import type { DecisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register();
const { cleanup, render, renderHook, fireEvent, act, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const {
  ReaderAnswerCard,
  readerAnswerCopyTextOf,
  readerAnswerShownMessages,
  useReaderAnswerCitationWordsFormat,
} = await import("./reader-answer-card");
// Load the real lazy renderer before assertions use its parsed Markdown.
await import("@/components/ai-elements/message-response");
const { readerCitationView, resolveReaderAnswerCitation } =
  await import("./reader-answer-citation.logic");
const messages = (await import("@/i18n/langs/en.json")).default;
const arabicMessages = (await import("@/i18n/langs/ar.json")).default;
const observers: IntersectionObserverCallback[] = [];
let initialVisibility: "manual" | "visible" = "manual";
const originalObserver = globalThis.IntersectionObserver;
class VisibilityObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly scrollMargin = "0px";
  readonly thresholds = [0];
  private readonly callback: IntersectionObserverCallback;
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    observers.push(callback);
  }
  observe(target: Element) {
    if (initialVisibility === "manual") {
      return;
    }
    queueMicrotask(() => {
      const bounds = target.getBoundingClientRect();
      this.callback(
        [
          {
            target,
            isIntersecting: true,
            intersectionRatio: 1,
            time: 0,
            boundingClientRect: bounds,
            intersectionRect: bounds,
            rootBounds: null,
          },
        ],
        this,
      );
    });
  }
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
globalThis.IntersectionObserver = VisibilityObserver;
afterEach(() => {
  cleanup();
  observers.length = 0;
  initialVisibility = "manual";
});
afterAll(async () => {
  globalThis.IntersectionObserver = originalObserver;
  await unregisterDomEnvironment();
});
const answer = {
  id: toSafeId<"legalReaderAnswer">("00000000-0000-4000-8000-000000000001"),
  decisionId: toSafeId<"caseLawDecision">(
    "00000000-0000-4000-8000-000000000002",
  ),
  authorId: toSafeId<"user">("00000000-0000-4000-8000-000000000003"),
  mine: true,
  kind: "explain",
  visibility: "private",
  anchor: {
    spans: [
      {
        paragraphId: "p-2",
        quote: "Selected words",
        startOffset: 0,
        endOffset: 14,
      },
    ],
  },
  messages: [
    {
      id: toSafeId<"legalReaderAnswerMessage">(
        "00000000-0000-4000-8000-000000000004",
      ),
      role: "assistant",
      content: "An explanation.",
      citations: [
        {
          decisionId: toSafeId<"caseLawDecision">(
            "00000000-0000-4000-8000-000000000002",
          ),
          paragraphId: "p-5",
        },
        {
          decisionId: toSafeId<"caseLawDecision">(
            "00000000-0000-4000-8000-000000000005",
          ),
          paragraphId: "p-6",
        },
      ],
      model: "model",
      usage: null,
      status: "complete",
      errorCode: null,
      invalidCitationCount: 0,
      createdAt: "2026-10-10",
      updatedAt: "2026-10-10",
    },
  ],
  createdAt: "2026-10-10",
  updatedAt: "2026-10-10",
} satisfies ReaderAnswer;
const openBlocks = [
  {
    id: "five",
    anchorId: "p-5",
    type: "paragraph",
    number: 5,
    inlines: [],
    plainText: "The applicant was not heard before the order was made.",
  },
] satisfies Block[];
const citedDecision = {
  decisionId: "00000000-0000-4000-8000-000000000005",
  court: "Synthetic Supreme Court",
  courtShortCode: "SYN",
  caseNumber: "SYN 12/2026",
  decisionDate: "2026-01-12",
  readerUrl: "/law/cze/cases/synthetic-supreme-court/synthetic-decision",
  originalUrl: null,
} satisfies DecisionCitationMetadata;
const citedBlocks = [
  {
    id: "six",
    anchorId: "p-6",
    type: "paragraph",
    number: 6,
    inlines: [],
    plainText: "A hearing is required before an order of that kind.",
  },
] satisfies Block[];
const citationTarget = (citation: ReaderAnswerCitation) =>
  resolveReaderAnswerCitation({
    citation,
    decisionId: answer.decisionId,
    view: readerCitationView({ primary: openBlocks, editions: [] }),
    formatNumber: String,
    readCitedDecision: () => ({
      type: "loaded",
      decision: citedDecision,
      view: readerCitationView({
        primary: openBlocks,
        editions: [{ sourceRowId: "second", blocks: citedBlocks }],
      }),
    }),
  });
const mount = (
  overrides: Partial<Parameters<typeof ReaderAnswerCard>[0]> = {},
  locale = "en",
) => {
  const handlers = {
    onFollowUp: mock((_question: string) => {}),
    onRegenerate: mock(() => undefined),
    onDelete: mock(async () => "done" as const),
    onVisibility: mock((_visibility: ReaderAnswer["visibility"]) => undefined),
    onCitation: mock((_citation: ReaderAnswerCitation) => undefined),
    onOpen: mock(() => undefined),
  };
  const props = {
    answer,
    generationMode: "enabled" as const,
    ...handlers,
    active: false,
    openRevision: 0,
    citationTarget,
    language: "en",
    paragraphNumbers: new Map<string, number>(),
    busy: false,
    ...overrides,
  };
  const tree = (updated: Parameters<typeof ReaderAnswerCard>[0] = props) => (
    <IntlProvider
      locale={locale}
      messages={locale === "ar" ? arabicMessages : messages}
      timeZone="UTC"
    >
      <FormattingProvider locale={locale} timeZone="UTC">
        <WebReaderPresentationProvider>
          <ReaderAnswerCard {...updated} />
        </WebReaderPresentationProvider>
      </FormattingProvider>
    </IntlProvider>
  );
  return { ...render(tree()), handlers, tree, props };
};

test("citations preserve both decision and paragraph identity and each action calls its owner", async () => {
  const { container, findByRole, getByRole, queryByRole, handlers } = mount();
  expect(
    [...container.querySelectorAll<HTMLElement>("[data-citation-kind]")].map(
      (chip) => chip.dataset["citationKind"],
    ),
  ).toEqual(["paragraph", "decision"]);
  await waitFor(() =>
    expect(container.querySelector("p")?.textContent).toBe("An explanation."),
  );
  fireEvent.click(getByRole("button", { name: "Paragraph 5" }));
  const decisionChip = getByRole("link", {
    name: "Synthetic Supreme Court, SYN 12/2026, Jan 12, 2026, paragraph 6",
  });
  expect(decisionChip.getAttribute("href")).toBe(
    `${citedDecision.readerUrl}#p-6`,
  );
  await act(async () => {
    fireEvent.focus(decisionChip);
  });
  fireEvent.click(
    await findByRole("button", { name: messages.common.openInSidePanel }),
  );
  const message = answer.messages.at(0);
  if (message === undefined) {
    throw new Error("Expected fixture assistant message");
  }
  expect(handlers.onCitation.mock.calls).toEqual(
    message.citations.map(
      (citation) => [citation] satisfies [ReaderAnswerCitation],
    ),
  );
  fireEvent.click(getByRole("button", { name: "Regenerate answer" }));
  // Delete is not a peer of Copy: it waits in the overflow menu.
  expect(queryByRole("button", { name: "Delete" })).toBeNull();
  fireEvent.click(getByRole("button", { name: messages.common.actions }));
  fireEvent.click(await findByRole("menuitem", { name: "Delete" }));
  await findByRole("alertdialog", { name: messages.readerAnswers.deleteTitle });
  expect(handlers.onDelete).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(
      getByRole("button", { name: messages.readerAnswers.delete }),
    );
  });
  fireEvent.click(
    getByRole("button", {
      name: messages.readerAnswers.share,
    }),
  );
  expect(handlers.onRegenerate).toHaveBeenCalledTimes(1);
  expect(handlers.onDelete).toHaveBeenCalledTimes(1);
  expect(handlers.onVisibility).toHaveBeenCalledWith("shared");
});

const withAssistantContent = (content: string): ReaderAnswer => ({
  ...answer,
  messages: answer.messages.map((message) => ({ ...message, content })),
});

test("Copy gives the answer as the card shows it, citations in words", () => {
  const anchor = answer.messages.at(0)?.citations.at(0);
  const cited = answer.messages.at(0)?.citations.at(1);
  if (anchor === undefined || cited === undefined) {
    throw new Error("Expected two fixture citations");
  }
  const copied = readerAnswerCopyTextOf(
    withAssistantContent(
      `**The holding** rests on [[${anchor.decisionId}#${anchor.paragraphId}]].\n\nThe SYN in SYN 12/2026 [[${cited.decisionId}#${cited.paragraphId}]] agreed; see also [[${cited.decisionId}#${cited.paragraphId}]].`,
    ).messages,
    citationTarget,
    {
      paragraphMark: (paragraph) =>
        messages.caseLaw.citation.paragraphMark.replace(
          "{paragraph}",
          () => paragraph,
        ),
      formatNumber: String,
    },
  );
  // No marker and no Markdown reach the clipboard; each citation reads as
  // its chip does, and the case the prose names is not said twice.
  expect(copied).not.toContain("[[");
  expect(copied).not.toContain("**");
  expect(copied).toMatch(
    /^The holding rests on \[5\]\.\n\nThe SYN in SYN 12\/2026 ¶\s6 agreed; see also SYN SYN 12\/2026 ¶\s6\.$/u,
  );
});

test("Copy reads each citation as the card draws it", async () => {
  const cited = answer.messages.at(0)?.citations.at(1);
  if (cited === undefined) {
    throw new Error("Expected a cited decision in the fixture");
  }
  const marker = `[[${cited.decisionId}#${cited.paragraphId}]]`;
  // The court named once in the sentence holds for both of its citations.
  const content = `Podle Synthetic Supreme Court ${marker} a také ${marker}.`;
  const view = mount({ answer: withAssistantContent(content) });
  await waitFor(() =>
    expect(
      view.queryAllByRole("link", {
        name: "Synthetic Supreme Court, SYN 12/2026, Jan 12, 2026, paragraph 6",
      }).length,
    ).toBe(2),
  );
  const copied = readerAnswerCopyTextOf(
    withAssistantContent(content).messages,
    citationTarget,
    {
      paragraphMark: (paragraph) =>
        messages.caseLaw.citation.paragraphMark.replace(
          "{paragraph}",
          () => paragraph,
        ),
      formatNumber: String,
    },
  );
  expect(copied).toMatch(
    /^Podle Synthetic Supreme Court SYN 12\/2026 ¶\s6 a také SYN 12\/2026 ¶\s6\.$/u,
  );
  // Spacing aside, the card shows the same characters.
  const shown = view.container.querySelector("p")?.textContent ?? "";
  expect(shown.replaceAll(/\s/gu, "")).toBe(copied.replaceAll(/\s/gu, ""));
});

test("the card's Copy words a paragraph through the locale's messages and numbers", () => {
  const cited = answer.messages.at(0)?.citations.at(1);
  if (cited === undefined) {
    throw new Error("Expected a cited decision in the fixture");
  }
  const { result } = renderHook(useReaderAnswerCitationWordsFormat, {
    wrapper: ({ children }) => (
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          {children}
        </FormattingProvider>
      </IntlProvider>
    ),
  });
  expect(
    readerAnswerCopyTextOf(
      withAssistantContent(
        `**Agreed** in [[${cited.decisionId}#${cited.paragraphId}]].`,
      ).messages,
      citationTarget,
      result.current,
    ),
  ).toMatch(/^Agreed in SYN SYN 12\/2026 ¶\s6\.$/u);
});

test("a citation the open text cannot show leaves no space before the next word", () => {
  const missing = {
    decisionId: answer.decisionId,
    paragraphId: "p-missing",
  } satisfies ReaderAnswerCitation;
  const view = mount({
    answer: {
      ...answer,
      messages: answer.messages.map((message) => ({
        ...message,
        content: `Soud uvedl [[${missing.decisionId}#${missing.paragraphId}]], že nelze.`,
        citations: [missing],
      })),
    },
  });
  expect(view.container.textContent).toContain("Soud uvedl, že nelze.");
});

test("a cited paragraph reads as its number and the collapsed preview as plain words", async () => {
  const anchor = answer.messages.at(0)?.citations.at(0);
  if (anchor === undefined) {
    throw new Error("Expected a fixture citation");
  }
  const view = mount({
    answer: withAssistantContent(
      `**The holding** rests on [[${anchor.decisionId}#${anchor.paragraphId}]].`,
    ),
  });
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Paragraph 5" })).toBeTruthy(),
  );
  expect(view.container.textContent).toContain("rests on");
  // Collapsed, the preview is the answer's words: no Markdown, no anchor.
  fireEvent.click(view.getByRole("button", { name: "Minimise answer" }));
  const preview = view.getByRole("button", { name: /The holding/u });
  expect(preview.textContent).toBe("The holding rests on.");
});

test("the punctuation after a chip stays on the chip's line", async () => {
  const anchor = answer.messages.at(0)?.citations.at(0);
  const cited = answer.messages.at(0)?.citations.at(1);
  if (anchor === undefined || cited === undefined) {
    throw new Error("Expected two fixture citations");
  }
  const view = mount({
    answer: withAssistantContent(
      `Kontrola pomáhá [[${anchor.decisionId}#${anchor.paragraphId}]]. Viz ( [[${cited.decisionId}#${cited.paragraphId}]]), dále.`,
    ),
  });
  const chip = await view.findByRole("button", { name: "Paragraph 5" });
  // A chip is an atomic box: a browser breaks a line after it even before a
  // full stop, so the stop is drawn inside one unbreakable run with it.
  const bound = chip.closest(".whitespace-nowrap");
  expect(bound?.textContent).toBe("[5].");
  const link = view.getByRole("link", {
    name: "Synthetic Supreme Court, SYN 12/2026, Jan 12, 2026, paragraph 6",
  });
  expect(link.closest(".whitespace-nowrap")?.textContent).toMatch(/\),$/u);
  // The words read as written, the bracket still tight around its citation.
  const text = view.container.querySelector("p")?.textContent ?? "";
  expect(text).toStartWith("Kontrola pomáhá [5]. Viz (");
  expect(text).not.toContain("( ");
  expect(text).toEndWith("), dále.");
});

test("a Czech quote closed on a chip keeps its closing mark on the chip's line", async () => {
  const anchor = answer.messages.at(0)?.citations.at(0);
  if (anchor === undefined) {
    throw new Error("Expected a fixture citation");
  }
  const view = mount({
    answer: withAssistantContent(
      `Soud uvedl „kontrola pomáhá [[${anchor.decisionId}#${anchor.paragraphId}]]“.`,
    ),
  });
  const chip = await view.findByRole("button", { name: "Paragraph 5" });
  expect(chip.closest(".whitespace-nowrap")?.textContent).toBe("[5]“.");
});

test("a stored answer that names paragraphs by their anchors reads their printed numbers", async () => {
  const stored = withAssistantContent(
    "Co říká vybraná pasáž (odst. n10). Úvaha v n10 navazuje na n25 a `n10` zůstává.",
  );
  const paragraphNumbers = new Map([
    ["n10", 10],
    ["n25", 25],
  ]);
  const view = mount({ answer: stored, paragraphNumbers });
  await waitFor(() =>
    expect(view.container.querySelector("p")?.textContent).toBe(
      "Co říká vybraná pasáž (odst. 10). Úvaha v 10 navazuje na 25 a n10 zůstává.",
    ),
  );
  // Copy and the collapsed preview read the same words; the stored text,
  // which the model reads on a follow-up, is not rewritten.
  const shown = readerAnswerShownMessages({
    answer: stored,
    paragraphNumbers,
    explainTurn: messages.readerAnswers.explainTurn,
  });
  expect(
    readerAnswerCopyTextOf(shown, citationTarget, {
      paragraphMark: String,
      formatNumber: String,
    }),
  ).toStartWith(
    "Co říká vybraná pasáž (odst. 10). Úvaha v 10 navazuje na 25 a ",
  );
  expect(stored.messages.at(0)?.content).toContain("odst. n10");
  fireEvent.click(view.getByRole("button", { name: "Minimise answer" }));
  expect(
    view.getByRole("button", { name: /Co říká/u }).textContent,
  ).toStartWith("Co říká vybraná pasáž (odst. 10).");
});

test("an anchor the reader typed or another decision uses stays as written", () => {
  const otherDecision = toSafeId<"caseLawDecision">(
    "00000000-0000-4000-8000-000000000005",
  );
  const first = answer.messages.at(0);
  if (first === undefined) {
    throw new Error("Expected a fixture message");
  }
  const shown = readerAnswerShownMessages({
    answer: {
      ...answer,
      kind: "ask",
      messages: [
        {
          ...first,
          id: toSafeId<"legalReaderAnswerMessage">(
            "00000000-0000-4000-8000-000000000010",
          ),
          role: "user",
          content: "Co znamená n10?",
          citations: [],
        },
        { ...first, content: "Odstavec n10 a n25.", citations: [] },
        {
          ...first,
          id: toSafeId<"legalReaderAnswerMessage">(
            "00000000-0000-4000-8000-000000000011",
          ),
          content: `Jinde n7 [[${otherDecision}#n7]].`,
          citations: [{ decisionId: otherDecision, paragraphId: "n7" }],
        },
        {
          ...first,
          id: toSafeId<"legalReaderAnswerMessage">(
            "00000000-0000-4000-8000-000000000013",
          ),
          content: `Také n7 [[${otherDecision}#n7]] a n25.`,
          citations: [],
        },
        {
          ...first,
          id: toSafeId<"legalReaderAnswerMessage">(
            "00000000-0000-4000-8000-000000000014",
          ),
          status: "streaming",
          content: "Dále n25 a n1",
          citations: [],
        },
      ],
    },
    paragraphNumbers: new Map([
      ["n1", 1],
      ["n7", 7],
      ["n10", 10],
      ["n25", 25],
    ]),
    explainTurn: messages.readerAnswers.explainTurn,
  });
  expect(shown.map(({ content }) => content)).toEqual([
    // An ask answer's question is the reader's own words.
    "Co znamená n10?",
    // The reader wrote n10 themselves; n25 they did not.
    "Odstavec n10 a 25.",
    // n7 is also a paragraph of the decision this message cites.
    `Jinde n7 [[${otherDecision}#n7]].`,
    // The marker says so even where the stored citation list does not.
    `Také n7 [[${otherDecision}#n7]] a 25.`,
    // Unfinished prose reads as streamed ("n1" may be the start of "n10");
    // the finished message arrives named by the API.
    "Dále n25 a n1",
  ]);
});

test("a follow-up to an explain answer whose opening turn is not loaded yet stays the reader's words", () => {
  const first = answer.messages.at(0);
  if (first === undefined) {
    throw new Error("Expected a fixture message");
  }
  const shown = readerAnswerShownMessages({
    answer: {
      ...answer,
      messages: [
        first,
        {
          ...first,
          id: toSafeId<"legalReaderAnswerMessage">(
            "00000000-0000-4000-8000-000000000015",
          ),
          role: "user",
          content: "A co odst. 6?",
          citations: [],
        },
      ],
    },
    paragraphNumbers: new Map(),
    explainTurn: messages.readerAnswers.explainTurn,
  });
  expect(shown.at(1)?.content).toBe("A co odst. 6?");
});

test("an explain answer's opening request reads in the reader's language", () => {
  const first = answer.messages.at(0);
  if (first === undefined) {
    throw new Error("Expected a fixture message");
  }
  const explained = {
    ...answer,
    messages: [
      {
        ...first,
        id: toSafeId<"legalReaderAnswerMessage">(
          "00000000-0000-4000-8000-000000000012",
        ),
        role: "user",
        content: "Explain the selected passage.",
        citations: [],
      },
      first,
    ],
  } satisfies ReaderAnswer;
  const view = mount({ answer: explained }, "ar");
  expect(view.container.textContent).toContain(
    arabicMessages.readerAnswers.explainTurn,
  );
  expect(view.container.textContent).not.toContain(
    "Explain the selected passage.",
  );
});

test("prose that already names a cited decision becomes its one link", async () => {
  const cited = answer.messages.at(0)?.citations.at(1);
  if (cited === undefined) {
    throw new Error("Expected a fixture citation");
  }
  const view = mount({
    answer: withAssistantContent(
      `The SYN in SYN 12/2026 [[${cited.decisionId}#${cited.paragraphId}]] agreed.`,
    ),
  });
  const link = await view.findByRole("link", {
    name: "Synthetic Supreme Court, SYN 12/2026, Jan 12, 2026, paragraph 6",
  });
  // The case number is said once, and it is the link.
  expect(view.container.textContent.match(/SYN 12\/2026/gu)).toHaveLength(1);
  expect(link.textContent).toContain("SYN 12/2026");
  expect(view.container.textContent).toContain("agreed.");
});

test("the link takes the space before its marker along", async () => {
  const cited = answer.messages.at(0)?.citations.at(1);
  if (cited === undefined) {
    throw new Error("Expected a fixture citation");
  }
  const view = mount({
    answer: withAssistantContent(
      `Stejně rozhodl soud ve věci SYN 12/2026 [[${cited.decisionId}#${cited.paragraphId}]], kde zdůraznil dobrou víru.`,
    ),
  });
  const link = await view.findByRole("link", {
    name: "Synthetic Supreme Court, SYN 12/2026, Jan 12, 2026, paragraph 6",
  });
  expect(link.textContent).toContain("SYN 12/2026");
  // The comma follows the link's paragraph pinpoint, with no space before it.
  expect(view.container.textContent).toMatch(/¶\s6, kde zdůraznil/u);
  expect(view.container.textContent).not.toMatch(/\s,/u);
});

test("a case number closed by a full stop is still its one link", async () => {
  const cited = answer.messages.at(0)?.citations.at(1);
  if (cited === undefined) {
    throw new Error("Expected a fixture citation");
  }
  const view = mount({
    answer: withAssistantContent(
      `The SYN held so in SYN 12/2026. [[${cited.decisionId}#${cited.paragraphId}]]`,
    ),
  });
  const link = await view.findByRole("link", {
    name: "Synthetic Supreme Court, SYN 12/2026, Jan 12, 2026, paragraph 6",
  });
  expect(view.container.textContent.match(/SYN 12\/2026/gu)).toHaveLength(1);
  expect(link.textContent).toContain("SYN 12/2026");
});

test("a case named earlier in the run stays prose and the link sits at the marker", async () => {
  const cited = answer.messages.at(0)?.citations.at(1);
  if (cited === undefined) {
    throw new Error("Expected a fixture citation");
  }
  const view = mount({
    answer: withAssistantContent(
      `As held in SYN 12/2026. The court later narrowed this [[${cited.decisionId}#${cited.paragraphId}]].`,
    ),
  });
  const link = await view.findByRole("link", {
    name: "Synthetic Supreme Court, SYN 12/2026, Jan 12, 2026, paragraph 6",
  });
  expect(view.container.textContent).toContain(
    "As held in SYN 12/2026. The court later narrowed this",
  );
  const walker = view.container.ownerDocument.createTreeWalker(
    view.container,
    NodeFilter.SHOW_TEXT,
  );
  let cue: Node | null = walker.nextNode();
  while (cue !== null && !cue.textContent?.includes("narrowed this")) {
    cue = walker.nextNode();
  }
  if (cue === null) {
    throw new Error("Expected the citing words");
  }
  // The link follows the words that cite it, not the earlier sentence.
  expect(cue.compareDocumentPosition(link)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
});

test("the collapsed preview keeps the answer's own spaces before punctuation", () => {
  const anchor = answer.messages.at(0)?.citations.at(0);
  if (anchor === undefined) {
    throw new Error("Expected a fixture citation");
  }
  const view = mount({
    answer: withAssistantContent(
      `Pourquoi ? Attendu que [[${anchor.decisionId}#${anchor.paragraphId}]] : oui.`,
    ),
  });
  fireEvent.click(view.getByRole("button", { name: "Minimise answer" }));
  expect(view.getByRole("button", { name: /Pourquoi/u }).textContent).toBe(
    "Pourquoi ? Attendu que : oui.",
  );
});

test("compact follow-up sends trimmed text once and clears the composer", () => {
  const { getByRole, handlers } = mount();
  const composer = getByRole("textbox", { name: "Ask a follow-up" });
  fireEvent.change(composer, { target: { value: "  Why?  " } });
  fireEvent.keyDown(composer, { key: "Enter", shiftKey: false });
  expect(handlers.onFollowUp).toHaveBeenCalledWith("Why?");
  expect(composer.getAttribute("value") ?? composer.textContent).toBe("");
  fireEvent.click(getByRole("button", { name: "Send follow-up" }));
  expect(handlers.onFollowUp).toHaveBeenCalledTimes(1);
});

test("IME confirmation does not send a follow-up until composition ends", () => {
  const { getByRole, handlers } = mount();
  const composer = getByRole("textbox", { name: "Ask a follow-up" });
  fireEvent.change(composer, { target: { value: "为什么？" } });
  fireEvent.compositionStart(composer);
  fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
  expect(handlers.onFollowUp).toHaveBeenCalledTimes(0);
  fireEvent.compositionEnd(composer);
  fireEvent.keyDown(composer, { key: "Enter", isComposing: false });
  expect(handlers.onFollowUp).toHaveBeenCalledTimes(1);
  expect(handlers.onFollowUp).toHaveBeenCalledWith("为什么？");
});

test("IME confirmation does not send a margin comment until composition ends", async () => {
  const { MarginNotes } =
    await import("@/components/legal-reader/margin-notes");
  const onSubmit = mock(
    async (_body: string, _visibility: "private" | "shared") =>
      Result.ok(undefined),
  );
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <MarginNotes
        placement="inline"
        items={[
          {
            kind: "composer",
            id: "comment-composer",
            startAnchorId: "p-2",
            targetType: "decision",
            onSubmit,
            onClose: () => undefined,
          },
        ]}
      />
    </IntlProvider>,
  );
  const composer = view.getByRole("textbox", { name: messages.folio.comment });
  fireEvent.change(composer, { target: { value: "Příliš žluťoučký" } });
  fireEvent.compositionStart(composer);
  fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
  expect(onSubmit).toHaveBeenCalledTimes(0);
  fireEvent.compositionEnd(composer);
  await act(async () => {
    fireEvent.keyDown(composer, { key: "Enter", isComposing: false });
  });
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit).toHaveBeenCalledWith("Příliš žluťoučký", "private");
});

test("an offscreen card minimises and its preview reopens the thread", () => {
  const { getByRole, queryByRole, handlers, container } = mount();
  const callback = observers.at(0);
  const node = container.querySelector("section");
  if (callback === undefined || node === null) {
    throw new Error("Expected observed card");
  }
  const bounds = node.getBoundingClientRect();
  const observer = new VisibilityObserver(() => undefined);
  act(() =>
    callback(
      [
        {
          target: node,
          isIntersecting: false,
          intersectionRatio: 0,
          time: 0,
          boundingClientRect: bounds,
          intersectionRect: bounds,
          rootBounds: null,
        },
      ],
      observer,
    ),
  );
  expect(queryByRole("textbox")).toBeNull();
  fireEvent.click(getByRole("button", { name: "An explanation." }));
  expect(getByRole("textbox")).toBeDefined();
  expect(handlers.onOpen).toHaveBeenCalledTimes(1);
});

test("revealing an already visible card still lets it minimise when the reader scrolls away", async () => {
  initialVisibility = "visible";
  const { container, queryByRole } = mount({ active: true, openRevision: 1 });
  const node = container.querySelector("section");
  const callback = observers.at(0);
  if (node === null || callback === undefined) {
    throw new TypeError("Visible answer must be observed");
  }
  const scroll = mock(() => undefined);
  node.scrollIntoView = scroll;
  await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
  await act(async () => {
    await Promise.resolve();
  });
  const bounds = node.getBoundingClientRect();
  act(() =>
    callback(
      [
        {
          target: node,
          isIntersecting: false,
          intersectionRatio: 0,
          time: 0,
          boundingClientRect: bounds,
          intersectionRect: bounds,
          rootBounds: null,
        },
      ],
      new VisibilityObserver(() => undefined),
    ),
  );
  expect(queryByRole("textbox")).toBeNull();
});

test("streaming and failed partial replies remain visible, with typed errors and invalid citation feedback", () => {
  const { getByRole, getByText, queryByRole, rerender, tree, props } = mount({
    busy: true,
    answer: {
      ...answer,
      messages: answer.messages.map((message) => ({
        ...message,
        status: "streaming",
        content: "",
      })),
    },
  });
  expect(getByRole("status").getAttribute("aria-label")).toBe(
    "Generating answer…",
  );
  expect(isDisabledControl(getByRole("textbox"))).toBe(true);
  rerender(
    tree({
      ...props,
      busy: false,
      answer: {
        ...answer,
        messages: answer.messages.map((message) => ({
          ...message,
          status: "failed",
          errorCode: "action_period_exhausted",
          invalidCitationCount: 2,
          content: "Partial explanation",
        })),
      },
    }),
  );
  expect(getByText("Partial explanation")).toBeDefined();
  expect(queryByRole("alert")).toBeNull();
  expect(getByText("2 citations could not be verified.")).toBeDefined();
});

test("a persisted timeout leaves actions available without a raw alert", () => {
  const { getByRole, queryByRole, handlers } = mount({
    answer: {
      ...answer,
      messages: answer.messages.map((message) => ({
        ...message,
        status: "failed",
        errorCode: "timeout",
      })),
    },
  });
  expect(queryByRole("alert")).toBeNull();
  const composer = getByRole("textbox", { name: "Ask a follow-up" });
  expect(isDisabledControl(composer)).toBe(false);
  const regenerate = getByRole("button", { name: "Regenerate answer" });
  expect(isDisabledControl(regenerate)).toBe(false);
  fireEvent.change(composer, { target: { value: "Please continue" } });
  fireEvent.click(getByRole("button", { name: "Send follow-up" }));
  fireEvent.click(regenerate);
  expect(handlers.onFollowUp).toHaveBeenCalledWith("Please continue");
  expect(handlers.onRegenerate).toHaveBeenCalledTimes(1);
});

test("shared answers from another author expose citations and copy but no mutation controls", () => {
  const { queryByRole, getByRole } = mount({
    answer: { ...answer, mine: false, visibility: "shared" },
  });
  expect(queryByRole("textbox")).toBeNull();
  expect(queryByRole("button", { name: "Delete" })).toBeNull();
  expect(queryByRole("button", { name: "Regenerate answer" })).toBeNull();
  expect(getByRole("button", { name: "Copy" })).toBeDefined();
});

test("the Arabic card uses the Arabic catalog for region and composer labels", () => {
  const { getByRole } = mount({}, "ar");
  expect(
    getByRole("region", { name: arabicMessages.readerAnswers.title }),
  ).toBeDefined();
  expect(
    getByRole("textbox", { name: arabicMessages.readerAnswers.followUp }),
  ).toBeDefined();
});

test("opening the same active answer again expands its minimised thread and focuses the composer", async () => {
  const { getByRole, queryByRole, rerender, tree, props, container } = mount({
    active: true,
  });
  fireEvent.click(getByRole("button", { name: "Minimise answer" }));
  expect(queryByRole("textbox")).toBeNull();
  rerender(tree({ ...props, openRevision: 1 }));
  const composer = getByRole("textbox");
  // Diffing Happy DOM nodes on each retry blocks the reveal's animation frame.
  await waitFor(() =>
    expect(container.ownerDocument.activeElement === composer).toBe(true),
  );
});

test("opening another answer leaves this minimised card closed", () => {
  const { getByRole, queryByRole, rerender, tree, props } = mount();
  fireEvent.click(getByRole("button", { name: "Minimise answer" }));
  rerender(tree({ ...props, openRevision: 1 }));
  expect(queryByRole("textbox")).toBeNull();
});

test("answer and comment share the canonical gutter placement without overlapping", async () => {
  const { MarginNotes } =
    await import("@/components/legal-reader/margin-notes");
  const { placeGutterNotes } =
    await import("@/components/legal-reader/margin-notes.logic");
  const originalBounds = HTMLElement.prototype.getBoundingClientRect;
  const originalHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "offsetHeight",
  );
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    let top = 0;
    if (this.dataset["anchor"] === "p-2") {
      top = 20;
    }
    if (this.dataset["anchor"] === "p-3") {
      top = 30;
    }
    return new DOMRect(0, top, 320, 100);
  };
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get: () => 100,
  });
  const ownerDocument = render(<div />).container.ownerDocument;
  cleanup();
  const scroll = ownerDocument.createElement("div");
  scroll.innerHTML =
    '<p data-anchor="p-2">Selected words</p><p data-anchor="p-3">Commented words</p>';
  ownerDocument.body.append(scroll);
  try {
    const { props } = mount();
    cleanup();
    const answerItem = {
      ...props,
      kind: "answer",
      id: answer.id,
      startAnchorId: "p-2",
    } as const;
    const commentItem = {
      kind: "comment",
      id: "comment-1",
      text: "A nearby comment",
      startAnchorId: "p-3",
      author: { name: null, image: null },
      createdAt: "2026-09-01T10:00:00.000Z",
      updatedAt: "2026-09-01T10:00:00.000Z",
      mine: false,
      targetType: "decision",
      visibility: "private",
      deletion: { type: "undoable", run: () => undefined },
      onToggleVisibility: () => undefined,
    } as const;
    const notes: AnchoredNote<MarginItem>[] = [
      { anchorTop: 20, height: 100, note: answerItem },
      { anchorTop: 30, height: 100, note: commentItem },
    ];
    const expected = placeGutterNotes({ notes, region: { width: 320 } });
    const { container } = render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <MarginNotes
            placement="gutter"
            items={[answerItem, commentItem]}
            scrollContainerRef={{ current: scroll }}
          />
        </FormattingProvider>
      </IntlProvider>,
    );
    await waitFor(() => {
      const cards = [
        ...container.querySelectorAll<HTMLElement>("[data-margin-note] > div"),
      ];
      expect(cards.map((card) => card.style.top)).toEqual(
        expected.map(({ top }) => `${top}px`),
      );
      expect(cards.length).toBe(2);
      const first = expected.at(0);
      const second = expected.at(1);
      if (first === undefined || second === undefined) {
        throw new Error("Expected both placements");
      }
      expect(second.top).toBeGreaterThanOrEqual(first.top + 100);
    });
  } finally {
    cleanup();
    scroll.remove();
    HTMLElement.prototype.getBoundingClientRect = originalBounds;
    if (originalHeight !== undefined) {
      Object.defineProperty(
        HTMLElement.prototype,
        "offsetHeight",
        originalHeight,
      );
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
    }
  }
});

test("the answer's actions are one row of named icons, no word-wide buttons", () => {
  const view = mount();
  for (const name of [
    messages.common.copy,
    messages.readerAnswers.regenerate,
    messages.readerAnswers.share,
    messages.common.actions,
  ]) {
    const action = view.getByRole("button", { name });
    // Named for assistive technology and its tooltip; drawn as a glyph.
    expect(action.textContent.trim()).toBe("");
  }
  // The follow-up is sent from inside its field, not from a block below it.
  const send = view.getByRole("button", { name: messages.readerAnswers.send });
  expect(send.textContent.trim()).toBe("");
  expect(send.closest('[data-slot="composer-frame"]')).not.toBeNull();
});

test("skeleton lines give way to identical streamed and reloaded markdown without an internal scroller", async () => {
  const content = `## Explanation\n\n- **First point** with *emphasis*.\n- Second point.\n\n${"A longer paragraph. ".repeat(300)}`;
  const withContent = (
    status: "streaming" | "complete",
    text: string,
  ): ReaderAnswer => ({
    ...answer,
    messages: answer.messages.map((message) => ({
      ...message,
      content: text,
      status,
    })),
  });
  const view = mount({ busy: true, answer: withContent("streaming", "") });
  expect(view.getByRole("status").children).toHaveLength(3);
  view.rerender(
    view.tree({ ...view.props, answer: withContent("streaming", content) }),
  );
  await waitFor(() =>
    expect(view.container.querySelectorAll("li").length).toBe(2),
  );
  expect(view.queryByRole("status")).toBeNull();
  await waitFor(() =>
    expect(
      view.container.querySelector('[data-streamdown="strong"]')?.textContent,
    ).toBe("First point"),
  );
  expect(view.container.querySelector("em")?.textContent).toBe("emphasis");
  const streamed = view.container.querySelector("ul")?.outerHTML;
  expect(streamed).toBeDefined();
  view.rerender(
    view.tree({
      ...view.props,
      busy: false,
      answer: withContent("complete", content),
    }),
  );
  const finished = view.container.querySelector("h2")?.parentElement?.innerHTML;
  expect(finished).toBeDefined();
  view.unmount();
  const reloaded = mount({ answer: withContent("complete", content) });
  await waitFor(() =>
    expect(reloaded.container.querySelectorAll("li").length).toBe(2),
  );
  expect(reloaded.container.querySelector("ul")?.outerHTML).toBe(streamed);
  expect(reloaded.container.querySelector("h2")?.parentElement?.innerHTML).toBe(
    finished,
  );
  for (const node of reloaded.container.querySelectorAll<HTMLElement>(
    "section, section *",
  )) {
    // The follow-up composer caps its own draft and scrolls it, as every
    // composer does; the answer itself never scrolls inside the card.
    if (node.closest('[data-slot="composer-frame"]') !== null) {
      continue;
    }
    expect(node.getAttribute("class") ?? "").not.toMatch(
      /overflow(?:-[xy])?-(?:auto|scroll)/u,
    );
    expect([
      node.style.overflow,
      node.style.overflowX,
      node.style.overflowY,
    ]).not.toContain("auto");
    expect([
      node.style.overflow,
      node.style.overflowX,
      node.style.overflowY,
    ]).not.toContain("scroll");
  }
  fireEvent.click(reloaded.getByRole("button", { name: "Minimise answer" }));
  expect(reloaded.container.querySelector("h2")).toBeNull();
});
