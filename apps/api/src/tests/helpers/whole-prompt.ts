import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";

import {
  chatSafePromptText,
  fitChatUntrustedPrompt,
} from "@/api/handlers/chat/chat-prompt";
import type { ChatSystemPromptParts } from "@/api/handlers/chat/chat-prompt";
import { fitPromptParts } from "@/api/lib/chat/prompt-parts";
import type { PromptPart } from "@/api/lib/chat/prompt-parts";

/** A fence that holds nothing, or only the mark of a cut. */
export const EMPTY_FENCE = new RegExp(
  `${UNTRUSTED_CONTENT_OPEN}\\s*(?:…\\[truncated\\]\\s*)?${UNTRUSTED_CONTENT_CLOSE}`,
  "u",
);

/** Prompt sections as a reader without a length limit gets them. */
export const wholeSections = (parts: readonly PromptPart[]): string =>
  fitPromptParts({
    maxChars: Number.POSITIVE_INFINITY,
    parts,
    separator: "\n\n",
  });

type TurnPrompt = Pick<ChatSystemPromptParts, "safeLayers" | "untrustedParts">;

/** What the turn adds to the safe half, for a reader without a length limit. */
export const wholeUntrustedPrompt = ({
  safeLayers,
  untrustedParts,
}: TurnPrompt): string =>
  fitChatUntrustedPrompt({
    maxChars: Number.POSITIVE_INFINITY,
    parts: untrustedParts,
    safeLayers,
  });

/** The turn's whole prompt, for a reader without a length limit. */
export const wholeChatPrompt = (prompt: TurnPrompt): string =>
  `${chatSafePromptText(prompt.safeLayers)}${wholeUntrustedPrompt(prompt)}`;
