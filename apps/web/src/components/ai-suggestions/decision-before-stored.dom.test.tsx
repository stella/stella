/**
 * A cloud chat's suggestions are listed at once and stored in the background,
 * so a person can decide on them before the server has answered. The decision
 * then follows the answer, once, under the id the server gave.
 */

import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { DocxEditorRef } from "@stll/folio-react";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { createDocx, extractDocxText, parseDocx } =
  await import("@stll/folio-core/server");
const { createEmptyDocument } = await import("@stll/folio-react");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { DocxEditor } = await import("@/components/docx/app-docx-editor");
const { openDocxDraft, readDraftSuggestions } =
  await import("@/components/docx/docx-draft-suggestions");
const { useDraftHistory } = await import("@/components/docx/use-draft-history");
const { assignUserStorage, releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { groupReviewChanges } = await import("./review-bar.logic");
const { settleReviewSessionWrites } = await import("./review-session-writes");
const { docxSuggestionsOptions } =
  await import("@/lib/workspaces/queries/docx-suggestions");
const { useReviewStore } = await import("./review-store");
const { makeSuggestChanges, SUGGEST_CHANGES_CALLER } =
  await import("./suggest-changes-queue");
const { useReviewActions } = await import("./use-review-actions");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");

const originalFetch = globalThis.fetch;
afterEach(async () => {
  await act(async () => stellaToast.dismiss());
  cleanup();
  globalThis.fetch = originalFetch;
  releaseUserStorage();
  useReviewStore.setState({ sessions: {}, applyMode: {} });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const SESSION_ID = "019a0000-0000-7000-8000-000000000001";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000002";
const PAYMENT_ID = "019a0000-0000-7000-8000-000000000011";
const NOTICE_ID = "019a0000-0000-7000-8000-000000000012";
const STORED_IDS = [PAYMENT_ID, NOTICE_ID];
const NO_PLUGINS: never[] = [];
const USER = {
  activeOrganizationId: "organization",
  id: "reader",
  email: "reader@example.test",
  name: "Reader",
  preferredName: null,
  wordEditShortcut: null,
  image: null,
  timezoneId: "UTC",
};

/** "lost": the server stores the suggestions, and its answer never arrives. */
type StoreAnswer = "stored" | "lost" | 400 | 401 | 500;

/**
 * A server whose answer to the store request waits until it is let go. It
 * gives the answers in turn, then stores. The same request under the same key
 * is one batch; anything else would be stored beside it.
 */
const holdStoreAnswer = (answers: StoreAnswer[]) => {
  const answer = Promise.withResolvers<undefined>();
  const decisions: { path: string; body: unknown }[] = [];
  const storedBatches = new Set<string>();
  let stores = 0;
  globalThis.fetch = Object.assign(
    async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      switch (request.method) {
        case "PUT": {
          stores += 1;
          const batch = await request.text();
          const refs = batch.matchAll(/"ref":"(?<ref>[^"]+)"/gu);
          await answer.promise;
          const next = answers.shift() ?? "stored";
          if (typeof next === "number") {
            return Response.json({ message: "Refused" }, { status: next });
          }
          const key =
            request.headers.get("Idempotency-Key") ?? panic("Missing key");
          storedBatches.add(`${key} ${batch}`);
          if (next === "lost") {
            throw new TypeError("Failed to fetch");
          }
          return Response.json({
            items: [...refs].map(({ groups }, index) => ({
              ref: groups?.["ref"],
              id: STORED_IDS[index],
            })),
            createdAt: "2026-10-17T00:00:00.000Z",
          });
        }
        case "PATCH":
          decisions.push({ path: pathname, body: await request.json() });
          return Response.json({ updated: true });
        default:
          return expect.unreachable(`${request.method} ${pathname}`);
      }
    },
    { preconnect: originalFetch.preconnect },
  );
  return {
    decisions,
    letGo: () => answer.resolve(undefined),
    storedBatches: () => storedBatches.size,
    storedRefs: () =>
      [...storedBatches].flatMap((batch) =>
        [...batch.matchAll(/"ref":"(?<ref>[^"]+)"/gu)].map(
          ({ groups }) => groups?.["ref"],
        ),
      ),
    stores: () => stores,
  };
};

