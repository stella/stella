import { type Ref, useImperativeHandle, useRef } from "react";

import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";
import messages from "@/i18n/langs/en.json" with { type: "json" };

registerDomEnvironment({
  url: "http://localhost:3000/workspaces/matter-fixture",
});

// The history blocker needs a router; the unload guard is not under test.
const router = await import("@tanstack/react-router");
await mock.module("@tanstack/react-router", () => ({
  ...router,
  useBlocker: () => undefined,
}));

const originalFetch = globalThis.fetch;
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useSharepointPushAfterPublish } =
  await import("@/features/sharepoint/sync/use-sharepoint-push-after-publish");
const { useReviewStore } =
  await import("@/components/ai-suggestions/review-store");
const {
  addDraftSuggestion,
  captureDraftSuggestions,
  noteOwnEdit,
  readDraftSuggestions,
  reportSessionEnded,
} = await import("./docx-draft-suggestions");
const { useDocxEditOpening } = await import("./use-docx-edit-opening");
const { useDocxEditSession } = await import("./use-docx-session-finish");
const { useEndedSession } = await import("./use-ended-session");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
  useReviewStore.setState({ sessions: {} });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000003";
const FINALIZED = {
  outcome: "finalized",
  entityId: ENTITY_ID,
  fieldId: "019a0000-0000-7000-8000-000000000004",
  versionId: "019a0000-0000-7000-8000-000000000005",
  versionNumber: 3,
} as const;
const DOWNLOAD_URL = "https://files.example.test/engagement-letter.docx";

type EditSession = ReturnType<typeof useDocxEditSession> &
  Pick<ReturnType<typeof useDocxEditOpening>, "handleLockedEditAttempt">;

/** The browser editor's wiring: the push hook beside the edit session. */
const Editor = ({
  leave,
  onClose,
  sessionRef,
}: {
  leave: () => Promise<boolean>;
  onClose: () => void;
  sessionRef: Ref<EditSession>;
}) => {
  const sharepoint = useSharepointPushAfterPublish({
    workspaceId: WORKSPACE_ID,
    entityId: ENTITY_ID,
  });
  const editSession = useDocxEditSession({
    entityId: ENTITY_ID,
    fieldId: "019a0000-0000-7000-8000-000000000006",
    finalizedBufferRef: { current: null },
    onClose,
    onSaved: undefined,
    optimisticPreviewRef: { current: null },
    preservedLoadedBufferRef: { current: null },
    previewFile: null,
    propertyId: "019a0000-0000-7000-8000-000000000007",
    sharepoint,
    workspaceId: WORKSPACE_ID,
  });
  useEndedSession(editSession, leave);
  const { handleLockedEditAttempt } = useDocxEditOpening({
    canUnlock: true,
    collaboration: {
      canEditCollaboratively: false,
      collaborationEnabled: false,
      isCollaborativeEditing: false,
      requestCollaboration: () => panic("Unexpected collaboration request"),
    },
    compatibility: { canSafelyEdit: true },
    editSession,
    fieldId: "019a0000-0000-7000-8000-000000000006",
    isEditing: false,
    onBlockedUnlock: undefined,
    onClose,
    pendingEditRequestRef: useRef(false),
    previewFile: {
      fileId: "preview",
      fileName: "Engagement letter.docx",
      mimeType: DOCX_MIME_TYPE,
      originalMimeType: DOCX_MIME_TYPE,
      buffer: new ArrayBuffer(4),
    },
  });
  useImperativeHandle(sessionRef, () => ({
    ...editSession,
    handleLockedEditAttempt,
  }));
  return null;
};

const stored = (rotatedSessionToken: string, refusedIds: string[] = []) =>
  Response.json({
    rotatedSessionToken,
    suggestions: { type: "recorded", refusedIds },
  });

type FinalizeAnswer =
  | typeof FINALIZED
  | { outcome: "no_changes" }
  | { outcome: "diverged" }
  | { outcome: "takenOver" };

/**
 * A synced document whose editor may write its SharePoint file; `finalized`
 * is how the API answers the save.
 */
