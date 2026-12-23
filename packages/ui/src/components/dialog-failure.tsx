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

/** Buttons that fill something in or open it, and so correct a failure. */
const FORM_CONTROL_SELECTOR = [
  "[aria-expanded]",
  "[aria-haspopup]",
  "[aria-pressed]",
  '[role="checkbox"]',
  '[role="combobox"]',
  '[role="gridcell"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
  // A button in a field, such as one that clears it.
  '[data-slot="input-group"] *',
  '[data-slot="number-input"] *',
  '[data-slot="secret-input"] *',
  '[data-slot="date-picker-popup"] *',
].join(", ");

/** A press that starts work: an action button here, or an item of a menu. */
const isAction = (popup: HTMLElement, target: Element) => {
  const pressed = target.closest('button, [role="button"], [role="menuitem"]');
  return (
    pressed !== null &&
    !pressed.matches(FORM_CONTROL_SELECTOR) &&
    // A menu stands outside the popup, and so do the notices, which are not
    // this dialog's.
    (popup.contains(pressed) || pressed.getAttribute("role") === "menuitem")
  );
};

/** Enter in a field of this dialog, unless it breaks a line or picks a word. */
const isEnterInField = (popup: HTMLElement, event: KeyboardEvent) =>
  event.key === "Enter" &&
  !event.isComposing &&
  event.target instanceof Element &&
  popup.contains(event.target) &&
  !event.target.matches(`button, a, ${FORM_CONTROL_SELECTOR}`) &&
  (event.ctrlKey ||
    event.metaKey ||
    !(event.target instanceof HTMLTextAreaElement));

const ShownFailureContext = createContext<ShownFailure | null>(null);

type DialogFailureScopeProps = React.PropsWithChildren<{
  handle: DialogFailureHandle | undefined;
}>;

/**
 * Wraps the content of every dialog popup. The message stays while the person
 * corrects what it is about, and goes when a new attempt starts (a submit,
 * Enter in a field, an action button here or an item of a menu) or the dialog
 * closes. The popups own this; a dialog's content never renders it.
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
      clear,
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
    const onClick = ({ target }: MouseEvent) => {
      if (
        target instanceof Element &&
        isTopDialog(popup) &&
        // The message's own action clears it once it has run; removing the
        // button here would take the press away from it.
        target.closest(FAILURE_SELECTOR) === null &&
        isAction(popup, target)
      ) {
        clear();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEnterInField(popup, event)) {
        clear();
      }
    };
    // Captured, so an attempt clears the last message before its own handler
    // can report a new one.
    document.addEventListener("click", onClick, true);
    popup.addEventListener("keydown", onKeyDown, true);
    popup.addEventListener("submit", clear, true);
    const untrack = trackDialog(popup, clear);
    return () => {
      untrack();
      unbind();
      document.removeEventListener("click", onClick, true);
      popup.removeEventListener("keydown", onKeyDown, true);
      popup.removeEventListener("submit", clear, true);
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
