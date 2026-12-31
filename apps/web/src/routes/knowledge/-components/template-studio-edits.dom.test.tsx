import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { EditorView } from "@tiptap/pm/view";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { DocxEditorRef } from "@stll/folio-react";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { createEmptyDocument } = await import("@stll/folio-react");
const { createDocx, parseDocx } = await import("@stll/folio-core/server");
const { DocxEditor } = await import("@/components/docx/app-docx-editor");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const {
  applyStudioChange,
  caretOutsideMarkers,
  studioDirectives,
  suggestionChange,
} = await import("./template-studio-edits");
const { buildReplacementSuggestions } =
  await import("./template-studio-suggestions");

afterEach(() => {
  cleanup();
  releaseUserStorage();
});
afterAll(async () => await unregisterDomEnvironment());

const openEditor = async (initialText: string) => {
  const editorRef = React.createRef<DocxEditorRef>();
  const live = React.createRef<EditorView>();
  const document = await parseDocx(
    await createDocx(createEmptyDocument({ initialText })),
  );
  render(
    <IntlProvider
      locale="en"
      messages={await loadLocaleMessages("en")}
      timeZone="UTC"
    >
      <DocxEditor
        accessibleName="Engagement letter"
        document={document}
        ref={editorRef}
        onEditorViewReady={(view) => {
          live.current = view;
        }}
        showTemplateDirectives={false}
        showOutline={false}
        showToolbar={false}
      />
    </IntlProvider>,
  );
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  const editor = editorRef.current;
  if (!editor) {
    throw new Error("Editor unavailable");
  }
  await act(async () => {
    editor.ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(live.current).not.toBeNull());
  const view = live.current;
  if (!view) {
    throw new Error("Editor view unavailable");
  }
  return { editor, view };
};

test("field edits and manual markers survive a save with decorations off", async () => {
  const initialText = "Signed by Ada and {{party}}.";
  const { editor, view } = await openEditor(initialText);
  expect(studioDirectives(view.state).map((d) => d.expr)).toEqual(["party"]);
  const from = initialText.indexOf("Ada") + 1;
  await act(async () => {
    expect(
      applyStudioChange({
        editor,
        view,
        edits: [
          { type: "text", range: { from, to: from + 3 }, text: "{{party}}" },
        ],
        selection: { from: from + 2, to: from + 2 },
      }),
    ).toBe(true);
  });
  const markers = studioDirectives(view.state);
  expect(markers.map((d) => d.expr)).toEqual(["party", "party"]);
  expect(view.state.selection.from).toBe(from + 2);
  await act(async () => {
    expect(
      applyStudioChange({
        editor,
        view,
        edits: markers.map((range) => ({
          type: "text",
          range,
          text: "{{signer}}",
        })),
      }),
    ).toBe(true);
  });
  const end = view.state.doc.content.size - 1;
  await act(async () => {
    expect(
      applyStudioChange({
        editor,
        view,
        edits: [
          { type: "text", range: { from: end, to: end }, text: " {{date}}" },
        ],
      }),
    ).toBe(true);
  });
  const lines = ["{% if approved %}", "", "{% endif %}"];
  await act(async () => {
    expect(
      applyStudioChange({
        editor,
        view,
        edits: lines.map((text) => ({
          type: "insertAfterBlock",
          at: end,
          text,
        })),
      }),
    ).toBe(true);
  });
  const expected = ["Signed by {{signer}} and {{signer}}. {{date}}", ...lines];
  expect(
    editor.createAIEditSnapshot()?.blocks.map((block) => block.text),
  ).toEqual(expected);
  const outside = view.state.doc.content.size + 1;
  expect(
    applyStudioChange({
      editor,
      view,
      edits: [
        { type: "text", range: { from: 1, to: 7 }, text: "Approved" },
        {
          type: "text",
          range: { from: outside, to: outside },
          text: "{{name}}",
        },
      ],
    }),
  ).toBe(false);
  const buffer = await act(async () => editor.save());
  if (!buffer) {
    throw new Error("No saved document");
  }
  await act(async () => editor.loadDocumentBuffer(buffer));
  await waitFor(() =>
    expect(
      editor.createAIEditSnapshot()?.blocks.map((block) => block.text),
    ).toEqual(expected),
  );
});

test("accepted suggestions are written to the document", async () => {
  const { editor, view } = await openEditor("Signed by Ada for Lindqvist.");
  const blockTexts = () =>
    editor.createAIEditSnapshot()?.blocks.map((block) => block.text);
  const { suggestions } = buildReplacementSuggestions(
    view.state.doc,
    [
      ["Ada", "{{signer}}"],
      ["Lindqvist", "{{company}}"],
    ].map(([literalText = "", suggestedText = ""]) => ({
      id: literalText,
      literalText,
      suggestedText,
      topic: "",
      rationale: "",
    })),
  );
  const [signer, company] = suggestions;
  if (!signer || !company) {
    throw new Error("Suggestions unavailable");
  }
  const accept = async (targets: typeof suggestions) => {
    const change = suggestionChange(view.state.doc, targets);
    await act(async () => {
      expect(applyStudioChange({ editor, view, edits: change.edits })).toBe(
        true,
      );
    });
    return change;
  };
  const all = await accept([signer, company, { ...signer, id: "overlap" }]);
  expect(all.applied).toEqual([signer.id, company.id]);
  expect(all.stale).toEqual(["overlap"]);
  expect(blockTexts()).toEqual(["Signed by {{signer}} for {{company}}."]);
  expect(suggestionChange(view.state.doc, [signer])).toEqual({
    edits: [],
    applied: [],
    stale: [signer.id],
  });
  await act(async () => {
    view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }),
    );
  });
  expect(blockTexts()).toEqual(["Signed by Ada for Lindqvist."]);
  await accept([company]);
  expect(blockTexts()).toEqual(["Signed by Ada for {{company}}."]);
});

