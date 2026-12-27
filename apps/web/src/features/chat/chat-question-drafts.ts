import type { AskUserDraft } from "@stll/api-contract/chat-ask-user-draft";
import type { LocalRunPickedOptions } from "@stll/api-contract/chat-local-run-question";
import { createQuestionDrafts } from "@stll/api-contract/chat-question-drafts";

/** What the open ask-user cards hold, by tool call. */
export const askUserCardDrafts =
  createQuestionDrafts<Readonly<Record<number, AskUserDraft>>>();

/** The options picked on the open question cards of local runs, by interrupt. */
export const localRunCardPicks = createQuestionDrafts<LocalRunPickedOptions>();

/** The choices handed back to a question card follow later changes on the
 * card. Text has its own owner: on close it moves to the composer. */
export const createQuestionPicks = (initial: Record<number, AskUserDraft>) => {
  let picks = initial;
  return {
    read: () => picks,
    remember: (drafts: Readonly<Record<number, AskUserDraft>>) => {
      picks = Object.fromEntries(
        Object.entries(drafts).flatMap(([key, draft]) =>
          draft.ownWords || draft.picked.length === 0
            ? []
            : [[key, { ...draft, text: "" }] as const],
        ),
      );
    },
  };
};
export type QuestionPicks = ReturnType<typeof createQuestionPicks>;
