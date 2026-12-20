import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Schema } from "@tiptap/pm/model";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

import type { DocxEditorRef } from "./app-docx-editor";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, render, renderHook } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { useDocxSelectionMenu } = await import("./use-docx-selection-menu");
const { useInspectorAnonymizationStore } =
  await import("../inspector/inspector-anonymization-store");

afterEach(() => {
  cleanup();
  useInspectorAnonymizationStore.setState(
    useInspectorAnonymizationStore.getInitialState(),
  );
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("only the matching visible facet receives a valid captured range alongside citation actions", () => {
  const values: string[] = [];
  const syntax = new Schema({ nodes: { doc: { content: "text*" }, text: {} } });
  const doc = syntax.node("doc", null, syntax.text(`A  B${"c".repeat(220)}`));
  const { registerSelectionAction } = useInspectorAnonymizationStore.getState();
  registerSelectionAction("other", () => {
    values.push("wrong");
  });
  const { result } = renderHook(
    () =>
      useDocxSelectionMenu({
        fieldId: "active",
        getDocument: () => doc,
        existing: {
          customContextMenuItems: [{ id: "cite", label: "Cite" }],
          onCustomContextAction: (id) => {
            values.push(id);
          },
        },
      }),
    {
      wrapper: ({ children }) => (
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </IntlProvider>
      ),
    },
  );
  expect(result.current?.customContextMenuItems).toHaveLength(1);
  let stop = () => {};
  act(() => {
    stop = registerSelectionAction("active", (text) => {
      values.push(text);
    });
  });
  const menu = result.current;
  expect(menu?.customContextMenuItems?.map(({ id }) => id)).toEqual([
    "cite",
    "anonymize-selection",
  ]);
  const invoke = (to: number) =>
    menu?.onCustomContextAction?.("anonymize-selection", { from: 0, to });
  menu?.onCustomContextAction?.("cite", { from: 0, to: 4 });
  for (const to of [0, 1, 4, 224, 225]) {
    invoke(to);
  }
  act(() => stop());
  invoke(4);
  expect(values).toEqual(["cite", "A B"]);
  expect(result.current?.customContextMenuItems).toHaveLength(1);
});

test("viewing a document lets the facet anonymize the opening selection after the caret moves", async () => {
  const { createEmptyDocument } = await import("@stll/folio-react");
  const { DocxEditor } = await import("./app-docx-editor");
  const { loadLocaleMessages } = await import("@/i18n/i18n-store");
  const { createRef } = await import("react");
  const { TextSelection } = await import("@tiptap/pm/state");
  const ref = createRef<DocxEditorRef>();
  const documentModel = createEmptyDocument({
    initialText: "Synthetic evidence",
  });
  const localeMessages = await loadLocaleMessages("en");
  const values: string[] = [];
  useInspectorAnonymizationStore
    .getState()
    .registerSelectionAction("active", (text) => {
      values.push(text);
    });
  const Preview = () => {
    const menu = useDocxSelectionMenu({
      fieldId: "active",
      getDocument: () =>
        ref.current?.getEditorRef()?.getActiveView()?.state.doc,
    });
    return (
      <DocxEditor
        accessibleName="Test preview"
        document={documentModel}
        ref={ref}
        readOnly
        showOutline={false}
        showToolbar={false}
        {...menu}
      />
    );
  };
  const editor = render(
    <IntlProvider locale="en" messages={localeMessages} timeZone="UTC">
      <Preview />
    </IntlProvider>,
  );
  await act(async () => {
    ref.current?.ensureEditorView({ focus: false });
  });
  const view = ref.current?.getEditorRef()?.getActiveView();
  if (!view) {
    panic("Expected an active read-only editor");
  }
  const select = (to: number) => {
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, to)),
    );
  };
  await act(async () => {
    select(10);
    view.dom.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
  const item = await editor.findByRole("menuitem", {
    name: messages.inspector.anonymization.contextMenuAddAction,
  });
  await act(async () => select(1));
  await act(async () => item.click());
  expect(values).toEqual(["Synthetic"]);
  expect(view.state.doc.textContent).toBe("Synthetic evidence");
});
