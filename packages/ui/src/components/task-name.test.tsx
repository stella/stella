import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { TaskName } from "./task-name";
import { taskDisplayName } from "./task-name.shared";

test.each(["", "  ", null, undefined])(
  "resolves a missing name (%j) through the viewer's locale",
  (name) => {
    expect(taskDisplayName(name, () => "Úkol bez názvu")).toEqual({
      label: "Úkol bez názvu",
      isPlaceholder: true,
    });
  },
);

test("keeps existing names verbatim, including older placeholder strings", () => {
  expect(taskDisplayName("Úkol bez názvu", () => "Untitled task")).toEqual({
    label: "Úkol bez názvu",
    isPlaceholder: false,
  });
});

test("renders the viewer's Arabic placeholder in muted text", () => {
  const markup = renderToStaticMarkup(
    <IntlProvider
      locale="ar"
      messages={{ tasks: { untitled: "مهمة بلا عنوان" } }}
    >
      <TaskName name="" />
    </IntlProvider>,
  );
  expect(markup).toContain("مهمة بلا عنوان");
  expect(markup).toContain("text-muted-foreground");
});
