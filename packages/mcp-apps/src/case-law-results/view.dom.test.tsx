import { fireEvent, render } from "@testing-library/react";
import { panic } from "better-result";
import { expect, test } from "bun:test";

import { APP_SEARCH_FIXTURE } from "@stll/api-contract/mcp-app.fixtures";
import {
  DECISION_SEARCH_MATCHES,
  SEARCH_PAGE_END,
} from "@stll/api-contract/search";

import { CASE_LAW_RESULTS_APP } from "../manifest";
import { appFailure, formatAppFailure } from "../shared/app-error";
import { createPresentationBridge } from "../shared/bridge";
import { appLocale } from "../shared/locale";
import { searchView } from "./model";
import { createCaseLawParser } from "./parse";
import { CaseLawApp } from "./view";
import type { CaseLawBridge } from "./view";

type Snapshot = ReturnType<CaseLawBridge["getSnapshot"]>;
const fakeBridge = (snapshot: Snapshot) => {
  const opened: string[] = [];
  let retries = 0;
  const bridge = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    supportsTools: () => false,
    connect: async () => {},
    call: async () => {},
    requestTool: async () => ({ content: [] }),
    requestFullscreen: async () => {},
    requestInline: async () => {},
    retry: async () => {
      retries += 1;
    },
    openLink: async (url) => {
      opened.push(url);
    },
    detached: () => undefined,
  } satisfies CaseLawBridge;
  return { bridge, opened, retries: () => retries };
};

const baseSnapshot = {
  context: { locale: "cs-CZ" },
  input: {},
  tool: "search_case_law",
} as const;

test("Czech host locale renders headings and retry action with the recoverable failure", () => {
  const failure = appFailure("unavailable", "app-request", true);
  const message = formatAppFailure(failure, appLocale("cs-CZ").t);
  const host = fakeBridge({
    ...baseSnapshot,
    result: {
      status: "error",
      message,
      failure,
      previous: { status: "empty" },
    },
  });
  const ui = render(<CaseLawApp bridge={host.bridge} />);
  expect(ui.getByRole("heading", { name: "Judikatura" })).toBeDefined();
  expect(ui.getByRole("alert").textContent).toContain(message);
  fireEvent.click(ui.getByRole("button", { name: "Spustit znovu" }));
  expect(host.retries()).toBe(1);
});

test("invalid agent filter input displays a translated hint", () => {
  const host = fakeBridge({
    ...baseSnapshot,
    input: { country: "invalid" },
    result: {
      status: "ready",
      view: {
        type: "search",
        results: [],
        facets: null,
        nextCursor: null,
        end: SEARCH_PAGE_END.COMPLETE,
        searches: [],
      },
    },
  });
  const ui = render(<CaseLawApp bridge={host.bridge} />);
  expect(ui.getByRole("alert").textContent).toBe("Vyberte platný stát.");
});

test.each(["cs-CZ", "en", "ar"])(
  "agent-directed court and grammar notes never render in the %s app",
  (locale) => {
    const messages = [
      'Read court "NS" as "Nejvyšší soud". Pass court "Nejvyšší soud" to search the same way without this note.',
      "The search did not require these words, which are grammar rather than subject matter: za, vůči. Pass strict: true to require every word, or quote a phrase...",
    ];
    const host = fakeBridge({
      ...baseSnapshot,
      context: { locale },
      input: { country: "CZE", queries: ["náhrada škody"] },
      result: {
        status: "ready",
        view: {
          type: "search",
          results: [],
          facets: null,
          nextCursor: null,
          end: SEARCH_PAGE_END.COMPLETE,
          searches: messages.map((message) => ({
            warnings: [{ audience: "agent", message }],
          })),
        },
      },
    });
    const ui = render(<CaseLawApp bridge={host.bridge} />);
    expect(ui.getByRole("main")).toBeDefined();
    for (const message of messages) {
      expect(ui.container.textContent).not.toContain(message);
    }
    expect(ui.container.textContent).not.toContain("Pass strict: true");
    expect(ui.container.textContent).not.toContain('Read court "NS"');
  },
);

