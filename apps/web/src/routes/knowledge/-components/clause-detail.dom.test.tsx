import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge/clauses" });
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider, useQuery, useInfiniteQuery } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const {
  clauseCategoriesOptions,
  clauseDetailOptions,
  clauseListOptions,
  templateClausesOptions,
} = await import("@/lib/knowledge/queries");
const { Editor } = await import("@tiptap/core");
const { clauseBodyToTipTap } = await import("./clause-editor-tiptap");
const { ClauseDiffView } = await import("./clause-diff-view");
const { ClauseDetailView } = await import("./clause-detail");
const { registerOpenWorkQuestion } = await import("@/hooks/open-work");
const { settleBeforeSessionChange } = await import("@/hooks/settle-open-work");
const { isTypedTextHeld } = await import("@/hooks/typed-text");

const ORG = MEMBER_SESSION.session.activeOrganizationId;
const CLAUSE = "11111111-1111-4111-8111-111111111111";
const FIRST = "22222222-2222-4222-8222-222222222222";
const SECOND = "33333333-3333-4333-8333-333333333333";
const TEMPLATE = "44444444-4444-4444-8444-444444444444";
const STAMP = "2026-01-01T00:00:00.000Z";

const { releaseClientKeyedState } =
  await import("@/lib/account/query-client-state");
