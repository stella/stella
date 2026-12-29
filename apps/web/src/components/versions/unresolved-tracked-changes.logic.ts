import type { EntityVersion } from "@/lib/workspaces/queries/entity-versions";

/**
 * Tracked changes left in each compared version. Null for a version that is no
 * comparison or left none; undefined from a server older than this page, since
 * the two are deployed independently.
 */
export type UnresolvedTrackedChangeCounts =
  EntityVersion["unresolvedTrackedChanges"] | undefined;

export const countUnresolvedTrackedChanges = (
  counts: UnresolvedTrackedChangeCounts,
) => (counts ? counts.base + counts.target : 0);
