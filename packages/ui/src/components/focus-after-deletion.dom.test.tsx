import { Fragment, StrictMode, useState } from "react";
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
const {
  AlertDialog,
  AlertDialogClose,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
  useFocusAfterDialog,
} = await import("./alert-dialog");
const { Button } = await import("./button");
const { DestructiveConfirm, DestructiveConfirmDialog } =
  await import("./destructive-confirm-dialog");
const { Dialog, DialogPopup, DialogTitle, DialogTrigger } =
  await import("./dialog");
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
  if (activeElement === body) {
    return "nothing";
  }
  const name =
    activeElement?.getAttribute("aria-label") ?? activeElement?.textContent;
  return activeElement?.matches("li") === true ? `row: ${name ?? ""}` : name;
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
  { initial: ["a", "b", "c"], item: "a", lands: "row: Delete b" },
  { initial: ["a", "b", "c"], item: "b", lands: "row: Delete c" },
  { initial: ["a", "b", "c"], item: "c", lands: "row: Delete b" },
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

  test("where the page moved it, also once that is gone again", async () => {
    const { rerender } = render(<Single onConfirm={done} />);
    await ask("Delete");
    await confirm();
    await dialogGone();
    expect(focused()).toBe("Delete");
    await act(async () => {
      const passing = document.createElement("button");
      document.body.append(passing);
      passing.focus();
      passing.remove();
    });
    await act(async () => rerender(<Single gone onConfirm={done} />));
    expect(focused()).toBe("nothing");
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

describe("the page is watched", () => {
  /** What watches the page now; what the test library used is released. */
  const follow = () => {
    const observed = spyOn(MutationObserver.prototype, "observe");
    const released = spyOn(MutationObserver.prototype, "disconnect");
    return () =>
      observed.mock.calls.filter(([target], index) => {
        const observer = observed.mock.contexts[index];
        const lastRelease = released.mock.contexts.lastIndexOf(observer);
        return (
          target === document &&
          (lastRelease === -1 ||
            (released.mock.invocationCallOrder[lastRelease] ?? 0) <
              (observed.mock.invocationCallOrder[index] ?? 0))
        );
      });
  };

  test("only above the opener, until the focus moves on", async () => {
    const watching = follow();
    render(<Single onConfirm={done} />);
    await ask("Delete");
    await confirm();
    await dialogGone();
    expect(watching()).toEqual([[document, { childList: true }]]);
    await act(async () => button("Elsewhere").focus());
    expect(watching()).toEqual([]);
  });

  test("until a press", async () => {
    const watching = follow();
    render(<Single onConfirm={done} />);
    await ask("Delete");
    await confirm();
    await dialogGone();
    fireEvent.pointerDown(document.body);
    expect(watching()).toEqual([]);
  });

  test("until the opener went, and a later loss of the focus is left alone", async () => {
    const watching = follow();
    const { rerender } = render(<Single onConfirm={done} />);
    await ask("Delete");
    await confirm();
    await dialogGone();
    await act(async () => rerender(<Single gone onConfirm={done} />));
    expect(focused()).toBe("Profile");
    expect(watching()).toEqual([]);
    await act(async () =>
      rerender(
        <main>
          <h1 key="next">Next page</h1>
        </main>,
      ),
    );
    expect(focused()).toBe("nothing");
  });

  test("until Back, and the page it leads to keeps its own focus", async () => {
    const watching = follow();
    const { rerender } = render(<Single onConfirm={done} />);
    await ask("Delete");
    const answer = button("Really delete");
    answer.focus();
    fireEvent.keyDown(answer, { key: "Enter" });
    await confirm();
    await dialogGone();
    expect(focused()).toBe("Delete");
    fireEvent.popState(window);
    await act(async () =>
      rerender(
        <main>
          <h1 key="other">Other page</h1>
        </main>,
      ),
    );
    expect(focused()).toBe("nothing");
    expect(watching()).toEqual([]);
  });

  test("not at all once the item went before its dialog", async () => {
    const watching = follow();
    render(
      <List
        Ask={AskOnce}
        initial={["a", "b"]}
        leaves="before"
        onRemove={() => undefined}
        owner="page"
      />,
    );
    await ask("Delete a");
    await confirm();
    await dialogGone();
    expect(watching()).toEqual([]);
  });

  test("not at all after Cancel", async () => {
    const watching = follow();
    render(<Single onConfirm={done} />);
    await ask("Delete");
    fireEvent.click(button("Cancel"));
    await dialogGone();
    expect(watching()).toEqual([]);
  });
});

/** Closing popups stay on the page until `end`, as while they fade out. */
const fading = () => {
  const faded = Promise.withResolvers<"faded">();
  const before = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "getAnimations",
  );
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value(this: Element) {
      return this.matches("[data-ending-style]")
        ? [{ finished: faded.promise, pending: false, playState: "running" }]
        : [];
    },
  });
  return {
    end: () => faded.resolve("faded"),
    restore: () => {
      if (before === undefined) {
        Reflect.deleteProperty(Element.prototype, "getAnimations");
      } else {
        Object.defineProperty(Element.prototype, "getAnimations", before);
      }
    },
  };
};

