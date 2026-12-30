import { stripDirectionalControls } from "../components/bidi-text";

/**
 * What the person types to confirm `confirmation`, as a one-line field can
 * hold it: a name copied from an isolated label can include its direction
 * controls, and a line break never survives in the field.
 */
export const textToType = (confirmation: string): string =>
  stripDirectionalControls(confirmation).replaceAll(/[\r\n]+/gu, " ");

/**
 * What takes the focus where typing comes first. On a touch screen the field
 * would open a keyboard over the text, so its dialog does. Asked of the screen:
 * a dialog opened by its `open` alone is not told what opened it.
 */
export const typingFocus = (
  field: HTMLInputElement | null,
): HTMLElement | null =>
  window.matchMedia("(pointer: coarse)").matches
    ? (field?.closest<HTMLElement>('[role="alertdialog"], [role="dialog"]') ??
      null)
    : field;

export const destructiveConfirmationState = ({
  confirmation,
  value,
}: {
  confirmation: string;
  value: string;
}) => {
  const expected = textToType(confirmation);
  const typed = stripDirectionalControls(value);
  const confirmed = expected.length > 0 && typed === expected;
  return { confirmed, invalid: typed.length >= expected.length && !confirmed };
};
