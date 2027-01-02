/**
 * What the person pressed or focused last on the page (`null`) and in each
 * popup, by the portal the popup stands in; the latest at the end. This file
 * loads with the first page: what reads the places stays in
 * `focus-after-dialog.ts`, which comes with the dialog.
 */
export const lastPlaces = new Map<Element | null, WeakRef<Element>>();

const note = ({ target }: Event) => {
  if (
    !(target instanceof Element) ||
    target.closest("[data-base-ui-focus-guard]")
  ) {
    return;
  }
  const portal = target.closest("[data-base-ui-portal]");
  for (const known of lastPlaces.keys()) {
    if (known === portal || known?.isConnected === false) {
      lastPlaces.delete(known);
    }
  }
  lastPlaces.set(portal, new WeakRef(target));
};

/**
 * Follows where the person is. `document.activeElement` does not say it: Safari
 * and the macOS webview focus no pressed button, and an action chosen in a menu
 * leaves the focus on an entry that goes with the menu. It listens for as long
 * as the page is there; asked again, the browser keeps the one listener.
 */
export const followLastPlace = () => {
  window.addEventListener("pointerdown", note, true);
  window.addEventListener("focusin", note, true);
};
