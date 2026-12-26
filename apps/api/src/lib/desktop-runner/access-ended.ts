import { Temporal } from "@stll/time";

import { rootDb } from "@/api/db/root";
import { detached } from "@/api/lib/analytics/capture";
import {
  endRunsWithoutAccess,
  readOwnersWithoutMatters,
} from "@/api/lib/desktop-runner/run-access";
import {
  getRunnerDoorbell,
  getRunnerRunBell,
} from "@/api/lib/desktop-runner/runner-bells";
import type { RunOwner } from "@/api/lib/desktop-runner/store";

/**
 * What a change that takes access away calls once it committed, so the runs
 * that lost it end now rather than at the next sweep, which ends them if this
 * fails. It asks for the runs whose access ended and names no reason: the
 * rows decide, so a caller need not know whether its change took any. It
 * loads neither the gateway nor the auth server, so either may call it.
 */

const endNow = async (owner: RunOwner) => {
  await endRunsWithoutAccess({
    db: rootDb,
    doorbell: getRunnerDoorbell(),
    runBell: getRunnerRunBell(),
    owner,
    now: new Date(Temporal.Now.instant().epochMilliseconds),
  });
};

/** Something that lets one member's agents run just ended. */
export const endRunsWithoutAccessSoon = (owner: RunOwner): void => {
  detached(async () => await endNow(owner), "desktop-runner.access-ended");
};

/** A matter was just taken from any number of an organization's members. */
export const endRunsWithoutMattersSoon = ({
  organizationId,
}: Pick<RunOwner, "organizationId">): void => {
  detached(async () => {
    const owners = await readOwnersWithoutMatters(rootDb, { organizationId });
    for (const owner of owners) {
      // db-await-in-loop: one short transaction per account under its own lock
      await endNow(owner);
    }
  }, "desktop-runner.matter-access-ended");
};
