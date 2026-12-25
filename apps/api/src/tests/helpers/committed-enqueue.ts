import { requireCommittedWrites } from "@/api/lib/idempotency/committed-side-effect";

/**
 * Stands in for an enqueue function whose queue a test replaces. The replaced
 * function sits above the queue's own check, so the stand-in repeats it: a job
 * started before the caller's writes commit fails the test that starts it.
 */
export const committedEnqueue =
  <Args extends readonly unknown[], Answer>(
    name: string,
    work: (...args: Args) => Answer,
  ) =>
  (...args: Args): Answer => {
    requireCommittedWrites(name);
    return work(...args);
  };
