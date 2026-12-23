"use client";

import { useContext, useRef, useState } from "react";

import { useLayoutSyncEffect } from "../effects/effects";
import { DialogFailurePlaceContext } from "../lib/dialog-failure-target";
import type {
  DialogFailure,
  DialogFailureHandle,
  DialogFailurePlace,
  DialogFailureTarget,
} from "../lib/dialog-failure-target";

export type { DialogFailureHandle, DialogFailureTarget };

const createDialogFailureHandle = (): DialogFailureHandle => {
  let bound: DialogFailurePlace | null = null;
  return {
    bind: (place) => {
      bound = place;
      return () => {
        if (bound === place) {
          bound = null;
        }
      };
    },
    clear: () => bound?.clear(),
    show: (failure) => bound?.show(failure) === true,
    withdraw: (failure) => bound?.withdraw(failure),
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

/**
 * For a component inside a popup: the dialog around it. The failure goes with
 * the calling component, and nothing is taken once it has unmounted or when
 * there is no dialog around it.
 */
export const useEnclosingDialogFailure = (): DialogFailureTarget => {
  const enclosing = useContext(DialogFailurePlaceContext);
  const mountedRef = useRef(false);
  const shownRef = useRef<DialogFailure | null>(null);
  useLayoutSyncEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (shownRef.current !== null) {
        enclosing?.withdraw(shownRef.current);
        shownRef.current = null;
      }
    };
  }, [enclosing]);
  return {
    clear: () => enclosing?.clear(),
    show: (failure) => {
      if (!mountedRef.current || enclosing?.show(failure) !== true) {
        return false;
      }
      shownRef.current = failure;
      return true;
    },
  };
};
