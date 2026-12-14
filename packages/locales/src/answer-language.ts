import { isUiLocale } from "./helpers.js";
import { UI_LOCALES } from "./languages.js";
import type { UiLocale } from "./languages.js";

/** Chat answers in the language of the question, the default. */
export const ANSWER_LANGUAGE_OF_QUESTION = "question";

/** The language a person's chat answers are written in: the question's, or
 *  one fixed UI language. */
export type ChatAnswerLanguage = typeof ANSWER_LANGUAGE_OF_QUESTION | UiLocale;

/** Every choice, the question's language first, then the UI languages. */
export const CHAT_ANSWER_LANGUAGES: readonly [
  typeof ANSWER_LANGUAGE_OF_QUESTION,
  ...UiLocale[],
] = [ANSWER_LANGUAGE_OF_QUESTION, ...UI_LOCALES];

export const isChatAnswerLanguage = (
  value: unknown,
): value is ChatAnswerLanguage =>
  value === ANSWER_LANGUAGE_OF_QUESTION || isUiLocale(value);
