/**
 * An edited field's value, or `undefined` when it is still the one the form
 * opened with. A request leaves an undefined field out, so a colleague's
 * change to a field this edit did not touch stays in place.
 */
export const changedValue = <T>(original: T, next: T): T | undefined =>
  next === original ? undefined : next;
