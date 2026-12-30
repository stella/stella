import type { dialogNotices } from "./notice-room";

// Only an open dialog needs a scrollable stack. Its viewport brings the
// layout with it so the first frame needs neither an import nor a placeholder.

/** Below the dialog's header, or at its end, above its own actions. */
export type DialogNoticePlace = "start" | "end";

export type DialogTarget = {
  host: HTMLElement;
  mount: () => () => void;
  notices: typeof dialogNotices;
  place: DialogNoticePlace;
};
const openViewports = new Set<DialogTarget>();
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) {
    listener();
  }
};

export const setDialogOpen = (viewport: DialogTarget, open: boolean) => {
  if (openViewports.has(viewport) === open) {
    return;
  }
  if (open) {
    openViewports.add(viewport);
  } else {
    openViewports.delete(viewport);
  }
  notify();
};

export const setDialogNoticePlace = (
  viewport: DialogTarget,
  place: DialogNoticePlace,
) => {
  if (viewport.place === place) {
    return;
  }
  viewport.place = place;
  notify();
};

export const subscribeDialogOpen = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The last viewport opened is the one whose focus trap owns recovery actions. */
export const topDialogViewport = () => [...openViewports].at(-1) ?? null;

export const topDialogNoticePlace = (): DialogNoticePlace =>
  topDialogViewport()?.place ?? "end";

export const readDialogOpen = () => topDialogViewport()?.notices ?? null;

export const readServerDialogOpen = () => null;
