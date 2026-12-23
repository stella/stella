import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { TextSelection } from "@tiptap/pm/state";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  expectTypeOf,
  test,
} from "bun:test";
import fc from "fast-check";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

import type { DocxEditorProps, DocxEditorRef } from "./app-docx-editor";
import type { DocxBrowserEditorActions } from "./use-docx-browser-editor-actions";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { ZipArchive } = await import("@stll/docx-core/zip");
const { executeFolioToolCall, FOLIO_AGENT_TOOL_NAMES } =
  await import("@stll/folio-agents");
const { createDocx, parseDocx } = await import("@stll/folio-core/server");
const { createEmptyDocument } = await import("@stll/folio-react");
const { DocxEditor } = await import("./app-docx-editor");
const { createDocxAgentBridge, openDocxForComments } =
  await import("./docx-agent-bridge");
const { DocxBrowserEditor } = await import("./docx-browser-editor");
const { activeDocxKey, useActiveDocxStore } =
  await import("@/components/ai-suggestions/active-docx-store");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { hasUnsavedWork } = await import("@/hooks/use-unsaved-work");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { fileChatThreadOptions } = await import("@/features/chat/queries");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const englishMessages = await loadLocaleMessages("en");

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

type Mode = "editing" | "suggesting" | "viewing";

const START_MODES: Record<Mode, Mode> = {
  editing: "editing",
  suggesting: "suggesting",
  viewing: "viewing",
};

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
const PROPERTY_ID = toSafeId<"property">(
  "019a0000-0000-7000-8000-000000000007",
);
const DOWNLOAD_URL = "https://files.example.test/letter.docx";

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

/**
 * The browser editor as a matter shows it, over an API that stores the file.
 * What it saves is what it uploads.
 */
const openBrowserEditor = async (
  documentBuffer: ArrayBuffer,
  start: "locked" | "editing",
): Promise<OpenedEditor> => {
  const uploads: File[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (request.url === DOWNLOAD_URL) {
        return new Response(documentBuffer.slice(0));
      }
      if (pathname.endsWith(`/url/${FIELD_ID}`)) {
        return Response.json({
          kind: "file",
          fileId: "file-1",
          fileName: "letter.docx",
          mimeType: DOCX_MIME_TYPE,
          originalMimeType: DOCX_MIME_TYPE,
          presignedUrl: DOWNLOAD_URL,
          stampable: false,
        });
      }
      if (pathname.endsWith("/desktop-edit-sessions/open")) {
        return Response.json({
          sessionId: "019a0000-0000-7000-8000-000000000008",
          sessionToken: "session-token",
          resumedFromCheckpoint: false,
          downloadUrl: DOWNLOAD_URL,
          fileName: "letter.docx",
        });
      }
      if (pathname.endsWith("/checkpoint")) {
        const file = (await request.formData()).get("file");
        uploads.push(
          file instanceof File ? file : panic("The upload has no file"),
        );
        return Response.json({ rotatedSessionToken: "renewed" });
      }
      return Response.json({ message: "Not found" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(
    fileChatThreadOptions({
      activeOrganizationId: USER.activeOrganizationId,
      hasDocxEditSurface: true,
      key: {
        entityId: ENTITY_ID,
        fieldId: FIELD_ID,
        userId: USER.id,
        workspaceId: WORKSPACE_ID,
      },
    }).queryKey,
    { threadExists: false, threadId: toChatThreadId("draft-file-thread") },
  );
  const hostActionsRef: { current: DocxBrowserEditorActions | null } = {
    current: null,
  };
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <QueryClientProvider client={queryClient}>
          <AuthenticatedUserProvider user={USER}>
            <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
              <FormattingProvider locale="en" timeZone="UTC">
                <DocxBrowserEditor
                  canUnlock
                  entityId={ENTITY_ID}
                  fieldId={FIELD_ID}
                  hostActionsRef={hostActionsRef}
                  isEditing={start === "editing"}
                  onClose={() => {}}
                  propertyId={PROPERTY_ID}
                  surface="inspector"
                  workspaceId={WORKSPACE_ID}
                />
              </FormattingProvider>
            </IntlProvider>
          </AuthenticatedUserProvider>
        </QueryClientProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);

  const registration = () =>
    useActiveDocxStore.getState().byKey[activeDocxKey(ENTITY_ID, FIELD_ID)]
      ?.registration ?? panic("The browser editor is not registered");
  const editor = () =>
    registration().editorRef.current ?? panic("The editor did not mount");
  await waitFor(() => editor());
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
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
    setMode,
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
          .flatMap((block) => (block.type === "paragraph" ? block.content : []))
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

test("an approved reply opens a locked document and is saved", async () => {
  const source = await commentedDocument();
  const opened = await openBrowserEditor(source.bytes, "locked");
  const first = source.ids.at(0) ?? panic("No first comment");
  const { registration } =
    useActiveDocxStore.getState().byKey[activeDocxKey(ENTITY_ID, FIELD_ID)] ??
    panic("The browser editor is not registered");

  await waitFor(async () => {
    const result = await act(
      async () =>
        await openDocxForComments({
          canUnlock: true,
          isEditable: false,
          requestEditMode: registration.requestEditMode,
        }),
    );
    expect(result).toEqual({ type: "editing" });
  });
  const replied = await callTool(opened, FOLIO_AGENT_TOOL_NAMES.replyComment, {
    commentId: String(first),
    text: "Agreed",
  });

  expect(replied.ok).toBe(true);
  expect((await savedComments(opened)).comments).toContainEqual(
    expect.objectContaining({ parentId: first, text: "Agreed" }),
  );
});

test("a comment change is refused where the person may not edit", async () => {
  const requests: string[] = [];
  const result = await openDocxForComments({
    canUnlock: false,
    isEditable: false,
    requestEditMode: async () => {
      requests.push("edit");
      return { type: "editing" };
    },
  });

  expect(result.type).toBe("refused");
  expect(requests).toEqual([]);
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

test(
  "every comment that is not deleted is in the saved file, whatever the edits",
  async () => {
    const source = await commentedDocument();
    await assertProperty(
      "docx-document-comments-survive-edits",
      fc.asyncProperty(
        fc.constantFrom(...Object.values(START_MODES)),
        fc.array(
          fc.record({
            mode: fc.constantFrom("editing" as const, "suggesting" as const),
            pick: fc.nat({ max: 20 }),
            step: fc.constantFrom(...Object.entries(STEPS)),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        async (startMode, steps) => {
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
              // oxlint-disable-next-line no-await-in-loop -- The mode is set before the edit.
              await opened.setMode(mode);
              // oxlint-disable-next-line no-await-in-loop -- A person makes one edit after another.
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
              expect.arrayContaining(
                source.ids.filter((id) => expected.has(id)),
              ),
            );
          } finally {
            cleanup();
          }
        },
      ),
      { numRuns: 12 },
    );
  },
  propertyTestTimeout(60_000),
);
