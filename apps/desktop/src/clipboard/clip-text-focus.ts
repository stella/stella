import { useState } from "react";

import { useMountEffect } from "@stll/ui/effects";

/** Marks a field of the clip editor that text is typed into. */
const CLIP_TEXT_FIELD_ATTRIBUTE = "data-clip-text-field";

/** What a press may move focus to; a press anywhere else keeps the caret. */
const FOCUS_TAKERS =
  'a,button,input,label,select,textarea,[contenteditable],[role]:not([role="presentation"]),[tabindex]:not([data-slot="scroll-area-viewport"])';

/** Keys that write or move the caret, sent while nothing holds focus. */
const CARET_KEYS = new Set([
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "Backspace",
  "Delete",
]);

const nothingFocused = () =>
  document.activeElement === null || document.activeElement === document.body;

/** The field last typed in, and where its caret was. */
class ClipTextFocus {
  private field: HTMLElement | null = null;
  private range: Range | null = null;

  /** Puts the caret back where it was; false when no field had it. */
  readonly restore = () => {
    const { field, range } = this;
    if (field === null || !field.isConnected) {
      return false;
    }
    if (document.activeElement === field) {
      return true;
    }
    field.focus({ preventScroll: true });
    // An input keeps its own caret; focusing the clip text may move it to
    // the start.
    if (range !== null && field.contains(range.commonAncestorContainer)) {
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    return true;
  };

  private readonly remember = () => {
    const selection = window.getSelection();
    if (
      this.field === null ||
      selection === null ||
      selection.rangeCount === 0
    ) {
      return;
    }
    const range = selection.getRangeAt(0);
    if (this.field.contains(range.commonAncestorContainer)) {
      this.range = range.cloneRange();
    }
  };

  readonly listen = () => {
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    document.addEventListener(
      "focusin",
      ({ target }) => {
        if (
          !(target instanceof HTMLElement) ||
          !target.hasAttribute(CLIP_TEXT_FIELD_ATTRIBUTE)
        ) {
          return;
        }
        if (target !== this.field) {
          this.field = target;
          this.range = null;
        }
      },
      options,
    );
    // A browser may report a moved caret late, or take focus without saying
    // so. What moves the caret is heard at once, so the place is known by then.
    const rememberWhileFocused = () => {
      if (document.activeElement === this.field) {
        this.remember();
      }
    };
    for (const type of [
      "selectionchange",
      "keydown",
      "keyup",
      "input",
      "mouseup",
    ]) {
      document.addEventListener(type, rememberWhileFocused, options);
    }
    document.addEventListener(
      "focusout",
      ({ target }) => {
        if (target === this.field) {
          this.remember();
        }
      },
      options,
    );
    document.addEventListener(
      "mousedown",
      (event) => {
        if (
          this.field !== null &&
          document.activeElement === this.field &&
          event.target instanceof Element &&
          event.target.closest(FOCUS_TAKERS) === null
        ) {
          event.preventDefault();
        }
      },
      options,
    );
    window.addEventListener(
      "focus",
      () => {
        if (nothingFocused()) {
          this.restore();
        }
      },
      { signal: listeners.signal },
    );
    window.addEventListener(
      "keydown",
      (event) => {
        if (
          nothingFocused() &&
          !event.metaKey &&
          !event.ctrlKey &&
          (event.key.length === 1 || CARET_KEYS.has(event.key))
        ) {
          this.restore();
        }
      },
      options,
    );
    return () => {
      listeners.abort();
    };
  };
}

/**
 * Keeps the caret in the clip editor: a press on empty space leaves it, and
 * `restore` puts it back after a control that took focus is done.
 */
export const useClipTextFocus = () => {
  const [focus] = useState(() => new ClipTextFocus());
  useMountEffect(focus.listen);
  return focus.restore;
};
