import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { AlertDialog, AlertDialogFooter, AlertDialogPopup } =
  await import("@stll/ui/alert-dialog");
const { Dialog, DialogFooter, DialogPopup } = await import("@stll/ui/dialog");
const { Sheet, SheetFooter, SheetPopup } = await import("@stll/ui/sheet");
const { stellaToast } = await import("@stll/ui/toast");
const { notifyUserProblem } = await import("./user-toast");

const COPY = "Copy";
const OPTION = "Option";
const FIRST = "The copy failed";
const SECOND = "The copy failed again";

const SURFACES: [
  string,
  (props: { children: ReactNode; open?: boolean }) => ReactNode,
  (props: { children: ReactNode }) => ReactNode,
][] = [
  [
    "dialog",
    ({ children, open = true }) => (
      <Dialog open={open}>
        <DialogPopup>{children}</DialogPopup>
      </Dialog>
    ),
    DialogFooter,
  ],
  [
    "alert dialog",
    ({ children, open = true }) => (
      <AlertDialog open={open}>
        <AlertDialogPopup>{children}</AlertDialogPopup>
      </AlertDialog>
    ),
    AlertDialogFooter,
  ],
  [
    "sheet",
    ({ children, open = true }) => (
      <Sheet open={open}>
        <SheetPopup closeLabel="Close">{children}</SheetPopup>
      </Sheet>
    ),
    SheetFooter,
  ],
];

const fail = (title: string) => {
  act(() => notifyUserProblem("expected", title, { description: "Try again" }));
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

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

for (const [name, Surface, Footer] of SURFACES) {
  test(
    `a used ${name} shows its failure above its buttons until the next try`,
    withToasts(async (added) => {
      render(
        <Surface>
          <button type="button">{OPTION}</button>
          <Footer>
            <button type="button">{COPY}</button>
          </Footer>
        </Surface>,
      );
      const copy = await screen.findByRole("button", { name: COPY });
      fireEvent.click(copy);
      fail(FIRST);
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toBe(`${FIRST}Try again`);
      expect(alert.nextElementSibling?.contains(copy)).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: OPTION }));
      expect(screen.queryAllByRole("alert")).toHaveLength(1);
      fireEvent.click(copy);
      await waitFor(() =>
        expect(screen.queryAllByRole("alert").length).toBe(0),
      );
      fail(SECOND);
      expect(screen.getByRole("alert").textContent).toContain(SECOND);
      expect(added).toEqual([]);
    }),
  );
}

test(
  "a failure goes over the page when no open dialog was used",
  withToasts(async (added) => {
    fail(FIRST);
    const { rerender } = render(
      <Dialog open>
        <DialogPopup>
          <button type="button">{COPY}</button>
        </DialogPopup>
      </Dialog>,
    );
    const copy = await screen.findByRole("button", { name: COPY });
    fail(SECOND);
    fireEvent.click(copy);
    rerender(
      <Dialog open={false}>
        <DialogPopup>
          <button type="button">{COPY}</button>
        </DialogPopup>
      </Dialog>,
    );
    fail(FIRST);
    expect(added).toEqual([FIRST, SECOND, FIRST]);
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  }),
);

test(
  "a dialog without a footer shows its failure at the end",
  withToasts(async (added) => {
    render(
      <Dialog open>
        <DialogPopup showCloseButton={false}>
          <button type="button">{COPY}</button>
        </DialogPopup>
      </Dialog>,
    );
    fireEvent.click(await screen.findByRole("button", { name: COPY }));
    fail(FIRST);
    expect(screen.getByRole("alert").textContent).toContain(FIRST);
    expect(added).toEqual([]);
  }),
);
