import { panic } from "better-result";
import { Queue } from "bullmq";

import type { startWorkflow } from "@/api/lib/workflow-queue";

type WorkflowQueue = NonNullable<Parameters<typeof startWorkflow>[0]["queue"]>;
export type QueuedWorkflowJob = Parameters<WorkflowQueue["addBulk"]>[0][number];
type TakeJobs = (jobs: QueuedWorkflowJob[]) => Promise<void>;

const addBulk =
  Object.getOwnPropertyDescriptor(Queue.prototype, "addBulk") ??
  panic("The queue has no addBulk");

let takeJobs: TakeJobs = async () => undefined;

/**
 * Hand the jobs of every queue to a test. The queue's client binds the method
 * it is made with and outlives a test file's run, so the method in its place
 * and the taker it reads stay in this module: a file that runs again in the
 * same process still gets its jobs.
 */
const takeQueuedJobs = async (jobs: QueuedWorkflowJob[]) => {
  await takeJobs(jobs);
  return [];
};

export const workflowQueueJobs = {
  install: () => {
    Object.defineProperty(Queue.prototype, "addBulk", {
      ...addBulk,
      value: takeQueuedJobs,
    });
  },
  takeWith: (taker: TakeJobs) => {
    takeJobs = taker;
  },
  restore: () => {
    takeJobs = async () => undefined;
    Object.defineProperty(Queue.prototype, "addBulk", addBulk);
  },
};
