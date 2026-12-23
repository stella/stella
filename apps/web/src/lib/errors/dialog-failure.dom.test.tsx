import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import type {
  DialogFailureHandle,
  DialogFailureTarget,
} from "@stll/ui/dialog-failure";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { AlertDialog, AlertDialogFooter, AlertDialogPopup } =
  await import("@stll/ui/alert-dialog");
const { Dialog, DialogFooter, DialogPopup } = await import("@stll/ui/dialog");
const { Sheet, SheetFooter, SheetPopup } = await import("@stll/ui/sheet");
const { stellaToast } = await import("@stll/ui/toast");
const { ToastProvider } = await import("@stll/ui/toast");
const { useDialogFailure, useEnclosingDialogFailure } =
  await import("@stll/ui/dialog-failure");
const { notifyUserProblem } = await import("./user-toast");

const COPY = "Copy";
const OPTION = "Option";
const FIRST = "The copy failed";
const SECOND = "The copy failed again";

type SurfaceProps = {
  children: ReactNode;
  failure?: DialogFailureHandle | undefined;
  open?: boolean;
};

const SURFACES: [
  string,
  (props: SurfaceProps) => ReactNode,
  (props: { children: ReactNode }) => ReactNode,
][] = [
  [
    "dialog",
    ({ children, failure, open = true }) => (
      <Dialog open={open}>
        <DialogPopup failure={failure}>{children}</DialogPopup>
      </Dialog>
    ),
    DialogFooter,
  ],
  [
    "alert dialog",
    ({ children, failure, open = true }) => (
      <AlertDialog open={open}>
        <AlertDialogPopup failure={failure}>{children}</AlertDialogPopup>
      </AlertDialog>
    ),
    AlertDialogFooter,
  ],
  [
    "sheet",
    ({ children, failure, open = true }) => (
      <Sheet open={open}>
        <SheetPopup closeLabel="Close" failure={failure}>
          {children}
        </SheetPopup>
      </Sheet>
    ),
    SheetFooter,
  ],
];

const fail = (dialog: DialogFailureTarget | undefined, title = FIRST) => {
  notifyUserProblem("expected", title, { description: "Try again", dialog });
};

const withToasts = (run: (added: string[]) => Promise<void>) => async () => {
  const added: string[] = [];
  const add = spyOn(stellaToast, "add").mockImplementation(({ title }) => {
    added.push(String(title));
    return "toast";
  });
  try {
    await run(added);
  } finally {
    add.mockRestore();
  }
};

type OwnerProps = {
  children?: ReactNode;
  onHandle: (handle: DialogFailureTarget) => void;
  open?: boolean;
};

/** A popup whose dialog is rendered by the component that owns the work. */
const Owner = ({ children, onHandle, open = true }: OwnerProps) => {
  const failure = useDialogFailure();
  onHandle(failure);
  return (
    <Dialog open={open}>
      <DialogPopup failure={failure} showCloseButton={false}>
        {children}
        <button type="button">{OPTION}</button>
      </DialogPopup>
    </Dialog>
  );
};

/** A component inside a popup that does the work. */
const Inside = ({ onHandle }: Pick<OwnerProps, "onHandle">) => {
  onHandle(useEnclosingDialogFailure());
  return null;
};

const messagesShown = () =>
  screen.queryAllByRole("alert").map(({ textContent }) => textContent);

const option = async () => await screen.findByRole("button", { name: OPTION });

/** Keeps the target a component was given last, as its handlers would. */
const holder = () => {
  const held: { target: DialogFailureTarget | undefined } = {
    target: undefined,
  };
  return {
    clear: () => act(() => held.target?.clear()),
    fail: () => act(() => fail(held.target)),
    onHandle: (target: DialogFailureTarget) => {
      held.target = target;
    },
  };
};

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

for (const [name, Surface, Footer] of SURFACES) {
  test(
    `a ${name} shows its failure above its buttons until the next try`,
    withToasts(async (added) => {
      const titles = [FIRST, SECOND];
      const Copying = () => {
        const failure = useDialogFailure();
        const onCopy = () => {
          const title = titles.shift();
          if (title !== undefined) {
            fail(failure, title);
          }
        };
        return (
          <Surface failure={failure}>
            <button type="button">{OPTION}</button>
            <Footer>
              <button onClick={onCopy} type="button">
                {COPY}
              </button>
            </Footer>
          </Surface>
        );
      };
      render(<Copying />);
      const copy = await screen.findByRole("button", { name: COPY });
      copy.focus();
      fireEvent.click(copy);
      expect(messagesShown()).toEqual([`${FIRST}Try again`]);
      expect(screen.getByRole("alert").nextElementSibling?.contains(copy)).toBe(
        true,
      );
      expect(document.activeElement === copy).toBe(true);

      fireEvent.keyDown(copy, { key: "a" });
      expect(messagesShown()).toHaveLength(1);
      fireEvent.click(copy);
      expect(messagesShown()).toEqual([`${SECOND}Try again`]);
      fireEvent.click(copy);
      expect(messagesShown()).toEqual([]);
      expect(added).toEqual([]);
    }),
  );
}

