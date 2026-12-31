import { stripDirectionalControls } from "../components/bidi-text";

/**
 * What the person types to confirm `confirmation`, as a one-line field can
 * hold it: a name copied from an isolated label can include its direction
 * controls, and a line break never survives in the field.
 */
export const textToType = (confirmation: string): string =>
  stripDirectionalControls(confirmation).replaceAll(/[\r\n]+/gu, " ");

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
