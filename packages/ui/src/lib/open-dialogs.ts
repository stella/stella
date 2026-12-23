/** Open popups, the one opened last at the end. */
const opened: HTMLElement[] = [];
const listeners = new Set<() => void>();

const announce = () => {
  for (const listener of listeners) {
    listener();
  }
};

const forget = (popup: HTMLElement) => {
  const index = opened.indexOf(popup);
  if (index === -1) {
    return false;
  }
  opened.splice(index, 1);
  announce();
  return true;
};

const isOpen = (popup: HTMLElement) => "open" in popup.dataset;

/** Follows a mounted popup as it opens and closes. */
export const trackDialog = (popup: HTMLElement, onClosed: () => void) => {
  const follow = () => {
    if (!isOpen(popup)) {
      if (forget(popup)) {
        onClosed();
      }
      return;
    }
    if (!opened.includes(popup)) {
      opened.push(popup);
      announce();
    }
  };
  const observer = new MutationObserver(follow);
  observer.observe(popup, { attributeFilter: ["data-open"] });
  follow();
  return () => {
    observer.disconnect();
    forget(popup);
  };
};

/** Whether this popup is open and no other one lies over it. */
export const isTopDialog = (popup: HTMLElement) =>
  isOpen(popup) && opened.findLast(isOpen) === popup;

export const subscribeOpenDialog = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Whether any dialog, alert dialog or sheet is open. */
export const readOpenDialog = () => opened.length > 0;
