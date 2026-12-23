import type { AskUserDraft } from "@stll/api-contract/chat-ask-user-draft";
import type { LocalRunPickedOptions } from "@stll/api-contract/chat-local-run-question";
import { createQuestionDrafts } from "@stll/api-contract/chat-question-drafts";

/** What the open ask-user cards hold, by tool call. */
export const askUserCardDrafts =
  createQuestionDrafts<Readonly<Record<number, AskUserDraft>>>();

/** The options picked on the open question cards of local runs, by interrupt. */
export const localRunCardPicks = createQuestionDrafts<LocalRunPickedOptions>();