test("resolved decisions preserve citations and open the external link", () => {
  const host = fakeBridge({
    ...baseSnapshot,
    result: {
      status: "ready",
      view: {
        type: "resolve",
        status: "resolved",
        rows: [
          {
            type: "resolve",
            snippet: null,
            decisionId: "decision-1",
            court: "Nejvyšší soud",
            courtAbbreviation: null,
            decisionDate: null,
            caseNumber: "25 Cdo 123/2024",
            ecli: "ECLI:CZ:NS:2024:25.CDO.123.2024.1",
            url: "https://stella.example/decision/1",
            source_url: undefined,
          },
        ],
      },
    },
  });
  const ui = render(<CaseLawApp bridge={host.bridge} />);
  fireEvent.click(ui.getByRole("button", { name: "25 Cdo 123/2024" }));
  expect(host.opened).toEqual(["https://stella.example/decision/1"]);
});

test("search dates expose localized labels and calendar controls", async () => {
  const host = fakeBridge({
    ...baseSnapshot,
    input: { country: "CZE", queries: ["náhrada škody"] },
    result: {
      status: "ready",
      view: {
        type: "search",
        results: [],
        facets: null,
        nextCursor: null,
        end: SEARCH_PAGE_END.COMPLETE,
        searches: [],
      },
    },
  });
  const ui = render(<CaseLawApp bridge={host.bridge} />);
  expect(ui.getByRole("button", { name: "Do Vybrat datum…" })).toBeDefined();
  fireEvent.click(ui.getByRole("button", { name: "Od Vybrat datum…" }));
  expect(await ui.findByRole("dialog", { name: "Výběr data" })).toBeDefined();
  expect(ui.getByRole("button", { name: "Předchozí měsíc" })).toBeDefined();
});

test("Arabic results render localized empty-state copy in the host direction", () => {
  const host = fakeBridge({
    ...baseSnapshot,
    context: { locale: "ar" },
    result: {
      status: "ready",
      view: {
        type: "resolve",
        status: "not_found",
        reason: "no_exact_identity",
      },
    },
  });
  const ui = render(<CaseLawApp bridge={host.bridge} />);
  expect(ui.getByRole("main").getAttribute("dir")).toBe("rtl");
  expect(ui.getByRole("heading", { name: "الاجتهاد القضائي" })).toBeDefined();
  expect(ui.getByRole("status").textContent).toBe(
    "لم يُعثر على حكم مطابق تمامًا. ابحث في الاجتهاد القضائي بدلًا من ذلك.",
  );
});

for (const { locale, label, direction } of [
  { locale: "en", label: "Partial match", direction: "ltr" },
  { locale: "ar", label: "تطابق جزئي", direction: "rtl" },
] as const) {
  test.each(DECISION_SEARCH_MATCHES)(
    `${locale} results disclose %s matching in the host direction`,
    (match) => {
      const host = fakeBridge({
        ...baseSnapshot,
        context: { locale },
        input: { country: "CZE", queries: ["náhrada škody"] },
        result: {
          status: "ready",
          view: searchView({
            ...APP_SEARCH_FIXTURE,
            results: APP_SEARCH_FIXTURE.results.map((row) => ({
              ...row,
              match,
            })),
          }),
        },
      });
      const ui = render(<CaseLawApp bridge={host.bridge} />);
      expect(ui.getByRole("main").getAttribute("dir")).toBe(direction);
      const labels = ui.queryAllByText(label);
      expect(labels).toHaveLength(
        match === "some_terms" ? APP_SEARCH_FIXTURE.results.length : 0,
      );
    },
  );
}

test.each([
  { court: "Nejvyšší soud; Ústavní soud; Nejvyšší soud" },
  { courts: ["Nejvyšší soud", "Ústavní soud", "Nejvyšší soud"] },
  {
    court: "Krajský soud v Brně",
    courts: ["Nejvyšší soud", "Ústavní soud", "Nejvyšší soud"],
  },
])(
  "court filters initialize unique selections from declared input: %j",
  (input) => {
    const host = fakeBridge({
      ...baseSnapshot,
      context: { locale: "en" },
      input: { country: "CZE", ...input },
      result: {
        status: "ready",
        view: {
          type: "search",
          results: [],
          facets: null,
          nextCursor: null,
          end: SEARCH_PAGE_END.COMPLETE,
          searches: [],
        },
      },
    });
    const ui = render(<CaseLawApp bridge={host.bridge} />);
    const court = ui.getByRole("button", { name: /^Court/u });
    expect(
      [...court.querySelectorAll("bdi")].map((label) => label.textContent),
    ).toEqual(["Nejvyšší soud", "Ústavní soud"]);
  },
);
const STOPPED_SCAN = {
  type: "truncated",
  reason: "scan_budget",
  hint: "The search stopped before it finished, so there may be results it did not reach. Try a narrower search.",
} as const;
const STOPPED_MESSAGE =
  "The search stopped before it finished, so there may be results it did not reach. Try a narrower search.";
