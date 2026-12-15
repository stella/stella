import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { ActionRow, ItemRow, RowsSection, ShortcutRow } =
  await import("./index");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

type State = React.ComponentProps<typeof ItemRow>["state"];

const PENDING = { type: "pending" } as const satisfies State;
const DISABLED = {
  type: "disabled",
  reason: "Turn on sync to change this",
} as const satisfies State;

test("an open menu's items stop acting once its row turns pending", async () => {
  const selected: string[] = [];
  const menuRow = (state: State) => (
    <RowsSection>
      <ItemRow
        actions={[
          {
            kind: "menu",
            label: "More",
            items: [
              {
                label: "Rename",
                onSelect: () => {
                  selected.push("rename");
                },
              },
            ],
          },
        ]}
        state={state}
        title="Brief.docx"
      />
    </RowsSection>
  );
  const view = render(menuRow({ type: "ready" }));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "More" }));
  });
  const item = await view.findByRole("menuitem", { name: "Rename" });
  expect(Object.hasOwn(item.dataset, "disabled")).toBe(false);

  await act(async () => {
    view.rerender(menuRow(PENDING));
  });
  expect(Object.hasOwn(item.dataset, "disabled")).toBe(true);
  await act(async () => {
    fireEvent.click(item);
  });
  expect(selected).toStrictEqual([]);
});

test("an open confirmation cannot confirm while its row is pending or disabled, and can once it acts again", async () => {
  let confirmed = 0;
  const destructiveRow = (state: State) => (
    <RowsSection>
      <ActionRow
        action={{
          kind: "destructive",
          label: "Delete",
          confirm: {
            title: "Delete the day?",
            description: "Its recorded activity is removed.",
            confirmLabel: "Delete now",
            cancelLabel: "Cancel",
            confirmation: "delete",
            inputLabel: "Type delete to confirm",
          },
          onConfirm: () => {
            confirmed += 1;
            return "keep-open";
          },
        }}
        state={state}
        title="Today"
      />
    </RowsSection>
  );
  const view = render(destructiveRow({ type: "ready" }));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Delete" }));
  });
  const input = await view.findByLabelText("Type delete to confirm");
  await act(async () => {
    fireEvent.change(input, { target: { value: "delete" } });
  });
  const confirm = () => view.getByRole("button", { name: /Delete now/u });

  for (const inactive of [PENDING, DISABLED]) {
    await act(async () => {
      view.rerender(destructiveRow(inactive));
    });
    await act(async () => {
      fireEvent.click(confirm());
    });
    expect(confirmed).toBe(0);
  }

  await act(async () => {
    view.rerender(destructiveRow({ type: "ready" }));
  });
  await act(async () => {
    fireEvent.click(confirm());
  });
  expect(confirmed).toBe(1);
});

test("a shortcut row offers its help like every other row", () => {
  const view = render(
    <RowsSection>
      <ShortcutRow
        help={{
          label: "About this shortcut",
          title: "Search",
          content: "Opens search from anywhere.",
        }}
        keys={["Mod", "K"]}
        title="Search"
      />
    </RowsSection>,
  );
  expect(
    view.getByRole("button", { name: "About this shortcut" }),
  ).toBeDefined();
});

test("a selectable row is picked through its labelled checkbox, and cannot be while it is pending", async () => {
  const picks: boolean[] = [];
  const selectableRow = (state: State, checked: boolean) => (
    <RowsSection>
      <ItemRow
        selection={{
          checked,
          label: "Select Brief.docx",
          onChange: (next) => {
            picks.push(next);
          },
        }}
        state={state}
        title="Brief.docx"
      />
    </RowsSection>
  );
  const view = render(selectableRow({ type: "ready" }, false));
  const box = view.getByRole("checkbox", { name: "Select Brief.docx" });
  expect(box.getAttribute("aria-checked")).toBe("false");
  await act(async () => {
    fireEvent.click(box);
  });
  expect(picks).toStrictEqual([true]);

  await act(async () => {
    view.rerender(selectableRow(PENDING, true));
  });
  const pending = view.getByRole("checkbox", { name: "Select Brief.docx" });
  expect(pending.getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    fireEvent.click(pending);
  });
  expect(picks).toStrictEqual([true]);
});
