import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { commentParts } from "@stll/api-contract/comments";
import type { CommentContent } from "@stll/api-contract/comments";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

const { useCallback, useState } = await import("react");
const { Editor } = await import("@tiptap/react");
const { act, cleanup, fireEvent, render, screen, waitFor } =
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
const { ActionRow } = await import("@stll/ui/action-row");
const { roleOptions } = await import("@/lib/auth-queries");
const { documentOfParts } =
  await import("@/components/comments/comment-document.logic");
const { StickToBottomContext } = await import("@/hooks/use-stick-to-bottom");
const {
  EarlierVersionComments,
  MessageCommentButton,
  MessageComments,
  ThreadCommentsProvider,
} = await import("./thread-comments");

const ORGANIZATION = "00000000-0000-7000-8000-00000000f001";
const THREAD = "00000000-0000-7000-8000-00000000f002";
const ANSWER = "00000000-0000-7000-8000-00000000f003";
const OLDER_ANSWER = "00000000-0000-7000-8000-00000000f004";
const QUESTION = "00000000-0000-7000-8000-00000000f005";
const USER = "00000000-0000-7000-8000-0000000000ff";
const CHAT = `/v1/chat/threads/${THREAD}`;

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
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
  messageId: ANSWER,
  afterMessageId: null,
};

const person = (userId: string, name: string, readsThread: boolean) => ({
  userId,
  name,
  email: `${userId}@example.test`,
  image: null,
  readsThread,
});
const PEOPLE = {
  viewer: "owner",
  people: [person(USER, "Owner", true), person("eva", "Eva Nova", false)],
};
const NAMES_EVA: CommentContent = {
  body: "@Eva Nova please look",
  mentions: [{ userId: "eva", start: 0, end: 9 }],
};

type Answer = (request: Request) => Response | undefined;

type Shown = {
  sought?: string;
  hasOlder?: boolean;
  loadOlder?: () => void;
  /** What reading further up waits for before it fails; it goes well without. */
  olderFailure?: Promise<null>;
  holdAt?: (element: HTMLElement) => void;
};

const TRANSCRIPT = {
  contentRef: () => {},
  isAtBottom: true,
  isScrollable: true,
  reveal: () => undefined,
  scrollElementRef: { current: null },
  scrollRef: () => {},
  scrollToBottom: () => {},
};

/** The transcript above, whose earlier page may fail to load. */
const useOlderPages = (
  load: () => void,
  failure: Promise<null> | undefined,
) => {
  const [state, setState] = useState<"failed" | "idle" | "loading">("idle");
  const loadOlder = useCallback(async () => {
    load();
    if (failure !== undefined) {
      setState("loading");
      await failure;
      setState("failed");
    }
  }, [failure, load]);
  return {
    isLoadingOlder: state === "loading",
    loadOlder,
    loadOlderFailed: state === "failed",
  };
};

const show = (
  answer: Answer,
  {
    sought,
    hasOlder = false,
    holdAt = () => {},
    loadOlder = () => {},
    olderFailure,
  }: Shown = {},
) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      // Reads outside the test stay pending.
      answer(new Request(input, init)) ??
      (await new Promise<Response>(() => {})),
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "member");
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: USER },
    session: {
      ...MEMBER_SESSION.session,
      userId: USER,
      activeOrganizationId: ORGANIZATION,
    },
  });
  const Chat = () => {
    const older = useOlderPages(loadOlder, olderFailure);
    return (
      <ThreadCommentsProvider
        loaded={{
          messageIds: [QUESTION, ANSWER],
          hasOlder,
          ...older,
        }}
        sought={sought}
        stored
        threadId={THREAD}
      >
        <div data-testid="question">
          <EarlierVersionComments afterMessageId={QUESTION} />
        </div>
        <div data-testid="answer">
          <ActionRow density="default">
            <MessageCommentButton messageId={ANSWER} />
          </ActionRow>
          <MessageComments messageId={ANSWER} />
        </div>
      </ThreadCommentsProvider>
    );
  };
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
            <StickToBottomContext value={{ ...TRANSCRIPT, holdAt }}>
              <Chat />
            </StickToBottomContext>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return client;
};

type Written = { path: string; body: unknown; key: string | null };

