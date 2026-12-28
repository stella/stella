import * as v from "valibot";

export const MUTANT_ENV = "STLL_MUTANT_REQUEST";

const mutantRequestSchema = v.strictObject({
  file: v.string(),
  start: v.number(),
  end: v.number(),
  replacement: v.string(),
  /** Written once the mutated module has been served. */
  loadedMarker: v.string(),
});

export type MutantRequest = v.InferOutput<typeof mutantRequestSchema>;

export const parseMutantRequest = (text: string): MutantRequest =>
  v.parse(mutantRequestSchema, JSON.parse(text));
