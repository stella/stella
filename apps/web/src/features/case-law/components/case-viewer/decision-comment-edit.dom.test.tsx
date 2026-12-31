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

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
type RecordedRequest = { method: string; path: string; body: unknown };
// Every product request must be one a test seeded an answer for, so the
// assertions see exactly the annotation traffic.
const requests: RecordedRequest[] = [];
const unexpectedRequests: string[] = [];
// An answer may be held open, to look at the reader while a write is in
// flight.
const answers: (Response | Promise<Response>)[] = [];
// Each test answers through its own fetch spy, restored after it.
beforeEach(() => {
  spyOn(globalThis, "fetch").mockImplementation(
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
        return answer;
      },
      { preconnect: () => undefined },
    ),
  );
});
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { useRef } = await import("react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast, ToastProvider } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MarginNotes } = await import("@/components/legal-reader/margin-notes");
const { readerAnnotationsOptions } =
  await import("@/components/legal-reader/annotations/reader-annotations-query");
const { useDecisionAnnotationSurface } =
  await import("./use-decision-annotation-surface");
const messages = (await import("@/i18n/langs/en.json")).default;

const organizationId = "org-decision-comments";
const me = {
  activeOrganizationId: organizationId,
  email: "reader@example.test",
  id: "user-reader",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const target = {
  type: "decision",
  caseNumber: "25 Cdo 1234/2025",
  caseNumberType: "case-number",
  country: "CZ",
  court: "Nejvyšší soud",
  decisionDate: "2025-06-01",
  decisionType: "rozsudek",
  ecli: null,
  id: "019b0121-9dd7-7000-8000-0000000000aa",
  name: null,
  paragraphNumberByAnchorId: new Map<string, number>(),
} as const;
const queryKey = readerAnnotationsOptions({
  activeOrganizationId: organizationId,
  targetId: target.id,
  targetType: target.type,
  userId: me.id,
}).queryKey;
const writtenAt = "2026-09-01T10:00:00.000Z";

const comment = ({
  id,
  body,
  mine,
}: {
  id: string;
  body: string;
  mine: boolean;
}) => ({
  authorId: mine ? me.id : "user-colleague",
  authorImage: null,
  authorName: mine ? "Reader" : "Colleague",
  blockAnchorId: "p-2",
  body,
  color: null,
  createdAt: writtenAt,
  endOffset: 24,
  groupId: null,
  id: toSafeId<"legalReaderAnnotation">(id),
  kind: "comment" as const,
  mine,
  quote: "the contract was void",
  quotePrefix: "So ",
  quoteSuffix: ".",
  startOffset: 3,
  style: null,
  updatedAt: writtenAt,
  visibility: mine ? ("private" as const) : ("shared" as const),
});
type Row = ReturnType<typeof comment>;
const page = (items: Row[]) =>
  Response.json({ items, unavailableItems: [], limit: 100, nextCursor: null });

const own = comment({ id: "comment-own", body: "Check the date.", mine: true });
const colleagues = comment({
  id: "comment-colleague",
  body: "The appeal was late.",
  mine: false,
});
const ownPath = `/v1/reader/annotations/${own.id}`;
const EDIT = messages.legalReader.annotations.editComment;

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  // The toast manager outlives a render; one test's notice is not the next's.
  stellaToast.close();
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  // After unmounting, so a request a component makes on its way out still
  // reaches the spy.
  mock.restore();
  const unexpected = unexpectedRequests.splice(0);
  const unused = answers.splice(0);
  requests.length = 0;
  expect(unexpected).toEqual([]);
  expect(unused).toHaveLength(0);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const DecisionComments = () => {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const surface = useDecisionAnnotationSurface({
    marks: "all",
    text: [
      { kind: "body", anchorId: "p-2", text: "So the contract was void." },
    ],
    scrollContainerRef,
    target,
  });
  return (
    <div ref={scrollContainerRef}>
      <MarginNotes items={surface.notes} placement="inline" />
    </div>
  );
};

const mount = (seeded: Row[]) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(queryKey, seeded);
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={me}>
            <ToastProvider closeLabel="Close notification">
              <DecisionComments />
            </ToastProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
  return client;
};

const editor = () =>
  screen.getByRole("textbox", { name: messages.folio.comment });

test("only the reader's own comment offers Edit", () => {
  mount([colleagues, own]);

  expect(screen.getByText(colleagues.body)).toBeTruthy();
  expect(screen.getAllByRole("button", { name: EDIT })).toHaveLength(1);
  // The one Edit belongs to the card carrying the reader's own words.
  const button = screen.getByRole("button", { name: EDIT });
  expect(button.closest("[data-margin-note]")?.textContent).toContain(own.body);
});

test("a saved edit shows at once, keeps its passage, and holds once stored", async () => {
  const client = mount([own]);
  const { promise: stored, resolve: answerPatch } =
    Promise.withResolvers<Response>();
  answers.push(stored);

  fireEvent.click(screen.getByRole("button", { name: EDIT }));
  expect(editor().ownerDocument.activeElement).toBe(editor());
  expect(editor()).toHaveProperty("value", own.body);
  fireEvent.change(editor(), { target: { value: "Check the delivery date." } });
  fireEvent.keyDown(editor(), { key: "Enter", ctrlKey: true });

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(editor()).toHaveProperty("value", "Check the delivery date.");
  expect(editor().closest("fieldset")).toHaveProperty("disabled", true);
  expect(screen.queryByRole("button", { name: EDIT })).toBeNull();
  const optimistic = client.getQueryData(queryKey)?.at(0);
  expect(optimistic).toMatchObject({
    blockAnchorId: own.blockAnchorId,
    body: "Check the delivery date.",
    endOffset: own.endOffset,
    startOffset: own.startOffset,
  });

  expect(requests).toEqual([
    {
      method: "PATCH",
      path: ownPath,
      body: {
        change: "body",
        body: "Check the delivery date.",
        expectedUpdatedAt: own.updatedAt,
      },
    },
  ]);

  const saved = {
    ...own,
    body: "Check the delivery date.",
    updatedAt: "2026-09-01T10:05:00.000Z",
  };
  answers.push(page([saved]));
  await act(async () => answerPatch(Response.json({ ok: true })));
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests.at(1)?.method).toBe("GET");
  await waitFor(() =>
    expect(client.getQueryData(queryKey)?.at(0)?.updatedAt).toBe(
      saved.updatedAt,
    ),
  );
  const editButton = await screen.findByRole("button", { name: EDIT });
  expect(editButton.ownerDocument.activeElement).toBe(editButton);
  expect(screen.getByText("Check the delivery date.")).toBeTruthy();
  expect(screen.getByText(messages.common.edited)).toBeTruthy();
});

