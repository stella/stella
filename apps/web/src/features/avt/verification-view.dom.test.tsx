import * as React from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { panic } from "better-result";
import { plugin } from "bun";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  type Mock,
  mock,
  spyOn,
  test,
} from "bun:test";
import * as v from "valibot";

import { MODEL_RUN_CAP_CODES } from "@stll/api-contract/model-run-caps";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { FolioScrollEventDetail } from "@/lib/folio-scroll-event";

import type { OriginalDocxHostProps } from "./original-docx-host";
import type {
  ClaimState,
  ListItem,
  ReviewHistoryEntry,
  ReviewHistoryPage,
  VerificationRun,
} from "./types";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

// The build turns a `?worker&url` import into the emitted worker's URL; the
// original view's chunk only holds on to the file viewer's.
plugin({
  name: "worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
type RecordedRequest = { method: string; path: string; body: unknown };
// Background auth reads are answered and ignored; every other request must be
// one a test seeded a response for, so assertions see only product traffic.
const requests: RecordedRequest[] = [];
const unexpectedRequests: string[] = [];
const answers: (Response | Promise<Response>)[] = [];
let fetchBoundary: Mock<typeof globalThis.fetch>;
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { EditorState } = await import("@tiptap/pm/state");
const { EditorView } = await import("@tiptap/pm/view");
const { schema } = await import("@stll/folio-core/prosemirror");
const { createFolioAIEditSnapshot } = await import("@stll/folio-core/ai-edits");

const { OriginalDocxHostContext } = await import("./original-docx-host");
const { FOLIO_SCROLL_EVENT } = await import("@/lib/folio-scroll-event");

// Folio's host, faked where the original view takes its file viewer: it
// delivers the test's document to the `docxPlugins` the view hands the
// viewer, as Folio does on load, and paints the document's text as body runs
// carrying their ProseMirror positions. Real Folio pages neither load nor lay
// out under happy-dom.
let hostDocument: ProseMirrorNode | null = null;
// While set, the host is still loading its file, as the real viewer is
// before its query resolves.
let hostLoading: Promise<void> | null = null;
// The blocks the host was asked to scroll to. Like the real viewer, it hears
// scroll requests only once it is mounted.
const hostScrolls: FolioScrollEventDetail[] = [];
const FakeFolioHost = ({ docxPlugins, fieldId }: OriginalDocxHostProps) => {
  if (hostLoading !== null) {
    React.use(hostLoading);
  }
  const doc = hostDocument ?? panic("No document for the fake Folio host.");
  const plugins =
    docxPlugins ?? panic("The original view must hand Folio its plugins.");
  const paint = (node: HTMLDivElement | null) => {
    if (node === null) {
      return undefined;
    }
    const onScroll = (event: CustomEvent<FolioScrollEventDetail>) => {
      if (event.detail.fieldId === fieldId) {
        hostScrolls.push(event.detail);
      }
    };
    window.addEventListener(FOLIO_SCROLL_EVENT, onScroll);
    const content = document.createElement("div");
    content.className = "layout-page-content";
    doc.descendants((child, pos) => {
      if (child.isText && child.text !== undefined) {
        const run = document.createElement("span");
        run.dataset["pmStart"] = String(pos);
        run.dataset["pmEnd"] = String(pos + child.text.length);
        run.textContent = child.text;
        content.append(run);
      }
    });
    node.replaceChildren(content);
    // A real editor view over the document, which hands it to the host
    // plugins as Folio's does.
    const view = new EditorView(document.createElement("div"), {
      state: EditorState.create({ doc, plugins: [...plugins] }),
    });
    return () => {
      view.destroy();
      window.removeEventListener(FOLIO_SCROLL_EVENT, onScroll);
    };
  };
  return <div ref={paint} />;
};
const renderFakeFolioHost = (props: OriginalDocxHostProps) => (
  <FakeFolioHost {...props} />
);
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { InfiniteQueryObserver, QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { avtKeys, reviewHistoryOptions, verificationRunOptions } =
  await import("./queries");
const { toSafeId } = await import("@/lib/safe-id");
const { fileOptions } = await import("@/lib/files/queries");
const { workspaceFilesOptions } =
  await import("@/lib/workspaces/queries/entities");
const { useInspectorCommandStore } =
  await import("@/components/inspector/inspector-command-store");
const { PDF_CLAIM_BOX_ATTRIBUTE } = await import("./original-pdf-claim-box");
const { VerificationView } = await import("./verification-view");
const { STATE_META } = await import("./types");
const { EMPTY_CLAIM_REVIEW } = await import("./claim-review.logic");
const {
  makeClaim,
  makeRun,
  makeFact,
  factId,
  supported,
  contradicted,
  noCover,
  notVerifiable,
  recordConflict,
  WITNESS_STATEMENT_MARKED_TEXT,
  witnessStatementRun,
} = await import("./avt.test-fixtures");
const messages = (await import("@/i18n/langs/en.json")).default;
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const workspaceId = "0199a3c4-5b6d-7e8f-9a0b-000000009099";
const actorId = "0199a3c4-5b6d-7e8f-9a0b-000000009098";
const viewer = {
  id: actorId,
  activeOrganizationId: "organization",
  email: "reviewer@example.test",
  image: null,
  name: "Reviewer",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const at = "2026-09-01T10:00:00Z";
const clients: InstanceType<typeof QueryClient>[] = [];
beforeEach(() => {
  fetchBoundary = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname.startsWith("/api/auth/")) {
          return Response.json(null);
        }
        const text = await request.text();
        requests.push({
          method: request.method,
          path: pathname,
          body: text === "" ? null : JSON.parse(text),
        });
        const answer = answers.shift();
        if (answer === undefined) {
          unexpectedRequests.push(`${request.method} ${pathname}`);
          return panic(
            `Unexpected network request: ${request.method} ${pathname}`,
          );
        }
        return await answer;
      },
      { preconnect: () => undefined },
    ),
  );
});

afterEach(() => {
  mock.restore();
  cleanup();
  hostDocument = null;
  hostLoading = null;
  hostScrolls.length = 0;
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  const unexpected = unexpectedRequests.splice(0);
  const unused = answers.splice(0);
  requests.length = 0;
  expect(unexpected).toEqual([]);
  expect(unused).toHaveLength(0);
});
afterAll(async () => {
  fetchBoundary.mockRestore();
  await unregisterDomEnvironment();
});

const claimFixtures = {
  supported: {
    claim: makeClaim({
      suffix: 1,
      verdict: supported(),
      refs: [{ factEntityId: factId(1), rel: "supports" }],
    }),
    text: "The parties signed the agreement in July.",
    label: "Supported",
  },
  tension: {
    claim: makeClaim({
      suffix: 2,
      verdict: { state: "tension", score: 50, recordConflict: null },
      refs: [
        { factEntityId: factId(1), rel: "supports" },
        { factEntityId: factId(2), rel: "conflicts" },
      ],
    }),
    text: "The drawdown occurred during July.",
    label: "In tension",
  },
  contradicted: {
    claim: makeClaim({
      suffix: 3,
      verdict: contradicted(),
      refs: [{ factEntityId: factId(2), rel: "conflicts" }],
    }),
    text: "No payment was made in August.",
    label: "Contradicted",
  },
  nocover: {
    claim: makeClaim({ suffix: 4, verdict: noCover }),
    text: "The lender delivered written notice in June.",
    label: "No coverage",
  },
  recordconflict: {
    claim: makeClaim({ suffix: 5, verdict: recordConflict }),
    text: "The drawdown took place on 5 July 2021.",
    label: "Record conflict",
  },
  notverifiable: {
    claim: makeClaim({ suffix: 6, verdict: notVerifiable, type: "opinion" }),
    text: "The lender acted unfairly.",
    label: "Not verifiable",
  },
} satisfies Record<
  ClaimState,
  { claim: VerificationRun["claims"][number]; text: string; label: string }
>;

const seededRun = () => {
  const claims = Object.values(claimFixtures).map(({ claim, text }) => ({
    ...claim,
    text,
    anchor: {
      type: "docx-block",
      blockId: `b${String(claim.position)}`,
      start: 0,
      end: text.length,
    } as const,
  }));
  const run = makeRun(claims, [
    makeFact(1, { text: "The signed agreement provides for July drawdown." }),
    makeFact(2, { text: "The bank statement records an August drawdown." }),
    makeFact(5, { text: "The signed drawdown request is dated 5 July 2021." }),
    makeFact(6, { text: "The transfer receipt records 28 July 2021." }),
  ]);
  return {
    ...run,
    blocks: claims.map(
      ({ position, text }) =>
        ({
          ordinal: position,
          blockId: `b${String(position)}`,
          kind: "docx-block",
          pageNumber: null,
          text,
        }) satisfies VerificationRun["blocks"][number],
    ),
  };
};

const SeededVerification = ({ runId }: { runId: string }) => {
  const { data } = useQuery(verificationRunOptions(workspaceId, runId));
  return data === undefined ? null : (
    <VerificationView workspaceId={workspaceId} run={data} />
  );
};

/** `signedIn` mounts the view with its viewer, so the reads made per
 *  viewer (comments, the list's facts) run as they do in the app. */
const mount = async (run: VerificationRun = seededRun(), signedIn = false) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "owner");
  client.setQueryData(
    verificationRunOptions(workspaceId, run.id).queryKey,
    run,
  );
  const root = createRootRoute({ component: Outlet });
  const protectedRoute = createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { id: actorId } }),
    component: Outlet,
  });
  const home = createRoute({
    getParentRoute: () => protectedRoute,
    path: "/",
    component: () => <SeededVerification runId={run.id} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([home])]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const view = (
    <QueryClientProvider client={client}>
      <OriginalDocxHostContext value={renderFakeFolioHost}>
        <RouterProvider router={router} />
      </OriginalDocxHostContext>
    </QueryClientProvider>
  );
  render(
    <IntlProvider locale="en" messages={messages}>
      <FormattingProvider locale="en" timeZone="UTC">
        {signedIn ? (
          <AuthenticatedUserProvider user={viewer}>
            {view}
          </AuthenticatedUserProvider>
        ) : (
          view
        )}
      </FormattingProvider>
    </IntlProvider>,
  );
  return { client, run };
};

// A claim is a text run: its hidden button is the control, and the run
// around it holds the mark and what a screen reader hears.
const claimRun = (button: HTMLElement) =>
  button.closest<HTMLElement>('[data-slot="button-text-run"]') ??
  panic("A claim button sits in its text run");
const runText = (button: HTMLElement) => claimRun(button).textContent;
const runMark = (button: HTMLElement) =>
  claimRun(button).querySelector<HTMLElement>(":scope > span");

const claimButton = (suffix: number) => {
  const fixture = Object.values(claimFixtures).find(
    ({ claim }) => claim.position === suffix,
  );
  if (fixture === undefined) {
    panic(`Missing claim fixture ${String(suffix)}`);
  }
  return screen.getByRole("button", {
    name: (name) => name.startsWith(fixture.text),
  });
};
const selectClaim = (suffix: number) => fireEvent.click(claimButton(suffix));

/** Type a reason into the inline field and press Enter. Shift+Enter is a
 *  line break first, so only the plain Enter can send it. */
const giveReason = (label: string, reason: string) => {
  const field = screen.getByLabelText(label);
  fireEvent.change(field, { target: { value: reason } });
  const sent = requests.length;
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  expect(requests.length).toBe(sent);
  fireEvent.keyDown(field, { key: "Enter" });
};

