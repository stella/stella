import { fittedPart } from "@/api/lib/chat/prompt-parts";
import type { FittedPromptPart } from "@/api/lib/chat/prompt-parts";

/**
 * The sections a turn adds to its fixed rules, by name, and the most
 * characters each still takes when there is no room for its content: with
 * every name at its longest, and with the sentence that says what is missing.
 * `cloud` is the wording for stella's models, which a consult's synthesizer on
 * a computer reads too; `local_run` is the wording for an agent there.
 *
 * Together with the fixed rules they are below the smallest room a prompt has,
 * so whatever is open, a run can start. `prompt-sections.test.ts` measures
 * every wording, `chat-prompt-fit.db.test.ts` whole turns.
 *
 * What gives way when a turn has more than fits:
 * 1. The rules of editing tools, for an open document that does not fit with
 *    them: whoever reads a prompt of limited length has none of those tools.
 * 2. Content, in whole units, the longest section first (`fitPromptParts`).
 * Never cut are the fixed rules, the organization's instructions, a fence, and
 * the ids of the matters the turn may use.
 */
export const PROMPT_SECTION_LEAST_CHARS = {
  organizationInstructions: { cloud: 3450, local_run: 3450 },
  installedSkills: { cloud: 350, local_run: 150 },
  connectedMatter: { cloud: 650, local_run: 700 },
  matterProperties: { cloud: 900, local_run: 600 },
  member: { cloud: 800, local_run: 800 },
  browser: { cloud: 600, local_run: 0 },
  siteNotes: { cloud: 400, local_run: 400 },
  openDecision: { cloud: 1700, local_run: 1700 },
  decisionMarks: { cloud: 350, local_run: 350 },
  openStatute: { cloud: 2150, local_run: 2150 },
  statuteMarks: { cloud: 350, local_run: 350 },
  openLibraryBook: { cloud: 2250, local_run: 2250 },
  externalSource: { cloud: 1400, local_run: 1400 },
  activeSkill: { cloud: 1150, local_run: 1050 },
  matterScope: { cloud: 3100, local_run: 10_650 },
  openDraft: { cloud: 1200, local_run: 1500 },
  openFile: { cloud: 1400, local_run: 3600 },
  openTemplate: { cloud: 1500, local_run: 1950 },
  memories: { cloud: 150, local_run: 150 },
  acceptedEdits: { cloud: 200, local_run: 200 },
  connectors: { cloud: 250, local_run: 250 },
  connectableConnectors: { cloud: 400, local_run: 400 },
  requestedSkills: { cloud: 1350, local_run: 1800 },
} as const satisfies Record<string, { cloud: number; local_run: number }>;

/**
 * The most characters of the rules and catalogs every turn opens with, where
 * the prompt's length is limited.
 */
export const FIXED_RULES_MAX_CHARS = {
  cloud: 17_500,
  local_run: 10_500,
} as const satisfies Record<"cloud" | "local_run", number>;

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