test("Escape leaves the comment as it was and returns focus to Edit", () => {
  mount([own]);

  fireEvent.click(screen.getByRole("button", { name: EDIT }));
  fireEvent.change(editor(), { target: { value: "Something else." } });
  fireEvent.keyDown(editor(), { key: "Escape" });

  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText(own.body)).toBeTruthy();
  expect(screen.queryByText(messages.common.edited)).toBeNull();
  const editButton = screen.getByRole("button", { name: EDIT });
  expect(editButton.ownerDocument.activeElement).toBe(editButton);
  expect(requests).toEqual([]);
});

test("a refused edit rolls back the cache and keeps the draft for retry", async () => {
  const client = mount([own]);
  answers.push(
    Response.json({ message: "Service unavailable" }, { status: 503 }),
  );
  answers.push(page([own]));

  fireEvent.click(screen.getByRole("button", { name: EDIT }));
  fireEvent.change(editor(), { target: { value: "Lost words." } });
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));

  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests.map(({ method }) => method)).toEqual(["PATCH", "GET"]);
  expect(await screen.findByText(messages.errors.actionFailed)).toBeTruthy();
  expect(client.getQueryData(queryKey)?.at(0)?.body).toBe(own.body);
  expect(editor()).toHaveProperty("value", "Lost words.");
  expect(editor().closest("fieldset")).toHaveProperty("disabled", false);
  answers.push(
    Response.json({ ok: true }),
    page([{ ...own, body: "Lost words." }]),
  );
  fireEvent.keyDown(editor(), { key: "Enter" });
  await waitFor(() =>
    expect(screen.queryByRole("textbox") === null).toBe(true),
  );
  expect(requests.at(2)).toEqual(requests.at(0));
  expect(screen.getByText("Lost words.")).toBeTruthy();
});