test("the reader draws each stored block with its claims marked on the stored words", async () => {
  const { run } = await mount(witnessStatementRun());
  const marks = run.claims.map((claim) => {
    const mark = document.querySelector<HTMLElement>(`#avt-claim-${claim.id}`);
    if (mark === null) {
      return panic(`Missing claim mark ${claim.id}`);
    }
    return mark;
  });
  // The reader paragraph is keyed by the stored block id, and its text is the
  // stored text, so a claim's mark covers exactly the words it was anchored on.
  for (const stored of run.blocks) {
    const paragraph = document.querySelector<HTMLElement>(
      `[data-anchor="${stored.blockId}"]`,
    );
    expect(paragraph?.tagName).toBe("P");
    expect(
      paragraph?.textContent.startsWith(stored.text.slice(0, 20)) === true,
    ).toBe(true);
  }
  expect(
    // The button is the control; the run around it holds the span that
    // draws the mark over the words.
    marks.map((mark) =>
      [
        ...(mark
          .closest('[data-slot="button-text-run"]')
          ?.querySelector(":scope > span")?.childNodes ?? []),
      ]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent)
        .join(""),
    ),
  ).toEqual([...WITNESS_STATEMENT_MARKED_TEXT]);
  // The first claim in reading order starts selected; clicking another
  // selects it and opens its detail.
  expect(marks.at(0)?.getAttribute("aria-pressed")).toBe("true");
  const opinion = marks.at(5);
  if (opinion === undefined) {
    panic("Missing opinion claim mark");
  }
  fireEvent.click(opinion);
  expect(opinion.getAttribute("aria-pressed")).toBe("true");
  expect(marks.at(0)?.getAttribute("aria-pressed")).toBe("false");
  expect(
    screen
      .getAllByText("In my view the lender acted unfairly.")
      .some((node) => node.tagName === "BLOCKQUOTE"),
  ).toBe(true);
  expect(requests).toEqual([]);
});

test("a claim that crosses a line break reads in place, in the paragraph's order", async () => {
  const { run } = await mount(witnessStatementRun());
  const crossing = run.claims.find((claim) => claim.text.includes("\n"));
  const stored = run.blocks.find(
    (block) =>
      crossing?.anchor.type === "docx-block" &&
      block.blockId === crossing.anchor.blockId,
  );
  if (crossing === undefined || stored === undefined) {
    panic("The witness statement has a claim that crosses a line");
  }
  const paragraph = document.querySelector<HTMLElement>(
    `[data-anchor="${stored.blockId}"]`,
  );
  // The words read back in the stored order: every text node, outside what
  // only a screen reader hears, joined, is the stored text.
  if (paragraph === null) {
    panic("The claim's paragraph is drawn");
  }
  const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
  const ordered: Text[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (
      node instanceof Text &&
      node.parentElement?.closest(".sr-only") === null
    ) {
      ordered.push(node);
    }
  }
  expect(ordered.map((node) => node.textContent).join("")).toBe(stored.text);
  // The claim's words are a text run that wraps with the prose, never inside
  // a <button>, which is one atomic box and would lift them out of the line.
  const crossingRun = claimRun(
    document.querySelector<HTMLElement>(`#avt-claim-${crossing.id}`) ??
      panic("The crossing claim is drawn"),
  );
  const words = ordered.filter((node) => crossingRun.contains(node));
  expect(words.map((node) => node.textContent).join("")).toBe(crossing.text);
  expect(
    words.every((node) => node.parentElement?.closest("button") === null),
  ).toBe(true);
});

test("all verdicts expose their evidence and basis in the real detail panel, never a score", async () => {
  const { run } = await mount();
  const seededStates: string[] = run.claims.map(({ verdict }) => verdict.state);
  expect(seededStates.toSorted()).toEqual(Object.keys(STATE_META).toSorted());
  for (const { claim, text, label } of Object.values(claimFixtures)) {
    const suffix = claim.position;
    selectClaim(suffix);
    expect(claimButton(suffix).getAttribute("aria-pressed")).toBe("true");
    expect(runText(claimButton(suffix))).toContain(label);
    const quote = screen
      .getAllByText(text)
      .find((node) => node.tagName === "BLOCKQUOTE");
    if (quote?.parentElement === null || quote?.parentElement === undefined) {
      panic("Missing selected detail heading");
    }
    expect(within(quote.parentElement).getByText(label)).toBeTruthy();
    // The verdict shows as its category only; the score stays in the API.
    if (claim.verdict.score !== null) {
      expect(screen.queryByText(String(claim.verdict.score))).toBeNull();
    }
    if (suffix === 1) {
      expect(
        screen.getByText("The signed agreement provides for July drawdown."),
      ).toBeTruthy();
    }
    if (suffix === 4) {
      expect(screen.getByText(messages.avt.disposition.nocover)).toBeTruthy();
    }
    if (suffix === 6) {
      expect(screen.getByText("Not a verifiable assertion.")).toBeTruthy();
    }
    if (suffix === 5) {
      expect(
        screen.getByText(messages.avt.claimDetail.basis.verdictWithheld),
      ).toBeTruthy();
      expect(screen.getByText("5 July 2021")).toBeTruthy();
      expect(screen.getByText("28 July 2021")).toBeTruthy();
    }
  }
  expect(requests).toEqual([]);
});

test("a claim's qualifiers show beside its verdict and in its detail, and a silent record reads muted", async () => {
  const silentText = "I would have expected the board to minute it.";
  const widenedText = "I was on leave for the whole of August 2021.";
  const silent = {
    ...makeClaim({
      suffix: 1,
      verdict: noCover,
      qualifiers: [
        {
          kind: "record-silent",
          explanation:
            "The witness's own expectation; no minute would record it.",
          review: "routine",
        },
      ],
    }),
    text: silentText,
  };
  const widened = {
    ...makeClaim({
      suffix: 2,
      verdict: { state: "tension", score: 48, recordConflict: null },
      refs: [{ factEntityId: factId(1), rel: "conflicts" }],
      qualifiers: [
        {
          kind: "scope-mismatch",
          explanation: "The calendar covers 2 to 20 August only.",
          review: "needs-judgement",
        },
        { kind: "unsourced-only", explanation: null, review: "routine" },
        { kind: "rests-on-held", explanation: null, review: "needs-judgement" },
      ],
    }),
    text: widenedText,
  };
  const gap = {
    ...makeClaim({ suffix: 3, verdict: noCover }),
    text: "The lender delivered written notice in June.",
  };
  const claims = [silent, widened, gap].map((claim) => ({
    ...claim,
    anchor: {
      type: "docx-block",
      blockId: `b${String(claim.position)}`,
      start: 0,
      end: claim.text.length,
    } as const,
  }));
  await mount({
    ...makeRun(claims, [makeFact(1, { text: "Leave 2–20 August 2021." })]),
    blocks: claims.map(({ position, text }) => ({
      ordinal: position,
      blockId: `b${String(position)}`,
      kind: "docx-block" as const,
      pageNumber: null,
      text,
    })),
  });
  const mark = (text: string) =>
    screen.getByRole("button", { name: (name) => name.startsWith(text) });
  const detail = () => {
    const heading = screen
      .getAllByText((_, node) => node?.tagName === "BLOCKQUOTE")
      .at(0)?.parentElement;
    return heading ?? panic("Missing detail heading");
  };

  // The silent record reads muted in the document and its chip says why;
  // it is not offered as a gap to fill.
  expect(runMark(mark(silentText))?.className).toContain(
    "text-muted-foreground",
  );
  expect(runText(mark(silentText))).toContain(
    messages.avt.qualifiers.recordSilent.label,
  );
  fireEvent.click(mark(silentText));
  expect(
    within(detail()).getByText(messages.avt.states.nocover.silentChip),
  ).toBeTruthy();
  expect(
    screen.getByText(
      "The witness's own expectation; no minute would record it.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText(messages.avt.disposition.nocover)).toBeNull();

  // Plain missing coverage is a gap at full strength, said in one line.
  expect(runMark(mark(gap.text))?.className).not.toContain(
    "text-muted-foreground",
  );
  fireEvent.click(mark(gap.text));
  expect(screen.getByText(messages.avt.disposition.nocover)).toBeTruthy();

  // Every other qualifier is a chip beside the verdict. The detail adds a
  // line only for what the grader said; a rule is its chip's tooltip.
  fireEvent.click(mark(widenedText));
  for (const label of [
    messages.avt.qualifiers.scopeMismatch.label,
    messages.avt.qualifiers.unsourcedOnly.label,
    messages.avt.qualifiers.restsOnHeld.label,
  ]) {
    expect(within(detail()).getAllByText(label).length).toBeGreaterThan(0);
  }
  const notes = screen.getByRole("list", {
    name: messages.avt.qualifiers.heading,
  });
  expect(
    within(notes).getByText("The calendar covers 2 to 20 August only."),
  ).toBeTruthy();
  expect(
    within(notes).queryByText(messages.avt.qualifiers.unsourcedOnly.hint),
  ).toBeNull();
  expect(
    within(notes).queryByText(messages.avt.qualifiers.restsOnHeld.hint),
  ).toBeNull();
  expect(screen.queryByText("48")).toBeNull();
  // The fact card shows the same footing: it has no linked source, whatever
  // its medium says.
  expect(screen.getByText(messages.avt.factTier.unsourced.label)).toBeTruthy();
  // What a claim type means is a tooltip on its chip, not panel prose.
  expect(screen.queryByText(messages.avt.claimTypes.fact.hint)).toBeNull();
  expect(requests).toEqual([]);
});

test("single review reduces the attention queue while bulk acceptance only settles routine claims", async () => {
  const { client, run } = await mount();
  expect(screen.getByText("0/3")).toBeTruthy();
  const claim = run.claims.at(1);
  expect(claim).toBeDefined();
  if (claim === undefined) {
    panic("Missing seeded tension claim");
  }
  const reviewed = {
    ...EMPTY_CLAIM_REVIEW,
    status: "reviewed",
    statusOrigin: "single",
    decidedAt: at,
    decidedBy: actorId,
  } as const;
  answers.push(Response.json({ claimId: claim.id, review: reviewed }));
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.verification.showQueue }),
  );
  expect(claimButton(2).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.confirm.verdict }),
  );
  await waitFor(() =>
    expect(
      client
        .getQueryData(verificationRunOptions(workspaceId, run.id).queryKey)
        ?.claims.at(1)?.review,
    ).toEqual(reviewed),
  );
  expect(screen.getByText("1/3")).toBeTruthy();
  expect(requests.at(0)?.body).toEqual({
    runId: run.id,
    claimId: claim.id,
    event: { kind: "status", status: "reviewed" },
  });
  const routine = run.claims.filter(
    ({ verdict }) =>
      verdict.state === "supported" ||
      verdict.state === "nocover" ||
      verdict.state === "notverifiable",
  );
  const bulkReview = { ...reviewed, statusOrigin: "bulk" } as const;
  answers.push(
    Response.json({
      reviews: routine.map(({ id }) => ({ claimId: id, review: bulkReview })),
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Accept 3 routine claims" }),
  );
  // Polled assertions compare booleans: a failing matcher on a DOM node
  // pretty-prints the whole document and stalls the event loop.
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: /^Accept .*routine claim/u }) ===
        null,
    ).toBe(true),
  );
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests.at(1)?.body).toEqual({
    runId: run.id,
    claimIds: routine.map(({ id }) => id),
  });
  const cached = client.getQueryData(
    verificationRunOptions(workspaceId, run.id).queryKey,
  );
  for (const index of [2, 4]) {
    expect(cached?.claims.at(index)?.review).toBeNull();
  }
  await waitFor(() =>
    expect(
      client
        .getQueryData(verificationRunOptions(workspaceId, run.id).queryKey)
        ?.claims.at(5)?.review,
    ).toEqual(bulkReview),
  );
  selectClaim(6);
  expect(screen.getByText(/^Accepted as routine/u)).toBeTruthy();
});