const visitors = new Set<InstanceType<typeof QueryClient>>();
afterEach(() => {
  cleanup();
  for (const visitor of visitors) {
    releaseClientKeyedState(visitor);
  }
  visitors.clear();
  mock.restore();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const CATEGORIES = [
  { id: "55555555-5555-4555-8555-555555555555", name: "Lease" },
  { id: "66666666-6666-4666-8666-666666666666", name: "Employment" },
];

type Refusal = (method: string, path: string) => boolean;

/** The clause API over one stored clause, with every read and write logged. */
const mountClause = async (
  advanceRevision = false,
  role: "owner" | "intern" = "owner",
) => {
  const revisions: string[] = [];
  let stamp = STAMP;
  let variantStamp = STAMP;
  let refuses: Refusal = () => false;
  let loses: Refusal = () => false;
  let misses: Refusal = () => false;
  let arrival = async () => await Promise.resolve();
  let refresh = Promise.resolve<undefined>(undefined);
  let deleted = false;
  const stored = {
    title: "Term",
    body: [{ text: "One year." }],
    description: "Initial",
    usageNotes: "Initial note",
    categoryId: null,
    language: null,
    variants: [
      { id: FIRST, label: "Short", sortOrder: 0 },
      { id: SECOND, label: "Long", sortOrder: 1 },
    ],
  };
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/get-active-member-role")) {
        return Response.json({ role });
      }
      if (path.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      requests.push(`${request.method} ${path}`);
      if (refuses(request.method, path)) {
        return Response.json(
          { code: API_VERSION_CONFLICT_ERROR_CODE, message: "Refused" },
          { status: 409 },
        );
      }
      if (misses(request.method, path)) {
        return Response.json(
          { code: "clause_not_found", message: "Clause not found" },
          { status: 404 },
        );
      }
      if (request.method === "GET" && path.endsWith(CLAUSE)) {
        await refresh;
      }
      if (request.method === "GET" && deleted && path.endsWith(CLAUSE)) {
        return Response.json({ message: "Clause not found" }, { status: 404 });
      }
      if (path === "/v1/clauses") {
        return Response.json({
          items: [{ id: CLAUSE, title: stored.title }],
          nextCursor: null,
        });
      }
      if (path === "/v1/clause-categories") {
        return Response.json({ categories: [] });
      }
      if (path === `/v1/templates/${TEMPLATE}/clauses`) {
        return Response.json({ links: [] });
      }
      const variant = stored.variants.find(({ id }) => path.endsWith(id));
      if (request.method === "POST") {
        await arrival();
        const body: { sortOrder?: number; expectedUpdatedAt: string } =
          await request.json();
        if (!advanceRevision) {
          expect(body.expectedUpdatedAt).toBe(STAMP);
        }
        revisions.push(body.expectedUpdatedAt);
        if (body.expectedUpdatedAt !== stamp) {
          return Response.json(
            { code: API_VERSION_CONFLICT_ERROR_CODE, message: "Changed" },
            { status: 409 },
          );
        }
        if (advanceRevision) {
          stamp =
            revisions.length === 1
              ? "2026-01-01T00:00:01.000Z"
              : "2026-01-01T00:00:02.000Z";
        }
        if (variant && body.sortOrder !== undefined) {
          // The server numbers the variants by place once one has moved.
          const others = stored.variants.filter(({ id }) => id !== variant.id);
          others.splice(body.sortOrder, 0, variant);
          stored.variants = others.map((entry, sortOrder) => ({
            ...entry,
            sortOrder,
          }));
          variantStamp = "2026-01-01T00:00:02.000Z";
          return Response.json({
            id: variant.id,
            label: variant.label,
            sortOrder: body.sortOrder,
            updatedAt: variantStamp,
          });
        }
        Object.assign(variant ?? stored, body);
        if (!variant && "body" in body) {
          return Response.json({ updatedAt: stamp, currentVersion: 1 });
        }
      }
      if (request.method === "DELETE" && path.endsWith(CLAUSE)) {
        deleted = true;
      }
      if (loses(request.method, path)) {
        throw new TypeError("Failed to fetch");
      }
      if (request.method === "DELETE" && variant) {
        stored.variants = stored.variants.filter(({ id }) => id !== variant.id);
      }
      return Response.json({
        id: CLAUSE,
        title: stored.title,
        categoryId: stored.categoryId,
        description: stored.description,
        usageNotes: stored.usageNotes,
        language: stored.language,
        body: stored.body,
        currentVersion: 1,
        createdAt: STAMP,
        updatedAt: stamp,
        variants: stored.variants
          .toSorted((a, b) => a.sortOrder - b.sortOrder)
          .map((entry) => ({
            ...entry,
            updatedAt: variantStamp,
            body: [{ text: entry.label }],
            createdAt: STAMP,
          })),
        versions: [],
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  visitors.add(client);
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  client.setQueryData(roleOptions.queryKey, role);
  const toast = spyOn(stellaToast, "add").mockReturnValue("clause-toast");
  const onDeleted = mock(() => undefined);
  const Neighbours = () => {
    useInfiniteQuery(clauseListOptions(ORG, { categoryId: null, search: "" }));
    useQuery(clauseCategoriesOptions(ORG));
    useQuery(templateClausesOptions(ORG, TEMPLATE));
    return null;
  };
  const view = (visit: number) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <Neighbours />
            <ClauseDetailView
              key={visit}
              categories={CATEGORIES}
              clauseId={CLAUSE}
              onBack={() => undefined}
              onDeleted={onDeleted}
              organizationId={ORG}
            />
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  let visit = 0;
  const { rerender } = render(view(visit));
  await screen.findByText("Term");
  await waitFor(() => expect(client.isFetching()).toBe(0));
  requests.length = 0;
  return {
    client,
    revisions,
    reopen: async () => {
      await act(async () => await client.invalidateQueries());
      visit += 1;
      rerender(view(visit));
      await screen.findByText(stored.title);
    },
    replaceField: (field: "usageNotes" | "description", text: string) => {
      stored[field] = text;
      stamp =
        stamp === "2026-01-01T00:00:04.000Z"
          ? "2026-01-01T00:00:05.000Z"
          : "2026-01-01T00:00:04.000Z";
      return stamp;
    },
    renameElsewhere: () => {
      stamp = "2026-01-01T00:00:04.000Z";
      stored.title = "Their title";
    },
    requests,
    stored,
    toast,
    onDeleted,
    missClause: (next: Refusal) => {
      misses = next;
    },
    refuse: (next: Refusal) => {
      refuses = next;
    },
    /** The server applies the write; its answer never arrives. */
    loseAnswer: (next: Refusal) => {
      loses = next;
    },
    holdRefresh: () => {
      const held = deferred<undefined>();
      refresh = held.promise;
      return () => held.resolve(undefined);
    },
    /** Holds the first write on its way to the server. */
    holdFirstWrite: () => {
      const held = deferred<undefined>();
      let writes = 0;
      arrival = async () => {
        writes += 1;
        if (writes === 1) {
          await held.promise;
        }
      };
      return () => held.resolve(undefined);
    },
    settled: async () =>
      await waitFor(() => {
        expect(client.isMutating()).toBe(0);
        expect(client.isFetching()).toBe(0);
      }),
  };
};

const openField = (field: "description" | "usageNotes") => {
  const name =
    field === "description"
      ? messages.common.details
      : messages.clauses.usageNotes;
  const button = screen.getByRole("button", { name });
  if (button.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(button);
  }
};

const restoredFields = [
  { field: "usageNotes", label: messages.clauses.usageNotes },
  { field: "description", label: messages.common.description },
] as const;

test.each(restoredFields)(
  "a reopened $field keeps both texts until a choice",
  async ({ field, label }) => {
    const clause = await mountClause(true);
    clause.refuse((method) => method === "POST");
    openField(field);
    const note = screen.getByLabelText(label);
    fireEvent.change(note, { target: { value: "My draft" } });
    fireEvent.blur(note);
    await waitFor(() => expect(clause.toast).toHaveBeenCalled());
    clause.refuse(() => false);
    const shown = clause.replaceField(field, "Their draft");
    await clause.reopen();
    openField(field);
    let reopened = screen.getByLabelText(label);
    expect(reopened).toHaveProperty("value", "My draft");
    expect(screen.getByText("Their draft")).toBeTruthy();
    fireEvent.change(reopened, { target: { value: "My revised draft" } });
    fireEvent.blur(reopened);
    const close = registerOpenWorkQuestion({
      ask: async () => "stay",
      showWait: () => () => undefined,
    });
    try {
      expect(await settleBeforeSessionChange(async () => "left")).toEqual({
        type: "stayed",
      });
    } finally {
      close();
    }
    expect(clause.stored[field]).toBe("Their draft");
    expect(clause.revisions).toEqual([]);
    await clause.reopen();
    openField(field);
    reopened = screen.getByLabelText(label);
    expect(reopened).toHaveProperty("value", "My revised draft");
    expect(screen.getByText("Their draft")).toBeTruthy();
    clause.replaceField(field, "Their latest");
    fireEvent.click(
      screen.getByRole("button", { name: messages.clauses.keepMyText }),
    );
    await screen.findByText("Their latest");
    expect(clause.revisions).toEqual([shown]);
    expect(clause.stored[field]).toBe("Their latest");
    expect(reopened).toHaveProperty("value", "My revised draft");
    fireEvent.click(
      screen.getByRole("button", { name: messages.clauses.takeTheirs }),
    );
    expect(reopened).toHaveProperty("value", "Their latest");
    expect(isTypedTextHeld()).toBe(false);
    await clause.reopen();
    openField(field);
    expect(screen.getByLabelText(label)).toHaveProperty(
      "value",
      "Their latest",
    );
    expect(clause.revisions).toEqual([shown]);
  },
);

test.each(restoredFields)(
  "a refused $field shows the competing text after one read without reopening",
  async ({ field, label }) => {
    const clause = await mountClause(true);
    openField(field);
    const note = screen.getByLabelText(label);
    fireEvent.change(note, { target: { value: "My words" } });
    clause.replaceField(field, "Their words");
    fireEvent.blur(note);
    expect(await screen.findByText("Their words")).toBeTruthy();
    expect(note).toHaveProperty("value", "My words");
    expect(clause.revisions).toEqual([STAMP]);
    expect(
      clause.requests.filter((r) => r.startsWith("GET ") && r.endsWith(CLAUSE)),
    ).toHaveLength(1);
  },
);

test.each(restoredFields)(
  "a held $field returns with edit permission and disappears when reading ends",
  async ({ field, label }) => {
    const clause = await mountClause(true);
    openField(field);
    fireEvent.change(screen.getByLabelText(label), {
      target: { value: "Private words" },
    });
    act(() => {
      clause.client.setQueryData(roleOptions.queryKey, "intern");
    });
    await waitFor(() =>
      expect(screen.queryByLabelText(label) === null).toBe(true),
    );
    expect(screen.getByText(clause.stored[field])).toBeTruthy();
    expect(screen.getByText("Private words")).toBeTruthy();
    expect(screen.getByText(messages.common.notSaved)).toBeTruthy();
    clause.replaceField(field, "");
    await act(
      async () =>
        await clause.client.invalidateQueries({
          queryKey: clauseDetailOptions(ORG, CLAUSE).queryKey,
        }),
    );
    expect(screen.getByText("Private words")).toBeTruthy();
    expect(isTypedTextHeld()).toBe(true);
    act(() => {
      clause.client.setQueryData(roleOptions.queryKey, "owner");
    });
    expect(await screen.findByLabelText(label)).toHaveProperty(
      "value",
      "Private words",
    );
    clause.replaceField(field, "Their update");
    await act(async () => await clause.client.invalidateQueries());
    expect(await screen.findByText("Their update")).toBeTruthy();
    expect(screen.getByLabelText(label)).toHaveProperty(
      "value",
      "Private words",
    );
    clause.missClause(
      (method, path) => method === "GET" && path.endsWith(CLAUSE),
    );
    await act(async () => await clause.client.invalidateQueries());
    await screen.findByText(messages.clauses.notFound);
    expect(screen.queryByDisplayValue("Private words")).toBeNull();
    expect(screen.queryByText("Private words")).toBeNull();
  },
);

test("a held note is not posted after edit permission ends", async () => {
  const clause = await mountClause(true);
  openField("usageNotes");
  const note = screen.getByLabelText(messages.clauses.usageNotes);
  fireEvent.change(note, { target: { value: "Private note" } });
  expect(isTypedTextHeld()).toBe(true);
  clause.refuse((method) => method === "POST");
  act(() => {
    clause.client.setQueryData(roleOptions.queryKey, "intern");
  });
  await waitFor(() =>
    expect(screen.queryByLabelText(messages.clauses.usageNotes) === null).toBe(
      true,
    ),
  );
  expect(clause.stored.usageNotes).toBe("Initial note");
  expect(isTypedTextHeld()).toBe(true);
  const ask = mock(async (): Promise<"stay" | "leave"> => "stay");
  const close = registerOpenWorkQuestion({
    ask,
    showWait: () => () => undefined,
  });
  try {
    expect(await settleBeforeSessionChange(async () => "left")).toEqual({
      type: "stayed",
    });
    expect(ask).toHaveBeenCalledTimes(1);
    ask.mockResolvedValue("leave");
    expect(
      await settleBeforeSessionChange(async () => "left", "sign-out"),
    ).toEqual({ type: "ran", result: "left" });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(clause.requests.filter((path) => path.startsWith("POST"))).toEqual(
      [],
    );
  } finally {
    close();
  }
});

test("taking a newer note supersedes an older successful acknowledgement", async () => {
  const clause = await mountClause(true);
  openField("usageNotes");
  const note = () => screen.getByLabelText(messages.clauses.usageNotes);
  const edit = (value: string) =>
    fireEvent.change(note(), { target: { value } });
  edit("A");
  fireEvent.blur(note());
  await waitFor(() => expect(clause.stored.usageNotes).toBe("A"));
  await clause.settled();
  clause.refuse((method) => method === "POST");
  edit("B");
  fireEvent.blur(note());
  await waitFor(() => expect(clause.toast).toHaveBeenCalled());
  clause.refuse(() => false);
  clause.replaceField("usageNotes", "C");
  await clause.reopen();
  expect(
    screen
      .getByRole("button", { name: messages.clauses.usageNotes })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(note()).toHaveProperty("value", "B");
  fireEvent.click(
    screen.getByRole("button", { name: messages.clauses.takeTheirs }),
  );
  expect(note()).toHaveProperty("value", "C");
  edit("A");
  expect(isTypedTextHeld()).toBe(true);
  fireEvent.blur(note());
  await waitFor(() => expect(clause.stored.usageNotes).toBe("A"));
  await clause.settled();
  expect(clause.revisions).toHaveLength(2);
});

test("a reopened note matching the stored text needs no retry after a lost answer", async () => {
  const clause = await mountClause(true);
  clause.loseAnswer((method) => method === "POST");
  openField("usageNotes");
  const note = screen.getByLabelText(messages.clauses.usageNotes);
  fireEvent.change(note, { target: { value: "Already stored" } });
  fireEvent.blur(note);
  await waitFor(() => expect(clause.toast).toHaveBeenCalled());
  clause.loseAnswer(() => false);
  await clause.reopen();
  expect(clause.stored.usageNotes).toBe("Already stored");
  expect(isTypedTextHeld()).toBe(false);
  fireEvent.blur(screen.getByLabelText(messages.clauses.usageNotes));
  expect(await settleBeforeSessionChange(async () => "left")).toEqual({
    type: "ran",
    result: "left",
  });
  expect(clause.revisions).toEqual([STAMP]);
  clause.replaceField("usageNotes", "Later revision");
  await clause.reopen();
  expect(screen.getByLabelText(messages.clauses.usageNotes)).toHaveProperty(
    "value",
    "Later revision",
  );
});

const rename = (title: string, shown = "Term") => {
  fireEvent.click(screen.getByRole("button", { name: shown }));
  const input = screen.getByDisplayValue(shown);
  fireEvent.change(input, { target: { value: title } });
  fireEvent.keyDown(input, { key: "Enter" });
};

const variantLabels = () =>
  screen
    .getAllByRole("listitem")
    .map((row) =>
      within(row).queryByText("Short", { selector: "span" }) ? "Short" : "Long",
    );

test("history labels each changed paragraph beside its text", () => {
  render(
    <IntlProvider locale="en" messages={messages}>
      <ClauseDiffView
        diffs={[
          { status: "equal", segments: [{ type: "equal", text: "Term" }] },
          {
            status: "modified",
            segments: [
              { type: "removed", text: "One" },
              { type: "added", text: "Two" },
            ],
          },
          { status: "added", segments: [{ type: "added", text: "Renewal" }] },
          {
            status: "removed",
            segments: [{ type: "removed", text: "Deposit" }],
          },
        ]}
      />
    </IntlProvider>,
  );
  expect(
    screen.getAllByRole("paragraph").map((row) => row.textContent),
  ).toEqual([
    "Term",
    `${messages.common.edited} OneTwo`,
    `${messages.folio.inserted} Renewal`,
    `${messages.folio.deleted} Deposit`,
  ]);
});

test("numbering help appears at the start of a manual list and clears with normal text", async () => {
  await mountClause();
  const el = document.querySelector(".tiptap");
  if (!el || !("editor" in el) || !(el.editor instanceof Editor)) {
    throw new Error("Missing clause editor");
  }
  const editor = el.editor;
  const hint = messages.clauses.formattingPreviewHint;
  expect(screen.queryByText(hint) === null).toBe(true);
  act(() => {
    editor.view.dom.focus();
    editor.commands.setContent(clauseBodyToTipTap([{ text: "1." }]));
  });
  expect(await screen.findByText(hint)).toBeDefined();
  act(() => editor.view.dom.blur());
  await waitFor(() => expect(screen.queryByText(hint) === null).toBe(true));
  act(() => editor.view.dom.focus());
  expect(await screen.findByText(hint)).toBeDefined();
  act(() => {
    editor.commands.setContent(clauseBodyToTipTap([{ text: "1.5 years" }]));
  });
  await waitFor(() => expect(screen.queryByText(hint) === null).toBe(true));
});

test.each(["text", "title"])(
  "a concurrent rename and text save share one revision queue, %s first",
  async (first) => {
    const clause = await mountClause(true);
    const el = document.querySelector(".tiptap");
    if (!el || !("editor" in el) || !(el.editor instanceof Editor)) {
      throw new Error("Missing clause editor");
    }
    const editor = el.editor;
    const text = async () =>
      await act(async () => {
        editor.commands.setContent(
          clauseBodyToTipTap([{ text: "Two years." }]),
        );
        fireEvent.blur(editor.view.dom);
        await Promise.resolve();
      });
    const title = async () => {
      rename("Duration");
      await act(async () => await Promise.resolve());
    };
    const release = clause.holdFirstWrite();
    const posts = () =>
      clause.requests.filter((call) => call.startsWith("POST"));
    try {
      await (first === "text" ? text() : title());
      await waitFor(() => expect(posts()).toHaveLength(1));
      await (first === "text" ? title() : text());
      await waitFor(() =>
        expect(
          clause.client.getMutationCache().getAll().length,
        ).toBeGreaterThanOrEqual(2),
      );
    } finally {
      release();
    }
    await waitFor(() => expect(posts()).toHaveLength(2));
    await clause.settled();
    expect(clause.revisions).toEqual([STAMP, "2026-01-01T00:00:01.000Z"]);
    expect(clause.stored).toMatchObject({
      title: "Duration",
      body: [{ text: "Two years." }],
    });
    expect(screen.queryByText(messages.clauses.saveConflictTitle)).toBeNull();
  },
);

test("a refused publication cannot lend an unseen title revision to a queued rename", async () => {
  const clause = await mountClause(true);
  const el = document.querySelector(".tiptap");
  if (!el || !("editor" in el) || !(el.editor instanceof Editor)) {
    throw new Error("Missing clause editor");
  }
  const editor = el.editor;
  act(() => {
    editor.commands.setContent(clauseBodyToTipTap([{ text: "Two years." }]));
    fireEvent.blur(editor.view.dom);
  });
  await waitFor(() => expect(clause.revisions).toHaveLength(1));
  await clause.settled();
  const release = clause.holdFirstWrite();
  const posts = () => clause.requests.filter((call) => call.startsWith("POST"));
  try {
    fireEvent.click(
      screen.getByRole("button", { name: messages.clauses.saveAsVersion }),
    );
    await waitFor(() => expect(posts()).toHaveLength(2));
    rename("Duration");
    await waitFor(() => expect(clause.client.isMutating()).toBe(2));
    clause.renameElsewhere();
  } finally {
    release();
  }
  await waitFor(() => expect(posts()).toHaveLength(3));
  await clause.settled();
  expect(clause.stored.title).toBe("Their title");
  expect(clause.revisions[2]).toBe(clause.revisions[1]);
});

test("a renamed clause is read again wherever its title shows", async () => {
  const clause = await mountClause();
  rename("Duration");
  await screen.findByRole("button", { name: "Duration" });
  await clause.settled();
  expect(clause.requests.toSorted()).toEqual([
    "GET /v1/clauses",
    `GET /v1/clauses/${CLAUSE}`,
    `GET /v1/templates/${TEMPLATE}/clauses`,
    `POST /v1/clauses/${CLAUSE}`,
  ]);
});

test("a title changed back before the refresh arrives is stored", async () => {
  const clause = await mountClause();
  const release = clause.holdFirstWrite();
  rename("Duration");
  rename("Term", "Duration");
  release();
  await waitFor(() =>
    expect(
      clause.requests.filter((call) => call.startsWith("POST")),
    ).toHaveLength(2),
  );
  await clause.settled();
  expect(clause.stored.title).toBe("Term");
  screen.getByRole("button", { name: "Term" });
});

const choose = async (name: string | RegExp) => {
  const option = await screen.findByRole("option", { name });
  await act(async () => {
    fireEvent.pointerDown(option, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(option, { button: 0, pointerType: "mouse" });
    fireEvent.click(option, { button: 0, detail: 1 });
    await drainReactScheduler();
  });
};

const pickCategory = async (name: string) => {
  const trigger = screen
    .getAllByRole("combobox")
    .find((control) => control.id !== "clause-language");
  if (!trigger) {
    throw new Error("expected the category control");
  }
  await act(async () => {
    fireEvent.mouseDown(trigger, { button: 0 });
  });
  await choose(name);
};

test("the last of two quick category picks is the one stored", async () => {
  const clause = await mountClause();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.details }),
  );
  const release = clause.holdFirstWrite();
  await pickCategory("Lease");
  await pickCategory("Employment");
  await act(async () => {
    release();
    await drainReactScheduler();
  });
  await waitFor(() =>
    expect(
      clause.requests.filter((call) => call.startsWith("POST")),
    ).toHaveLength(2),
  );
  await clause.settled();
  expect(clause.stored).toMatchObject({ categoryId: CATEGORIES[1]?.id });
});

const pickLanguage = async (name: string) => {
  const input = screen.getByRole("combobox", {
    name: messages.common.language,
  });
  await act(async () => {
    input.focus();
    fireEvent.keyDown(input, { key: "ArrowDown" });
  });
  // The list opens with the likely languages; a search finds the others.
  await act(async () => {
    fireEvent.change(input, { target: { value: name } });
  });
  await choose(new RegExp(`^${name}`, "u"));
  expect(input).toHaveProperty("value", name);
};

test("the last of two quick language picks is the one stored", async () => {
  const clause = await mountClause();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.details }),
  );
  const release = clause.holdFirstWrite();
  await pickLanguage("German");
  await pickLanguage("French");
  await act(async () => {
    release();
    await drainReactScheduler();
  });
  await waitFor(() =>
    expect(
      clause.requests.filter((call) => call.startsWith("POST")),
    ).toHaveLength(2),
  );
  await clause.settled();
  expect(clause.stored).toMatchObject({ language: "fr" });
});

