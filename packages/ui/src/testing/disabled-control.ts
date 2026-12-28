/**
 * Does this control present as disabled? A button with a reason can still
 * receive focus, so checking the native attribute alone misses it. This reads
 * the declared state even when a press can explain why the action is off.
 */
export const isDisabledControl = (control: Element): boolean =>
  control.hasAttribute("disabled") ||
  control.getAttribute("aria-disabled") === "true";