test("a governing record changes the verdict and escalation keeps the conflict open with review disabled", async () => {
  const { client, run } = await mount();
  selectClaim(5);
  const claim = run.claims.at(4);
  if (claim === undefined) {
    panic("Missing seeded record conflict claim");
  }
  const governed = {
    ...EMPTY_CLAIM_REVIEW,
    recordConflictResolution: { kind: "governed", factEntityId: factId(5) },
    decidedAt: at,
    decidedBy: actorId,
  } as const;
  answers.push(Response.json({ claimId: claim.id, review: governed }));
  /** The run read again after a record conflict changes, as the server
   *  answers whether the claim needs attention. */
  const serveAttention = (needsAttention: boolean) => {
    act(() => {
      client.setQueryData(
        verificationRunOptions(workspaceId, run.id).queryKey,
        (current) =>
          current === undefined
            ? current
            : {
                ...current,
                claims: current.claims.map((each) =>
                  each.id === claim.id ? { ...each, needsAttention } : each,
                ),
              },
      );
    });
  };
  const governingButton = screen
    .getAllByRole("button", {
      name: messages.avt.claimDetail.recordConflict.treatAsGoverningRecord,
    })
    .at(0);
  if (governingButton === undefined) {
    panic("Missing governing record action");
  }
  fireEvent.click(governingButton);
  // Governing changes the verdict, so nothing is sent until the reviewer
  // says why: a blank reason is refused next to the field, and Escape steps
  // back without recording anything.
  giveReason(messages.avt.reason.govern, "   ");
  expect(screen.getByText(messages.avt.reason.required)).toBeTruthy();
  fireEvent.keyDown(screen.getByLabelText(messages.avt.reason.govern), {
    key: "Escape",
  });
  expect(screen.queryByLabelText(messages.avt.reason.govern)).toBeNull();
  expect(requests).toEqual([]);
  fireEvent.click(governingButton);
  giveReason(messages.avt.reason.govern, "  The signed request governs. ");
  await waitFor(() =>
    expect(
      client
        .getQueryData(verificationRunOptions(workspaceId, run.id).queryKey)
        ?.claims.at(4)?.review,
    ).toEqual(governed),
  );
  expect(requests.at(0)).toEqual({
    method: "POST",
    path: `/v1/lists/${workspaceId}/claim-reviews`,
    body: {
      runId: run.id,
      claimId: claim.id,
      event: {
        kind: "record-conflict",
        resolution: { kind: "governed", factEntityId: factId(5) },
        reason: "The signed request governs.",
      },
    },
  });
  expect(runText(claimButton(5))).toContain("Supported");
  // Governing reads the run again, and the server answers that the claim
  // no longer needs attention; the tiles follow its answer.
  serveAttention(false);
  await waitFor(() => expect(screen.queryByText("0/2") === null).toBe(false));
  expect(
    screen.getByText(messages.avt.claimDetail.basis.verdictWithheld),
  ).toBeTruthy();
  expect(screen.getAllByText("5 July 2021").length).toBeGreaterThan(0);
  expect(screen.getByText("28 July 2021")).toBeTruthy();
  const escalated = {
    ...EMPTY_CLAIM_REVIEW,
    recordConflictResolution: { kind: "escalated" },
    decidedAt: at,
    decidedBy: actorId,
  } as const;
  answers.push(Response.json({ claimId: claim.id, review: escalated }));
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.avt.claimDetail.recordConflict.flagForEvidenceTeam,
    }),
  );
  giveReason(messages.avt.reason.escalate, "Both records need the originals.");
  await waitFor(() =>
    expect(
      screen.getByText(messages.avt.claimDetail.recordConflict.escalatedNotice),
    ).toBeTruthy(),
  );
  await waitFor(() =>
    expect(
      client
        .getQueryData(verificationRunOptions(workspaceId, run.id).queryKey)
        ?.claims.at(4)?.review,
    ).toEqual(escalated),
  );
  expect(requests.at(1)).toEqual({
    method: "POST",
    path: `/v1/lists/${workspaceId}/claim-reviews`,
    body: {
      runId: run.id,
      claimId: claim.id,
      event: {
        kind: "record-conflict",
        resolution: { kind: "escalated" },
        reason: "Both records need the originals.",
      },
    },
  });
  expect(
    screen
      .getByRole("button", { name: messages.avt.confirm.recordConflict })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  expect(runText(claimButton(5))).toContain("Record conflict");
  // Escalating reads the run again, and the conflict needs attention again.
  serveAttention(true);
  await waitFor(() => expect(screen.queryByText("0/3") === null).toBe(false));
  expect(
    screen.getByText(messages.avt.claimDetail.basis.verdictWithheld),
  ).toBeTruthy();
  expect(screen.getByText("5 July 2021")).toBeTruthy();
  expect(screen.getByText("28 July 2021")).toBeTruthy();
});

test("a document's record is pre-selected over a witness's account, and the reviewer still confirms it", async () => {
  const run = seededRun();
  const withSuggestion = {
    ...run,
    claims: run.claims.map((claim) =>
      claim.position === 5
        ? { ...claim, suggestedGoverningFactId: factId(6) }
        : claim,
    ),
  };
  const { client } = await mount(withSuggestion);
  selectClaim(5);
  const claim = withSuggestion.claims.at(4);
  if (claim === undefined) {
    panic("Missing seeded record conflict claim");
  }

  // The suggestion is shown, not applied: the verdict stays withheld and
  // nothing is sent until the reviewer confirms.
  expect(
    screen.getByText(messages.avt.claimDetail.recordConflict.suggestedNotice),
  ).toBeTruthy();
  expect(screen.getByText(messages.common.suggested)).toBeTruthy();
  expect(runText(claimButton(5))).toContain("Record conflict");
  expect(requests).toEqual([]);
  const confirm = screen.getByRole("button", {
    name: messages.avt.claimDetail.recordConflict.confirmGoverningRecord,
  });
  // The other record keeps its plain action.
  expect(
    screen.getAllByRole("button", {
      name: messages.avt.claimDetail.recordConflict.treatAsGoverningRecord,
    }),
  ).toHaveLength(1);

  const governed = {
    ...EMPTY_CLAIM_REVIEW,
    recordConflictResolution: { kind: "governed", factEntityId: factId(6) },
    decidedAt: at,
    decidedBy: actorId,
  } as const;
  answers.push(Response.json({ claimId: claim.id, review: governed }));
  fireEvent.click(confirm);
  // Confirming the suggestion still sets the verdict, so it takes a reason.
  giveReason(messages.avt.reason.govern, "The bank ledger is the record.");
  await waitFor(() =>
    expect(
      client
        .getQueryData(
          verificationRunOptions(workspaceId, withSuggestion.id).queryKey,
        )
        ?.claims.at(4)?.review,
    ).toEqual(governed),
  );
  expect(requests).toEqual([
    {
      method: "POST",
      path: `/v1/lists/${workspaceId}/claim-reviews`,
      body: {
        runId: withSuggestion.id,
        claimId: claim.id,
        event: {
          kind: "record-conflict",
          resolution: { kind: "governed", factEntityId: factId(6) },
          reason: "The bank ledger is the record.",
        },
      },
    },
  ]);
  // Once chosen, the suggestion is no longer shown as one.
  expect(
    screen.queryByText(messages.avt.claimDetail.recordConflict.suggestedNotice),
  ).toBeNull();
});

test("a verdict resting only on testimony says so beside it and in its sign-off", async () => {
  const text = "The ward was told of the change on 3 May.";
  const claim = {
    ...makeClaim({
      suffix: 1,
      verdict: supported(),
      refs: [{ factEntityId: factId(1), rel: "supports" }],
      qualifiers: [
        { kind: "testimony-only", explanation: null, review: "routine" },
      ],
    }),
    text,
    anchor: {
      type: "docx-block",
      blockId: "b1",
      start: 0,
      end: text.length,
    } as const,
  };
  const run = makeRun([claim], [makeFact(1, { text: "Told on 3 May." })]);
  await mount({
    ...run,
    factStandings: [
      {
        factEntityId: factId(1),
        scoring: "included" as const,
        tier: "testimony" as const,
      },
    ],
    blocks: [
      {
        ordinal: 1,
        blockId: "b1",
        kind: "docx-block" as const,
        pageNumber: null,
        text,
      },
    ],
  });
  fireEvent.click(
    screen.getByRole("button", { name: (name) => name.startsWith(text) }),
  );
  expect(
    screen.getAllByText(messages.avt.qualifiers.testimonyOnly.label).length,
  ).toBeGreaterThan(0);
  // Its rule is the chip's tooltip, not a line in the panel.
  expect(
    screen.queryByText(messages.avt.qualifiers.testimonyOnly.hint),
  ).toBeNull();
  expect(screen.getByText(messages.avt.disposition.testimonyOnly)).toBeTruthy();
  // The fact card names its footing.
  expect(screen.getByText(messages.avt.factTier.testimony.label)).toBeTruthy();
  expect(requests).toEqual([]);
});

test("a rejected review restores the claim and attention queue and surfaces the failed save", async () => {
  const { client, run } = await mount();
  selectClaim(2);
  const pendingReview = Promise.withResolvers<Response>();
  answers.push(pendingReview.promise);
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.confirm.verdict }),
  );
  await waitFor(() => expect(screen.getByText("1/3")).toBeTruthy());
  expect(runText(claimButton(2))).toContain("reviewed");
  await waitFor(() => expect(requests).toHaveLength(1));
  pendingReview.resolve(
    Response.json(
      { code: "INTERNAL_SERVER_ERROR", message: "Review service unavailable" },
      { status: 500 },
    ),
  );
  await waitFor(() =>
    expect(screen.getByText(messages.avt.save.failed)).toBeTruthy(),
  );
  expect(screen.getByText("0/3")).toBeTruthy();
  expect(
    client
      .getQueryData(verificationRunOptions(workspaceId, run.id).queryKey)
      ?.claims.at(1)?.review,
  ).toBeNull();
  expect(runText(claimButton(2))).not.toContain("reviewed");
  expect(
    screen
      .getByRole("button", { name: messages.avt.confirm.verdict })
      .hasAttribute("disabled"),
  ).toBe(false);
});

test("a DOCX and a PDF verification both offer their original beside the reading view", async () => {
  await mount();
  const views = messages.avt.verification.documentView;
  expect(
    screen
      .getByRole("tablist", { name: views.label })
      .textContent.includes(views.original),
  ).toBe(true);
  expect(
    screen
      .getByRole("tab", { name: views.reading })
      .getAttribute("aria-selected"),
  ).toBe("true");
  cleanup();

  const docx = seededRun();
  await mount({
    ...docx,
    claims: docx.claims.map((claim) => ({
      ...claim,
      anchor: {
        type: "pdf-page" as const,
        pageNumber: claim.position,
        start: claim.anchor.start,
        end: claim.anchor.end,
      },
    })),
    blocks: docx.blocks.map((block) => ({
      ...block,
      kind: "pdf-page" as const,
      pageNumber: block.ordinal,
    })),
  });
  expect(
    screen
      .getByRole("tablist", { name: views.label })
      .textContent.includes(views.original),
  ).toBe(true);
  expect(
    screen
      .getByRole("tab", { name: views.reading })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(claimButton(1).getAttribute("aria-pressed")).toBe("true");
  expect(requests).toEqual([]);
});

const nextFrame = async () => {
  await act(
    async () =>
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          resolve();
        });
      }),
  );
};

const paintedRun = (text: string) =>
  [...document.querySelectorAll<HTMLElement>(".layout-page-content span")].find(
    (span) => span.textContent === text,
  ) ?? panic(`Missing painted run: ${text}`);

