import { eq } from "drizzle-orm";

import { desktopRunnerRuns } from "@/api/db/schema";
import { createDesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { createLocalDoorbell } from "@/api/lib/desktop-runner/doorbell";
import type { RunStanding } from "@/api/lib/desktop-runner/run-standing";
import type { DesktopRunnerDb, RunOwner } from "@/api/lib/desktop-runner/store";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type RunStandingAnswersOptions = {
  /** One request with the run's token, to the route under test. */
  ask: () => Promise<Response>;
  owner: RunOwner;
  runId: string;
  testDb: TestDatabase;
};

/**
 * The status a route answers a run's token with while the run is going, once
 * its member told it to stop, and after it ended.
 */
export const runStandingAnswers = async ({
  ask,
  owner,
  runId,
  testDb,
}: RunStandingAnswersOptions) => {
  // SAFETY: the test database exposes the same Drizzle query and transaction
  // APIs as the owner connection the runner runs on.
  const control = createDesktopRunnerControl({
    db: asTestRaw<DesktopRunnerDb>(testDb),
    doorbell: createLocalDoorbell(),
  });
  const going = (await ask()).status;
  (await control.interruptRun({ owner, runId })).unwrap();
  const stopping = (await ask()).status;
  await testDb
    .update(desktopRunnerRuns)
    .set({ state: "finished", outcome: "cancelled" })
    .where(eq(desktopRunnerRuns.runId, runId));
  const ended = (await ask()).status;
  return { going, stopping, ended } satisfies Record<RunStanding, number>;
};
