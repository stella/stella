import { type SQL, sql } from "drizzle-orm";

import { chatThreads, desktopRunnerRuns } from "@/api/db/schema";
import { memberReachesMattersSql } from "@/api/lib/workspaces/authorized-workspace-ids";

const runs = desktopRunnerRuns;

/**
 * The matters a run holds: those its token or completion payload reaches, and
 * those its `run.start` draws on, which are its chat's own matter and the
 * matters whose content the chat's history embeds. A chat pinned to some
 * matters may live in another, so neither list contains the other. Background
 * completions with no matter context leave `workspaceIds` empty.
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
