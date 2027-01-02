import { renderToStaticMarkup } from "react-dom/server";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import type { DecisionReaderAdapters } from "@stll/decision-reader/reader-adapters";
import type { CitedProvisionTarget } from "@stll/decision-reader/reader-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { MarginItem } from "@/components/legal-reader/margin-notes";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { DecisionReaderProvider } =
  await import("@stll/decision-reader/reader-adapters");
const { IntlProvider } = await import("use-intl");
const { MarginNotes } = await import("@/components/legal-reader/margin-notes");
const { provisionInVersionOptions } =
  await import("@/lib/statutes/provision-preview");
const { FakeCollectionAttribution } =
  await import("../../../../../packages/decision-reader/tests/reader-adapters");
const messages = (await import("@/i18n/langs/en.json")).default;

class ResizeObserverProbe implements ResizeObserver {
  static instances = new Set<ResizeObserverProbe>();
  readonly observed = new Set<Element>();
  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    ResizeObserverProbe.instances.add(this);
  }

  observe(target: Element) {
    this.observed.add(target);
  }

  unobserve(target: Element) {
    this.observed.delete(target);
  }

  disconnect() {
    this.observed.clear();
    ResizeObserverProbe.instances.delete(this);
  }

  takeRecords(): ResizeObserverEntry[] {
    return [];
  }

  emit(target: Element) {
    if (this.observed.has(target)) {
      this.callback([], this);
    }
  }
}

const originalResizeObserver = globalThis.ResizeObserver;
globalThis.ResizeObserver = ResizeObserverProbe;

afterEach(() => {
  cleanup();
  ResizeObserverProbe.instances.clear();
});
afterAll(async () => {
  globalThis.ResizeObserver = originalResizeObserver;
  await unregisterDomEnvironment();
});

const renderInline = (items: MarginItem[]): string =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <MarginNotes items={items} placement="inline" />
    </IntlProvider>,
  );

const analysisNote: MarginItem = {
  accentVar: "--option-violet",
  depth: 0,
  id: "note-1",
  kind: "annotation",
  startAnchorId: "p-1",
  text: "What the model made of the paragraph.",
};

const ownComment: MarginItem = {
  author: { image: null, name: "Reader" },
  createdAt: "2026-09-01T10:00:00.000Z",
  id: "comment-1",
  kind: "comment",
  mine: true,
  deletion: { type: "undoable", run: () => undefined },
  onToggleVisibility: () => undefined,
  startAnchorId: "p-1",
  targetType: "decision",
  text: "My own words.",
  updatedAt: "2026-09-01T10:00:00.000Z",
  visibility: "private",
};

describe("notes drawn in the text's own flow", () => {
  // The inline note is already at its anchor, so there is nothing to jump to.
  test("an analysis note is read, not operated", () => {
    expect(renderInline([analysisNote])).not.toContain("<button");
  });

  // The inline layout is what a touch screen gets, and there is no hover
  // there to reveal anything.
  test("a reader's own comment keeps its controls on screen", () => {
    const markup = renderInline([ownComment]);

    expect(markup).toContain(messages.common.delete);
    expect(markup).not.toContain("opacity-0");
  });

  // Every reader's optimistic comment carries a pending id until the server
  // stores it; there is nothing yet to change or delete it by.
  test("a reader's own comment not yet stored offers no controls", () => {
    const markup = renderInline([
      {
        ...ownComment,
        id: "pending:1:0",
        onEdit: async () => Result.ok(undefined),
      },
    ]);

    expect(markup).toContain("My own words.");
    expect(markup).not.toContain("<button");
  });
});

