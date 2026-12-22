import type { AskUserDraft } from "@stll/api-contract/chat-ask-user-draft";
import type { LocalRunQuestionDraft } from "@stll/api-contract/chat-local-run-question";
import { createQuestionDrafts } from "@stll/api-contract/chat-question-drafts";

/** What the open ask-user cards hold, by tool call. */
export const askUserCardDrafts =
  createQuestionDrafts<Readonly<Record<number, AskUserDraft>>>();

/** What the open question cards of local runs hold, by interrupt. */
export const localRunCardDrafts =
  createQuestionDrafts<Readonly<Record<string, LocalRunQuestionDraft>>>();
