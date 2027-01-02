import { TextSelection } from "@tiptap/pm/state";
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  expectTypeOf,
  spyOn,
  test,
} from "bun:test";
import * as fc from "fast-check";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import type EditorMessages from "@stll/folio-core/i18n/messages/messages";
import { assertProperty } from "@stll/property-testing";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { reviewKeys, reviewShortcut } from "@/__fixtures__/review-shortcut";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

import type { DocxEditorProps, DocxEditorRef } from "./app-docx-editor";
import type { DocxEditModeResult } from "./docx-browser-editor.logic";
import { writeDocumentCopy } from "./editor-snapshot";
import type { DocxBrowserEditorActions } from "./use-docx-browser-editor-actions";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const React = await import("react");
const { create } = await import("zustand");
const { IntlProvider } = await import("use-intl");
const { ZipArchive } = await import("@stll/docx-core/zip");
const { executeFolioToolCall, FOLIO_AGENT_TOOL_NAMES } =
  await import("@stll/folio-agents");
const { createDocx, parseDocx } = await import("@stll/folio-core/server");
const { createEmptyDocument } = await import("@stll/folio-react");
const { DocxEditor } = await import("./app-docx-editor");
const { createDocxAgentBridge } = await import("./docx-agent-bridge");
const { docxEditorHostKey } = await import("./docx-editor-host.logic");
const { DocxBrowserEditor } = await import("./docx-browser-editor");
const { activeDocxKey, readOpenDocxDownload, useActiveDocxStore } =
  await import("@/components/ai-suggestions/active-docx-store");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { hasUnsavedWork } = await import("@/hooks/unsaved-work-registry");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { fileChatThreadOptions } = await import("@/features/chat/queries");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { ToastProvider } = await import("@stll/ui/toast");
const { aiAvailableResponse } = await import("@/__fixtures__/ai-availability");
const { EMPTY_CHAT_CONTEXT } = await import("@/__fixtures__/chat-context");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
// The chat beside the document is a chunk of its own; loaded here, no test
// waits for it.
await import("@/components/ai-suggestions/file-viewer-with-ai.impl");
const englishMessages = await loadLocaleMessages("en");

const { useInspectorCommandStore } =
  await import("@/components/inspector/inspector-command-store");
const { useReviewStore } =
  await import("@/components/ai-suggestions/review-store");
const originalFetch = globalThis.fetch;

