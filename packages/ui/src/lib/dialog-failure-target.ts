import { createContext } from "react";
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

/** What a caller needs to report a failure in its own dialog. */
export type DialogFailureTarget = {
  /**
   * Takes the message away as a new attempt starts. The dialog does so itself
   * for a submit and its buttons; work started another way, such as from a
   * picked option, calls it.
   */
  clear: () => void;
  /**
   * Shows the failure and answers true when the dialog is open with no other
   * dialog over it. On false the caller reports over the page.
   */
  show: (failure: DialogFailure) => boolean;
};

/** The popup's side: it can also take back a failure it still shows. */
export type DialogFailurePlace = DialogFailureTarget & {
  withdraw: (failure: DialogFailure) => void;
};

export type DialogFailureHandle = DialogFailurePlace & {
  /** Only the popups call it. */
  bind: (place: DialogFailurePlace) => () => void;
};

/** Which dialog a component is in; the popups provide it. */
export const DialogFailurePlaceContext =
  createContext<DialogFailurePlace | null>(null);
