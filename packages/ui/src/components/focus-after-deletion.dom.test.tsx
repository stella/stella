import { useState } from "react";
import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { DestructiveConfirmOutcome } from "./destructive-confirm-dialog";

GlobalRegistrator.register();
const previousActEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { Button } = await import("./button");
const { DestructiveConfirm, DestructiveConfirmDialog } =
  await import("./destructive-confirm-dialog");
const { DialogProvider } = await import("./dialog-context");
const { Input } = await import("./input");
const { Menu, MenuItem, MenuPopup, MenuTrigger } = await import("./menu");

const { Popover, PopoverPanel, PopoverTrigger } = await import("./popover");

afterEach(() => {
  mock.restore();
  cleanup();
});

afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  await unregisterDomEnvironment();
});

const page = () => within(document.body);
const button = (name: string) => page().getByRole("button", { name });
const focused = () => {
  const { activeElement, body } = document;
  return activeElement === body
    ? "nothing"
    : (activeElement?.getAttribute("aria-label") ?? activeElement?.textContent);
};

type Confirm = () => Promise<DestructiveConfirmOutcome>;

const words = {
  cancelLabel: "Cancel",
  confirmLabel: "Really delete",
  describeFailure: () => "Not deleted.",
};

type AskProps = {
  onConfirm: Confirm;
  onOpenChange: (open: boolean) => void;
  open: boolean;
};
const AskOnce = (props: AskProps) => (
  <DestructiveConfirm {...words} {...props} title="Delete it?" />
);
const AskForName = (props: AskProps) => (
  <DestructiveConfirmDialog
    {...words}
    {...props}
    confirmation="it"
    inputLabel="Type “it”"
    phrase="in-label"
    title="Delete it?"
  />
);

/** The dialog is there, and has taken the focus. */
const asked = async () => {
  const dialog = await page().findByRole("alertdialog");
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true),
  );
};

const ask = async (name: string) => {
  const opener = button(name);
  opener.focus();
  fireEvent.click(opener);
  await asked();
};

const confirm = async () => {
  const field = page().queryByRole("textbox", { name: /Type/u });
  if (field !== null) {
    fireEvent.change(field, { target: { value: "it" } });
  }
  await act(async () => {
    button("Really delete").click();
  });
};

const dialogGone = async () => {
  await waitFor(() =>
    expect(page().queryByRole("alertdialog") === null).toBe(true),
  );
  await act(async () => await Promise.resolve());
};

const labels = {
  close: "Close",
  unsavedChanges: "Unsaved changes",
  unsavedChangesClose: "Unsaved changes",
};

/** When the item goes: before its dialog closes, or only after that. */
type Leaves = "before" | "later";
/** Who renders the dialog: the item, or the page around the list. */
type Owner = "item" | "page";

type ListProps = {
  Ask: typeof AskOnce;
  initial: readonly string[];
  leaves: Leaves;
  owner: Owner;
  /** Hands out what takes the item away. */
  onRemove: (remove: () => void) => void;
};

const List = ({ Ask, initial, leaves, onRemove, owner }: ListProps) => {
  const [items, setItems] = useState(initial);
  const [target, setTarget] = useState<string | null>(null);
  const dialog = (item: string | null) => (
    <Ask
      onConfirm={async () => {
        const remove = () =>
          setItems((current) => current.filter((each) => each !== item));
        if (leaves === "before") {
          remove();
        } else {
          onRemove(remove);
        }
        return await Promise.resolve("done");
      }}
      onOpenChange={(open) => {
        if (!open) {
          setTarget(null);
        }
      }}
      open={item !== null && target === item}
    />
  );
  return (
    <main>
      <Button>Elsewhere</Button>
      <section>
        <h2>Expenses</h2>
        <ul>
          {items.map((item) => (
            <li key={item}>
              <Input aria-label={`Note ${item}`} />
              <Button
                onClick={() => setTarget(item)}
              >{`Delete ${item}`}</Button>
              {owner === "item" ? dialog(item) : null}
            </li>
          ))}
        </ul>
        {owner === "page" ? dialog(target) : null}
      </section>
    </main>
  );
};

