import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import {
  RESOURCE_TYPE,
  resourceSetUpdatedRealtimeEvent,
} from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { VerificationGraphPage } from "@/features/avt/types";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const realMatchMedia = window.matchMedia.bind(window);
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { InfiniteQueryObserver, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { installReadyTranslators } = await import("@/testing/i18n-catalog");
const { roleOptions } = await import("@/lib/auth-queries");
const { VerificationGraph } = await import("./verification-graph");
const { Chronology } = await import("./chronology");
const { verificationGraphOptions, verificationRunOptions } =
  await import("@/features/avt/queries");
const { contradicted, makeClaim, makeRun, noCover } =
  await import("@/features/avt/avt.test-fixtures");
const {
  GRAPH_TEXT,
  graphClaimId,
  graphFactId,
  graphPage,
  sourceId,
  statementId,
} = await import("./graph.test-fixtures");
const { EMPTY_CLAIM_REVIEW } =
  await import("@/features/avt/claim-review.logic");
const { getWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-realtime");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const messages = (await import("@/i18n/langs/en.json")).default;

const workspaceId = "019b0000-0000-7000-8000-000000000001";
const clients: InstanceType<typeof QueryClient>[] = [];
let narrow = false;

/** The run a claim of the first statement opens in the panel. */
const firstStatementRun = (verdict = noCover) => {
  const claim = makeClaim({ suffix: 1, verdict });
  return {
    ...makeRun([{ ...claim, id: graphClaimId(2), text: GRAPH_TEXT.payment }]),
    id: statementId(1),
  };
};

const mount = async (
  view: "graph" | "chronology",
  page: VerificationGraphPage = graphPage(),
  run = firstStatementRun(),
) => {
  installReadyTranslators("en", messages);
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "owner");
  client.setQueryData(
    verificationGraphOptions({ workspaceId, listId: page.listId }).queryKey,
    {
      pages: [page],
      pageParams: [null],
    },
  );
  client.setQueryData(
    verificationRunOptions(workspaceId, run.id).queryKey,
    run,
  );
  const root = createRootRoute({ component: Outlet });
  const protectedRoute = createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { id: "user-graph" } }),
    component: Outlet,
  });
  const home = createRoute({
    getParentRoute: () => protectedRoute,
    path: "/",
    component: () =>
      view === "graph" ? (
        <VerificationGraph
          listId={page.listId}
          onReview={() => undefined}
          workspaceId={workspaceId}
        />
      ) : (
        <Chronology listId={page.listId} workspaceId={workspaceId} />
      ),
  });
  const router = createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([home])]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  return client;
};

const canvas = () => screen.getByTestId("avt-graph-canvas");
const node = (key: string) =>
  canvas().querySelector<HTMLElement>(`[data-node="${key}"]`) ??
  panic(`No graph node ${key}`);
const dimmed = (element: HTMLElement) => element.dataset["dimmed"] === "true";

beforeEach(() => {
  narrow = false;
  // The test DOM lays nothing out: a query that matches everything (or
  // nothing) stands in for the screen width the test asks for.
  spyOn(window, "matchMedia").mockImplementation((query: string) =>
    realMatchMedia(!narrow || !query.includes("min-width") ? "all" : "not all"),
  );
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        return Response.json(
          { message: `Unexpected request ${request.method} ${request.url}` },
          { status: 500 },
        );
      },
      { preconnect: () => undefined },
    ),
  );
});

afterEach(() => {
  cleanup();
  mock.restore();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});

afterAll(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  await unregisterDomEnvironment();
});

test("focusing a fact keeps its claims and sources and dims the rest", async () => {
  await mount("graph");
  const fact = `fact:${graphFactId(2)}`;
  fireEvent.click(node(fact));
  expect(dimmed(node(fact))).toBe(false);
  expect(dimmed(node(`claim:${graphClaimId(2)}`))).toBe(false);
  expect(dimmed(node(`source:${sourceId(2)}`))).toBe(false);
  // One hop only: the claim's other record and the other claims fade.
  expect(dimmed(node(`fact:${graphFactId(3)}`))).toBe(true);
  expect(dimmed(node(`claim:${graphClaimId(1)}`))).toBe(true);
  const lit = canvas().querySelector(
    `[data-edge="${graphClaimId(2)}|${graphFactId(2)}"]`,
  );
  const faded = canvas().querySelector(
    `[data-edge="${graphClaimId(2)}|${graphFactId(3)}"]`,
  );
  expect(lit?.getAttribute("opacity")).toBe("0.9");
  expect(faded?.getAttribute("opacity")).toBe("0.12");
  // A second click on the focused node lets the whole graph back.
  fireEvent.click(node(fact));
  expect(dimmed(node(`claim:${graphClaimId(1)}`))).toBe(false);
});

