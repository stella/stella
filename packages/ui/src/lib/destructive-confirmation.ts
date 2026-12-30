import { stripDirectionalControls } from "../components/bidi-text";

/** A name copied from an isolated label can include its direction controls. */
export const destructiveConfirmationState = ({
  confirmation,
  value,
}: {
  confirmation: string;
  value: string;
}) => {
  const expected = stripDirectionalControls(confirmation);
  const typed = stripDirectionalControls(value);
  const confirmed = expected.length > 0 && typed === expected;
  return { confirmed, invalid: typed.length >= expected.length && !confirmed };
};