/** A server that holds `items` and takes every comment. */
const chatServer = (items: readonly unknown[]) => {
  const writes: Written[] = [];
  const pending: Promise<void>[] = [];
  const answer: Answer = (request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === `${CHAT}/comments`) {
      return Response.json({ items, nextCursor: null });
    }
    if (request.method === "GET" && pathname === `${CHAT}/people`) {
      return Response.json(PEOPLE);
    }
    if (request.method === "POST") {
      const key = request.headers.get("Idempotency-Key");
      pending.push(
        (async () => {
          writes.push({ path: pathname, body: await request.json(), key });
        })(),
      );
      return Response.json({ id: stored.id });
    }
    return undefined;
  };
  return { answer, writes };
};

const button = async (name: string) =>
  await screen.findByRole("button", { name });

const firstBox = async () =>
  await screen.findByRole("textbox", {
    name: messages.folio.comments.addPlaceholder,
  });

/** Puts words in a box as its editor would hold them typed. */
const fill = async (content: CommentContent, into?: HTMLElement) => {
  const box = into ?? (await firstBox());
  await act(async () => {
    if (!("editor" in box) || !(box.editor instanceof Editor)) {
      throw new TypeError("The box has no editor");
    }
    box.editor.commands.setContent(documentOfParts(commentParts(content)), {
      emitUpdate: true,
    });
  });
};

const openBox = async () => {
  const comment = await button(messages.folio.comment);
  await act(async () => {
    fireEvent.click(comment);
  });
};

test("a comment stands at its message, and says nothing where there is none", async () => {
  show(
    chatServer([
      stored,
      { ...stored, id: OLDER_ANSWER, messageId: OLDER_ANSWER },
    ]).answer,
  );
  await waitFor(() =>
    expect(screen.getByTestId("answer").textContent).toContain("Eva Nova"),
  );
  expect(
    document.querySelectorAll("[data-chat-message-comments] li"),
  ).toHaveLength(1);
  expect((await button(messages.folio.comment)).textContent).toBe("1");
  cleanup();
  show(chatServer([]).answer);
  await button(messages.folio.comment);
  expect(document.querySelector("[data-chat-message-comments]")).toBeNull();
});

test("a comment without an author's name shows the former member's label", async () => {
  const id = "00000000-0000-7000-8000-00000000f011";
  show(
    chatServer([
      stored,
      { ...stored, authorId: "eva", authorName: null, id, mine: false },
    ]).answer,
  );
  await screen.findByText(messages.avt.history.formerMember);
  const cards = [
    ...document.querySelectorAll('[data-slot="review-comment-card"]'),
  ];
  expect(
    cards.map((card) =>
      card.textContent.includes(messages.avt.history.formerMember),
    ),
  ).toEqual([false, true]);
});

test("naming someone without the chat says what sharing shows before one press shares and comments", async () => {
  const server = chatServer([]);
  show(server.answer);
  await openBox();
  await screen.findByText(messages.chat.comments.onlyPeople);
  await fill(NAMES_EVA);
  await screen.findByText(messages.chat.comments.shareExplained);
  await screen.findByText(
    messages.chat.comments.cannotOpenYet.replace("{names}", "Eva Nova"),
  );
  const send = await button(messages.chat.comments.shareAndComment);
  await act(async () => {
    fireEvent.click(send);
  });
  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)).toMatchObject({
    path: `${CHAT}/shares/messages/${ANSWER}/comments`,
    body: { ...NAMES_EVA, shareWith: ["eva"] },
    key: expect.any(String),
  });
});

test("the reply box stands below a comment from the start and empties once sent", async () => {
  const server = chatServer([stored]);
  show(server.answer);
  const reply = async () =>
    await screen.findByRole("textbox", {
      name: messages.folio.comments.reply,
    });
  await fill({ body: "Please look", mentions: [] }, await reply());
  const box = await reply();
  expect(box.textContent).toBe("Please look");
  await act(async () => {
    fireEvent.keyDown(box, { key: "Enter" });
  });
  await waitFor(() => expect(server.writes).toHaveLength(1));
  await waitFor(() => expect(box.textContent).toBe(""));
});

