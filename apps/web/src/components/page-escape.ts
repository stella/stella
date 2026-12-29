const OPEN_DIALOG =
  ":is([data-slot=dialog-popup],[data-slot=alert-dialog-popup],[data-slot=sheet-popup])[data-open]";

/** Whether an open dialog stands over the page, and over `root` on it. */
export const isUnderDialog = (root: Element | null = null): boolean =>
  [...document.querySelectorAll(OPEN_DIALOG)].some(
    (dialog) => !dialog.contains(root),
  );

/**
 * Whether an Escape heard by a page-wide listener is the page's to act on. An
 * open dialog takes it first: what the page would close can be what holds the
 * dialog, and a press can reach the page while focus is on neither. A listener
 * whose own surface may sit in a dialog names that surface as `root`.
 */
export const isPageEscape = (
  { key }: Pick<KeyboardEvent, "key">,
  root: Element | null = null,
): boolean => key === "Escape" && !isUnderDialog(root);

const OPEN_POPUP =
  ":is([data-slot=popover-popup],[data-slot=menu-popup],[data-slot=select-popup],[data-slot=combobox-popup])[data-open]";

/** Whether a menu, picker or popover is open, which Escape closes first. */
export const isPopupOpen = (): boolean =>
  document.querySelector(OPEN_POPUP) !== null;