afterEach(async () => {
  // An open edit session is released when its editor goes.
  await act(async () => cleanup());
  useReviewStore.setState({ sessions: {}, applyMode: {}, focusedId: {} });
  useInspectorCommandStore.getState().clearDocxEditRequest();
  __resetChatRequestStateForTests();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

type Mode = "editing" | "suggesting" | "viewing";

const openEditor = async (documentBuffer: ArrayBuffer, startMode: Mode) => {
  let changes = 0;
  const ref = React.createRef<DocxEditorRef>();
  const element = (mode: Mode) => (
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxEditor
        accessibleName="Test document"
        documentBuffer={documentBuffer}
        mode={mode}
        onChange={() => {
          changes += 1;
        }}
        ref={ref}
        showOutline={false}
        showToolbar={false}
      />
    </IntlProvider>
  );
  const mounted = render(element(startMode));
  const editor = () => ref.current ?? panic("The editor did not mount");
  await waitFor(() => editor());
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
  return {
    editor,
    /**
     * The next edit the editor reports. It reports some time after the edit, and
     * whatever else follows from the edit has happened by then.
     */
    reported: async () => {
      const before = changes;
      await waitFor(() => expect(changes).toBeGreaterThan(before));
    },
    save: async () =>
      (await editor().save()) ?? panic("The editor did not save"),
    setMode: async (mode: Mode) => mounted.rerender(element(mode)),
  };
};

type OpenedEditor = Awaited<ReturnType<typeof openEditor>>;

const WORKSPACE_ID = "matter-fixture";
const ENTITY_ID = toSafeId<"entity">("019a0000-0000-7000-8000-000000000003");
const FIELD_ID = toSafeId<"field">("019a0000-0000-7000-8000-000000000006");
/** Another document in the same place. */
const OTHER_FIELD_ID = toSafeId<"field">(
  "019a0000-0000-7000-8000-000000000016",
);
const OTHER_THREAD_ID = toChatThreadId("019a0000-0000-7000-8000-0000000000d2");
const PROPERTY_ID = toSafeId<"property">(
  "019a0000-0000-7000-8000-000000000007",
);
const DOWNLOAD_URL = "https://files.example.test/letter.docx";
const DRAFT_URL = "https://files.example.test/draft.docx";
const THREAD_ID = toChatThreadId("019a0000-0000-7000-8000-0000000000d1");

const USER = {
  activeOrganizationId: "organization-1",
  email: "reader@example.test",
  id: "user-1",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

/** The document's chat, waiting for the person to approve a reply. */
const threadAskingToReply = (commentId: number) => {
  const input = { commentId: String(commentId), text: "Agreed" };
  return {
    access: { type: "owner", sharing: "private" },
    authorship: { type: "owner" },
    activeSkill: null,
    activeTurnId: null,
    activeTurnSteering: "not_steerable",
    activeTurnApprovals: null,
    attachedFiles: { fileCount: 0, files: [] },
    context: EMPTY_CHAT_CONTEXT,
    contextMatterIds: [],
    forkProvenance: { type: "none" },
    lastActivityAt: "2026-01-01T00:00:12.000Z",
    messages: [
      {
        createdAt: "2026-01-01T00:00:10.000Z",
        edited: false,
        id: "019a0000-0000-7000-8000-0000000000c1",
        parts: [{ type: "text", content: "Reply to the first comment" }],
        revision: 0,
        role: "user",
      },
      {
        createdAt: "2026-01-01T00:00:12.000Z",
        edited: false,
        id: "019a0000-0000-7000-8000-0000000000c2",
        parts: [
          {
            type: "tool-call",
            id: "call-reply",
            name: FOLIO_AGENT_TOOL_NAMES.replyComment,
            arguments: JSON.stringify(input),
            input,
            state: "approval-requested",
            approval: {
              id: engineApprovalId("call-reply"),
              needsApproval: true,
            },
          },
        ],
        revision: 0,
        role: "assistant",
      },
    ],
    model: null,
    olderCursor: null,
    reasoningEffort: null,
    runTarget: { kind: "cloud", approvals: "ask" },
    runTargetSource: "chat",
    threadExists: true,
    threadRevision: "2026-01-01T00:00:12.000Z",
    usedAnonymization: false,
    webSearchAvailable: false,
    webSearchEnabled: false,
  };
};

/** The server took what the page sent, and has nothing to add. */
const finishedTurn = ({
  runId,
  threadId,
}: {
  runId: string;
  threadId: string;
}) =>
  new Response(
    [
      { type: "RUN_STARTED", runId, threadId },
      {
        type: "RUN_FINISHED",
        finishReason: "stop",
        outcome: { type: "success" },
        runId,
        threadId,
      },
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );

type BrowserEditorOptions = {
  expectedSafe?: boolean;
  canUnlock?: boolean;
  /** Mount a fresh host on a file switch, as in DocxEditorHost. */
  keyedHost?: boolean;
  /** A stored draft the edit session goes on with. */
  draft?: ArrayBuffer;
  /** What the server does with an approval given in the chat. */
  approvals?: "refused" | "taken";
  /** Runs when the check of the document ends, before the page knows it. */
  onChecked?: (askForEdit: () => Promise<DocxEditModeResult>) => void;
  /** The edit session opens once this settles. */
  sessionOpens?: Promise<null>;
  onCommit?: () => void;
  scaleOffset?: number;
  /** Saves are answered once this settles. */
  savesAnswered?: Promise<null>;
  /** The comment whose reply waits for approval in the document's chat. */
  replyAskedFor?: number;
};

/**
 * The browser editor as a matter shows it, over an API that stores the file.
 * What it saves is what it uploads.
 */
const openBrowserEditor = async (
  documentBuffer: ArrayBuffer,
  start: "locked" | "editing",
  {
    expectedSafe = true,
    approvals = "taken",
    keyedHost = false,
    canUnlock = true,
    draft,
    replyAskedFor,
    savesAnswered,
    sessionOpens,
    onChecked,
    onCommit,
    scaleOffset,
  }: BrowserEditorOptions = {},
) => {
  const uploads: File[] = [];
  const decisions: string[] = [];
  const sessionsOpened: string[] = [];
  const posted: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/resolve") && pathname.includes("/suggestion/")) {
        decisions.push(await request.text());
        return Response.json({ updated: true });
      }
      if (request.url === DOWNLOAD_URL) {
        return new Response(documentBuffer.slice(0));
      }
      if (request.url === DRAFT_URL) {
        return draft
          ? Object.assign(new Response(draft.slice(0)), {
              arrayBuffer: async () => await Promise.resolve(draft),
            })
          : new Response(null);
      }
      if (
        replyAskedFor !== undefined &&
        pathname.endsWith(`/chat/threads/${THREAD_ID}/messages`)
      ) {
        return Response.json(threadAskingToReply(replyAskedFor));
      }
      if (request.method === "POST" && pathname.endsWith("/v1/chat")) {
        posted.push(await request.clone().text());
        return approvals === "taken"
          ? finishedTurn(await request.json())
          : Response.json({ message: "Refused" }, { status: 409 });
      }
      if (pathname.endsWith("/organization-settings/ai-availability")) {
        return Response.json(aiAvailableResponse());
      }
      const field = [FIELD_ID, OTHER_FIELD_ID].find((id) =>
        pathname.endsWith(`/url/${id}`),
      );
      if (field !== undefined) {
        return Response.json({
          kind: "file",
          fileId: `file-${field}`,
          fileName: "letter.docx",
          mimeType: DOCX_MIME_TYPE,
          originalMimeType: DOCX_MIME_TYPE,
          presignedUrl: DOWNLOAD_URL,
          stampable: false,
        });
      }
      if (pathname.endsWith("/desktop-edit-sessions/open")) {
        sessionsOpened.push(pathname);
        await sessionOpens;
        return Response.json({
          sessionId: "019a0000-0000-7000-8000-000000000008",
          sessionToken: "session-token",
          resumedFromCheckpoint: draft !== undefined,
          downloadUrl: draft === undefined ? DOWNLOAD_URL : DRAFT_URL,
          fileName: "letter.docx",
          heldSuggestions: [],
        });
      }
      if (pathname.endsWith("/checkpoint")) {
        const file = (await request.formData()).get("file");
        uploads.push(
          file instanceof File ? file : panic("The upload has no file"),
        );
        await savesAnswered;
        return Response.json({ rotatedSessionToken: "renewed" });
      }
      return Response.json({ message: "Not found" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const draftOf = (threadId: typeof THREAD_ID) =>
    ({ filePropertyId: null, threadExists: false, threadId }) as const;
  for (const [fieldId, thread] of [
    [
      FIELD_ID,
      replyAskedFor === undefined
        ? draftOf(THREAD_ID)
        : ({ threadExists: true, threadId: THREAD_ID } as const),
    ] as const,
    [OTHER_FIELD_ID, draftOf(OTHER_THREAD_ID)] as const,
  ]) {
    queryClient.setQueryData(
      fileChatThreadOptions({
        activeOrganizationId: USER.activeOrganizationId,
        hasDocxEditSurface: true,
        key: {
          entityId: ENTITY_ID,
          fieldId,
          userId: USER.id,
          workspaceId: WORKSPACE_ID,
        },
      }).queryKey,
      thread,
    );
  }
  let checked: boolean | undefined;
  let askBeforeCheck: (() => Promise<DocxEditModeResult>) | undefined;
  const hostActionsRef: { current: DocxBrowserEditorActions | null } = {
    current: null,
  };
  const useShownField = create(() => ({ fieldId: FIELD_ID }));
  const registration = () =>
    useActiveDocxStore.getState().byKey[
      activeDocxKey(ENTITY_ID, useShownField.getState().fieldId)
    ]?.registration ?? panic("The browser editor is not registered");
  const Editor = () => {
    const { fieldId } = useShownField();
    return (
      <DocxBrowserEditor
        key={
          keyedHost
            ? docxEditorHostKey({
                workspaceId: WORKSPACE_ID,
                entityId: ENTITY_ID,
                fileFieldId: fieldId,
              })
            : undefined
        }
        scaleOffset={scaleOffset}
        canUnlock={canUnlock}
        isOlderVersion={false}
        entityId={ENTITY_ID}
        fieldId={fieldId}
        hostActionsRef={hostActionsRef}
        isEditing={start === "editing"}
        onClose={() => {}}
        onCompatibilityChange={(compatibility) => {
          if (checked === undefined) {
            const { requestEditMode } = registration();
            askBeforeCheck = requestEditMode;
            onChecked?.(requestEditMode);
          }
          checked = compatibility.canSafelyEdit;
        }}
        propertyId={PROPERTY_ID}
        surface="inspector"
        workspaceId={WORKSPACE_ID}
      />
    );
  };
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <QueryClientProvider client={queryClient}>
          <AuthenticatedUserProvider user={USER}>
            <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
              <FormattingProvider locale="en" timeZone="UTC">
                <AIAvailabilityProvider>
                  {onCommit ? (
                    <React.Profiler id="review" onRender={onCommit}>
                      <Editor />
                    </React.Profiler>
                  ) : (
                    <Editor />
                  )}
                </AIAvailabilityProvider>
                <ToastProvider closeLabel="Close notification" />
              </FormattingProvider>
            </IntlProvider>
          </AuthenticatedUserProvider>
        </QueryClientProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);

  const editor = () =>
    registration().editorRef.current ?? panic("The editor did not mount");
  await waitFor(() => editor());
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
  // Until the document is checked, a request to edit is only kept for later.
  await waitFor(() => expect(checked).toBe(expectedSafe));
  // The result is reported before React renders it, and the registration takes
  // it up in an effect after that: nothing on the page shows that moment, only
  // the function renewed with the result does.
  await waitFor(() =>
    expect(registration().requestEditMode).not.toBe(askBeforeCheck),
  );
  const setMode = async (mode: Mode) => {
    if (mode !== "editing") {
      panic("The browser editor is only unlocked here");
    }
    await waitFor(async () => {
      await act(async () => {
        await registration().requestEditMode();
      });
      expect(registration().editable).toBe(true);
    });
  };
  if (start === "editing") {
    await waitFor(() => expect(registration().editable).toBe(true));
  }
  return {
    editor,
    // An edit the editor reports is unsaved work until it is uploaded.
    reported: async () =>
      await waitFor(() => expect(hasUnsavedWork()).toBe(true)),
    save: async () => {
      await hostActionsRef.current?.flushPendingChanges();
      return (
        (await uploads.at(-1)?.arrayBuffer()) ??
        panic("The browser editor did not upload the document")
      );
    },
    leave: async () => await hostActionsRef.current?.leave(),
    uploads,
    setMode,
    registration,
    sessionsOpened,
    decisions,
    answersPosted: () => posted.length,
    posted,
    showOtherDocument: async () => {
      const before = editor().getEditor();
      act(() => useShownField.setState({ fieldId: OTHER_FIELD_ID }));
      await waitFor(() => {
        const shown = registration().editorRef.current?.getEditor() ?? null;
        expect(shown !== null && shown !== before).toBe(true);
      });
      await act(async () => {
        editor().ensureEditorView({ focus: false });
      });
    },
  };
};

const commentsOf = ({ editor }: OpenedEditor) =>
  editor().getEditor()?.getCanonicalComments() ??
  panic("The document is not loaded");

const viewOf = ({ editor }: OpenedEditor) =>
  editor().getEditorRef()?.getActiveView() ?? panic("The editor has no view");

const select = async (opened: OpenedEditor, from: number, to: number) => {
  const view = viewOf(opened);
  await act(async () => {
    view.dispatch(
      view.state.tr.setSelection(
        TextSelection.create(view.state.doc, from, to),
      ),
    );
  });
};

const addComment = async (opened: OpenedEditor, text: string) => {
  await select(opened, 1, 5);
  await act(async () => {
    expect(
      opened.editor().captureCommentSelection()?.create(text)?.status,
    ).toBe("applied");
  });
};

const typeText = async (opened: OpenedEditor) => {
  const view = viewOf(opened);
  const end = view.state.doc.content.size - 1;
  await select(opened, end, end);
  await act(async () => {
    view.dom.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        data: "x",
        inputType: "insertText",
      }),
    );
  });
  expect(view.state.doc.textContent).toEndWith("x");
};

const suggestClause = async (opened: OpenedEditor) => {
  const snapshot =
    opened.editor().createAIEditSnapshot() ?? panic("No document snapshot");
  await act(async () => {
    const result = opened.editor().applyDocumentOperations({
      undefinedReferences: "refuse",
      snapshot,
      batch: {
        version: 1,
        mode: "tracked-changes",
        operations: [
          {
            id: "clause",
            type: "insertAfterBlock",
            blockId:
              snapshot.blocks.at(0)?.id ?? panic("The document is empty"),
            text: "New clause.",
          },
        ],
      },
    });
    expect(result.status).toBe("committed");
  });
};

const acceptSuggestion = async (opened: OpenedEditor) => {
  const ids = opened
    .editor()
    .getTrackedChanges()
    .map(({ id }) => id);
  expect(ids).not.toEqual([]);
  await act(async () => {
    expect(opened.editor().acceptAIEditOperation(ids)).toBe(true);
  });
  expect(opened.editor().getTrackedChanges()).toEqual([]);
};

const callTool = async (
  opened: OpenedEditor,
  name: Parameters<typeof executeFolioToolCall>[0],
  args: Record<string, unknown>,
) =>
  await act(async () =>
    executeFolioToolCall(
      name,
      args,
      createDocxAgentBridge({ author: "Agent", editor: opened.editor() }),
    ),
  );

const replyTo = async (opened: OpenedEditor, parentId: number) => {
  await act(async () => {
    expect(
      opened
        .editor()
        .replyToComment(parentId, { author: "Reviewer", text: "Agreed" })
        .status,
    ).toBe("applied");
  });
};

const resolve = async (opened: OpenedEditor, id: number) => {
  await act(async () => {
    expect(
      opened
        .editor()
        .getEditor()
        ?.applyCanonicalComment({ type: "resolve", id, status: "resolved" })
        ?.status,
    ).toBe("applied");
  });
};

const commentAsAssistant = async (opened: OpenedEditor, id: number) => {
  const blockId =
    opened.editor().createAIEditSnapshot()?.blocks.at(0)?.id ??
    panic("The document is empty");
  const commentId = String(id);
  const added = await callTool(opened, FOLIO_AGENT_TOOL_NAMES.addComment, {
    blockId,
    text: "Check",
  });
  const replied = await callTool(opened, FOLIO_AGENT_TOOL_NAMES.replyComment, {
    commentId,
    text: "Agreed",
  });
  const resolved = await callTool(
    opened,
    FOLIO_AGENT_TOOL_NAMES.resolveComment,
    { commentId },
  );
  expect([added.ok, replied.ok, resolved.ok]).toEqual([true, true, true]);
  expect(commentsOf(opened).find((entry) => entry.id === id)?.done).toBe(true);
};

/** A last edit whose report is awaited: every earlier edit is reported too. */
const settled = async (opened: OpenedEditor) => {
  await opened.setMode("editing");
  const reported = opened.reported();
  await typeText(opened);
  await reported;
};

type SavedComment = {
  author: string;
  done: boolean;
  id: number;
  parentId: number | null;
  text: string;
};

/** A saved file's comments, and the ids of the ranges that place them. */
const readComments = async (bytes: ArrayBuffer) => {
  const { package: contents } = await parseDocx(bytes);
  const xml =
    (await (await ZipArchive.read(bytes)).entry("word/document.xml")?.text()) ??
    "";
  return {
    comments: (contents.document.comments ?? [])
      .map((saved): SavedComment => ({
        author: saved.author,
        done: saved.done === true,
        id: saved.id,
        parentId: saved.parentId ?? null,
        text: saved.content
          .flatMap((paragraph) => paragraph.content)
          .flatMap((inline) => (inline.type === "run" ? inline.content : []))
          .map((part) => (part.type === "text" ? part.text : ""))
          .join(""),
      }))
      .toSorted((left, right) => left.id - right.id),
    ranges: [...xml.matchAll(/<w:commentRangeStart [^>]*?w:id="(\d+)"/gu)].map(
      ([, id]) => Number(id),
    ),
  };
};

const savedComments = async (opened: OpenedEditor) =>
  await readComments(await act(async () => await opened.save()));

const PLAIN = await createDocx(
  createEmptyDocument({ initialText: "Seed paragraph." }),
);

test("a grouped picture opens for reading and refuses an edit without a write", async () => {
  const zip = await ZipArchive.read(PLAIN);
  zip.set(
    "word/document.xml",
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:v="urn:schemas-microsoft-com:vml">
 <w:body><w:p><w:r><w:t>Lease</w:t></w:r></w:p><w:p><w:r><w:pict><v:group>
 <v:shape style="width:2in;height:1in"><v:textbox><w:txbxContent><w:p><w:r><w:t>Rent</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape>
 <v:line from="0,0" to="1,1"/></v:group></w:pict></w:r></w:p><w:sectPr/></w:body></w:document>`,
  );
  const bytes = (await zip.generate()).buffer;
  const opened = await openBrowserEditor(bytes, "locked", {
    expectedSafe: false,
  });
  const save = spyOn(opened.editor(), "save");
  const copy = spyOn(
    opened.editor().getEditor() ?? panic("The editor has no document"),
    "getDocx",
  );
  try {
    expect(opened.registration().editable).toBe(false);
    expect(await opened.registration().requestEditMode()).toEqual({
      type: "blocked",
      reason: "unsafe",
    });
    await act(async () => await opened.leave());
    expect(opened.sessionsOpened).toEqual([]);
    expect(opened.uploads).toEqual([]);
    expect(
      await writeDocumentCopy(opened.editor(), {
        buffer: bytes,
        shapesAllowed: false,
        changed: false,
      }),
    ).toBe(bytes);
    expect(save).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
  } finally {
    save.mockRestore();
    copy.mockRestore();
  }
});

test("a change accepted in the open editor is accepted in the file handed over", async () => {
  const opened = await openBrowserEditor(PLAIN, "editing");
  await suggestClause(opened);
  await acceptSuggestion(opened);
  const download = await act(async () => await readOpenDocxDownload(FIELD_ID));
  const bytes =
    download !== null &&
    Result.isOk(download) &&
    download.value.type === "screen"
      ? download.value.buffer
      : panic("Expected the document on the screen");
  const xml = await (
    await ZipArchive.read(bytes)
  )
    .entry("word/document.xml")
    ?.text();
  expect(xml).toContain("New clause.");
  expect(xml).not.toContain("<w:ins ");
});

test("a failed original download explains the failure and offers Download again", async () => {
  const { OriginalDownload } =
    await import("@/components/viewer/document-unavailable");
  const downloads =
    await import("@/components/inspector/file-download-service");
  const notices = await import("@/lib/errors/user-toast");
  const pending = Promise.withResolvers<never>();
  const download = spyOn(downloads, "downloadTabFile").mockImplementationOnce(
    async () => await pending.promise,
  );
  const notice = spyOn(notices, "notifyUserError").mockReturnValue(true);
  try {
    render(
      <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
        <OriginalDownload
          file={{
            workspaceId: WORKSPACE_ID,
            entityId: ENTITY_ID,
            fieldId: FIELD_ID,
            fileName: "letter.docx",
          }}
        />
      </IntlProvider>,
    );
    const button = screen.getByRole("button", {
      name: englishMessages.common.download,
    });
    fireEvent.click(button);
    expect(isDisabledControl(button)).toBeTrue();
    const failure = new Error("Download failed");
    await act(async () => {
      pending.reject(failure);
    });
    await waitFor(() => expect(isDisabledControl(button)).toBeFalse());
    expect(notice).toHaveBeenCalledWith(
      failure,
      englishMessages.workspaces.files.downloadFailed,
    );
    expect(download).toHaveBeenCalledTimes(1);
  } finally {
    download.mockRestore();
    notice.mockRestore();
  }
});

const FIRST_DECISION = "019a0000-0000-7000-8000-000000000101";
const offerDecision = async (
  opened: Awaited<ReturnType<typeof openBrowserEditor>>,
  ids = [FIRST_DECISION],
) => {
  const snapshot =
    opened.editor().createAIEditSnapshot() ?? panic("Missing snapshot");
  const blockId = snapshot.blocks.at(0)?.id ?? panic("Missing block");

  const type = "replaceInBlock";
  act(() =>
    useReviewStore.getState().appendSuggestions(
      ENTITY_ID,
      ids.map((id) => ({
        id,
        blockId,
        origin: "chat",
        status: "pending",
        summary: "Change the wording",
        severity: "low",
        area: "Wording",
        snapshot,
        createdAt: new Date(0),
        proposalBatchId: "batch",
        applyMode: null,
        revisionIds: null,
        undoHandle: null,
        persisted: true,
        type,
        preview: {
          type,
          before: "Seed",
          after: "Revised",
          contextBefore: "",
          contextAfter: "",
        },
        pendingOperation: {
          id,
          blockId,
          type,
          find: "Seed",
          replace: "Revised",
        },
      })),
    ),
  );
  const bar = await screen.findByRole("toolbar", {
    name: englishMessages.docxReview.barLabel,
  });
  await waitFor(() => expect(isDisabledControl(bar)).toBeFalse());
  return bar;
};

// The draft's alert and actions are siblings. The recovery copy check
// can offer its own retry in a separate status above this panel.
const draftRetry = () => {
  const panel =
    screen
      .getByText(englishMessages.fileDetail.displayUnavailable)
      .closest<HTMLElement>('[role="alert"]')?.parentElement ??
    panic("Draft alert missing");
  return within(panel).getByRole("button", {
    name: englishMessages.common.tryAgain,
    description: englishMessages.fileDetail.displayUnavailable,
  });
};

const decisionStatus = () =>
  useReviewStore.getState().sessions[ENTITY_ID]?.[0]?.status;
const decide = (bar: HTMLElement, label: string) => {
  const button =
    within(bar).getByText(label).closest("button") ?? panic("Decision missing");
  fireEvent.click(button);
};

describe("suggestion review while opening a stored draft", () => {
  test("Next on the first enabled commit keeps the second change selected", async () => {
    const second = "019a0000-0000-7000-8000-000000000102";
    let moved = false;
    const opened = await openBrowserEditor(PLAIN, "locked", {
      onCommit: () => {
        if (
          moved ||
          !document.querySelector(
            '[data-docx-review-bar][aria-disabled="false"]',
          )
        ) {
          return;
        }
        moved = true;
        document.dispatchEvent(reviewShortcut("next"));
      },
    });
    await offerDecision(opened, [FIRST_DECISION, second]);
    expect(moved).toBeTrue();
    expect(useReviewStore.getState().focusedId[ENTITY_ID]).toBe(second);
  });

  test("holding Alt+Enter in the editable document while accepting keeps a single paragraph", async () => {
    // Happy DOM has no page width for fit-to-width. Use the editor’s manual zoom.
    const opened = await openBrowserEditor(PLAIN, "editing", {
      scaleOffset: 0.1,
    });
    await offerDecision(opened);
    const view = viewOf(opened);
    const surface = await waitFor(
      () =>
        document.querySelector<HTMLElement>(
          '.folio-docx-preview [contenteditable="true"][aria-label="Document content"]',
        ) ?? panic("Missing editing surface"),
    );
    surface.focus();
    expect(document.activeElement === surface).toBeTrue();
    expect(view.editable).toBeTrue();

    const before = view.state.doc;
    const repeated = reviewShortcut("accept", true);
    await act(async () => {
      surface.dispatchEvent(reviewShortcut("accept"));
      expect(decisionStatus()).toBe("applying");
      surface.dispatchEvent(repeated);
      surface.dispatchEvent(reviewShortcut("reject", true));
      expect(view.state.doc.childCount).toBe(before.childCount);
      expect(view.state.doc.textContent).toBe(before.textContent);
      expect(view.state.doc.eq(before)).toBeTrue();
      expect(repeated.defaultPrevented).toBeTrue();
    });
    await waitFor(() => expect(opened.decisions).toHaveLength(1));
    expect(decisionStatus()).toBe("accepted");
    expect(view.state.doc.childCount).toBe(before.childCount);
    expect(view.state.doc.textContent.split("Revised")).toHaveLength(2);
  });

  test.each(["Accept", "Accept all"])(
    "%s waits for the draft and applies once",
    async (label) => {
      const gate = Promise.withResolvers<null>();
      const opened = await openBrowserEditor(PLAIN, "locked", {
        draft: PLAIN,
        sessionOpens: gate.promise,
      });
      const bar = await offerDecision(opened);
      decide(bar, label);
      await waitFor(() => expect(opened.sessionsOpened).toHaveLength(1));
      expect(bar.isConnected).toBeTrue();
      expect(isDisabledControl(bar)).toBeTrue();
      expect(bar.hasAttribute("inert")).toBeTrue();
      expect(viewOf(opened).editable).toBeFalse();
      for (const action of reviewKeys) {
        const key = reviewShortcut(action);
        fireEvent(document, key);
        expect(key.defaultPrevented).toBeFalse();
      }
      if (label === "Accept all") {
        decide(bar, label);
      }
      expect(opened.decisions).toHaveLength(0);
      await act(async () => {
        gate.resolve(null);
      });
      await waitFor(() => expect(opened.decisions).toHaveLength(1));
      expect(decisionStatus()).toBe("accepted");
      expect(
        viewOf(opened).state.doc.textContent.split("Revised"),
      ).toHaveLength(2);
      expect(opened.sessionsOpened).toHaveLength(1);
    },
  );

  test("Reject runs once without opening a draft", async () => {
    const opened = await openBrowserEditor(PLAIN, "locked", { draft: PLAIN });
    const bar = await offerDecision(opened);
    decide(bar, "Reject");
    await waitFor(() => expect(opened.decisions).toHaveLength(1));
    expect(decisionStatus()).toBe("rejected");
    expect(opened.sessionsOpened).toHaveLength(0);
    expect(opened.uploads).toHaveLength(0);
  });

  test.each(["Accept", "Accept all"])(
    "%s is discarded when the draft fails, even after a successful retry",
    async (label) => {
      // Let the first parse see a damaged ZIP header and the retry see the
      // intact document. Retry parses the same in-memory buffer.
      const draft = PLAIN.slice(0);
      new Uint8Array(draft).fill(0);
      const opened = await openBrowserEditor(PLAIN, "locked", { draft });
      decide(await offerDecision(opened), label);
      await screen.findByText(englishMessages.fileDetail.displayUnavailable);
      await waitFor(() => expect(decisionStatus()).toBe("pending"));
      expect(opened.decisions).toHaveLength(0);
      expect(opened.uploads).toHaveLength(0);
      new Uint8Array(draft).set(new Uint8Array(PLAIN));
      fireEvent.click(draftRetry());
      await waitFor(() => expect(opened.registration().editable).toBeTrue());
      const bar = await screen.findByRole("toolbar", {
        name: englishMessages.docxReview.barLabel,
      });
      expect(decisionStatus()).toBe("pending");
      expect(opened.decisions).toHaveLength(0);
      // The editable draft stages pending suggestions as previews. No decision
      // has reached the server and the proposal is still available to decide.
      await waitFor(() =>
        expect(opened.editor().getSuggestions()).toHaveLength(1),
      );
      await waitFor(() => expect(isDisabledControl(bar)).toBeFalse());
      decide(bar, label);
      await waitFor(() => expect(opened.decisions).toHaveLength(1));
      expect(decisionStatus()).toBe("accepted");
    },
  );
  test.each(["Accept", "Accept all"])(
    "%s does not follow a switch to another file",
    async (label) => {
      const gate = Promise.withResolvers<null>();
      const opened = await openBrowserEditor(PLAIN, "locked", {
        draft: PLAIN,
        sessionOpens: gate.promise,
        keyedHost: true,
      });
      decide(await offerDecision(opened), label);
      await waitFor(() => expect(opened.sessionsOpened).toHaveLength(1));
      await opened.showOtherDocument();
      expect(viewOf(opened).state.doc.textContent).not.toContain("Revised");
      await act(async () => {
        gate.resolve(null);
      });
      expect(opened.registration().editable).toBeFalse();
      await waitFor(() => expect(decisionStatus()).toBe("pending"));
      expect(opened.decisions).toHaveLength(0);
      expect(opened.uploads).toHaveLength(0);
      expect(viewOf(opened).state.doc.textContent).not.toContain("Revised");
    },
  );
});

const commentedDocument = async () => {
  const author = await openEditor(PLAIN, "editing");
  await addComment(author, "First");
  await addComment(author, "Second");
  const bytes = await act(async () => await author.save());
  cleanup();
  const { comments } = await readComments(bytes);
  expect(comments.map(({ text }) => text)).toEqual(["First", "Second"]);
  return { bytes, comments, ids: comments.map(({ id }) => id) };
};

type AddedComment = Omit<SavedComment, "id" | "parentId"> & {
  parent: "first" | null;
};

const added = (
  text: string,
  {
    author = "Reader",
    parent = null,
  }: { author?: string; parent?: "first" | null } = {},
): AddedComment => ({ author, done: false, parent, text });

type EditCase = {
  added: readonly AddedComment[];
  /** Whether the edit resolves the first comment. */
  resolves?: true;
  edit: (opened: OpenedEditor, firstId: number) => Promise<void>;
};

const EDITS = {
  "no edit": { added: [], edit: async () => {} },
  "typed text": { added: [], edit: typeText },
  "a new comment": {
    added: [added("Third")],
    edit: async (opened) => await addComment(opened, "Third"),
  },
  "two new comments": {
    added: [added("Third"), added("Fourth")],
    edit: async (opened) => {
      await addComment(opened, "Third");
      await addComment(opened, "Fourth");
    },
  },
  "a reply": {
    added: [added("Agreed", { author: "Reviewer", parent: "first" })],
    edit: replyTo,
  },
  "a resolved comment": { added: [], resolves: true, edit: resolve },
  "a suggestion": { added: [], edit: suggestClause },
  "an accepted suggestion": {
    added: [],
    edit: async (opened) => {
      await suggestClause(opened);
      await acceptSuggestion(opened);
    },
  },
  "comments of the assistant": {
    added: [
      added("Check", { author: "Agent" }),
      added("Agreed", { author: "Agent", parent: "first" }),
    ],
    resolves: true,
    edit: commentAsAssistant,
  },
} as const satisfies Record<string, EditCase>;

const BROWSER_STARTS = {
  "opened locked": "locked",
  "opened for editing": "editing",
} as const;

describe("the browser editor uploads the comments a document was opened with", () => {
  for (const [opening, start] of Object.entries(BROWSER_STARTS)) {
    for (const [name, edited] of Object.entries<EditCase>(EDITS)) {
      test(`${opening}, then ${name}`, async () => {
        const source = await commentedDocument();
        const first = source.ids.at(0) ?? panic("No first comment");
        const opened = await openBrowserEditor(source.bytes, start);
        await opened.setMode("editing");

        await edited.edit(opened, first);
        if (name !== "no edit") {
          await opened.reported();
        }
        const saved = await savedComments(opened);

        expect(saved.comments.slice(0, source.ids.length)).toEqual(
          source.comments.map((comment) =>
            comment.id === first && edited.resolves
              ? { ...comment, done: true }
              : comment,
          ),
        );
        expect(
          saved.comments
            .slice(source.ids.length)
            .map(({ author, done, parentId, text }) => ({
              author,
              done,
              parent: parentId === first ? "first" : parentId,
              text,
            })),
        ).toEqual([...edited.added]);
        expect(saved.ranges).toEqual(expect.arrayContaining(source.ids));
      });
    }
  }
});

test("the app's editor takes no list of comments", () => {
  expectTypeOf<DocxEditorProps["comments"]>().toEqualTypeOf<undefined>();
});

test("the first comment of a session is saved", async () => {
  const opened = await openBrowserEditor(PLAIN, "locked");
  await opened.setMode("editing");
  expect(hasUnsavedWork()).toBe(false);

  await addComment(opened, "First");
  await opened.reported();

  expect((await savedComments(opened)).comments).toHaveLength(1);
});

test("the assistant reads the document's comments before any edit", async () => {
  const source = await commentedDocument();
  const opened = await openEditor(source.bytes, "viewing");

  const read = createDocxAgentBridge({
    author: "Agent",
    editor: opened.editor(),
  }).getComments();

  expect(read.map(({ text }) => text)).toEqual(["First", "Second"]);
});

const toolsWhile = (opened: OpenedEditor, state: "loading" | "locked") => {
  const editor = opened.editor();
  return createDocxAgentBridge({
    author: "Agent",
    editor:
      state === "locked"
        ? editor
        : {
            ...editor,
            getEditor: () => null,
            replyToComment: () => ({ status: "unmounted" }),
          },
  });
};

test.each([
  ["locked", "The document is not editable."],
  [
    "loading",
    "The document's comments are not loaded yet. Try again once the document is open.",
  ],
] as const)(
  "a comment tool says why it cannot change a %s document",
  async (state, reason) => {
    const source = await commentedDocument();
    const opened = await openEditor(source.bytes, "viewing");
    const tools = toolsWhile(opened, state);
    const commentId = String(source.ids.at(0) ?? panic("No first comment"));

    expect(
      executeFolioToolCall(
        FOLIO_AGENT_TOOL_NAMES.replyComment,
        { commentId, text: "Agreed" },
        tools,
      ),
    ).toEqual({ ok: false, error: reason });
    expect(
      executeFolioToolCall(
        FOLIO_AGENT_TOOL_NAMES.resolveComment,
        { commentId },
        tools,
      ),
    ).toEqual({ ok: false, error: reason });
    expect((await savedComments(opened)).comments).toEqual(source.comments);
  },
);

test("a reply to a comment the document does not have finds none", async () => {
  const source = await commentedDocument();
  const opened = await openEditor(source.bytes, "editing");

  expect(
    executeFolioToolCall(
      FOLIO_AGENT_TOOL_NAMES.replyComment,
      { commentId: "4040", text: "Agreed" },
      toolsWhile(opened, "locked"),
    ),
  ).toEqual({ ok: false, error: 'No comment with id "4040" was found.' });
});

/** Approves the reply in the document's chat, as the person does. */
const approveReply = async () => {
  const allow = await waitFor(() => {
    const reopen = screen.queryByRole("button", {
      name: englishMessages.chat.aiThread,
    });
    if (reopen !== null) {
      fireEvent.click(reopen);
    }
    return screen.getByRole("button", {
      name: englishMessages.chat.approval.allowOnce,
    });
  });
  // Nothing after the click may be flushed by the test: the app has no one to
  // render the unlocked editor for it before the reply runs.
  allow.click();
};

const offersApproval = () =>
  screen.queryByRole("button", {
    name: englishMessages.chat.approval.allowOnce,
  }) !== null;

/** What the editor itself says about a document it cannot read. */
const LOAD_FAILED: EditorMessages["folio"]["loadDocumentFailedTitle"] =
  "Failed to Load Document";
const DRAFTED = "Drafted";
/** In neither the document nor its draft. */
const TYPED = "§";

/** A stored draft of the document, which has text and a comment of its own. */
const draftOf = async (bytes: ArrayBuffer) => {
  const author = await openEditor(bytes, "editing");
  await typeText(author);
  await addComment(author, DRAFTED);
  const draft = await act(async () => await author.save());
  cleanup();
  return draft;
};

describe("a change asked for while the document is locked", () => {
  for (const [name, isResumed] of [
    ["the stored document", false],
    ["a stored draft", true],
  ] as const) {
    test(`an approved reply is saved in ${name}`, async () => {
      const source = await commentedDocument();
      const first = source.ids.at(0) ?? panic("No first comment");
      const bytes = isResumed ? await draftOf(source.bytes) : source.bytes;
      const before = (await readComments(bytes)).comments;
      const opened = await openBrowserEditor(source.bytes, "locked", {
        replyAskedFor: first,
        ...(isResumed ? { draft: bytes } : {}),
      });

      await approveReply();
      await waitFor(() =>
        expect(commentsOf(opened)).toHaveLength(before.length + 1),
      );

      const saved = (await savedComments(opened)).comments;
      expect(saved.slice(0, before.length)).toEqual(before);
      expect(saved.at(-1)).toMatchObject({ parentId: first, text: "Agreed" });
    });

    test(`the editor takes edits of ${name} once it says so`, async () => {
      const source = await commentedDocument();
      const bytes = isResumed ? await draftOf(source.bytes) : source.bytes;
      const before = (await readComments(bytes)).comments;
      const opened = await openBrowserEditor(
        source.bytes,
        "locked",
        isResumed ? { draft: bytes } : {},
      );

      expect(await opened.registration().requestEditMode()).toEqual({
        type: "editing",
      });
      expect(opened.editor().getReadOnlyReason()).toBeNull();
      expect(commentsOf(opened).map(({ id }) => id)).toEqual(
        before.map(({ id }) => id),
      );
    });
  }

  test("an edit asked for before the page knows the check is carried out after it", async () => {
    const answers: Promise<DocxEditModeResult>[] = [];
    const opened = await openBrowserEditor(PLAIN, "locked", {
      onChecked: (askForEdit) => {
        answers.push(askForEdit());
      },
    });
    expect(await Promise.all(answers)).toEqual([
      { type: "blocked", reason: "pendingCompatibility" },
    ]);

    // Nobody asks again.
    await waitFor(() => expect(opened.registration().editable).toBe(true));
    expect(opened.sessionsOpened).toHaveLength(1);
    await typeText(opened);
  });

  test("what is typed while a stored draft loads is saved with it", async () => {
    const source = await commentedDocument();
    const draft = await draftOf(source.bytes);
    const opened = await openBrowserEditor(source.bytes, "locked", { draft });
    const shown = () => viewOf(opened).state.doc.textContent;
    const count = (text: string) => text.split(TYPED).length - 1;
    const showsDraft = () =>
      (opened.editor().getEditor()?.getCanonicalComments() ?? []).length >
      source.comments.length;
    expect(count(shown())).toBe(0);

    let accepted = 0;
    let saidLoading = false;
    const typeOnce = () => {
      const view = viewOf(opened);
      const end = view.state.doc.content.size - 1;
      const before = count(shown());
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(view.state.doc, end, end),
        ),
      );
      view.dom.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          data: TYPED,
          inputType: "insertText",
        }),
      );
      accepted += count(shown()) - before;
    };
    const page = new MutationObserver(() => {
      saidLoading ||=
        screen.queryByText(englishMessages.folio.loadingDocument) !== null;
    });
    page.observe(document.body, { childList: true, subtree: true });
    // The person types as soon as the page says that the document is unlocked.
    // It registers anew with every change, so there may be none for a moment.
    const stopTyping = useActiveDocxStore.subscribe(({ byKey }) => {
      const shownPage = byKey[activeDocxKey(ENTITY_ID, FIELD_ID)]?.registration;
      const view = shownPage?.editorRef.current
        ?.getEditorRef()
        ?.getActiveView();
      if (shownPage?.editable === true && accepted === 0 && view) {
        typeOnce();
      }
    });
    try {
      expect(await opened.registration().requestEditMode()).toEqual({
        type: "editing",
      });
      await waitFor(() => expect(showsDraft()).toBe(true));
      typeOnce();
    } finally {
      stopTyping();
      page.disconnect();
    }

    expect(accepted).toBeGreaterThan(0);
    expect(count(shown())).toBe(accepted);
    expect(saidLoading).toBe(true);
    const saved = await opened.save();
    cleanup();
    const again = await openEditor(saved, "viewing");
    expect(count(viewOf(again).state.doc.textContent)).toBe(accepted);
  });

  test("an approval can be given again when the document did not open in time", async () => {
    const source = await commentedDocument();
    const first = source.ids.at(0) ?? panic("No first comment");
    const opened = await openBrowserEditor(source.bytes, "locked", {
      replyAskedFor: first,
    });
    let passed = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => {
      passed += 31_000;
      return passed;
    });
    try {
      await approveReply();
      await screen.findByText(englishMessages.docxReview.blockedOpening);
    } finally {
      clock.mockRestore();
    }
    expect(commentsOf(opened)).toHaveLength(source.comments.length);
    await waitFor(() => expect(offersApproval()).toBe(true));

    await approveReply();
    await waitFor(() =>
      expect(commentsOf(opened)).toHaveLength(source.comments.length + 1),
    );
  });

  test("an unreadable draft holds approval and leaves denial available", async () => {
    const source = await commentedDocument();
    const first = source.ids.at(0) ?? panic("No first comment");
    const opened = await openBrowserEditor(source.bytes, "locked", {
      draft: new TextEncoder().encode("Not a document").buffer,
      replyAskedFor: first,
    });
    await approveReply();
    await screen.findByText(englishMessages.fileDetail.displayUnavailable);
    await screen.findByText(LOAD_FAILED);
    const allow = await screen.findByRole("button", {
      name: englishMessages.chat.approval.allowOnce,
    });
    expect(allow.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      allow.click();
    });
    expect(opened.answersPosted()).toBe(0);
    expect(opened.uploads).toHaveLength(0);
    const retry = draftRetry();
    await act(async () => {
      retry.click();
    });
    await screen.findByText(englishMessages.fileDetail.displayUnavailable);
    expect(
      screen
        .getByRole("button", { name: englishMessages.chat.approval.allowOnce })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(opened.uploads).toHaveLength(0);
    expect(opened.answersPosted()).toBe(0);
    const deny = screen.getByRole("button", {
      name: englishMessages.chat.approval.deny,
    });
    expect(isDisabledControl(deny)).toBeFalse();
    await act(async () => {
      deny.click();
    });
    await waitFor(() => expect(opened.answersPosted()).toBe(1));
    expect(opened.posted[0]).toContain('"approved":false');
    await waitFor(() => expect(offersApproval()).toBeFalse());
    expect(opened.uploads).toHaveLength(0);
    expect(hasUnsavedWork()).toBeFalse();
    expect(screen.getByRole("textbox").getAttribute("contenteditable")).toBe(
      "true",
    );
    expect(opened.answersPosted()).toBe(1);
  });

  test("a reply approved again and again is made once", async () => {
    const source = await commentedDocument();
    const first = source.ids.at(0) ?? panic("No first comment");
    const opened = await openBrowserEditor(source.bytes, "locked", {
      replyAskedFor: first,
    });
    // Whenever the page offers the approval, the person gives it.
    const page = new MutationObserver(() => {
      for (const button of screen.queryAllByRole("button", {
        name: englishMessages.chat.approval.allowOnce,
      })) {
        button.click();
      }
    });
    page.observe(document.body, { childList: true, subtree: true });
    try {
      await approveReply();
      await waitFor(() =>
        expect(commentsOf(opened).length).toBeGreaterThan(
          source.comments.length,
        ),
      );
      const saved = await savedComments(opened);
      expect(saved.comments).toHaveLength(source.comments.length + 1);
    } finally {
      page.disconnect();
    }
  });

  test("a reply the server did not take an approval for is not made", async () => {
    const source = await commentedDocument();
    const first = source.ids.at(0) ?? panic("No first comment");
    const opened = await openBrowserEditor(source.bytes, "locked", {
      approvals: "refused",
      replyAskedFor: first,
    });
    await approveReply();
    await waitFor(() => expect(opened.answersPosted()).toBeGreaterThan(0));
    await waitFor(() => expect(opened.registration().editable).toBe(true));
    // The next change is the only one the document then holds.
    await addComment(opened, "Mine");
    expect(
      (await savedComments(opened)).comments.map(({ text }) => text),
    ).toEqual([...source.comments.map(({ text }) => text), "Mine"]);
  });

  test("the document takes no edits from beside it while its last save is on the way", async () => {
    const { bytes } = await commentedDocument();
    const answer = Promise.withResolvers<null>();
    const opened = await openBrowserEditor(bytes, "editing", {
      savesAnswered: answer.promise,
    });
    await addComment(opened, "Mine");
    let left = Promise.resolve<boolean | undefined>(undefined);
    act(() => {
      left = opened.leave();
    });
    await waitFor(() => expect(opened.uploads.length).toBeGreaterThan(0));
    expect(opened.registration().editable).toBe(false);
    await act(async () => {
      answer.resolve(null);
      // The server of this test does not finish a session.
      expect(await left).toBe(false);
    });
    await waitFor(() => expect(opened.registration().editable).toBe(true));
  });

  test("a reply is not made in the document the person moved to", async () => {
    const source = await commentedDocument();
    const first = source.ids.at(0) ?? panic("No first comment");
    const session = Promise.withResolvers<null>();
    const opened = await openBrowserEditor(source.bytes, "locked", {
      replyAskedFor: first,
      sessionOpens: session.promise,
    });
    await approveReply();
    await waitFor(() => expect(opened.sessionsOpened).toHaveLength(1));
    await opened.showOtherDocument();
    await act(async () => {
      session.resolve(null);
      await opened.registration().requestEditMode();
    });

    expect(opened.answersPosted()).toBe(0);
    expect(commentsOf(opened)).toHaveLength(source.comments.length);
  });

  test("a reply is refused where the person may only read", async () => {
    const source = await commentedDocument();
    const first = source.ids.at(0) ?? panic("No first comment");
    const opened = await openBrowserEditor(source.bytes, "locked", {
      canUnlock: false,
      replyAskedFor: first,
    });

    expect(await opened.registration().requestEditMode()).toEqual({
      type: "blocked",
      reason: "readOnly",
    });
    await approveReply();
    await waitFor(() => expect(offersApproval()).toBe(false));
    expect(opened.sessionsOpened).toEqual([]);
    expect(commentsOf(opened).map(({ id }) => id)).toEqual([...source.ids]);
  });
});

/** The comments the document must hold, by id. */
type ExpectedComments = Map<number, Omit<SavedComment, "id">>;

const sessionOf = (opened: OpenedEditor) =>
  opened.editor().getEditor() ?? panic("The document is not loaded");

const STEPS = {
  type: async (opened: OpenedEditor) => await typeText(opened),
  suggest: async (opened: OpenedEditor) => await suggestClause(opened),
  accept: async (opened: OpenedEditor) => {
    const ids = opened
      .editor()
      .getTrackedChanges()
      .map(({ id }) => id);
    await act(async () => {
      opened.editor().acceptAIEditOperation(ids);
    });
  },
  reject: async (opened: OpenedEditor) => {
    const ids = opened
      .editor()
      .getTrackedChanges()
      .map(({ id }) => id);
    await act(async () => {
      opened.editor().rejectAIEditOperation(ids);
    });
  },
  comment: async (opened: OpenedEditor, expected: ExpectedComments) => {
    await select(opened, 1, 5);
    const created = await act(async () =>
      opened.editor().captureCommentSelection()?.create("Another"),
    );
    if (created?.status !== "applied" || created.commentId === undefined) {
      panic("The comment was not created");
    }
    expected.set(created.commentId, {
      author: "User",
      done: false,
      parentId: null,
      text: "Another",
    });
  },
  reply: async (
    opened: OpenedEditor,
    expected: ExpectedComments,
    pick: number,
  ) => {
    const threads = [...expected].filter(
      ([, { parentId }]) => parentId === null,
    );
    const parentId = threads.at(pick % Math.max(threads.length, 1))?.[0];
    if (parentId === undefined) {
      return;
    }
    const replied = await act(async () =>
      opened
        .editor()
        .replyToComment(parentId, { author: "Reviewer", text: "Agreed" }),
    );
    if (replied.status !== "applied" || replied.commentId === undefined) {
      panic("The reply was not created");
    }
    expected.set(replied.commentId, {
      author: "Reviewer",
      done: false,
      parentId,
      text: "Agreed",
    });
  },
  resolve: async (
    opened: OpenedEditor,
    expected: ExpectedComments,
    pick: number,
  ) => {
    const threads = [...expected].filter(
      ([, { parentId }]) => parentId === null,
    );
    const [id, thread] = threads.at(pick % Math.max(threads.length, 1)) ?? [];
    if (id === undefined || thread === undefined) {
      return;
    }
    const done = pick % 2 === 0;
    const resolved = await act(async () =>
      sessionOf(opened).applyCanonicalComment({
        type: "resolve",
        id,
        status: done ? "resolved" : "open",
      }),
    );
    if (resolved?.status !== "applied") {
      panic("The comment was not resolved");
    }
    expected.set(id, { ...thread, done });
  },
  delete: async (
    opened: OpenedEditor,
    expected: ExpectedComments,
    pick: number,
  ) => {
    const id = [...expected.keys()].at(pick % Math.max(expected.size, 1));
    if (id === undefined) {
      return;
    }
    const deleted = await act(async () =>
      sessionOf(opened).applyCanonicalComment({ type: "delete", id }),
    );
    if (deleted?.status !== "applied") {
      panic("The comment was not deleted");
    }
    expected.delete(id);
    for (const [replyId, { parentId }] of expected) {
      if (parentId === id) {
        expected.delete(replyId);
      }
    }
  },
  "lock and unlock": async (opened: OpenedEditor) => {
    await opened.setMode("viewing");
  },
};

/** Any run of edits, from `startMode` on, keeps what it does not delete. */
const editsKeepComments = async (startMode: Mode) => {
  const source = await commentedDocument();
  return fc.property(
    fc.array(
      fc.record({
        mode: fc.constantFrom("editing" as const, "suggesting" as const),
        pick: fc.nat({ max: 20 }),
        step: fc.constantFrom(...Object.entries(STEPS)),
      }),
      { minLength: 1, maxLength: 6 },
    ),
    async (steps) => {
      const opened = await openEditor(source.bytes, startMode);
      try {
        const expected: ExpectedComments = new Map(
          source.comments.map(({ id, ...comment }) => [id, comment]),
        );
        for (const {
          mode,
          pick,
          step: [, run],
        } of steps) {
          await opened.setMode(mode);
          await run(opened, expected, pick);
        }
        await settled(opened);

        const saved = await savedComments(opened);
        expect(saved.comments).toEqual(
          [...expected]
            .map(([id, comment]) => ({ id, ...comment }))
            .toSorted((left, right) => left.id - right.id),
        );
        expect(saved.ranges).toEqual(
          expect.arrayContaining(source.ids.filter((id) => expected.has(id))),
        );
      } finally {
        cleanup();
      }
    },
  );
};

const COMMENT_RUNS = { numRuns: 4 };

test("every comment that is not deleted is in the saved file, whatever the edits from editing on", async () => {
  await assertProperty(
    "every comment that is not deleted is in the saved file, whatever the edits from editing on",
    await editsKeepComments("editing"),
    COMMENT_RUNS,
  );
});

test("every comment that is not deleted is in the saved file, whatever the edits from suggesting on", async () => {
  await assertProperty(
    "every comment that is not deleted is in the saved file, whatever the edits from suggesting on",
    await editsKeepComments("suggesting"),
    COMMENT_RUNS,
  );
});

test("every comment that is not deleted is in the saved file, whatever the edits from viewing on", async () => {
  await assertProperty(
    "every comment that is not deleted is in the saved file, whatever the edits from viewing on",
    await editsKeepComments("viewing"),
    COMMENT_RUNS,
  );
});

test("a Word file that cannot open keeps its original and offers a retry", async () => {
  const { DocumentUnavailable } =
    await import("@/components/viewer/document-unavailable");
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  let retries = 0;
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
        <DocumentUnavailable
          file={{
            workspaceId: WORKSPACE_ID,
            entityId: ENTITY_ID,
            fieldId: FIELD_ID,
            fileName: "letter.docx",
          }}
          word
          error={new Error("Invalid ZIP header")}
          retry={() => {
            retries++;
          }}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
  try {
    const notice = within(view.getByRole("alert"));
    expect(
      notice.getByRole("heading", {
        name: englishMessages.fileDetail.wordOpenFailed,
      }),
    ).toBeDefined();
    expect(
      notice.getByText(englishMessages.fileDetail.fileUnchanged),
    ).toBeDefined();
    expect(view.queryByText("Invalid ZIP header")).toBeNull();
    expect(
      view.getByRole("button", { name: englishMessages.common.download }),
    ).toBeDefined();
    fireEvent.click(
      view.getByRole("button", {
        name: englishMessages.common.tryAgain,
        description: `${englishMessages.fileDetail.wordOpenFailed} ${englishMessages.fileDetail.fileUnchanged}`,
      }),
    );
    expect(retries).toBe(1);
    fireEvent.click(
      view.getByRole("button", { name: englishMessages.common.details }),
    );
    expect(view.getByText("Invalid ZIP header")).toBeDefined();
  } finally {
    view.unmount();
    client.clear();
  }
});
