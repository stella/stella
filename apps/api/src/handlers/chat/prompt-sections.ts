import type { ChatPromptTarget } from "@/api/handlers/chat/chat-prompt";
import type { SafeId } from "@/api/lib/branded-types";
import { redactPromptText } from "@/api/lib/chat/model-ingress-guard";
import { fittedPart } from "@/api/lib/chat/prompt-parts";
import type { FittedPromptPart } from "@/api/lib/chat/prompt-parts";

/** Stella's models take a prompt of any length. */
type LimitedPromptReader = Exclude<ChatPromptTarget["type"], "cloud">;

/**
 * The sections a turn adds to its fixed rules, by name, and the most
 * characters each still takes when there is no room for its content: with
 * every name at its longest, and with the sentence that says what is missing.
 * One number for each reader on a computer, whose prompt has a limited length
 * (`systemPromptMaxChars`): an agent there, and the model that writes a
 * consult's answer. 0 is a section that reader never gets.
 *
 * Together with the fixed rules they are below the reader's room, so whatever
 * is open, a run can start. `prompt-sections.test.ts` measures every wording,
 * `chat-prompt-fit.db.test.ts` whole turns.
 *
 * What gives way when a turn has more than fits is content, in whole units,
 * the longest section first (`fitPromptParts`). Never cut are the fixed rules,
 * the organization's instructions, a fence, and the ids of the matters the
 * turn may use.
 */
export const PROMPT_SECTION_LEAST_CHARS = {
  organizationInstructions: { consult_answer: 3450, local_run: 3450 },
  installedSkills: { consult_answer: 0, local_run: 150 },
  connectedMatter: { consult_answer: 650, local_run: 700 },
  matterProperties: { consult_answer: 0, local_run: 600 },
  member: { consult_answer: 800, local_run: 800 },
  browser: { consult_answer: 0, local_run: 0 },
  siteNotes: { consult_answer: 0, local_run: 400 },
  openDecision: { consult_answer: 1700, local_run: 1700 },
  decisionMarks: { consult_answer: 350, local_run: 350 },
  openStatute: { consult_answer: 2150, local_run: 2150 },
  statuteMarks: { consult_answer: 350, local_run: 350 },
  openLibraryBook: { consult_answer: 2250, local_run: 2250 },
  externalSource: { consult_answer: 1400, local_run: 1400 },
  activeSkill: { consult_answer: 1150, local_run: 1050 },
  matterScope: { consult_answer: 3100, local_run: 10_650 },
  openDraft: { consult_answer: 1200, local_run: 1500 },
  openFile: { consult_answer: 1400, local_run: 3600 },
  openTemplate: { consult_answer: 1950, local_run: 1950 },
  memories: { consult_answer: 150, local_run: 150 },
  deliveredFiles: { consult_answer: 0, local_run: 900 },
  acceptedEdits: { consult_answer: 200, local_run: 200 },
  connectors: { consult_answer: 0, local_run: 250 },
  connectableConnectors: { consult_answer: 0, local_run: 400 },
  requestedSkills: { consult_answer: 1350, local_run: 1800 },
} as const satisfies Record<string, Record<LimitedPromptReader, number>>;

/**
 * The most characters of the rules and catalogs every turn opens with, where
 * the prompt's length is limited.
 */
export const FIXED_RULES_MAX_CHARS = {
  consult_answer: 17_500,
  local_run: 10_500,
} as const satisfies Record<LimitedPromptReader, number>;

export type PromptSectionName = keyof typeof PROMPT_SECTION_LEAST_CHARS;

/** A part of the prompt with a stated least length, whatever is in it. */
export type PromptSection = FittedPromptPart & { section: PromptSectionName };

/** A section whose content gives way: `fit` renders it for the room it gets. */
export const promptSection = (
  section: PromptSectionName,
  fit: FittedPromptPart["fit"],
): PromptSection => ({ ...fittedPart(fit), section });

/** A section that is never cut: all it can hold is in its stated length. */
export const fixedPromptSection = (
  section: PromptSectionName,
  text: string,
): PromptSection => promptSection(section, () => text);

/** Sections stella words itself, matters included: a withheld id in one of
 *  them is refused by `guardModelSystemPrompt`, not redacted. */
const STELLA_WORDED_SECTIONS: ReadonlySet<PromptSectionName> = new Set([
  "browser",
  "connectedMatter",
  "matterScope",
]);

/** The sections with withheld matter ids taken out of the text that people,
 *  documents and connectors bring into them. */
export const redactAuthoredSections = (
  sections: readonly PromptSection[],
  withheldMatterIds: readonly SafeId<"workspace">[],
): PromptSection[] =>
  sections.map((part) =>
    STELLA_WORDED_SECTIONS.has(part.section)
      ? part
      : promptSection(part.section, (maxChars) =>
          redactPromptText({
            path: `$.${part.section}`,
            text: part.fit(maxChars),
            workspaceIds: withheldMatterIds,
          }),
        ),
  );