test("a comment that names no one new shares nothing", async () => {
  const server = chatServer([]);
  show(server.answer);
  await openBox();
  await fill({ body: "Please look", mentions: [] });
  expect(screen.queryByText(messages.chat.comments.shareExplained)).toBeNull();
  const box = document.querySelector("[data-chat-message-comments]");
  const send = [...(box?.querySelectorAll("button") ?? [])].at(-1);
  await act(async () => {
    send?.click();
  });
  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)).toMatchObject({
    path: `${CHAT}/messages/${ANSWER}/comments`,
    body: { body: "Please look", mentions: [] },
  });
  expect(server.writes.at(0)?.body).not.toHaveProperty("shareWith");
});

test("comments that cannot be read are said to be missing, and come back on retry", async () => {
  let readable = false;
  const server = chatServer([stored]);
  show((request) =>
    !readable && new URL(request.url).pathname === `${CHAT}/comments`
      ? Response.json({ message: "Refused" }, { status: 409 })
      : server.answer(request),
  );
  await screen.findByText(messages.tasks.commentsLoadFailed);
  readable = true;
  const retry = await button(messages.common.retry);
  await act(async () => {
    fireEvent.click(retry);
  });
  await waitFor(() => expect(document.body.textContent).toContain("Eva Nova"));
});

test("a link to a comment brings in the page its message is on, and marks the comment", async () => {
  let asked = 0;
  const loadOlder = () => {
    asked += 1;
  };
  const above = { ...stored, messageId: OLDER_ANSWER };
  show(chatServer([above]).answer, {
    sought: stored.id,
    hasOlder: true,
    loadOlder,
  });
  await waitFor(() => expect(asked).toBe(1));
  cleanup();
  show(chatServer([stored]).answer, {
    sought: stored.id,
    hasOlder: true,
    loadOlder,
  });
  await waitFor(() =>
    expect(
      document.querySelector("[data-chat-comment-sought]")?.textContent,
    ).toContain("Eva Nova"),
  );
  expect(asked).toBe(1);
});

test("a page further up that cannot be read is not asked for again by itself", async () => {
  let asked = 0;
  const failure = Promise.withResolvers<null>();
  show(chatServer([{ ...stored, messageId: OLDER_ANSWER }]).answer, {
    sought: stored.id,
    hasOlder: true,
    loadOlder: () => {
      asked += 1;
    },
    olderFailure: failure.promise,
  });
  await waitFor(() => expect(asked).toBe(1));
  await act(async () => {
    failure.resolve(null);
    await failure.promise;
  });
  expect(asked).toBe(1);
});

test("comments on a replaced answer stay where the chat was cut, their author's to change, with no reply", async () => {
  const kept = { ...stored, messageId: null, afterMessageId: QUESTION };
  show(chatServer([kept]).answer, { sought: stored.id });
  await screen.findByText(messages.chat.comments.earlierVersion);
  const at = screen.getByTestId("question");
  expect(at.textContent).toContain("Eva Nova");
  expect(at.querySelector("[data-chat-comment-sought]")?.textContent).toContain(
    "Eva Nova",
  );
  expect(at.querySelector("[role=textbox]")).toBeNull();
  await button(messages.legalReader.annotations.editComment);
  await button(messages.common.deleteComment);
});

test("where the cut is not in the chat, comments on a replaced answer stand at its end, and a link finds them there", async () => {
  let asked = 0;
  const kept = { ...stored, messageId: null, afterMessageId: OLDER_ANSWER };
  const loadOlder = () => {
    asked += 1;
  };
  const shown = { sought: stored.id, loadOlder };
  // The page further up may hold the place, so it comes first.
  show(chatServer([kept]).answer, { ...shown, hasOlder: true });
  await waitFor(() => expect(asked).toBe(1));
  expect(screen.queryByText(messages.chat.comments.earlierVersion)).toBeNull();
  cleanup();
  show(chatServer([kept]).answer, shown);
  await screen.findByText(messages.chat.comments.earlierVersion);
  expect(screen.getByTestId("question").textContent).toBe("");
  expect(
    document.querySelector("[data-chat-comment-sought]")?.textContent,
  ).toContain("Eva Nova");
  expect(asked).toBe(1);
});

test("a comment a link opens the chat at holds the view, so the transcript's end does not take it back", async () => {
  const held: (string | null)[] = [];
  show(chatServer([stored]).answer, {
    sought: stored.id,
    holdAt: (element) => {
      held.push(element.textContent);
    },
  });
  await waitFor(() => expect(held).toHaveLength(1));
  expect(held.at(0)).toContain("Eva Nova");
});
