import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import type { DecisionAnalysis } from "@stll/legal-ast/analysis";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).pathname === "/api/auth/get-session") {
      return Response.json(null);
    }
    return originalFetch(input, init);
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { decisionAnalysisOptions } =
  await import("@/features/case-law/queries/decision-analysis");
const { DecisionWorkspace } = await import("./decision-workspace");
const { DOCUMENT_REST_COMPLETE } =
  await import("@/components/legal-reader/document-rest-status");
const { dockedChatLegalPayloads } =
  await import("../../../../../e2e/helpers/docked-chat-legal-payloads");
const { default: messages } = await import("@/i18n/langs/en.json");

const PARAGRAPHS = Array.from({ length: 6 }, (_, index) => `p-${index + 1}`);
const HOLDING = "The agreement is invalid.";
const TITLE_HEIGHT = 200;
const PARAGRAPH_HEIGHT = 100;
const HEADNOTE_HEIGHT = 300;

const ast = {
  version: 1,
  source: { documentId: "1", printUrl: "", system: "test", webUrl: "" },
  metadata: {
    caseNumber: "SYN 1/2026",
    court: "Synthetic court",
    decisionDate: null,
    decisionType: "Judgment",
    ecli: null,
    keywords: [],
    statutes: [],
  },
  blocks: PARAGRAPHS.map((id) => ({
    id,
    anchorId: id,
    type: "paragraph" as const,
    plainText: `Paragraph ${id}`,
    inlines: [{ type: "text" as const, text: `Paragraph ${id}` }],
  })),
} satisfies DocumentAst;
const decision = { ...dockedChatLegalPayloads.decision, documentAst: ast };

const analysis = {
  version: 4,
  generatedAt: "2026-10-18T00:00:00Z",
  model: "fixture-model",
  inputFingerprint: "fixture-document",
  tree: [],
  holding: { spans: [{ text: HOLDING, anchors: [] }], language: "en" },
  abstract: {
    spans: [{ text: "The parties argued over a deposit.", anchors: [] }],
    language: "en",
  },
  topics: [],
} satisfies DecisionAnalysis;

const originalRect = HTMLElement.prototype.getBoundingClientRect;
let client: InstanceType<typeof QueryClient>;

/** Happy DOM lays nothing out: stack the title, the headnote and the text. */
beforeEach(() => {
  HTMLElement.prototype.getBoundingClientRect = function () {
    const index = PARAGRAPHS.indexOf(this.dataset["anchor"] ?? "");
    const scroller = this.closest<HTMLElement>(".reader-scroll");
    if (index === -1 || scroller === null) {
      return new DOMRect(0, 0, 1000, 600);
    }
    const headnote = scroller.textContent.includes(HOLDING)
      ? HEADNOTE_HEIGHT
      : 0;
    return new DOMRect(
      0,
      TITLE_HEIGHT + headnote + index * PARAGRAPH_HEIGHT - scroller.scrollTop,
      1000,
      PARAGRAPH_HEIGHT,
    );
  };
});

afterEach(() => {
  cleanup();
  client.clear();
  HTMLElement.prototype.getBoundingClientRect = originalRect;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const openDecision = async () => {
  client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, gcTime: Infinity, retry: false },
    },
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: createRootRoute({
      component: () => (
        <DecisionWorkspace
          aiMode="gated"
          onRequestAnalysis={() => {}}
          decision={decision}
          rest={DOCUMENT_REST_COMPLETE}
          decisionId={decision.id}
        />
      ),
    }),
  });
  await router.load();
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <TooltipProvider>
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </TooltipProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  const paragraph = (id: string) =>
    view.container.querySelector<HTMLElement>(`[data-anchor="${id}"]`) ??
    panic(`Expected paragraph ${id}`);
  await waitFor(() => paragraph("p-6"));
  const scroller =
    view.container.querySelector<HTMLElement>(".reader-scroll") ??
    panic("Expected the reader's scroll container");
  return { paragraph, scroller, view };
};

const finishAnalysis = async (scroller: HTMLElement) => {
  await act(async () => {
    client.setQueryData(
      decisionAnalysisOptions({
        decisionId: decision.id,
        decisionUpdatedAt: decision.updatedAt,
      }).queryKey,
      { kind: "done", analysis },
    );
    await Promise.resolve();
  });
  await waitFor(() => expect(scroller.textContent).toContain(HOLDING));
};

test("the paragraph being read stays where it is while the headnotes come and go above it", async () => {
  const { paragraph, scroller, view } = await openDecision();
  act(() => {
    scroller.scrollTop = 480;
  });
  const before = paragraph("p-3").getBoundingClientRect().top;

  await finishAnalysis(scroller);
  expect(paragraph("p-3").getBoundingClientRect().top).toBe(before);
  expect(scroller.scrollTop).toBe(480 + HEADNOTE_HEIGHT);

  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: messages.inbox.filter.mine }),
    );
  });
  expect(scroller.textContent).not.toContain(HOLDING);
  expect(paragraph("p-3").getBoundingClientRect().top).toBe(before);
});

test("words selected at the top of the decision stay under the reader's hand", async () => {
  const { paragraph, scroller } = await openDecision();
  const selected = paragraph("p-2");
  const before = selected.getBoundingClientRect().top;
  act(() => {
    selected.ownerDocument.getSelection()?.selectAllChildren(selected);
  });

  await finishAnalysis(scroller);
  expect(selected.getBoundingClientRect().top).toBe(before);
  selected.ownerDocument.getSelection()?.removeAllRanges();
});

test("a decision just opened keeps its title in view", async () => {
  const { scroller } = await openDecision();

  await finishAnalysis(scroller);
  expect(scroller.scrollTop).toBe(0);
});

test("the hold on the place ends when the decision is left", async () => {
  const { scroller, view } = await openDecision();
  act(() => {
    scroller.scrollTop = 480;
  });
  await finishAnalysis(scroller);
  expect(scroller.style.overflowAnchor).toBe("none");

  view.unmount();
  expect(scroller.style.overflowAnchor).toBe("");
});
