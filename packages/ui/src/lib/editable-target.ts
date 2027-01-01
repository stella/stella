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

/**
 * Spread on controls that put a person's speech into a field while they show:
 * the person is writing, although a button there holds the focus, or nothing.
 */
export const SPEECH_TO_FIELD = { "data-speech-to-field": "" } as const;

const isPersonWriting = (page: Document): boolean => {
  if (page.querySelector("[data-speech-to-field]") !== null) {
    return true;
  }
  let active = page.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  // What holds the focus inside a frame cannot be read from here.
  return active?.tagName === "IFRAME" || isEditableEventTarget(active);
};

/**
 * `ref` for a control that takes the focus when it appears unasked, in place
 * of `autoFocus`. While the person writes somewhere, the focus stays there: a
 * space or Enter meant for their text would press the control instead.
 *
 * It runs each time the ref is attached, not once per control: pass it as it
 * is, on an element whose other refs do not change.
 */
export const focusUnlessWriting = (
  control: HTMLElement | null,
  options?: FocusOptions,
): void => {
  if (control !== null && !isPersonWriting(control.ownerDocument)) {
    control.focus(options);
  }
};
