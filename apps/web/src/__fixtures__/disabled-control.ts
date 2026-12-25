import { panic } from "better-result";

// A `Button` is disabled in one of two forms: natively (`disabled`), or, when
// it carries a tooltip or must keep focus, accessibly (`aria-disabled`), which
// stays hoverable while its activation is blocked. A test that reads only one
// of the two misses the other form, and a "not disabled" wait on it passes
// before the control is usable.
export const isDisabledControl = (control: HTMLElement): boolean =>
  control.hasAttribute("disabled") ||
  control.getAttribute("aria-disabled") === "true";

/**
 * Presses a control once it can be pressed. `find` looks for it again on every
 * try, so the control that is pressed is the one on the page at that moment,
 * and not one a later render replaced; the rule `control-state-owner` refuses
 * a `find` that returns an element found before.
 */
export const pressWhenEnabled = async (
  find: () => HTMLElement,
): Promise<void> => {
  // The library binds to the document, which a test file registers first.
  const { act, fireEvent, waitFor } = await import("@testing-library/react");
  const control = await waitFor(() => {
    const found = find();
    return isDisabledControl(found)
      ? panic(`The control is still disabled: ${found.textContent}`)
      : found;
  });
  await act(async () => {
    fireEvent.click(control);
    await Promise.resolve();
  });
};
