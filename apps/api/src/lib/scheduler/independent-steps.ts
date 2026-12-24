import { errorFingerprint } from "@/api/lib/errors/utils";
import type { SchedulerTask } from "@/api/lib/scheduler/types";

type IndependentStep = {
  /** Names the step in the log line of its failure. */
  name: string;
  run: () => Promise<void>;
};

type RunIndependentStepsOptions = Pick<
  Parameters<SchedulerTask>[0],
  "logger" | "signal"
> & {
  steps: readonly IndependentStep[];
};

/**
 * Run the steps of one task in order, each of them whatever became of the
 * ones before. Every failure is logged under its step, and the task then
 * fails: with that error where it was one, so the scheduler grades it as it
 * is, and with all of them where there were more.
 */
export const runIndependentSteps = async ({
  logger,
  signal,
  steps,
}: RunIndependentStepsOptions): Promise<void> => {
  const failed: unknown[] = [];
  for (const { name, run } of steps) {
    signal.throwIfAborted();
    const [step] = await Promise.allSettled([run()]);
    // An abort is the scheduler's own doing, and ends the task.
    signal.throwIfAborted();
    if (step.status === "rejected") {
      failed.push(step.reason);
      const fingerprint = errorFingerprint(step.reason);
      const attributes = { "scheduler.step": name, ...fingerprint };
      if (fingerprint["failure.shadow_grade"] === "defect") {
        logger.error("scheduler.step_failed", attributes);
      } else {
        logger.warn("scheduler.step_failed", attributes);
      }
    }
  }
  if (failed.length === 0) {
    return;
  }
  const [first] = failed;
  await Promise.reject(
    failed.length === 1 && first instanceof Error
      ? first
      : new AggregateError(failed, "Steps of the task failed"),
  );
};