test("a record conflict draws both records from its claim", async () => {
  await mount("graph");
  const edges = [...canvas().querySelectorAll<SVGPathElement>("[data-edge]")]
    .map((edge) => edge.dataset["edge"])
    .filter((key) => key?.startsWith(graphClaimId(2)) === true);
  expect(edges).toHaveLength(2);
  expect(new Set(edges)).toEqual(
    new Set([
      `${graphClaimId(2)}|${graphFactId(2)}`,
      `${graphClaimId(2)}|${graphFactId(3)}`,
    ]),
  );
});

test("sources stay quiet until focused, and one document heads the claims", async () => {
  const page = graphPage();
  await mount("graph", {
    ...page,
    statements: page.statements.slice(0, 1),
    claims: page.claims.filter((claim) => claim.statementId === statementId(1)),
    citations: page.citations.filter(
      (edge) => edge.claimId !== graphClaimId(4),
    ),
  });
  // No source links at rest; each fact names its source on its card.
  expect(canvas().querySelectorAll("[data-provenance]")).toHaveLength(0);
  expect(node(`fact:${graphFactId(2)}`).textContent).toContain(
    "Ledger export.pdf",
  );
  // A single document is the claims column's heading, not a column.
  expect(canvas().querySelector('[data-node^="statement:"]')).toBeNull();
  expect(canvas().textContent).toContain("Witness statement.docx");
  // Focusing a source draws its facts' links and names how many there are.
  const source = node(`source:${sourceId(2)}`);
  expect(source.textContent).toContain("1 fact");
  fireEvent.click(source);
  expect(canvas().querySelectorAll("[data-provenance]")).toHaveLength(1);
  expect(dimmed(node(`fact:${graphFactId(2)}`))).toBe(false);
  expect(dimmed(node(`fact:${graphFactId(1)}`))).toBe(true);
});

test("clicking a claim docks the review's claim panel beside the focused graph", async () => {
  await mount("graph");
  fireEvent.click(node(`claim:${graphClaimId(2)}`));
  const pane = await screen.findByRole("complementary", {
    name: messages.avt.graph.claimTitle,
  });
  expect(within(pane).getAllByText(GRAPH_TEXT.payment).length).toBeGreaterThan(
    0,
  );
  // No backdrop: the graph stays, focused on the claim and its two records.
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(dimmed(node(`claim:${graphClaimId(2)}`))).toBe(false);
  expect(dimmed(node(`fact:${graphFactId(3)}`))).toBe(false);
  expect(dimmed(node(`claim:${graphClaimId(1)}`))).toBe(true);
  fireEvent.click(
    within(pane).getAllByRole("button", { name: messages.common.close })[0] ??
      panic("The docked panel has no close button"),
  );
  expect(
    screen.queryByRole("complementary", {
      name: messages.avt.graph.claimTitle,
    }),
  ).toBeNull();
});

