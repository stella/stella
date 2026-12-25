/**
 * Whether a person cannot use the control. A button that says why it is off
 * stays focusable and has `aria-disabled` alone, so its `disabled` attribute
 * says nothing about it.
 */
export const isControlDisabled = (control: Element): boolean =>
  control.matches(':disabled, [aria-disabled="true"]');
