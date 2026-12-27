import { Result } from "better-result";

type Leftover = { readonly delete: () => void };

/** Deletes every file it can. Whether all of them are gone. */
const clear = (leftovers: () => readonly Leftover[]): boolean =>
  Result.try(leftovers)
    .map((files) =>
      files
        .map((file) =>
          Result.try(() => {
            file.delete();
          }).isOk(),
        )
        .every(Boolean),
    )
    .unwrapOr(false);

/**
 * Deletes what an earlier run of the app left behind, on the first call only:
 * before anything records, so no recording of this run is among it. A file
 * that cannot be deleted does not keep the others. Whether all of it is gone.
 */
export const clearOnce = (leftovers: () => readonly Leftover[]) => {
  let cleared: boolean | undefined;
  return (): boolean => {
    cleared ??= clear(leftovers);
    return cleared;
  };
};
