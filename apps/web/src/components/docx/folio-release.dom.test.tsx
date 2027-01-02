import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";

import type { DocxEditorRef } from "./app-docx-editor";
import { writeDocumentCopy } from "./editor-snapshot";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, render, renderHook, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { executeFolioToolCall, FOLIO_AGENT_TOOL_NAMES } =
  await import("@stll/folio-agents");
const { createEmptyDocument } = await import("@stll/folio-react");
const { createDocx, FolioDocxReviewer, parseDocx } =
  await import("@stll/folio-core/server");
const { DocxEditor } = await import("./app-docx-editor");
const { createDocxAgentBridge } = await import("./docx-agent-bridge");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const englishMessages = await loadLocaleMessages("en");

afterEach(() => {
  cleanup();
  releaseUserStorage();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("published editor holds agent comments and saves applied operations for reopen", async () => {
  const editorRef = React.createRef<DocxEditorRef>();
  const document = await parseDocx(
    await createDocx(createEmptyDocument({ initialText: "Seed paragraph." })),
  );
  const editorErrors: Error[] = [];
  const onError = (error: Error) => {
    editorErrors.push(error);
  };
  render(
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxEditor
        accessibleName="Test document"
        document={document}
        onError={onError}
        ref={editorRef}
        showOutline={false}
        showToolbar={false}
      />
    </IntlProvider>,
  );
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  const getEditor = () => {
    const editor = editorRef.current;
    if (!editor) {
      throw new Error("Published editor ref did not mount");
    }
    return editor;
  };
  await act(async () => {
    getEditor().ensureEditorView({ focus: false });
  });
  await waitFor(() =>
    expect(getEditor().createAIEditSnapshot()).not.toBeNull(),
  );

  const snapshot = getEditor().createAIEditSnapshot();
  if (!snapshot) {
    throw new Error("Published editor snapshot is unavailable");
  }
  const block = snapshot.blocks.at(0);
  if (!block) {
    throw new Error("Synthetic document has no editable block");
  }

  const bridge = createDocxAgentBridge({
    author: "Test author",
    editor: getEditor(),
  });
  const documentComments = () =>
    getEditor().getEditor()?.getCanonicalComments() ?? [];

  let addedOk = false;
  await act(async () => {
    const added = executeFolioToolCall(
      FOLIO_AGENT_TOOL_NAMES.addComment,
      { blockId: block.id, text: "Review this paragraph" },
      bridge,
    );
    addedOk = added.ok;
  });
  expect(addedOk).toBe(true);
  await waitFor(() => expect(documentComments()).toHaveLength(1));

  const comment = documentComments().at(0);
  if (!comment) {
    throw new Error("Agent comment did not reach the document");
  }
  await act(async () => {
    const replied = executeFolioToolCall(
      FOLIO_AGENT_TOOL_NAMES.replyComment,
      { commentId: String(comment.id), text: "I agree" },
      bridge,
    );
    expect(replied.ok).toBe(true);
  });
  await waitFor(() =>
    expect(
      documentComments().filter((reply) => reply.parentId === comment.id),
    ).toHaveLength(1),
  );
  await act(async () => {
    const resolved = executeFolioToolCall(
      FOLIO_AGENT_TOOL_NAMES.resolveComment,
      { commentId: String(comment.id) },
      bridge,
    );
    expect(resolved.ok).toBe(true);
  });
  await waitFor(() =>
    expect(
      documentComments().find((entry) => entry.id === comment.id)?.done,
    ).toBe(true),
  );

  // A copy holds the text and the comments, as a save does, and leaves both
  // unsaved.
  await act(async () => {
    const added = getEditor().applyDocumentOperations({
      undefinedReferences: "refuse",
      snapshot:
        getEditor().createAIEditSnapshot() ?? panic("No document snapshot"),
      batch: {
        version: 1,
        mode: "direct",
        operations: [
          {
            id: "copy-insert",
            type: "insertAfterBlock",
            blockId: block.id,
            text: "Added paragraph",
          },
        ],
      },
    });
    expect(added.status).toBe("committed");
  });
  expect(getEditor().hasPendingChanges()).toBe(true);
  const copy =
    (await act(async () => await writeDocumentCopy(getEditor()))) ??
    panic("The editor wrote no copy");
  expect(getEditor().hasPendingChanges()).toBe(true);
  const saved =
    (await act(async () => await getEditor().save({ selective: false }))) ??
    panic("The editor wrote no document");
  expect(getEditor().hasPendingChanges()).toBe(false);
  const partsOf = async (bytes: ArrayBuffer) => {
    const zip = await ZipArchive.read(bytes);
    return {
      body: await zip.entry("word/document.xml")?.text(),
      comments: await zip.entry("word/comments.xml")?.text(),
    };
  };
  const copied = await partsOf(copy);
  expect(copied.body).toContain("Added paragraph");
  expect(copied.comments).toContain("Review this paragraph");
  expect(copied).toEqual(await partsOf(saved));

  const operationSnapshot = getEditor().createAIEditSnapshot();
  if (!operationSnapshot) {
    throw new Error("Operation snapshot is unavailable");
  }
  const operationBlock = operationSnapshot.blocks.at(0);
  if (!operationBlock) {
    throw new Error("Operation target block is unavailable");
  }
  const applied = await act(async () =>
    getEditor().applyDocumentOperations({
      undefinedReferences: "refuse",
      snapshot: operationSnapshot,
      batch: {
        version: 1,
        mode: "direct",
        operations: [
          {
            id: "release-smoke-replace",
            type: "replaceBlock",
            blockId: operationBlock.id,
            text: "Published operation saved",
          },
        ],
      },
    }),
  );
  expect(applied.status).toBe("committed");
  expect(applied.undoHandle).not.toBeNull();
  const savedBuffer = await act(async () => getEditor().save());
  expect(editorErrors).toEqual([]);
  expect(savedBuffer).toBeInstanceOf(ArrayBuffer);
  if (!savedBuffer) {
    throw new Error("Published editor did not save a buffer");
  }

  await act(async () => getEditor().loadDocumentBuffer(savedBuffer));
  await waitFor(() =>
    expect(getEditor().createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
      "Published operation saved",
    ),
  );

  const undoSnapshot = getEditor().createAIEditSnapshot();
  if (!undoSnapshot) {
    throw new Error("Reopened editor snapshot is unavailable");
  }
  const undoBlock = undoSnapshot.blocks.at(0);
  if (!undoBlock) {
    throw new Error("Reopened operation target is unavailable");
  }
  const secondApply = await act(async () =>
    getEditor().applyDocumentOperations({
      undefinedReferences: "refuse",
      snapshot: undoSnapshot,
      batch: {
        version: 1,
        mode: "direct",
        operations: [
          {
            id: "release-smoke-undo",
            type: "replaceBlock",
            blockId: undoBlock.id,
            text: "Temporary replacement",
          },
        ],
      },
    }),
  );
  expect(secondApply.status).toBe("committed");
  const undoHandle = secondApply.undoHandle;
  if (!undoHandle) {
    throw new Error("Committed operation has no undo handle");
  }
  let undoStatus = "";
  await act(async () => {
    undoStatus = getEditor().undoDocumentOperations(undoHandle).status;
  });
  expect(undoStatus).toBe("undone");
  await waitFor(() =>
    expect(getEditor().createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
      "Published operation saved",
    ),
  );
});

test("the editor honours a paragraph hash the server read from the same file", async () => {
  const bytes = await createDocx(
    createEmptyDocument({ initialText: "Payment is due in 60 days." }),
  );
  const read = (await FolioDocxReviewer.fromBuffer(bytes)).snapshot();
  const { id: blockId, contentHash } =
    Object.values(read.anchors).at(0) ?? panic("Missing paragraph");
  const document = await parseDocx(bytes);
  const editorRef = React.createRef<DocxEditorRef>();
  render(
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxEditor
        accessibleName="Test document"
        document={document}
        ref={editorRef}
        showOutline={false}
        showToolbar={false}
      />
    </IntlProvider>,
  );
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  const editor = () => editorRef.current ?? panic("Missing editor");
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
  const firstText = () => editor().createAIEditSnapshot()?.blocks.at(0)?.text;
  const accept = async (text: string) =>
    await act(async () =>
      editor().applyDocumentOperations({
        undefinedReferences: "refuse",
        snapshot: editor().createAIEditSnapshot() ?? panic("Missing snapshot"),
        batch: {
          version: 1,
          mode: "direct",
          atomic: true,
          operations: [
            {
              id: "server-read",
              type: "replaceBlock",
              blockId,
              text,
              precondition: { blockContentHash: contentHash },
            },
          ],
        },
      }),
    );

  expect((await accept("Payment is due in 30 days.")).skipped).toEqual([]);
  expect(firstText()).toBe("Payment is due in 30 days.");
  // The paragraph now differs from the one the server read.
  expect((await accept("Payment is due in 10 days.")).skipped).toMatchObject([
    { id: "server-read", reason: "preconditionFailed" },
  ]);
  expect(firstText()).toBe("Payment is due in 30 days.");
});

test("the editor still answers for its last change while it leaves the page", async () => {
  const document = await parseDocx(
    await createDocx(createEmptyDocument({ initialText: "Seed paragraph." })),
  );
  const editorRef: { current: DocxEditorRef | null } = { current: null };
  const heldOnLeaving: boolean[] = [];
  const attach = (editor: DocxEditorRef) => {
    editorRef.current = editor;
    return () => {
      heldOnLeaving.push(editor.hasPendingChanges());
    };
  };
  const page = render(
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxEditor
        accessibleName="Test document"
        document={document}
        ref={attach}
        showOutline={false}
        showToolbar={false}
      />
    </IntlProvider>,
  );
  const editor = () => editorRef.current ?? panic("Missing editor");
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  const view = await waitFor(
    () => editor().getEditorRef()?.getActiveView() ?? panic("Missing view"),
  );
  act(() => {
    view.dom.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        data: "Typed. ",
        inputType: "insertText",
      }),
    );
  });
  expect(editor().hasPendingChanges()).toBe(true);
  page.unmount();
  expect(heldOnLeaving.at(-1)).toBe(true);
});

