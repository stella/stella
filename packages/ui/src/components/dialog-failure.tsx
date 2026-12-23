"use client";

import { createContext, useContext, useRef, useState } from "react";
import type * as React from "react";

import { useLayoutSyncEffect } from "../effects/effects";
import { Button } from "./button";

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

type DialogFailureHost = {
  popup: HTMLElement;
  /** Whether a person has pressed or submitted something in the dialog. */
  used: boolean;
  show: (failure: DialogFailure) => void;
};

/** Mounted popups, the one opened last at the end. */
const hosts = new Set<DialogFailureHost>();

/**
 * Shows a failure in the dialog it belongs to and answers whether one took
 * it. An open dialog is modal, so once it has been used, what fails is its
 * own work. A dialog that is closing, or was never used, takes nothing: the
 * caller then reports the failure over the page.
 */
export const showDialogFailure = (failure: DialogFailure): boolean => {
  const host = [...hosts].findLast(({ popup }) => "open" in popup.dataset);
  if (host === undefined || !host.used) {
    return false;
  }
  host.show(failure);
  return true;
};

const FOOTER_SELECTOR =
  '[data-slot="dialog-footer"], [data-slot="alert-dialog-footer"], [data-slot="sheet-footer"]';

type ShownFailure = DialogFailure & {
  clear: () => void;
  place: "above-footer" | "end";
};

const DialogFailureContext = createContext<ShownFailure | null>(null);

/**
 * Wraps the content of every dialog popup. The message stays until the next
 * try: a press in the footer (any button where there is no footer) or a
 * submit. The popups own this; a dialog's content never renders it.
 */
export const DialogFailureScope = ({ children }: React.PropsWithChildren) => {
  const [failure, setFailure] = useState<ShownFailure | null>(null);
  const markerRef = useRef<HTMLSpanElement>(null);

  useLayoutSyncEffect(() => {
    const popup = markerRef.current?.parentElement;
    if (!popup) {
      return undefined;
    }
    const host: DialogFailureHost = {
      popup,
      used: false,
      show: (next) =>
        setFailure({
          ...next,
          clear: () => setFailure(null),
          place:
            popup.querySelector(FOOTER_SELECTOR) === null
              ? "end"
              : "above-footer",
        }),
    };
    const onSubmit = () => {
      host.used = true;
      setFailure(null);
    };
    const onClick = ({ target }: MouseEvent) => {
      host.used = true;
      if (
        !(target instanceof Element) ||
        target.closest("button") === null ||
        // The message's own action clears it once it has run; removing the
        // button here would take the press away from it.
        target.closest('[data-slot="dialog-failure"]') !== null
      ) {
        return;
      }
      if (
        target.closest(FOOTER_SELECTOR) !== null ||
        popup.querySelector(FOOTER_SELECTOR) === null
      ) {
        setFailure(null);
      }
    };
    const onKeyDown = () => {
      host.used = true;
    };
    // Captured on the popup, so a try clears the last message before its own
    // handler can report a new one.
    popup.addEventListener("click", onClick, true);
    popup.addEventListener("keydown", onKeyDown, true);
    popup.addEventListener("submit", onSubmit, true);
    hosts.add(host);
    return () => {
      hosts.delete(host);
      popup.removeEventListener("click", onClick, true);
      popup.removeEventListener("keydown", onKeyDown, true);
      popup.removeEventListener("submit", onSubmit, true);
    };
  }, []);

  return (
    <DialogFailureContext value={failure}>
      {children}
      <DialogFailureMessage place="end" />
      <span hidden ref={markerRef} />
    </DialogFailureContext>
  );
};

/** The message itself, at the one place it belongs in this dialog. */
export const DialogFailureMessage = ({
  place,
}: Pick<ShownFailure, "place">) => {
  const failure = useContext(DialogFailureContext);
  if (failure?.place !== place) {
    return null;
  }
  const { action, clear, description, title } = failure;
  return (
    <div
      className="text-destructive-foreground flex shrink-0 flex-col items-start gap-1 px-6 py-3 text-sm wrap-anywhere whitespace-pre-wrap"
      data-slot="dialog-failure"
      role="alert"
    >
      <div className="font-medium">{title}</div>
      {description !== undefined && description !== null && (
        <div>{description}</div>
      )}
      {action && (
        <Button
          onClick={(event) => {
            clear();
            action.onClick?.(event);
          }}
          size="xs"
          variant="outline"
        >
          {action.label}
        </Button>
      )}
    </div>
  );
};
