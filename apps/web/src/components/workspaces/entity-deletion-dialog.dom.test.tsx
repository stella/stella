import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import type { EndingText } from "@stll/api-contract/handler-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import cs from "@/i18n/langs/cs.json";
import en from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { stellaToast } = await import("@stll/ui/toast");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { entitiesKeys } =
  await import("@/lib/workspaces/queries/entities.logic");
const { useEntityDeletionStore, usePendingEntityDeletes, visibleEntityRows } =
  await import("@/lib/workspaces/entity-deletion-store");
const { EntityDeletionDialog } = await import("./entity-deletion-dialog");

const WORKSPACE = "019a0000-0000-7000-8000-000000000301";
const DOCUMENT = "019a0000-0000-7000-8000-000000000302";
const OTHER_DOCUMENT = "019a0000-0000-7000-8000-000000000303";
const NOBODY = { own: false, names: [], others: 0 };
const QUESTION = {
  confirmation: "first",
  documents: 1,
  kept: { own: false, names: ["Eva Malá"], others: 0 },
  keptDays: 30,
  lost: NOBODY,
} satisfies EndingText;

const words = en.workspaces.endingText;
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  useEntityDeletionStore.getState().clear();
  mock.restore();
});
afterAll(unregisterDomEnvironment);

type Server = {
  /** What the read says, one answer per question; the last one repeats. */
  questions: (EndingText | null | "fails")[];
  /** The confirmation the deletion accepts; undefined when it needs none. */
  accepts?: string;
  /** Holds the read's answer back until it resolves. */
  answersAfter?: Promise<undefined>;
  refreshAfter?: Promise<undefined>;
  /** Turns the deletion down once it resolves. */
  failsAfter?: Promise<undefined>;
};

const windowKey = entitiesKeys.window({
  workspaceId: WORKSPACE,
  filters: [],
  sorts: [],
});
const rowPages = (ids: string[]) => ({
  pages: ids.map((entityId) => ({ entities: [{ entityId }] })),
  pageParams: ids.map((_, index) => index),
});

const initialRows = [DOCUMENT, OTHER_DOCUMENT, "neighbor"];
const Rows = ({
  read,
}: {
  read: () => Promise<ReturnType<typeof rowPages>>;
}) => {
  const pending = usePendingEntityDeletes(WORKSPACE);
  const {
    data: { pages },
  } = useQuery({
    queryKey: windowKey,
    queryFn: read,
    initialData: () => rowPages(initialRows),
    staleTime: Infinity,
  });
  return (
    <ul>
      {visibleEntityRows(pages, pending).map(({ entityId }) => (
        <li key={entityId}>
          {entityId}
          <button
            aria-haspopup="menu"
            aria-label={`Actions ${entityId}`}
            type="button"
          />
        </li>
      ))}
    </ul>
  );
};

