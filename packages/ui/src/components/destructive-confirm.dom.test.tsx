import { useState } from "react";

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

import { isDisabledControl } from "../testing/disabled-control";
import type { DestructiveConfirmOutcome } from "./destructive-confirm-dialog";
import type { DialogCopyProps } from "./dialog-context";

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
const { stellaToast } = await import("./toast");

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
const isOpen = () => page().queryByRole("alertdialog") !== null;

const refused = (message: string) => ({ type: "failed", message }) as const;

const openDialog = async (
  onConfirm: () => Promise<DestructiveConfirmOutcome>,
) => {
  render(
    <DestructiveConfirm
      cancelLabel="Cancel"
      confirmLabel="Delete rate table"
      description="Its 3 rates go with it."
      describeFailure={() => "Not deleted. Try again."}
      onConfirm={onConfirm}
      title="Delete Standard 2026?"
      trigger={<Button>Open</Button>}
    />,
  );
  fireEvent.click(button("Open"));
  await page().findByRole("alertdialog", { name: "Delete Standard 2026?" });
};

describe("DestructiveConfirm", () => {
  test("runs nothing when cancelled", async () => {
    const onConfirm = mock(async () => "done" as const);
    await openDialog(onConfirm);
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  test("stops listening to the window once it is closed", async () => {
    const added = spyOn(window, "addEventListener");
    const removed = spyOn(window, "removeEventListener");
    const listeners = () => {
      const left = new Set(
        added.mock.calls.flatMap(([type, listener]) =>
          type === "resize" ? [listener] : [],
        ),
      );
      for (const [, listener] of removed.mock.calls) {
        left.delete(listener);
      }
      return left.size;
    };
    await openDialog(async () => await Promise.resolve("done" as const));
    expect(listeners()).toBeGreaterThan(0);
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(listeners()).toBe(0);
  });

  test("runs once for two presses, and closes only when it settles", async () => {
    const write = Promise.withResolvers<DestructiveConfirmOutcome>();
    const onConfirm = mock(async () => await write.promise);
    await openDialog(onConfirm);
    const confirm = button("Delete rate table");
    act(() => {
      confirm.click();
      confirm.click();
    });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(isOpen()).toBe(true);
    await act(async () => {
      write.resolve("done");
      await write.promise;
    });
    await waitFor(() => expect(isOpen()).toBe(false));
  });

  test("keeps a failure on screen and can run again", async () => {
    const onConfirm = mock(async () => "done" as const);
    onConfirm.mockImplementationOnce(async () => {
      throw new TypeError("refused");
    });
    await openDialog(onConfirm);
    fireEvent.click(button("Delete rate table"));
    const alert = await page().findByRole("alert");
    expect(alert.textContent).toBe("Not deleted. Try again.");
    expect(isOpen()).toBe(true);
    fireEvent.click(button("Delete rate table"));
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  test("shows a failure the action reports without throwing", async () => {
    await openDialog(async () => refused("It is in use."));
    fireEvent.click(button("Delete rate table"));
    const alert = await page().findByRole("alert");
    expect(alert.textContent).toBe("It is in use.");
    expect(isOpen()).toBe(true);
  });

  test("stays open without its own message when the caller shows why", async () => {
    await openDialog(async () => "keep-open");
    await act(async () => {
      button("Delete rate table").click();
    });
    expect(isOpen()).toBe(true);
    expect(page().queryByRole("alert")).toBeNull();
  });

  test("one item's late failure is said in a toast, never to the next item", async () => {
    const toast = spyOn(stellaToast, "add").mockReturnValue("toast");
    const first = Promise.withResolvers<DestructiveConfirmOutcome>();
    const second = mock(async () => refused("Second."));
    const dialog = (item: "first" | "second" | null) => (
      <DestructiveConfirm
        cancelLabel="Cancel"
        confirmLabel="Delete rate"
        description="This cannot be undone."
        describeFailure={() => "Not deleted. Try again."}
        onConfirm={item === "second" ? second : async () => await first.promise}
        onOpenChange={() => undefined}
        open={item !== null}
        title={`Delete ${item ?? "nothing"}?`}
      />
    );
    const { rerender } = render(dialog("first"));
    fireEvent.click(button("Delete rate"));
    rerender(dialog(null));
    rerender(dialog("second"));
    await act(async () => {
      first.resolve(refused("First."));
      await first.promise;
    });
    expect(page().queryByRole("alert") === null).toBe(true);
    expect(toast.mock.calls).toEqual([[{ title: "First.", type: "error" }]]);

    fireEvent.click(button("Delete rate"));
    await page().findByRole("alert");
    expect(second).toHaveBeenCalledTimes(1);

    rerender(dialog(null));
    rerender(dialog("first"));
    expect(page().queryByRole("alert") === null).toBe(true);
  });
});

type ControlledProps = {
  onConfirm: () => Promise<DestructiveConfirmOutcome>;
};
const Controlled = ({ onConfirm }: ControlledProps) => {
  const [open, setOpen] = useState(true);
  return (
    <DestructiveConfirm
      alternative={{ label: "Keep history", onConfirm }}
      cancelLabel="Cancel"
      confirmLabel="Delete matter"
      describeFailure={() => "Not deleted."}
      description="Its documents go with it."
      onConfirm={onConfirm}
      onOpenChange={setOpen}
      open={open}
      title="Delete matter?"
    />
  );
};
const Typed = ({
  onConfirm,
  confirmation = "Example matter",
}: ControlledProps & { confirmation?: string }) => {
  const [open, setOpen] = useState(true);
  return (
    <DestructiveConfirmDialog
      cancelLabel="Cancel"
      confirmation={confirmation}
      confirmLabel="Delete matter"
      describeFailure={() => "Not deleted."}
      description="Its documents go with it."
      inputLabel={`Type “${confirmation}”`}
      onConfirm={onConfirm}
      onOpenChange={setOpen}
      open={open}
      phrase="in-label"
      title="Delete matter?"
    />
  );
};

test.each([
  { confirmation: "Example matter", value: "\u2068Example matter\u2069" },
  { confirmation: "\u2068Example matter\u2069", value: "Example matter" },
])(
  "the field and Delete agree on a copied name ($value)",
  async ({ confirmation, value }) => {
    const onConfirm = mock(async () => "done" as const);
    render(<Typed confirmation={confirmation} onConfirm={onConfirm} />);
    const field = await page().findByRole("textbox");
    fireEvent.change(field, { target: { value } });
    expect(isDisabledControl(button("Delete matter"))).toBe(false);
    expect(field.hasAttribute("aria-invalid")).toBe(false);
    expect(field.closest("[data-confirmed]")).not.toBeNull();
    fireEvent.click(button("Delete matter"));
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  },
);

test.each([
  { confirmation: "Example matter", value: "Other matter" },
  { confirmation: "Example matter", value: "Example" },
  { confirmation: "Example matter with annexes", value: "Example matter" },
  { confirmation: "Example matter", value: "example matter" },
  { confirmation: "Example matter", value: "Example matter " },
  { confirmation: "Example matter", value: "Example  matter" },
  { confirmation: "Example matter", value: "\u2068\u2069" },
  { confirmation: "Example matter", value: "" },
  { confirmation: "\u2068\u2069", value: "" },
  { confirmation: "\u2068\u2069", value: "\u2068\u2069" },
  { confirmation: "", value: "" },
])(
  "an empty or different name cannot confirm '$confirmation' with '$value'",
  async ({ confirmation, value }) => {
    const onConfirm = mock(async () => "done" as const);
    render(<Typed confirmation={confirmation} onConfirm={onConfirm} />);
    const field = await page().findByRole("textbox");
    fireEvent.change(field, { target: { value } });
    expect(isDisabledControl(button("Delete matter"))).toBe(true);
    expect(field.closest("[data-confirmed]")).toBeNull();
    fireEvent.click(button("Delete matter"));
    expect(onConfirm).not.toHaveBeenCalled();
  },
);

/** Every way out of a dialog that a person has. */
const tryToLeave = () => {
  fireEvent.keyDown(document.body, { key: "Escape" });
  fireEvent.keyDown(page().getByRole("alertdialog"), { key: "Escape" });
  fireEvent.click(button("Cancel"));
  const outside = document.querySelector('[data-slot="alert-dialog-backdrop"]');
  for (const target of [outside ?? document.body, document.body]) {
    fireEvent.pointerDown(target);
    fireEvent.mouseDown(target);
    fireEvent.pointerUp(target);
    fireEvent.click(target);
  }
};

describe.each([
  { name: "DestructiveConfirm", Dialog: Controlled },
  { name: "DestructiveConfirmDialog", Dialog: Typed },
])("$name while its action runs", ({ Dialog }) => {
  test("cannot be left or started again, and can be left afterwards", async () => {
    const write = Promise.withResolvers<DestructiveConfirmOutcome>();
    const onConfirm = mock(async () => await write.promise);
    render(<Dialog onConfirm={onConfirm} />);
    const typed = page().queryByRole("textbox");
    if (typed !== null) {
      fireEvent.change(typed, { target: { value: "Example matter" } });
    }
    fireEvent.click(button("Delete matter"));
    await waitFor(() =>
      expect(button("Cancel")).toHaveProperty("disabled", true),
    );

    tryToLeave();
    expect(isOpen()).toBe(true);
    fireEvent.click(page().getByRole("button", { name: /Delete matter/u }));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    await act(async () => {
      write.resolve(refused("It is in use."));
      await write.promise;
    });
    expect(page().getByRole("alert").textContent).toBe("It is in use.");
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("the other way on", () => {
  test("runs under the same rule and says its own failure", async () => {
    const write = Promise.withResolvers<DestructiveConfirmOutcome>();
    const onConfirm = mock(async () => await write.promise);
    render(<Controlled onConfirm={onConfirm} />);
    fireEvent.click(button("Keep history"));
    tryToLeave();
    fireEvent.click(button("Delete matter"));
    expect(isOpen()).toBe(true);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await act(async () => {
      write.resolve(refused("It is in use."));
      await write.promise;
    });
    expect(page().getByRole("alert").textContent).toBe("It is in use.");
  });
});

const labels = {
  close: "Close",
  unsavedChanges: "Unsaved changes",
  unsavedChangesClose: "Unsaved changes",
};

describe("the app's Copy beside the text to type", () => {
  test("gets exactly what the field compares with, and hands the focus to it", async () => {
    const onConfirm = mock(async () => "done" as const);
    const copied: string[] = [];
    const renderCopy = ({
      "aria-describedby": describedBy,
      onCopied,
      text,
    }: DialogCopyProps) => (
      <Button
        aria-describedby={describedBy}
        onClick={() => {
          copied.push(text);
          onCopied();
        }}
      >
        Copy
      </Button>
    );
    render(
      <DialogProvider labels={labels} renderCopy={renderCopy}>
        <Typed
          confirmation={"\u2068Example matter\u2069"}
          onConfirm={onConfirm}
        />
      </DialogProvider>,
    );
    const field = await page().findByRole("textbox");
    const copy = button("Copy");
    const described = copy.getAttribute("aria-describedby") ?? "";
    expect(document.querySelector(`[id="${described}"]`)?.textContent).toBe(
      "Type “\u2068Example matter\u2069”",
    );
    expect(field.hasAttribute("placeholder")).toBe(false);
    copy.focus();
    fireEvent.click(copy);
    expect(copied).toEqual(["Example matter"]);
    expect(document.activeElement === field).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(isDisabledControl(button("Delete matter"))).toBe(true);
  });

  test.each([
    ["two spaces", "Example  matter"],
    ["a space at each end", " Example matter "],
    ["line breaks", "Example\r\nmatter\nannex"],
    [
      "another writing direction",
      "\u2067\u05D0\u05D1\u05D2 (2)\u2069 \u200Fabc",
    ],
  ])("a pasted copy of a name with %s confirms it", async (_, confirmation) => {
    let copied = "";
    render(
      <DialogProvider
        labels={labels}
        renderCopy={({ onCopied, text }) => (
          <Button
            onClick={() => {
              copied = text;
              onCopied();
            }}
          >
            Copy
          </Button>
        )}
      >
        <Typed confirmation={confirmation} onConfirm={async () => "done"} />
      </DialogProvider>,
    );
    const field = await page().findByRole("textbox");
    fireEvent.click(button("Copy"));
    // A one-line field keeps no line break, whatever is pasted.
    expect(copied).not.toMatch(/[\r\n]/u);
    fireEvent.change(field, { target: { value: copied } });
    expect(isDisabledControl(button("Delete matter"))).toBe(false);
  });

  test("starts anew when the text to type changes", async () => {
    const Copy = ({ onCopied }: Pick<DialogCopyProps, "onCopied">) => {
      const [copied, setCopied] = useState(false);
      return (
        <Button
          onClick={() => {
            setCopied(true);
            onCopied();
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      );
    };
    const dialogFor = (confirmation: string) => (
      <DialogProvider
        labels={labels}
        renderCopy={({ onCopied }) => <Copy onCopied={onCopied} />}
      >
        <Typed confirmation={confirmation} onConfirm={async () => "done"} />
      </DialogProvider>
    );
    const { rerender } = render(dialogFor("Example matter"));
    await page().findByRole("textbox");
    fireEvent.click(button("Copy"));
    expect(button("Copied").textContent).toBe("Copied");

    rerender(dialogFor("Another matter"));
    expect(button("Copy").textContent).toBe("Copy");
  });

  test.each(["in-title", "in-label"] as const)(
    "a copy that ends after the text has changed leaves the focus alone (%s)",
    async (phrase) => {
      const pending: (() => void)[] = [];
      const dialogFor = (confirmation: string) => (
        <DialogProvider
          labels={labels}
          renderCopy={({ onCopied }) => (
            <Button
              onClick={() => {
                pending.push(onCopied);
              }}
            >
              Copy
            </Button>
          )}
        >
          <DestructiveConfirmDialog
            cancelLabel="Cancel"
            confirmation={confirmation}
            confirmLabel="Delete matter"
            describeFailure={() => "Not deleted."}
            inputLabel="Type the name"
            onConfirm={async () => "done"}
            onOpenChange={() => undefined}
            open
            phrase={phrase}
            title={`Delete ${confirmation}?`}
          />
        </DialogProvider>
      );
      const { rerender } = render(dialogFor("Example matter"));
      const field = await page().findByRole("textbox");
      await waitFor(() => expect(document.activeElement === field).toBe(true));
      fireEvent.click(button("Copy"));
      rerender(dialogFor("Another matter"));
      fireEvent.click(button("Copy"));
      expect(pending.length).toBe(2);
      const cancel = button("Cancel");
      cancel.focus();

      act(() => pending.at(0)?.());
      expect(document.activeElement === cancel).toBe(true);
      act(() => pending.at(1)?.());
      expect(document.activeElement === field).toBe(true);
    },
  );

  test("comes before the field, which still has the focus when the dialog opens", async () => {
    render(
      <DialogProvider
        labels={labels}
        renderCopy={({ onCopied }) => <Button onClick={onCopied}>Copy</Button>}
      >
        <Typed onConfirm={async () => "done"} />
      </DialogProvider>,
    );
    const field = await page().findByRole("textbox");
    expect(field.compareDocumentPosition(button("Copy"))).toBe(
      Node.DOCUMENT_POSITION_PRECEDING,
    );
    await waitFor(() => expect(document.activeElement === field).toBe(true));
  });

  test("on a touch screen the dialog opens without a keyboard over its text", async () => {
    const matchMedia = window.matchMedia.bind(window);
    const touchScreen = spyOn(window, "matchMedia").mockImplementation(
      (query) => {
        const list = matchMedia(query);
        if (query === "(pointer: coarse)") {
          Object.defineProperty(list, "matches", { value: true });
        }
        return list;
      },
    );
    try {
      render(<Typed onConfirm={async () => "done"} />);
      const dialog = await page().findByRole("alertdialog");
      await waitFor(() => expect(document.activeElement === dialog).toBe(true));
    } finally {
      touchScreen.mockRestore();
    }
  });

  test("is absent where the app gives none", async () => {
    render(<Typed onConfirm={async () => "done"} />);
    await page().findByRole("textbox");
    expect(
      page()
        .getAllByRole("button")
        .map(({ textContent }) => textContent),
    ).toEqual(["Cancel", "Delete matter"]);
  });
});

describe("where the focus goes when the dialog stays open", () => {
  const typedDialog = (
    item: string | null,
    onConfirm: ControlledProps["onConfirm"],
    signInOpen = false,
  ) => (
    <>
      <DestructiveConfirmDialog
        cancelLabel="Cancel"
        confirmation="Example matter"
        confirmLabel="Delete matter"
        describeFailure={() => "Not deleted."}
        description="Its documents go with it."
        inputLabel="Type the name"
        onConfirm={onConfirm}
        onOpenChange={() => undefined}
        open={item !== null}
        phrase="in-title"
        title={`Delete ${item ?? "nothing"}?`}
      />
      <DestructiveConfirm
        cancelLabel="Not now"
        confirmLabel="Sign in"
        describeFailure={() => "Not signed in."}
        description="Your session ended."
        onConfirm={async () => "done"}
        onOpenChange={() => undefined}
        open={signInOpen}
        title="Sign in again"
      />
    </>
  );
  const pressDelete = async () => {
    const field = await page().findByRole("textbox", {
      name: /Type the name/u,
    });
    fireEvent.change(field, { target: { value: "Example matter" } });
    button("Delete matter").focus();
    fireEvent.click(button("Delete matter"));
    return field;
  };

  test("to the name, away from Delete", async () => {
    render(typedDialog("first", async () => "keep-open"));
    const field = await pressDelete();
    await waitFor(() => expect(document.activeElement === field).toBe(true));
  });

  test("an answer for one item leaves the next item's focus alone", async () => {
    const answer = Promise.withResolvers<DestructiveConfirmOutcome>();
    const first = async () => await answer.promise;
    const { rerender } = render(typedDialog("first", first));
    await pressDelete();
    rerender(typedDialog(null, first));
    rerender(typedDialog("second", first));
    const cancel = await page().findByRole("button", { name: "Cancel" });
    cancel.focus();
    await act(async () => {
      answer.resolve("keep-open");
      await answer.promise;
    });
    expect(document.activeElement === cancel).toBe(true);
  });

  test("nowhere when another dialog took it", async () => {
    const answer = Promise.withResolvers<DestructiveConfirmOutcome>();
    const refusedSession = async () => await answer.promise;
    const { rerender } = render(typedDialog("first", refusedSession));
    await pressDelete();
    rerender(typedDialog("first", refusedSession, true));
    const signIn = await page().findByRole("button", { name: "Sign in" });
    signIn.focus();
    await act(async () => {
      answer.resolve("keep-open");
      await answer.promise;
    });
    expect(document.activeElement === signIn).toBe(true);
  });
});

describe("DestructiveConfirmDialog", () => {
  test("runs once, stays open on a failure and forgets the typed name", async () => {
    const write = Promise.withResolvers<DestructiveConfirmOutcome>();
    const onConfirm = mock(async () => await write.promise);
    const dialog = (open: boolean) => (
      <DestructiveConfirmDialog
        cancelLabel="Cancel"
        confirmation="Example matter"
        confirmLabel="Delete matter"
        description="Its documents go with it."
        describeFailure={() => "It was not deleted."}
        inputLabel="Type the name"
        onConfirm={onConfirm}
        onOpenChange={() => undefined}
        open={open}
        phrase="in-title"
        title="Delete matter"
      />
    );
    const { rerender } = render(dialog(true));
    fireEvent.change(page().getByRole("textbox"), {
      target: { value: "Example matter" },
    });
    const confirm = button("Delete matter");
    act(() => {
      confirm.click();
      confirm.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await act(async () => {
      write.resolve(refused("It is in use."));
      await write.promise;
    });
    expect(isOpen()).toBe(true);
    expect(page().getByRole("alert").textContent).toBe("It is in use.");
    rerender(dialog(false));
    rerender(dialog(true));
    expect(page().queryByRole("alert") === null).toBe(true);
    expect(page().getByRole("textbox")).toHaveProperty("value", "");
  });

  test("a title that holds the name has its Copy, and the field does not repeat it", () => {
    render(
      <DialogProvider
        labels={labels}
        renderCopy={({ onCopied, text }) => (
          <Button onClick={onCopied}>{`Copy ${text}`}</Button>
        )}
      >
        <DestructiveConfirmDialog
          cancelLabel="Cancel"
          confirmation={" Example \n matter "}
          confirmLabel="Delete matter"
          description="Its documents go with it."
          describeFailure={() => "It was not deleted."}
          inputLabel="Type the name"
          phrase="in-title"
          notice={<p>The list has changed.</p>}
          onConfirm={async () => await Promise.resolve("done" as const)}
          onOpenChange={() => undefined}
          open
          title="Delete Example matter?"
        />
      </DialogProvider>,
    );
    expect(page().queryAllByRole("button", { name: /^Copy/u }).length).toBe(1);
    // The Copy stands beside the title, not in the dialog's name.
    const dialog = page().getByRole("alertdialog", {
      name: "Delete Example matter?",
    });
    // The empty field shows it as a hint, which only eyes meet: a placeholder
    // would be read out after the title.
    const hint = within(dialog).getByText("Example matter");
    expect(hint.closest("[aria-hidden]")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    const name = page().getByRole("textbox");
    expect(name.getAttribute("placeholder")).toBeNull();
    expect(name).toHaveProperty("value", "");
    expect(isDisabledControl(button("Delete matter"))).toBe(true);
    fireEvent.change(name, { target: { value: "E" } });
    expect(within(dialog).queryAllByText("Example matter").length).toBe(0);
    fireEvent.change(name, { target: { value: "" } });
    expect(within(dialog).queryAllByText("Example matter").length).toBe(1);
    expect(
      name.compareDocumentPosition(page().getByText("The list has changed.")),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    // The text is what a one-line field can hold.
    act(() => {
      button("Copy Example matter").click();
    });
    expect(document.activeElement === name).toBe(true);
    fireEvent.change(name, { target: { value: "Example matter" } });
    expect(isDisabledControl(button("Delete matter"))).toBe(false);
  });

  test("the title keeps its words while the dialog closes, and asks anew after", async () => {
    // Holds the fade-out open, so the closing dialog can be read.
    const fading = Promise.withResolvers<undefined>();
    const dialog = (name: string | null) => (
      <DestructiveConfirmDialog
        cancelLabel="Cancel"
        confirmation={name ?? ""}
        confirmLabel="Delete matter"
        describeFailure={() => "Not deleted."}
        inputLabel="Type the name"
        onConfirm={async () => "done"}
        onOpenChange={() => undefined}
        open={name !== null}
        phrase="in-title"
        title={`Delete “${name ?? ""}”?`}
      />
    );
    const { rerender } = render(dialog("First"));
    const popup = await page().findByRole("alertdialog");
    Object.defineProperty(popup, "getAnimations", {
      configurable: true,
      value: () => [{ finished: fading.promise }],
    });
    const field = () => within(popup).getByRole("textbox", { hidden: true });
    fireEvent.change(field(), { target: { value: "First" } });
    rerender(dialog(null));
    expect(popup.isConnected).toBe(true);
    expect(within(popup).queryAllByText("Delete “First”?").length).toBe(1);
    // The field keeps what was typed, so no hint comes back in it.
    expect(field()).toHaveProperty("value", "First");

    rerender(dialog("Second"));
    expect(page().queryAllByText("Delete “Second”?").length).toBe(1);
    expect(field()).toHaveProperty("value", "");
    await act(async () => {
      fading.resolve(undefined);
      await fading.promise;
    });
  });

  test("a label that holds the text keeps it while the dialog closes", async () => {
    const dialogFor = (address: string | null) => (
      <DestructiveConfirmDialog
        cancelLabel="Cancel"
        confirmation={address ?? ""}
        confirmLabel="Remove"
        describeFailure={() => "Not removed."}
        inputLabel={`Type “${address ?? ""}” to confirm`}
        onConfirm={async () => "done"}
        onOpenChange={() => undefined}
        open={address !== null}
        phrase="in-label"
        title="Remove this address?"
      />
    );
    const { rerender } = render(dialogFor("https://first.example"));
    // Holds the fade-out open, so the closing dialog can be read.
    const fading = Promise.withResolvers<undefined>();
    const popup = await page().findByRole("alertdialog");
    Object.defineProperty(popup, "getAnimations", {
      configurable: true,
      value: () => [{ finished: fading.promise }],
    });
    const label = () => popup.querySelector("label")?.textContent;
    rerender(dialogFor(null));
    expect(popup.isConnected).toBe(true);
    expect(label()).toBe("Type “https://first.example” to confirm");

    rerender(dialogFor("https://second.example"));
    expect(label()).toBe("Type “https://second.example” to confirm");
    await act(async () => {
      fading.resolve(undefined);
      await fading.promise;
    });
  });

  test("shows what the caller adds above the name, and says why it is off", () => {
    const onConfirm = mock(async () => await Promise.resolve("done" as const));
    const dialog = (disabledReason?: string) => (
      <DestructiveConfirmDialog
        cancelLabel="Cancel"
        confirmation="Example matter"
        confirmLabel="Delete matter"
        description="Its documents go with it."
        describeFailure={() => "It was not deleted."}
        disabledReason={disabledReason}
        inputLabel="Type the name"
        onConfirm={onConfirm}
        onOpenChange={() => undefined}
        open
        phrase="in-title"
        title="Delete matter"
      >
        <p>Two people have changes here.</p>
      </DestructiveConfirmDialog>
    );
    const { rerender } = render(dialog("Could not check."));
    const name = page().getByRole("textbox");
    const added = page().getByText("Two people have changes here.");
    expect(added.compareDocumentPosition(name)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    fireEvent.change(name, { target: { value: "Example matter" } });

    expect(isDisabledControl(button("Delete matter"))).toBe(true);
    fireEvent.click(button("Delete matter"));
    expect(onConfirm).not.toHaveBeenCalled();

    rerender(dialog());
    expect(isDisabledControl(button("Delete matter"))).toBe(false);
    expect(page().getByRole("textbox")).toHaveProperty(
      "value",
      "Example matter",
    );
  });
});

describe("a dialog whose part of the page goes away", () => {
  const Page = ({
    onConfirm,
    shown,
  }: {
    onConfirm: () => Promise<DestructiveConfirmOutcome>;
    shown: boolean;
  }) => {
    const [open, setOpen] = useState(false);
    return shown ? (
      <>
        <Button onClick={() => setOpen(true)}>Open</Button>
        <DestructiveConfirm
          cancelLabel="Cancel"
          confirmLabel="Delete all"
          description="This cannot be undone."
          describeFailure={() => "Not deleted. Try again."}
          onConfirm={onConfirm}
          onOpenChange={setOpen}
          open={open}
          title="Delete everything?"
        />
      </>
    ) : null;
  };

  test("does not ask again by itself when that part comes back", async () => {
    const write = Promise.withResolvers<DestructiveConfirmOutcome>();
    const onConfirm = async () => await write.promise;
    const { rerender } = render(<Page onConfirm={onConfirm} shown />);
    fireEvent.click(button("Open"));
    fireEvent.click(button("Delete all"));
    rerender(<Page onConfirm={onConfirm} shown={false} />);
    await act(async () => {
      write.resolve("done");
      await write.promise;
    });
    rerender(<Page onConfirm={onConfirm} shown />);
    expect(isOpen()).toBe(false);
    fireEvent.click(button("Open"));
    expect(isOpen()).toBe(true);
  });

  test("reports closing once when the answer takes that part away", async () => {
    const onOpenChange = mock(() => undefined);
    const Item = () => {
      const [state, setState] = useState<"idle" | "asking" | "gone">("idle");
      return state === "gone" ? null : (
        <>
          <Button onClick={() => setState("asking")}>Open</Button>
          <DestructiveConfirm
            cancelLabel="Cancel"
            confirmLabel="Delete all"
            description="This cannot be undone."
            describeFailure={() => "Not deleted. Try again."}
            onConfirm={async () => "done"}
            onOpenChange={() => {
              onOpenChange();
              setState("gone");
            }}
            open={state === "asking"}
            title="Delete everything?"
          />
        </>
      );
    };
    render(<Item />);
    fireEvent.click(button("Open"));
    await act(async () => {
      fireEvent.click(button("Delete all"));
    });
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(onOpenChange).toHaveBeenCalledTimes(1);
  });

  test("leaves the caller's state alone when that state took it away", () => {
    const Steps = () => {
      const [step, setStep] = useState<"ask" | "next" | null>("ask");
      return (
        <>
          <Button onClick={() => setStep("next")}>Next</Button>
          {step === "ask" && (
            <DestructiveConfirm
              cancelLabel="Cancel"
              confirmLabel="Delete all"
              description="This cannot be undone."
              describeFailure={() => "Not deleted. Try again."}
              onConfirm={async () => "done"}
              onOpenChange={() => setStep(null)}
              open
              title="Delete everything?"
            />
          )}
          <output>{step}</output>
        </>
      );
    };
    render(<Steps />);
    fireEvent.click(page().getByText("Next"));
    expect(page().getByRole("status", { hidden: true }).textContent).toBe(
      "next",
    );
  });
});
