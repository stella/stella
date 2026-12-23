import { TaggedError } from "better-result";

const POPUP = '[role="dialog"], [role="alertdialog"]';
const TITLE =
  '[data-slot="dialog-title"], [data-slot="alert-dialog-title"], [data-slot="sheet-title"]';

class UnnamedDialogError extends TaggedError("UnnamedDialogError")<{
  message: string;
}> {}

/**
 * A dialog a screen reader announces needs a name: a title inside the popup
 * (a loading state included) or an `aria-label`. A plain heading does not name
 * it. Used as the ref of the popup's viewport, so it runs once per opening,
 * with the popup's first content in place. A missing name is reported as an
 * uncaught error, which tests and error tracking see; the dialog still opens.
 */
export const requireDialogName = (viewport: HTMLElement | null) => {
  const popup = viewport?.querySelector(POPUP);
  if (
    popup === null ||
    popup === undefined ||
    popup.hasAttribute("aria-label") ||
    popup.hasAttribute("aria-labelledby") ||
    popup.querySelector(TITLE) !== null
  ) {
    return;
  }
  reportError(
    new UnnamedDialogError({
      message:
        "A dialog has no name: render its title with DialogTitle, AlertDialogTitle or SheetTitle, or give the popup an aria-label",
    }),
  );
};