test("DOCX approval stays with the initiating review across mode changes, switches and retries", async () => {
  const { QueryClient, QueryClientProvider } =
    await import("@tanstack/react-query");
  const { AuthenticatedUserProvider } =
    await import("@/lib/authenticated-user-context");
  const { useReviewActions } =
    await import("@/components/ai-suggestions/use-review-actions");
  const { useReviewStore } =
    await import("@/components/ai-suggestions/review-store");
  const { reviewChangeOf } =
    await import("@/components/ai-suggestions/review-bar.logic");
  const { stageReviewSuggestions } =
    await import("@/components/ai-suggestions/review-suggestion-staging");
  const { stellaToast } = await import("@stll/ui/toast");
  const entityId = "review-views";
  const otherEntity = "review-next";
  const editorRef = React.createRef<DocxEditorRef>();
  const document = await parseDocx(
    await createDocx(createEmptyDocument({ initialText: "Seed paragraph." })),
  );
  const editor = () => editorRef.current ?? panic("Missing editor");
  const surface = (
    mode: "all-markup" | "final" | "original",
    key = entityId,
  ) => (
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxEditor
        key={key}
        accessibleName="Review view"
        document={document}
        ref={editorRef}
        reviewDisplayMode={mode}
        showOutline={false}
        showToolbar={false}
      />
    </IntlProvider>
  );
  const rendered = render(surface("all-markup"));
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
  const snapshot = editor().createAIEditSnapshot() ?? panic("Missing snapshot");
  const blockId = snapshot.blocks.at(0)?.id ?? panic("Missing text block");
  const proposal = (id: string, operationId = id): ReviewSuggestion => ({
    id,
    blockId,
    origin: "chat",
    type: "replaceBlock",
    status: "pending",
    summary: "Replace paragraph",
    severity: "low",
    area: "Spelling",
    preview: {
      type: "replaceBlock",
      before: "Seed paragraph.",
      after: "New text.",
    },
    pendingOperation: {
      id: operationId,
      blockId,
      type: "replaceBlock",
      text: "New text.",
    },
    snapshot,
    proposalBatchId: "batch",
    applyMode: null,
    revisionIds: null,
    undoHandle: null,
  });
  const stagedOperation = "staged-operation";
  const staged = proposal("staged-row", stagedOperation);
  const queued = proposal("queued");
  const store = useReviewStore.getState();
  store.appendSuggestions(entityId, [staged, queued]);
  const warning = jest.spyOn(stellaToast, "add").mockReturnValue("warning");
  const toast = jest.spyOn(stellaToast, "info").mockReturnValue("review");
  try {
    act(() => {
      stageReviewSuggestions({
        canStage: true,
        editor: editor(),
        managedSuggestionIds: new Set(),
        suggestions: [staged],
        updateSuggestion: (id, patch) =>
          store.updateSuggestion(entityId, id, patch),
      });
    });
    const stagedIds = () =>
      editor()
        .getSuggestions()
        .map(({ suggestionId }) => suggestionId);
    expect(stagedIds()).toContain(stagedOperation);
    const client = new QueryClient();
    const user = {
      activeOrganizationId: "org",
      id: "reader",
      email: "reader@example.test",
      name: "Reader",
      preferredName: null,
      wordEditShortcut: null,
      image: null,
      timezoneId: "UTC",
    };
    let unlock = Promise.withResolvers<{ type: "editing" }>();
    let waitingForUnlock = false;
    let workspaceId = "review-matter";
    const {
      result,
      rerender: switchReview,
      unmount,
    } = renderHook(
      (target: string) =>
        useReviewActions({
          entityId: target,
          docxEditorRef: editorRef,
          docxEditable: false,
          requestDocxEditMode: async () =>
            waitingForUnlock ? await unlock.promise : { type: "editing" },
          persistence: {
            type: "workspace",
            workspaceId,
            fileFieldId: target,
          },
        }),
      {
        initialProps: entityId,
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
              <AuthenticatedUserProvider user={user}>
                {children}
              </AuthenticatedUserProvider>
            </IntlProvider>
          </QueryClientProvider>
        ),
      },
    );
    const statuses = () =>
      useReviewStore.getState().sessions[entityId]?.map(({ status }) => status);
    const liveChange = (id: string) =>
      reviewChangeOf(
        useReviewStore
          .getState()
          .sessions[entityId]?.find((row) => row.id === id) ??
          panic("Missing review row"),
      );
    const stagedChange = liveChange(staged.id);
    const queuedChange = liveChange(queued.id);
    rendered.rerender(surface("final"));
    await act(async () => result.current.acceptChange(queuedChange));
    expect(statuses()).toEqual(["pending", "pending"]);
    rendered.rerender(surface("original"));
    await act(async () =>
      result.current.acceptAll([stagedChange, queuedChange]),
    );
    act(() => result.current.rejectChange(stagedChange));
    expect(statuses()).toEqual(["pending", "pending"]);
    expect(stagedIds()).toContain(stagedOperation);
    expect(toast).toHaveBeenCalledTimes(3);
    expect(toast).toHaveBeenCalledWith("Switch to All Markup to edit");
    act(() => result.current.rejectChange(queuedChange));
    expect(statuses()).toEqual(["pending", "rejected"]);
    act(() => result.current.revertChange(liveChange(queued.id)));
    expect(statuses()).toEqual(["pending", "rejected"]);
    rendered.rerender(surface("all-markup"));
    act(() => result.current.rejectChange(stagedChange));
    expect(statuses()).toEqual(["rejected", "rejected"]);
    expect(stagedIds()).not.toContain(stagedOperation);
    act(() => result.current.revertChange(liveChange(queued.id)));
    expect(statuses()).toEqual(["rejected", "pending"]);

    // Reconciliation and a switch to Final can both land while unlocking.
    waitingForUnlock = true;
    const pending = liveChange(queued.id);
    let accepting: Promise<void> | undefined;
    let acceptingAll: Promise<void> | undefined;
    act(() => {
      store.appendSuggestions(entityId, [proposal("bulk")]);
      accepting = result.current.acceptChange(pending);
      acceptingAll = result.current.acceptAll([liveChange("bulk")]);
    });
    expect(statuses()).toEqual(["rejected", "applying", "pending"]);
    act(() => {
      store.reconcileServerIds(entityId, {
        refToId: { [queued.id]: "server-row" },
        createdAt: new Date(0),
      });
    });
    rendered.rerender(surface("final"));
    await act(async () => {
      unlock.resolve({ type: "editing" });
      await Promise.all([accepting, acceptingAll]);
    });
    expect(liveChange("server-row").members[0].status).toBe("pending");
    expect(liveChange("bulk").members[0].status).toBe("pending");
    expect(toast).toHaveBeenCalledTimes(6);

    rendered.rerender(surface("all-markup"));
    const { settleReviewSessionWrites } =
      await import("@/components/ai-suggestions/review-session-writes");
    // A replacement session may reuse client operation ids. Neither single
    // nor bulk approval may follow the currently visible editor after unlock.
    const otherId = "other-review";
    try {
      act(() => store.appendSuggestions(otherId, [proposal("bulk")]));
      const switchDuringApproval = async (returnToFirst: boolean) => {
        unlock = Promise.withResolvers<{ type: "editing" }>();
        act(() => {
          accepting = result.current.acceptChange(liveChange("server-row"));
          acceptingAll = result.current.acceptAll([liveChange("bulk")]);
        });
        expect(statuses()).toEqual(["rejected", "applying", "pending"]);
        switchReview(otherId);
        if (returnToFirst) {
          switchReview(entityId);
        }
        await act(async () => {
          unlock.resolve({ type: "editing" });
          await Promise.all([accepting, acceptingAll]);
          await settleReviewSessionWrites(entityId);
          await settleReviewSessionWrites(otherId);
        });
        expect(statuses()).toEqual(["rejected", "pending", "pending"]);
        expect(
          useReviewStore
            .getState()
            .sessions[otherId]?.map(({ status }) => status),
        ).toEqual(["pending"]);
        expect(editor().createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
          "Seed paragraph.",
        );
        switchReview(entityId);
      };
      await switchDuringApproval(false);
      await switchDuringApproval(true);
    } finally {
      store.resetSession(otherId);
    }
    const obsolete = (id: string): ReviewSuggestion => ({
      ...proposal(id),
      pendingOperation: {
        id,
        blockId,
        type: "replaceBlock",
        text: "New text.",
        precondition: { blockContentHash: "0123456789abcdef0123456789abcdef" },
      },
    });
    warning.mockClear();
    await act(async () => {
      store.appendSuggestions(entityId, [
        obsolete("first"),
        obsolete("second"),
      ]);
      await result.current.acceptAll([
        liveChange("first"),
        liveChange("second"),
      ]);
      await settleReviewSessionWrites(entityId);
    });
    expect(statuses()).toEqual(["rejected", "pending", "pending"]);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith({
      type: "warning",
      title: "The text changed after this suggestion was made.",
    });
    // A normal rerender during unlock must still allow the edit and undo.
    act(() => result.current.setApplyMode("direct"));
    unlock = Promise.withResolvers<{ type: "editing" }>();
    act(() => {
      accepting = result.current.acceptChange(liveChange("bulk"));
    });
    switchReview(entityId);
    await act(async () => {
      unlock.resolve({ type: "editing" });
      await accepting;
      await settleReviewSessionWrites(entityId);
    });
    expect(liveChange("bulk").members[0].status).toBe("accepted");
    expect(editor().createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
      "New text.",
    );
    act(() => result.current.revertChange(liveChange("bulk")));
    expect(editor().createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
      "Seed paragraph.",
    );

    waitingForUnlock = false;
    // A fresh decision on return must still produce a durable edit.
    await act(async () => {
      await result.current.acceptChange(liveChange("bulk"));
      await settleReviewSessionWrites(entityId);
    });
    expect(liveChange("bulk").members[0].status).toBe("accepted");
    const bytes = await act(async () => editor().save());
    if (!bytes) {
      panic("Missing saved review document");
    }
    act(() => result.current.revertChange(liveChange("bulk")));
    expect(editor().createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
      "Seed paragraph.",
    );
    let response = Promise.withResolvers<Response>();
    const originalFetch = globalThis.fetch;
    const writes: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method === "PATCH") {
          writes.push(new URL(request.url).pathname);
          return response.promise;
        }
        throw new TypeError("Unexpected review request");
      },
      { preconnect: () => undefined },
    );
    try {
      const acceptAndLeave = async () => {
        writes.length = 0;
        await act(async () =>
          result.current.acceptChange(liveChange("server-row")),
        );
        await waitFor(() =>
          expect(writes).toEqual([
            "/v1/docx-suggestions/review-matter/entity/review-views/suggestion/server-row/resolve",
          ]),
        );
        expect(liveChange("server-row").members[0].status).toBe("accepted");
        switchReview(otherId);
      };
      // The visit changed, but the original editor still owns this undo.
      await acceptAndLeave();
      switchReview(entityId);
      response.resolve(
        Response.json({ updated: false, reason: "session_ended" }),
      );
      await act(async () => settleReviewSessionWrites(entityId));
      expect(liveChange("server-row").members[0].status).toBe("pending");
      expect(editor().createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
        "Seed paragraph.",
      );
      response = Promise.withResolvers<Response>();
      await acceptAndLeave();
      rendered.rerender(surface("all-markup", otherId));
      await act(async () => {
        editor().ensureEditorView({ focus: false });
      });
      await waitFor(() =>
        expect(editor().createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
          "Seed paragraph.",
        ),
      );
      const undo = jest.spyOn(editor(), "undoDocumentOperations");
      response.resolve(
        Response.json({ updated: false, reason: "session_ended" }),
      );
      await act(async () => settleReviewSessionWrites(entityId));
      expect(liveChange("server-row").members[0].status).toBe("pending");
      expect(useReviewStore.getState().sessions[otherId]).toBeUndefined();
      expect(undo).not.toHaveBeenCalled();
      undo.mockRestore();
      expect(editor().createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
        "Seed paragraph.",
      );
    } finally {
      globalThis.fetch = originalFetch;
      response.resolve(
        Response.json({ updated: false, reason: "session_ended" }),
      );
    }
    await act(async () => editor().loadDocumentBuffer(bytes));
    await waitFor(() =>
      expect(editor().createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
        "New text.",
      ),
    );

    // Local operation ids can coincide across documents. Neither the single
    // claim nor the deferred bulk claim may follow the reviewer to a new one
    // across workspace changes, editor remounts, or unmount.
    waitingForUnlock = true;
    const destination = [
      { ...proposal("server-row"), status: "applying" as const },
      proposal("bulk"),
    ];
    store.appendSuggestions(otherEntity, destination);
    for (const leave of [
      () => {
        workspaceId = "new-workspace";
        switchReview(entityId);
      },
      async () => {
        const previous = editor().getEditor();
        rendered.rerender(surface("all-markup", "replacement"));
        await act(async () => {
          editor().ensureEditorView({ focus: false });
        });
        await waitFor(() =>
          expect(editor().createAIEditSnapshot()).not.toBeNull(),
        );
        expect(editor().getEditor()).not.toBe(previous);
      },
      unmount,
    ] as const) {
      workspaceId = "review-matter";
      switchReview(entityId);
      const gate = Promise.withResolvers<{ type: "editing" }>();
      unlock = gate;
      let single: Promise<void> | undefined;
      let batch: Promise<void> | undefined;
      act(() => {
        single = result.current.acceptChange(liveChange("server-row"));
        batch = result.current.acceptAll([liveChange("bulk")]);
      });
      expect(statuses()).toEqual(["rejected", "applying", "pending"]);
      await leave();
      const before = editor().createAIEditSnapshot()?.blocks;
      await act(async () => {
        gate.resolve({ type: "editing" });
        await Promise.all([single, batch]);
        await settleReviewSessionWrites(entityId);
      });
      expect(statuses()).toEqual(["rejected", "pending", "pending"]);
      expect(useReviewStore.getState().sessions[otherEntity]).toEqual(
        destination,
      );
      expect(editor().createAIEditSnapshot()?.blocks).toEqual(before);
    }
    client.clear();
  } finally {
    warning.mockRestore();
    toast.mockRestore();
    store.resetSession(otherEntity);
    store.resetSession(entityId);
  }
});

