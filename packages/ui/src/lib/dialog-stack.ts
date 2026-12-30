import type { dialogNotices } from "./notice-room";

// Only an open dialog needs a scrollable stack. Its viewport brings the
// layout with it so the first frame needs neither an import nor a placeholder.

type DialogTarget = {
  host: HTMLElement;
  mount: () => () => void;
  notices: typeof dialogNotices;
};
const openViewports = new Set<DialogTarget>();
const listeners = new Set<() => void>();

export const setDialogOpen = (viewport: DialogTarget, open: boolean) => {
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

export const subscribeDialogOpen = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The last viewport opened is the one whose focus trap owns recovery actions. */
export const topDialogViewport = () => [...openViewports].at(-1) ?? null;

export const readDialogOpen = () => topDialogViewport()?.notices ?? null;

export const readServerDialogOpen = () => null;
