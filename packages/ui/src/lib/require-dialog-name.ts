import { TaggedError } from "better-result";

const POPUP = '[role="dialog"], [role="alertdialog"]';
const TITLE =
  '[data-slot="dialog-title"], [data-slot="alert-dialog-title"], [data-slot="sheet-title"]';

class UnnamedDialogError extends TaggedError("UnnamedDialogError")<{
  message: string;
}> {}

/** Whether the popup in `viewport` is open and nothing names it. */
const isUnnamed = (viewport: HTMLElement) => {
  const popup = viewport.querySelector<HTMLElement>(POPUP);
  return (
    popup !== null &&
    "open" in popup.dataset &&
    !popup.hasAttribute("aria-label") &&
    !popup.hasAttribute("aria-labelledby") &&
    popup.querySelector(TITLE) === null
  );
};

/**
 * A dialog a screen reader announces needs a name: a title inside the popup
 * (a loading state included) or an `aria-label`. A plain heading does not name
 * it. Used as the ref of the popup's viewport, so it runs once per opening,
 * and again when a suspended page around the dialog is shown again. A dialog
 * closed while its page was suspended has let go of its content by then and
 * learns only in that commit that it is closed, so the check waits for the
 * commit to end and leaves a closed popup alone. A missing name is reported as
 * an uncaught error, which tests and error tracking see; the dialog still
 * opens.
 */
export const requireDialogName = (viewport: HTMLElement | null) => {
  if (viewport === null) {
    return;
  }
  queueMicrotask(() => {
    if (!viewport.isConnected || !isUnnamed(viewport)) {
      return;
    }
    reportError(
      new UnnamedDialogError({
        message:
          "A dialog has no name: render its title with DialogTitle, AlertDialogTitle or SheetTitle, or give the popup an aria-label",
      }),
    );
  });
};
