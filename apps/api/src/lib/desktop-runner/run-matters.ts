import { type SQL, sql } from "drizzle-orm";

import { chatThreads, desktopRunnerRuns } from "@/api/db/schema";
import { memberReachesMattersSql } from "@/api/lib/workspaces/authorized-workspace-ids";

const runs = desktopRunnerRuns;

/**
 * The matters a run holds: those its token reaches, and those its `run.start`
 * draws on, which are its chat's own matter and the matters whose content the
 * chat's history embeds. A chat pinned to some matters may live in another,
 * so neither list contains the other. A completion holds none: it belongs to
 * no chat, reaches no matter, and is open for a minute and a half at most.
 */
const heldMatterIdsSql = sql`(${runs.workspaceIds} || coalesce((
    SELECT pg_catalog.array_remove(
      pg_catalog.array_append(${chatThreads.dataWorkspaceIds}, ${chatThreads.workspaceId}),
      NULL
    )::text[]
    FROM ${chatThreads}
    WHERE ${chatThreads.id} = ${runs.chatThreadId}
  ), '{}'::text[]))`;

/**
 * Whether the member a run works for still reaches every matter it holds,
 * asked of the matter-access rule the member's own requests and the run's
 * tool calls follow.
 */
export const runReachesItsMattersSql = (): SQL<boolean> =>
  memberReachesMattersSql(
    { organizationId: runs.organizationId, userId: runs.userId },
    heldMatterIdsSql,
  );