test.each([
  // A key that answered for the first item says nothing about this one.
  {
    answer: "Cancel",
    leaves: "later",
    lands: "Delete c",
    how: { preventScroll: true },
  },
  {
    answer: "Really delete",
    leaves: "before",
    lands: "row: Delete d",
    how: { focusVisible: true, preventScroll: true },
  },
] as const)(
  "a dialog asked for another item while it fades out belongs to that item: $answer",
  async ({ answer, how, lands, leaves }) => {
    const fade = fading();
    try {
      render(
        <DialogProvider labels={labels}>
          <List
            Ask={AskOnce}
            initial={["a", "b", "c", "d"]}
            leaves={leaves}
            onRemove={() => undefined}
            owner="page"
          />
        </DialogProvider>,
      );
      await ask("Delete a");
      const popup = page().getByRole("alertdialog");
      // The first answer came by key.
      const answered = button("Really delete");
      const matches = answered.matches.bind(answered);
      Object.defineProperty(answered, "matches", {
        configurable: true,
        value: (selector: string) =>
          selector === ":focus-visible" || matches(selector),
      });
      answered.focus();
      await confirm();
      Reflect.deleteProperty(answered, "matches");
      await waitFor(() =>
        expect(popup.matches("[data-ending-style]")).toBe(true),
      );
      // The closing dialog still hides the page from assistive technology.
      const other = page().getByRole("button", {
        hidden: true,
        name: "Delete c",
      });
      fireEvent.pointerDown(other);
      other.focus();
      fireEvent.click(other);
      await asked();
      expect(page().getByRole("alertdialog") === popup).toBe(true);
      const focus = spyOn(HTMLElement.prototype, "focus");
      await act(async () => button(answer).click());
      await act(async () => fade.end());
      await dialogGone();
      expect(focused()).toBe(lands);
      const landing = focus.mock.contexts.lastIndexOf(document.activeElement);
      expect(focus.mock.calls[landing]?.[0]).toEqual(how);
    } finally {
      fade.restore();
    }
  },
);

