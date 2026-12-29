import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { newNotificationRealtimeEvent } from "@stll/api-contract";
import { commentParts } from "@stll/api-contract/comments";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const eventStreams: EventTarget[] = [];
/** The user's event stream, opened by the app shell's hook. */
class FakeEventSource extends EventTarget {
  static readonly CLOSED = 2;
  readonly readyState = 1;
  constructor() {
    super();
    eventStreams.push(this);
  }
  close() {
    return undefined;
  }
}
Object.assign(globalThis, { EventSource: FakeEventSource });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

const { act, cleanup, fireEvent, render, renderHook, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { roleOptions } = await import("@/lib/auth-queries");
const { stellaToast } = await import("@stll/ui/toast");
const { useInspectorCommandStore } =
  await import("@/components/inspector/inspector-command-store");
const { useUserEventRefreshes } = await import("@/lib/user-events-sse");
const { Editor } = await import("@tiptap/core");
const { dropDraftsOfMissingTabs, tabDraft } =
  await import("@/components/inspector/tab-drafts");
const { documentOfParts } =
  await import("@/components/comments/comment-document.logic");
const { TaskComments } = await import("./task-comments");

const ORGANIZATION = "00000000-0000-7000-8000-00000000f001";
const WORKSPACE = "00000000-0000-7000-8000-00000000f002";
const TASK = "00000000-0000-7000-8000-00000000f003";
const USER = "00000000-0000-7000-8000-0000000000ff";
const COMMENTS = `/v1/tasks/${WORKSPACE}/${TASK}/comments`;

const MUTE_STATE = `/v1/tasks/${WORKSPACE}/${TASK}/mute-state`;

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  dropDraftsOfMissingTabs(new Set());
  mock.restore();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const stored = {
  id: "00000000-0000-7000-8000-00000000f010",
  authorId: USER,
  authorImage: null,
  authorName: "Owner",
  body: "Ask @Eva Nova first",
  createdAt: "2026-01-01T10:00:00.000Z",
  editedAt: null,
  mentions: [{ userId: "eva", start: 4, end: 13 }],
  mine: true,
};

type Answer = (
  request: Request,
) => Promise<Response | undefined> | Response | undefined;

const show = (answer: Answer) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      // Reads outside the test stay pending.
      (await answer(new Request(input, init))) ??
      (await new Promise<Response>(() => {})),
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "owner");
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: USER },
    session: {
      ...MEMBER_SESSION.session,
      userId: USER,
      activeOrganizationId: ORGANIZATION,
    },
  });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: ORGANIZATION,
              email: "owner@example.test",
              id: USER,
              image: null,
              name: "Owner",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <TaskComments taskId={TASK} workspaceId={WORKSPACE} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return client;
};

const refused = () => Response.json({ message: "Refused" }, { status: 409 });
const editLabel = messages.legalReader.annotations.editComment;

test("comments that cannot be read are said to be missing, and come back on retry", async () => {
  let readable = false;
  show(({ method, url }) => {
    if (method !== "GET" || new URL(url).pathname !== COMMENTS) {
      return undefined;
    }
    return readable
      ? Response.json({
          items: [stored],
          nextCursor: null,
        })
      : refused();
  });
  await screen.findByText(messages.tasks.commentsLoadFailed);
  readable = true;
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.retry }),
    );
  });
  await waitFor(() => expect(document.body.textContent).toContain("Eva Nova"));
  expect(screen.queryByText(messages.tasks.commentsLoadFailed)).toBeNull();
});

test("a refused edit keeps the box and its words, and a saved one closes it", async () => {
  let accepts = false;
  show(({ method, url }) => {
    const { pathname } = new URL(url);
    if (method === "GET" && pathname === COMMENTS) {
      return Response.json({
        items: [stored],
        nextCursor: null,
      });
    }
    if (method === "PATCH" && pathname === `${COMMENTS}/${stored.id}`) {
      return accepts ? Response.json({ id: stored.id }) : refused();
    }
    return undefined;
  });
  const toasts = spyOn(stellaToast, "add");
  try {
    fireEvent.click(await screen.findByRole("button", { name: editLabel }));
    const save = await screen.findByRole("button", {
      name: messages.common.save,
    });
    await act(async () => {
      fireEvent.click(save);
    });
    await waitFor(() =>
      expect(toasts.mock.calls.some(([toast]) => toast.type === "error")).toBe(
        true,
      ),
    );
    expect(
      screen.getByRole("textbox", { name: editLabel }).textContent,
    ).toContain("Eva Nova");

    accepts = true;
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: messages.common.save }),
      );
    });
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: editLabel }) === null).toBe(
        true,
      ),
    );
  } finally {
    toasts.mockRestore();
  }
});