const mount = (
  finalized: FinalizeAnswer = FINALIZED,
  download?: {
    resumedFromCheckpoint: boolean;
    read: () => Promise<Response>;
    heldSuggestions?: { id: string; appliedMode: "direct" }[];
  },
) => {
  const checkpoints: Request[] = [];
  // Answers taken from here first; an error stands for a reply that was lost.
  const checkpointAnswers: (Response | Error)[] = [];
  const finalizeFailures: Error[] = [];
  const releases: string[] = [];
  const finalizedRequests: {
    request: Request;
    keepalive: boolean | undefined;
  }[] = [];
  const pushes: string[] = [];
  const answerFinalize = Promise.withResolvers<undefined>();
  const finalizeSent = Promise.withResolvers<undefined>();
  let holdFinalize = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === DOWNLOAD_URL) {
        if (download) {
          return await download.read();
        }
        return new Response(new Uint8Array([80, 75, 3, 4]));
      }
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/desktop-edit-sessions/open")) {
        return Response.json({
          sessionId: "019a0000-0000-7000-8000-000000000008",
          sessionToken: "session-token",
          resumedFromCheckpoint: download?.resumedFromCheckpoint ?? false,
          downloadUrl: DOWNLOAD_URL,
          fileName: "Engagement letter.docx",
          heldSuggestions: download?.heldSuggestions ?? [],
        });
      }
      if (pathname.endsWith("/checkpoint")) {
        checkpoints.push(request);
        const scripted = checkpointAnswers.shift();
        if (scripted instanceof Error) {
          throw scripted;
        }
        if (scripted) {
          return scripted;
        }
        if (finalized.outcome === "takenOver") {
          return Response.json(
            {
              code: "desktop_edit_session_taken_over",
              message: "Session moved.",
            },
            { status: 409 },
          );
        }
        return stored("renewed");
      }
      if (pathname.endsWith("/finalize")) {
        finalizedRequests.push({ request, keepalive: init?.keepalive });
        releases.push(pathname);
        finalizeSent.resolve(undefined);
        const lost = finalizeFailures.shift();
        if (lost) {
          throw lost;
        }
        if (holdFinalize) {
          await answerFinalize.promise;
        }
        if (finalized.outcome === "diverged") {
          return finalizedRequests.length === 1
            ? Response.json(
                {
                  code: "desktop_edit_session_draft_diverged",
                  message: "File changed.",
                },
                { status: 409 },
              )
            : Response.json({ outcome: "no_changes" });
        }
        return Response.json(finalized);
      }
      if (pathname.endsWith("/desktop-edit-sessions/release")) {
        releases.push(pathname);
        return Response.json({ released: true });
      }
      if (pathname.endsWith("/sharepoint/connection")) {
        return Response.json({
          connection: {
            id: "connection",
            status: "connected",
            scope: "Files.ReadWrite.All",
            capabilities: ["files.read", "files.readwrite"],
            accountLabel: MEMBER_SESSION.user.email,
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T09:00:00Z",
          },
          enabledCapabilities: ["files.read", "files.readwrite"],
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
          accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
        });
      }
      if (pathname.endsWith(`/sharepoint/links/${WORKSPACE_ID}/${ENTITY_ID}`)) {
        return Response.json({
          link: {
            entityId: ENTITY_ID,
            driveId: "b!engagementLetters",
            itemId: "01LETTER",
            webUrl: "https://contoso.sharepoint.com/Engagement%20letter.docx",
            mode: SHAREPOINT_FILE_LINK_MODE.synced,
            syncUserId: MEMBER_SESSION.user.id,
            status: SHAREPOINT_FILE_LINK_STATUS.inSync,
            seenAt: null,
            observedAt: null,
            failureCode: null,
          },
        });
      }
      if (pathname.endsWith("/push")) {
        pushes.push(pathname);
        return Response.json({ result: "pushed", link: null });
      }
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
    { preconnect: () => undefined },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const onClose = mock(() => {});
  const leave = mock(async () => false);
  const sessionRef: { current: EditSession | null } = { current: null };
  const editor = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            ...MEMBER_SESSION.user,
            activeOrganizationId: MEMBER_SESSION.session.activeOrganizationId,
            image: null,
            preferredName: null,
            wordEditShortcut: null,
          }}
        >
          <Editor leave={leave} onClose={onClose} sessionRef={sessionRef} />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  /** Opens the edit session; the answer reads the session as it renders. */
  const opened = async () => {
    const editSession = sessionRef.current;
    if (editSession === null) {
      throw new Error("The editor did not render");
    }
    await act(async () => {
      expect(await editSession.open()).toBe(true);
    });
    return () => {
      const current = sessionRef.current;
      if (current === null) {
        throw new Error("The editor did not render");
      }
      return current;
    };
  };
  /**
   * Keeps the finalize unanswered until the returned answer runs, and waits
   * until it was sent: a save on leaving the document unmounts the editor
   * while the answer is on its way.
   */
  const holdFinalizeAnswer = () => {
    holdFinalize = true;
    return {
      sent: async () => await finalizeSent.promise,
      answer: () => answerFinalize.resolve(undefined),
    };
  };
  return {
    sessionRef,
    checkpoints,
    checkpointAnswers,
    finalizeFailures,
    finalizedRequests,
    releases,
    pushes,
    leave,
    onClose,
    editor,
    queryClient,
    opened,
    holdFinalizeAnswer,
  };
};

