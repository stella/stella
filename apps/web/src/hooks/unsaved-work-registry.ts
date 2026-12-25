// What `useUnsavedWork` guards on this page, apart from the guard itself: the
// stale-client refresh of every page reads it, and most pages guard nothing.

/** Whether the work is unsaved as of now; may read an editor that reports a
 *  change some time after it was made. */
export type ReadDirty = () => boolean;

type Registration = { readonly isUnsavedNow: ReadDirty };

let registrations: readonly Registration[] = [];

/** Counts the work as unsaved until the returned function is called. */
export const registerUnsavedWork = (
  isUnsavedNow: ReadDirty = () => true,
): (() => void) => {
  const registration = { isUnsavedNow };
  registrations = [...registrations, registration];
  return () => {
    registrations = registrations.filter((other) => other !== registration);
  };
};

export const hasUnsavedWork = (): boolean =>
  registrations.some(({ isUnsavedNow }) => isUnsavedNow());
