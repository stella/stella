import type * as React from "react";

/**
 * Where a composer's text is typed. Focus inside it is what a tap on one of
 * the composer's action buttons keeps.
 */
const COMPOSER_TEXT_SELECTOR = '[data-slot="composer-text"]';

/**
 * The action button a press inside `container` lands on, when pressing it
 * should leave the focus where it is. A control that opens a popup (a menu,
 * a listbox, a dialog) is never one: its popup takes the focus, and the
 * keyboard reaches it the same way.
 */
const focusKeepingButton = (
  target: EventTarget,
  container: Element,
): Element | null => {
  if (!(target instanceof Element)) {
    return null;
  }
  const button = target.closest('button, [role="button"]');
  if (button === null || !container.contains(button)) {
    return null;
  }
  const popup = button.getAttribute("aria-haspopup");
  return popup === null || popup === "false" ? button : null;
};

const composerTextFocused = (document: Document): boolean => {
  const active = document.activeElement;
  return active !== null && active.closest(COMPOSER_TEXT_SELECTOR) !== null;
};

/**
 * Holds back the focus change a press on a composer's action button would
 * make while the composer's text has the focus.
 */
const keepTextFocus = (event: React.MouseEvent<HTMLElement>) => {
  if (
    focusKeepingButton(event.target, event.currentTarget) !== null &&
    composerTextFocused(event.currentTarget.ownerDocument)
  ) {
    event.preventDefault();
  }
};

/**
 * Pressing a composer's action button (send, stop, dictate, a toggle) while
 * typing keeps the text focused, so a phone's keyboard and the caret stay
 * where they are. The click itself still fires.
 *
 * `pointerdown` alone is not enough: iOS Safari still moves the focus on the
 * compatibility `mousedown` it fires after it, so that is held back too.
 * Both only while the text has the focus: otherwise a press focuses the
 * button as usual.
 */
export const COMPOSER_KEEP_TEXT_FOCUS_HANDLERS = {
  onPointerDown: keepTextFocus,
  onMouseDown: keepTextFocus,
} as const;
