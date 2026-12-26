import { rootDb } from "@/api/db/root";
import { announceLawComputerChanged } from "@/api/lib/agent-skills/law-member-computer-event";
import {
  type EndedByMember,
  type LawMember,
  readRunningLawRuns,
  wakeWaitingLawDrafts,
} from "@/api/lib/agent-skills/law-member-computers";
import { MAX_LAW_SUGGESTION_CALLS_PER_DAY } from "@/api/lib/agent-skills/law-suggestions";
import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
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

const cancelRun = async (member: LawMember, runId: string) => {
  const cancelled = await getDesktopRunnerControl().control.cancelRun({
    owner: member,
    runId,
  });
  // Any other refusal says that the run is over, or was never taken.
  if (cancelled.isErr() && DatabaseError.is(cancelled.error)) {
    observeFailure(cancelled.error, {
      sink: CANCEL_FAILED_SINK,
      ctx: { runId },
    });
  }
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
    await cancelRun(member, cancelRunId);
  }, "skill-law-suggestions.member-ended");
};

/**
 * The organization turned suggestions off: no answer is stored any more, so
 * its members' computers stop writing them. Each run is one of a day's calls,
 * and a run outlasts its day by minutes at most.
 */
export const lawSuggestionsTurnedOff = (
  organizationId: SafeId<"organization">,
): void => {
  detached(async () => {
    const running = await readRunningLawRuns(rootDb, {
      organizationId,
      limit: 2 * MAX_LAW_SUGGESTION_CALLS_PER_DAY,
      now: new Date(),
    });
    await Promise.all(
      running.map(async ({ member, runId }) => await cancelRun(member, runId)),
    );
  }, "skill-law-suggestions.turned-off");
};