test("an emptied comment offers Delete instead of Save", async () => {
  mount([own]);
  answers.push(Response.json({ ok: true }));
  answers.push(page([]));

  fireEvent.click(screen.getByRole("button", { name: EDIT }));
  fireEvent.change(editor(), { target: { value: "   " } });

  expect(screen.queryByRole("button", { name: messages.common.save })).toBe(
    null,
  );
  fireEvent.click(screen.getByRole("button", { name: messages.common.delete }));

  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests.at(0)).toMatchObject({ method: "DELETE", path: ownPath });
  await waitFor(() => expect(screen.queryByText(own.body) === null).toBe(true));
});

test("a comment stays open for a choice again after a third edit", async () => {
  mount([own]);
  fireEvent.click(screen.getByRole("button", { name: EDIT }));
  fireEvent.change(editor(), { target: { value: "Local text" } });
  const refuse = (body: string, updatedAt: string) => {
    answers.push(
      Response.json(
        { code: "version_conflict", message: "changed" },
        { status: 409 },
      ),
      page([{ ...own, body, updatedAt }]),
    );
  };
  const second = "2026-09-01T10:05:00.000Z";
  refuse("Saved elsewhere", second);
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  await screen.findByText("Saved elsewhere");
  expect(editor()).toHaveProperty("value", "Local text");
  fireEvent.keyDown(editor(), { key: "Enter" });
  expect(requests).toHaveLength(2);
  refuse("Third text", "2026-09-01T10:06:00.000Z");
  fireEvent.click(
    screen.getByRole("button", { name: messages.clauses.keepMyText }),
  );
  await screen.findByText("Third text");
  expect(requests.at(2)).toMatchObject({
    method: "PATCH",
    body: { body: "Local text", expectedUpdatedAt: second },
  });
  expect(editor()).toHaveProperty("value", "Local text");
  fireEvent.click(
    screen.getByRole("button", { name: messages.clauses.takeTheirs }),
  );
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("Third text")).toBeTruthy();
  expect(requests).toHaveLength(4);
});

test("Escape cannot discard a comment while the choice is open", async () => {
  mount([own]);
  fireEvent.click(screen.getByRole("button", { name: EDIT }));
  fireEvent.change(editor(), { target: { value: "Local text" } });
  answers.push(
    Response.json(
      { code: "version_conflict", message: "Changed" },
      { status: 409 },
    ),
    page([
      {
        ...own,
        body: "Saved elsewhere",
        updatedAt: "2026-09-01T10:05:00.000Z",
      },
    ]),
  );
  fireEvent.keyDown(editor(), { key: "Enter" });
  await screen.findByText("Saved elsewhere");
  fireEvent.keyDown(editor(), { key: "Escape" });
  expect(editor()).toHaveProperty("value", "Local text");
  expect(
    screen.getByRole("button", { name: messages.clauses.keepMyText }),
  ).toBeTruthy();
  expect(requests).toHaveLength(2);
});

