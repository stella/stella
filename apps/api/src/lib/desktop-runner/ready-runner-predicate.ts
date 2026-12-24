import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { desktopRunners } from "@/api/db/schema";

/**
 * SQL `EXISTS` predicate mirroring `!routeWaitsForComputer(routeLocalRun(...))`:
 * whether `(organizationId, userId)` has a freshly connected runner
 * (`last_seen_at >= seenSince`) that can be chosen for the target (matching
 * `folderDesktopId` when set) and has reported about `harness` (any state).
 * Kept under `lib/desktop-runner/` so queue release reads `desktop_runners`
 * through its owning package.
 */
export const hasDefiniteComputerRouteSql = ({
  folderDesktopId,
  harness,
  organizationId,
  seenSince,
  userId,
}: {
  folderDesktopId: SQL;
  harness: SQL;
  organizationId: SQL;
  seenSince: Date;
  userId: SQL;
}): SQL => {
  /* oxlint-disable no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- seenSince is a 90 s runner-lease freshness cutoff from the clock, not a round-tripped row timestamp */
  const predicate = sql`EXISTS (
    SELECT 1 FROM ${desktopRunners} r
    WHERE r.user_id = ${userId}
      AND r.organization_id = ${organizationId}
      AND r.connection = 'connected'
      AND r.last_seen_at >= ${seenSince}
      AND (${folderDesktopId} IS NULL OR r.desktop_id::text = ${folderDesktopId})
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(r.harnesses) AS elem
        WHERE elem->>'id' = ${harness}
      )
  )`;
  /* oxlint-enable no-truncated-timestamp-comparison/no-truncated-timestamp-comparison */
  return predicate;
};
