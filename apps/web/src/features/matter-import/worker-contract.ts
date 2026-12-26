import * as v from "valibot";

export const MIGRATION_PATH = "/migration-worker";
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

const job = v.object({
  id: v.string(),
  state: v.picklist(["queued", "running", "review", "paused", "complete"]),
  completed: count,
  total: count,
  pending: v.nullable(count),
  submitted: v.nullable(count),
  created: count,
  archived: count,
  rollback: v.nullable(v.picklist(["queued", "running", "review", "archived"])),
});
export const historySchema = v.array(job);
export type JobSummary = v.InferOutput<typeof job>;
