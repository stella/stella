import { Result } from "better-result";

import type { OwedWorkKind } from "@/api/db/schema";
import {
  chatCommentMentionWork,
  chatCommentWork,
  chatSharedWork,
} from "@/api/lib/chat/comment-notifications";
import { taskCommentWork } from "@/api/lib/entities/comments/audience";
import { documentCommentMentionWork } from "@/api/lib/entities/comments/document-mention-work";
import { taskCommentMentionWork } from "@/api/lib/entities/comments/mention-work";
import { draftKeptWork } from "@/api/lib/entities/draft-kept-news";
import { versionDiffWork } from "@/api/lib/entity-versions/version-diff-work";
import {
  defineOwedWork,
  drainOwedWork,
  type OwedWork,
} from "@/api/lib/idempotency/owed-work";
import { commentMentionWork } from "@/api/lib/lists/comment-mention-work";
import { tokenRevocationWork } from "@/api/lib/mcp-upstream/token-revocation-work";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { signalEventWork } from "@/api/lib/signals/event-notifications";
import { taskAssignedWork } from "@/api/lib/tasks/assignment-notifications";
import { heldUploadWork } from "@/api/lib/uploads/held-upload-work";

export const RUN_OWED_WORK_TASK = "owedWork.run" as const;

/** Rows per run: each is worked on alone, and a version may be a large file. */
const OWED_WORK_BATCH = 20;

export const OWED_WORKS = {
  // Nothing owes this any more; rows owed by an earlier build leave the table.
  upload_flows: defineOwedWork("upload_flows", async () => {
    await Promise.resolve();
    return Result.ok();
  }),
  version_diff: versionDiffWork,
  list_comment_mention: commentMentionWork,
  mcp_token_revocation: tokenRevocationWork,
  task_assigned: taskAssignedWork,
  task_comment_mention: taskCommentMentionWork,
  task_comment: taskCommentWork,
  chat_comment_mention: chatCommentMentionWork,
  chat_comment: chatCommentWork,
  chat_shared: chatSharedWork,
  document_comment_mention: documentCommentMentionWork,
  signal_event: signalEventWork,
  held_upload: heldUploadWork,
  draft_kept: draftKeptWork,
} satisfies Record<OwedWorkKind, OwedWork>;

export const createOwedWorkTask =
  (replaced: Partial<Record<OwedWorkKind, OwedWork>> = {}): SchedulerTask =>
  async ({ db, logger, signal }) => {
    const counts = await drainOwedWork({
      db,
      works: { ...OWED_WORKS, ...replaced },
      limit: OWED_WORK_BATCH,
      signal,
    });
    if (Object.values(counts).some((count) => count > 0)) {
      logger.info("scheduler.owed_work_run", counts);
    }
  };

export const runOwedWorkTask: SchedulerTask = createOwedWorkTask();
