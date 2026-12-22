import { isEditableEventTarget } from "@/lib/hotkeys";

const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Alt",
  "AltGraph",
  "Control",
  "Meta",
  "Shift",
]);

/**
 * Reports a person who, from now on, goes to an editable field or types into
 * one. Focus alone does not say so: a dialog that closes hands its focus back
 * to a field nobody went to. So a field that gains the focus counts only after
 * a press or a key of the person's own. Returns what ends the watch.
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
    ({ key, repeat }) => {
      // The shortcut that asked is still held down.
      if (!repeat && !MODIFIER_KEYS.has(key)) {
        hasActed = true;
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
  document.addEventListener("beforeinput", onMovedOn, options);

  return () => watch.abort();
};