/** An open draft whose chat has just proposed a change to each paragraph. */
const openProposal = async (answers: StoreAnswer[] = []) => {
  assignUserStorage(USER.id);
  const server = holdStoreAnswer(answers);
  const seed = createEmptyDocument({ initialText: "Pay in 30 days." });
  seed.package.document.content.push(
    ...createEmptyDocument({ initialText: "Give notice by mail." }).package
      .document.content,
  );
  const document = await parseDocx(await createDocx(seed));
  const { draft } = openDocxDraft({
    sessionId: SESSION_ID,
    entityId: ENTITY_ID,
    held: [],
  });
  const session = {
    status: "editing",
    draft,
    sessionToken: "session-token",
    buffer: new ArrayBuffer(0),
    fileName: "letter.docx",
  } as const;
  const editorRef = React.createRef<DocxEditorRef>();
  const latest: { actions: ReturnType<typeof useReviewActions> | null } = {
    actions: null,
  };
  const queryClient = new QueryClient();
  const { queryKey: pendingKey } = docxSuggestionsOptions({
    workspaceId: "matter",
    entityId: ENTITY_ID,
  });
  queryClient.setQueryData(pendingKey, { items: [] });
  const Review = () => {
    const actions = useReviewActions({
      entityId: ENTITY_ID,
      docxEditorRef: editorRef,
      docxEditable: true,
      persistence: {
        type: "workspace",
        workspaceId: "matter",
        fileFieldId: "file",
      },
    });
    React.useLayoutEffect(() => {
      latest.actions = actions;
    }, [actions]);
    return (
      <DocxEditor
        accessibleName="Review"
        document={document}
        {...useDraftHistory(NO_PLUGINS, session, editorRef)}
        ref={editorRef}
        showOutline={false}
        showToolbar={false}
      />
    );
  };
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={USER}>
          <ToastProvider closeLabel="Close notification">
            <Review />
          </ToastProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const editor = () => editorRef.current ?? panic("Missing editor");
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
  const snapshot = editor().createAIEditSnapshot() ?? panic("Missing snapshot");
  const blockOf = (text: string) =>
    snapshot.blocks.find((block) => block.text === text)?.id ??
    panic(`Missing paragraph ${text}`);

  act(() => {
    useReviewStore.getState().setApplyMode(ENTITY_ID, "direct");
    makeSuggestChanges({
      barEntityId: null,
      caller: SUGGEST_CHANGES_CALLER.cloud,
      editorBridge: {
        snapshot: () => snapshot,
        applyDocumentOperations: () =>
          expect.unreachable("The document changes only on Accept"),
        getChanges: () => [],
        getComments: () => [],
        replyToComment: () => false,
        resolveComment: () => false,
      },
      input: {
        operations: [
          {
            type: "replaceInBlock",
            blockId: blockOf("Pay in 30 days."),
            find: "30",
            replace: "45",
            severity: "low",
            area: "Payment",
          },
          {
            type: "replaceInBlock",
            blockId: blockOf("Give notice by mail."),
            find: "mail",
            replace: "courier",
            severity: "low",
            area: "Notice",
          },
        ],
      },
      lastSent: snapshot,
      nowMs: () => 0,
      reviewEntityId: ENTITY_ID,
      store: {
        queryClient,
        workspaceId: "matter",
        entityId: ENTITY_ID,
        chatThreadId: undefined,
      },
    });
  });
  const rows = () => useReviewStore.getState().sessions[ENTITY_ID] ?? [];
  const press = async (
    action: "acceptChange" | "rejectChange",
    index: number,
  ) => {
    const actions = latest.actions ?? panic("Missing actions");
    const row = rows().at(index) ?? panic("The suggestion left the list");
    const change =
      groupReviewChanges([row], snapshot.blocks).at(0) ??
      panic("Missing change");
    await actions[action](change);
  };
  return {
    press,
    rows,
    server,
    named: () => readDraftSuggestions(draft).map(({ id }) => id),
    /** The pending suggestions as last read from the server. */
    pendingList: () => queryClient.getQueryState(pendingKey),
    settle: async () => {
      await act(async () => {
        await settleReviewSessionWrites(ENTITY_ID);
      });
    },
    paragraphs: async () => {
      const bytes =
        (await act(async () => await editor().save())) ??
        panic("Missing export");
      return (await extractDocxText(bytes)).paragraphs.map(({ text }) => text);
    },
  };
};

const DECISION_PATH = `/v1/docx-suggestions/matter/entity/${ENTITY_ID}/suggestion`;
const NOT_SAVED = messages.docxReview.persistFailed;
const tryAgainButtons = () =>
  screen.queryAllByRole("button", { name: messages.common.tryAgain });

/** The person presses the button of the one notice there is. */
const pressTryAgain = async () => {
  const [button = panic("No way to try again"), ...others] = tryAgainButtons();
  expect(others).toEqual([]);
  await act(async () => {
    fireEvent.click(button);
  });
};