const provision = {
  document: {
    country: "CZE",
    eli: "/eli/cz/sb/2012/89",
    id: "act-1",
    slug: "civil-code",
    versionValidFrom: "2014-01-01",
  },
  windowEnd: { type: "open" },
  payload: {
    anchorId: "section-1",
    documentId: "act-1",
    eli: "/eli/cz/sb/2012/89",
    jurisdiction: "CZ",
    provisionLabel: "§ 1",
    statuteTitle: "Civil Code",
    versionCount: 1,
    wording: { type: "on_day", day: "2026-06-01" },
    versionValidFrom: "2014-01-01",
  },
  preview: {
    anchorId: "section-1",
    blocks: [{ anchorId: "sentence-1", id: "sentence-1", text: "Cited text." }],
    citedAnchorId: "sentence-1",
    documentId: "act-1",
    heading: null,
    headings: [],
    language: "en",
  },
} satisfies CitedProvisionTarget;

const readerAdapters = {
  CollectionAttribution: FakeCollectionAttribution,
  messages: {
    "statutes.diffRemoved": "Removed",
    "statutes.diffInserted": "Inserted",
    "common.copyLink": "Copy link",
    "common.copied": "Copied",
    "common.back": "Back",
    "caseLaw.viewer.legalSentence": "Legal sentence",
    "caseLaw.viewer.abstract": "Abstract",
    "folio.comment": "Comment",
    "legalReader.annotations.highlight": "Highlight",
    "caseLaw.reader.headMatter": "Head matter",
    "caseLaw.reader.imagePlaceholder": "[Image]",
    "caseLaw.reader.otherEdition":
      "Further text of this decision from the source",
    "caseLaw.reader.searchAdaptation": "The text was adapted for search.",
    "caseLaw.notesFilter.ai": "AI",
    "caseLaw.viewer.aiWordsTitle": "Written by AI from this decision",
    "caseLaw.viewer.aiWordsDetail": "These are not the court’s words.",
    "caseLaw.viewer.courtWordsNotPart":
      "The court says this text is for information only and is not part of the decision.",
    "caseLaw.viewer.courtWordsTitle": "Written by the court",
    "aiDisclosure.title": "Written by AI",
    "statutes.wordingVersionUnknown": "Wording version unknown",
    "common.openInSidePanel": "Open in side panel",
    "common.openInStella": "Open in stella",
    "inspector.external.openOriginal": "Open original",
    "caseLaw.citation.notInStella": "Not in stella yet",
    "statutes.provisionTextUnavailable": "Text not available",
    "statutes.textGap.picture": "Picture missing",
    "statutes.textGap.table": "Table missing",
    "statutes.textGap.formula": "Formula missing",
    "statutes.textGap.characters": "Characters missing",
    "statutes.textGap.unclearBoundary": "Boundary unclear",
    "statutes.textGap.separateFile": "Separate file",
    "statutes.textGap.leftOut": "Left out",
    "statutes.textGap.amendsOtherAct": "Amends another act",
    "statutes.textGap.printedElsewhere": "Printed elsewhere",
    "statutes.textGap.noteOnly": "Only a note",
    "statutes.textGap.nothingPrinted": "Nothing printed",
    "statutes.textGap.titlePageOnly": "Title page only",
    "statutes.textGap.missingInSource": "Missing in the official text",
    "statutes.textGap.missingInSourcePart":
      "Missing in this part of the official text",
    "statutes.textGap.mostOfAct": "Most of this act is missing",
    "statutes.textGap.other": "Text missing",
    "statutes.textGap.openOfficialText": "Open the official text",
    "statutes.textGap.openFile": "Open the official file",
    "common.loading": "Loading",
    "statutes.showCitedPartOnly": "Show cited part only",
    "statutes.showFullProvision": "Show full provision",
    "aiDisclosure.caseLaw": "Generated by stella, not by the court.",
    sourceAttribution: (source, link) => <>{link(source)}</>,
    dissentByline: (names) => names.join(", "),
    headnoteByAi: ({ label, section, author }) => (
      <>
        {section(label)}, {author("written by AI")}
      </>
    ),
    headnoteByCourt: ({ label, section, author, court }) => (
      <>
        {section(label)}, {author(`written by ${court}`)}
      </>
    ),
    headnoteFromSource: ({ label, section, author, source }) => (
      <>
        {section(label)}, {author(`source: ${source}`)}
      </>
    ),
    courtWordsPublished: (court) =>
      `Published by ${court} together with the decision.`,
    provisionPartTextUnavailable: (label) => `${label} is unavailable`,
    provisionEffectiveFrom: (date) => `in force since ${date}`,
    wordingStatedUntil: ({ from, date }) =>
      `from ${from}, stated until ${date}`,
    statedUntil: (date) => `stated until ${date}`,
    forceUnknownFrom: (from) => `not known if in force from ${from}`,
    textGapPage: (page) => `See page ${page} of the official PDF.`,
    openWithQuote: (label, quote) => `${label}: “${quote}”`,
    formatValidityDate: (date) => date,
    provisionActText: ({ statuteTitle }) => statuteTitle,
    formatLabelList: (labels) => labels.join(", "),
  },
  renderPermalinkCopy: ({ render: renderMark }) =>
    renderMark({ copied: false, copy: () => undefined }),
  openProvision: () => undefined,
  // oxlint-disable-next-line jsx-a11y/anchor-has-content -- a render element; the peek supplies its content
  provisionPageLink: ({ payload }) => <a href={`#${payload.anchorId}`} />,
  renderBodyUnavailable: () => null,
  renderDecisionLink: ({ children }) => <span>{children}</span>,
  renderStatuteLink: (props) =>
    props.type === "statute" || props.type === "provision" ? (
      <span>{props.children}</span>
    ) : (
      <span>{props.citations.at(0)?.payload.provisionLabel}</span>
    ),
} satisfies DecisionReaderAdapters;