/** Lets every read and write the push starts settle. */
const settled = async (server: ReturnType<typeof mount>) => {
  await waitFor(() => expect(server.queryClient.isFetching()).toBe(0));
  await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));
};

test("a saved version of a synced document is written to SharePoint once", async () => {
  const server = mount();
  const session = await server.opened();

  await act(async () => {
    expect(await session().finalize()).toBe(true);
  });

  await waitFor(() => expect(server.pushes).toHaveLength(1));
  await settled(server);
  expect(server.pushes).toHaveLength(1);
  expect(server.onClose).toHaveBeenCalledTimes(1);
});

test("the version is still written when the editor closes before the save lands", async () => {
  const server = mount();
  const session = await server.opened();
  const held = server.holdFinalizeAnswer();

  let finishing: Promise<boolean> = Promise.resolve(false);
  act(() => {
    finishing = session().finalize();
  });
  await held.sent();
  server.editor.unmount();
  held.answer();
  expect(await finishing).toBe(true);

  await waitFor(() => expect(server.pushes).toHaveLength(1));
});

test("a late save cannot push to SharePoint after an organization switch", async () => {
  const server = mount();
  const session = await server.opened();
  const held = server.holdFinalizeAnswer();

  await act(async () => {
    const finishing = session().finalize();
    await held.sent();
    server.queryClient.setQueryData(sessionOptions.queryKey, {
      user: MEMBER_SESSION.user,
      session: { ...MEMBER_SESSION.session, activeOrganizationId: "org_2" },
    });
    held.answer();
    expect(await finishing).toBe(true);
  });

  await settled(server);
  expect(server.onClose).toHaveBeenCalledTimes(1);
  expect(server.pushes).toEqual([]);
});

test("a save with no changes writes nothing to SharePoint", async () => {
  const server = mount({ outcome: "no_changes" });
  const session = await server.opened();

  await act(async () => {
    await session().finalize();
  });
  await settled(server);

  expect(server.onClose).toHaveBeenCalledTimes(1);
  expect(server.pushes).toEqual([]);
});