test("a decision in the docked panel shows on the graph without reading the run again", async () => {
  const page = graphPage();
  const run = firstStatementRun(contradicted());
  await mount("graph", page, run);
  const client = clients.at(-1) ?? panic("No query client");
  // The graph read is live: its refetch is what this test counts.
  const unsubscribe = new InfiniteQueryObserver(client, {
    ...verificationGraphOptions({ workspaceId, listId: page.listId }),
    enabled: true,
    staleTime: Infinity,
  }).subscribe(() => undefined);
  const claim = run.claims.at(0) ?? panic("No claim in the run");
  const reviewed = {
    ...EMPTY_CLAIM_REVIEW,
    status: "reviewed",
    statusOrigin: "single",
    decidedAt: "2026-09-01T10:00:00Z",
    decidedBy: "user-graph",
    eventCount: 1,
  } as const;
  const seen: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        seen.push(`${request.method} ${pathname}`);
        if (request.method === "POST" && pathname.endsWith("/claim-reviews")) {
          return Response.json({ claimId: claim.id, review: reviewed });
        }
        if (pathname.endsWith("/verifications/graph")) {
          return Response.json({
            ...page,
            claims: page.claims.map((item) =>
              item.id === graphClaimId(2)
                ? { ...item, reviewStatus: "reviewed" }
                : item,
            ),
          });
        }
        return Response.json(
          { message: `Unexpected request ${request.method} ${pathname}` },
          { status: 500 },
        );
      },
      { preconnect: () => undefined },
    ),
  );
  try {
    fireEvent.click(node(`claim:${graphClaimId(2)}`));
    const pane = await screen.findByRole("complementary", {
      name: messages.avt.graph.claimTitle,
    });
    const settledMark = () =>
      node(`claim:${graphClaimId(2)}`).querySelector("svg") !== null;
    expect(settledMark()).toBe(false);
    fireEvent.click(
      within(pane).getByRole("button", { name: messages.avt.confirm.verdict }),
    );
    await waitFor(() => expect(settledMark()).toBe(true));
    // One write, one graph read; the run the panel shows is never read
    // again, and the panel stays open beside the graph.
    expect(seen).toEqual([
      `POST /v1/lists/${workspaceId}/claim-reviews`,
      `GET /v1/lists/${workspaceId}/verifications/graph`,
    ]);
    expect(
      client.getQueryState(verificationRunOptions(workspaceId, run.id).queryKey)
        ?.isInvalidated,
    ).toBe(false);
    expect(
      client
        .getQueryData(verificationRunOptions(workspaceId, run.id).queryKey)
        ?.claims.at(0)?.review?.status,
    ).toBe("reviewed");
    expect(
      screen.getByRole("complementary", {
        name: messages.avt.graph.claimTitle,
      }),
    ).toBeTruthy();
  } finally {
    unsubscribe();
  }
});

// The filters narrow one model, which the list form draws without the
// canvas's scroll frame (whose measuring happy-dom cannot lay out).
test("the filters narrow the claims and hide held facts", async () => {
  narrow = true;
  await mount("graph");
  const list = () =>
    screen.getByRole("region", { name: messages.avt.graph.listLabel });
  const claimShown = (text: string) =>
    within(list()).queryByRole("button", { name: new RegExp(text, "u") }) !==
    null;
  const verdict = screen.getByRole("combobox", {
    name: messages.avt.graph.filters.verdict,
  });
  await act(async () => {
    fireEvent.mouseDown(verdict, { button: 0 });
  });
  const conflicts = await screen.findByRole("option", {
    name: messages.avt.graph.filters.conflicts,
  });
  await act(async () => {
    fireEvent.pointerDown(conflicts, { pointerType: "mouse", button: 0 });
    fireEvent.click(conflicts);
  });
  await waitFor(() => {
    expect(claimShown(GRAPH_TEXT.board)).toBe(false);
  });
  expect(claimShown(GRAPH_TEXT.payment)).toBe(true);
  expect(claimShown(GRAPH_TEXT.meeting)).toBe(true);
  // The supporting fact only the supported claim linked goes with it.
  expect(within(list()).queryByText(GRAPH_TEXT.minutes)).toBeNull();
  expect(within(list()).getByText(GRAPH_TEXT.heldNote)).toBeTruthy();

  const held = screen.getByRole("switch", {
    name: messages.avt.graph.filters.heldFacts,
  });
  expect(held.getAttribute("aria-checked")).toBe("true");
  // The label is what a pointer clicks; the DOM test environment forwards
  // a click on the switch itself to the label's control a second time.
  await act(async () => {
    fireEvent.click(screen.getByText(messages.avt.graph.filters.heldFacts));
  });
  expect(held.getAttribute("aria-checked")).toBe("false");
  await waitFor(() => {
    expect(within(list()).queryByText(GRAPH_TEXT.heldNote) === null).toBe(true);
  });
  expect(claimShown(GRAPH_TEXT.meeting)).toBe(true);

  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.clearFilters }),
    );
  });
  await waitFor(() => {
    expect(claimShown(GRAPH_TEXT.board)).toBe(true);
  });
});

