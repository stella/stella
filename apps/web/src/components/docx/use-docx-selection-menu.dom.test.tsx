import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Schema } from "@tiptap/pm/model";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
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