const POSITIONS = [
  { initial: ["a", "b", "c"], item: "a", lands: "Delete b" },
  { initial: ["a", "b", "c"], item: "b", lands: "Delete c" },
  { initial: ["a", "b", "c"], item: "c", lands: "Delete b" },
  { initial: ["a"], item: "a", lands: "Expenses" },
] as const;
const KINDS = [
  { kind: "asked once", Ask: AskOnce },
  { kind: "typed name", Ask: AskForName },
];
const OWNERS: readonly Owner[] = ["item", "page"];
const LEAVES: readonly Leaves[] = ["before", "later"];

const LISTS = KINDS.flatMap(({ kind, Ask }) =>
  OWNERS.flatMap((owner) =>
    LEAVES.flatMap((leaves) =>
      POSITIONS.map((position) => ({ ...position, Ask, kind, leaves, owner })),
    ),
  ),
);

describe("an item that is deleted hands the focus on", () => {
  test.each(LISTS)(
    "$kind, dialog of the $owner, item $item of $initial leaves $leaves: $lands",
    async ({ Ask, initial, item, lands, leaves, owner }) => {
      let remove: () => void = () => undefined;
      render(
        <List
          Ask={Ask}
          initial={initial}
          leaves={leaves}
          onRemove={(next) => {
            remove = next;
          }}
          owner={owner}
        />,
      );
      await ask(`Delete ${item}`);
      const focus = spyOn(HTMLElement.prototype, "focus");
      await confirm();
      await dialogGone();
      if (leaves === "later") {
        expect(focused()).toBe(`Delete ${item}`);
        await act(async () => remove());
      }
      expect(page().queryByRole("button", { name: `Delete ${item}` })).toBe(
        null,
      );
      expect(focused()).toBe(lands);
      const landing = focus.mock.contexts.lastIndexOf(document.activeElement);
      expect(focus.mock.calls[landing]?.[0]?.preventScroll).toBe(true);
    },
  );
});

/** One control that stays, or goes as `gone` says. */
const Single = ({
  gone,
  onConfirm,
}: {
  gone?: boolean;
  onConfirm: Confirm;
}) => (
  <main>
    <h1>Profile</h1>
    <Button>Elsewhere</Button>
    {gone === true ? null : (
      <p>
        <DestructiveConfirm
          {...words}
          onConfirm={onConfirm}
          title="Delete it?"
          trigger={<Button>Delete</Button>}
        />
      </p>
    )}
  </main>
);

const done: Confirm = async () => await Promise.resolve("done");

describe("the dialog's own button", () => {
  test("keeps the focus where it stays", async () => {
    render(<Single onConfirm={done} />);
    await ask("Delete");
    await confirm();
    await dialogGone();
    expect(focused()).toBe("Delete");
  });

  test("has the focus again after Cancel", async () => {
    render(<Single onConfirm={done} />);
    await ask("Delete");
    fireEvent.click(button("Cancel"));
    await dialogGone();
    expect(focused()).toBe("Delete");
  });

  test("has it again after Cancel where the press gave it no focus", async () => {
    render(
      <DialogProvider labels={labels}>
        <List
          Ask={AskOnce}
          initial={["a", "b"]}
          leaves="before"
          onRemove={() => undefined}
          owner="page"
        />
      </DialogProvider>,
    );
    fireEvent.pointerDown(button("Delete a"));
    fireEvent.click(button("Delete a"));
    await asked();
    fireEvent.click(button("Cancel"));
    await dialogGone();
    expect(focused()).toBe("Delete a");
  });

  test("goes while the action still runs: the focus goes to the heading", async () => {
    const write = Promise.withResolvers<DestructiveConfirmOutcome>();
    const onConfirm = async () => await write.promise;
    const { rerender } = render(<Single onConfirm={onConfirm} />);
    await ask("Delete");
    await confirm();
    await act(async () => rerender(<Single gone onConfirm={onConfirm} />));
    expect(focused()).toBe("Profile");
    await act(async () => {
      write.resolve("done");
      await write.promise;
    });
    expect(focused()).toBe("Profile");
  });

  test("leaves no trace on a heading once the focus moves on", async () => {
    const { rerender } = render(<Single onConfirm={done} />);
    await ask("Delete");
    await confirm();
    await dialogGone();
    await act(async () => rerender(<Single gone onConfirm={done} />));
    const heading = page().getByRole("heading", { name: "Profile" });
    expect(heading.getAttribute("tabindex")).toBe("-1");
    button("Elsewhere").focus();
    expect(heading.hasAttribute("tabindex")).toBe(false);
  });
});