test("a refused rename keeps the stored title and says why", async () => {
  const clause = await mountClause();
  clause.refuse((method) => method === "POST");
  rename("Duration");
  await waitFor(() => expect(clause.toast).toHaveBeenCalledTimes(1));
  expect(clause.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      description: messages.errors.apiCodes.versionConflict,
    }),
  );
  screen.getByRole("button", { name: "Term" });
  expect(clause.requests).toEqual([`POST /v1/clauses/${CLAUSE}`]);
});

test("readers can compare variants without any write controls", async () => {
  await mountClause(false, "intern");
  fireEvent.click(screen.getByRole("tab", { name: messages.clauses.variants }));
  await waitFor(() => expect(variantLabels()).toEqual(["Short", "Long"]));
  expect(
    screen.queryByRole("button", { name: messages.clauses.addVariant }),
  ).toBeNull();
  for (const row of screen.getAllByRole("listitem")) {
    expect(within(row).queryAllByRole("button")).toHaveLength(0);
  }
});

const moveDown = async (label: string) => {
  const row = screen
    .getAllByRole("listitem")
    .find((item) => within(item).queryByText(label, { selector: "span" }));
  if (!row) {
    throw new Error(`expected the variant ${label}`);
  }
  fireEvent.click(
    within(row).getByRole("button", {
      name: `${label}, ${messages.common.moveUp} / ${messages.common.moveDown}`,
    }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.common.moveDown }),
  );
};