test(
  "work of a component inside a dialog fails in it",
  withToasts(async (added) => {
    const work = holder();
    render(
      <Owner onHandle={() => undefined}>
        <Inside onHandle={work.onHandle} />
      </Owner>,
    );
    await option();
    work.fail();
    expect(messagesShown()).toEqual([`${FIRST}Try again`]);
    expect(added).toEqual([]);
  }),
);

test(
  "work without a dialog of its own fails over the page",
  withToasts(async (added) => {
    const work = holder();
    render(
      <>
        <Inside onHandle={work.onHandle} />
        <Owner onHandle={() => undefined} />
      </>,
    );
    await option();
    work.fail();
    act(() => fail(undefined));
    expect(added).toEqual([FIRST, FIRST]);
    expect(messagesShown()).toEqual([]);
  }),
);

test(
  "a dialog that has closed, or lies under another, takes no failure",
  withToasts(async (added) => {
    const lower = holder();
    const upper = holder();
    const view = (lowerOpen: boolean, upperOpen: boolean) => (
      <>
        {/* Mounted first and opened last: the order of opening counts. */}
        <Owner onHandle={upper.onHandle} open={upperOpen} />
        <Owner onHandle={lower.onHandle} open={lowerOpen} />
      </>
    );
    const { rerender } = render(view(true, false));
    await option();
    rerender(view(true, true));
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { hidden: true, name: OPTION }).length,
      ).toBe(2),
    );
    // Under the open dialog the other one is hidden from a screen reader.
    expect(screen.getAllByRole("dialog").length).toBe(1);
    lower.fail();
    expect(added).toEqual([FIRST]);
    upper.fail();
    expect(added).toEqual([FIRST]);
    expect(messagesShown()).toHaveLength(1);

    rerender(view(true, false));
    upper.fail();
    expect(added).toEqual([FIRST, FIRST]);
  }),
);

test(
  "work whose component has gone does not fail in what replaced it",
  withToasts(async (added) => {
    const work = holder();
    const view = (form: ReactNode) => (
      <Owner onHandle={() => undefined}>{form}</Owner>
    );
    const { rerender } = render(view(<Inside onHandle={work.onHandle} />));
    await option();
    rerender(view(null));
    work.fail();
    expect(added).toEqual([FIRST]);
    expect(messagesShown()).toEqual([]);
  }),
);

test(
  "a failure goes with the component that reported it",
  withToasts(async () => {
    const work = holder();
    const view = (key: string) => (
      <Owner onHandle={() => undefined}>
        <Inside key={key} onHandle={work.onHandle} />
      </Owner>
    );
    const { rerender } = render(view("first"));
    await option();
    work.fail();
    expect(messagesShown()).toHaveLength(1);
    rerender(view("second"));
    expect(messagesShown()).toEqual([]);
    work.fail();
    expect(messagesShown()).toHaveLength(1);
  }),
);

/** Presses what `selector` names, wherever it stands. */
const element = (selector: string) => {
  const found = document.querySelector(selector);
  if (found === null) {
    throw new TypeError(`No ${selector}`);
  }
  return found;
};
const press = (id: string) => () =>
  fireEvent.click(element(`[data-testid="${id}"]`));
const enter = (selector: string, keys = {}) =>
  fireEvent.keyDown(element(selector), { key: "Enter", ...keys });

const ATTEMPTS: [string, () => void][] = [
  ["submit", () => fireEvent.submit(element("form"))],
  ["Enter in a field", () => enter("input[name=plain]")],
  ["Command and Enter", () => enter("textarea", { metaKey: true })],
  ["an action button", press("action")],
  ["an item of a menu", press("menu-item")],
];
const CORRECTIONS: [string, () => void][] = [
  ["typing", () => fireEvent.input(element("input[name=plain]"))],
  ["a new line", () => enter("textarea")],
  ["Enter in a combobox", () => enter("[role=combobox]")],
  ["Enter on a select", () => enter("[data-testid=select]")],
  ["Enter in a menu search", () => enter("[data-testid=outside-field]")],
  ["a select", press("select")],
  ["a combobox", press("combobox")],
  ["an option", press("option")],
  ["a checkbox", press("checkbox")],
  ["a date picker", press("date-trigger")],
  ["the next month", press("next-month")],
  ["a day", press("day")],
  ["a tab", press("tab")],
  ["a field's own button", press("clear-field")],
  ["closing a notice", press("toast-close")],
  ["a notice's action", press("toast-action")],
];