test.each([
  ["private", "private"],
  ["shared", "private"],
  ["shared", "shared"],
  ["private", "shared"],
] as const)(
  "Keep changes only the body for a %s draft on a %s comment",
  async (before, after) => {
    mount([{ ...own, visibility: before }]);
    fireEvent.click(screen.getByRole("button", { name: EDIT }));
    fireEvent.change(editor(), { target: { value: "My text" } });
    const remote = {
      ...own,
      body: "Changed elsewhere",
      visibility: after,
      updatedAt: "2026-09-01T10:05:00.000Z",
    };
    answers.push(
      Response.json(
        { code: "version_conflict", message: "Changed" },
        { status: 409 },
      ),
      page([remote]),
    );
    fireEvent.keyDown(editor(), { key: "Enter" });
    await screen.findByText("Changed elsewhere");
    const share = before === "private" && after === "shared";
    if (share) {
      expect(
        screen.queryByRole("button", { name: messages.clauses.keepMyText }),
      ).toBeNull();
      expect(screen.getByRole("alert").textContent).toContain(
        "This comment is now shared with your organization",
      );
      const actions = screen.getByRole("alert").querySelectorAll("button");
      expect([...actions].map((button) => button.textContent)).toEqual([
        messages.clauses.takeTheirs,
        messages.clauses.keepAndShare,
        messages.clauses.savePrivateComment,
      ]);
      const shareButton = screen.getByRole("button", {
        name: messages.clauses.keepAndShare,
      });
      expect(shareButton.ownerDocument.activeElement === shareButton).toBe(
        false,
      );
      fireEvent.keyDown(editor(), { key: "Enter" });
      expect(shareButton.tabIndex).toBe(0);
      shareButton.focus();
      for (const key of ["Enter", " "]) {
        expect(fireEvent.keyDown(shareButton, { key })).toBe(true);
        fireEvent.keyUp(shareButton, { key });
      }
      expect(requests).toHaveLength(2);
    }
    if (before === "shared" && after === "private") {
      expect(screen.getByRole("alert").textContent).toContain(
        "This comment is now private",
      );
    }
    const keep = screen.getByRole("button", {
      name: share ? "Keep my text and share it" : messages.clauses.keepMyText,
    });
    answers.push(
      Response.json({ ok: true }),
      page([{ ...remote, body: "My text" }]),
    );
    fireEvent.click(keep);
    await screen.findByText("My text");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(
      requests.filter((row) => row.method === "PATCH").map((row) => row.body),
    ).toEqual([
      { change: "body", expectedUpdatedAt: own.updatedAt, body: "My text" },
      { change: "body", expectedUpdatedAt: remote.updatedAt, body: "My text" },
    ]);
  },
);
test("choosing shared before a conflict still needs an explicit sharing decision", async () => {
  mount([own]);
  fireEvent.click(screen.getByRole("button", { name: EDIT }));
  fireEvent.change(editor(), { target: { value: "Private at first" } });
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.knowledge.agentSkills.scopePrivate,
    }),
  );
  const remote = {
    ...own,
    body: "New",
    visibility: "shared" as const,
    updatedAt: "2026-09-01T10:05:00.000Z",
  };
  answers.push(
    Response.json(
      { code: "version_conflict", message: "Changed" },
      { status: 409 },
    ),
    page([remote]),
  );
  fireEvent.keyDown(editor(), { key: "Enter" });
  await screen.findByText("New");
  expect(
    screen.queryByRole("button", { name: messages.clauses.keepMyText }),
  ).toBeNull();
  expect(
    screen.getByRole("button", { name: messages.clauses.keepAndShare }),
  ).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain(
    messages.clauses.commentNowOrganization,
  );
  expect(requests).toHaveLength(2);
});
test("A private copy makes a new comment on the same passage without touching shared text", async () => {
  mount([own]);
  fireEvent.click(screen.getByRole("button", { name: EDIT }));
  fireEvent.change(editor(), { target: { value: "My private text" } });
  const remote = {
    ...own,
    visibility: "shared" as const,
    updatedAt: "2026-09-01T10:05:00.000Z",
  };
  answers.push(
    Response.json(
      { code: "version_conflict", message: "Changed" },
      { status: 409 },
    ),
    page([remote]),
  );
  fireEvent.keyDown(editor(), { key: "Enter" });
  const keepPrivate = await screen.findByRole("button", {
    name: "Save as private comment",
  });
  const copy = comment({ id: "copy", body: "My private text", mine: true });
  answers.push(Response.json({ ids: [copy.id] }), page([remote, copy]));
  fireEvent.click(keepPrivate);
  await screen.findByText("My private text");
  expect(requests.map((r) => r.method)).toEqual([
    "PATCH",
    "GET",
    "POST",
    "GET",
  ]);
  expect(requests.at(2)?.body).toMatchObject({
    kind: "comment",
    visibility: "private",
    body: "My private text",
    spans: [
      {
        blockAnchorId: own.blockAnchorId,
        quote: own.quote,
        startOffset: 3,
        endOffset: 24,
      },
    ],
  });
});

test("an identical revision is settled before a new local visibility edit", async () => {
  const client = mount([own]);
  fireEvent.click(screen.getByRole("button", { name: EDIT }));
  fireEvent.change(editor(), { target: { value: "Same words" } });
  const latest = {
    ...own,
    body: "Same words",
    updatedAt: "2026-09-01T10:05:00.000Z",
  };
  answers.push(
    Response.json(
      { code: "version_conflict", message: "Changed" },
      { status: 409 },
    ),
    page([latest]),
  );
  fireEvent.keyDown(editor(), { key: "Enter" });
  await waitFor(() => expect(client.getQueryData(queryKey)).toEqual([latest]));
  const toggle = await screen.findByRole("button", {
    name: messages.knowledge.agentSkills.scopePrivate,
  });
  fireEvent.click(toggle);
  expect(screen.queryByText(messages.clauses.commentConflictTitle)).toBeNull();
  expect(
    screen.getByRole("button", {
      name: messages.legalReader.annotations.visibilityShared,
    }),
  ).toBeTruthy();
  expect(requests).toHaveLength(2);
});