test.each([true, false])(
  "a failed download body lets the same preview retry (resumed: %s)",
  async (resumedFromCheckpoint) => {
    const bytes = new Uint8Array([80, 75, 3, 4, 17]);
    const read = mock(async () => new Response(bytes)).mockImplementationOnce(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new TypeError("Connection interrupted"));
            },
          }),
        ),
    );
    const server = mount(
      { outcome: "no_changes" },
      { resumedFromCheckpoint, read },
    );
    const current = () =>
      server.sessionRef.current ?? panic("The editor did not render");
    act(() => current().handleLockedEditAttempt());
    await waitFor(() => expect(server.onClose).toHaveBeenCalledTimes(1));
    expect(current().state.status).toBe("idle");
    expect(read).toHaveBeenCalledTimes(1);
    expect(server.finalizedRequests).toHaveLength(
      resumedFromCheckpoint ? 0 : 1,
    );
    expect(await current().saveCheckpoint(bytes.buffer, [])).toEqual({
      type: "noSession",
    });
    expect(server.checkpoints).toHaveLength(0);

    act(() => current().handleLockedEditAttempt());
    await waitFor(() => expect(current().state.status).toBe("editing"));
    expect(current().state).toMatchObject({ buffer: bytes.buffer });
    expect(read).toHaveBeenCalledTimes(2);
    expect(server.finalizedRequests).toHaveLength(
      resumedFromCheckpoint ? 0 : 1,
    );
  },
);

test("credentials cannot write or seal a resumed draft before its bytes arrive", async () => {
  const downloading = Promise.withResolvers<undefined>();
  const draft = Promise.withResolvers<Response>();
  const server = mount(FINALIZED, {
    resumedFromCheckpoint: true,
    read: async () => {
      downloading.resolve(undefined);
      return await draft.promise;
    },
  });
  const session =
    server.sessionRef.current ?? panic("The editor did not render");
  await act(async () => {
    const opening = session.open();
    await downloading.promise;
    const early = await session.saveCheckpoint(new ArrayBuffer(17), []);
    window.dispatchEvent(new Event("pagehide"));
    draft.resolve(new Response(new Uint8Array([80, 75, 3, 4])));
    expect(await opening).toBe(true);
    expect(early).toEqual({ type: "noSession" });
  });
  expect(server.checkpoints).toHaveLength(0);
  expect(server.finalizedRequests).toHaveLength(0);
  await act(async () => {
    expect(
      await server.sessionRef.current?.saveCheckpoint(new ArrayBuffer(8), []),
    ).toEqual({
      type: "saved",
    });
  });
  expect(server.checkpoints).toHaveLength(1);
});

test("unmount leaves a persisted browser draft available for recovery", async () => {
  const server = mount();
  const session = await server.opened();
  await act(async () => {
    expect(await session().saveCheckpoint(new ArrayBuffer(4), [])).toEqual({
      type: "saved",
    });
  });
  server.editor.unmount();
  await settled(server);
  expect(server.releases).toHaveLength(0);
});

for (const phase of ["clean", "checkpointed", "pending", "cached"]) {
  test(`pagehide for a ${phase} document only seals an acknowledged session`, async () => {
    const server = mount();
    const session = await server.opened();
    await act(async () => {
      if (phase === "checkpointed") {
        await session().saveCheckpoint(new ArrayBuffer(4), []);
      }
      if (phase === "pending") {
        session().markDirty();
      }
      const event = new Event("pagehide");
      Object.defineProperty(event, "persisted", { value: phase === "cached" });
      window.dispatchEvent(event);
      window.dispatchEvent(event);
    });
    if (phase === "pending" || phase === "cached") {
      expect(server.finalizedRequests).toHaveLength(0);
      return;
    }
    await waitFor(() => expect(server.finalizedRequests).toHaveLength(1));
    const request = server.finalizedRequests.at(0);
    expect(request?.keepalive).toBe(true);
    expect(await request?.request.json()).toEqual({
      sessionToken: phase === "clean" ? "session-token" : "renewed",
    });
  });
}

