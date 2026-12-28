import * as v from "valibot";

import {
  OUTLOOK_AI_FROM_MAX_CHARS,
  OUTLOOK_AI_INPUT_MAX_CHARS,
  OUTLOOK_AI_INTENT_MAX_CHARS,
  OUTLOOK_AI_LANGUAGE_MAX_CHARS,
  OUTLOOK_AI_SUBJECT_MAX_CHARS,
} from "@stll/api-contract/outlook-ai";

import { resourceIdSchema } from "@/api/lib/custom-schema";

// The length bound applies to the text as sent, before trimming, so a request
// can never make the server trim more than the bound.
const requiredText = (maxLength: number) =>
  v.pipe(v.string(), v.maxLength(maxLength), v.trim(), v.minLength(1));

const optionalText = (maxLength: number) =>
  v.optional(v.pipe(v.string(), v.maxLength(maxLength), v.trim()));

/** An opaque selection from the caller's menu. */
const pickedSkill = v.optional(
  v.pipe(v.string(), v.maxLength(64), v.regex(/^[a-f0-9]{64}$/u)),
);

export const summarizeEmailBodySchema = v.strictObject({
  text: requiredText(OUTLOOK_AI_INPUT_MAX_CHARS),
  language: optionalText(OUTLOOK_AI_LANGUAGE_MAX_CHARS),
});

export type SummarizeEmailBody = v.InferOutput<typeof summarizeEmailBodySchema>;

export const draftEmailBodySchema = v.strictObject({
  intent: requiredText(OUTLOOK_AI_INTENT_MAX_CHARS),
  originalSubject: optionalText(OUTLOOK_AI_SUBJECT_MAX_CHARS),
  originalBody: v.pipe(
    v.string(),
    v.maxLength(OUTLOOK_AI_INPUT_MAX_CHARS),
    v.trim(),
  ),
  originalFrom: optionalText(OUTLOOK_AI_FROM_MAX_CHARS),
  skill: pickedSkill,
  /** The matter the pane shows, which a skill may be bound to. */
  workspaceId: v.optional(resourceIdSchema("workspace")),
  language: optionalText(OUTLOOK_AI_LANGUAGE_MAX_CHARS),
});

export type DraftEmailBody = v.InferOutput<typeof draftEmailBodySchema>;

/**
 * A question about one email. Naming a matter lets the answer draw on that
 * matter's documents; without one it reads the email alone.
 */
export const askEmailBodySchema = v.pipe(
  v.strictObject({
    question: v.pipe(
      v.string(),
      v.maxLength(OUTLOOK_AI_INTENT_MAX_CHARS),
      v.trim(),
    ),
    originalSubject: optionalText(OUTLOOK_AI_SUBJECT_MAX_CHARS),
    originalBody: draftEmailBodySchema.entries.originalBody,
    originalFrom: optionalText(OUTLOOK_AI_FROM_MAX_CHARS),
    skill: pickedSkill,
    workspaceId: v.optional(resourceIdSchema("workspace")),
    language: optionalText(OUTLOOK_AI_LANGUAGE_MAX_CHARS),
  }),
  v.check(
    ({ question, skill }) => question !== "" || skill !== undefined,
    "Ask a question or choose a skill.",
  ),
);

export type AskEmailBody = v.InferOutput<typeof askEmailBodySchema>;