test("a refused deletion leaves the independent insertion in the document and identifies the deletion in the list", async () => {
  const { stageReviewSuggestions } =
    await import("@/components/ai-suggestions/review-suggestion-staging");
  const { ReviewRedlines } =
    await import("@/components/ai-suggestions/review-redline-preview");
  const source = await Bun.file(
    new URL(
      "../../../../api/src/handlers/chat/tools/fixtures/nested-links.docx",
      import.meta.url,
    ),
  ).arrayBuffer();
  const ref = React.createRef<DocxEditorRef>();
  const document = await parseDocx(source);
  render(
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxEditor
        accessibleName="Proposals"
        document={document}
        ref={ref}
        reviewDisplayMode="all-markup"
        showOutline={false}
        showToolbar={false}
      />
    </IntlProvider>,
  );
  const editor = () => ref.current ?? panic("Missing editor");
  await waitFor(() => expect(ref.current).not.toBeNull());
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
  const snapshot = editor().createAIEditSnapshot() ?? panic("Missing snapshot");
  const nested = snapshot.blocks.at(1) ?? panic("Missing links");
  const third = snapshot.blocks.at(2) ?? panic("Missing paragraph");
  const shared = {
    origin: "chat",
    status: "pending",
    severity: "low",
    area: "Spelling",
    snapshot,
    proposalBatchId: "batch",
    applyMode: null,
    revisionIds: null,
    undoHandle: null,
  } as const;
  const deletion = {
    id: "remove",
    type: "deleteBlock",
    blockId: nested.id,
  } as const;
  const insertion = {
    id: "add",
    type: "insertAfterBlock",
    blockId: third.id,
    text: "New",
  } as const;
  const suggestions: ReviewSuggestion[] = [
    {
      ...shared,
      ...deletion,
      summary: "Remove paragraph",
      preview: { type: deletion.type, before: nested.text },
      pendingOperation: deletion,
    },
    {
      ...shared,
      ...insertion,
      summary: "Add paragraph",
      preview: {
        type: insertion.type,
        anchor: third.text,
        after: insertion.text,
      },
      pendingOperation: insertion,
    },
  ];
  const { QueryClient, QueryClientProvider } =
    await import("@tanstack/react-query");
  const { AuthenticatedUserProvider } =
    await import("@/lib/authenticated-user-context");
  const { useReviewActions } =
    await import("@/components/ai-suggestions/use-review-actions");
  const { useReviewStore } =
    await import("@/components/ai-suggestions/review-store");
  const { reviewChangeOf } =
    await import("@/components/ai-suggestions/review-bar.logic");
  const { stellaToast } = await import("@stll/ui/toast");
  const entityId = "preview-group";
  const store = useReviewStore.getState();
  const client = new QueryClient();
  const warning = jest.spyOn(stellaToast, "add").mockReturnValue("warning");
  try {
    store.appendSuggestions(entityId, suggestions);
    const rows = () =>
      useReviewStore.getState().sessions[entityId] ?? panic("Missing review");
    await act(async () => {
      stageReviewSuggestions({
        canStage: true,
        editor: editor(),
        managedSuggestionIds: new Set(),
        suggestions: rows(),
        updateSuggestion: (id, patch) =>
          store.updateSuggestion(entityId, id, patch),
      });
    });
    const list = render(
      <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
        <ul>
          {rows().map((item) => (
            <li key={item.id}>
              <ReviewRedlines suggestion={item} rejected={false} />
            </li>
          ))}
        </ul>
      </IntlProvider>,
    );
    const [removed, added] = list.getAllByRole("listitem");
    expect(removed?.textContent).toContain(nested.text);
    const notice =
      "This change can't be shown in the document. You can read it here.";
    expect(removed?.textContent).toContain(notice);
    expect(added?.textContent).not.toContain(notice);
    expect(
      editor()
        .getSuggestions()
        .map((item) => item.suggestionId),
    ).toEqual(["add"]);
    expect(
      editor().getEditorRef()?.getActiveView()?.state.doc.textContent,
    ).toContain("Third;NewEnd;");

    const user = {
      activeOrganizationId: "org",
      id: "reader",
      email: "reader@example.test",
      name: "Reader",
      preferredName: null,
      wordEditShortcut: null,
      image: null,
      timezoneId: "UTC",
    };
    const { result } = renderHook(
      () =>
        useReviewActions({
          entityId,
          docxEditorRef: ref,
          docxEditable: true,
          persistence: { type: "local" },
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
              <AuthenticatedUserProvider user={user}>
                {children}
              </AuthenticatedUserProvider>
            </IntlProvider>
          </QueryClientProvider>
        ),
      },
    );
    const accept = async (id: string) => {
      const row =
        rows().find((item) => item.id === id) ?? panic("Missing change");
      await act(async () => result.current.acceptChange(reviewChangeOf(row)));
    };
    const savedParagraphs = async () => {
      const bytes = await act(async () => editor().save());
      const reviewer = await FolioDocxReviewer.fromBuffer(
        bytes ?? panic("Missing saved document"),
      );
      return reviewer.getContent().map((block) => block.text);
    };
    const original = await savedParagraphs();
    await accept(deletion.id);
    expect(warning).toHaveBeenCalledWith({
      type: "warning",
      title: "Change not applied",
    });
    expect(rows().map((item) => item.status)).toEqual(["pending", "pending"]);
    expect(await savedParagraphs()).toEqual(original);
    await accept(insertion.id);
    expect(rows().map((item) => item.status)).toEqual(["pending", "accepted"]);
    expect(await savedParagraphs()).toEqual([
      ...original.slice(0, 3),
      "New",
      ...original.slice(3),
    ]);
  } finally {
    warning.mockRestore();
    client.clear();
    store.resetSession(entityId);
  }
});
