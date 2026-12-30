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
const { OrphanedAnnotationsNotice } =
  await import("@/components/legal-reader/annotations/orphaned-annotations-notice");
const { UnavailableMarksNotice } =
  await import("@/features/case-law/components/case-viewer/unavailable-marks-notice");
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
const listed = (items: Row[]) =>
  Response.json({ items, unavailableItems: [], limit: 100, nextCursor: null });
/** What the server answers while it cannot read a decision's status. */
const listedWithoutWords = (rows: Row[]) =>
  Response.json({
    items: [],
    unavailableItems: rows.map(
      ({ quote: _q, quotePrefix: _p, quoteSuffix: _s, ...mark }) => mark,
    ),
    limit: 100,
    nextCursor: null,
  });

const own = comment({ id: "comment-own", body: "Check the date.", mine: true });
const colleagues = comment({
  id: "comment-colleague",
  body: "The appeal was late.",
  mine: false,
});
const { annotations: copy } = messages.legalReader;

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  stellaToast.close();
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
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

const DecisionMarks = () => {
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
      <UnavailableMarksNotice marks={surface.unavailable} />
      <OrphanedAnnotationsNotice
        orphaned={surface.orphaned}
        removal={{ type: "undoable", run: surface.removeOrphaned }}
      />
      <MarginNotes items={surface.notes} placement="inline" />
      <button
        type="button"
        onClick={() => {
          surface.controller.undo().catch(panic);
        }}
      >
        {messages.common.undo}
      </button>
      <button
        type="button"
        onClick={() => {
          surface.controller.remove(own.id).catch(panic);
        }}
      >
        {copy.history.commentRemoved}
      </button>
    </div>
  );
};

const mount = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={me}>
            <ToastProvider closeLabel="Close notification">
              <DecisionMarks />
            </ToastProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
  return client;
};

const expectNoWayToRemove = () => {
  expect(screen.queryByText(/no longer match/u)).toBeNull();
  expect(
    screen.queryByRole("button", { name: messages.common.remove }),
  ).toBeNull();
};

test("marks without their words show their notes, the reason and no way to remove them", async () => {
  answers.push(listedWithoutWords([own, colleagues]));
  const client = mount();

  expect(await screen.findByText(copy.wordsUnavailable)).toBeTruthy();
  expect(screen.getByText(own.body)).toBeTruthy();
  expect(screen.getByText(colleagues.body)).toBeTruthy();
  expect(screen.getByText(colleagues.authorName)).toBeTruthy();
  expectNoWayToRemove();

  answers.push(listed([own, colleagues]));
  await act(async () => await client.invalidateQueries({ queryKey }));

  await waitFor(() =>
    expect(screen.queryByText(copy.wordsUnavailable) === null).toBe(true),
  );
  expect(screen.getByText(own.body).closest("[data-margin-note]")).toBeTruthy();
});

test("a comment deleted before the words went away comes back whole", async () => {
  answers.push(listed([own, colleagues]));
  mount();
  await screen.findByText(own.body);

  answers.push(Response.json({ ok: true }), listedWithoutWords([colleagues]));
  fireEvent.click(
    screen.getByRole("button", {
      name: copy.history.commentRemoved,
    }),
  );
  await screen.findByText(copy.wordsUnavailable);
  expect(screen.queryByText(own.body)).toBeNull();

  answers.push(
    Response.json({
      groupId: null,
      id: "comment-again",
      ids: ["comment-again"],
    }),
    listedWithoutWords([colleagues, { ...own, id: toSafeId("comment-again") }]),
  );
  fireEvent.click(screen.getByRole("button", { name: messages.common.undo }));

  expect(await screen.findByText(own.body)).toBeTruthy();
  await waitFor(() => expect(requests).toHaveLength(5));
  expect(requests.at(3)).toMatchObject({
    method: "POST",
    body: {
      body: own.body,
      kind: "comment",
      spans: [
        {
          quote: own.quote,
          quotePrefix: own.quotePrefix,
          quoteSuffix: own.quoteSuffix,
        },
      ],
    },
  });
  await waitFor(expectNoWayToRemove);
});
