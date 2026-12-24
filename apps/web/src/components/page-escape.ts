const OPEN_DIALOG =
  ":is([data-slot=dialog-popup],[data-slot=alert-dialog-popup],[data-slot=sheet-popup])[data-open]";

/**
 * Whether an Escape heard by a page-wide listener is the page's to act on. An
 * open dialog takes it first: what the page would close can be what holds the
 * dialog, and a press can reach the page while focus is on neither. A listener
 * whose own surface may sit in a dialog names that surface as `root`.
 */
export const isPageEscape = (
  { key }: Pick<KeyboardEvent, "key">,
  root: Element | null = null,
): boolean =>
  key === "Escape" &&
  ![...document.querySelectorAll(OPEN_DIALOG)].some(
    (dialog) => !dialog.contains(root),
  );
