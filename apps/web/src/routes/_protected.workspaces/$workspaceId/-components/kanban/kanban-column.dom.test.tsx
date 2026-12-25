import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { KanbanColumnTitle } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-column");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const renderTitle = () => {
  const renames: string[] = [];
  const Column = ({ title }: { title: string }) => {
    const [editing, setEditing] = useState(false);
    return (
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <KanbanColumnTitle
          editing={editing}
          onEditingChange={setEditing}
          onRename={(name) => {
            renames.push(name);
          }}
          title={title}
        />
      </IntlProvider>
    );
  };
  const view = render(<Column title="Open" />);
  const openField = (name: string) => {
    fireEvent.click(view.getByRole("button", { name }));
    return view.getByRole("textbox", { name: messages.common.name });
  };
  return {
    openField,
    renameElsewhere: (title: string) => view.rerender(<Column title={title} />),
    renames,
  };
};

test("a column's name field saves only text that was changed", () => {
  const { openField, renameElsewhere, renames } = renderTitle();
  const field = openField("Open");
  renameElsewhere("In progress");
  fireEvent.blur(field);
  expect(renames).toEqual([]);

  const reopened = openField("In progress");
  expect(reopened).toHaveProperty("value", "In progress");
  fireEvent.change(reopened, { target: { value: " Waiting " } });
  fireEvent.keyDown(reopened, { key: "Enter" });
  expect(renames).toEqual(["Waiting"]);
});