test("a variant moves past one that shares its position", async () => {
  const clause = await mountClause();
  clause.stored.variants = clause.stored.variants.map((variant) => ({
    ...variant,
    sortOrder: 0,
  }));
  await act(async () => await clause.client.invalidateQueries());
  await clause.settled();
  clause.requests.length = 0;
  fireEvent.click(screen.getByRole("tab", { name: messages.clauses.variants }));
  await waitFor(() => expect(variantLabels()).toEqual(["Short", "Long"]));
  await moveDown("Short");
  await waitFor(() => expect(variantLabels()).toEqual(["Long", "Short"]));
  expect(
    clause.requests.filter((request) => request.startsWith("POST")),
  ).toEqual([`POST /v1/clauses/${CLAUSE}/variants/${FIRST}`]);
});

test("a saved variant announces its refreshed rank only, even after a read during the write", async () => {
  const clause = await mountClause();
  fireEvent.click(screen.getByRole("tab", { name: messages.clauses.variants }));
  await waitFor(() => expect(variantLabels()).toEqual(["Short", "Long"]));
  const finishWrite = clause.holdFirstWrite();
  const live = () =>
    screen
      .getAllByRole("listitem")
      .map((row) => row.querySelector("[aria-live=polite]")?.textContent);
  try {
    await moveDown("Short");
    await waitFor(() =>
      expect(clause.requests).toContain(
        `POST /v1/clauses/${CLAUSE}/variants/${FIRST}`,
      ),
    );
    await act(async () => await clause.client.invalidateQueries());
    await act(drainReactScheduler);
  } catch (error) {
    finishWrite();
    throw error;
  }
  const release = clause.holdRefresh();
  try {
    finishWrite();
    await waitFor(() => {
      expect(clause.stored.variants[0]?.label).toBe("Long");
      expect(clause.client.isMutating()).toBe(0);
    });
    await act(drainReactScheduler);
    expect(live()).toEqual(["", ""]);
    const handle = screen.getByRole("button", {
      name: `Short, ${messages.common.moveUp} / ${messages.common.moveDown}`,
    });
    expect(handle.matches(":disabled, [aria-disabled=true]")).toBe(true);
  } finally {
    release();
  }
  await waitFor(() => expect(live()).toEqual(["", "Short: position 2 of 2"]));
  const order = clause.stored.variants;
  // Keep the handle mounted while another row leaves and a new one joins.
  // Single-item lists omit the handle and its live region altogether.
  clause.stored.variants = [
    ...order.slice(1),
    {
      id: "55555555-5555-4555-8555-555555555555",
      label: "Replacement",
      sortOrder: 2,
    },
  ];
  await act(async () => await clause.client.invalidateQueries());
  await waitFor(() => expect(live()).toEqual(["", ""]));
  clause.stored.variants = order;
  await act(async () => await clause.client.invalidateQueries());
  await waitFor(() => expect(variantLabels()).toEqual(["Long", "Short"]));
  expect(live()).toEqual(["", ""]);
});