test("an expanding provision card pushes the following gutter note below its new bottom", async () => {
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  const originalHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "offsetHeight",
  );
  let provisionHeight = 40;
  HTMLElement.prototype.getBoundingClientRect = function () {
    const anchor = this.dataset["anchor"];
    const top = anchor === "p-2" ? 20 : 0;
    const width = this.classList.contains("inset-0") ? 300 : 0;
    return DOMRect.fromRect({ y: top, width });
  };
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement?.dataset["marginNote"] === "provision"
        ? provisionHeight
        : 20;
    },
  });

  try {
    const scrollRef = React.createRef<HTMLDivElement>();
    const client = new QueryClient({
      defaultOptions: { queries: { enabled: false, retry: false } },
    });
    const items: MarginItem[] = [
      {
        citations: [provision],
        id: "provision-1",
        kind: "provision",
        startAnchorId: "p-1",
      },
      { ...analysisNote, id: "note-2", startAnchorId: "p-2" },
    ];
    const mounted = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <DecisionReaderProvider adapters={readerAdapters}>
            <div ref={scrollRef}>
              <p data-anchor="p-1" />
              <p data-anchor="p-2" />
              <MarginNotes
                items={items}
                placement="gutter"
                scrollContainerRef={scrollRef}
              />
            </div>
          </DecisionReaderProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    const following = await waitFor(() => {
      const element = mounted.container.querySelector<HTMLElement>(
        '[data-margin-note="annotation"] > *',
      );
      expect(element?.style.top).toBe("56px");
      if (element === null) {
        throw new Error("The following gutter note is not rendered");
      }
      return element;
    });
    const card = mounted.container.querySelector<HTMLElement>(
      '[data-slot="provision-card"]',
    );
    const wrapper = mounted.container.querySelector<HTMLElement>(
      '[data-margin-note="provision"] > div',
    );
    expect(card).not.toBeNull();
    expect(wrapper).not.toBeNull();

    provisionHeight = 100;
    fireEvent.click(card!);
    await act(async () => {
      for (const observer of ResizeObserverProbe.instances) {
        observer.emit(wrapper!);
      }
    });

    expect(following.style.top).toBe("116px");
  } finally {
    HTMLElement.prototype.getBoundingClientRect = originalRect;
    if (originalHeight === undefined) {
      Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
    } else {
      Object.defineProperty(
        HTMLElement.prototype,
        "offsetHeight",
        originalHeight,
      );
    }
  }
});

