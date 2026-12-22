import { panic } from "better-result";

import {
  ASK_USER_SELECTION,
  type AskUserAnswer,
  askUserAnswersByQuestion,
  askUserAnswersRefusal,
  type AskUserOutput,
  type AskUserQuestion,
  askUserSelectionOf,
} from "./chat-ask-user";

/**
 * What the user has entered for one question: the options picked, and their
 * own words, which stand in for the options while `ownWords` is on (or when
 * the question has no options).
 */
export type AskUserDraft = {
  picked: readonly string[];
  text: string;
  ownWords: boolean;
};

export const EMPTY_ASK_USER_DRAFT: AskUserDraft = Object.freeze({
  picked: Object.freeze([]),
  text: "",
  ownWords: false,
});

/** A question without `options` is answered in the user's own words. */
export const askUserOptionsOf = (
  question: AskUserQuestion,
): readonly string[] => question.options ?? [];

export const answersInOwnWords = (
  question: AskUserQuestion,
  draft: AskUserDraft,
): boolean => askUserOptionsOf(question).length === 0 || draft.ownWords;

/** Pick an option: the one answer, or one more (or one fewer) of several. */
export const pickAskUserOption = (
  question: AskUserQuestion,
  draft: AskUserDraft,
  option: string,
): AskUserDraft => {
  const selection = askUserSelectionOf(question);
  switch (selection) {
    case ASK_USER_SELECTION.single:
      return { ...draft, picked: [option] };
    case ASK_USER_SELECTION.multiple:
      return {
        ...draft,
        picked: draft.picked.includes(option)
          ? draft.picked.filter((picked) => picked !== option)
          : [...draft.picked, option],
      };
    default:
      selection satisfies never;
      return panic(`Unknown ask-user selection: ${String(selection)}`);
  }
};

export const pickAllAskUserOptions = (
  question: AskUserQuestion,
  draft: AskUserDraft,
): AskUserDraft => ({ ...draft, picked: [...askUserOptionsOf(question)] });

/**
 * The answer a draft gives, or `null` while it gives none. Ticked options
 * are listed in the order the question offered them.
 */
export const askUserAnswerOf = (
  question: AskUserQuestion,
  draft: AskUserDraft,
): AskUserAnswer | null => {
  if (answersInOwnWords(question, draft)) {
    return draft.text.trim() === ""
      ? null
      : { question: question.question, answer: draft.text };
  }
  const selection = askUserSelectionOf(question);
  switch (selection) {
    case ASK_USER_SELECTION.single: {
      const answer = draft.picked.at(0);
      return answer === undefined
        ? null
        : { question: question.question, answer };
    }
    case ASK_USER_SELECTION.multiple: {
      const selected = askUserOptionsOf(question).filter((option) =>
        draft.picked.includes(option),
      );
      return selected.length === 0
        ? null
        : { question: question.question, selected };
    }
    default:
      selection satisfies never;
      return panic(`Unknown ask-user selection: ${String(selection)}`);
  }
};

export const askUserDraftOf = (
  drafts: Readonly<Record<number, AskUserDraft>>,
  index: number,
): AskUserDraft =>
  Object.hasOwn(drafts, index)
    ? (drafts[index] ?? EMPTY_ASK_USER_DRAFT)
    : EMPTY_ASK_USER_DRAFT;

/**
 * The answers the drafts give, one per question, or `null` until every
 * question has one the server accepts.
 */
export const askUserAnswersOf = (
  questions: readonly AskUserQuestion[],
  drafts: Readonly<Record<number, AskUserDraft>>,
): AskUserAnswer[] | null => {
  const answers: AskUserAnswer[] = [];
  for (const [index, question] of questions.entries()) {
    const answer = askUserAnswerOf(question, askUserDraftOf(drafts, index));
    if (answer === null) {
      return null;
    }
    answers.push(answer);
  }
  return askUserAnswersRefusal(questions, answers) === null ? answers : null;
};

/** A draft holding `answer`; a blank one is the empty draft. */
const draftOfAnswer = (
  question: AskUserQuestion,
  answer: string,
): AskUserDraft => {
  if (askUserOptionsOf(question).includes(answer)) {
    return { ...EMPTY_ASK_USER_DRAFT, picked: [answer] };
  }
  if (answer === "") {
    return EMPTY_ASK_USER_DRAFT;
  }
  return {
    ...EMPTY_ASK_USER_DRAFT,
    text: answer,
    ownWords: askUserOptionsOf(question).length > 0,
  };
};