test("the original locates claims in the document Folio loads, and a click on a claim's painted words selects it", async () => {
  const doc = schema.node("doc", undefined, [
    schema.node("paragraph", { paraId: "1A2B3C4D" }, [
      schema.text("The lease was signed on 3 March 2021."),
    ]),
    schema.node("paragraph", { paraId: "5E6F7A8B" }, [
      schema.text("Rent fell due monthly."),
    ]),
  ]);
  const blocks = createFolioAIEditSnapshot(doc).blocks.map(
    (block, ordinal): VerificationRun["blocks"][number] => ({
      ordinal,
      blockId: block.id,
      kind: "docx-block",
      pageNumber: null,
      text: block.text,
    }),
  );
  const lease = blocks[0] ?? panic("Expected two stored blocks");
  const rent = blocks[1] ?? panic("Expected two stored blocks");
  const anchored = (
    suffix: number,
    verdict: VerificationRun["claims"][number]["verdict"],
    block: VerificationRun["blocks"][number],
  ) => ({
    ...makeClaim({
      suffix,
      verdict,
      anchor: {
        type: "docx-block",
        blockId: block.blockId,
        start: 0,
        end: block.text.length,
      },
    }),
    text: block.text,
  });
  const unplaced = {
    ...makeClaim({
      suffix: 3,
      verdict: noCover,
      anchor: { type: "docx-block", blockId: "absent", start: 0, end: 6 },
    }),
    text: "Notice was never served.",
  };
  hostDocument = doc;
  await mount({
    ...makeRun([
      anchored(1, supported(), lease),
      anchored(2, contradicted(), rent),
      unplaced,
    ]),
    blocks,
  });
  const views = messages.avt.verification.documentView;
  const readingClaim = (text: string) =>
    screen.getByRole("button", { name: (name) => name.startsWith(text) });

  fireEvent.click(screen.getByRole("tab", { name: views.original }));
  // Claims are resolved only once the plugin has the loaded document: the
  // one anchored outside it is then listed under the pages.
  const unplacedButton = await screen.findByRole("button", {
    name: (name) => name.startsWith(unplaced.text),
  });
  expect(
    screen.getByText("1 claim was not located in the original"),
  ).toBeTruthy();
  expect(unplacedButton.getAttribute("aria-pressed")).toBe("false");

  // happy-dom lays nothing out: each claim's words report one box.
  const getClientRects = spyOn(
    Range.prototype,
    "getClientRects",
  ).mockImplementation(function (this: Range) {
    const box = this.toString().startsWith("Rent")
      ? new DOMRect(100, 80, 120, 16)
      : new DOMRect(100, 40, 120, 16);
    return Object.assign([box], { item: () => box });
  });
  try {
    // The ranges are rebuilt on the frame after the claims are placed.
    await nextFrame();
    // A click beside the words selects nothing.
    fireEvent.click(paintedRun(rent.text), { clientX: 10, clientY: 88 });
    fireEvent.click(screen.getByRole("tab", { name: views.reading }));
    expect(readingClaim(lease.text).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("tab", { name: views.original }));
    await screen.findByText("1 claim was not located in the original");
    await nextFrame();
    // A click on a claim's painted words selects that claim.
    fireEvent.click(paintedRun(rent.text), { clientX: 150, clientY: 88 });
  } finally {
    getClientRects.mockRestore();
  }
  fireEvent.click(screen.getByRole("tab", { name: views.reading }));
  expect(readingClaim(rent.text).getAttribute("aria-pressed")).toBe("true");
  expect(readingClaim(lease.text).getAttribute("aria-pressed")).toBe("false");
});

test("a step taken while the original is still loading scrolls the viewer once it has the document", async () => {
  hostDocument = schema.node("doc", undefined, [
    schema.node("paragraph", undefined, [schema.text("The deed.")]),
  ]);
  let finishLoading = () => {};
  hostLoading = new Promise<void>((resolve) => {
    finishLoading = resolve;
  });
  const claims = [1, 2].map((suffix) =>
    makeClaim({ suffix, verdict: contradicted() }),
  );
  const run = {
    ...makeRun(claims, []),
    blocks: claims.map((claim): VerificationRun["blocks"][number] => ({
      ordinal: claim.position,
      blockId: `b${String(claim.position)}`,
      kind: "docx-block",
      pageNumber: null,
      text: claim.text,
    })),
  };
  await mount(run);
  const contradictedTile =
    screen
      .getAllByRole("button")
      .find(
        (button) =>
          button.textContent === `2${claimFixtures.contradicted.label}`,
      ) ?? panic("Missing the contradicted tile");
  fireEvent.click(contradictedTile);
  fireEvent.click(
    screen.getByRole("tab", {
      name: messages.avt.verification.documentView.original,
    }),
  );

  // The viewer is still loading; the stepper already moves the selection.
  const [nextMatch] = await screen.findAllByRole("button", {
    name: messages.common.nextMatch,
  });
  fireEvent.click(nextMatch ?? panic("Missing the next-match button"));
  expect(hostScrolls).toEqual([]);

  await act(async () => {
    finishLoading();
    await hostLoading;
  });
  await waitFor(() => {
    expect(hostScrolls).toEqual([{ blockId: "b2", fieldId: run.fileFieldId }]);
  });
});

/** The seeded run, its claims anchored on the pages of a PDF. */
const seededPdfRun = (): VerificationRun => {
  const run = seededRun();
  return {
    ...run,
    claims: run.claims.map((claim) => ({
      ...claim,
      anchor: {
        type: "pdf-page" as const,
        pageNumber: 1,
        start: claim.anchor.start,
        end: claim.anchor.end,
      },
    })),
    blocks: [
      {
        ordinal: 0,
        blockId: "p1",
        kind: "pdf-page" as const,
        pageNumber: 1,
        text: run.claims.map((claim) => claim.text).join("\n"),
      },
    ],
  };
};

const seedPdfFile = async (
  client: InstanceType<typeof QueryClient>,
  run: VerificationRun,
  bytes: Uint8Array,
) => {
  client.setQueryData(
    fileOptions({
      workspaceId,
      fieldId: run.fileFieldId,
      purpose: "display",
    }).queryKey,
    {
      fileId: "0199a3c4-5b6d-7e8f-9a0b-000000009097",
      fileName: "statement.pdf",
      mimeType: "application/pdf",
      originalMimeType: "application/pdf",
      buffer: bytes.slice().buffer,
    },
  );
};

const onePagePdf = () => {
  const pdf = new PdfFixture();
  pdf
    .addPage({ size: "letter" })
    .drawText("The parties signed the agreement in July.", {
      x: 72,
      y: 700,
      size: 12,
    });
  return pdf.bytes();
};

const openOriginal = () => {
  fireEvent.click(
    screen.getByRole("tab", {
      name: messages.avt.verification.documentView.original,
    }),
  );
};

test("the original PDF mounts its viewer and claim boxes inside the PDF store", async () => {
  // happy-dom lays nothing out: the pane reports a width to fit the pages to.
  const clientWidth =
    Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth") ??
    panic("happy-dom defines clientWidth");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 640,
  });
  // What the viewer's error boundaries caught. PDF.js cannot draw pages
  // under happy-dom, so the file viewer itself reports a failed load; what
  // must never reach a boundary is a viewer part read outside its store.
  const caught: unknown[] = [];
  const consoleError = spyOn(console, "error").mockImplementation(
    (...args: unknown[]) => {
      caught.push(...args.filter((arg) => arg instanceof Error));
    },
  );
  try {
    const run = seededPdfRun();
    const { client } = await mount(run);
    await seedPdfFile(client, run, onePagePdf());
    openOriginal();
    // The viewer mounts once the seeded file is read, which can take more than
    // a couple of frames on a loaded runner.
    await waitFor(() => {
      expect(document.querySelector("[data-avt-original-pdf]") === null).toBe(
        false,
      );
    });
    await waitFor(() => {
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: ["pdf-document"] })
          .map((query) => query.queryKey.at(-1)),
      ).toContain("document");
    });
    expect(
      caught.filter(
        (error) =>
          error instanceof Error && error.message.includes("PDFProvider"),
      ),
    ).toEqual([]);
  } finally {
    consoleError.mockRestore();
    Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
  }
});

test("going to a PDF claim whose box is drawn leaves the scrolling to the box", async () => {
  const run = seededPdfRun();
  await mount(run);
  const requested: number[] = [];
  const { requestPdfPageScroll } = useInspectorCommandStore.getState();
  useInspectorCommandStore.setState({
    requestPdfPageScroll: ({ pageNumber }) => {
      requested.push(pageNumber);
    },
  });
  const boxes: HTMLElement[] = [];
  try {
    // A selected claim, so opening the original goes to it.
    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        'button[aria-pressed="false"]',
      ) ?? panic("Missing a verdict tile"),
    );

    // No box drawn yet: the page is requested, and the box follows it.
    openOriginal();
    expect(requested).toEqual([1]);

    // Every claim's box is drawn: only the box scrolls, no page request.
    for (const claim of run.claims) {
      const box = document.createElement("div");
      box.setAttribute(PDF_CLAIM_BOX_ATTRIBUTE, claim.id);
      document.body.append(box);
      boxes.push(box);
    }
    fireEvent.click(
      screen.getByRole("tab", {
        name: messages.avt.verification.documentView.reading,
      }),
    );
    openOriginal();
    expect(requested).toEqual([1]);
  } finally {
    for (const box of boxes) {
      box.remove();
    }
    useInspectorCommandStore.setState({ requestPdfPageScroll });
  }
});

test("page text that cannot be read shows a retryable failure, not every claim as not located", async () => {
  const run = seededPdfRun();
  const { client } = await mount(run);
  // The page texts are read as soon as the original opens.
  client.setQueryDefaults(avtKeys.all(workspaceId), { enabled: true });
  // Bytes no PDF reader accepts: the page-text read fails.
  await seedPdfFile(client, run, new TextEncoder().encode("not a pdf"));
  openOriginal();

  const failure = await screen.findByRole("alert");
  expect(failure.textContent).toContain(
    messages.avt.verification.pdfTextFailed,
  );
  expect(screen.queryByText(/not located in the original/u)).toBeNull();

  const pagesQuery = () =>
    client
      .getQueryCache()
      .findAll({
        queryKey: [...avtKeys.all(workspaceId), "original-pdf-pages"],
      })
      .at(0)?.state;
  const failuresBefore = pagesQuery()?.errorUpdateCount ?? 0;
  fireEvent.click(
    within(failure).getByRole("button", { name: messages.common.retry }),
  );
  await waitFor(() => {
    expect(pagesQuery()?.errorUpdateCount).toBe(failuresBefore + 1);
  });
  expect(screen.getByRole("alert").textContent).toContain(
    messages.avt.verification.pdfTextFailed,
  );
});

test("needs evidence keeps a claim open, gets its own queue filter, and stays out of routine acceptance", async () => {
  const { client, run } = await mount();
  expect(
    screen.getByRole("button", { name: "Accept 3 routine claims" }),
  ).toBeTruthy();
  selectClaim(4);
  const claim = run.claims.at(3) ?? panic("Missing seeded no-coverage claim");
  const needsEvidence = {
    ...EMPTY_CLAIM_REVIEW,
    status: "needs-evidence",
    statusOrigin: "single",
    decidedAt: at,
    decidedBy: actorId,
    eventCount: 1,
  } as const;
  answers.push(Response.json({ claimId: claim.id, review: needsEvidence }));
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.avt.review.status.needsEvidence,
    }),
  );
  await waitFor(() =>
    expect(
      client
        .getQueryData(verificationRunOptions(workspaceId, run.id).queryKey)
        ?.claims.at(3)?.review,
    ).toEqual(needsEvidence),
  );
  expect(requests.at(0)?.body).toEqual({
    runId: run.id,
    claimId: claim.id,
    event: { kind: "status", status: "needs-evidence" },
  });
  // Not a decision: the claim is still open, so routine acceptance leaves it
  // to whoever marked it.
  expect(
    screen.getByRole("button", { name: "Accept 2 routine claims" }),
  ).toBeTruthy();
  const filter = screen.getByRole("button", {
    name: `${messages.avt.review.status.needsEvidence} 1`,
  });
  selectClaim(1);
  fireEvent.click(filter);
  expect(filter.getAttribute("aria-pressed")).toBe("true");
  // The filter takes the reader to the claim it lists.
  expect(claimButton(4).getAttribute("aria-pressed")).toBe("true");
});

