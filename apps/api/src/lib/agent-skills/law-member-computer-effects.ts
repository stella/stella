import { rootDb } from "@/api/db/root";
import { announceLawComputerChanged } from "@/api/lib/agent-skills/law-member-computer-event";
import {
  type EndedByMember,
  type LawMember,
  wakeWaitingLawDrafts,
} from "@/api/lib/agent-skills/law-member-computers";
import { detached } from "@/api/lib/analytics/capture";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const CANCEL_FAILED_SINK = failureSink({
  event: "skill_law_suggestions.member_run_cancel_failed",
  expected: [],
});

/** What follows a member's stored answer: their clients, their run, the drafts. */

export const lawComputerAgreed = (member: LawMember): void => {
  announceLawComputerChanged(member);
  detached(async () => {
    await wakeWaitingLawDrafts(rootDb, member, new Date());
  }, "skill-law-suggestions.member-agreed");
};

/**
 * The member ended their part. The run's answer can no longer be stored, so a
 * cancel that does not arrive costs only what the computer still does.
 */
export const lawComputerEnded = (
  member: LawMember,
  { cancelRunId }: Pick<EndedByMember, "cancelRunId">,
): void => {
  announceLawComputerChanged(member);
  if (cancelRunId === null) {
    return;
  }
  detached(async () => {
    const cancelled = await getDesktopRunnerControl().control.cancelRun({
      owner: member,
      runId: cancelRunId,
    });
    // Any other refusal says that the run is over, or was never taken.
    if (cancelled.isErr() && DatabaseError.is(cancelled.error)) {
      observeFailure(cancelled.error, {
        sink: CANCEL_FAILED_SINK,
        ctx: { runId: cancelRunId },
      });
    }
  }, "skill-law-suggestions.member-ended");
};