/** A dialog of one's own that stays mounted and is told what opened it. */
const OwnDialog = ({
  onOpenChange,
  open,
  opener,
}: {
  onOpenChange: (open: boolean) => void;
  open: boolean;
  opener: Element | null;
}) => {
  const { popupProps, remember } = useFocusAfterDialog({
    isOpen: open,
    opener,
  });
  return (
    <AlertDialog onOpenChange={onOpenChange} open={open}>
      <AlertDialogPopup {...popupProps}>
        <AlertDialogTitle>Delete it?</AlertDialogTitle>
        <AlertDialogClose>Cancel</AlertDialogClose>
        <Button onClick={remember}>Really delete</Button>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

describe("each opening has its own opener", () => {
  const OwnList = ({
    items,
    open,
    opener,
  }: {
    items: readonly string[];
    open: boolean;
    opener: Element | null;
  }) => (
    <main>
      <h1>Page</h1>
      <ul>
        {items.map((item) => (
          <li key={item}>
            <Button>{`Delete ${item}`}</Button>
          </li>
        ))}
      </ul>
      <OwnDialog onOpenChange={() => undefined} open={open} opener={opener} />
    </main>
  );

  test("an opening that names none is not led back to an earlier one", async () => {
    const items = ["a", "b"];
    const { rerender } = render(
      <OwnList items={items} open={false} opener={null} />,
    );
    const first = button("Delete a");
    first.focus();
    rerender(<OwnList items={items} open opener={first} />);
    await asked();
    rerender(<OwnList items={items} open={false} opener={null} />);
    await dialogGone();
    expect(focused()).toBe("Delete a");

    button("Delete b").focus();
    rerender(<OwnList items={items} open opener={null} />);
    await asked();
    rerender(<OwnList items={items} open={false} opener={null} />);
    await dialogGone();
    expect(focused()).toBe("Delete b");
  });

  test.each(["none", "another"] as const)(
    "the opening keeps its opener when the caller names %s meanwhile",
    async (named) => {
      const items = ["a", "b", "c", "d"];
      const { rerender } = render(
        <OwnList items={items} open={false} opener={null} />,
      );
      const opener = button("Delete b");
      const meanwhile = named === "none" ? null : button("Delete d");
      opener.focus();
      rerender(<OwnList items={items} open opener={opener} />);
      await asked();
      await confirm();
      rerender(<OwnList items={items} open opener={meanwhile} />);
      rerender(<OwnList items={items} open={false} opener={meanwhile} />);
      await dialogGone();
      expect(focused()).toBe("Delete b");
      await act(async () =>
        rerender(
          <OwnList items={["a", "c", "d"]} open={false} opener={meanwhile} />,
        ),
      );
      expect(focused()).toBe("row: Delete c");
    },
  );

  test("a trigger that went is not the opener of a later opening", async () => {
    const Asked = ({ open, own }: { open: boolean; own: boolean }) => {
      const { popupProps, setTrigger } = useFocusAfterDialog({ isOpen: open });
      return (
        <main>
          <h1>Page</h1>
          <Button>Elsewhere</Button>
          <AlertDialog open={open}>
            {own ? (
              <AlertDialogTrigger
                nativeButton
                ref={setTrigger}
                render={<Button>Delete</Button>}
              />
            ) : null}
            <AlertDialogPopup {...popupProps}>
              <AlertDialogTitle>Delete it?</AlertDialogTitle>
              <AlertDialogClose>Cancel</AlertDialogClose>
            </AlertDialogPopup>
          </AlertDialog>
        </main>
      );
    };
    const { rerender } = render(<Asked open={false} own />);
    rerender(<Asked open={false} own={false} />);
    button("Elsewhere").focus();
    rerender(<Asked open own={false} />);
    await asked();
    rerender(<Asked open={false} own={false} />);
    await dialogGone();
    expect(focused()).toBe("Elsewhere");
  });
});

test.each(LEAVES)(
  "strict mode changes nothing: the item leaves %s",
  async (leaves) => {
    let remove: () => void = () => undefined;
    render(
      <StrictMode>
        <DialogProvider labels={labels}>
          <List
            Ask={AskOnce}
            initial={["a", "b"]}
            leaves={leaves}
            onRemove={(next) => {
              remove = next;
            }}
            owner="item"
          />
        </DialogProvider>
      </StrictMode>,
    );
    await ask("Delete a");
    await confirm();
    await dialogGone();
    await act(async () => remove());
    expect(focused()).toBe("row: Delete b");
  },
);

/** Who renders the question asked from a dialog: its content, or the page. */
const ASKED_BY = ["dialog", "page"] as const;
const OPENED_FROM = ["button", "menu"] as const;

/** A dialog about one item, closed together with the question about it. */
const Nested = ({
  askedBy,
  closes,
  from,
}: {
  askedBy: (typeof ASKED_BY)[number];
  closes: boolean;
  from: (typeof OPENED_FROM)[number];
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [hasCode, setHasCode] = useState(true);
  const question = (
    <AskOnce
      onConfirm={async () => {
        setHasCode(false);
        if (closes) {
          setIsOpen(false);
        }
        return await Promise.resolve("done");
      }}
      onOpenChange={setAsking}
      open={asking}
    />
  );
  return (
    <main>
      <h1>Page</h1>
      <Dialog onOpenChange={setIsOpen} open={isOpen}>
        <DialogTrigger render={<Button>Codes</Button>} />
        <DialogPopup>
          <DialogTitle>Billing codes</DialogTitle>
          {hasCode && from === "button" ? (
            <Button onClick={() => setAsking(true)}>Delete code</Button>
          ) : null}
          {hasCode && from === "menu" ? (
            <Menu>
              <MenuTrigger render={<Button>Actions</Button>} />
              <MenuPopup>
                <MenuItem onClick={() => setAsking(true)}>Delete code</MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
          {askedBy === "dialog" ? question : null}
        </DialogPopup>
      </Dialog>
      {askedBy === "page" ? question : null}
    </main>
  );
};

const NESTED = ASKED_BY.flatMap((askedBy) =>
  OPENED_FROM.flatMap((from) =>
    [
      { answer: "Cancel", closes: false },
      { answer: "Really delete", closes: false },
      { answer: "Really delete", closes: true },
    ].flatMap((end) =>
      [true, false].map((fades) => ({ ...end, askedBy, fades, from })),
    ),
  ),
);

test.each(NESTED)(
  "a question in a dialog: by the $askedBy, from a $from, $answer, closes the dialog too: $closes, fades: $fades",
  async ({ answer, askedBy, closes, fades, from }) => {
    const fade = fades ? fading() : null;
    try {
      render(
        <DialogProvider labels={labels}>
          <Nested askedBy={askedBy} closes={closes} from={from} />
        </DialogProvider>,
      );
      button("Codes").focus();
      fireEvent.click(button("Codes"));
      await page().findByRole("dialog");
      if (from === "menu") {
        button("Actions").focus();
        fireEvent.click(button("Actions"));
        const item = await page().findByRole("menuitem");
        item.focus();
        fireEvent.click(item);
      } else {
        button("Delete code").focus();
        fireEvent.click(button("Delete code"));
      }
      await asked();
      await act(async () => button(answer).click());
      await act(async () => fade?.end());
      await dialogGone();
      if (closes) {
        await waitFor(() =>
          expect(page().queryByRole("dialog") === null).toBe(true),
        );
        expect(focused()).toBe("Codes");
        return;
      }
      if (answer === "Cancel") {
        expect(focused()).toBe(from === "menu" ? "Actions" : "Delete code");
        return;
      }
      expect(focused()).toBe("Billing codes");
    } finally {
      fade?.restore();
    }
  },
);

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

test("dialogs the page opened over each other lead back to the page's button", async () => {
  const Stack = () => {
    const [depth, setDepth] = useState(0);
    return (
      <main>
        <h1>Page</h1>
        <Button onClick={() => setDepth(1)}>Tables</Button>
        <Dialog onOpenChange={() => setDepth(0)} open={depth > 0}>
          <DialogPopup>
            <DialogTitle>Rate tables</DialogTitle>
            <Button onClick={() => setDepth(2)}>Rates</Button>
          </DialogPopup>
        </Dialog>
        <Dialog onOpenChange={() => setDepth(1)} open={depth > 1}>
          <DialogPopup>
            <DialogTitle>Rates</DialogTitle>
            <Button onClick={() => setDepth(3)}>Delete table</Button>
          </DialogPopup>
        </Dialog>
        <AskOnce
          onConfirm={async () => {
            setDepth(0);
            return await Promise.resolve("done");
          }}
          onOpenChange={() => setDepth((current) => (current === 3 ? 2 : 0))}
          open={depth === 3}
        />
      </main>
    );
  };
  render(
    <DialogProvider labels={labels}>
      <Stack />
    </DialogProvider>,
  );
  for (const name of ["Tables", "Rates", "Delete table"]) {
    const opener = await page().findByRole("button", { name });
    opener.focus();
    fireEvent.click(opener);
  }
  await asked();
  await confirm();
  await dialogGone();
  await waitFor(() => expect(page().queryByRole("dialog") === null).toBe(true));
  expect(focused()).toBe("Tables");
});

/** What stands in an item, or beside the button that went. */
const CONTROLS = [
  { what: "a link", control: <a href="#b">Open b</a>, lands: "Open b" },
  {
    what: "a button that opens something",
    control: (
      <button aria-haspopup="menu" type="button">
        Actions b
      </button>
    ),
    lands: "Actions b",
  },
  {
    what: "a button that shows something",
    control: (
      <button aria-expanded="false" type="button">
        Notes b
      </button>
    ),
    lands: "Notes b",
  },
  { what: "a plain button", control: <Button>Remove b</Button> },
  { what: "a checkbox", control: <input type="checkbox" /> },
  { what: "a radio", control: <input type="radio" /> },
  { what: "a select", control: <select /> },
  {
    what: "a switch",
    control: <button aria-checked="false" role="switch" type="button" />,
  },
  {
    what: "a select's button",
    control: (
      <button
        aria-controls="choices"
        aria-expanded="false"
        aria-haspopup="listbox"
        role="combobox"
        type="button"
      />
    ),
  },
];

/** `a` and `b`; `a` goes, and `b` holds nothing but `control`. */
const Pair = ({
  as: Item,
  control,
}: {
  as: "button-row" | "li";
  control: ReactNode;
}) => {
  const [isThere, setIsThere] = useState(true);
  const first = isThere ? (
    <DestructiveConfirm
      {...words}
      onConfirm={async () => {
        setIsThere(false);
        return await Promise.resolve("done");
      }}
      title="Delete it?"
      trigger={<Button>Delete a</Button>}
    />
  ) : null;
  return (
    <main>
      <h1>Page</h1>
      {Item === "li" ? (
        <ul>
          {isThere ? <li>{first}</li> : null}
          <li aria-label="b">{control}</li>
        </ul>
      ) : (
        <p>
          {first}
          {control}
        </p>
      )}
    </main>
  );
};

describe("the next Enter or Space changes nothing", () => {
  test.each(CONTROLS)("the next item holds $what", async (row) => {
    render(<Pair as="li" control={row.control} />);
    await ask("Delete a");
    await confirm();
    await dialogGone();
    expect(focused()).toBe(row.lands ?? "row: b");
  });

  test.each(CONTROLS)("beside it stands $what", async (row) => {
    render(<Pair as="button-row" control={row.control} />);
    await ask("Delete a");
    await confirm();
    await dialogGone();
    expect(focused()).toBe(row.lands ?? "Page");
  });

  test("the next item answers to keys itself", async () => {
    const Rows = () => {
      const [isThere, setIsThere] = useState(true);
      return (
        <main>
          <h1>Page</h1>
          <div aria-label="Codes" role="listbox">
            {isThere ? (
              <div aria-selected={false} role="option" tabIndex={-1}>
                <DestructiveConfirm
                  {...words}
                  onConfirm={async () => {
                    setIsThere(false);
                    return await Promise.resolve("done");
                  }}
                  title="Delete it?"
                  trigger={<Button>Delete a</Button>}
                />
              </div>
            ) : null}
            <div aria-selected={false} role="option" tabIndex={0}>
              b
            </div>
          </div>
        </main>
      );
    };
    render(<Rows />);
    await ask("Delete a");
    await confirm();
    await dialogGone();
    expect(focused()).toBe("Page");
  });
});

/** Fields that stand side by side, each deleted by a key pressed in it. */
const FIELDS: { what: string; field: (name: string) => ReactNode }[] = [
  {
    what: "a text field",
    field: (name) => <input aria-label={name} dir="ltr" />,
  },
  {
    what: "a text area",
    field: (name) => <textarea aria-label={name} dir="ltr" />,
  },
  {
    what: "a checkbox",
    field: (name) => <input aria-label={name} type="checkbox" />,
  },
  {
    what: "a radio",
    field: (name) => <input aria-label={name} type="radio" />,
  },
  { what: "a select", field: (name) => <select aria-label={name} /> },
  {
    what: "an editor",
    field: (name) => (
      <div
        aria-label={name}
        contentEditable
        role="textbox"
        suppressContentEditableWarning
        tabIndex={0}
      />
    ),
  },
];

test.each(FIELDS)(
  "$what that goes does not hand the focus to the next one",
  async ({ field }) => {
    const Fields = () => {
      const [items, setItems] = useState(["a", "b"]);
      const [asking, setAsking] = useState(false);
      return (
        <main>
          <h1>Page</h1>
          <div
            onKeyDown={({ key }) => {
              if (key === "Delete") {
                setAsking(true);
              }
            }}
            role="presentation"
          >
            {items.map((item) => (
              <Fragment key={item}>{field(item)}</Fragment>
            ))}
          </div>
          <AskOnce
            onConfirm={async () => {
              setItems(["b"]);
              return await Promise.resolve("done");
            }}
            onOpenChange={setAsking}
            open={asking}
          />
        </main>
      );
    };
    render(<Fields />);
    const first = page().getByLabelText("a");
    first.focus();
    fireEvent.keyDown(first, { key: "Delete" });
    await asked();
    await confirm();
    await dialogGone();
    expect(page().queryByLabelText("a")).toBe(null);
    expect(focused()).toBe("Page");
  },
);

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
    what: "itself, a heading",
    next: <h2>No expenses yet</h2>,
    lands: "No expenses yet",
  },
  {
    what: "its shown heading, never a hidden one",
    next: (
      <section>
        <h2 aria-hidden="true">Loading</h2>
        <h2>No expenses yet</h2>
      </section>
    ),
    lands: "No expenses yet",
  },
  {
    what: "the heading above, never a hidden list",
    next: (
      <ul aria-hidden="true" aria-label="Expenses">
        <li>Other</li>
      </ul>
    ),
    lands: "Page",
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
  { what: "its link", next: <a href="#all">All</a>, lands: "All" },
  {
    what: "the heading above, never a button that may act at once",
    next: <Button>Upload</Button>,
    lands: "Page",
  },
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