test("a body save resumes the interrupted variant refresh before announcing a move", async () => {
  const clause = await mountClause();
  const element = document.querySelector(".tiptap");
  if (
    !element ||
    !("editor" in element) ||
    !(element.editor instanceof Editor)
  ) {
    throw new Error("Missing clause editor");
  }
  const editor = element.editor;
  const finishBody = clause.holdFirstWrite();
  const releaseRead = clause.holdRefresh();
  try {
    await act(async () => {
      editor.commands.setContent(clauseBodyToTipTap([{ text: "Two years." }]));
      fireEvent.blur(editor.view.dom);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(clause.requests).toContain(`POST /v1/clauses/${CLAUSE}`),
    );
    fireEvent.click(
      screen.getByRole("tab", { name: messages.clauses.variants }),
    );
    await moveDown("Short");
    const reads = () =>
      clause.requests.filter((call) => call === `GET /v1/clauses/${CLAUSE}`)
        .length;
    await waitFor(() => expect(reads()).toBeGreaterThan(0));
    const before = reads();
    finishBody();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(variantLabels()).toEqual(["Short", "Long"]);
    const handle = screen.getByRole("button", {
      name: `Short, ${messages.common.moveUp} / ${messages.common.moveDown}`,
    });
    expect(handle.matches(":disabled, [aria-disabled=true]")).toBe(true);
  } finally {
    finishBody();
    releaseRead();
  }
  await waitFor(() => expect(variantLabels()).toEqual(["Long", "Short"]));
  await waitFor(() =>
    expect(
      screen.getAllByRole("listitem")[1]?.querySelector("[aria-live=polite]")
        ?.textContent,
    ).toBe("Short: position 2 of 2"),
  );
});

test("a refused move keeps the stored order and says why", async () => {
  const clause = await mountClause();
  fireEvent.click(screen.getByRole("tab", { name: messages.clauses.variants }));
  await waitFor(() => expect(variantLabels()).toEqual(["Short", "Long"]));
  clause.refuse((method) => method === "POST");
  await moveDown("Short");
  await waitFor(() =>
    expect(clause.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: messages.errors.apiCodes.versionConflict,
      }),
    ),
  );
  expect(variantLabels()).toEqual(["Short", "Long"]);
});

