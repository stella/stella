"use client";

import { createContext, useContext, useRef, useState } from "react";
import type * as React from "react";

import { useLayoutSyncEffect } from "../effects/effects";
import { isTopDialog, trackDialog } from "../lib/open-dialogs";
import { Button } from "./button";
import {
  DialogFailureTargetContext,
  useDialogFailure,
} from "./dialog-failure-handle";
import type {
  DialogFailure,
  DialogFailureHandle,
} from "./dialog-failure-handle";
import { ScrollArea } from "./scroll-area";

const FOOTER_SELECTOR =
  '[data-slot="dialog-footer"], [data-slot="alert-dialog-footer"], [data-slot="sheet-footer"]';
const FAILURE_SELECTOR = '[data-slot="dialog-failure"]';

type ShownFailure = DialogFailure & {
  clear: () => void;
  place: "above-footer" | "end";
};

const ShownFailureContext = createContext<ShownFailure | null>(null);

type DialogFailureScopeProps = React.PropsWithChildren<{
  handle: DialogFailureHandle | undefined;
}>;

/**
 * Wraps the content of every dialog popup. The message stays until the next
 * try (a press in the footer, any button where there is no footer, or a
 * submit) or until the dialog closes. The popups own this; a dialog's content
 * never renders it.
 */
export const DialogFailureScope = ({
  children,
  handle: givenHandle,
}: DialogFailureScopeProps) => {
  const ownHandle = useDialogFailure();
  const handle = givenHandle ?? ownHandle;
  const [failure, setFailure] = useState<ShownFailure | null>(null);
  const markerRef = useRef<HTMLSpanElement>(null);

  useLayoutSyncEffect(() => {
    const popup = markerRef.current?.parentElement;
    if (!popup) {
      return undefined;
    }
    const clear = () => setFailure(null);
    const unbind = handle.bind((next) => {
      if (!isTopDialog(popup)) {
        return false;
      }
      setFailure({
        ...next,
        clear: () => {
          // The pressed button goes away with the message.
          popup.focus();
          clear();
        },
        place:
          popup.querySelector(FOOTER_SELECTOR) === null
            ? "end"
            : "above-footer",
      });
      return true;
    });
    const onClick = ({ target }: MouseEvent) => {
      if (
        !(target instanceof Element) ||
        target.closest("button") === null ||
        // The message's own action clears it once it has run; removing the
        // button here would take the press away from it.
        target.closest(FAILURE_SELECTOR) !== null
      ) {
        return;
      }
      if (
        target.closest(FOOTER_SELECTOR) !== null ||
        popup.querySelector(FOOTER_SELECTOR) === null
      ) {
        clear();
      }
    };
    // Captured on the popup, so a try clears the last message before its own
    // handler can report a new one.
    popup.addEventListener("click", onClick, true);
    popup.addEventListener("submit", clear, true);
    const untrack = trackDialog(popup, clear);
    return () => {
      untrack();
      unbind();
      popup.removeEventListener("click", onClick, true);
      popup.removeEventListener("submit", clear, true);
    };
  }, [handle]);

  return (
    <DialogFailureTargetContext value={handle}>
      <ShownFailureContext value={failure}>
        {children}
        <DialogFailureMessage place="end" />
        <span hidden ref={markerRef} />
      </ShownFailureContext>
    </DialogFailureTargetContext>
  );
};

const reveal = (message: HTMLElement | null) => {
  message?.scrollIntoView({ block: "nearest" });
};

/** The message itself, at the one place it belongs in this dialog. */
export const DialogFailureMessage = ({
  place,
}: Pick<ShownFailure, "place">) => {
  const failure = useContext(ShownFailureContext);
  if (failure?.place !== place) {
    return null;
  }
  const { action, clear, description, title } = failure;
  return (
    <div
      className="text-destructive-foreground shrink-0 text-sm wrap-anywhere whitespace-pre-wrap"
      data-slot="dialog-failure"
      ref={reveal}
      role="alert"
    >
      {/* A long message scrolls in itself, so the buttons below stay in view. */}
      <ScrollArea
        axis="vertical"
        className="h-auto [&_[data-slot=scroll-area-viewport]]:max-h-[30dvh]"
      >
        <div className="flex flex-col items-start gap-1 px-6 py-3">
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
      </ScrollArea>
    </div>
  );
};
