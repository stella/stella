import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const {
  ActionRow,
  GridRow,
  ItemRow,
  RowsGrid,
  RowsSection,
  ShortcutRow,
  TextFieldRow,
} = await import("./index");
const { RowsGridSkeleton } = await import("./shell");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

type State = React.ComponentProps<typeof ItemRow>["state"];

test("pending and disabled actions remove link targets and block opening a confirmation", () => {
  let opened = 0;
  const row = (state: State) => (
    <RowsSection>
      <ItemRow
        title="Account"
        state={state}
        actions={[
          { kind: "link", href: "/export", download: true, label: "Download" },
          {
            kind: "destructive-dialog",
            label: "Delete",
            onOpen: () => {
              opened += 1;
            },
          },
        ]}
      />
    </RowsSection>
  );
  const view = render(row(PENDING));
  for (const state of [PENDING, DISABLED]) {
    view.rerender(row(state));
    expect(view.container.querySelector("a[href]")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Delete" }));
    expect(opened).toBe(0);
  }
  view.rerender(row({ type: "ready" }));
  const link = view.getByRole("link", { name: "Download" });
  expect(link.getAttribute("href")).toBe("/export");
  expect(link.hasAttribute("download")).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Delete" }));
  expect(opened).toBe(1);
});

test("image help requests its preview on demand and names its popup", async () => {
  const changes: boolean[] = [];
  const view = render(
    <RowsSection>
      <ItemRow
        title="Device"
        help={{
          type: "image",
          title: "Location",
          label: "Map",
          content: "Approximate",
          src: undefined,
          onOpenChange: (open) => {
            changes.push(open);
          },
        }}
      />
    </RowsSection>,
  );
  expect(changes).toEqual([]);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Map" }));
  });
  expect(changes).toEqual([true]);
  expect(await view.findByText("Approximate")).toBeTruthy();
  expect(view.getByRole("dialog", { name: "Location" })).toBeTruthy();
});

test("text help names its popup by its title", async () => {
  const view = render(
    <RowsSection>
      <ItemRow
        title="Retention"
        help={{
          title: "Retention period",
          label: "Why",
          content: "Kept 7 years",
        }}
      />
    </RowsSection>,
  );
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Why" }));
  });
  expect(
    await view.findByRole("dialog", { name: "Retention period" }),
  ).toBeTruthy();
});

test("a row action keeps focus when its label changes", () => {
  const row = (label: string) => (
    <RowsSection>
      <ItemRow
        title="Command"
        actions={[
          { id: "copy", kind: "button", label, onPress: () => undefined },
        ]}
      />
    </RowsSection>
  );
  const view = render(row("Copy"));
  const button = view.getByRole("button", { name: "Copy" });
  button.focus();
  view.rerender(row("Copied"));
  expect(view.getByRole("button", { name: "Copied" })).toBe(button);
  expect(document.activeElement).toBe(button);
});

test("a section's button with a reason is off and says why", () => {
  let presses = 0;
  const view = render(
    <RowsSection
      action={{
        disabledReason: "Update to enter time",
        kind: "button",
        label: "Review next",
        onPress: () => {
          presses += 1;
        },
      }}
      title="To review"
    >
      <ItemRow title="Example" />
    </RowsSection>,
  );
  const button = view.getByRole("button", { name: "Review next" });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(
    view.container.querySelector(
      `[id="${button.getAttribute("aria-describedby") ?? ""}"]`,
    )?.textContent,
  ).toBe("Update to enter time");
  fireEvent.click(button);
  expect(presses).toBe(0);
});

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
              { label: "Move", onSelect: () => undefined },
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

test("a menu's lone item is the button itself and acts on one press", async () => {
  const selected: string[] = [];
  const view = render(
    <RowsSection>
      <ItemRow
        actions={[
          {
            kind: "menu",
            label: "More",
            items: [
              {
                ariaLabel: "Sign out: Safari",
                label: "Sign out",
                onSelect: () => {
                  selected.push("sign-out");
                },
              },
            ],
          },
        ]}
        title="Safari"
      />
    </RowsSection>,
  );
  expect(view.queryByRole("button", { name: "More" })).toBeNull();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Sign out: Safari" }));
  });
  expect(selected).toStrictEqual(["sign-out"]);
});