const mount = (
  { questions, accepts, answersAfter, refreshAfter, failsAfter }: Server,
  locale: "en" | "cs" = "en",
  entityIds = [DOCUMENT],
  returnFocus: HTMLElement | null = null,
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  let rows = initialRows;
  const asked: unknown[] = [];
  const deletions: unknown[] = [];
  // The notice with "Undo" closes at once; the deletion is sent when it does.
  const notices = spyOn(stellaToast, "add").mockImplementation((notice) => {
    notice.onClose?.();
    return "notice";
  });
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname === `/v1/entities/${WORKSPACE}/ending-text`) {
          asked.push(await request.json());
          await answersAfter;
          const next = questions[Math.min(asked.length, questions.length) - 1];
          return next === "fails"
            ? Response.json({ message: "Not allowed" }, { status: 403 })
            : Response.json({ endingText: next ?? null });
        }
        if (
          request.method === "DELETE" &&
          pathname === `/v1/entities/${WORKSPACE}`
        ) {
          const body: unknown = await request.json();
          deletions.push(body);
          const confirmed =
            typeof body === "object" &&
            body !== null &&
            "confirmedUnsavedText" in body
              ? body.confirmedUnsavedText
              : undefined;
          if (failsAfter !== undefined) {
            await failsAfter;
            return Response.json({ message: "Not deleted" }, { status: 400 });
          }
          if (confirmed === accepts) {
            rows = rows.filter((id) => !entityIds.includes(id));
            return Response.json({ success: true });
          }
          return Response.json(
            { message: "Asked again", code: "unsaved_text_would_end" },
            { status: 409 },
          );
        }
        return panic("Unexpected request", {
          method: request.method,
          pathname,
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const { user } = MEMBER_SESSION;
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider
        locale={locale}
        messages={locale === "en" ? en : cs}
        timeZone="UTC"
      >
        <FormattingProvider locale={locale} timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "organization",
              email: user.email,
              id: user.id,
              name: user.name,
              preferredName: null,
              image: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <Rows
              read={async () => {
                await refreshAfter;
                return rowPages(rows);
              }}
            />
            <EntityDeletionDialog />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  // Where the person asked: the last of these rows, unless a test says it.
  const asker =
    returnFocus ??
    view.getByRole("button", { name: `Actions ${entityIds.at(-1) ?? ""}` });
  asker.focus();
  act(() =>
    useEntityDeletionStore.getState().ask({
      workspaceId: WORKSPACE,
      entityIds,
      name: entityIds.length === 1 ? "Lease.docx" : null,
      returnFocus,
    }),
  );
  return { asked, deletions, notices, view, client };
};

const button = async (name: string) =>
  await screen.findByRole("button", { name });

test("confirming hides the selection immediately and Undo restores it without a write", async () => {
  const { deletions, notices } = mount({ questions: [null] }, "en", [
    DOCUMENT,
    OTHER_DOCUMENT,
  ]);
  notices.mockImplementation(() => "notice");
  await waitFor(async () =>
    expect(
      (await button(en.common.delete)).getAttribute("aria-busy"),
    ).toBeNull(),
  );
  fireEvent.click(await button(en.common.delete));
  expect(
    screen
      .getAllByRole("listitem", { hidden: true })
      .map((row) => row.textContent),
  ).toEqual(["neighbor"]);
  expect(deletions).toEqual([]);
  const notice = notices.mock.calls.at(-1)?.[0];
  if (!notice?.action?.onClick || !notice.onClose) {
    throw new TypeError("Expected an Undo action");
  }
  const {
    action: { onClick },
    onClose,
  } = notice;
  expect(notice.action.label).toBe(en.common.undo);
  act(() => {
    Reflect.apply(onClick, undefined, []);
    onClose();
  });
  expect(
    screen
      .getAllByRole("listitem", { hidden: true })
      .map((row) => row.textContent),
  ).toEqual([DOCUMENT, OTHER_DOCUMENT, "neighbor"]);
  expect(deletions).toEqual([]);
});

/** Confirms, and waits until the question is gone with its closing motion. */
const confirmDeletion = async () => {
  await waitFor(async () =>
    expect(
      (await button(en.common.delete)).getAttribute("aria-busy"),
    ).toBeNull(),
  );
  const confirm = await button(en.common.delete);
  confirm.focus();
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(useEntityDeletionStore.getState().requests).toHaveLength(0),
  );
  await act(async () => await Promise.resolve());
};

test.each<{ ids: string[]; lands: string }>([
  { ids: [DOCUMENT], lands: OTHER_DOCUMENT },
  { ids: [OTHER_DOCUMENT], lands: "neighbor" },
  { ids: ["neighbor"], lands: OTHER_DOCUMENT },
  { ids: [DOCUMENT, OTHER_DOCUMENT], lands: "neighbor" },
])(
  "hiding $ids at once puts the focus on $lands, and a failure that brings them back leaves it there",
  async ({ ids, lands }) => {
    const failure = Promise.withResolvers<undefined>();
    const { deletions } = mount(
      { questions: [null], failsAfter: failure.promise },
      "en",
      ids,
    );
    await confirmDeletion();

    await waitFor(() => expect(deletions).toHaveLength(1));
    for (const id of ids) {
      expect(screen.queryByText(id)).toBeNull();
    }
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      `Actions ${lands}`,
    );
    const landed = document.activeElement;
    const focus = spyOn(HTMLElement.prototype, "focus");
    try {
      failure.resolve(undefined);
      await waitFor(() =>
        expect(screen.getAllByText(ids[0] ?? "")).toBeTruthy(),
      );
      await act(async () => await Promise.resolve());
      expect(document.activeElement === landed).toBe(true);
      expect(focus).not.toHaveBeenCalled();
    } finally {
      focus.mockRestore();
    }
  },
);

