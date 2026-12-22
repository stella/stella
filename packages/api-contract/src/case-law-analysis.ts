import * as v from "valibot";

import { analysisTreeSchema } from "@stll/legal-ast/analysis";

export {
  CASE_LAW_ANALYSIS_UNAVAILABLE_CODES,
  type CaseLawAnalysisUnavailableCode,
  CASE_LAW_ANALYSIS_FAILURE_CODES,
  type CaseLawAnalysisFailureCode,
} from "./case-law-analysis-codes";

/**
 * The languages a decision can be analysed in: one system prompt is written
 * for each, and the server refuses any other (`language_unsupported`). The
 * prompt registry is typed against this list, so the reader names exactly
 * the languages the server accepts.
 */
export const CASE_LAW_ANALYSIS_LANGUAGES = [
  "cs",
  "sk",
  "de",
  "en",
  "pl",
] as const;

export type CaseLawAnalysisLanguage =
  (typeof CASE_LAW_ANALYSIS_LANGUAGES)[number];

/** Whether a version's language is one an analysis can be made in. */
export const isCaseLawAnalysisLanguage = (
  language: string,
): language is CaseLawAnalysisLanguage =>
  CASE_LAW_ANALYSIS_LANGUAGES.some((known) => known === language);

/** Whose AI key a failed run called the provider with. */
export const CASE_LAW_ANALYSIS_KEY_SOURCES = [
  "organization",
  "platform",
] as const;

export type CaseLawAnalysisKeySource =
  (typeof CASE_LAW_ANALYSIS_KEY_SOURCES)[number];

export const caseLawAnalysisProgressSchema = v.object({
  status: v.literal("generating"),
  partialTree: v.optional(analysisTreeSchema, []),
});

export type CaseLawAnalysisProgressResponse = v.InferInput<
  typeof caseLawAnalysisProgressSchema
>;
