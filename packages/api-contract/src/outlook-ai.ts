import * as v from "valibot";

import { ownedResult } from "./ai-execution";

/** Maximum email text accepted by the Outlook AI endpoints. */
export const OUTLOOK_AI_INPUT_MAX_CHARS = 20_000;

/** The other field limits of the Outlook AI endpoints, as sent. */
export const OUTLOOK_AI_INTENT_MAX_CHARS = 2000;
export const OUTLOOK_AI_SUBJECT_MAX_CHARS = 500;
export const OUTLOOK_AI_FROM_MAX_CHARS = 320;
export const OUTLOOK_AI_LANGUAGE_MAX_CHARS = 32;

/** Keep client requests within the endpoint's email-text boundary. */
export const truncateOutlookAIInput = (value: string): string =>
  value.slice(0, OUTLOOK_AI_INPUT_MAX_CHARS);

// Each answer also says where it ran (`ownedResult`): the member's computer
// through the harness signed in there, or stella's cloud.
const outlookAISummaryResponseSchema = ownedResult({ summary: v.string() });
const outlookAIDraftResponseSchema = ownedResult({ draft: v.string() });
const outlookAIAskSourceSchema = v.object({
  number: v.pipe(v.number(), v.integer(), v.minValue(1)),
  entityId: v.string(),
  workspaceId: v.string(),
  fieldId: v.nullable(v.string()),
  title: v.string(),
});
const outlookAIAskResponseSchema = ownedResult({
  answer: v.string(),
  sources: v.array(outlookAIAskSourceSchema),
});

/**
 * Why a skill cannot answer in the add-in, where one request gets one answer:
 * it works with tools of the chat, or reads files of its own along the way.
 */
export const OUTLOOK_AI_SKILL_NEED = {
  files: "files",
  tools: "tools",
} as const;

const outlookAISkillsResponseSchema = v.object({
  /** In the order the chat's own menu offers them. */
  skills: v.array(
    v.object({
      /** Optional while a pane and the API can be updated separately. */
      icon: v.optional(v.string()),
      /** A selection for a new chat. It grants no access. */
      chat: v.object({
        id: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
        workspaceId: v.nullable(v.pipe(v.string(), v.uuid())),
      }),
      installedId: v.nullable(v.pipe(v.string(), v.uuid())),
      description: v.string(),
      name: v.string(),
      /** What has to be opened in stella for it; null when it runs here. */
      needs: v.nullable(v.enum(OUTLOOK_AI_SKILL_NEED)),
      slug: v.string(),
    }),
  ),
});

/** `GET /v1/ai/email-skills`: the skills the person may use on an email. */
export type OutlookAISkillsResponse = v.InferOutput<
  typeof outlookAISkillsResponseSchema
>;
export type OutlookAISkill = OutlookAISkillsResponse["skills"][number];

export const parseOutlookAISkillsResponse = (input: unknown) =>
  v.safeParse(outlookAISkillsResponseSchema, input);

/** `POST /v1/ai/summarize`: a plain-text summary of one email. */
export type OutlookAISummaryResponse = v.InferOutput<
  typeof outlookAISummaryResponseSchema
>;
/** `POST /v1/ai/draft-email`: a plain-text reply body. */
export type OutlookAIDraftResponse = v.InferOutput<
  typeof outlookAIDraftResponseSchema
>;

/**
 * One matter document an answer drew on. `number` is the `[n]` marker the
 * answer cites it with; `fieldId` opens the document's file, null when the
 * result has none (a task, a folder).
 */
export type OutlookAIAskSource = v.InferOutput<typeof outlookAIAskSourceSchema>;
/**
 * `POST /v1/ai/ask-email`: a plain-text answer about one email. With a matter
 * named, the answer may cite that matter's documents as `[n]`; `sources`
 * lists the cited ones in marker order.
 */
export type OutlookAIAskResponse = v.InferOutput<
  typeof outlookAIAskResponseSchema
>;

export const parseOutlookAISummaryResponse = (input: unknown) =>
  v.safeParse(outlookAISummaryResponseSchema, input);

export const parseOutlookAIDraftResponse = (input: unknown) =>
  v.safeParse(outlookAIDraftResponseSchema, input);

export const parseOutlookAIAskResponse = (input: unknown) =>
  v.safeParse(outlookAIAskResponseSchema, input);