test("a confirmed deletion stays out of flat and grouped pages while the refresh waits", async () => {
  const refresh = Promise.withResolvers<undefined>();
  const { client, deletions } = mount({
    questions: [null],
    refreshAfter: refresh.promise,
  });
  const groupKey = entitiesKeys.kanbanGroup({
    workspaceId: WORKSPACE,
    filters: [],
    sorts: [],
    groupByPropertyId: "_kind",
    groupValue: "document",
  });
  client.setQueryData(groupKey, rowPages([DOCUMENT, OTHER_DOCUMENT]));
  await waitFor(async () =>
    expect(
      (await button(en.common.delete)).getAttribute("aria-busy"),
    ).toBeNull(),
  );
  fireEvent.click(await button(en.common.delete));
  try {
    await waitFor(() => expect(deletions).toHaveLength(1));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(client.isFetching({ queryKey: windowKey })).toBe(1);
    expect(screen.queryByText(DOCUMENT)).toBeNull();
    expect(screen.getByText(OTHER_DOCUMENT)).toBeTruthy();
    expect(client.getQueryData(groupKey)).toEqual({
      pages: [{ entities: [] }, { entities: [{ entityId: OTHER_DOCUMENT }] }],
      pageParams: [0, 1],
    });
  } finally {
    refresh.resolve(undefined);
  }
  await waitFor(() =>
    expect(client.isFetching({ queryKey: windowKey })).toBe(0),
  );
  expect(screen.queryByText(DOCUMENT)).toBeNull();
});

