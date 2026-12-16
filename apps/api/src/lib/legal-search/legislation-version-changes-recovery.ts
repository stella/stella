import { Result } from "better-result";

import { refreshVersionChanges } from "@/api/lib/legal-search/legislation-version-changes";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const VERSION_CHANGES_REFRESH_FAILURE = failureSink({
  event: "legislation.version_changes.refresh_failed",
  expected: [],
});

/** The corpus write stays committed; a replay or backfill retries its projection. */
export const recoverVersionChanges = async (
  options: Parameters<typeof refreshVersionChanges>[0],
): Promise<void> => {
  const refreshed = (
    await Result.tryPromise({
      try: async () => await refreshVersionChanges(options),
      catch: (cause) => cause,
    })
  ).andThen((outcome) => outcome);
  if (refreshed.isErr()) {
    // The version written comes first; the ones it closed share its Work.
    const documentId = options.around?.at(0);
    observeFailure(refreshed.error, {
      sink: VERSION_CHANGES_REFRESH_FAILURE,
      ctx: {
        step: "legislation.versionChanges",
        ...(documentId === undefined ? {} : { documentId }),
      },
    });
  }
};