test.each([
  ...ATTEMPTS.map(([name, run]) => ({ run, left: 0, name })),
  ...CORRECTIONS.map(([name, run]) => ({ run, left: 1, name })),
])("$name leaves $left messages", async ({ left, run }) => {
  const work = holder();
  render(
    <>
      <Owner onHandle={work.onHandle}>
        <form onSubmit={(event) => event.preventDefault()}>
          <input dir="ltr" name="plain" />
          <textarea dir="ltr" />
          <button aria-haspopup="listbox" data-testid="select" type="button" />
          <button
            aria-controls="list"
            aria-expanded="false"
            data-testid="combobox"
            role="combobox"
            type="button"
          />
          <button
            aria-checked="false"
            data-testid="checkbox"
            role="checkbox"
            type="button"
          />
          <button
            aria-haspopup="dialog"
            data-testid="date-trigger"
            type="button"
          />
          <button
            aria-selected="false"
            data-testid="tab"
            role="tab"
            type="button"
          />
          <div data-slot="input-group">
            <button data-testid="clear-field" type="button" />
          </div>
          <button data-testid="action" type="button" />
        </form>
      </Owner>
      {/* Menus, lists, calendars and notices stand outside the popup. */}
      <div data-testid="menu-item" role="menuitem" />
      <input data-testid="outside-field" dir="ltr" />
      <div aria-selected="false" data-testid="option" role="option" />
      <div data-slot="date-picker-popup">
        <button data-testid="next-month" type="button" />
        <button data-testid="day" type="button" />
      </div>
      <button data-testid="toast-close" type="button" />
      <button data-testid="toast-action" type="button" />
    </>,
  );
  await option();
  work.fail();
  expect(messagesShown()).toHaveLength(1);
  run();
  expect(messagesShown()).toHaveLength(left);
});

test("work started another way takes the last failure away itself", async () => {
  const work = holder();
  render(
    <Owner onHandle={() => undefined}>
      <Inside onHandle={work.onHandle} />
    </Owner>,
  );
  await option();
  work.fail();
  work.clear();
  expect(messagesShown()).toEqual([]);
});

test("a dialog opens again without its last failure", async () => {
  const work = holder();
  const view = (open: boolean) => (
    <Owner onHandle={work.onHandle} open={open} />
  );
  const { rerender } = render(view(true));
  await option();
  work.fail();
  expect(messagesShown()).toHaveLength(1);
  rerender(view(false));
  await act(async () => await Promise.resolve());
  rerender(view(true));
  await option();
  expect(messagesShown()).toEqual([]);
});

test("the message's own action keeps the focus in the dialog", async () => {
  const pressed: string[] = [];
  let target: DialogFailureTarget | undefined;
  render(
    <Owner
      onHandle={(handle) => {
        target = handle;
      }}
    />,
  );
  await option();
  act(() =>
    notifyUserProblem("expected", FIRST, {
      action: { label: COPY, onClick: () => pressed.push(COPY) },
      dialog: target,
    }),
  );
  const action = screen.getByRole("button", { name: COPY });
  action.focus();
  fireEvent.click(action);
  expect(pressed).toEqual([COPY]);
  expect(messagesShown()).toEqual([]);
  expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(
    true,
  );
});

test("a description that repeats the title is left out", async () => {
  const add = spyOn(stellaToast, "add").mockReturnValue("toast");
  let target: DialogFailureTarget | undefined;
  render(
    <Owner
      onHandle={(handle) => {
        target = handle;
      }}
    />,
  );
  await option();
  try {
    act(() =>
      notifyUserProblem("expected", FIRST, {
        description: FIRST,
        dialog: target,
      }),
    );
    expect(messagesShown()).toEqual([FIRST]);
    notifyUserProblem("expected", FIRST, { description: FIRST });
    expect(add.mock.calls).toEqual([[{ title: FIRST, type: "error" }]]);
  } finally {
    add.mockRestore();
  }
});

test("notices stand at the top while a dialog is open", async () => {
  const view = (open: boolean) => (
    <ToastProvider closeLabel="Close notification">
      <Owner onHandle={() => undefined} open={open} />
    </ToastProvider>
  );
  const place = () =>
    document.querySelector<HTMLElement>('[data-slot="toast-viewport"]')
      ?.dataset["position"];
  const { rerender } = render(view(false));
  expect(place()).toBe("bottom-right");
  rerender(view(true));
  await waitFor(() => expect(place()).toBe("top-center"));
  rerender(view(false));
  await waitFor(() => expect(place()).toBe("bottom-right"));
});
