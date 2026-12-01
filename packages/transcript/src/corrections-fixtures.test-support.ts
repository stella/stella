/**
 * The cases `corrections.fixtures.json` shares with the desktop's local
 * twin (dictation_corrections.rs and dictation_learned.rs), read with their
 * types: both sides pass the same cases, so a fix is learned the same way
 * on every device.
 */
import * as v from "valibot";

import fixtures from "./corrections.fixtures.json";
import { LEARNED_FIX_STATUSES, LEARNED_FIX_SWITCHES } from "./learned-fixes";

const fixSchema = v.object({
  from: v.string(),
  to: v.string(),
  seen: v.number(),
  status: v.picklist(LEARNED_FIX_STATUSES),
});

const changeSchema = v.variant("type", [
  v.object({ type: v.literal("corrected"), from: v.string(), to: v.string() }),
  v.object({ type: v.literal("kept"), from: v.string() }),
  v.object({ type: v.literal("taught"), from: v.string(), to: v.string() }),
  v.object({
    type: v.literal("switched"),
    from: v.string(),
    status: v.picklist(LEARNED_FIX_SWITCHES),
  }),
]);

const correctionSchema = v.object({ from: v.string(), to: v.string() });

const fixturesSchema = v.object({
  edits: v.array(
    v.object({
      name: v.string(),
      before: v.string(),
      dictated: v.string(),
      after: v.string(),
      final: v.string(),
      corrections: v.array(correctionSchema),
      kept: v.array(v.array(v.string())),
    }),
  ),
  changesOf: v.array(
    v.object({
      name: v.string(),
      fixes: v.array(fixSchema),
      edits: v.object({
        corrections: v.array(correctionSchema),
        kept: v.array(v.array(v.string())),
      }),
      changes: v.array(changeSchema),
    }),
  ),
  slips: v.array(
    v.object({ from: v.string(), to: v.string(), plausible: v.boolean() }),
  ),
  learning: v.array(
    v.object({
      name: v.string(),
      fixes: v.array(fixSchema),
      changes: v.array(changeSchema),
      expected: v.array(fixSchema),
    }),
  ),
});

export const correctionCases = v.parse(fixturesSchema, fixtures);
