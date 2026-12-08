import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, render, waitFor } = await import("@testing-library/react");
const { AlertDialog, AlertDialogPopup, AlertDialogTitle } =
  await import("./alert-dialog");
const { CommandDialog, CommandDialogPopup } = await import("./command");
const { Dialog, DialogPopup, DialogTitle } = await import("./dialog");
const { Sheet, SheetPopup, SheetTitle } = await import("./sheet");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const MODALS = [
  {
    name: "dialog",
    slot: "dialog-backdrop",
    modal: (
      <Dialog open>
        <DialogPopup>
          <DialogTitle>Dialog</DialogTitle>
        </DialogPopup>
      </Dialog>
    ),
  },
  {
    name: "alert dialog",
    slot: "alert-dialog-backdrop",
    modal: (
      <AlertDialog open>
        <AlertDialogPopup>
          <AlertDialogTitle>Alert dialog</AlertDialogTitle>
        </AlertDialogPopup>
      </AlertDialog>
    ),
  },
  {
    name: "sheet",
    slot: "sheet-backdrop",
    modal: (
      <Sheet open>
        <SheetPopup closeLabel="Close">
          <SheetTitle>Sheet</SheetTitle>
        </SheetPopup>
      </Sheet>
    ),
  },
  {
    name: "command dialog",
    slot: "dialog-backdrop",
    modal: (
      <CommandDialog open>
        <CommandDialogPopup>
          <DialogTitle>Command dialog</DialogTitle>
        </CommandDialogPopup>
      </CommandDialog>
    ),
  },
] as const;

describe("modal backdrops", () => {
  // iOS Safari 26 paints the page under its toolbars, where a fixed layer
  // stops short; there the backdrop is absolute against the body instead.
  test.each(MODALS)(
    "the $name backdrop covers the page under iOS Safari's toolbars",
    async ({ modal, slot }) => {
      render(modal);
      const backdrop = await waitFor(() => {
        const element = document.querySelector(`[data-slot="${slot}"]`);
        expect(element).not.toBeNull();
        return element;
      });
      const classes = backdrop?.classList;
      for (const token of [
        "fixed",
        "inset-0",
        "min-h-dvh",
        "supports-[-webkit-touch-callout:none]:absolute",
      ]) {
        expect(classes?.contains(token)).toBe(true);
      }
    },
  );

  test("the body is the containing block the absolute backdrop spans", () => {
    const theme = readFileSync(
      path.join(import.meta.dir, "../styles/theme.css"),
      "utf-8",
    );

    expect(theme).toMatch(/^\s*body\s*\{[^{}]*@apply\b[^;{}]*\brelative\b/mu);
  });
});
