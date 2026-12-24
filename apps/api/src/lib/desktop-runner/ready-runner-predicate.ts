import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { DESKTOP_RUNNER_HARNESS_STATE } from "@stll/api-contract/desktop-runner";

import { desktopRunners } from "@/api/db/schema";

/**
 * SQL `EXISTS` predicate: whether `(organizationId, userId)` has a freshly
 * connected runner (`last_seen_at >= seenSince`) with a ready harness that
 * connected strictly after `connectedAfter`. Kept under `lib/desktop-runner/`
 * so queue sweeping reads `desktop_runners` through its owning package.
 */
export const hasReadyRunnerConnectedAfterSql = ({
  connectedAfter,
  organizationId,
  seenSince,
  userId,
}: {
  connectedAfter: SQL;
  organizationId: SQL;
  seenSince: Date;
  userId: SQL;
}): SQL => {
  /* oxlint-disable no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- seenSince is a 90 s clock freshness cutoff and connectedAfter is an in-database column reference (chat_queue_holds.created_at), not a round-tripped Date */
  const predicate = sql`EXISTS (
    SELECT 1 FROM ${desktopRunners} r
    WHERE r.user_id = ${userId}
      AND r.organization_id = ${organizationId}
      AND r.connection = 'connected'
      AND r.last_seen_at >= ${seenSince}
      AND r.connected_at > ${connectedAfter}
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(r.harnesses) AS elem
        WHERE elem->>'state' = ${DESKTOP_RUNNER_HARNESS_STATE.ready}
      )
  )`;
  /* oxlint-enable no-truncated-timestamp-comparison/no-truncated-timestamp-comparison */
  return predicate;
};