test("the deletion waits for the answer and goes through when nobody has unpublished text", async () => {
  const answer = Promise.withResolvers<undefined>();
  const { asked, deletions, notices } = mount({
    questions: [null],
    answersAfter: answer.promise,
  });
  await waitFor(() => expect(asked).toHaveLength(1));
  const waiting =
    screen.getByRole("alertdialog").querySelector('[aria-busy="true"]') ??
    panic("Expected the deletion to wait");
  fireEvent.click(waiting);
  expect(screen.queryByRole("alertdialog")).not.toBeNull();
  expect(notices).not.toHaveBeenCalled();
  answer.resolve(undefined);

  await waitFor(async () =>
    expect(
      (await button(en.common.delete)).getAttribute("aria-busy"),
    ).toBeNull(),
  );
  expect(asked).toEqual([{ type: "items", entityIds: [DOCUMENT] }]);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(await button(en.common.delete));

  await waitFor(() => expect(deletions).toEqual([{ entityIds: [DOCUMENT] }]));
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("unpublished text is named before the deletion, which then carries the answer", async () => {
  const { deletions } = mount({ questions: [QUESTION], accepts: "first" });

  const anyway = await button(words.deleteAnyway);
  expect(screen.getByRole("alertdialog").textContent).toContain(
    "Unpublished changes by \u2068Eva Malá\u2069 are saved here. If you continue, they can download their changes from Saved drafts in this matter for 30 days. Then the changes are deleted.",
  );
  fireEvent.click(anyway);

  await waitFor(() =>
    expect(deletions).toEqual([
      { entityIds: [DOCUMENT], confirmedUnsavedText: "first" },
    ]),
  );
});

test("closing the question deletes nothing", async () => {
  const { deletions, notices } = mount({ questions: [QUESTION] });
  await button(words.deleteAnyway);

  fireEvent.click(await button(en.common.cancel));

  await waitFor(() =>
    expect(screen.queryAllByRole("alertdialog").length).toBe(0),
  );
  expect(deletions).toEqual([]);
  expect(notices).not.toHaveBeenCalled();
});

test("closing the question returns the focus to where the deletion was asked for", async () => {
  const opener = document.createElement("button");
  document.body.append(opener);
  try {
    mount({ questions: [null] }, "en", [DOCUMENT], opener);
    fireEvent.click(await button(en.common.cancel));

    await waitFor(() =>
      expect(useEntityDeletionStore.getState().requests.length).toBe(0),
    );
    await waitFor(() => expect(document.activeElement === opener).toBe(true));
  } finally {
    opener.remove();
  }
});

test("text saved after the answer opens the question again, and restores the row", async () => {
  const { asked, deletions, notices } = mount({
    questions: [null, { ...QUESTION, confirmation: "second" }],
    accepts: "second",
  });
  await waitFor(() => expect(asked).toHaveLength(1));
  await waitFor(async () =>
    expect(
      (await button(en.common.delete)).getAttribute("aria-busy"),
    ).toBeNull(),
  );
  fireEvent.click(await button(en.common.delete));

  const anyway = await button(words.deleteAnyway);
  expect(screen.getByRole("alertdialog").textContent).toContain(
    words.nothingDeletedYet,
  );
  expect(asked).toHaveLength(2);
  const reported = () => notices.mock.calls.map(([{ type }]) => type);
  expect(reported()).toEqual(["info"]);
  expect(screen.getByText(DOCUMENT)).toBeTruthy();
  fireEvent.click(anyway);

  await waitFor(() => expect(deletions).toHaveLength(2));
  await waitFor(() =>
    expect(useEntityDeletionStore.getState().pending).toHaveLength(0),
  );
  expect(screen.queryByText(DOCUMENT)).toBeNull();
  expect(screen.getByText(OTHER_DOCUMENT)).toBeTruthy();
  expect(reported()).toEqual(["info", "info"]);
  expect(deletions).toEqual([
    { entityIds: [DOCUMENT] },
    { entityIds: [DOCUMENT], confirmedUnsavedText: "second" },
  ]);
});

test("a read that fails says so, can be repeated, and never counts as an answer", async () => {
  const { asked, deletions } = mount({
    questions: ["fails", "fails", QUESTION],
    accepts: "first",
  });
  const failed = await screen.findByRole("alert");
  expect(failed.textContent).toContain(words.failed);

  fireEvent.click(await button(en.common.retry));
  await waitFor(() => expect(asked).toHaveLength(2));
  await screen.findByRole("alert");
  // The server decides, and it asks.
  fireEvent.click(await button(en.common.delete));

  await button(words.deleteAnyway);
  expect(deletions).toEqual([{ entityIds: [DOCUMENT] }]);
});

type Wording = { who: string; text: EndingText; en: string; cs: string };

const WORDINGS: Wording[] = [
  {
    who: "one's own text",
    text: { ...QUESTION, kept: { own: true, names: [], others: 0 } },
    en: "Your unpublished changes are saved here.",
    cs: "Máte tu uložené nezveřejněné změny.",
  },
  {
    who: "one person",
    text: QUESTION,
    en: "Unpublished changes by \u2068Eva Malá\u2069 are saved here.",
    cs: "Jsou tu uložené nezveřejněné změny (autor: \u2068Eva Malá\u2069). Když budete pokračovat, může si je autor ještě 30 dnů stáhnout",
  },
  {
    who: "several people",
    text: {
      ...QUESTION,
      kept: { own: false, names: ["Eva Malá", "Jan Dlouhý"], others: 3 },
    },
    en: "Unpublished changes by \u2068Eva Malá\u2069, \u2068Jan Dlouhý\u2069, and 3 others are saved here.",
    cs: "(autoři: \u2068Eva Malá\u2069, \u2068Jan Dlouhý\u2069 a\u00A03 další). Když budete pokračovat, mohou si je autoři",
  },
  {
    who: "a person whose name may not be known",
    text: { ...QUESTION, kept: { own: false, names: [], others: 1 } },
    en: "Unpublished changes by someone else are saved here.",
    cs: "(autor: někdo jiný)",
  },
  {
    who: "copies that are not kept",
    text: {
      ...QUESTION,
      kept: NOBODY,
      lost: { own: true, names: ["Eva Malá"], others: 0 },
    },
    en: "Your unsaved copy will be deleted for good. It is not kept.An unsaved copy by \u2068Eva Malá\u2069 will be deleted for good. It is not kept.",
    cs: "Vaše neuložená kopie se smaže natrvalo. Nezachová se.Neuložená kopie (autor: \u2068Eva Malá\u2069) se smaže natrvalo. Nezachová se.",
  },
];

test.each(WORDINGS)(
  "the question about $who reads whole",
  async ({ text, ...sentence }) => {
    for (const [locale, messages] of [
      ["en", en],
      ["cs", cs],
    ] as const) {
      mount({ questions: [text] }, locale);
      await button(messages.workspaces.endingText.deleteAnyway);
      expect(screen.getByRole("alertdialog").textContent).toContain(
        sentence[locale],
      );
      cleanup();
      mock.restore();
    }
  },
);

test("names written from right to left leave the sentence in its order", async () => {
  mount({
    questions: [
      {
        ...QUESTION,
        // The override would turn everything after it.
        kept: { own: false, names: ["דוד\u202E לוי", "Eva Malá"], others: 0 },
      },
    ],
  });
  await button(words.deleteAnyway);
  // The list may add marks of its own around a name of the other direction.
  expect(screen.getByRole("alertdialog").textContent).toMatch(
    /by \u2068+דוד לוי\u2069+ and \u2068+Eva Malá\u2069+ are saved here\./u,
  );
});

test("several documents ask once, with their number", async () => {
  const { asked } = mount(
    { questions: [{ ...QUESTION, documents: 2 }] },
    "en",
    [DOCUMENT, OTHER_DOCUMENT],
  );
  await button(words.deleteAnyway);
  expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
  expect(screen.getByRole("alertdialog").textContent).toContain(
    "This affects 2 documents.",
  );
  expect(asked).toHaveLength(1);
});