test("a claim's history opens from one row and reads who did what, why, and what changed", async () => {
  const seeded = seededRun();
  const claimIndex = 2;
  const target = seeded.claims.at(claimIndex) ?? panic("Missing claim");
  const run = {
    ...seeded,
    claims: seeded.claims.map((claim, index) =>
      index === claimIndex
        ? {
            ...claim,
            review: {
              ...EMPTY_CLAIM_REVIEW,
              override: "supported",
              decidedAt: at,
              decidedBy: actorId,
              eventCount: 2,
            },
          }
        : claim,
    ),
  } satisfies VerificationRun;
  const { client } = await mount(run);
  const entry = (
    id: number,
    fields: Pick<
      ReviewHistoryEntry,
      "actor" | "action" | "reason" | "before" | "after"
    >,
  ): ReviewHistoryEntry => ({
    id: toSafeId<"legalListClaimReviewEvent">(
      `0199a3c4-5b6d-7e8f-9a0b-00000000710${String(id)}`,
    ),
    claimId: target.id,
    kind: fields.action.kind,
    createdAt: `2026-09-0${String(id)}T10:00:00.000Z`,
    carriedFrom: null,
    ...fields,
  });
  const page = {
    items: [
      entry(2, {
        actor: {
          type: "member",
          id: actorId,
          name: "Dana Reviewer",
          image: null,
        },
        action: { kind: "override", state: "supported" },
        reason: { type: "given", text: "The later ledger entry corrects it." },
        before: { verdict: "contradicted", override: "tension", status: null },
        after: { verdict: "contradicted", override: "supported", status: null },
      }),
      entry(1, {
        actor: { type: "former" },
        action: { kind: "override", state: "tension" },
        reason: { type: "unrecorded" },
        before: { verdict: "contradicted", override: null, status: null },
        after: { verdict: "contradicted", override: "tension", status: null },
      }),
    ],
    nextCursor: null,
    limit: 50,
    reviewers: {
      type: "complete",
      items: [{ id: actorId, name: "Dana Reviewer", image: null }],
    },
  } satisfies ReviewHistoryPage;
  client.setQueryData(
    reviewHistoryOptions({ workspaceId, runId: run.id, claimId: target.id })
      .queryKey,
    { pages: [page], pageParams: [null] },
  );
  selectClaim(3);
  const toggle = screen.getByRole("button", { name: /^History/u });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.textContent).toContain("2");
  expect(screen.queryByText("Dana Reviewer")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("Dana Reviewer")).toBeTruthy();
  expect(screen.getByText(messages.avt.history.formerMember)).toBeTruthy();
  expect(
    screen.getAllByText(messages.avt.history.actions.overridden),
  ).toHaveLength(2);
  expect(screen.getByText("The later ledger entry corrects it.")).toBeTruthy();
  expect(screen.getByText(messages.avt.history.reasonUnrecorded)).toBeTruthy();
  // The newest entry reads the verdict it found and the one it left.
  const newest = screen.getByText("Dana Reviewer").closest("li");
  const changes = within(newest ?? panic("No history entry")).getAllByText(
    /^(In tension|Supported)$/u,
  );
  expect(changes.map((badge) => badge.textContent)).toEqual([
    messages.avt.states.tension.chip,
    messages.avt.states.supported.chip,
  ]);
  expect(requests).toEqual([]);
});

test("a review decision never reads its run again and reads its open history once", async () => {
  const { client, run } = await mount();
  const claim = run.claims.at(1) ?? panic("Missing seeded tension claim");
  const history = (items: ReviewHistoryPage["items"]) =>
    ({
      items,
      nextCursor: null,
      limit: 50,
      reviewers: { type: "complete", items: [] },
    }) satisfies ReviewHistoryPage;
  const historyOptions = reviewHistoryOptions({
    workspaceId,
    runId: run.id,
    claimId: claim.id,
  });
  client.setQueryData(historyOptions.queryKey, {
    pages: [history([])],
    pageParams: [null],
  });
  // The test client reads nothing on its own; the history open beside the
  // claim is a live reader here, so its refresh is what this test counts.
  const unsubscribe = new InfiniteQueryObserver(client, {
    ...historyOptions,
    enabled: true,
    staleTime: Infinity,
  }).subscribe(() => undefined);
  selectClaim(2);
  expect(requests).toEqual([]);
  const reviewed = {
    ...EMPTY_CLAIM_REVIEW,
    status: "reviewed",
    statusOrigin: "single",
    decidedAt: at,
    decidedBy: actorId,
    eventCount: 1,
  } as const;
  answers.push(Response.json({ claimId: claim.id, review: reviewed }));
  answers.push(Response.json(history([])));
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.confirm.verdict }),
  );
  // The decision writes the claim's review into the run in place: the run is
  // never read again. The review history open beside it is read once.
  await waitFor(() =>
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `POST /v1/lists/${workspaceId}/claim-reviews`,
      `GET /v1/lists/${workspaceId}/claim-reviews`,
    ]),
  );
  await act(async () => {
    await Promise.resolve();
  });
  unsubscribe();
  expect(requests).toHaveLength(2);
  expect(
    client
      .getQueryData(verificationRunOptions(workspaceId, run.id).queryKey)
      ?.claims.at(1)?.review,
  ).toEqual(reviewed);
  expect(
    client.getQueryState(verificationRunOptions(workspaceId, run.id).queryKey)
      ?.isInvalidated,
  ).toBe(false);
});

test("decisions carried from the previous run sit under one divider naming that run", async () => {
  const seeded = seededRun();
  const target = seeded.claims.at(0) ?? panic("Missing claim");
  const run = {
    ...seeded,
    claims: seeded.claims.map((claim) =>
      claim.id === target.id
        ? {
            ...claim,
            review: {
              ...EMPTY_CLAIM_REVIEW,
              status: "reviewed",
              statusOrigin: "single",
              decidedAt: at,
              decidedBy: actorId,
              eventCount: 2,
            },
          }
        : claim,
    ),
  } satisfies VerificationRun;
  const { client } = await mount(run);
  const previousRunId = toSafeId<"legalListVerificationRun">(
    "0199a3c4-5b6d-7e8f-9a0b-000000008001",
  );
  const member = {
    type: "member",
    id: actorId,
    name: "Dana Reviewer",
    image: null,
  } as const;
  const page = {
    items: [
      {
        id: toSafeId<"legalListClaimReviewEvent">(
          "0199a3c4-5b6d-7e8f-9a0b-000000007202",
        ),
        claimId: target.id,
        kind: "note",
        actor: member,
        createdAt: "2026-09-02T10:00:00.000Z",
        action: { kind: "note", note: "Written on this run." },
        reason: { type: "none" },
        before: { verdict: "supported", override: null, status: "reviewed" },
        after: { verdict: "supported", override: null, status: "reviewed" },
        carriedFrom: null,
      },
      {
        id: toSafeId<"legalListClaimReviewEvent">(
          "0199a3c4-5b6d-7e8f-9a0b-000000007201",
        ),
        claimId: target.id,
        kind: "status",
        actor: member,
        createdAt: "2026-08-20T10:00:00.000Z",
        action: { kind: "status", status: "reviewed", origin: "single" },
        reason: { type: "none" },
        before: { verdict: "supported", override: null, status: null },
        after: { verdict: "supported", override: null, status: "reviewed" },
        carriedFrom: {
          runId: previousRunId,
          runCreatedAt: "2026-08-19T09:30:00.000Z",
        },
      },
    ],
    nextCursor: null,
    limit: 50,
    reviewers: { type: "complete", items: [member] },
  } satisfies ReviewHistoryPage;
  client.setQueryData(
    reviewHistoryOptions({ workspaceId, runId: run.id, claimId: target.id })
      .queryKey,
    { pages: [page], pageParams: [null] },
  );
  selectClaim(1);
  fireEvent.click(screen.getByRole("button", { name: /^History/u }));
  // One divider, named as the run picker names that run, over the carried
  // entry only; each entry keeps its one-line action.
  const dividers = screen.getAllByText(/^From the run of /u);
  expect(dividers.map((divider) => divider.textContent)).toEqual([
    expect.stringMatching(/^From the run of Aug 19, 2026\D+9:30\sAM$/u),
  ]);
  const carriedGroup = (dividers[0] ?? panic("No divider")).closest("section");
  expect(
    within(carriedGroup ?? panic("No carried group")).getByText(
      messages.avt.history.actions.statusReviewed,
    ),
  ).toBeTruthy();
  expect(
    within(carriedGroup ?? panic("No carried group")).queryByText(
      messages.avt.history.actions.noteSaved,
    ),
  ).toBeNull();
  expect(requests).toEqual([]);
});

const listFact = (suffix: number, name: string): ListItem => ({
  id: factId(suffix),
  name,
  itemType: "fact",
  status: "open",
  priority: "none",
  dueDate: null,
  sectionId: null,
  position: `a${String(suffix)}`,
  description: null,
  reviewStatus: "unreviewed",
  verified: null,
  createdAt: "2026-10-01T12:00:00Z",
  updatedAt: "2026-10-01T12:00:00Z",
  customFields: [],
  firstSource: null,
  sourceTier: "unsourced",
  factDetails: null,
});

test("a gap claim leads with adding or linking a fact; a silent one offers that only once opened", async () => {
  const seeded = seededRun();
  const silentText = "I would have expected the board to minute it.";
  const run = {
    ...seeded,
    claims: seeded.claims.map((claim, index) =>
      index === 1
        ? {
            ...claim,
            verdict: noCover,
            refs: [],
            text: silentText,
            qualifiers: [
              {
                kind: "record-silent",
                explanation: "The witness's own expectation.",
                review: "routine",
              },
            ],
          }
        : claim,
    ),
  } satisfies VerificationRun;
  await mount(run);
  selectClaim(4);
  expect(screen.getByText(messages.avt.disposition.nocover)).toBeTruthy();
  expect(screen.queryByText(/Sign-off is optional/u)).toBeNull();
  expect(
    screen.getByRole("button", { name: messages.avt.gap.addFact }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: messages.avt.gap.linkFact }),
  ).toBeTruthy();
  // Needs evidence is one of the three next steps, offered once.
  expect(
    screen.getAllByRole("button", {
      name: messages.avt.review.status.needsEvidence,
    }),
  ).toHaveLength(1);
  // The decision pair waits behind one quiet menu, so nothing out-weighs it.
  expect(
    screen.queryByRole("button", {
      name: messages.avt.claimDetail.flagDispute,
    }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  expect(
    await screen.findByRole("menuitem", {
      name: messages.avt.claimDetail.flagDispute,
    }),
  ).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });

  selectClaim(2);
  expect(
    screen
      .getAllByText(silentText)
      .some((node) => node.tagName === "BLOCKQUOTE"),
  ).toBe(true);
  expect(
    screen.queryByRole("button", { name: messages.avt.gap.addFact }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.gap.showNextSteps }),
  );
  expect(
    screen.getByRole("button", { name: messages.avt.gap.addFact }),
  ).toBeTruthy();
  expect(requests).toEqual([]);
});

