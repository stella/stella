import { type QueryKey, queryOptions } from "@tanstack/react-query";

import { compareFileInBackground } from "./compare-file-client";
import type { ReviewedFile } from "./skill-changes.logic";

/** Where a review reads the two texts of a changed file. */
export type FileTextSource = {
  load: (
    file: ReviewedFile,
    signal: AbortSignal,
  ) => Promise<{ after: string; before: string }>;
  /** Names the review and the file with its version. */
  comparisonKey: (file: ReviewedFile) => QueryKey;
};

/** The comparison of one file, read when the reviewer first gets to it. */
export const fileComparisonOptions = (
  { comparisonKey, load }: FileTextSource,
  file: ReviewedFile,
) =>
  queryOptions({
    queryKey: comparisonKey(file),
    queryFn: async ({ signal }) =>
      await compareFileInBackground(await load(file, signal)),
    // The key names both contents, so an answer never goes out of date.
    staleTime: Infinity,
    // Comparing thousands of lines to the same lines gains nothing.
    structuralSharing: false,
  });
