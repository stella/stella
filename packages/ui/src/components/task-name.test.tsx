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
      timeZone="UTC"
    >
      <TaskName name="" />
    </IntlProvider>,
  );
  expect(markup).toContain("مهمة بلا عنوان");
  expect(markup).toContain("text-muted-foreground");
});

test("applies the same row title and line limit in the browser", () => {
  const markup = renderToStaticMarkup(
    <IntlProvider
      locale="en"
      messages={{ tasks: { untitled: "Untitled task" } }}
      timeZone="UTC"
    >
      <TaskName
        className="flex-1"
        name=""
        numberOfLines={2}
        variant="rowTitle"
      />
    </IntlProvider>,
  );
  expect(markup).toContain('data-variant="rowTitle"');
  expect(markup).toContain("line-clamp-2");
  expect(markup).toContain("flex-1");
  expect(markup).toContain("text-muted-foreground");
  expect(markup).toContain('<bdi dir="auto">Untitled task</bdi>');
});