test("the whole provision replaces the cited part once it is asked for", async () => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: Infinity },
    },
  });
  client.setQueryData(
    provisionInVersionOptions({
      anchor: provision.payload.anchorId,
      day: provision.payload.wording.day,
      documentId: provision.document.id,
    }).queryKey,
    {
      type: "wording",
      wording: {
        anchorId: "section-1",
        blocks: [
          { anchorId: "sentence-1", id: "sentence-1", text: "Cited text." },
          { anchorId: "sentence-2", id: "sentence-2", text: "The rest of it." },
        ],
        citedAnchorId: null,
        country: "CZE",
        documentId: toSafeId<"legislationDocument">(
          "00000000-0000-4000-8000-000000000001",
        ),
        heading: null,
        headings: [],
        language: "cs",
        url: null,
        wordingOnDay: { status: "undated" },
      },
    },
  );
  const mounted = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <DecisionReaderProvider adapters={readerAdapters}>
          <MarginNotes
            items={[
              {
                citations: [
                  {
                    ...provision,
                    payload: {
                      ...provision.payload,
                      highlightAnchorId: "sentence-1",
                    },
                  },
                ],
                id: "provision-1",
                kind: "provision",
                startAnchorId: "p-1",
              },
            ]}
            placement="inline"
          />
        </DecisionReaderProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  expect(mounted.container.textContent).not.toContain("The rest of it.");
  fireEvent.click(mounted.getByText("Show full provision"));
  await waitFor(() =>
    expect(mounted.container.textContent).toContain("The rest of it."),
  );
});

describe("a note whose heading a model wrote", () => {
  const card: MarginItem = {
    accentVar: "--option-violet",
    ai: { label: "AI" },
    depth: 0,
    heading: "facts",
    id: "card-1",
    kind: "card",
    startAnchorId: "p-1",
    text: "What the model made of the section.",
  };
  const draw = (
    notes: (scroll: React.RefObject<HTMLDivElement | null>) => React.ReactNode,
  ) => {
    const scroll = React.createRef<HTMLDivElement>();
    return render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <DecisionReaderProvider adapters={readerAdapters}>
          <div ref={scroll}>
            <p data-anchor="p-1" />
            {notes(scroll)}
          </div>
        </DecisionReaderProvider>
      </IntlProvider>,
    );
  };

  test("pairs the section name with a decorative dot in its category colour", () => {
    const view = draw(() => <MarginNotes items={[card]} placement="inline" />);
    const note = view.container.querySelector('[data-margin-note="card"]');
    expect(note?.querySelector("[data-note-heading]")?.textContent).toContain(
      "Facts",
    );
    const dot = note?.querySelector<HTMLElement>('span[aria-hidden="true"]');
    expect(dot?.style.backgroundColor).toBe("var(--option-violet)");
    expect(dot?.classList.contains("rounded-full")).toBe(true);
  });

  test("carries the shared mark in the text's own flow", () => {
    const view = draw(() => <MarginNotes items={[card]} placement="inline" />);
    const buttons = [...view.container.querySelectorAll("button")];
    expect(buttons.map((button) => button.dataset["slot"])).toEqual([
      "ai-label",
    ]);
  });

  test("carries it beside the gutter's button, never inside it", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      const width = this.classList.contains("inset-0") ? 300 : 0;
      return DOMRect.fromRect({ width });
    };
    try {
      const view = draw((scroll) => (
        <MarginNotes
          items={[card]}
          placement="gutter"
          scrollContainerRef={scroll}
        />
      ));
      const mark = await waitFor(() => {
        const element = view.container.querySelector('[data-slot="ai-label"]');
        if (element === null) {
          throw new Error("The heading carries no AI mark");
        }
        return element;
      });
      expect(mark.parentElement?.closest("button")).toBeNull();
      const jump = view.getByRole("button", { name: "Facts (AI)" });
      const described = jump.getAttribute("aria-describedby");
      expect(
        view.container.querySelector(`[id="${described ?? ""}"]`)?.textContent,
      ).toBe("What the model made of the section.");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });
});
