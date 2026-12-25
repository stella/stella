// Where notices go while a dialog is open. A dialog keeps its main buttons at
// its lower edge, the corner notices otherwise use, so notices move to the top
// and the dialog gives them the room they take there.

import { requireDialogName } from "./require-dialog-name";

/** Room the shown notices take from the top edge; unset without any. */
export const NOTICE_ROOM_VAR = "--stella-notice-room";

/**
 * A centred dialog keeps its place while its own share of the free space above
 * it holds the notices. The viewport's gutter is at least 1rem of that room.
 */
export const NOTICE_ROOM_CENTERED_CLASS_NAME =
  "grid-rows-[minmax(max(0px,calc(var(--stella-notice-room,0px)-1rem)),1fr)_auto_3fr]";

/** A bottom sheet leaves the page visible above it, or the notices. */
export const NOTICE_ROOM_BOTTOM_SHEET_CLASS_NAME =
  "max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-[max(--spacing(12),var(--stella-notice-room,0px))]";

export const NOTICE_ROOM_FULLSCREEN_CLASS_NAME =
  "max-sm:grid-rows-[0_1fr_0] max-sm:p-0 max-sm:pt-[var(--stella-notice-room,0px)]";

const openViewports = new Set<HTMLElement>();
const listeners = new Set<() => void>();

const setOpen = (viewport: HTMLElement, open: boolean) => {
  if (openViewports.has(viewport) === open) {
    return;
  }
  if (open) {
    openViewports.add(viewport);
  } else {
    openViewports.delete(viewport);
  }
  for (const listener of listeners) {
    listener();
  }
};

/**
 * The ref of every dialog's viewport: checks the dialog's name and tells the
 * notices that a dialog is open. A closing dialog stays mounted for its exit,
 * so the open state is read from the attribute rather than from the mount.
 */
export const dialogViewportRef = (viewport: HTMLElement | null) => {
  requireDialogName(viewport);
  if (viewport === null) {
    return undefined;
  }
  const read = () => {
    setOpen(viewport, "open" in viewport.dataset);
  };
  read();
  const observer = new MutationObserver(read);
  observer.observe(viewport, { attributeFilter: ["data-open"] });
  return () => {
    observer.disconnect();
    setOpen(viewport, false);
  };
};

export const subscribeDialogOpen = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const readDialogOpen = () => openViewports.size > 0;

export const readServerDialogOpen = () => false;