test("a notification's comment is found on a later page, brought into view and marked", async () => {
  const landing = "019a0000-0000-7000-8000-00000000c0de";
  const scrolled: string[] = [];
  spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(
    function scroll(this: HTMLElement) {
      scrolled.push(this.textContent);
    },
  );
  useInspectorCommandStore
    .getState()
    .requestCommentFocus({ tabId: TASK, commentId: landing });
  show(({ method, url }) => {
    const { pathname, searchParams } = new URL(url);
    if (method !== "GET" || pathname !== COMMENTS) {
      return undefined;
    }
    return searchParams.has("cursor")
      ? Response.json({
          items: [
            {
              ...stored,
              id: landing,
              body: "The newest one",
              mentions: [],
            },
          ],
          nextCursor: null,
        })
      : Response.json({
          items: [stored],
          nextCursor: stored.id,
        });
  });
  const newest = await screen.findByText("The newest one");
  await waitFor(() => expect(scrolled).toHaveLength(1));
  expect(scrolled.at(0)).toContain("The newest one");
  expect(newest.closest("li")?.getAttribute("aria-current")).toBe("true");
  expect(useInspectorCommandStore.getState().pendingCommentFocus).toBeNull();
});

test("a page that cannot be read stops the search for a notification's comment until it is retried", async () => {
  const landing = "019a0000-0000-7000-8000-00000000c0de";
  spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(
    () => undefined,
  );
  useInspectorCommandStore
    .getState()
    .requestCommentFocus({ tabId: TASK, commentId: landing });
  const pageReads: PromiseWithResolvers<Response>[] = [];
  show(async ({ method, url }) => {
    const { pathname, searchParams } = new URL(url);
    if (method !== "GET" || pathname !== COMMENTS) {
      return undefined;
    }
    if (!searchParams.has("cursor")) {
      return Response.json({ items: [stored], nextCursor: stored.id });
    }
    const read = Promise.withResolvers<Response>();
    pageReads.push(read);
    return await read.promise;
  });
  await waitFor(() => expect(pageReads).toHaveLength(1));
  await act(async () => pageReads.at(0)?.resolve(refused()));
  await screen.findByText(messages.tasks.commentsLoadFailed);
  expect(pageReads).toHaveLength(1);

  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.retry }),
    );
  });
  expect(pageReads).toHaveLength(2);
  await act(async () =>
    pageReads.at(1)?.resolve(
      Response.json({
        items: [
          { ...stored, id: landing, body: "The newest one", mentions: [] },
        ],
        nextCursor: null,
      }),
    ),
  );
  const newest = await screen.findByText("The newest one");
  expect(newest.closest("li")?.getAttribute("aria-current")).toBe("true");
  expect(screen.queryByText(messages.tasks.commentsLoadFailed)).toBeNull();
});

test("a notification's comment that was deleted ends the search", async () => {
  useInspectorCommandStore.getState().requestCommentFocus({
    tabId: TASK,
    commentId: "019a0000-0000-7000-8000-00000000dead",
  });
  show(({ method, url }) =>
    method === "GET" && new URL(url).pathname === COMMENTS
      ? Response.json({
          items: [stored],
          nextCursor: null,
        })
      : undefined,
  );
  await waitFor(() =>
    expect(useInspectorCommandStore.getState().pendingCommentFocus).toBeNull(),
  );
});