test("a failed action keeps the dialog and its focus, and Cancel goes back", async () => {
  render(
    <Single
      onConfirm={async () =>
        await Promise.resolve({ type: "failed", message: "It is in use." })
      }
    />,
  );
  await ask("Delete");
  button("Really delete").focus();
  await confirm();
  expect(page().getByRole("alert").textContent).toBe("It is in use.");
  expect(page().getByRole("alertdialog").contains(document.activeElement)).toBe(
    true,
  );
  fireEvent.click(button("Cancel"));
  await dialogGone();
  expect(focused()).toBe("Delete");
});

describe("a focus someone moved stays", () => {
  test("where the page moved it as the item went", async () => {
    const { rerender } = render(<Single onConfirm={done} />);
    const elsewhere = button("Elsewhere");
    await ask("Delete");
    await act(async () => {
      button("Really delete").click();
      rerender(<Single gone onConfirm={done} />);
      elsewhere.focus();
    });
    await dialogGone();
    expect(focused()).toBe("Elsewhere");
  });

  test("where the person moved it before the item went", async () => {
    const { rerender } = render(<Single onConfirm={done} />);
    await ask("Delete");
    await confirm();
    await dialogGone();
    button("Elsewhere").focus();
    await act(async () => rerender(<Single gone onConfirm={done} />));
    expect(focused()).toBe("Elsewhere");
  });

  test("where the person pressed beside everything", async () => {
    const { rerender } = render(<Single onConfirm={done} />);
    await ask("Delete");
    await confirm();
    await dialogGone();
    fireEvent.pointerDown(document.body);
    button("Delete").blur();
    await act(async () => rerender(<Single gone onConfirm={done} />));
    expect(focused()).toBe("nothing");
  });
});

test("nothing is watched any more once the focus has moved on", async () => {
  const observed = spyOn(MutationObserver.prototype, "observe");
  const released = spyOn(MutationObserver.prototype, "disconnect");
  render(<Single onConfirm={done} />);
  await ask("Delete");
  await confirm();
  await dialogGone();
  // The test library watches the document too, and is done with it by now.
  const watching = () =>
    observed.mock.contexts.filter(
      (observer, index) =>
        observed.mock.calls[index]?.[0] === document &&
        !released.mock.contexts.includes(observer),
    ).length;
  expect(watching()).toBe(1);
  await act(async () => button("Elsewhere").focus());
  expect(watching()).toBe(0);
});

const WithMenu = () => {
  const [items, setItems] = useState(["a", "b"]);
  const [target, setTarget] = useState<string | null>(null);
  return (
    <ul>
      {items.map((item) => (
        <li key={item}>
          <Menu>
            <MenuTrigger render={<Button>{`Actions ${item}`}</Button>} />
            <MenuPopup>
              <MenuItem onClick={() => setTarget(item)}>Delete</MenuItem>
            </MenuPopup>
          </Menu>
        </li>
      ))}
      {target === null ? null : (
        <AskOnce
          onConfirm={async () => {
            setItems((current) => current.filter((item) => item !== target));
            return await Promise.resolve("done");
          }}
          onOpenChange={() => setTarget(null)}
          open
        />
      )}
    </ul>
  );
};

describe("a dialog opened from a menu", () => {
  const openFromMenu = async () => {
    render(
      <DialogProvider labels={labels}>
        <WithMenu />
      </DialogProvider>,
    );
    button("Actions a").focus();
    fireEvent.click(button("Actions a"));
    const item = await page().findByRole("menuitem", { name: "Delete" });
    item.focus();
    fireEvent.click(item);
    await asked();
  };

  test("lands beside the item whose menu it was", async () => {
    await openFromMenu();
    await confirm();
    await dialogGone();
    expect(focused()).toBe("Actions b");
  });

  test("gives the focus back to the menu's button on Cancel", async () => {
    await openFromMenu();
    fireEvent.click(button("Cancel"));
    await dialogGone();
    expect(focused()).toBe("Actions a");
  });
});