test("an edited occurrence cannot redirect acceptance to another match", async () => {
  const { editor, view } = await openEditor("Signed by Ada and Ada.");
  const { suggestions } = buildReplacementSuggestions(view.state.doc, [
    {
      id: "signer",
      literalText: "Ada",
      suggestedText: "{{signer}}",
      topic: "",
      rationale: "",
    },
  ]);
  const [first, second] = suggestions;
  if (!first || !second) {
    panic("Missing signer suggestions");
  }
  await act(async () => {
    expect(
      applyStudioChange({
        editor,
        view,
        edits: [{ type: "text", range: first.range, text: "Morgan" }],
      }),
    ).toBe(true);
  });
  expect(suggestionChange(view.state.doc, [first])).toEqual({
    applied: [],
    edits: [],
    stale: [first.id],
  });
  const result = suggestionChange(view.state.doc, [first, second]);
  expect(result.stale).toEqual([first.id]);
  expect(result.applied).toEqual([second.id]);
  await act(async () => {
    expect(applyStudioChange({ editor, view, edits: result.edits })).toBe(true);
  });
  expect(
    editor.createAIEditSnapshot()?.blocks.map((block) => block.text),
  ).toEqual(["Signed by Morgan and {{signer}}."]);
});

test.each(["text", "field", "slot", "selection", "reopen"])(
  "a completed DOCX upload acknowledges only the serialized edit after a later %s change",
  async (change) => {
    const { editor, view } = await openEditor("Signed by {{party}}.");
    const { createTemplateStudio, defaultStudioField } =
      await import("./template-studio-store");
    const open = (path: string) =>
      createTemplateStudio({
        updatedAt: "2026-03-16T00:00:00.000Z",
        templateId: "engagement",
        fields: [defaultStudioField(path)],
      });
    const { getState } = open("party");
    const studio = getState();
    studio.markDirty();
    const save = studio.beginSave() ?? panic("Missing studio save");
    expect(studio.beginSave()).toBeNull();
    const checkpoint = {
      fields: getState().fields,
      document: view.state.doc,
    };
    const bytes = await act(async () => editor.save());
    if (!bytes) {
      panic("Missing saved DOCX");
    }
    switch (change) {
      case "text":
        await act(async () => {
          expect(
            applyStudioChange({
              editor,
              view,
              edits: [
                { type: "text", range: { from: 1, to: 7 }, text: "Approved" },
              ],
            }),
          ).toBe(true);
        });
        break;
      case "field":
        studio.upsertField("party", { aiAdapt: true });
        break;
      case "slot":
        studio.setPendingSlotRename("link", "next", "previous");
        break;
      case "reopen": {
        studio.abandonSave();
        const reopened = open("other");
        const next =
          reopened.getState().beginSave() ?? panic("Missing new save");
        expect(save.markSaved(checkpoint, view.state.doc)).toBe(false);
        save.release();
        expect(next.isCurrent()).toBe(true);
        expect(reopened.getState().isDirty).toBe(false);
        next.release();
        return;
      }
      case "selection":
        studio.patchUi({ hasSelection: true });
        break;
    }
    const canLeave = save.markSaved(checkpoint, view.state.doc);
    save.release();
    expect(getState().isDirty).toBe(change !== "selection");
    expect(canLeave).toBe(change === "selection");
    if (change === "text") {
      expect(view.state.doc.textContent).toContain("Approved");
      const newer = await act(async () => editor.save());
      if (!newer) {
        panic("Missing updated DOCX");
      }
      await act(async () => editor.loadDocumentBuffer(bytes));
      await waitFor(() =>
        expect(editor.createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
          "Signed by {{party}}.",
        ),
      );
      await act(async () => editor.loadDocumentBuffer(newer));
      await waitFor(() =>
        expect(editor.createAIEditSnapshot()?.blocks.at(0)?.text).toBe(
          "Approved by {{party}}.",
        ),
      );
    }
  },
);

test.each([
  ["the next paragraph begins with a marker", "{{a}}\n{{b}} pays rent", "pays"],
  ["markers follow each other", "{{a}}{{b}}{{c}} pays rent", "pays"],
  ["only markers follow", "Rent of {{a}}\n{{b}}", "Rent of"],
])(
  "leaving a marker's settings opens no other marker when %s",
  async (_, text, beside) => {
    const { view } = await openEditor(text.replace("\n", ""));
    const lineEnd = text.indexOf("\n");
    const state =
      lineEnd === -1
        ? view.state
        : view.state.apply(view.state.tr.split(lineEnd + 1));
    expect(state.doc.childCount).toBe(lineEnd === -1 ? 1 : 2);
    const markers = studioDirectives(state);
    const [first] = markers;
    if (!first) {
      throw new Error("No marker found");
    }
    const caret = caretOutsideMarkers(state, first);
    if (caret === null) {
      throw new Error("No caret found");
    }
    expect(
      markers.some(({ from, to }) => caret.from >= from && caret.from <= to),
    ).toBe(false);
    expect(caret.$from.parent.textContent).toContain(beside);
  },
);

test("a text of markers alone has no caret beside them", async () => {
  const { view } = await openEditor("{{a}}{{b}}");
  const [first] = studioDirectives(view.state);
  if (!first) {
    throw new Error("No marker found");
  }
  expect(caretOutsideMarkers(view.state, first)).toBeNull();
});
