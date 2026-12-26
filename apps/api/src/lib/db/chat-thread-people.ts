import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import { CHAT_THREAD_SHARE_TARGET } from "@stll/api-contract/chat-thread-shares";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { chatThreads, chatThreadShares, workspaces } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/**
 * Who may read a chat thread, asked about a named member rather than the
 * caller. No member's connection can answer, since a participant sees only
 * the share that names them. It states what row security asks of the reader
 * themself (`chatDerivedThreadReadCheck`), which `chat-thread-people.db.test.ts`
 * holds it to.
 */

type ThreadMember = {
  organizationId: SafeId<"organization">;
  userId: SQLWrapper;
};

// A matter being deleted is no longer reached here, as in the row policy; a
// null id reaches nothing.
const reachesEvery = (
  { organizationId, userId }: ThreadMember,
  matterIds: SQLWrapper,
): SQL => sql`NOT EXISTS (
  SELECT 1 FROM pg_catalog.unnest(${matterIds}) AS needed(workspace_id)
  WHERE (
    ${memberReachesMatterSql({ organizationId, userId }, sql`needed.workspace_id`)}
    AND EXISTS (
      SELECT 1 FROM ${workspaces} kept
      WHERE kept.id = needed.workspace_id
        AND kept.status <> ${WORKSPACE_STATUS.deleting}
    )
  ) IS NOT TRUE
)`;

/** The thread names this member, through a share or as its owner. */
// sql-perf-allow: bounded by one thread id per caller; the share probe seeks chat_thread_shares_target_key
const namedOnThread = ({ userId }: ThreadMember): SQL => sql`(
  ${chatThreads.userId} = ${userId}
  OR EXISTS (
    SELECT 1 FROM ${chatThreadShares} named
    WHERE named.thread_id = ${chatThreads.id}
      AND named.organization_id = ${chatThreads.organizationId}
      AND named.target_kind = ${CHAT_THREAD_SHARE_TARGET.member}
      AND named.user_id = ${userId}
  )
)`;

/** Whether the member reads the `chat_threads` row in the enclosing statement. */
// sql-perf-allow: bounded by one thread id per caller; the share probes seek chat_thread_shares_target_key
export const memberReadsChatThreadSql = (reader: ThreadMember): SQL<boolean> =>
  sql<boolean>`(
    ${chatThreads.organizationId} = ${reader.organizationId}
    AND (
      ${namedOnThread(reader)}
      OR EXISTS (
        SELECT 1 FROM ${chatThreadShares} matter_share
        WHERE matter_share.thread_id = ${chatThreads.id}
          AND matter_share.organization_id = ${chatThreads.organizationId}
          AND matter_share.target_kind = ${CHAT_THREAD_SHARE_TARGET.matter}
          AND matter_share.workspace_id = ${chatThreads.workspaceId}
      )
    )
    AND (
      ${chatThreads.workspaceId} IS NULL
      OR ${memberReachesMatterSql(reader, chatThreads.workspaceId)}
    )
    AND ${reachesEvery(reader, chatThreads.dataWorkspaceIds)}
    AND (
      ${chatThreads.userId} = ${reader.userId}
      OR ${reachesEvery(reader, chatThreads.contextMatterIds)}
    )
  )`;
