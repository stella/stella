import { panic } from "better-result";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { DECLARED_SCHEDULER_JOBS } from "@/api/lib/scheduler/jobs";
import { bringScheduledJobsFirst } from "@/api/lib/smoke-session/store";
import { requireLocalDevOpen } from "@/api/runtime-mode";

// Makes one recurring job of a local stack due now. The running API claims
// and runs it at its next look at the schedule; nothing runs here.
requireLocalDevOpen("Bringing a scheduled job forward");

await runScriptWithErrorOutput(async () => {
  const [requested] = process.argv.slice(2);
  const { id } =
    DECLARED_SCHEDULER_JOBS.find((job) => job.id === requested) ??
    panic("Name one declared scheduler job");
  const moved = await bringScheduledJobsFirst<typeof id>([id]);
  if (moved.length !== 1) {
    panic("The job is disabled, paused or not registered");
  }
  process.stdout.write(`${id}\n`);
});
// Open database connections would keep the process alive.
process.exit();
