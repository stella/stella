import type { Result } from "better-result";
import { eq, inArray, type SQL, sql } from "drizzle-orm";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { chatThreads, desktopRunnerRuns, userFiles } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedUserFileId } from "@/api/lib/safe-id-boundaries";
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

export type CompletionRunMatterSources = {
  readonly safeDb: SafeDb;
  readonly threadId: SafeId<"chatThread">;
  readonly workspaceId: SafeId<"workspace"> | null;
  readonly scopedMatterIds: readonly SafeId<"workspace">[];
  readonly attachmentFileIds: readonly string[];
};

export type CompletionRunMatterResolution =
  | { readonly type: "resolved"; readonly workspaceIds: SafeId<"workspace">[] }
  | { readonly type: "unavailable" };

/**
 * The matters a chat-originated completion run draws on: the chat's own
 * matter, the matters the prompt is scoped to, the thread's `dataWorkspaceIds`
 * (the same thread columns `heldMatterIdsSql` reads for normal runs), and the
 * matters of any attachments sent with the completion. Fails closed
 * (`unavailable`) if the thread or any sent attachment is no longer readable
 * under RLS, and returns `[]` for a readable chat with no matter context.
 */
export const readCompletionRunMatterIds = async ({
  safeDb,
  threadId,
  workspaceId,
  scopedMatterIds,
  attachmentFileIds,
}: CompletionRunMatterSources): Promise<
  Result<CompletionRunMatterResolution, SafeDbError>
> =>
  await safeDb(async (tx) => {
    const [thread] = await tx
      .select({
        workspaceId: chatThreads.workspaceId,
        dataWorkspaceIds: chatThreads.dataWorkspaceIds,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
      .limit(1);

    if (thread === undefined) {
      return { type: "unavailable" as const };
    }

    const uniqueFileIds = [
      ...new Set(attachmentFileIds.map(brandPersistedUserFileId)),
    ];
    const attachmentRows =
      uniqueFileIds.length === 0
        ? []
        : await tx
            .select({
              workspaceId: chatThreads.workspaceId,
              dataWorkspaceIds: chatThreads.dataWorkspaceIds,
            })
            .from(userFiles)
            .innerJoin(chatThreads, eq(chatThreads.id, userFiles.threadId))
            .where(inArray(userFiles.id, uniqueFileIds));

    if (attachmentRows.length !== uniqueFileIds.length) {
      return { type: "unavailable" as const };
    }

    const held = new Set<SafeId<"workspace">>();
    if (workspaceId !== null) {
      held.add(workspaceId);
    }
    if (thread.workspaceId !== null) {
      held.add(thread.workspaceId);
    }
    for (const id of thread.dataWorkspaceIds) {
      held.add(id);
    }
    for (const id of scopedMatterIds) {
      held.add(id);
    }
    for (const row of attachmentRows) {
      if (row.workspaceId !== null) {
        held.add(row.workspaceId);
      }
      for (const id of row.dataWorkspaceIds) {
        held.add(id);
      }
    }
    return { type: "resolved" as const, workspaceIds: [...held] };
  });