/** The drafts a card opens with: each question's default, where it has one. */
export const initialAskUserDrafts = (
  questions: readonly AskUserQuestion[],
): Record<number, AskUserDraft> =>
  Object.fromEntries(
    questions.flatMap((question, index) =>
      question.default === undefined || question.default === ""
        ? []
        : [[index, draftOfAnswer(question, question.default)]],
    ),
  );

/**
 * The user's own words in a card that closed without sending, to keep in the
 * composer: each question as it was asked, its words on the line below, and
 * a blank line between questions. The question stays with them because the
 * closed card no longer shows it. Words the card opened with (`opened`: a
 * default, or an answer already sent) are not the user's unsent ones.
 */
export const unsentAskUserWords = (
  questions: readonly AskUserQuestion[],
  drafts: Readonly<Record<number, AskUserDraft>>,
  opened: Readonly<Record<number, AskUserDraft>>,
): string =>
  questions
    .flatMap(({ question }, index) => {
      const words = askUserDraftOf(drafts, index).text.trim();
      return words === "" || words === askUserDraftOf(opened, index).text.trim()
        ? []
        : [`${question.trim()}\n${words}`];
    })
    .join("\n\n");

/**
 * The answers of the options picked on the card since it opened. A default
 * nobody touched is not the user's choice, and words typed into the card were
 * not sent, so neither is among them.
 */
const pickedAskUserAnswers = (
  questions: readonly AskUserQuestion[],
  drafts: Readonly<Record<number, AskUserDraft>>,
  opened: Readonly<Record<number, AskUserDraft>>,
): AskUserAnswer[] =>
  questions.flatMap((question, index) => {
    const draft = askUserDraftOf(drafts, index);
    const before = askUserDraftOf(opened, index).picked;
    const isUntouched =
      draft.picked.length === before.length &&
      draft.picked.every((option) => before.includes(option));
    if (answersInOwnWords(question, draft) || isUntouched) {
      return [];
    }
    return askUserAnswerOf(question, draft) ?? [];
  });

/**
 * The output a message typed into the composer answers the card with. The
 * only question's answer is the words themselves; with several questions, or
 * options picked on the card, the words are the reply to the whole card.
 */
export const askUserOutputOfReply = (
  questions: readonly AskUserQuestion[],
  drafts: Readonly<Record<number, AskUserDraft>> | undefined,
  words: string,
): AskUserOutput => {
  const opened = initialAskUserDrafts(questions);
  const answers = pickedAskUserAnswers(questions, drafts ?? opened, opened);
  const [only] = questions;
  return only !== undefined && questions.length === 1 && answers.length === 0
    ? { answers: [{ question: only.question, answer: words }] }
    : { answers, reply: words };
};

/**
 * The output an edited card gives, or `null` while it gives none: with a
 * reply, the questions the drafts answer; without one, all of them.
 */
export const askUserOutputOf = (
  questions: readonly AskUserQuestion[],
  drafts: Readonly<Record<number, AskUserDraft>>,
  reply: string,
): AskUserOutput | null => {
  if (reply.trim() !== "") {
    return {
      answers: questions.flatMap(
        (question, index) =>
          askUserAnswerOf(question, askUserDraftOf(drafts, index)) ?? [],
      ),
      reply,
    };
  }
  const answers = askUserAnswersOf(questions, drafts);
  return answers === null ? null : { answers };
};

/**
 * The drafts "Edit answers" opens with: the stored answers again, the user's
 * own words in the text input, and a question without an answer at its
 * default, or empty where a reply covered it.
 */
export const askUserDraftsFromOutput = (
  questions: readonly AskUserQuestion[],
  output: AskUserOutput,
): Record<number, AskUserDraft> => {
  const defaults =
    output.reply === undefined ? initialAskUserDrafts(questions) : {};
  const answers = askUserAnswersByQuestion(questions, output) ?? [];
  return Object.fromEntries(
    questions.map((question, index) => {
      const answer = answers.at(index) ?? null;
      if (answer === null) {
        return [index, askUserDraftOf(defaults, index)];
      }
      return [
        index,
        "selected" in answer
          ? { ...EMPTY_ASK_USER_DRAFT, picked: answer.selected }
          : draftOfAnswer(question, answer.answer),
      ];
    }),
  );
};
