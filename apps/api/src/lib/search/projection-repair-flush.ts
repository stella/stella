import { rootDb } from "@/api/db/root";
import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import type { CaptureErrorInput } from "@/api/lib/observability/exception-context";
import {
  createSearchProjectionRepairDeps,
  flushSearchRepairs,
  SEARCH_PROJECTION_KIND,
} from "@/api/lib/search/projection-repair-queue";
import type { SearchProjectionRepairOutcome } from "@/api/lib/search/projection-repair-queue";

/**
 * A mutation's post-commit flush of the search marks it just wrote.
 *
 * The repair queue and the search projections are system state rather than
 * one tenant's rows, and the caller holds a request scope, not a connection
 * that can settle them. These operations run the flush on the owner
 * connection; each one repairs only the sources it is handed, whose marks the
 * caller's own transaction committed. A flush that never runs loses nothing:
 * the marks stay queued for the standing drain.
 */

export const flushEntitySearchRepairs = async (
  entityIds: readonly SafeId<"entity">[],
): Promise<SearchProjectionRepairOutcome> =>
  await flushSearchRepairs({
    deps: createSearchProjectionRepairDeps(rootDb),
    kind: SEARCH_PROJECTION_KIND.entity,
    sourceIds: entityIds,
  });

export const flushChatThreadSearchRepairs = async (
  threadIds: readonly SafeId<"chatThread">[],
): Promise<SearchProjectionRepairOutcome> =>
  await flushSearchRepairs({
    deps: createSearchProjectionRepairDeps(rootDb),
    kind: SEARCH_PROJECTION_KIND["chat-thread"],
    sourceIds: threadIds,
  });

export const flushContactSearchRepairs = async (
  contactIds: readonly SafeId<"contact">[],
): Promise<SearchProjectionRepairOutcome> =>
  await flushSearchRepairs({
    deps: createSearchProjectionRepairDeps(rootDb),
    kind: SEARCH_PROJECTION_KIND.contact,
    sourceIds: contactIds,
  });

export const flushWorkspaceSearchRepairs = async (
  workspaceIds: readonly SafeId<"workspace">[],
): Promise<SearchProjectionRepairOutcome> =>
  await flushSearchRepairs({
    deps: createSearchProjectionRepairDeps(rootDb),
    kind: SEARCH_PROJECTION_KIND.workspace,
    sourceIds: workspaceIds,
  });

type FlushSearchRepairsAfterCommitOptions<Id extends string> = {
  flush: (ids: readonly Id[]) => Promise<SearchProjectionRepairOutcome>;
  /** The sources whose marks the caller's own transaction wrote. */
  ids: readonly Id[];
  context: CaptureErrorInput;
};

/** Starts one of the flushes above once the caller's marks have committed. */
export const flushSearchRepairsAfterCommit = <Id extends string>({
  flush,
  ids,
  context,
}: FlushSearchRepairsAfterCommitOptions<Id>): void => {
  afterCommit(() => {
    // recovered-by: search.repairProjections
    detached(
      async () => await flush(ids),
      "search.flush-repairs",
      createErrorCapture(context),
    );
  });
};
