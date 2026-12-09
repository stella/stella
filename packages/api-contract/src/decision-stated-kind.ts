import type { DecisionTypeKind } from "./case-law-decision-types";
import {
  ADVOCATE_GENERAL_ABBREVIATION,
  ADVOCATE_GENERAL_TITLE,
  decisionKindOfWord,
  type DecisionKindWordLanguage,
} from "./decision-kind-words";

/**
 * The kind of decision a citation says it names, read from the words written
 * before its reference.
 *
 * A bare case number names the court's own decision, and a writer citing
 * anything else under that number says so: `Opinion of Advocate General
 * Kokott in C-131/12`, `stanovisko generálního advokáta ve věci C-131/12`,
 * `order in T-12/20`. Only the kinds one number commonly holds side by side
 * are read: the judgment, the order and the opinion, and in Polish the
 * authority's decision and the court's resolution. A word of another kind
 * (`nález`, `határozat`) states none.
 *
 * The words are `DECISION_KIND_WORDS` in the languages the reference
 * grammars read their case prefixes in, and an Advocate General's title
 * (`ADVOCATE_GENERAL_TITLE`, `ADVOCATE_GENERAL_ABBREVIATION`) names the
 * opinion. A word that also names something else in the sentence around it
 * (`legal order`, `postanowienia umowy`, `Beschluss der Kommission`) is read
 * as that; a misread kind would narrow the number to the wrong decision.
 */
export type StatedDecisionKind = Extract<
  DecisionTypeKind,
  "judgment" | "order" | "opinion" | "administrative_decision" | "resolution"
>;

const STATED_KINDS: ReadonlySet<DecisionTypeKind> = new Set<StatedDecisionKind>(
  ["judgment", "order", "opinion", "administrative_decision", "resolution"],
);

const isStatedKind = (kind: DecisionTypeKind): kind is StatedDecisionKind =>
  STATED_KINDS.has(kind);

const STATED_KIND_LANGUAGES = [
  "cs",
  "sk",
  "pl",
  "en",
  "fr",
  "de",
  "it",
  "pt",
  "es",
] as const satisfies readonly DecisionKindWordLanguage[];

/**
 * How many words before a reference can still state its kind. Numbers do not
 * count: a date between the kind and the reference (`postanowieniem Sądu
 * Najwyższego z dnia 12 maja 2020 r., sygn. akt`) is part of the citation.
 */
const STATED_KIND_WINDOW_WORDS = 10;

const HAS_LETTER = /\p{L}/u;

const WORD = /\p{L}+/gu;

/**
 * A token that is itself a reference: a number with its year or register
 * (`3470/2019`, `C-268/13`, `29/05`) or an ECLI (`EU:C:2014:2271`).
 */
const REFERENCE_TOKEN =
  /\p{N}\/\p{N}|(?<!\p{L})\p{L}{2,}:\p{L}[\p{L}\p{N}.]*:\p{N}{4}:/u;

