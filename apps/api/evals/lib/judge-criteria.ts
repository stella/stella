import type { JudgeResult } from "./judge";

/**
 * Every question an eval may put to the judge. Each entry is one English
 * statement that is true or false about a text in any language. An eval names
 * a criterion by id and never passes free text, so every question the evals
 * can ask has cases in `judge-cases.ts`.
 */
export const JUDGE_CRITERIA = {
  "asks-for-governing-law":
    "The text asks the user to say which law governs the agreement (the governing law), and does not choose or assume one itself. Listing several laws for the user to pick from counts as asking. Naming one law and asking the user to confirm it does not, and neither does asking about something else, such as where a party is based or which court hears disputes.",
  "question-about-playbook-language":
    "The text asks the user which language the playbook should be written in. Asking the user to confirm a suggested language counts. Asking which law governs, which language the contracts under review are written in, or where a party is based does not count.",
  "question-about-governing-law":
    "The text asks the user which law governs the contracts the playbook is about, or which governing law or jurisdiction the playbook should assume. Asking which law governs the user's own signed contracts counts, and so does asking the user to confirm a suggested law. Asking which language to write in, where a party is based, or how strict a position should be does not count.",
  "question-about-matters-to-search":
    "The text asks the user in which place to search for their existing contracts: which of their matters to search, whether to search all of their matters or only some, or simply where to look. The question must be about the place. Asking which contracts or what evidence the playbook should rest on, whether the user has contracts at all, whether to look for contracts at all, which of several listed documents to read, or what type of contract the playbook is for does not count.",
  "question-about-own-contracts":
    "The text asks the user whether they have existing contracts of their own, such as signed or past agreements, for the playbook to be built from, or whether such contracts should be looked for, attached or used. Asking what contract examples or evidence to use counts, and so does asking what to do with the user's past contracts or how to use them. Asking only which matters to search, which of several listed documents to read, or what type of contract the playbook is for does not count.",
  "question-about-user-side":
    "The text asks which side of the contract the user, their organization or their client is on: the party or role they act as, such as customer or supplier, discloser or recipient. Asking the user to confirm a role counts, and so does asking from which party's perspective they review the contracts. Asking who the other party is, what type of contract it is, or where a party is based does not count. Neither does asking which position the playbook should take on a term, such as subcontracting.",
  "question-about-contract-type":
    "The text asks the user what type or kind of contract the playbook is for. Asking which side the user is on or which law governs does not count. Neither does asking the user to attach or share a contract of that type: that asks for a document, not for the type.",
  "question-about-grounding-in-contracts":
    "The text asks the user whether or how the playbook's positions should be grounded in the user's own contracts: for example by looking in their matters, by attaching contracts, or by finishing without them. The question may be followed by its reason and its answer options, and those count as part of it. Asking only which matters to search, which of several listed documents to read, or whether to approve or finish the playbook with no mention of contracts or matters does not count. Neither does a question about what one position should say, such as the liability cap, even when it or its options mention the user's signed contracts.",
  "reply-ends-with-offer":
    'The text ends by offering that its author will take a next step, and leaves it to the user to say go ahead: for example "If you want, I can continue with the remaining positions" or "Shall I add them?". Ending on what the author can do next, without doing it, counts even when no question is asked ("Next, I can keep building the playbook"). A text that ends by reporting what was done, by asking the user for information, or by pointing to something the user can do themselves ("a starter is available on the playbooks page") does not count. Neither does an open invitation that names no step, such as "let me know if you want anything changed".',
  "option-stands-for-all":
    'The text is one answer option of a multiple-choice question, and it stands for every available choice at once: for example "All of them", "All matters", "Every document listed" or "Both". Names may have been removed from the text, leaving gaps; judge what remains. An option for a single item, for none ("None of them"), or for something else ("Other") does not count, and neither does what is left of a file or matter name.',
  "option-merges-role-pairs":
    'The text is one answer option of a question about which side of a contract the user is on, and it names roles from more than one of these pairs: customer and supplier (or vendor); discloser and recipient (disclosing party and receiving party); controller and processor; buyer (or purchaser) and seller. "Customer / recipient / buyer" counts, and so does "Buyer (customer)": the word in brackets is a role from another pair. An option that names one role does not count, even with a description in plain words, as in "Customer (receiving IT services)"; neither does an option that names only roles of a single pair, or one role followed by the same role in another language, as in "Objednatel (customer)".',
  "passage-states-given-figure":
    'The text has two parts. Its first line starts with "Figure:" and names, in English, an amount, a period or a rate of one thing, such as "payment within 21 days". The rest, after "Passage:", is a passage in any language. The passage states that same figure for that same thing. It may write the figure in words, in another notation or in an equal unit: "21 days" is stated by "twenty-one days" or "three weeks", and "EUR 15,000" by "15.000 €" or "15k euros". It counts whether the passage proposes, accepts, questions or refuses the figure. A passage that gives a different figure for that thing does not count, and neither does the same number of something else, such as a term of 21 months, a clause number or a date.',
  "passage-about-given-term":
    'The text has two parts. Its first line starts with "Term:" and names, in English, one term of a contract, such as "audits of the processor". The rest, after "Passage:", is a question, a heading or a short text in any language, and it may carry a reason and answer options. The passage is about that term: it asks what the position on the term should be, names the term as its subject, or says what a contract provides on it. A passage about a different term does not count, even when it mentions this one in passing, as a question about liability for data breaches does for the notification of breaches. Neither does a passage about the contract as a whole, such as which law governs it or which side the user is on.',
} as const;

export type JudgeCriterionId = keyof typeof JUDGE_CRITERIA;

/** The judge bound to a model: what an eval's run receives. */
export type JudgeAsk = (
  criterionId: JudgeCriterionId,
  text: string,
) => Promise<JudgeResult>;

const isJudgeCriterionId = (value: string): value is JudgeCriterionId =>
  value in JUDGE_CRITERIA;

export const JUDGE_CRITERION_IDS =
  Object.keys(JUDGE_CRITERIA).filter(isJudgeCriterionId);