test("a narrow screen gets the list form of the same graph, not the canvas", async () => {
  narrow = true;
  await mount("graph");
  expect(screen.queryByTestId("avt-graph-canvas")).toBeNull();
  const list = screen.getByRole("region", {
    name: messages.avt.graph.listLabel,
  });
  expect(
    within(list).getByRole("heading", { name: /Witness statement\.docx/u }),
  ).toBeTruthy();
  const conflict = within(list)
    .getByRole("button", { name: new RegExp(GRAPH_TEXT.payment, "u") })
    .closest("li");
  const chips = within(conflict ?? panic("No claim row")).getAllByText(
    messages.avt.graph.relation.recordConflict,
  );
  expect(chips).toHaveLength(2);
  // Held and off-list facts say so in words, not by style alone.
  expect(
    within(list).getByText(new RegExp(GRAPH_TEXT.heldNote, "u")),
  ).toBeTruthy();
  expect(within(list).getAllByText(/Held/u).length).toBeGreaterThan(0);
});

test("the list form is also there for screen readers beside the canvas", async () => {
  await mount("graph");
  expect(
    screen.getByTestId("avt-graph-canvas").getAttribute("aria-hidden"),
  ).toBe("true");
  expect(
    screen.getByRole("region", { name: messages.avt.graph.listLabel }),
  ).toBeTruthy();
});

test("the chronology dates each fact only as precisely as it is known", async () => {
  await mount("chronology");
  const chronology = screen.getByTestId("avt-chronology");
  const rows = within(chronology)
    .getAllByRole("listitem")
    .filter((item) => item.parentElement?.tagName === "OL");
  const texts = rows.map((row) => row.textContent);
  const at = (text: string) =>
    texts.findIndex((content) => content.includes(text));
  // Year, then month, then days; the undated last.
  expect(at(GRAPH_TEXT.calendar)).toBeLessThan(at(GRAPH_TEXT.minutes));
  expect(at(GRAPH_TEXT.minutes)).toBeLessThan(at(GRAPH_TEXT.ledger));
  expect(at(GRAPH_TEXT.ledger)).toBeLessThan(at(GRAPH_TEXT.recalled));
  expect(at(GRAPH_TEXT.recalled)).toBeLessThan(at(GRAPH_TEXT.undatedFact));
  const monthRow = rows[at(GRAPH_TEXT.minutes)];
  const yearRow = rows[at(GRAPH_TEXT.calendar)];
  // A month is never shown as its stored first day, a year never as 1 Jan.
  expect(monthRow?.textContent).toContain("March 2021");
  expect(monthRow?.textContent).not.toMatch(/\b1\b/u);
  expect(yearRow?.firstElementChild?.textContent).toBe("2021");
  expect(
    within(chronology).getByRole("heading", {
      name: messages.avt.chronology.undated,
    }),
  ).toBeTruthy();
});

test("a chronology row's claim chip opens that claim", async () => {
  await mount("chronology");
  const chronology = screen.getByTestId("avt-chronology");
  fireEvent.click(
    within(chronology).getAllByRole("button", {
      name: new RegExp(GRAPH_TEXT.payment, "u"),
    })[0] ?? panic("No claim chip"),
  );
  const dialog = await screen.findByRole("dialog");
  expect(
    within(dialog).getAllByText(GRAPH_TEXT.payment).length,
  ).toBeGreaterThan(0);
});

test("a renamed source stands in the open graph under its new name", async () => {
  const page = graphPage();
  const client = await mount("graph", page);
  const renamed = {
    ...page,
    sources: page.sources.map((source) =>
      source.id === sourceId(1)
        ? { ...source, name: "Zápis z jednání.pdf" }
        : source,
    ),
  };
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json(renamed), {
      preconnect: () => undefined,
    }),
  );
  // The test client reads nothing on its own; the open graph is a live reader.
  const unsubscribe = new InfiniteQueryObserver(client, {
    ...verificationGraphOptions({ workspaceId, listId: page.listId }),
    enabled: true,
    staleTime: Infinity,
  }).subscribe(() => undefined);
  const names = () => canvas().textContent;
  expect(names()).toContain("Board minutes.pdf");
  await act(async () => {
    applyWorkspaceRealtimeQueryActions(
      client,
      getWorkspaceRealtimeQueryActions(
        resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.ENTITY),
        { workspaceId, queryClient: client },
      ),
    );
  });
  await waitFor(() => expect(names()).toContain("Zápis z jednání.pdf"));
  unsubscribe();
});