for (const discard of [false, true]) {
  test(`a new base keeps the latest browser bytes until an explicit decision (discard: ${discard})`, async () => {
    const server = mount({ outcome: "diverged" });
    const session = await server.opened();
    const bytes = new Uint8Array([5, 4, 3]);
    await act(async () => {
      await session().saveCheckpoint(new ArrayBuffer(17), []);
      await session().saveCheckpoint(bytes.buffer, []);
    });
    let finishing = Promise.resolve(false);
    act(() => {
      finishing = session().finalize();
    });
    await waitFor(() => expect(session().conflict).not.toBeNull());
    const conflict = session().conflict;
    expect(await conflict?.file.arrayBuffer()).toEqual(bytes.buffer);
    await act(async () => {
      conflict?.resolve(discard);
      expect(await finishing).toBe(discard);
    });
    expect(server.finalizedRequests).toHaveLength(discard ? 2 : 1);
    if (discard) {
      expect(await server.finalizedRequests.at(1)?.request.json()).toEqual({
        sessionToken: "renewed",
        onConflict: "discard",
      });
    } else {
      expect(session().state).toMatchObject({
        status: "editing",
        sessionToken: "renewed",
      });
    }
    expect(server.onClose).toHaveBeenCalledTimes(discard ? 1 : 0);
    expect(server.pushes).toEqual([]);
  });
}

test("takeover keeps unsent changes through retries until the latest local copy is confirmed", async () => {
  const server = mount({ outcome: "takenOver" });
  const session = await server.opened();
  const snapshot = async (size: number) => {
    const buffer = new ArrayBuffer(size);
    const answer = await session().saveCheckpoint(buffer, []);
    if (answer.type !== "recover") {
      throw new Error("Missing local draft recovery");
    }
    return answer;
  };
  const first = await act(async () => await snapshot(3));
  expect(session().isDirty).toBe(true);
  expect(await session().finalize()).toBe(false);
  const latest = await act(async () => await snapshot(17));
  expect(await first.recover()).toBe(false);
  for (const discard of [false, true]) {
    let recovery = Promise.resolve(false);
    act(() => {
      recovery = latest.recover();
    });
    expect(session().conflict?.file.size).toBe(17);
    await act(async () => {
      session().conflict?.resolve(discard);
      expect(await recovery).toBe(discard);
    });
    expect(session().isDirty).toBe(!discard);
    expect(server.onClose).toHaveBeenCalledTimes(discard ? 1 : 0);
  }
  expect(server.finalizedRequests).toEqual([]);
  expect(server.pushes).toEqual([]);
});

const sentCheckpoints = async (server: ReturnType<typeof mount>) =>
  await Promise.all(
    server.checkpoints.map(async (request) => {
      const form = await request.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return panic("The checkpoint carried no file");
      }
      return [form.get("sessionToken"), file.size];
    }),
  );

const lostReply = () => new TypeError("Connection lost");

test("bytes with a lost reply are sent again before newer ones", async () => {
  const server = mount();
  const session = await server.opened();
  server.checkpointAnswers.push(
    lostReply(),
    lostReply(),
    stored("recovered"),
    stored("newer"),
  );
  await act(async () => {
    expect(
      await session().saveCheckpoint(new ArrayBuffer(3), []),
    ).toMatchObject({
      type: "unreachable",
    });
    expect(await session().saveCheckpoint(new ArrayBuffer(17), [])).toEqual({
      type: "saved",
    });
  });
  expect(await sentCheckpoints(server)).toEqual([
    ["session-token", 3],
    ["session-token", 3],
    ["session-token", 3],
    ["recovered", 17],
  ]);
  expect(session().state).toMatchObject({ sessionToken: "newer" });
});

for (const { status, next } of [
  { status: 422, next: ["session-token", 17] },
  { status: 429, next: ["session-token", 3] },
]) {
  test(`an unanswered upload ${status === 422 ? "gives way once its bytes are refused" : "stays first until the server judges it"}`, async () => {
    const server = mount();
    const session = await server.opened();
    server.checkpointAnswers.push(
      lostReply(),
      lostReply(),
      Response.json({ message: "Refused." }, { status }),
    );
    await act(async () => {
      await session().saveCheckpoint(new ArrayBuffer(3), []);
      await session().saveCheckpoint(new ArrayBuffer(17), []);
      if (status === 429) {
        await session().saveCheckpoint(new ArrayBuffer(17), []);
      }
    });
    const sent = await sentCheckpoints(server);
    expect(sent.at(3)).toEqual(next);
    expect(sent.at(-1)?.at(1)).toBe(17);
  });
}

