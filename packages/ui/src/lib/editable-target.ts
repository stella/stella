/**
 * Whether an event's target, or the focused element, is a control the person
 * writes in. Page-wide key handlers stay out of it, and nothing that returns
 * the focus on its own takes the caret from it.
 */
export const isEditableEventTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
};