/**
 * Answers this flow's requests and records them. The signed-in view also
 * reads per viewer (each claim's comments, the organization's settings);
 * those are answered as empty and not recorded.
 */
type AnsweredRequest = RecordedRequest & { idempotencyKey: string | null };
const answerSignedIn = (
  answered: ReadonlyMap<string, () => Response | Promise<Response>>,
) => {
  const seen: AnsweredRequest[] = [];
  const product = fetchBoundary.getMockImplementation();
  fetchBoundary.mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/claim-comments")) {
          return Response.json({ items: [], limit: 100, nextCursor: null });
        }
        if (pathname === "/v1/organization-settings") {
          return Response.json({
            declaredFeatureIds: [],
            deploymentFeatures: { legalLists: false },
            capabilities: {},
          });
        }
        const answer = answered.get(`${request.method} ${pathname}`);
        if (answer === undefined) {
          return await (product ?? panic("No fetch boundary"))(input, init);
        }
        const text = await request.text();
        seen.push({
          method: request.method,
          path: pathname,
          body: text === "" ? null : JSON.parse(text),
          idempotencyKey: request.headers.get("Idempotency-Key"),
        });
        return answer();
      },
      { preconnect: () => undefined },
    ),
  );
  return seen;
};

test("a list whose facts cannot be read says so with a retry, never that it has none", async () => {
  const seeded = seededRun();
  const notice = listFact(8, "The lender's notice letter is dated 3 June.");
  let reads = 0;
  answerSignedIn(
    new Map([
      [
        `GET /v1/lists/${workspaceId}/${seeded.evidence.listId}/items`,
        () => {
          reads += 1;
          return reads === 1
            ? Response.json({ error: "unavailable" }, { status: 500 })
            : Response.json({ items: [notice], nextCursor: null, limit: 100 });
        },
      ],
    ]),
  );
  await mount(seeded, true);
  selectClaim(4);
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.gap.linkFact }),
  );
  expect(await screen.findByText(messages.common.loadFailed)).toBeTruthy();
  expect(screen.queryByText(messages.avt.gap.noFacts)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: messages.common.retry }));
  expect(await screen.findByText(notice.name)).toBeTruthy();
});

test("linking a fact records the link as a review event and calls no model", async () => {
  const seeded = seededRun();
  const claim =
    seeded.claims.at(3) ?? panic("Missing seeded no-coverage claim");
  const notice = listFact(8, "The lender's notice letter is dated 3 June.");
  const held = {
    ...listFact(9, "A held note about the notice."),
    factDetails: {
      occurredOn: null,
      occurredOnPrecision: null,
      evidenceKind: null,
      medium: null,
      confidence: null,
      interpretationNote: null,
      scoring: "held",
    },
  } satisfies ListItem;
  const lists = `/v1/lists/${workspaceId}`;
  const answered = new Map<string, () => Response>([
    [
      `GET ${lists}/${seeded.evidence.listId}/items`,
      () =>
        Response.json({ items: [notice, held], nextCursor: null, limit: 100 }),
    ],
    [
      `POST ${lists}/claim-reviews`,
      () =>
        Response.json({
          claimId: claim.id,
          review: {
            ...EMPTY_CLAIM_REVIEW,
            linkedFactIds: [notice.id],
            eventCount: 1,
          },
        }),
    ],
  ]);
  const seen = answerSignedIn(answered);
  const { run } = await mount(seeded, true);
  selectClaim(4);
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.gap.linkFact }),
  );
  const option = await screen.findByText(notice.name);
  // A held fact is never read by a check, so it cannot be linked.
  expect(screen.queryByText(held.name)).toBeNull();
  fireEvent.click(option);
  await waitFor(() => expect(seen).toHaveLength(2));
  await act(async () => {
    await Promise.resolve();
  });
  // The link is recorded and nothing else: checking again is its own action.
  expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
    `GET ${lists}/${run.evidence.listId}/items`,
    `POST ${lists}/claim-reviews`,
  ]);
  expect(seen.at(1)?.body).toEqual({
    runId: run.id,
    claimId: claim.id,
    event: { kind: "fact-link", factEntityId: notice.id, change: "link" },
  });
});

test("a linked fact held since keeps its name, though it can no longer be linked", async () => {
  const seeded = seededRun();
  const held = {
    ...listFact(9, "A note held since it was linked."),
    factDetails: {
      occurredOn: null,
      occurredOnPrecision: null,
      evidenceKind: null,
      medium: null,
      confidence: null,
      interpretationNote: null,
      scoring: "held",
    },
  } satisfies ListItem;
  const run = {
    ...seeded,
    claims: seeded.claims.map((claim, index) =>
      index === 3
        ? {
            ...claim,
            review: {
              ...EMPTY_CLAIM_REVIEW,
              linkedFactIds: [toSafeId<"entity">(held.id)],
              linksChanged: true,
              eventCount: 1,
            },
          }
        : claim,
    ),
  } satisfies VerificationRun;
  answerSignedIn(
    new Map([
      [
        `GET /v1/lists/${workspaceId}/${seeded.evidence.listId}/items`,
        () => Response.json({ items: [held], nextCursor: null, limit: 100 }),
      ],
    ]),
  );
  await mount(run, true);
  selectClaim(4);
  expect(await screen.findByText(held.name)).toBeTruthy();
  expect(screen.queryByText(messages.avt.gap.factOffList)).toBeNull();
});

test("a claim whose links changed since its grade says so, and re-check is what calls the model", async () => {
  const seeded = seededRun();
  const notice = listFact(8, "The lender's notice letter is dated 3 June.");
  const run = {
    ...seeded,
    claims: seeded.claims.map((claim, index) =>
      index === 3
        ? {
            ...claim,
            review: {
              ...EMPTY_CLAIM_REVIEW,
              linkedFactIds: [toSafeId<"entity">(notice.id)],
              linksChanged: true,
              eventCount: 1,
            },
          }
        : claim,
    ),
  } satisfies VerificationRun;
  const lists = `/v1/lists/${workspaceId}`;
  const seen = answerSignedIn(
    new Map([
      [
        `GET ${lists}/${seeded.evidence.listId}/items`,
        () => Response.json({ items: [notice], nextCursor: null, limit: 100 }),
      ],
      [
        `POST ${lists}/claim-rechecks`,
        () => Response.json({ replayed: false, claim: run.claims.at(3) }),
      ],
    ]),
  );
  await mount(run, true);
  selectClaim(4);
  // The grade stands as it was given, and says it was given with other links.
  expect(screen.getByText(messages.avt.gap.linksChanged)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.gap.recheck }),
  );
  await waitFor(() =>
    expect(seen.map(({ method, path }) => `${method} ${path}`)).toContain(
      `POST ${lists}/claim-rechecks`,
    ),
  );
});

test("adding a fact from a document starts from the claim's words and asks for the document", async () => {
  const { run } = await mount();
  selectClaim(4);
  const claim = run.claims.at(3) ?? panic("Missing seeded no-coverage claim");
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.gap.addFact }),
  );
  const sheet = await screen.findByRole("dialog", {
    name: messages.avt.gap.sheet.title,
  });
  const statement = within(sheet).getByLabelText(messages.common.fact);
  expect(statement).toHaveProperty("value", claim.text);
  fireEvent.click(
    within(sheet).getByRole("button", { name: messages.avt.gap.sheet.submit }),
  );
  expect(
    await within(sheet).findByText(messages.lists.sources.documentRequired),
  ).toBeTruthy();
  expect(requests).toEqual([]);
});

test("an addition that failed midway finishes as first submitted, its fields held", async () => {
  const seeded = seededRun();
  const documentId = "0199a3c4-5b6d-7e8f-9a0b-000000009201";
  const versionId = "0199a3c4-5b6d-7e8f-9a0b-000000009202";
  const laterVersionId = "0199a3c4-5b6d-7e8f-9a0b-000000009206";
  let currentVersionId = versionId;
  const addedFactId = "0199a3c4-5b6d-7e8f-9a0b-000000009203";
  const lists = `/v1/lists/${workspaceId}`;
  let sourceWrites = 0;
  let recheckWrites = 0;
  const seen = answerSignedIn(
    new Map([
      [
        `GET /v1/entities/${workspaceId}/entity/${documentId}`,
        () => Response.json({ entityId: documentId, currentVersionId }),
      ],
      [
        `PUT /v1/tasks/${workspaceId}`,
        () => Response.json({ entityId: addedFactId }),
      ],
      [
        `POST ${lists}/item-sources`,
        () => {
          sourceWrites += 1;
          return sourceWrites === 1
            ? Response.json({ error: "unavailable" }, { status: 503 })
            : Response.json({ id: "0199a3c4-5b6d-7e8f-9a0b-000000009204" });
        },
      ],
      [
        `POST ${lists}/claim-reviews`,
        () =>
          Response.json({
            claimId: seeded.claims.at(3)?.id,
            review: { ...EMPTY_CLAIM_REVIEW, linkedFactIds: [addedFactId] },
          }),
      ],
      [
        `POST ${lists}/claim-rechecks`,
        () => {
          recheckWrites += 1;
          return recheckWrites === 1
            ? Response.json({ error: "unavailable" }, { status: 503 })
            : Response.json({ replayed: false, claim: seeded.claims.at(3) });
        },
      ],
    ]),
  );
  const { client } = await mount(seeded, true);
  client.setQueryData(workspaceFilesOptions(workspaceId).queryKey, [
    {
      entityId: documentId,
      fieldId: "0199a3c4-5b6d-7e8f-9a0b-000000009205",
      name: "Lender's notice",
      fileName: "notice.docx",
      parentId: null,
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sizeBytes: 12_000,
      uploadedAt: "2026-03-01T09:00:00.000Z",
    },
  ]);
  selectClaim(4);
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.gap.addFact }),
  );
  const sheet = await screen.findByRole("dialog", {
    name: messages.avt.gap.sheet.title,
  });
  const picker = within(sheet).getByRole("combobox", {
    name: messages.common.document,
  });
  await act(async () => {
    picker.focus();
    fireEvent.input(picker, {
      target: { value: "notice" },
      inputType: "insertText",
    });
  });
  fireEvent.click(
    await screen.findByRole("option", { name: "Lender's notice" }),
  );
  const save = within(sheet).getByRole("button", {
    name: messages.avt.gap.sheet.submit,
  });
  fireEvent.click(save);
  await waitFor(() => expect(sourceWrites).toBe(1));
  currentVersionId = laterVersionId;
  expect(currentVersionId).not.toBe(versionId);
  await waitFor(() =>
    expect(
      within(sheet)
        .getByLabelText(messages.common.fact)
        .hasAttribute("disabled"),
    ).toBe(true),
  );
  // Leaving for another claim and coming back keeps the started fact.
  fireEvent.click(
    within(sheet).getByRole("button", { name: messages.common.cancel }),
  );
  selectClaim(2);
  selectClaim(4);
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.gap.addFact }),
  );
  const reopened = await screen.findByRole("dialog", {
    name: messages.avt.gap.sheet.title,
  });
  // What it was submitted with is held for the retry.
  const statement = within(reopened).getByLabelText(messages.common.fact);
  expect(statement).toHaveProperty("disabled", true);
  expect(statement).toHaveProperty(
    "value",
    seeded.claims.at(3)?.text ?? panic("Missing seeded claim"),
  );
  expect(
    within(reopened).getByRole("combobox", { name: messages.common.document }),
  ).toHaveProperty("disabled", true);
  const finish = within(reopened).getByRole("button", {
    name: messages.avt.gap.sheet.submit,
  });
  fireEvent.click(finish);
  await waitFor(() => expect(recheckWrites).toBe(1));
  // The re-check failed too; trying again re-sends that same re-check.
  await waitFor(() => expect(finish).toHaveProperty("disabled", false));
  fireEvent.click(finish);
  await waitFor(() =>
    expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `PUT /v1/tasks/${workspaceId}`,
      `GET /v1/entities/${workspaceId}/entity/${documentId}`,
      `POST ${lists}/item-sources`,
      `POST ${lists}/item-sources`,
      `POST ${lists}/claim-reviews`,
      `POST ${lists}/claim-rechecks`,
      `POST ${lists}/claim-rechecks`,
    ]),
  );
  // One key for the addition's re-check, so a re-check that landed but lost
  // its answer is replayed, not graded again.
  const rechecks = seen.filter(
    ({ path }) => path === `${lists}/claim-rechecks`,
  );
  expect(rechecks).toHaveLength(2);
  expect(rechecks.at(0)?.body).toMatchObject({
    requestKey: expect.any(String),
  });
  expect(rechecks.at(1)?.body).toEqual(rechecks.at(0)?.body);
  // Retrying after leaving the claim replays the first source, even if its
  // document now has a newer version.
  const sources = seen.filter(({ path }) => path === `${lists}/item-sources`);
  expect(sources).toHaveLength(2);
  const [firstSource, replayedSource] = sources;
  expect(firstSource?.idempotencyKey).toBeTruthy();
  expect(replayedSource?.idempotencyKey).toBe(
    firstSource?.idempotencyKey ?? "",
  );
  expect(replayedSource?.body).toEqual(firstSource?.body);
  expect(replayedSource?.body).toMatchObject({
    itemEntityId: addedFactId,
    sourceEntityId: documentId,
    sourceEntityVersionId: versionId,
  });
});