/** A date written with slashes (`25/06/2013`), which is no reference. */
const SLASHED_DATE = /^\(?\p{N}{1,2}\/\p{N}{1,2}\/\p{N}{2,4}\b/u;

/**
 * Punctuation that ends a citation, a closing quote after it included:
 * `C-268/13,`, `EU:C:2014:2271).`, `(C-268/13):`, `C-268/13."`.
 */
const CLOSING_PUNCTUATION = /[,;.:)\]]['"”’“‘»]*$/u;

/**
 * What may follow a reference inside its citation: an appeal or procedure
 * mark (`P`, `P(R)`, `P-R`, `PPU`, `RENV`), with its punctuation.
 */
const REFERENCE_TAIL =
  /^[^\p{L}]*(?:\p{Lu}{1,4}(?:-\p{Lu}{1,4}|\(\p{Lu}\))?[^\p{L}]*)?$/u;

/**
 * A reference that is a whole citation of its own wherever it stands: a
 * European court's docket (`C-268/13`, `T-12/20`) or an ECLI. Nothing after
 * it but its mark belongs to it, so it ends its citation even unpunctuated
 * (`Opinion … in C-131/12 was rejected in`), unless joined cases run on
 * (`C-885/19 P and C-898/19`).
 */
const SELF_CONTAINED_REFERENCE =
  /^[^\p{L}\p{N}]*(?:[CTF]\p{Pd}\p{N}+\/\p{N}{2}(?!\p{N})|(?:[Ee][Cc][Ll][Ii]:)?\p{L}{2,}:\p{L}[\p{L}\p{N}.]*:\p{N}{4}:)/u;

/** The words joined cases are listed with, in the European courts' languages. */
const JOINING_WORDS: ReadonlySet<string> = new Set([
  "and",
  "et",
  "und",
  "a",
  "i",
  "e",
  "y",
  "és",
  "oraz",
  "en",
]);

/** How many tokens an appeal mark spreads over after its reference. */
const REFERENCE_TAIL_TOKENS = 2;

/**
 * The token indexes a citation closes at: punctuation ends it, on the
 * reference or after its appeal mark (`C-268/13.`, `C-885/19 P,`). A number
 * running on into words (`Regulation 2016/679 in`, `C-885/19 P and
 * C-898/19`, `č. 99/1963 Sb.`) closes none.
 */
const citationEndAfter = (
  tokens: readonly string[],
  index: number,
): number | null => {
  const token = tokens[index] ?? "";
  if (!REFERENCE_TOKEN.test(token) || SLASHED_DATE.test(token)) {
    return null;
  }
  const selfContained = SELF_CONTAINED_REFERENCE.test(token);
  const last = Math.min(tokens.length - 1, index + REFERENCE_TAIL_TOKENS);
  let end = index;
  for (let at = index; at <= last; at += 1) {
    const next = tokens[at] ?? "";
    if (at > index && !REFERENCE_TAIL.test(next)) {
      return selfContained && !JOINING_WORDS.has(next.toLowerCase())
        ? end
        : null;
    }
    if (CLOSING_PUNCTUATION.test(next)) {
      return at;
    }
    end = at;
  }
  return selfContained ? end : null;
};

const citationEnds = (tokens: readonly string[]): ReadonlySet<number> => {
  const ends = new Set<number>();
  for (let index = 0; index < tokens.length; index += 1) {
    const end = citationEndAfter(tokens, index);
    if (end !== null) {
      ends.add(end);
    }
  }
  return ends;
};

/**
 * Where the first reference in `text` begins, or -1 when it has none. A
 * citation's own words stand before it: `rozsudek ze dne 9. 6. 2021, sp. zn.`
 * is read, the reference after it is not.
 */
export const referenceTokenStart = (text: string): number => {
  for (const token of text.matchAll(/\S+/gu)) {
    if (REFERENCE_TOKEN.test(token[0])) {
      return token.index;
    }
  }
  return -1;
};

/**
 * The text's last tokens, up to the window's count of words, and the words
 * just before them: a kind word at the window's edge is still read with the
 * words written before it (`legal order`, `my judgment`).
 *
 * The window ends after an earlier citation's closing reference: the words
 * before it belong to that citation (`sentencia Petru (C-268/13), apartado
 * 22. Véase el auto Abdallah (C-144/11`), so they state nothing about this
 * one.
 */
const windowBefore = (
  text: string,
): { window: string; prior: readonly string[] } => {
  const tokens = text.trim().split(/\s+/u);
  const ends = citationEnds(tokens);
  let words = 0;
  let start = tokens.length;
  while (
    start > 0 &&
    words < STATED_KIND_WINDOW_WORDS &&
    !ends.has(start - 1)
  ) {
    start -= 1;
    if (HAS_LETTER.test(tokens[start] ?? "")) {
      words += 1;
    }
  }
  // Words before an earlier citation's end belong to it, not to this one's
  // surroundings.
  let from = start;
  while (from > 0 && !ends.has(from - 1)) {
    from -= 1;
  }
  const before = [...tokens.slice(from, start).join(" ").matchAll(WORD)];
  return {
    window: tokens.slice(start).join(" "),
    prior: before.slice(-2).map((match) => match[0].toLowerCase()),
  };
};

/**
 * The words lowercase `orders` names decisions after: an article, a
 * possessive or a preposition (`in orders`, `the Court's orders`). After
 * anything else it is the verb: `the Member State orders disclosure`.
 */
const ENGLISH_PLURAL_ORDER_LEADS: ReadonlySet<string> = new Set([
  "the",
  "a",
  "an",
  "this",
  "these",
  "those",
  "its",
  "their",
  "s",
  "in",
  "by",
  "of",
  "see",
  "cf",
  "per",
  "under",
  "with",
]);

/** `in order to`, `in order for`, `in order that`: a purpose, not a decision. */
const ENGLISH_PURPOSE_NEXT: ReadonlySet<string> = new Set([
  "to",
  "for",
  "that",
]);

/** A person's own view: `in my judgment`. */
const ENGLISH_PERSONAL: ReadonlySet<string> = new Set([
  "my",
  "our",
  "your",
  "his",
  "her",
  "their",
  "own",
]);

/** `order` as an arrangement, not a decision: `the EU legal order`. */
const ENGLISH_PROSE_ORDER: ReadonlySet<string> = new Set([
  "legal",
  "public",
  "social",
  "constitutional",
  "economic",
  "international",
  "political",
  "democratic",
  "natural",
  "world",
  "new",
  "chronological",
  "reverse",
  "same",
  "different",
  "alphabetical",
]);

/** `order` as the verb: `the court may order`, `the power to order`. */
const ENGLISH_VERB_LEADS: ReadonlySet<string> = new Set([
  "to",
  "shall",
  "may",
  "must",
  "can",
  "cannot",
  "could",
  "would",
  "should",
  "will",
  "not",
  "did",
  "does",
  "do",
]);

/** Polish acts whose `postanowienia` are provisions, not court orders. */
const POLISH_ACTS: ReadonlySet<string> = new Set([
  "umowy",
  "dyrektywy",
  "ustawy",
  "traktatu",
  "traktatów",
  "rozporządzenia",
  "konwencji",
  "kodeksu",
  "statutu",
  "regulaminu",
  "art",
  // Plural genitives: `postanowienia umów`.
  "umów",
  "dyrektyw",
  "ustaw",
  "rozporządzeń",
  "kodeksów",
  "statutów",
  "regulaminów",
  // Locatives after `zawarte w`: `postanowienia zawarte w umowie`.
  "umowie",
  "dyrektywie",
  "ustawie",
  "traktacie",
  "rozporządzeniu",
  "kodeksie",
  "statucie",
  "regulaminie",
]);

/**
 * The words that stand between `postanowienia` and the act whose provisions
 * they are: a pointing or referring word (`tej`, `tejże`, `ww.`,
 * `niniejszej`), `zawarte` and the preposition before the act (`w`, `z`).
 */
const POLISH_ACT_LEADS: ReadonlySet<string> = new Set([
  "tej",
  "tego",
  "tych",
  "tejże",
  "tegoż",
  "tychże",
  "niniejszej",
  "niniejszego",
  "niniejszych",
  "powyższej",
  "powyższego",
  "powołanej",
  "powołanego",
  "cytowanej",
  "cytowanego",
  "wskazanej",
  "wskazanego",
  "przedmiotowej",
  "przedmiotowego",
  "spornej",
  "spornego",
  "ww",
  "zawarte",
  "zawartych",
  "zawartej",
  "zawartego",
  "w",
  "z",
]);

/** How many such words may stand before the act. */
const POLISH_ACT_LEAD_WORDS = 3;

/**
 * The word `postanowienia` at `at` governs: the first after the words that
 * lead to an act (`postanowienia tejże umowy`, `postanowienia zawarte w
 * umowie`). A court's order is followed by its court or date instead
 * (`postanowienie SN`, `postanowienie w sprawie`, `postanowienie z dnia`).
 */
const polishGovernedWord = (
  wordAt: (index: number) => string | undefined,
  at: number,
): string | undefined => {
  for (let offset = 1; offset <= POLISH_ACT_LEAD_WORDS + 1; offset += 1) {
    const word = wordAt(at + offset);
    if (word === undefined || !POLISH_ACT_LEADS.has(word)) {
      // An article after a lead word is the basis of a court's order
      // (`postanowienie z art. 394 k.p.c.`); only right after the word does
      // it name the provisions themselves (`postanowienia art. 5`).
      return offset > 1 && word === "art" ? undefined : word;
    }
  }
  return undefined;
};

/** EU institutions whose decision is an act, not an authority's ruling. */
const POLISH_EU_INSTITUTIONS: ReadonlySet<string> = new Set([
  "komisji",
  "rady",
]);

/**
 * Words after a Polish administrative decision that introduce a court's
 * docket: `skarga na decyzję organu w sprawie II OSK …` cites the court's
 * decision on the authority's.
 */
const POLISH_COURT_DOCKET_LEADS: ReadonlySet<string> = new Set([
  "sygn",
  "sprawie",
  "sprawy",
]);

/**
 * German institutions whose `Beschluss` is an EU decision, not an order. An
 * adjective (`des Europäischen Parlaments`) is read past; `des Europäischen
 * Gerichtshofs` is a court and its `Beschluss` an order.
 */
const GERMAN_EU_INSTITUTIONS: ReadonlySet<string> = new Set([
  "kommission",
  "rates",
  "parlaments",
  "zentralbank",
  "union",
]);

/**
 * Whether an English kind word names the decision cited. Each word is read
 * as a decision unless what is written around it makes it prose: a purpose
 * (`in order to`), an arrangement (`legal order`), a view (`in my
 * judgment`), the referring court's request (`order for reference`), or the
 * verb (`the Member State orders`, `the court may order`).
 */
const namesEnglishDecision = (
  wordAt: (index: number) => string | undefined,
  at: number,
  titled: boolean,
): boolean => {
  const form = wordAt(at) ?? "";
  const previous = wordAt(at - 1);
  const next = wordAt(at + 1);
  const isPrevious = (words: ReadonlySet<string>) =>
    previous !== undefined && words.has(previous);
  if (form.startsWith("judg")) {
    return !isPrevious(ENGLISH_PERSONAL);
  }
  const purpose =
    previous === "in" && next !== undefined && ENGLISH_PURPOSE_NEXT.has(next);
  const reference =
    next === "for" &&
    (wordAt(at + 2) === "reference" ||
      wordAt(at + 2) === "preliminary" ||
      (wordAt(at + 2) === "a" && wordAt(at + 3) === "preliminary"));
  if (
    purpose ||
    reference ||
    isPrevious(ENGLISH_PROSE_ORDER) ||
    isPrevious(ENGLISH_VERB_LEADS)
  ) {
    return false;
  }
  return (
    form === "order" ||
    titled ||
    previous === undefined ||
    isPrevious(ENGLISH_PLURAL_ORDER_LEADS)
  );
};

/**
 * The window's lowercase words: `wordAt` reads them, and the two before the
 * window at -1 and -2; `count` is how many the window holds.
 */
type WindowWords = {
  wordAt: (index: number) => string | undefined;
  count: number;
};

/**
 * Whether a kind word, at `at` among the window's words, names the decision
 * cited rather than something else the sentence speaks of. `word` is as
 * written.
 */
const namesCitedDecision = (
  { wordAt, count }: WindowWords,
  at: number,
  word: string,
  kind: StatedDecisionKind,
): boolean => {
  const form = wordAt(at) ?? "";
  const next = wordAt(at + 1);
  // A bare opinion word is a view in every language (`the Court is of the
  // opinion`, `zaujal stanovisko`, `opinia biegłego`): the Advocate
  // General's opinion is read from the title, or the `AG` after it. German
  // names the Advocate General's by a word of its own, never a view.
  if (kind === "opinion") {
    return form.startsWith("schlussantr");
  }
  if (decisionKindOfWord(form, ["en"]) !== null) {
    return namesEnglishDecision(
      wordAt,
      at,
      word.at(0) !== word.at(0)?.toLowerCase(),
    );
  }
  // The referring court's request for a preliminary ruling, not a decision
  // of the court the number belongs to.
  if (
    (form.startsWith("ordonnance") &&
      next === "de" &&
      wordAt(at + 2) === "renvoi") ||
    (form.startsWith("ordinanz") &&
      next === "di" &&
      wordAt(at + 2) === "rinvio")
  ) {
    return false;
  }
  if (form.startsWith("postanowie")) {
    return !POLISH_ACTS.has(polishGovernedWord(wordAt, at) ?? "");
  }
  if (kind === "administrative_decision") {
    const after = Array.from({ length: count - at - 1 }, (_, offset) =>
      wordAt(at + 1 + offset),
    );
    return (
      (next === undefined || !POLISH_EU_INSTITUTIONS.has(next)) &&
      !after.some(
        (later) => later !== undefined && POLISH_COURT_DOCKET_LEADS.has(later),
      )
    );
  }
  if (form.startsWith("beschl")) {
    const institution =
      wordAt(at + 2) === "europäischen" ? wordAt(at + 3) : wordAt(at + 2);
    return !(
      (next === "der" || next === "des") &&
      institution !== undefined &&
      GERMAN_EU_INSTITUTIONS.has(institution)
    );
  }
  return true;
};

type Stated = { kind: StatedDecisionKind; end: number };

const nearestOf = (stated: readonly Stated[]): Stated | null => {
  let nearest: Stated | null = null;
  for (const candidate of stated) {
    if (nearest === null || candidate.end > nearest.end) {
      nearest = candidate;
    }
  }
  return nearest;
};

/**
 * The kind the words before a reference state, the one written nearest the
 * reference winning (`the judgment, contrary to the Opinion of Advocate
 * General Kokott, in C-131/12` is the opinion; `the Opinion of Advocate
 * General Kokott was followed by the judgment in
 * C-131/12` is the judgment). Only the last few words count, so a kind named
 * earlier in a sentence about something else is not read; null when none is
 * stated there.
 *
 * A court's kind outranks an authority's decision, which a citation names as
 * what the court ruled on (`wyrok … w sprawie skargi na decyzję …`), and the
 * bare `AG` counts only where no kind word is written (`the judgment of AG
 * Berlin` is a German local court's judgment).
 */
export const statedDecisionKindBefore = (
  text: string,
): StatedDecisionKind | null => {
  const { window, prior } = windowBefore(text);
  const matches = [...window.matchAll(WORD)];
  const lower = matches.map((match) => match[0].toLowerCase());
  const words: WindowWords = {
    wordAt: (index) => (index < 0 ? prior.at(index) : lower[index]),
    count: lower.length,
  };
  const stated: Stated[] = [
    ...matches.flatMap((match, at) => {
      const kind = decisionKindOfWord(match[0], STATED_KIND_LANGUAGES);
      return kind !== null &&
        isStatedKind(kind) &&
        namesCitedDecision(words, at, match[0], kind)
        ? [{ kind, end: match.index + match[0].length }]
        : [];
    }),
    ...[...window.matchAll(ADVOCATE_GENERAL_TITLE)].map((match) => ({
      kind: "opinion" as const,
      end: match.index + match[0].length,
    })),
  ];
  const ofCourts = stated.filter(
    ({ kind }) => kind !== "administrative_decision",
  );
  const named = nearestOf(ofCourts.length > 0 ? ofCourts : stated);
  if (named !== null) {
    return named.kind;
  }
  return ADVOCATE_GENERAL_ABBREVIATION.test(window) ? "opinion" : null;
};