// The disabled next-page control gives the same reason, so the notice is the
// copy announced as a status.
const stoppedNotice = (ui: ReturnType<typeof render>) =>
  ui
    .queryAllByText(STOPPED_MESSAGE)
    .find((element) => element.getAttribute("role") === "status");

test.each([
  {
    name: "more follows",
    page: { nextCursor: "page-2" },
    noResults: false,
    stopped: false,
  },
  {
    name: "the scan read everything",
    page: { nextCursor: null, paginationOutcome: { type: "complete" } },
    noResults: true,
    stopped: false,
  },
  {
    name: "the scan stopped",
    page: { nextCursor: null, paginationOutcome: STOPPED_SCAN },
    noResults: false,
    stopped: true,
  },
] as const)(
  "an empty search page says no results only when none follow: $name",
  ({ page, noResults, stopped }) => {
    const host = fakeBridge({
      ...baseSnapshot,
      context: { locale: "en" },
      input: { country: "CZE" },
      result: {
        status: "ready",
        view: searchView({ ...APP_SEARCH_FIXTURE, results: [], ...page }),
      },
    });
    const ui = render(<CaseLawApp bridge={host.bridge} />);
    expect(ui.queryByText("No results") !== null).toBe(noResults);
    expect(stoppedNotice(ui) !== undefined).toBe(stopped);
  },
);

test("hits of a search that stopped are followed by the stop", () => {
  const host = fakeBridge({
    ...baseSnapshot,
    context: { locale: "en" },
    input: { country: "CZE" },
    result: {
      status: "ready",
      view: searchView({
        ...APP_SEARCH_FIXTURE,
        nextCursor: null,
        paginationOutcome: STOPPED_SCAN,
      }),
    },
  });
  const ui = render(<CaseLawApp bridge={host.bridge} />);
  expect(ui.getByRole("button", { name: "I. ÚS 123/24" })).toBeDefined();
  expect(stoppedNotice(ui)).toBeDefined();
  expect(ui.queryByText("No results")).toBeNull();
});
test("metadata-only search hits visibly distinguish summaries from decision text", () => {
  const host = fakeBridge({
    ...baseSnapshot,
    result: {
      status: "ready",
      view: searchView({
        ...APP_SEARCH_FIXTURE,
        results: APP_SEARCH_FIXTURE.results.map((row) => ({
          ...row,
          textAvailability: "metadata_only" as const,
        })),
      }),
    },
  });
  const ui = render(<CaseLawApp bridge={host.bridge} />);
  expect(ui.getByText("Rozhodnutí nemá text")).toBeDefined();
});

const panelDecisions = Array.from({ length: 12 }, (_, index) => ({
  decisionId: `fixture-${index}`,
  court: "Ústavní soud",
  courtAbbreviation: "ÚS",
  caseNumber: `Fixture ${index}`,
  decisionDate: "2025-01-02",
  ecli: null,
  url: null,
  source_url: null,
  headnote:
    index === 11
      ? { type: "present", text: "Výpovědní doba", truncated: true }
      : null,
}));

const panelGroups = [
  {
    label: "Termination",
    decisionIds: panelDecisions
      .slice(0, 11)
      .map(({ decisionId }) => decisionId),
  },
  { label: "Notice", decisionIds: ["fixture-11", "fixture-0"] },
];

const renderPanel = (locale: string, groups = panelGroups) => {
  const view = createCaseLawParser()(
    {
      groups,
      results: panelDecisions,
      unavailableCount: 1,
    },
    {},
  );
  if (view?.type !== "panel") {
    panic("Expected grouped decisions");
  }
  const host = fakeBridge({
    ...baseSnapshot,
    context: { locale },
    tool: CASE_LAW_RESULTS_APP.linkedTools[0],
    result: { status: "ready", view },
  });
  const calls: unknown[] = [];
  const bridge = {
    ...host.bridge,
    supportsTools: () => true,
    requestTool: async (request) => {
      calls.push(request);
      return { content: [], isError: true };
    },
  } satisfies CaseLawBridge;
  return { ui: render(<CaseLawApp bridge={bridge} />), calls };
};

