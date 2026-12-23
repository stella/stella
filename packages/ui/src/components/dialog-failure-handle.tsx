"use client";

import { createContext, useContext, useRef, useState } from "react";
import type * as React from "react";

import { useLayoutSyncEffect } from "../effects/effects";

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

type ShowDialogFailure = (failure: DialogFailure) => boolean;

/** What a caller needs to report a failure in its own dialog. */
export type DialogFailureTarget = {
  /**
   * Shows the failure and answers true when the dialog is open with no other
   * dialog over it. On false the caller reports over the page.
   */
  show: ShowDialogFailure;
};

export type DialogFailureHandle = DialogFailureTarget & {
  /** The popup's side of the handle; only the popups call it. */
  bind: (show: ShowDialogFailure) => () => void;
};

const createDialogFailureHandle = (): DialogFailureHandle => {
  let bound: ShowDialogFailure | null = null;
  return {
    bind: (show) => {
      bound = show;
      return () => {
        if (bound === show) {
          bound = null;
        }
      };
    },
    show: (failure) => bound?.(failure) === true,
  };
};

/**
 * For the component that renders the popup: pass the handle to the popup as
 * `failure` and name it when reporting a failure of the dialog's own work.
 */
export const useDialogFailure = (): DialogFailureHandle => {
  const [handle] = useState(createDialogFailureHandle);
  return handle;
};

/** Which dialog a component is in; the popups provide it. */
export const DialogFailureTargetContext =
  createContext<DialogFailureTarget | null>(null);

/**
 * For a component inside a popup: the dialog around it. It takes nothing once
 * the calling component has unmounted, or when there is no dialog around it.
 */
export const useEnclosingDialogFailure = (): DialogFailureTarget => {
  const enclosing = useContext(DialogFailureTargetContext);
  const mountedRef = useRef(false);
  useLayoutSyncEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return {
    show: (failure) => mountedRef.current && enclosing?.show(failure) === true,
  };
};