test("an addition whose create answer was lost replays that create on retry, even after leaving the claim", async () => {
  const seeded = seededRun();
  const documentId = "0199a3c4-5b6d-7e8f-9a0b-000000009211";
  const versionId = "0199a3c4-5b6d-7e8f-9a0b-000000009212";
  const addedFactId = "0199a3c4-5b6d-7e8f-9a0b-000000009213";
  const lists = `/v1/lists/${workspaceId}`;
  let createWrites = 0;
  const seen = answerSignedIn(
    new Map([
      [
        `GET /v1/entities/${workspaceId}/entity/${documentId}`,
        () =>
          Response.json({ entityId: documentId, currentVersionId: versionId }),
      ],
      [
        `PUT /v1/tasks/${workspaceId}`,
        () => {
          createWrites += 1;
          // The first create may have landed; its answer never arrives.
          return createWrites === 1
            ? Response.json({ error: "unavailable" }, { status: 503 })
            : Response.json({ entityId: addedFactId });
        },
      ],
      [
        `POST ${lists}/item-sources`,
        () => Response.json({ id: "0199a3c4-5b6d-7e8f-9a0b-000000009214" }),
      ],
      [
        `POST ${lists}/claim-reviews`,
        () =>
          Response.json({
            claimId: seeded.claims.at(3)?.id,
            review: { ...EMPTY_CLAIM_REVIEW, linkedFactIds: [addedFactId] },
          }),
      ],
      [
        `POST ${lists}/claim-rechecks`,
        () => Response.json({ replayed: false, claim: seeded.claims.at(3) }),
      ],
    ]),
  );
  const { client } = await mount(seeded, true);
  client.setQueryData(workspaceFilesOptions(workspaceId).queryKey, [
    {
      entityId: documentId,
      fieldId: "0199a3c4-5b6d-7e8f-9a0b-000000009215",
      name: "Lender's notice",
      fileName: "notice.docx",
      parentId: null,
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sizeBytes: 12_000,
      uploadedAt: "2026-03-01T09:00:00.000Z",
    },
  ]);
  selectClaim(4);
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.gap.addFact }),
  );
  const sheet = await screen.findByRole("dialog", {
    name: messages.avt.gap.sheet.title,
  });
  const picker = within(sheet).getByRole("combobox", {
    name: messages.common.document,
  });
  await act(async () => {
    picker.focus();
    fireEvent.input(picker, {
      target: { value: "notice" },
      inputType: "insertText",
    });
  });
  fireEvent.click(
    await screen.findByRole("option", { name: "Lender's notice" }),
  );
  fireEvent.click(
    within(sheet).getByRole("button", { name: messages.avt.gap.sheet.submit }),
  );
  await waitFor(() => expect(createWrites).toBe(1));
  // The panel that sent the create goes away before the retry.
  await waitFor(() =>
    expect(
      within(sheet)
        .getByLabelText(messages.common.fact)
        .hasAttribute("disabled"),
    ).toBe(true),
  );
  fireEvent.click(
    within(sheet).getByRole("button", { name: messages.common.cancel }),
  );
  selectClaim(2);
  selectClaim(4);
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.gap.addFact }),
  );
  const reopened = await screen.findByRole("dialog", {
    name: messages.avt.gap.sheet.title,
  });
  fireEvent.click(
    within(reopened).getByRole("button", {
      name: messages.avt.gap.sheet.submit,
    }),
  );
  await waitFor(() =>
    expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `PUT /v1/tasks/${workspaceId}`,
      `PUT /v1/tasks/${workspaceId}`,
      `GET /v1/entities/${workspaceId}/entity/${documentId}`,
      `POST ${lists}/item-sources`,
      `POST ${lists}/claim-reviews`,
      `POST ${lists}/claim-rechecks`,
    ]),
  );
  // One key for the create, so the server replays a create that landed
  // instead of adding the fact a second time.
  const [lost, retried] = seen;
  expect(lost?.idempotencyKey).toEqual(expect.any(String));
  expect(retried?.idempotencyKey).toBe(lost?.idempotencyKey ?? "");
  expect(retried?.body).toEqual(lost?.body);
  expect(seen.at(3)?.body).toMatchObject({ itemEntityId: addedFactId });
});

test("a re-checked claim reads its new verdict beside the run's, and names a fact the run never pinned", async () => {
  const seeded = seededRun();
  const later = makeFact(7, {
    text: "The lender's notice letter is dated 3 June 2021.",
  });
  const run = {
    ...seeded,
    factStandings: [
      ...seeded.factStandings,
      {
        factEntityId: later.factEntityId,
        scoring: "included",
        tier: "unsourced",
      },
    ],
    claims: seeded.claims.map((claim, index) =>
      index === 3
        ? {
            ...claim,
            verdict: supported(86),
            refs: [{ factEntityId: later.factEntityId, rel: "supports" }],
            review: {
              ...EMPTY_CLAIM_REVIEW,
              linkedFactIds: [later.factEntityId],
              eventCount: 2,
            },
            recheck: {
              checkedAt: "2026-11-11T10:00:00.000Z",
              checkedBy: actorId,
              modelRef: null,
              factCount: 5,
              facts: [later],
              original: { verdict: noCover, refs: [], qualifiers: [] },
            },
          }
        : claim,
    ),
  } satisfies VerificationRun;
  await mount(run);
  selectClaim(4);
  const summary =
    screen.getByText(/^Re-checked .* against 5 facts\.$/u).parentElement ??
    panic("No re-check summary");
  expect(
    within(summary)
      .getAllByText(/^(No coverage|Supported)$/u)
      .map((badge) => badge.textContent),
  ).toEqual([
    messages.avt.states.nocover.chip,
    messages.avt.states.supported.chip,
  ]);
  // The linked fact the verdict cites shows once, on its card, marked as
  // linked and unlinkable there; the linked list keeps only its re-check.
  expect(screen.getAllByText(later.text)).toHaveLength(1);
  expect(screen.getByText(messages.avt.gap.linkedMark)).toBeTruthy();
  expect(
    screen.getByRole("button", {
      name: messages.avt.gap.unlink.replace("{fact}", () => later.text),
    }),
  ).toBeTruthy();
  expect(screen.getByText(messages.avt.gap.linked)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: messages.avt.gap.recheck }),
  ).toBeTruthy();
  expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  // The verdict moved off the gap, so its next steps are gone.
  expect(
    screen.queryByRole("button", { name: messages.avt.gap.addFact }),
  ).toBeNull();
  expect(requests).toEqual([]);
});

/** The seeded run with the supported claim's cited fact edited since and a
 *  fact added on the gap claim's point. */
const runWithNewEvidence = (): VerificationRun => {
  const seeded = seededRun();
  return {
    ...seeded,
    claims: seeded.claims.map((claim) => {
      if (claim.position === 1) {
        return {
          ...claim,
          staleness: [
            {
              kind: "fact-changed",
              factEntityId: factId(1),
              text: "The signed agreement provides for an August drawdown.",
            },
          ],
        };
      }
      if (claim.position === 4) {
        return {
          ...claim,
          staleness: [
            {
              kind: "new-fact-related",
              factEntityId: factId(9),
              text: "The lender's written notice is dated 3 June.",
            },
          ],
        };
      }
      return claim;
    }),
  } satisfies VerificationRun;
};

const recheckAllButton = () =>
  screen.getByRole("button", { name: messages.avt.staleness.recheckAll });
const staleLine = () =>
  screen.getByRole("button", { name: "2 claims may be out of date" });

test("claims out of date are counted on one run line, filtered with their reasons, and nothing re-grades on its own", async () => {
  await mount(runWithNewEvidence());
  const line = staleLine();
  expect(line.getAttribute("aria-pressed")).toBe("false");
  // Each out-of-date claim says so to a screen reader where it is marked:
  // in its accessible name, which its text run gives it.
  const nameOf = (suffix: number) => {
    const fixture =
      Object.values(claimFixtures).find(
        ({ claim }) => claim.position === suffix,
      ) ?? panic(`Missing claim fixture ${String(suffix)}`);
    let accessibleName = "";
    screen.getByRole("button", {
      name: (name) => {
        if (name.startsWith(fixture.text)) {
          accessibleName = name;
          return true;
        }
        return false;
      },
    });
    return accessibleName;
  };
  expect(nameOf(1)).toContain(messages.common.outOfDate);
  expect(nameOf(2)).not.toContain(messages.common.outOfDate);

  fireEvent.click(line);
  expect(staleLine().getAttribute("aria-pressed")).toBe("true");
  // The filter steps through exactly the two claims, from the first.
  expect(screen.getAllByText("1/2").length).toBeGreaterThan(0);
  expect(
    screen.getByText(messages.avt.staleness.reasons.factChanged),
  ).toBeTruthy();
  expect(
    screen.getByText("The signed agreement provides for an August drawdown."),
  ).toBeTruthy();

  selectClaim(4);
  expect(
    screen.getByText(messages.avt.staleness.reasons.newFactRelated),
  ).toBeTruthy();
  expect(
    screen.queryByText(messages.avt.staleness.reasons.factChanged),
  ).toBeNull();
  // A claim whose grade stands shows no notice.
  selectClaim(2);
  expect(
    screen.queryByText(messages.avt.staleness.reasons.newFactRelated),
  ).toBeNull();
  expect(requests).toEqual([]);
});

test("a run whose grades all stand shows no run line", async () => {
  await mount();
  expect(
    screen.queryByRole("button", { name: messages.avt.staleness.recheckAll }),
  ).toBeNull();
  expect(requests).toEqual([]);
});