test.each(["en", "ar"])(
  "a single %s panel groups overlapping decisions and filters them locally",
  async (locale) => {
    const { ui, calls } = renderPanel(locale);
    const { messages, direction } = appLocale(locale);
    expect(ui.getByRole("main").getAttribute("dir")).toBe(direction);
    const format = new Intl.NumberFormat(locale);
    expect(ui.getByRole("tab", { selected: true }).textContent).toContain(
      messages.all,
    );
    expect(ui.getByRole("tab", { selected: true }).textContent).toContain(
      format.format(12),
    );
    fireEvent.click(ui.getByRole("button", { name: messages.next }));
    expect(ui.getByRole("button", { name: "Fixture 11" })).toBeDefined();
    fireEvent.click(ui.getByRole("button", { name: messages.previous }));
    expect(ui.getByRole("button", { name: "Fixture 0" })).toBeDefined();
    fireEvent.click(ui.getByRole("tab", { name: /Notice/u }));
    await ui.findByRole("tabpanel");
    expect(ui.getByRole("tab", { selected: true }).textContent).toContain(
      format.format(2),
    );
    expect(ui.queryByRole("button", { name: "Fixture 1" })).toBeNull();
    expect(ui.getByRole("button", { name: "Fixture 0" })).toBeDefined();
    fireEvent.change(
      ui.getByRole("searchbox", { name: messages.filterResults }),
      { target: { value: "vypovedni" } },
    );
    expect(ui.queryByRole("button", { name: "Fixture 0" })).toBeNull();
    expect(ui.getByRole("button", { name: "Fixture 11" })).toBeDefined();
    expect(calls).toEqual([]);
  },
);

test("returning from the embedded reader preserves the active question and page", async () => {
  const { ui, calls } = renderPanel("en");
  fireEvent.click(ui.getByRole("tab", { name: /Termination/u }));
  await ui.findByRole("tabpanel");
  fireEvent.click(ui.getByRole("button", { name: "Next" }));
  fireEvent.click(ui.getByRole("button", { name: "Fixture 10" }));
  expect(calls).toEqual([
    {
      name: "open_case_law_decision",
      arguments: { decision_id: "fixture-10" },
    },
  ]);
  fireEvent.click(await ui.findByRole("button", { name: "Back" }));
  expect(ui.getByRole("tab", { selected: true }).textContent).toContain(
    "Termination",
  );
  expect(ui.getByRole("button", { name: "Fixture 10" })).toBeDefined();
});

test("a single question needs no redundant tab strip", () => {
  const { ui } = renderPanel("en", [
    {
      label: "Notice",
      decisionIds: panelDecisions.map(({ decisionId }) => decisionId),
    },
  ]);
  expect(ui.queryByRole("tablist")).toBeNull();
  expect(ui.getByRole("heading", { name: /Notice/u })).toBeDefined();
  expect(ui.getByRole("status").textContent).toContain("Unavailable decisions");
});

test("only native searches can be replayed from the initial case-law view", async () => {
  for (const name of [
    "search_case_law",
    "preview_case_law_results",
    "open_case_law_decision",
  ]) {
    const sent: string[] = [];
    const bridge = createPresentationBridge({
      manifest: CASE_LAW_RESULTS_APP,
      parse: () => ({ results: [] }),
      host: {
        callServerTool: async (request) => {
          sent.push(request.name);
          return { content: [], structuredContent: {} };
        },
        addEventListener: () => {},
        removeEventListener: () => {},
        getHostContext: () => ({
          toolInfo: { tool: { name, inputSchema: { type: "object" } } },
        }),
        getHostCapabilities: () => undefined,
        connect: async () => {},
        openLink: async () => ({}),
        requestDisplayMode: async () => ({ mode: "inline" }),
        onteardown: undefined,
      },
    });
    await bridge.connect();
    await bridge.retry();
    expect(sent).toEqual(name === "search_case_law" ? [name] : []);
  }
});
