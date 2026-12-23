import type * as React from "react";

export type DialogFailure = {
  title: React.ReactNode;
  description?: React.ReactNode;
  action?:
    | {
        label: React.ReactNode;
        onClick?: React.MouseEventHandler<HTMLButtonElement> | undefined;
      }
    | undefined;
};

export type DialogFailureHost = {
  popup: HTMLElement;
  show: (failure: DialogFailure) => void;
};

const isOpen = ({ popup }: DialogFailureHost) => "open" in popup.dataset;

/** Mounted popups, the one opened last at the end. */
const hosts = new Set<DialogFailureHost>();
const listeners = new Set<() => void>();

const announce = () => {
  for (const listener of listeners) {
    listener();
  }
};

export const addDialogFailureHost = (host: DialogFailureHost) => {
  const observer = new MutationObserver(announce);
  observer.observe(host.popup, { attributeFilter: ["data-open"] });
  hosts.add(host);
  announce();
  return () => {
    observer.disconnect();
    hosts.delete(host);
    announce();
  };
};

export const subscribeOpenDialog = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Whether any dialog, alert dialog or sheet is open. */
export const readOpenDialog = () => [...hosts].some(isOpen);

/**
 * The dialog whose work is running right now. It is known during the event
 * that starts the work and the promise callbacks that follow in the same
 * task; the next task forgets it. `holdDialogWork` carries it over a wait.
 */
let current: DialogFailureHost | null = null;
let forget: ReturnType<typeof setTimeout> | undefined;

export const startDialogWork = (host: DialogFailureHost | null) => {
  clearTimeout(forget);
  current = host;
  if (host !== null) {
    forget = setTimeout(() => {
      current = null;
    }, 0);
  }
};

/**
 * Remembers where the work starting now began. Call the returned function
 * when its answer arrives, right before handing the answer to its caller.
 */
export const holdDialogWork = () => {
  const host = current;
  return () => startDialogWork(host);
};

/**
 * Shows a failure in the dialog its work was started from and answers
 * whether that dialog took it. It takes nothing when the work began
 * elsewhere, when nobody knows where it began, or when the dialog has closed
 * or lies under another one: the caller then reports over the page.
 */
export const showDialogFailure = (failure: DialogFailure): boolean => {
  const host = [...hosts].findLast(isOpen);
  if (host === undefined || host !== current) {
    return false;
  }
  host.show(failure);
  return true;
};
