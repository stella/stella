import { rootDb } from "@/api/db/root";
import { announceLawComputerChanged } from "@/api/lib/agent-skills/law-member-computer-event";
import {
  type EndedByMember,
  endOrganizationLawRuns,
  type LawMember,
  wakeWaitingLawDrafts,
} from "@/api/lib/agent-skills/law-member-computers";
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
 * The organization turned suggestions off: the runs of its members' computers
 * end, as a member's own stop ends one, unless they are on again by then. A run
 * held but not yet named by its computer finds the switch off when it is.
 */
export const lawSuggestionsTurnedOff = (
  organizationId: SafeId<"organization">,
): void => {
  detached(async () => {
    const ended = await endOrganizationLawRuns(rootDb, organizationId);
    await Promise.all(
      ended.map(async ({ member, runId }) => {
        announceLawComputerChanged(member);
        await cancelRun(member, runId);
      }),
    );
  }, "skill-law-suggestions.turned-off");
};