test("a variant is not deleted when the answer is that its clause is missing", async () => {
  const clause = await mountClause();
  fireEvent.click(screen.getByRole("tab", { name: messages.clauses.variants }));
  await waitFor(() => expect(variantLabels()).toEqual(["Short", "Long"]));
  clause.missClause((method) => method === "DELETE");
  const [row] = screen.getAllByRole("listitem");
  if (!row) {
    throw new Error("expected the first variant");
  }
  fireEvent.click(
    within(row).getByRole("button", { name: messages.common.delete }),
  );
  expect(clause.requests.some((request) => request.startsWith("DELETE"))).toBe(
    false,
  );
  const dialog = within(await screen.findByRole("alertdialog"));
  fireEvent.click(dialog.getByRole("button", { name: messages.common.delete }));
  await waitFor(() =>
    expect(clause.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: messages.clauses.deleteFailed }),
    ),
  );
  expect(screen.queryByRole("alertdialog")).not.toBeNull();
});

test("a deleted clause leaves its lists refreshed and never reads itself again", async () => {
  const clause = await mountClause();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: messages.clauses.deleteClause,
    }),
  );
  const dialog = within(await screen.findByRole("alertdialog"));
  fireEvent.click(dialog.getByRole("button", { name: messages.common.delete }));
  await waitFor(() => expect(clause.onDeleted).toHaveBeenCalledTimes(1));
  await clause.settled();
  expect(clause.requests.toSorted()).toEqual([
    `DELETE /v1/clauses/${CLAUSE}`,
    "GET /v1/clauses",
    `GET /v1/templates/${TEMPLATE}/clauses`,
  ]);
});

test("a clause deleted without an answer is read again and no longer editable", async () => {
  const clause = await mountClause();
  clause.loseAnswer((method) => method === "DELETE");
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: messages.clauses.deleteClause,
    }),
  );
  const dialog = within(await screen.findByRole("alertdialog"));
  fireEvent.click(dialog.getByRole("button", { name: messages.common.delete }));
  await screen.findByText(messages.clauses.notFound);
  expect(clause.onDeleted).not.toHaveBeenCalled();
  expect(clause.requests).toContain(`GET /v1/clauses/${CLAUSE}`);
});

test("a description saved on blur shows a colleague's later change", async () => {
  const clause = await mountClause();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.details }),
  );
  const field = screen.getByLabelText(messages.common.description);
  fireEvent.change(field, { target: { value: "Edited here" } });
  fireEvent.blur(field);
  await clause.settled();
  expect(clause.stored.description).toBe("Edited here");
  clause.stored.description = "Edited elsewhere";
  await act(async () => await clause.client.invalidateQueries());
  await screen.findByDisplayValue("Edited elsewhere");
  fireEvent.blur(field);
  await clause.settled();
  expect(clause.stored.description).toBe("Edited elsewhere");
});
