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
const { act, cleanup, render, waitFor } =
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
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { groupReviewChanges } = await import("./review-bar.logic");
const { settleReviewSessionWrites } = await import("./review-session-writes");
const { useReviewStore } = await import("./review-store");
const { makeSuggestChanges, SUGGEST_CHANGES_CALLER } =
  await import("./suggest-changes-queue");
const { useReviewActions } = await import("./use-review-actions");

const originalFetch = globalThis.fetch;
afterEach(() => {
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

/** A server whose answer to the store request waits until it is let go. */
const holdStoreAnswer = () => {
  const answer = Promise.withResolvers<undefined>();
  const decisions: { path: string; body: unknown }[] = [];
  let stores = 0;
  globalThis.fetch = Object.assign(
    async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      switch (request.method) {
        case "PUT": {
          stores += 1;
          const refs = JSON.stringify(await request.json()).matchAll(
            /"ref":"(?<ref>[^"]+)"/gu,
          );
          await answer.promise;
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
    stores: () => stores,
  };
};

/** An open draft whose chat has just proposed a change to each paragraph. */
const openProposal = async () => {
  const server = holdStoreAnswer();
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
          <Review />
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
