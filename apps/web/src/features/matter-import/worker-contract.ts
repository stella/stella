import * as v from "valibot";

export const MIGRATION_PATH = "/migration-worker";
/** How long the browser waits for a ZIP to be sent, checked and queued. */
export const UPLOAD_TOTAL_MS = 15 * 60 * 1000;
const count = v.pipe(
  v.number(),
  v.safeInteger(),
  v.check((n) => n >= 0),
);
export const jobAction = v.variant("action", [
  v.strictObject({ action: v.literal("history") }),
  v.strictObject({ action: v.literal("pause"), id: v.string() }),
  v.strictObject({ action: v.literal("resume"), id: v.string() }),
  v.strictObject({ action: v.literal("archive"), id: v.string() }),
  v.strictObject({
    action: v.literal("retry"),
    id: v.string(),
    position: count,
  }),
]);
export type JobAction = v.InferOutput<typeof jobAction>;

/** How the worker refuses a request. A 403 never says which check failed. */
export const WORKER_REFUSAL = {
  access: 403,
  conflict: 409,
  tooLarge: 413,
  package: 422,
  account: 424,
  unavailable: 503,
} as const;

/** Why a job waits for a person. The stored message stays on the server. */
export const reviewReason = v.picklist([
  "matters",
  "client",
  "account",
  "service",
  "uncertain",
  "expired",
]);
export type ReviewReason = v.InferOutput<typeof reviewReason>;

const job = v.object({
  id: v.string(),
  state: v.picklist(["queued", "running", "review", "paused", "complete"]),
  completed: count,
  total: count,
  pending: v.nullable(count),
  submitted: v.nullable(count),
  created: count,
  archived: count,
  reason: v.nullable(reviewReason),
  rollback: v.nullable(v.picklist(["queued", "running", "review", "archived"])),
});
export const historySchema = v.array(job);
export type JobSummary = v.InferOutput<typeof job>;