test("a take-over during a lost reply keeps the newest text", async () => {
  const server = mount();
  const session = await server.opened();
  server.checkpointAnswers.push(
    lostReply(),
    lostReply(),
    Response.json(
      { code: "desktop_edit_session_taken_over", message: "Session moved." },
      { status: 409 },
    ),
  );
  await act(async () => {
    await session().saveCheckpoint(new ArrayBuffer(3), []);
  });
  const outcome = await act(
    async () => await session().saveCheckpoint(new ArrayBuffer(17), []),
  );
  const recover =
    outcome.type === "recover"
      ? outcome.recover
      : panic("The refused text has no way out");
  let recovery = Promise.resolve(false);
  act(() => {
    recovery = recover();
  });
  expect(session().conflict?.file.size).toBe(17);
  await act(async () => {
    session().conflict?.resolve(false);
    expect(await recovery).toBe(false);
  });
  expect(server.checkpoints).toHaveLength(3);
});

test("a finish whose reply is lost is asked for once more", async () => {
  const server = mount();
  const session = await server.opened();
  server.finalizeFailures.push(lostReply());
  await act(async () => {
    expect(await session().finalize()).toBe(true);
  });
  expect(server.finalizedRequests).toHaveLength(2);
  expect(server.onClose).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(server.pushes).toHaveLength(1));
});

const SESSION_ID = "019a0000-0000-7000-8000-000000000008";
const SUGGESTION_ID = "019a0000-0000-7000-8000-000000000021";
const OTHER_SUGGESTION_ID = "019a0000-0000-7000-8000-000000000022";
const accepted = (id: string) => ({ id, appliedMode: "direct" }) as const;

const reviewRow = (
  id: string,
  row: Partial<ReviewSuggestion> = {},
): ReviewSuggestion => ({
  id,
  origin: "chat",
  blockId: "block",
  type: "deleteBlock",
  summary: "Delete the clause",
  preview: { type: "deleteBlock", before: "text" },
  severity: "medium",
  area: "Body",
  status: "pending",
  applyMode: null,
  revisionIds: null,
  proposalBatchId: "proposal",
  undoHandle: null,
  pendingOperation: { id, type: "deleteBlock", blockId: "block" },
  snapshot: null,
  persisted: true,
  ...row,
});
const reviewRows = () =>
  (useReviewStore.getState().sessions[ENTITY_ID] ?? []).map(
    ({ id, status }) => ({ id, status }),
  );
const showRows = (...rows: ReviewSuggestion[]) => {
  useReviewStore.setState({ sessions: { [ENTITY_ID]: rows } });
};
const accept = (id: string) => {
  const apply = { sessionId: SESSION_ID, undone: false };
  showRows(reviewRow(id, { status: "accepted", draftApply: apply }));
  addDraftSuggestion(accepted(id), apply);
};
const sentSuggestions = async (request: Request | undefined) => {
  const list = (await request?.formData())?.get("suggestions");
  return typeof list === "string" ? JSON.parse(list) : list;
};

test("a save sent again names the suggestions its bytes contained", async () => {
  const server = mount();
  const session = await server.opened();
  accept(SUGGESTION_ID);
  server.checkpointAnswers.push(
    new TypeError("connection reset"),
    new TypeError("connection reset"),
  );
  await act(async () => {
    await session().saveCheckpoint(new ArrayBuffer(4), [
      accepted(SUGGESTION_ID),
    ]);
    await session().saveCheckpoint(new ArrayBuffer(8), [
      accepted(SUGGESTION_ID),
      accepted(OTHER_SUGGESTION_ID),
    ]);
  });
  const lists = await Promise.all(server.checkpoints.map(sentSuggestions));
  const first = [accepted(SUGGESTION_ID)];
  expect(lists).toEqual([
    first,
    first,
    first,
    [accepted(SUGGESTION_ID), accepted(OTHER_SUGGESTION_ID)],
  ]);
});

