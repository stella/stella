import { panic } from "better-result";

import { isLocallySynthesizedConsult } from "@stll/api-contract/chat-consult";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import { RUN_OUTPUT_FILE_EXTENSIONS } from "@stll/api-contract/chat-file-types";
import { DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH } from "@stll/api-contract/desktop-runner";

/**
 * The room a system prompt has. A run on the member's computer takes its
 * instructions in one message of bounded length: the prompt, then what this
 * module or a consult adds to it. The prompt is fitted into what those leave
 * (`fitPromptParts`), so no open document can keep a run from starting.
 */

/** Telling a turn's agent where the member's files go, on local runs only. */
export const LOCAL_RUN_OUTPUTS_INSTRUCTIONS = `Files meant for the member go in the outputs/ folder of your working folder, as ${RUN_OUTPUT_FILE_EXTENSIONS.join(", ")}: when your turn ends, the chat shows what you wrote there. Everything else in the working folder, scratch files and caches included, stays on this computer. Create scratch files by path in the folder $TMPDIR names, as in mktemp "$TMPDIR/draft.XXXXXX"; plain mktemp and /tmp may not be writable. On macOS, redirect what textutil converts, as in textutil -convert docx -stdout letter.txt > outputs/letter.docx, instead of letting it save the file.`;

const SEPARATOR = "\n\n";

/** What a chat turn's run on the computer is told: the prompt, then outputs. */
export const localRunInstructions = (system: string): string =>
  [system, LOCAL_RUN_OUTPUTS_INSTRUCTIONS].join(SEPARATOR);

/** The prompt, then what a consult's participants answered. */
export const consultSynthesisInstructions = (
  system: string,
  answers: string,
): string => [system, answers].join(SEPARATOR);

/** The room a consult's answers have after the prompt on a computer. */
export const localConsultAnswersMaxChars = (systemChars: number): number =>
  DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH - systemChars - SEPARATOR.length;

/**
 * Kept free for the participants' answers when a computer writes a consult's
 * answer from them: about 4,500 characters each at the most participants.
 */
export const CONSULT_ANSWERS_RESERVED_CHARS = 20_000;

/** What reads the turn's system prompt. */
export type SystemPromptReader =
  "stella_model" | "local_run" | "local_consult_synthesizer";

type SystemPromptReaderOptions = {
  consult: ChatConsultRequest | undefined;
  runsOnComputer: boolean;
};

export const systemPromptReaderOf = ({
  consult,
  runsOnComputer,
}: SystemPromptReaderOptions): SystemPromptReader => {
  if (runsOnComputer) {
    return "local_run";
  }
  return isLocallySynthesizedConsult(consult)
    ? "local_consult_synthesizer"
    : "stella_model";
};

export const systemPromptMaxChars = (reader: SystemPromptReader): number => {
  switch (reader) {
    case "stella_model":
      return Number.POSITIVE_INFINITY;
    case "local_run":
      return (
        DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH - localRunInstructions("").length
      );
    case "local_consult_synthesizer":
      return (
        DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH - CONSULT_ANSWERS_RESERVED_CHARS
      );
    default:
      reader satisfies never;
      return panic("Unhandled system prompt reader");
  }
};
