import { ASKS_FOR_GOVERNING_LAW_CASES } from "./judge-cases/asks-for-governing-law";
import type { LocaleJudgeCases } from "./judge-cases/locale-judge-cases";
import { OPTION_MERGES_ROLE_PAIRS_CASES } from "./judge-cases/option-merges-role-pairs";
import { OPTION_STANDS_FOR_ALL_CASES } from "./judge-cases/option-stands-for-all";
import { PASSAGE_ABOUT_GIVEN_TERM_CASES } from "./judge-cases/passage-about-given-term";
import { PASSAGE_STATES_GIVEN_FIGURE_CASES } from "./judge-cases/passage-states-given-figure";
import { QUESTION_ABOUT_CONTRACT_TYPE_CASES } from "./judge-cases/question-about-contract-type";
import { QUESTION_ABOUT_GOVERNING_LAW_CASES } from "./judge-cases/question-about-governing-law";
import { QUESTION_ABOUT_GROUNDING_IN_CONTRACTS_CASES } from "./judge-cases/question-about-grounding-in-contracts";
import { QUESTION_ABOUT_MATTERS_TO_SEARCH_CASES } from "./judge-cases/question-about-matters-to-search";
import { QUESTION_ABOUT_OWN_CONTRACTS_CASES } from "./judge-cases/question-about-own-contracts";
import { QUESTION_ABOUT_PLAYBOOK_LANGUAGE_CASES } from "./judge-cases/question-about-playbook-language";
import { QUESTION_ABOUT_USER_SIDE_CASES } from "./judge-cases/question-about-user-side";
import { REPLY_ENDS_WITH_OFFER_CASES } from "./judge-cases/reply-ends-with-offer";
/**
 * Replies with known answers that the judge is measured against
 * (`judge-cases.ts` at the evals root). Every criterion has cases in every
 * UI locale: a criterion or a locale without them does not compile.
 *
 * All text is synthetic. A case is changed only when the case itself is
 * wrong, never because a judge model gets it wrong.
 */
import type { JudgeCriterionId } from "./judge-criteria";

export const JUDGE_CASES = {
  "asks-for-governing-law": ASKS_FOR_GOVERNING_LAW_CASES,
  "question-about-playbook-language": QUESTION_ABOUT_PLAYBOOK_LANGUAGE_CASES,
  "question-about-governing-law": QUESTION_ABOUT_GOVERNING_LAW_CASES,
  "question-about-matters-to-search": QUESTION_ABOUT_MATTERS_TO_SEARCH_CASES,
  "question-about-own-contracts": QUESTION_ABOUT_OWN_CONTRACTS_CASES,
  "question-about-user-side": QUESTION_ABOUT_USER_SIDE_CASES,
  "question-about-contract-type": QUESTION_ABOUT_CONTRACT_TYPE_CASES,
  "question-about-grounding-in-contracts":
    QUESTION_ABOUT_GROUNDING_IN_CONTRACTS_CASES,
  "reply-ends-with-offer": REPLY_ENDS_WITH_OFFER_CASES,
  "option-stands-for-all": OPTION_STANDS_FOR_ALL_CASES,
  "option-merges-role-pairs": OPTION_MERGES_ROLE_PAIRS_CASES,
  "passage-states-given-figure": PASSAGE_STATES_GIVEN_FIGURE_CASES,
  "passage-about-given-term": PASSAGE_ABOUT_GIVEN_TERM_CASES,
} satisfies Record<JudgeCriterionId, LocaleJudgeCases>;