test("muting shows on the task once the server holds it, and is taken back the same way; a refused one is said", async () => {
  let muteState = "unmuted";
  let accepts = false;
  const asked: string[] = [];
  show(({ method, url }) => {
    const { pathname } = new URL(url);
    if (method === "GET" && pathname === COMMENTS) {
      return Response.json({ items: [stored], nextCursor: null });
    }
    if (method === "GET" && pathname === MUTE_STATE) {
      return Response.json({ muteState });
    }
    if (method === "PATCH" && pathname === MUTE_STATE) {
      if (!accepts) {
        return refused();
      }
      muteState = muteState === "muted" ? "unmuted" : "muted";
      asked.push(muteState);
      return Response.json({ muteState });
    }
    return undefined;
  });
  const { mute, unmute } = messages.notifications.mute;
  const press = async (name: string) => {
    const button = await screen.findByRole("button", { name });
    await act(async () => {
      fireEvent.click(button);
    });
  };
  const toasts = spyOn(stellaToast, "add");
  await press(mute);
  await waitFor(() =>
    expect(toasts.mock.calls.some(([toast]) => toast.type === "error")).toBe(
      true,
    ),
  );
  expect(screen.queryByRole("button", { name: unmute })).toBeNull();

  accepts = true;
  await press(mute);
  await press(unmute);
  await screen.findByRole("button", { name: mute });
  expect(asked).toEqual(["muted", "unmuted"]);
});

test("a mute changed on another device shows on the open task, without reading its comments again", async () => {
  let muteState = "unmuted";
  const reads = { comments: 0, muteState: 0 };
  const client = show(({ method, url }) => {
    const { pathname } = new URL(url);
    if (method === "GET" && pathname === COMMENTS) {
      reads.comments += 1;
      return Response.json({ items: [stored], nextCursor: null });
    }
    if (method === "GET" && pathname === MUTE_STATE) {
      reads.muteState += 1;
      return Response.json({ muteState });
    }
    return undefined;
  });
  const { mute, unmute } = messages.notifications.mute;
  await screen.findByRole("button", { name: mute });
  renderHook(
    () => useUserEventRefreshes({ organizationId: ORGANIZATION, userId: USER }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  muteState = "muted";
  await act(async () => {
    eventStreams.at(0)?.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify(newNotificationRealtimeEvent()),
      }),
    );
  });
  await screen.findByRole("button", { name: unmute });
  expect(reads).toEqual({ comments: 1, muteState: 2 });
});

const editorOf = (box: HTMLElement) => {
  const editor = "editor" in box ? box.editor : undefined;
  if (!(editor instanceof Editor)) {
    throw new TypeError("The comment box has no editor");
  }
  return editor;
};
/** Types at the end of the box. */
const write = (box: HTMLElement, text: string) => {
  const editor = editorOf(box);
  act(() => {
    editor.commands.command(({ tr }) => {
      tr.insertText(text, tr.doc.content.size - 1);
      return true;
    });
  });
};

test("an unsent comment outlives the panel, and a sent one leaves nothing", async () => {
  const sent: unknown[] = [];
  const answer: Answer = async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname !== COMMENTS) {
      return undefined;
    }
    if (request.method === "GET") {
      return Response.json({ items: [stored], nextCursor: null });
    }
    sent.push(await request.json());
    return Response.json({ id: stored.id });
  };
  const box = async () =>
    await screen.findByRole("textbox", {
      name: messages.folio.comments.addPlaceholder,
    });
  show(answer);
  write(await box(), "Ask the client first");
  cleanup();

  show(answer);
  expect((await box()).textContent).toContain("Ask the client first");
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.folio.comment }),
    );
  });
  await waitFor(() => expect(sent).toHaveLength(1));
  await waitFor(() => expect(tabDraft(TASK) === undefined).toBe(true));
  expect((await box()).textContent).not.toContain("Ask the client first");
});

test("an unsaved change to a comment comes back open, and Cancel drops it", async () => {
  const answer: Answer = ({ method, url }) =>
    method === "GET" && new URL(url).pathname === COMMENTS
      ? Response.json({ items: [stored], nextCursor: null })
      : undefined;
  show(answer);
  fireEvent.click(await screen.findByRole("button", { name: editLabel }));
  write(await screen.findByRole("textbox", { name: editLabel }), " and Petr");
  cleanup();

  show(answer);
  const edited = await screen.findByRole("textbox", { name: editLabel });
  expect(edited.textContent).toContain("and Petr");
  fireEvent.click(screen.getByRole("button", { name: messages.common.cancel }));
  expect(tabDraft(TASK)).toBeUndefined();
});

const editBox = async () =>
  await screen.findByRole("textbox", { name: editLabel });
const pressSave = async () =>
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  });

