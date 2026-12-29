import { and, eq, exists, inArray, isNotNull, not, sql } from "drizzle-orm";

import { DESKTOP_RUNNER_SERVER_MESSAGE } from "@stll/api-contract/desktop-runner";

import { desktopRunnerCommands, desktopRunnerRuns } from "@/api/db/schema";
import { DESKTOP_RUNNER_OPEN_RUN_STATES } from "@/api/lib/desktop-runner/states";
import type { DesktopRunnerDb, RunOwner } from "@/api/lib/desktop-runner/store";

const runs = desktopRunnerRuns;
const commands = desktopRunnerCommands;

type RunOptions = { owner: RunOwner; runId: string };

const openRun = ({ owner, runId }: RunOptions) =>
  and(
    eq(runs.runId, runId),
    eq(runs.userId, owner.userId),
    eq(runs.organizationId, owner.organizationId),
    inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
  );

const toldToStop = (db: Pick<DesktopRunnerDb, "select">) =>
  exists(
    db
      .select({ id: commands.id })
      .from(commands)
      .where(
        and(
          eq(commands.runId, runs.runId),
          inArray(commands.kind, [
            DESKTOP_RUNNER_SERVER_MESSAGE.runInterrupt,
            DESKTOP_RUNNER_SERVER_MESSAGE.runCancel,
          ]),
        ),
      ),
  );

/**
 * The member's chat run that is going and was not told to stop: a run told to
 * stop stays open until its computer reports the end.
 */
export const goingChatRun = (
  db: Pick<DesktopRunnerDb, "select">,
  options: RunOptions,
) => and(openRun(options), isNotNull(runs.chatThreadId), not(toldToStop(db)));

/**
 * Where the member's run on their computer stands: `going`; `stopping`, told
 * to stop and not yet reported ended; or `ended`, which a run that is gone or
 * another member's also is.
 */
export type RunStanding = "going" | "stopping" | "ended";

export const readRunStanding = async (
  db: Pick<DesktopRunnerDb, "select">,
  options: RunOptions,
): Promise<RunStanding> => {
  const run = (
    await db
      .select({ stopping: sql<boolean>`${toldToStop(db)}` })
      .from(runs)
      .where(openRun(options))
      .limit(1)
  ).at(0);
  if (run === undefined) {
    return "ended";
  }
  return run.stopping ? "stopping" : "going";
};