test("a disabled item keeps its text at full strength, with the reason under its title", () => {
  const view = render(
    <RowsSection>
      <ItemRow
        actions={[
          { kind: "button", label: "Disconnect", onPress: () => undefined },
        ]}
        state={DISABLED}
        status={{ tone: "ok", label: "Connected" }}
        title="Google"
      />
    </RowsSection>,
  );
  const text = view.getByText("Google").parentElement?.parentElement;
  expect(text?.className).not.toContain("opacity-");
  expect(text?.textContent).toBe(`Google${DISABLED.reason}`);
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
            describeFailure: () => "The day was not deleted.",
            inputLabel: "Type delete to confirm",
          },
          onConfirm: async () => {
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

const GRID_COLUMNS = [
  { label: "In-app" },
  { label: "Push", disabledReason: "Sign in on your phone to get alerts." },
  { label: "Email" },
] as const;

test("a grid names each box by its row and column, and a box changes only its own cell", async () => {
  const changes: [number, boolean][] = [];
  const view = render(
    <RowsGrid columns={GRID_COLUMNS} title="Notifications">
      <GridRow
        checked={[true, false, false]}
        description="When a colleague assigns you a task"
        onChange={(column, checked) => {
          changes.push([column, checked]);
        }}
        title="Task assigned"
      />
    </RowsGrid>,
  );
  const email = view.getByRole("checkbox", { name: "Task assigned Email" });
  await act(async () => {
    fireEvent.click(email);
  });
  expect(changes).toStrictEqual([[2, true]]);
  expect(
    view
      .getByRole("checkbox", { name: "Task assigned In-app" })
      .getAttribute("aria-checked"),
  ).toBe("true");
  expect(email.getAttribute("aria-checked")).toBe("false");
});

test("a disabled column disables its box in every row and says why at its label", async () => {
  const changes: number[] = [];
  const view = render(
    <RowsGrid columns={GRID_COLUMNS} title="Notifications">
      {["Mention", "Task assigned"].map((title) => (
        <GridRow
          checked={[true, true, true]}
          key={title}
          onChange={(column) => {
            changes.push(column);
          }}
          title={title}
        />
      ))}
    </RowsGrid>,
  );
  for (const title of ["Mention", "Task assigned"]) {
    const push = view.getByRole("checkbox", { name: `${title} Push` });
    expect(
      push.getAttribute("aria-disabled") ?? push.dataset["disabled"],
    ).not.toBeUndefined();
    await act(async () => {
      fireEvent.click(push);
    });
  }
  expect(changes).toStrictEqual([]);
  // Said once: getByText fails on none or several.
  const reason = view.getByText("Sign in on your phone to get alerts.");
  // Each disabled box points at the reason; the others do not.
  const describedBy = (name: string) =>
    view.getByRole("checkbox", { name }).getAttribute("aria-describedby") ?? "";
  expect(describedBy("Mention Push").split(" ")).toContain(reason.id);
  expect(describedBy("Mention Email").split(" ")).not.toContain(reason.id);
  // To the eye it waits behind the column's label, and only behind that one.
  expect(reason.hidden).toBe(true);
  expect(view.queryByRole("button", { name: "Email" })).toBeNull();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Push" }));
  });
  expect((await view.findByRole("dialog")).textContent).toContain(
    "Sign in on your phone to get alerts.",
  );
});

test("a grid's rows stand on the same lines before their data", () => {
  const lines = (view: ReturnType<typeof render>) =>
    [...view.container.querySelectorAll("li")].map((line) => {
      // The header is its own line; a row's line is the box inside it.
      const box =
        line.dataset["slot"] === "rows-grid-header"
          ? line
          : line.firstElementChild;
      return [line.dataset["slot"], box?.className];
    });
  const row = { description: "When someone mentions you", title: "Mention" };
  const loading = render(
    <RowsGridSkeleton
      columns={GRID_COLUMNS.map(({ label }) => ({ key: label, label }))}
      rows={[{ ...row, key: "mention" }]}
    />,
  );
  const placeholder = lines(loading);
  loading.unmount();
  // A disabled column's reason waits behind its label, so it moves none.
  const ready = render(
    <RowsGrid columns={GRID_COLUMNS}>
      <GridRow {...row} checked={[true, true, true]} onChange={() => {}} />
    </RowsGrid>,
  );
  expect(placeholder.map(([slot]) => slot)).toEqual([
    "rows-grid-header",
    "grid-row",
  ]);
  expect(lines(ready)).toEqual(placeholder);
});

test("a pending grid row takes no change on any column", async () => {
  const changes: number[] = [];
  const view = render(
    <RowsGrid columns={[{ label: "In-app" }, { label: "Email" }]}>
      <GridRow
        checked={[true, false]}
        onChange={(column) => {
          changes.push(column);
        }}
        state={PENDING}
        title="Mention"
      />
    </RowsGrid>,
  );
  for (const name of ["Mention In-app", "Mention Email"]) {
    await act(async () => {
      fireEvent.click(view.getByRole("checkbox", { name }));
    });
  }
  expect(changes).toStrictEqual([]);
});

test("a grid row refuses a value count that is not its columns'", () => {
  expect(() =>
    render(
      <RowsGrid columns={[{ label: "In-app" }, { label: "Email" }]}>
        <GridRow checked={[true]} onChange={() => undefined} title="Mention" />
      </RowsGrid>,
    ),
  ).toThrow("one value per column");
});

test("text fields trim changed values on blur or Enter, preserve failed edits and announce saves", () => {
  const saves: string[] = [];
  const field = (state: React.ComponentProps<typeof TextFieldRow>["state"]) => (
    <RowsSection>
      <TextFieldRow
        controlId="author"
        title="Author"
        description="Shown on edits"
        dir="auto"
        maxLength={120}
        requiredMessage="Name required"
        value={state.type === "saved" ? "Jane" : "Jo"}
        state={state}
        onSave={(value) => {
          saves.push(value);
        }}
      />
    </RowsSection>
  );
  const view = render(field({ type: "ready" }));
  const input = view.getByRole("textbox", { name: "Author" });
  fireEvent.change(input, { target: { value: " Jo " } });
  fireEvent.blur(input);
  fireEvent.change(input, { target: { value: " " } });
  fireEvent.blur(input);
  expect(view.getByRole("alert").textContent).toBe("Name required");
  expect(saves).toEqual([]);
  input.focus();
  fireEvent.change(input, { target: { value: " Jane " } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(saves).toEqual(["Jane"]);
  view.rerender(field({ type: "pending", value: "Jane", label: "Saving" }));
  expect(input.hasAttribute("disabled")).toBe(true);
  view.rerender(
    field({
      type: "error",
      value: "Jane",
      message: "Try again",
      onEdit: () => {},
    }),
  );
  expect(view.getByDisplayValue("Jane")).toBe(input);
  fireEvent.blur(input);
  expect(saves).toEqual(["Jane", "Jane"]);
  view.rerender(field({ type: "saved", label: "Saved" }));
  expect(view.getByRole("status").textContent).toBe("Saved");
});
