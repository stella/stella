/**
 * The decision-type word a citation is introduced with, read from the text.
 *
 * Courts cite a file by its docket number, and a file may hold several
 * decisions: the nález on the merits and the usnesení that prepared it
 * share one spisová značka. The citing sentence usually says which one it
 * means ("nález sp. zn. II. ÚS 2766/14", "usnesením Nejvyššího soudu ze dne
 * 11. 6. 2014, č. j. 30 Cdo 292/2014-493"). The extractor's regex keeps the
 * number and drops that word; this keeps it, as a hint the resolver prefers
 * over any inference about the file's structure.
 *
 * A hint is a family, not a spelling: the Czech and Slovak words for one
 * kind of decision map to one value, and the resolver matches every stored
 * `decision_type` spelling in that family. The stored set is small so the
 * CHECK on the column stays honest. The words themselves, and the kind each
 * names, are the contract's (`DECISION_KIND_WORDS`); this module keeps the
 * stored values and which kind each stands for.
 */

// parser-output-unchanged: [case-law-citations] the families are read by the resolver only; extracted citations and their hints are identical.
// parser-output-unchanged: the families name more stored types for the resolver; the hint each word yields is identical.
// parser-output-unchanged: the kind words moved to the contract verbatim; the hint each Czech, Slovak and Hungarian form yields is identical, and the Polish forms are not read here.
import type { DecisionTypeKind } from "@stll/api-contract/case-law-decision-types";
import {
  decisionKindOfWord,
  type DecisionKindWordLanguage,
} from "@stll/api-contract/decision-kind-words";

export const CITATION_DECISION_TYPE_HINT = {
  MERITS: "nález",
  ORDER: "usnesení",
  JUDGMENT: "rozsudek",
  OPINION: "stanovisko",
} as const;

export type CitationDecisionTypeHint =
  (typeof CITATION_DECISION_TYPE_HINT)[keyof typeof CITATION_DECISION_TYPE_HINT];

/** The same values as a list, for the column's CHECK. */
export const CITATION_DECISION_TYPE_HINTS = [
  CITATION_DECISION_TYPE_HINT.MERITS,
  CITATION_DECISION_TYPE_HINT.ORDER,
  CITATION_DECISION_TYPE_HINT.JUDGMENT,
  CITATION_DECISION_TYPE_HINT.OPINION,
] as const;

/**
 * Which stored `decision_type` values each hint names, lowercase, as the
 * adapters write them for the Czech, Slovak and Hungarian courts, and for the
 * Court of Justice, whose rows carry one English type in every language. One
 * case there can hold a judgment, an order and the Advocate General's opinion,
 * and "rozsudek ve věci C-72/24" says which. A hint matches a candidate when
 * `lower(decision_type)` is in its family.
 */
export const CITATION_DECISION_TYPE_HINT_FAMILIES = {
  // `határozat` is Hungarian for a decision of any kind; `hu-bhgy` stores it
  // only where the document names no narrower one, which is the merits
  // decision of a body that issues nothing else (the Alkotmánybíróság, the
  // Kúria's jogegységi határozat).
  [CITATION_DECISION_TYPE_HINT.MERITS]: ["nález", "határozat"],
  [CITATION_DECISION_TYPE_HINT.ORDER]: [
    "usnesení",
    "uznesenie",
    "végzés",
    "order",
  ],
  [CITATION_DECISION_TYPE_HINT.JUDGMENT]: [
    "rozsudek",
    "rozsudok",
    "ítélet",
    "judgment",
  ],
  [CITATION_DECISION_TYPE_HINT.OPINION]: [
    "stanovisko",
    "stanovisko pléna",
    "opinion",
  ],
} as const satisfies Record<CitationDecisionTypeHint, readonly string[]>;

/**
 * The languages whose kind words introduce a hint: those of the courts that
 * store the decision types in the families above.
 */
const HINT_LANGUAGES = [
  "cs",
  "sk",
  "hu",
] as const satisfies readonly DecisionKindWordLanguage[];

/**
 * The hint each kind a word names stands for. A `határozat` names a decision
 * of any kind, which these courts store for the merits decision of a body
 * that issues nothing narrower, so it reads as the merits.
 */
const HINT_OF_KIND: Partial<
  Record<DecisionTypeKind, CitationDecisionTypeHint>
> = {
  finding: CITATION_DECISION_TYPE_HINT.MERITS,
  decision: CITATION_DECISION_TYPE_HINT.MERITS,
  order: CITATION_DECISION_TYPE_HINT.ORDER,
  judgment: CITATION_DECISION_TYPE_HINT.JUDGMENT,
  opinion: CITATION_DECISION_TYPE_HINT.OPINION,
};

const hintOfWord = (word: string): CitationDecisionTypeHint | undefined => {
  const kind = decisionKindOfWord(word, HINT_LANGUAGES);
  return kind === null ? undefined : HINT_OF_KIND[kind];
};

/**
 * How far before the number the introducing word may stand, and how many
 * tokens may sit between them. "usnesením Nejvyššího soudu ze dne 11. 6.
 * 2014, č. j." is nine tokens and 48 characters; the bounds leave room for a
 * longer court name, not for an earlier clause.
 */
const HINT_WINDOW_CHARS = 96;
const HINT_MAX_BRIDGE_TOKENS = 12;

/**
 * What may stand between the word and the number without breaking the
 * bond: words (the court's name, "ze dne"), the date and docket labels
 * ("11.", "6.", "2014,", "sp.", "zn.", "č.", "j."), and bare punctuation.
 * A token carrying a slash is a docket number of its own, and the word
 * before it introduced that one, not this one.
 */
const BRIDGE_TOKEN = /^[(\p{L}\d.,;:)\-–]+$/u;
const DOCKET_NUMBER = /\//u;

const LEADING_PUNCTUATION = new Set(["(", "„", '"', "'"]);
const TRAILING_PUNCTUATION = new Set([",", ";", ":", ".", ")", "“", '"', "'"]);

// Index scans rather than `^[…]+|[…]+$`: an unanchored trailing class is
// quadratic on a long punctuation run, and token text comes from the corpus.
const stripToken = (token: string): string => {
  let start = 0;
  let end = token.length;
  while (start < end && LEADING_PUNCTUATION.has(token[start] ?? "")) {
    start += 1;
  }
  while (end > start && TRAILING_PUNCTUATION.has(token[end - 1] ?? "")) {
    end -= 1;
  }
  return token.slice(start, end).toLowerCase();
};

/**
 * The decision-type word that introduces the citation starting at
 * `matchIndex` in `text`, or null when no word binds to it. Walks back from
 * the number, token by token: the nearest hint word wins, a docket number or
 * any token outside the bridge vocabulary ends the walk. Conservative by
 * construction: no hint beats a wrong one.
 */
export const detectCitationDecisionTypeHint = (
  text: string,
  matchIndex: number,
): CitationDecisionTypeHint | null => {
  const windowStart = Math.max(0, matchIndex - HINT_WINDOW_CHARS);
  const tokens = text.slice(windowStart, matchIndex).trim().split(/\s+/u);
  let bridged = 0;
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const raw = tokens[i] ?? "";
    if (raw === "") {
      continue;
    }
    if (DOCKET_NUMBER.test(raw) || !BRIDGE_TOKEN.test(raw)) {
      return null;
    }
    const hint = hintOfWord(stripToken(raw));
    if (hint !== undefined) {
      return hint;
    }
    bridged += 1;
    if (bridged >= HINT_MAX_BRIDGE_TOKENS) {
      return null;
    }
  }
  return null;
};
