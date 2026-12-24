import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { TextSelection } from "@tiptap/pm/state";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { DocxEditorRef } from "./app-docx-editor";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { ZipArchive } = await import("@stll/docx-core/zip");
const { executeFolioToolCall, FOLIO_AGENT_TOOL_NAMES } =
  await import("@stll/folio-agents");
const { createDocx } = await import("@stll/folio-core/server");
const { createEmptyDocument } = await import("@stll/folio-react");
const { DocxEditor } = await import("./app-docx-editor");
const { createDocxAgentBridge } = await import("./docx-agent-bridge");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const englishMessages = await loadLocaleMessages("en");

afterEach(() => cleanup());

afterAll(async () => {
  await unregisterDomEnvironment();
});

type Mode = "editing" | "viewing";

const START_MODES: Record<string, Mode> = {
  "opened locked": "viewing",
  "opened for editing": "editing",
};

const openEditor = async (documentBuffer: ArrayBuffer, startMode: Mode) => {
  const changes = { count: 0 };
  const ref = React.createRef<DocxEditorRef>();
  const element = (mode: Mode) => (
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxEditor
        accessibleName="Test document"
        documentBuffer={documentBuffer}
        mode={mode}
        onChange={() => {
          changes.count += 1;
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
    changes,
    editor,
    unlock: () => mounted.rerender(element("editing")),
  };
};

type OpenedEditor = Awaited<ReturnType<typeof openEditor>>;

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

/** The ids of a saved file's comments, and of the ranges that place them. */
const savedComments = async (opened: OpenedEditor) => {
  const bytes = await act(async () => await opened.editor().save());
  const zip = await ZipArchive.read(bytes ?? panic("The editor did not save"));
  const ids = async (part: string, element: string) => {
    const xml = (await zip.entry(part)?.text()) ?? "";
    return [
      ...xml.matchAll(new RegExp(`<w:${element} [^>]*?w:id="(\\d+)"`, "gu")),
    ]
      .map(([, id]) => Number(id))
      .toSorted((left, right) => left - right);
  };
  return {
    comments: await ids("word/comments.xml", "comment"),
    ranges: await ids("word/document.xml", "commentRangeStart"),
  };
};

const PLAIN = await createDocx(
  createEmptyDocument({ initialText: "Seed paragraph." }),
);

const commentedDocument = async () => {
  const author = await openEditor(PLAIN, "editing");
  await addComment(author, "First");
  await addComment(author, "Second");
  const ids = commentsOf(author).map(({ id }) => id);
  const bytes = await act(async () => await author.editor().save());
  cleanup();
  expect(ids).toHaveLength(2);
  return { bytes: bytes ?? panic("The editor did not save"), ids };
};

type EditCase = {
  added: number;
  edit: (opened: OpenedEditor, firstId: number) => Promise<void>;
};

const EDITS = {
  "no edit": { added: 0, edit: async () => {} },
  "typed text": { added: 0, edit: typeText },
  "a new comment": {
    added: 1,
    edit: async (opened) => await addComment(opened, "Third"),
  },
  "two new comments": {
    added: 2,
    edit: async (opened) => {
      await addComment(opened, "Third");
      await addComment(opened, "Fourth");
    },
  },
  "a reply": { added: 1, edit: replyTo },
  "a resolved comment": { added: 0, edit: resolve },
  "a suggestion": { added: 0, edit: suggestClause },
  "an accepted suggestion": {
    added: 0,
    edit: async (opened) => {
      await suggestClause(opened);
      await acceptSuggestion(opened);
    },
  },
  "comments of the assistant": { added: 2, edit: commentAsAssistant },
} as const satisfies Record<string, EditCase>;

describe("a saved document keeps the comments it was opened with", () => {
  for (const [opening, startMode] of Object.entries(START_MODES)) {
    for (const [name, { added, edit }] of Object.entries(EDITS)) {
      test(`${opening}, then ${name}`, async () => {
        const source = await commentedDocument();
        const opened = await openEditor(source.bytes, startMode);
        opened.unlock();

        await edit(opened, source.ids.at(0) ?? panic("No first comment"));

        const saved = await savedComments(opened);
        expect(saved.comments).toEqual(expect.arrayContaining(source.ids));
        expect(saved.ranges).toEqual(expect.arrayContaining(source.ids));
        expect(saved.comments).toHaveLength(source.ids.length + added);
      });
    }
  }
});

test("the first comment of a session counts as a change of the document", async () => {
  const opened = await openEditor(PLAIN, "viewing");
  opened.unlock();
  expect(opened.changes.count).toBe(0);

  await addComment(opened, "First");

  await waitFor(() => expect(opened.changes.count).toBeGreaterThan(0));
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

test("a comment tool refuses while the document is loading or locked", async () => {
  const source = await commentedDocument();
  const opened = await openEditor(source.bytes, "viewing");
  const locked = createDocxAgentBridge({
    author: "Agent",
    editor: opened.editor(),
  });
  const firstId = String(source.ids.at(0) ?? panic("No first comment"));
  expect(() => locked.resolveComment(firstId, true)).toThrow("not editable");
  expect(commentsOf(opened).some(({ done }) => done === true)).toBe(false);

  const loading = createDocxAgentBridge({
    author: "Agent",
    editor: { ...opened.editor(), getEditor: () => null },
  });
  expect(() => loading.getComments()).toThrow("not loaded yet");
  expect(() => loading.resolveComment(firstId, true)).toThrow("not loaded yet");
});