/** An action in a popover, which closes as it asks. */
const WithPopover = () => {
  const [shown, setShown] = useState(false);
  const [asking, setAsking] = useState(false);
  return (
    <main>
      <h1>Page</h1>
      <Popover onOpenChange={setShown} open={shown}>
        <PopoverTrigger render={<Button>Address</Button>} />
        <PopoverPanel>
          <Button
            onClick={() => {
              setShown(false);
              setAsking(true);
            }}
          >
            Revoke
          </Button>
        </PopoverPanel>
      </Popover>
      <AskOnce onConfirm={done} onOpenChange={setAsking} open={asking} />
    </main>
  );
};

test.each(["Cancel", "Really delete"])(
  "a dialog opened from a popover that closed goes back to its button: %s",
  async (answer) => {
    render(
      <DialogProvider labels={labels}>
        <WithPopover />
      </DialogProvider>,
    );
    button("Address").focus();
    fireEvent.click(button("Address"));
    const revoke = await page().findByRole("button", { name: "Revoke" });
    revoke.focus();
    fireEvent.click(revoke);
    await asked();
    await waitFor(() => expect(revoke.isConnected).toBe(false));
    await act(async () => button(answer).click());
    await dialogGone();
    expect(focused()).toBe("Address");
  },
);

test("the other button of a row takes the focus of the one that went", async () => {
  const Logo = () => {
    const [hasLogo, setHasLogo] = useState(true);
    return (
      <main>
        <h1>Page</h1>
        <div>
          {hasLogo ? (
            <DestructiveConfirm
              {...words}
              onConfirm={async () => {
                setHasLogo(false);
                return await Promise.resolve("done");
              }}
              title="Delete it?"
              trigger={<Button>Remove logo</Button>}
            />
          ) : null}
          <Button>Upload logo</Button>
        </div>
      </main>
    );
  };
  render(<Logo />);
  await ask("Remove logo");
  await confirm();
  await dialogGone();
  expect(focused()).toBe("Upload logo");
});

test("a control that changes something at once comes last in a neighbour", async () => {
  const Codes = () => {
    const [codes, setCodes] = useState(["a", "b"]);
    return (
      <ul>
        {codes.map((code) => (
          <li key={code}>
            <input aria-label={`Active ${code}`} type="checkbox" />
            <DestructiveConfirm
              {...words}
              onConfirm={async () => {
                setCodes((current) => current.filter((each) => each !== code));
                return await Promise.resolve("done");
              }}
              title="Delete it?"
              trigger={<Button>{`Delete ${code}`}</Button>}
            />
          </li>
        ))}
      </ul>
    );
  };
  render(<Codes />);
  await ask("Delete a");
  await confirm();
  await dialogGone();
  expect(focused()).toBe("Delete b");
});

/** An item's view that gives way to another view, as after its deletion. */
const Replaced = ({ next }: { next: ReactNode }) => {
  const [deleted, setDeleted] = useState(false);
  return (
    <main>
      <h1>Page</h1>
      {deleted ? (
        next
      ) : (
        <div>
          <DestructiveConfirm
            {...words}
            onConfirm={async () => {
              setDeleted(true);
              return await Promise.resolve("done");
            }}
            title="Delete it?"
            trigger={<Button>Delete</Button>}
          />
        </div>
      )}
    </main>
  );
};

test.each([
  {
    what: "its heading",
    next: (
      <section>
        <Button>Add</Button>
        <h2>No expenses yet</h2>
      </section>
    ),
    lands: "No expenses yet",
  },
  {
    what: "its name",
    next: (
      <ul aria-label="Expenses">
        <li>Other</li>
      </ul>
    ),
    lands: "Expenses",
  },
  { what: "its control", next: <Button>Upload</Button>, lands: "Upload" },
  {
    what: "the heading above, never a text field",
    next: <Input aria-label="Name" />,
    lands: "Page",
  },
  {
    what: "the heading above, never a heading in an editor",
    next: (
      <div contentEditable suppressContentEditableWarning>
        <h2>Draft</h2>
      </div>
    ),
    lands: "Page",
  },
  {
    what: "the heading above, never a disabled button",
    next: (
      <button disabled type="button">
        Upload
      </button>
    ),
    lands: "Page",
  },
])("what replaces the item takes the focus: $what", async ({ lands, next }) => {
  render(<Replaced next={next} />);
  await ask("Delete");
  await confirm();
  await dialogGone();
  expect(focused()).toBe(lands);
});