/** The task's comments over a server that gives every write one answer. */
const showWithWrites = (answered: Promise<Response>, sent: unknown[] = []) => {
  const client = show(async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "GET") {
      return pathname === COMMENTS
        ? Response.json({ items: [stored], nextCursor: null })
        : undefined;
    }
    sent.push(await request.json());
    return (await answered).clone();
  });
  return { client, sent };
};
const stores = async () =>
  await Promise.resolve(Response.json({ id: stored.id }));
const isGone = (name: string) =>
  screen.queryByRole("textbox", { name }) === null;

test("a saved change to a comment leaves no draft behind", async () => {
  showWithWrites(stores());
  fireEvent.click(await screen.findByRole("button", { name: editLabel }));
  write(await editBox(), " and Petr");
  await pressSave();
  await waitFor(() => expect(isGone(editLabel)).toBe(true));
  expect(tabDraft(TASK)).toBeUndefined();
});

test.each([
  { typed: "", stays: false },
  { typed: " and Olga", stays: true },
])(
  "a change sent before the panel came back, then typed over with '$typed'",
  async ({ typed, stays }) => {
    const answer = Promise.withResolvers<Response>();
    const { sent } = showWithWrites(answer.promise);
    fireEvent.click(await screen.findByRole("button", { name: editLabel }));
    write(await editBox(), " and Petr");
    await pressSave();
    await waitFor(() => expect(sent).toHaveLength(1));
    cleanup();

    showWithWrites(stores(), sent);
    const box = await editBox();
    if (stays) {
      write(box, typed);
    }
    await pressSave();
    expect(sent).toHaveLength(1);
    await act(async () => answer.resolve(await stores()));
    await waitFor(() =>
      expect(tabDraft(TASK)?.commentEdits?.[stored.id]?.status).toBe(
        stays ? "typing" : undefined,
      ),
    );
    await waitFor(() => expect(isGone(editLabel)).toBe(!stays));
    if (stays) {
      expect((await editBox()).textContent).toContain("and Olga");
      await pressSave();
      await waitFor(() => expect(sent).toHaveLength(2));
    }
  },
);

const newLabel = messages.folio.comments.addPlaceholder;
const newBox = async () =>
  await screen.findByRole("textbox", { name: newLabel });
const enter = async () => {
  const box = await newBox();
  await act(async () => {
    fireEvent.keyDown(box, { key: "Enter" });
  });
};

test.each([
  { answer: "saved", typed: "", left: "" },
  { answer: "saved", typed: " today", left: "Ask first today" },
  { answer: "refused", typed: "", left: "Ask first" },
  { answer: "refused", typed: " today", left: "Ask first today" },
])(
  "a comment on its way cannot be sent twice: $answer, then holds '$left'",
  async ({ answer, typed, left }) => {
    const first = Promise.withResolvers<Response>();
    const { sent } = showWithWrites(first.promise);
    write(await newBox(), "Ask first");
    await enter();
    await waitFor(() => expect(sent).toHaveLength(1));
    cleanup();

    showWithWrites(stores(), sent);
    expect((await newBox()).textContent).toContain("Ask first");
    if (typed !== "") {
      write(await newBox(), typed);
    }
    await enter();
    expect(sent).toHaveLength(1);

    await act(async () =>
      first.resolve(answer === "saved" ? await stores() : refused()),
    );
    await waitFor(() =>
      expect(tabDraft(TASK)?.comment?.status).toBe(
        left === "" ? undefined : "typing",
      ),
    );
    const box = await newBox();
    await waitFor(() => expect(box.textContent.trim()).toBe(left));
    if (left !== "") {
      await enter();
      await waitFor(() => expect(sent).toHaveLength(2));
      expect(sent.at(1)).toMatchObject({ body: left });
      await waitFor(() => expect(tabDraft(TASK) === undefined).toBe(true));
    }
  },
);

test("naming a person whose name was only typed is a change", async () => {
  const plain = { ...stored, mentions: [] };
  show(({ method, url }) =>
    method === "GET" && new URL(url).pathname === COMMENTS
      ? Response.json({ items: [plain], nextCursor: null })
      : undefined,
  );
  fireEvent.click(await screen.findByRole("button", { name: editLabel }));
  const editor = editorOf(await editBox());
  act(() => {
    editor.commands.setContent(documentOfParts(commentParts(stored)), {
      emitUpdate: true,
    });
  });
  expect(tabDraft(TASK)?.commentEdits?.[stored.id]?.content).toEqual({
    body: stored.body,
    mentions: stored.mentions,
  });
});