for (const { name, failure, requests } of [
  { name: "fails", failure: [500], requests: 1 },
  { name: "asks to sign in again", failure: [401], requests: 1 },
  // A lost answer is asked for again twice before the person is told.
  {
    name: "is answered, and the answer lost",
    failure: ["lost", "lost", "lost"],
    requests: 3,
  },
] satisfies { name: string; failure: StoreAnswer[]; requests: number }[]) {
  test(`a store request that ${name} is said, and trying again brings the decisions along once`, async () => {
    const { named, paragraphs, press, rows, server, settle } =
      await openProposal([...failure, ...failure]);
    await act(async () => {
      await press("acceptChange", 0);
    });
    server.letGo();
    await settle();
    expect(screen.getAllByText(NOT_SAVED)).toHaveLength(1);
    expect(server.stores()).toBe(requests);
    expect(rows()).toMatchObject([
      { status: "accepted" },
      { status: "pending" },
    ]);

    // It fails once more, and only a person asks again.
    await pressTryAgain();
    await settle();
    expect(server.stores()).toBe(2 * requests);
    expect(server.decisions).toEqual([]);

    // One more decision while the suggestions are still not stored.
    await act(async () => {
      await press("rejectChange", 1);
    });
    await pressTryAgain();
    await settle();

    expect(server.stores()).toBe(2 * requests + 1);
    expect(server.storedBatches()).toBe(1);
    expect(
      server.decisions.toSorted((a, b) => (a.path < b.path ? -1 : 1)),
    ).toEqual([
      {
        path: `${DECISION_PATH}/${PAYMENT_ID}/resolve`,
        body: {
          status: "accepted",
          appliedMode: "direct",
          editSessionId: SESSION_ID,
        },
      },
      {
        path: `${DECISION_PATH}/${NOTICE_ID}/resolve`,
        body: { status: "rejected" },
      },
    ]);
    expect(rows()).toMatchObject([
      { id: PAYMENT_ID, persisted: true, status: "accepted" },
      { id: NOTICE_ID, persisted: true, status: "rejected" },
    ]);
    expect(named()).toEqual([PAYMENT_ID]);
    expect(await paragraphs()).toEqual([
      "Pay in 45 days.",
      "Give notice by mail.",
    ]);
    expect(tryAgainButtons()).toEqual([]);
  });
}

test("a decision on the stored copy of a suggestion stands when the person tries again", async () => {
  const { named, pendingList, press, rows, server, settle } =
    await openProposal(["lost", "lost", "lost"]);
  server.letGo();
  await settle();
  // The list is read again after a lost answer, and holds what was stored.
  act(() => {
    useReviewStore.getState().hydrateSuggestions(
      ENTITY_ID,
      rows().map((row, index) => ({
        ...row,
        id: STORED_IDS[index] ?? panic("Missing id"),
        persisted: true,
      })),
    );
  });
  await act(async () => {
    await press("acceptChange", 2);
  });
  await settle();
  expect(server.decisions).toHaveLength(1);

  await pressTryAgain();
  await settle();

  expect(rows()).toHaveLength(2);
  expect(rows()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: PAYMENT_ID, status: "accepted" }),
      expect.objectContaining({ id: NOTICE_ID, status: "pending" }),
    ]),
  );
  expect(server.decisions).toHaveLength(1);
  expect(named()).toEqual([PAYMENT_ID]);
  // What is pending now, only the server knows: it is asked, not guessed.
  expect(pendingList()).toMatchObject({
    data: { items: [] },
    isInvalidated: true,
  });
});

test("suggestions nobody has decided on yet are stored by trying again", async () => {
  const { rows, server, settle } = await openProposal([500]);
  server.letGo();
  await settle();
  await pressTryAgain();
  await settle();

  expect(server.decisions).toEqual([]);
  expect(rows()).toMatchObject([
    { id: PAYMENT_ID, persisted: true, status: "pending" },
    { id: NOTICE_ID, persisted: true, status: "pending" },
  ]);
});

test("suggestions stella refuses are said to be unsaved, with no way to try again", async () => {
  const { press, rows, server, settle } = await openProposal([400]);
  await act(async () => {
    await press("acceptChange", 0);
  });
  server.letGo();
  await settle();

  expect(screen.getAllByText(NOT_SAVED)).toHaveLength(1);
  expect(tryAgainButtons()).toEqual([]);
  expect(server.stores()).toBe(1);
  expect(server.decisions).toEqual([]);
  expect(rows()).toMatchObject([{ status: "accepted" }, { status: "pending" }]);
});

