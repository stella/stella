"use client";

import { createContext, useContext, useRef, useState } from "react";
import type * as React from "react";

import { useLayoutSyncEffect } from "../effects/effects";
import { DialogFailurePlaceContext } from "../lib/dialog-failure-target";
import type {
  DialogFailure,
  DialogFailureHandle,
} from "../lib/dialog-failure-target";
import { isTopDialog, trackDialog } from "../lib/open-dialogs";
import { Button } from "./button";
import { useDialogFailure } from "./dialog-failure-handle";
import { ScrollArea } from "./scroll-area";

const FOOTER_SELECTOR =
  '[data-slot="dialog-footer"], [data-slot="alert-dialog-footer"], [data-slot="sheet-footer"]';
const FAILURE_SELECTOR = '[data-slot="dialog-failure"]';

type ShownFailure = {
  clear: () => void;
  failure: DialogFailure;
  place: "above-footer" | "end";
};

const PRESSABLE_SELECTOR =
  'button, [role="button"], [role="menuitem"], [role="option"]';

/** Enter starts work unless it breaks a line or picks a candidate word. */
const isEnterPress = (event: KeyboardEvent) =>
  event.key === "Enter" &&
  !event.isComposing &&
  (event.ctrlKey ||
    event.metaKey ||
    !(event.target instanceof HTMLTextAreaElement));

const ShownFailureContext = createContext<ShownFailure | null>(null);

type DialogFailureScopeProps = React.PropsWithChildren<{
  handle: DialogFailureHandle | undefined;
}>;

/**
 * Wraps the content of every dialog popup. The message stays until the next
 * press of a control, Enter or submit in this dialog or a menu it opened, or
 * until the dialog closes: what follows is a new try with its own outcome. The
 * popups own this; a dialog's content never renders it.
 */
export const DialogFailureScope = ({
  children,
  handle: givenHandle,
}: DialogFailureScopeProps) => {
  const ownHandle = useDialogFailure();
  const handle = givenHandle ?? ownHandle;
  const [shown, setShown] = useState<ShownFailure | null>(null);
  const markerRef = useRef<HTMLSpanElement>(null);

  useLayoutSyncEffect(() => {
    const popup = markerRef.current?.parentElement;
    if (!popup) {
      return undefined;
    }
    const clear = () => setShown(null);
    const unbind = handle.bind({
      show: (failure) => {
        if (!isTopDialog(popup)) {
          return false;
        }
        setShown({
          clear: () => {
            // The pressed button goes away with the message.
            popup.focus();
            clear();
          },
          failure,
          place:
            popup.querySelector(FOOTER_SELECTOR) === null
              ? "end"
              : "above-footer",
        });
        return true;
      },
      withdraw: (failure) =>
        setShown((current) => (current?.failure === failure ? null : current)),
    });
    const onTry = (event: Event) => {
      const { target } = event;
      if (
        !(target instanceof Element) ||
        !isTopDialog(popup) ||
        // The message's own action clears it once it has run; removing the
        // button here would take the press away from it.
        target.closest(FAILURE_SELECTOR) !== null
      ) {
        return;
      }
      if (event.type !== "click" || target.closest(PRESSABLE_SELECTOR)) {
        clear();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEnterPress(event)) {
        onTry(event);
      }
    };
    // Captured on the document: a try clears the last message before its own
    // handler can report a new one, and a menu of this dialog is outside the
    // popup. Behind an open dialog nothing else can be pressed.
    document.addEventListener("click", onTry, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("submit", onTry, true);
    const untrack = trackDialog(popup, clear);
    return () => {
      untrack();
      unbind();
      document.removeEventListener("click", onTry, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("submit", onTry, true);
    };
  }, [handle]);

  return (
    <DialogFailurePlaceContext value={handle}>
      <ShownFailureContext value={shown}>
        {children}
        <DialogFailureMessage place="end" />
        <span hidden ref={markerRef} />
      </ShownFailureContext>
    </DialogFailurePlaceContext>
  );
};

const reveal = (message: HTMLElement | null) => {
  message?.scrollIntoView({ block: "nearest" });
};

/**
 * The message itself, at the one place it belongs in this dialog. It is an
 * alert inserted with its text. A live region kept in every popup would make
 * the dialogs under an open one readable again: Base UI hides everything
 * outside the open popup except what holds an `aria-live` element.
 */
export const DialogFailureMessage = ({
  place,
}: Pick<ShownFailure, "place">) => {
  const shown = useContext(ShownFailureContext);
  if (shown?.place !== place) {
    return null;
  }
  const {
    clear,
    failure: { action, description, title },
  } = shown;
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
