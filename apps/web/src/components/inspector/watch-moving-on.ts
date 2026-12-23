import { isEditableEventTarget } from "@stll/ui/editable-target";

const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Alt",
  "AltGraph",
  "Control",
  "Meta",
  "Shift",
]);

/** What a key reports when it starts a character rather than finishing one: an
 *  accent that waits for its letter, or a key an input method takes. */
const COMPOSING_KEYS: ReadonlySet<string> = new Set(["Dead", "Process"]);

/** Control or Command make a key a shortcut. Alt does not: accents are typed
 *  with it, and Windows reports AltGraph as Control and Alt together. */
const isShortcut = ({ altKey, ctrlKey, metaKey }: KeyboardEvent): boolean =>
  metaKey || (ctrlKey && !altKey);

/**
 * Reports a person who, from now on, goes to an editable field or types into
 * one. Focus alone does not say so: a dialog that closes hands its focus back
 * to a field nobody went to. So a field that gains the focus counts only after
 * a press or a key of the person's own. A key press that asked has passed
 * these listeners by the time they are added, and its repeats do not count.
 * Returns what ends the watch.
 */
export const watchMovingOn = (onMovedOn: () => void): (() => void) => {
  const watch = new AbortController();
  const options = { capture: true, signal: watch.signal };
  let hasActed = false;

  document.addEventListener(
    "pointerdown",
    ({ target }) => {
      hasActed = true;
      // A press in the field that already has the caret moves no focus.
      if (isEditableEventTarget(target)) {
        onMovedOn();
      }
    },
    options,
  );
  document.addEventListener(
    "keydown",
    (event) => {
      const { key, repeat, target } = event;
      if (repeat || MODIFIER_KEYS.has(key)) {
        return;
      }
      hasActed = true;
      // The field changes only with a later key, yet writing has begun.
      if (
        COMPOSING_KEYS.has(key) &&
        !isShortcut(event) &&
        isEditableEventTarget(target)
      ) {
        onMovedOn();
      }
    },
    options,
  );
  document.addEventListener(
    "focusin",
    ({ target }) => {
      if (hasActed && isEditableEventTarget(target)) {
        onMovedOn();
      }
    },
    options,
  );
  document.addEventListener("compositionstart", onMovedOn, options);
  document.addEventListener("beforeinput", onMovedOn, options);

  return () => watch.abort();
};
