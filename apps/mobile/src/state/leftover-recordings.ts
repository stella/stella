import { Result } from "better-result";

/**
 * Deletes what an earlier run of the app left behind, on the first call only:
 * before anything records, so no recording of this run is among it. A file
 * that cannot be deleted does not keep the others.
 */
export const clearOnce = (
  leftovers: () => readonly { readonly delete: () => void }[],
) => {
  let cleared = false;
  return () => {
    if (cleared) {
      return;
    }
    cleared = true;
    for (const file of Result.try(leftovers).unwrapOr([])) {
      Result.try(() => {
        file.delete();
      });
    }
  };
};