test("suggestions that may be stored already are not said to be only here", async () => {
  const { server, settle } = await openProposal([
    "lost",
    "lost",
    "lost",
    500,
    400,
  ]);
  server.letGo();
  await settle();
  for (const isLast of [false, true]) {
    await pressTryAgain();
    await settle();
    expect(screen.getAllByText(NOT_SAVED)).toHaveLength(1);
    expect(
      screen.queryByText(messages.docxReview.suggestionsNotSavable),
    ).toBeNull();
    expect(tryAgainButtons()).toHaveLength(isLast ? 0 : 1);
  }
});

for (const { name, answer, isLeftOut } of [
  {
    name: "is not stored with the others when stella stored none",
    answer: 401,
    isLeftOut: true,
  },
  // The server may have stored them and failed after that. The unchanged
  // request then stores nothing a second time.
  {
    name: "stays in the request when stella may have stored it",
    answer: 500,
    isLeftOut: false,
  },
] as const) {
  test(`a suggestion that has left the list ${name}`, async () => {
    const { rows, server, settle } = await openProposal([answer]);
    server.letGo();
    await settle();
    const [left = panic("Missing suggestion"), kept] = rows();
    act(() => {
      useReviewStore
        .getState()
        .replaceSuggestions(ENTITY_ID, (row) =>
          row.id === left.id ? null : row,
        );
    });
    await pressTryAgain();
    await settle();

    expect(server.storedRefs()).toEqual(
      isLeftOut ? [kept?.id] : [left.id, kept?.id],
    );
    expect(rows()).toMatchObject([{ persisted: true, status: "pending" }]);
  });
}

test("a person who signs in again can still save the suggestions", async () => {
  const { rows, server, settle } = await openProposal([401, 401]);
  server.letGo();
  await settle();
  act(() => releaseUserStorage());
  await pressTryAgain();
  await settle();
  act(() => assignUserStorage(USER.id));
  await pressTryAgain();
  await settle();

  expect(rows()).toMatchObject([
    { id: PAYMENT_ID, persisted: true },
    { id: NOTICE_ID, persisted: true },
  ]);
});

for (const { name, leave } of [
  {
    name: "the suggestions have left the list",
    leave: () => useReviewStore.getState().resetSession(ENTITY_ID),
  },
  {
    name: "somebody else has signed in",
    leave: () => assignUserStorage("another-reader"),
  },
]) {
  test(`trying again stores nothing once ${name}`, async () => {
    const { server, settle } = await openProposal([500]);
    server.letGo();
    await settle();
    act(leave);
    await pressTryAgain();
    await settle();

    expect(server.stores()).toBe(1);
  });
}

for (const { name, isAnsweredWhilePressed } of [
  { name: "after the decision", isAnsweredWhilePressed: false },
  { name: "while the decision is made", isAnsweredWhilePressed: true },
]) {
  test(`a decision made before the suggestion is stored is sent once when the answer comes ${name}`, async () => {
    const { named, paragraphs, press, rows, server, settle } =
      await openProposal();
    await waitFor(() => expect(server.stores()).toBe(1));
    expect(rows()).toMatchObject([
      { status: "pending" },
      { status: "pending" },
    ]);

    await act(async () => {
      const pressed = [press("acceptChange", 0), press("rejectChange", 1)];
      if (isAnsweredWhilePressed) {
        server.letGo();
      }
      await Promise.all(pressed);
    });
    if (!isAnsweredWhilePressed) {
      expect(rows()).toMatchObject([
        { status: "accepted" },
        { status: "rejected" },
      ]);
      expect(server.decisions).toEqual([]);
      server.letGo();
    }
    await settle();

    expect(
      server.decisions.toSorted((a, b) => (a.path < b.path ? -1 : 1)),
    ).toEqual([
      {
        path: `${DECISION_PATH}/${PAYMENT_ID}/resolve`,
        body: {
          status: "accepted",
          appliedMode: "direct",
          editSessionId: SESSION_ID,
        },
      },
      {
        path: `${DECISION_PATH}/${NOTICE_ID}/resolve`,
        body: { status: "rejected" },
      },
    ]);
    expect(server.stores()).toBe(1);
    expect(rows()).toMatchObject([
      { id: PAYMENT_ID, persisted: true, status: "accepted" },
      { id: NOTICE_ID, persisted: true, status: "rejected" },
    ]);
    // The next save names the accepted one under the id the server knows.
    expect(named()).toEqual([PAYMENT_ID]);
    expect(await paragraphs()).toEqual([
      "Pay in 45 days.",
      "Give notice by mail.",
    ]);
  });
}
