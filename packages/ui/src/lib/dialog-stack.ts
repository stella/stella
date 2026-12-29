import type { dialogNotices } from "./notice-room";

// Only an open dialog needs a scrollable stack. Its viewport brings the
// layout with it so the first frame needs neither an import nor a placeholder.

const openViewports = new Set<{ notices: typeof dialogNotices }>();
const listeners = new Set<() => void>();

export const setDialogOpen = (
  viewport: { notices: typeof dialogNotices },
  open: boolean,
) => {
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

export const readDialogOpen = () => [...openViewports].at(-1)?.notices ?? null;

export const readServerDialogOpen = () => null;