test("re-check all sends each out-of-date claim with its own key, shows progress, and retries only what failed", async () => {
  const run = runWithNewEvidence();
  const bulkPath = `/v1/lists/${workspaceId}/claim-rechecks/bulk`;
  let respond: (response: Response) => void = () => undefined;
  answers.push(
    new Promise<Response>((resolve) => {
      respond = resolve;
    }),
  );
  await mount(run);
  fireEvent.click(recheckAllButton());

  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe(
      "Re-checking 2 claims…",
    ),
  );
  expect(
    screen.queryByRole("button", { name: messages.avt.staleness.recheckAll }),
  ).toBeNull();
  // The selected claim is in the run, so its own re-check waits for it.
  const ownRecheck = () =>
    screen.getByRole("button", { name: messages.avt.gap.recheck });
  expect(ownRecheck().getAttribute("aria-disabled")).toBe("true");
  const [sent] = requests;
  expect(sent?.method).toBe("POST");
  expect(sent?.path).toBe(bulkPath);
  const body = v.parse(
    v.object({
      runId: v.string(),
      claims: v.array(
        v.object({ claimId: v.string(), requestKey: v.string() }),
      ),
    }),
    sent?.body,
  );
  expect(body.runId).toBe(run.id);
  // Reading order, one key per claim.
  expect(body.claims.map(({ claimId }) => claimId)).toEqual([
    claimFixtures.supported.claim.id,
    claimFixtures.nocover.claim.id,
  ]);
  const [supportedKey, gapKey] = body.claims.map(
    ({ requestKey }) => requestKey,
  );
  expect(supportedKey).not.toBe(gapKey);

  await act(async () => {
    respond(
      Response.json({
        results: [
          {
            claimId: claimFixtures.supported.claim.id,
            status: "rechecked",
            replayed: false,
          },
          {
            claimId: claimFixtures.nocover.claim.id,
            status: "refused",
            error: {
              status: 502,
              code: null,
              message: "The claim could not be checked again. Try again.",
              retryable: true,
            },
          },
        ],
      }),
    );
  });
  await waitFor(() =>
    // The result, then the server's reason for the claim it could not grade.
    expect(screen.getByRole("status").textContent).toStartWith(
      "1 re-checked, 1 failed",
    ),
  );
  expect(ownRecheck().getAttribute("aria-disabled")).toBeNull();
  expect(ownRecheck().hasAttribute("disabled")).toBe(false);

  answers.push(
    Response.json({
      results: [
        {
          claimId: claimFixtures.nocover.claim.id,
          status: "rechecked",
          replayed: false,
        },
      ],
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: messages.common.retry }));
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("1 claim re-checked"),
  );
  // Only the claim that failed goes again, under the key it first had, so
  // a grade that landed but lost its answer is not graded twice.
  expect(requests.at(1)?.body).toEqual({
    runId: run.id,
    claims: [{ claimId: claimFixtures.nocover.claim.id, requestKey: gapKey }],
  });

  fireEvent.click(
    screen.getByRole("button", { name: messages.common.dismiss }),
  );
  expect(screen.queryByRole("status")).toBeNull();
});

test("a re-check refused as a whole stops, says so, and offers the claims again", async () => {
  const run = runWithNewEvidence();
  answers.push(
    Response.json(
      {
        error: "This organization has reached its daily verification limit.",
        code: MODEL_RUN_CAP_CODES.daily,
      },
      { status: 429 },
    ),
  );
  await mount(run);
  fireEvent.click(recheckAllButton());
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe(
      "0 re-checked, 2 failed",
    ),
  );
  expect(
    screen.getByRole("button", { name: messages.common.retry }),
  ).toBeTruthy();
});

test("a held cited fact is said once, as the reason to re-check, not again as a chip", async () => {
  const seeded = seededRun();
  const heldQualifier = {
    kind: "rests-on-held",
    explanation: null,
    review: "needs-judgement",
  } as const;
  const run = {
    ...seeded,
    claims: seeded.claims.map((claim) => {
      if (claim.position === 3) {
        return {
          ...claim,
          qualifiers: [heldQualifier],
          staleness: [
            {
              kind: "fact-held",
              factEntityId: factId(2),
              text: "The bank statement records an August drawdown.",
            },
          ],
        };
      }
      if (claim.position === 1) {
        // Held, but the grade's own reading still stands: the chip says it.
        return { ...claim, qualifiers: [heldQualifier], staleness: [] };
      }
      return claim;
    }),
  } satisfies VerificationRun;
  await mount(run);
  selectClaim(3);
  expect(
    screen.getByText(messages.avt.staleness.reasons.factHeld),
  ).toBeTruthy();
  expect(
    screen.queryByText(messages.avt.qualifiers.restsOnHeld.label),
  ).toBeNull();
  selectClaim(1);
  expect(
    screen.getByText(messages.avt.qualifiers.restsOnHeld.label),
  ).toBeTruthy();
  expect(requests).toEqual([]);
});

test("a claim refused for good is not offered again", async () => {
  const run = runWithNewEvidence();
  answers.push(
    Response.json({
      results: [
        {
          claimId: claimFixtures.supported.claim.id,
          status: "rechecked",
          replayed: false,
        },
        {
          claimId: claimFixtures.nocover.claim.id,
          status: "refused",
          error: {
            status: 409,
            code: "claim_review_actions_exhausted",
            message: "A claim holds at most 200 review actions.",
            retryable: false,
          },
        },
      ],
    }),
  );
  await mount(run);
  fireEvent.click(recheckAllButton());
  await waitFor(() =>
    // The result, then the server's reason for the claim it could not grade.
    expect(screen.getByRole("status").textContent).toStartWith(
      "1 re-checked, 1 failed",
    ),
  );
  expect(screen.getByRole("status").textContent).toContain(
    "A claim holds at most 200 review actions.",
  );
  expect(
    screen.queryByRole("button", { name: messages.common.retry }),
  ).toBeNull();
});

test("a claim's re-check buttons share one pending re-check", async () => {
  const seeded = seededRun();
  const notice = listFact(8, "The lender's notice letter is dated 3 June.");
  const run = {
    ...seeded,
    claims: seeded.claims.map((claim) =>
      claim.position === 4
        ? {
            ...claim,
            review: {
              ...EMPTY_CLAIM_REVIEW,
              linkedFactIds: [toSafeId<"entity">(notice.id)],
              linksChanged: true,
              eventCount: 1,
            },
            staleness: [
              {
                kind: "new-fact-related",
                factEntityId: toSafeId<"entity">(notice.id),
                text: notice.name,
              },
            ],
          }
        : claim,
    ),
  } satisfies VerificationRun;
  const lists = `/v1/lists/${workspaceId}`;
  let answer: (response: Response) => void = () => undefined;
  const pending = new Promise<Response>((resolve) => {
    answer = resolve;
  });
  const seen = answerSignedIn(
    new Map<string, () => Response | Promise<Response>>([
      [
        `GET ${lists}/${seeded.evidence.listId}/items`,
        () => Response.json({ items: [notice], nextCursor: null, limit: 100 }),
      ],
      // Held until the second button has been looked at.
      [`POST ${lists}/claim-rechecks`, async () => await pending],
    ]),
  );
  await mount(run, true);
  selectClaim(4);
  const buttons = () =>
    screen.getAllByRole("button", { name: messages.avt.gap.recheck });
  expect(buttons()).toHaveLength(2);
  // The linked facts' re-check; the notice's waits for it.
  fireEvent.click(buttons()[1] ?? panic("No re-check button"));
  await waitFor(() =>
    expect(
      buttons().every(
        (button) =>
          button.hasAttribute("disabled") ||
          button.getAttribute("aria-disabled") === "true" ||
          button.getAttribute("aria-busy") === "true",
      ),
    ).toBe(true),
  );
  expect(
    seen.filter(({ path }) => path === `${lists}/claim-rechecks`),
  ).toHaveLength(1);
  answer(Response.json({ replayed: false, claim: run.claims.at(3) }));
});

test("a claim's own re-check from its notice goes through the run's re-check of claims", async () => {
  const run = runWithNewEvidence();
  answers.push(
    Response.json({
      results: [
        {
          claimId: claimFixtures.supported.claim.id,
          status: "rechecked",
          replayed: false,
        },
      ],
    }),
  );
  await mount(run);
  fireEvent.click(
    screen.getByRole("button", { name: messages.avt.gap.recheck }),
  );
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("1 claim re-checked"),
  );
  expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
    `POST /v1/lists/${workspaceId}/claim-rechecks/bulk`,
  ]);
  expect(requests.at(0)?.body).toMatchObject({
    claims: [{ claimId: claimFixtures.supported.claim.id }],
  });
});

test("a rejected note stays editable and a late retry only acknowledges the submitted text", async () => {
  const { run } = await mount();
  selectClaim(2);
  const claim = run.claims.at(1) ?? panic("Missing seeded claim");
  const label = messages.avt.claimDetail.note;
  fireEvent.click(screen.getByRole("button", { name: label.add }));
  const saveButton = () =>
    screen.getByRole("button", { name: label.saveCorrection });
  const submit = () => fireEvent.click(saveButton());
  const input = screen.getByRole("textbox", { name: label.add });
  const note = "Check the signed copy.";
  fireEvent.change(input, { target: { value: note } });
  answers.push(Response.json({ message: "Unavailable" }, { status: 500 }));
  submit();
  await screen.findByText(messages.avt.save.failed);
  expect(screen.queryByDisplayValue(note) === input).toBe(true);
  const retry = Promise.withResolvers<Response>();
  answers.push(retry.promise);
  submit();
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests.at(1)?.body).toEqual({
    runId: run.id,
    claimId: claim.id,
    event: { kind: "note", note },
  });
  expect(saveButton().getAttribute("aria-disabled")).toBe("true");
  submit();
  const updated = "Check the signed copy and the appendix.";
  fireEvent.change(input, { target: { value: updated } });
  const saved = (text: string) =>
    Response.json({
      claimId: claim.id,
      review: { ...EMPTY_CLAIM_REVIEW, note: text, noteSavedAt: at },
    });
  retry.resolve(saved(note));
  await waitFor(() =>
    expect(saveButton().getAttribute("aria-disabled")).toBeNull(),
  );
  expect(requests).toHaveLength(2);
  expect(screen.queryByDisplayValue(updated) === input).toBe(true);
  answers.push(saved(updated));
  submit();
  await waitFor(() =>
    expect(screen.queryByRole("textbox", { name: label.add }) === null).toBe(
      true,
    ),
  );
  expect(screen.getByText(updated)).toBeTruthy();
  expect(requests.at(2)?.body).toEqual({
    runId: run.id,
    claimId: claim.id,
    event: { kind: "note", note: updated },
  });
});

test("a rejected governing reason remains available for an unchanged retry", async () => {
  const { run } = await mount();
  selectClaim(5);
  const claim = run.claims.at(4) ?? panic("Missing seeded conflict");
  const govern =
    screen
      .getAllByRole("button", {
        name: messages.avt.claimDetail.recordConflict.treatAsGoverningRecord,
      })
      .at(0) ?? panic("Missing record");
  fireEvent.click(govern);
  const reason = "The original register governs.";
  const label = messages.avt.reason.govern;
  answers.push(Response.json({ message: "Unavailable" }, { status: 500 }));
  giveReason(label, reason);
  await screen.findByText(messages.avt.save.failed);
  expect(screen.queryByDisplayValue(reason) !== null).toBe(true);
  const resolution = { kind: "governed", factEntityId: factId(5) };
  answers.push(
    Response.json({
      claimId: claim.id,
      review: {
        ...EMPTY_CLAIM_REVIEW,
        recordConflictResolution: resolution,
        decidedAt: at,
        decidedBy: actorId,
      },
    }),
  );
  fireEvent.keyDown(screen.getByLabelText(label), { key: "Enter" });
  await waitFor(() =>
    expect(screen.queryByLabelText(label) === null).toBe(true),
  );
  expect(requests.at(1)?.body).toEqual({
    runId: run.id,
    claimId: claim.id,
    event: { kind: "record-conflict", resolution, reason },
  });
});
