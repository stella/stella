import { type QueryKey, queryOptions } from "@tanstack/react-query";

import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import {
  compareFileInBackground,
  FileComparisonError,
} from "./compare-file-client";
import type { ReviewedFile } from "./skill-changes.logic";

/** Where a review reads the two texts of a changed file. */
export type FileTextSource = {
  load: (
    file: ReviewedFile,
    signal: AbortSignal,
  ) => Promise<{ after: string; before: string; version: string }>;
  /** Reads the list again: it names a version that is gone. */
  onOutdated?: (() => Promise<void>) | undefined;
  /** Names the review and the file with its version. */
  comparisonKey: (file: ReviewedFile) => QueryKey;
};

/** The comparison of one file, read when the reviewer first gets to it. */
export const fileComparisonOptions = (
  { comparisonKey, load, onOutdated }: FileTextSource,
  file: ReviewedFile,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: comparisonKey(file),
      queryFn: async ({ signal }) => {
        const { after, before, version } = await load(file, signal);
        if (version !== file.version) {
          // Other texts than the key names: they belong to another comparison.
          await onOutdated?.();
          return await Promise.reject(
            new FileComparisonError({
              message: "The file changed after it was listed for review",
            }),
          );
        }
        return await compareFileInBackground({ after, before });
      },
      staleTime: Infinity,
      // Comparing thousands of lines to the same lines gains nothing.
      structuralSharing: false,
    }),
    // The key names both contents, so no write makes the comparison stale.
    { type: "independent" },
  );