test("a resumed draft shows what it holds as accepted, also a suggestion being applied", async () => {
  showRows(
    reviewRow(SUGGESTION_ID, { status: "applying" }),
    reviewRow(OTHER_SUGGESTION_ID),
  );
  const server = mount(FINALIZED, {
    resumedFromCheckpoint: true,
    read: async () => new Response(new Uint8Array([80, 75, 3, 4])),
    heldSuggestions: [accepted(SUGGESTION_ID)],
  });
  await server.opened();
  expect(reviewRows()).toEqual([
    { id: SUGGESTION_ID, status: "accepted" },
    { id: OTHER_SUGGESTION_ID, status: "pending" },
  ]);
  expect(readDraftSuggestions(SESSION_ID)).toEqual([accepted(SUGGESTION_ID)]);
});

test("a refused suggestion leaves the next save, and the text stays saved", async () => {
  const server = mount();
  const session = await server.opened();
  accept(SUGGESTION_ID);
  server.checkpointAnswers.push(stored("renewed", [SUGGESTION_ID]));
  await act(async () => {
    expect(
      await session().saveCheckpoint(new ArrayBuffer(4), [
        accepted(SUGGESTION_ID),
      ]),
    ).toEqual({
      type: "saved",
    });
  });
  expect(readDraftSuggestions(SESSION_ID)).toEqual([]);
});

test.each<{
  answer: Parameters<typeof mount>[0];
  statuses: ReviewSuggestion["status"][];
}>([
  { answer: FINALIZED, statuses: ["accepted"] },
  { answer: { outcome: "no_changes" }, statuses: [] },
])(
  "a finish answered $answer.outcome settles the accepted suggestion",
  async ({ answer, statuses }) => {
    const server = mount(answer);
    const session = await server.opened();
    accept(SUGGESTION_ID);
    await act(async () => {
      expect(await session().finalize()).toBe(true);
    });
    expect(reviewRows().map(({ status }) => status)).toEqual(statuses);
    expect(readDraftSuggestions(SESSION_ID)).toEqual([]);
  },
);

test("leaving an unfinished draft stops showing its acceptance", async () => {
  const server = mount();
  const session = await server.opened();
  accept(SUGGESTION_ID);
  act(() => session().markDirty());
  server.editor.unmount();
  await waitFor(() => expect(reviewRows()).toEqual([]));
  expect(server.finalizedRequests).toHaveLength(0);
});

test("a session the server ended is left with a way back in", async () => {
  const server = mount();
  const session = await server.opened();
  // The change was put in and taken out again, so a save is refused as well.
  server.checkpointAnswers.push(
    Response.json({ message: "Session not found." }, { status: 404 }),
  );
  await act(async () => {
    session().markDirty();
    const saving = session().saveCheckpoint(new ArrayBuffer(4), []);
    reportSessionEnded(SESSION_ID);
    await saving;
  });
  await waitFor(() =>
    expect(session().state).toEqual({ status: "released", reason: "ended" }),
  );
  expect(session().isDirty).toBe(false);
  expect(server.leave).not.toHaveBeenCalled();
  await act(async () => {
    expect(await session().open()).toBe(true);
  });
  expect(session().state.status).toBe("editing");
});

test("an ended session keeps text only this tab has, every time it is reported", async () => {
  const server = mount();
  const session = await server.opened();
  noteOwnEdit(SESSION_ID);
  captureDraftSuggestions(SESSION_ID);
  // Typed while the save was on its way.
  noteOwnEdit(SESSION_ID);
  await act(async () => {
    await session().saveCheckpoint(new ArrayBuffer(4), []);
  });
  for (const reports of [1, 2]) {
    act(() => reportSessionEnded(SESSION_ID));
    await waitFor(() => expect(server.leave).toHaveBeenCalledTimes(reports));
  }
  expect(session().state.status).toBe("editing");

  captureDraftSuggestions(SESSION_ID);
  await act(async () => {
    await session().saveCheckpoint(new ArrayBuffer(8), []);
    reportSessionEnded(SESSION_ID);
  });
  await waitFor(() => expect(session().state.status).toBe("released"));
  expect(server.leave).toHaveBeenCalledTimes(2);
});
