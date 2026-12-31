import { panic } from "better-result";

import {
  DECISION_TYPE_KIND_OTHER,
  type DecisionTypeKind,
} from "@stll/api-contract/case-law-decision-types";
import { maxOf, pushEach } from "@stll/collections";
import type {
  JurisdictionProfile,
  WorkIdentifier,
} from "@stll/legal-atlas/provision-citation-profile";
import { provisionCitationProfileFor } from "@stll/legal-atlas/provision-citation-profiles";
import { corpusTokens } from "@stll/legal-morphology/corpus-tokens";
import { functionWordKey } from "@stll/legal-morphology/function-words";
import type { MorphologyLanguage } from "@stll/legal-morphology/stem";
import { stemCorpusText } from "@stll/legal-morphology/stem-text";
import {
  collapseSpacedLetters,
  foldToAscii,
  normalizeNumericIndices,
  normalizeUnicode,
} from "@stll/text-normalize";

import {
  decisionTypeFilter,
  JURISDICTION_DECISION_TYPE_KINDS,
  KINDED_DECISION_TYPES,
  statedDecisionTypesOf,
} from "@/api/lib/case-law/decision-type-kind";
import {
  provisionKeyFilterTerms,
  type ProvisionKeyFilterType,
} from "@/api/lib/case-law/provision-keys";
import { COURT_PARTITION_FIELD } from "@/api/lib/legal-search/corpus-index-group-contract";
import type { CorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CorpusProvisionMention,
  readCorpusProvisionMentions,
} from "@/api/lib/legal-search/corpus-provision-mentions";
import {
  CORPUS_QUERY_VARIANT_POLICY,
  type CorpusIndexQueryVariant,
} from "@/api/lib/legal-search/corpus-query-variant-policy";

/**
 * Quote a trusted-shape filter value for a corpus-index field clause.
 * Backslashes are escaped before quotes so a trailing backslash cannot
 * swallow the closing quote and let the remainder parse as DSL.
 */
export const quoteCorpusValue = (value: string): string =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/**
 * Quote pairs a phrase may be written in. Straight quotes are symmetric; the
 * others are the typographic conventions of the corpus's own jurisdictions
 * (Czech/German „…“, Polish „…”, French/Russian «…», German »…«), so a phrase
 * pasted out of a judgment is read as a phrase rather than as loose words.
 *
 * Single quotes are deliberately absent: an apostrophe inside a word (l'État,
 * d'une) would open a span that never closes and swallow the rest of the query.
 * `“` is both an opener (English) and a valid closer for `„` (Czech); reading
 * it as an opener only where it starts a span keeps both conventions working.
 */
const PHRASE_QUOTE_CLOSERS = new Map<string, string>([
  ['"', '"'],
  ["“", "”"],
  ["„", "“”"],
  ["«", "»"],
  ["»", "«"],
]);

/**
 * Index of the first character in `closers`, or -1. Every quote character is
 * in the BMP, so scanning UTF-16 units cannot split a surrogate pair into a
 * false match.
 */
const findPhraseEnd = (text: string, from: number, closers: string): number => {
  for (let index = from; index < text.length; index += 1) {
    if (closers.includes(text.charAt(index))) {
      return index;
    }
  }
  return -1;
};

/**
 * What one piece of user text asks the engine for. `value` is already reduced
 * to unicode word characters (a phrase's words separated by single spaces), so
 * a consumer never has to re-derive the safety rule. The distinction is not
 * cosmetic: a term may be rewritten — expanded to morphological variants, say —
 * where a phrase may not, because rewriting a phrase's words would silently
 * change what the reader asked to match adjacently.
 */
export type CorpusQueryToken =
  { type: "phrase"; value: string } | { type: "term"; value: string };

/**
 * Split free user text into phrase and term tokens. The single splitter over
 * this input: anything that reads the query's structure (clause building,
 * rewriting) consumes these tokens rather than re-scanning the raw string,
 * so two scanners cannot drift into two answers about where a phrase ends.
 *
 * A balanced quoted span becomes one phrase token. An unbalanced quote carries
 * no span, so its text degrades to ordinary terms rather than to an engine
 * parse error; an empty span yields no token at all. The whole-query predicate
 * needs the same folded spans with their punctuation and quotes intact.
 */
const readSpans = (text: string, fold: (span: string) => string) => {
  const tokens: CorpusQueryToken[] = [];
  let plain = "";
  let folded = "";

  const flushPlain = () => {
    const span = fold(plain);
    folded += span;
    const terms = corpusTokens(span);
    plain = "";
    for (const term of terms) {
      tokens.push({ type: "term", value: term });
    }
  };

  let index = 0;
  while (index < text.length) {
    const char = text.charAt(index);
    const closers = PHRASE_QUOTE_CLOSERS.get(char);
    if (closers === undefined) {
      plain += char;
      index += 1;
      continue;
    }

    const end = findPhraseEnd(text, index + 1, closers);
    if (end === -1) {
      plain += char;
      index += 1;
      continue;
    }

    flushPlain();
    const phrase = fold(text.slice(index + 1, end));
    folded += char + phrase + text.charAt(end);
    const words = corpusTokens(phrase);
    if (words.length > 0) {
      tokens.push({ type: "phrase", value: words.join(" ") });
    }
    index = end + 1;
  }
  flushPlain();

  return { tokens, folded };
};

export const readCorpusFreeText = (raw: string) => {
  const text = normalizeNumericIndices(raw).replaceAll("\u00a0", " ");
  const primary = readSpans(text, collapseSpacedLetters);
  const readings = [primary];
  const add = (candidate: ReturnType<typeof readSpans>) => {
    const existing = readings.find(
      ({ tokens }) =>
        tokens.length === candidate.tokens.length &&
        tokens.every(({ type, value }, index) => {
          const other = candidate.tokens.at(index);
          return type === other?.type && value === other.value;
        }),
    );
    if (existing) {
      return existing;
    }
    readings.push(candidate);
    return candidate;
  };
  add(readSpans(text, (span) => collapseSpacedLetters(span, "published")));
  const printed =
    primary.folded === text ? primary : add(readSpans(text, (span) => span));
  return { primary, readings, printed };
};

export const tokenizeCorpusFreeText = (raw: string) =>
  readCorpusFreeText(raw).primary.tokens;

/**
 * A query word and, where the reader typed it in spaced letters, those
 * letters: `xyzq` typed as `x y z q`. A decision may hold either, so whoever
 * asks for the word or reports it has to accept both.
 */
export type CorpusQueryWord = CorpusQueryToken & {
  /** The letters as typed, themselves readable as a query. */
  printed?: string;
};

/** The typed pieces each joined word was read from, in order. */
const printedPieces = <Joined>(
  joined: readonly Joined[],
  spellingOf: (item: Joined) => string,
  pieces: readonly string[],
): { item: Joined; group: string[] }[] => {
  let next = 0;
  return joined.map((item) => {
    const word = spellingOf(item);
    const group: string[] = [];
    let spelled = "";
    while (next < pieces.length && spelled !== word) {
      const piece = pieces[next] ?? "";
      group.push(piece);
      spelled = normalizeUnicode(spelled + piece, "NFC");
      next += 1;
    }
    return { item, group };
  });
};

/**
 * Words written back with their letters apart. A wide gap keeps spaced
 * letters off the word beside them, so they read back as the same word.
 */
const spellPieces = (groups: readonly (readonly string[])[]): string =>
  groups
    .map((group, index) => {
      const apart =
        group.length > 1 || (groups[index - 1]?.length ?? 0) > 1 ? "  " : " ";
      return `${index === 0 ? "" : apart}${group.join(" ")}`;
    })
    .join("");

/** The query's words as {@link tokenizeCorpusFreeText} reads them. */
export const readCorpusQueryWords = (raw: string): CorpusQueryWord[] => {
  const { primary, printed } = readCorpusFreeText(raw);
  if (printed === primary) {
    return primary.tokens;
  }
  // A phrase is one piece here: both readings cut the text at its quotes.
  const typed = printed.tokens;
  let offset = 0;
  const wordsOf = ({ type, value }: CorpusQueryToken) =>
    type === "phrase" ? value.replaceAll(" ", "") : value;
  return printedPieces(primary.tokens, wordsOf, typed.map(wordsOf)).map(
    ({ item: token, group }): CorpusQueryWord => {
      const phrase = typed[offset]?.value ?? token.value;
      offset += group.length;
      if (token.type === "term") {
        return group.length > 1
          ? { ...token, printed: group.join(" ") }
          : token;
      }
      return phrase === token.value
        ? token
        : {
            ...token,
            printed: `"${spellPieces(printedPieces(token.value.split(" "), (word) => word, phrase.split(" ")).map(({ group: letters }) => letters))}"`,
          };
    },
  );
};

/**
 * What an excerpt marks: each word as read, and its letters where they stand
 * side by side as typed.
 */
export const corpusExcerptTokens = (raw: string): CorpusQueryToken[] =>
  readCorpusQueryWords(raw).flatMap((word): CorpusQueryToken[] =>
    word.printed === undefined
      ? [word]
      : [
          { type: word.type, value: word.value },
          { type: "phrase", value: corpusTokens(word.printed).join(" ") },
        ],
  );

/** Every word once, in input order, with its typed letters where any had them. */
export const distinctCorpusQueryWords = (
  words: readonly CorpusQueryWord[],
): CorpusQueryWord[] => {
  const distinct = new Map<string, CorpusQueryWord>();
  for (const word of words) {
    if (distinct.get(word.value)?.printed !== undefined) {
      continue;
    }
    distinct.set(word.value, word);
  }
  return [...distinct.values()];
};

/**
 * What a query requires and what it stopped requiring.
 *
 * `dropped` carries the words as the reader wrote them, not their comparison
 * keys: it is read back to the reader ("searched without: jak, musí, být")
 * and quoting a normalised form at someone who typed something else reads as
 * a different query than the one they ran.
 */
export type CorpusQueryPartition<
  Token extends CorpusQueryToken = CorpusQueryToken,
> = {
  /** The tokens the clause is built from, in input order. */
  required: readonly Token[];
  /** Term tokens left out as function words, in input order. */
  dropped: readonly string[];
};

/**
 * Split a query's tokens into the ones it requires and the function words it
 * does not.
 *
 * The one owner of the rule, called both by the clause builder and by
 * whatever reports the query back to its caller, so the clause and the
 * report cannot disagree about which words were required.
 *
 * Three things are never dropped. A phrase, because its words are what it
 * asked to match adjacently, and dropping one silently changes the phrase
 * ({@link TOKEN_EXPANSION_POLICY} keeps a phrase verbatim for the same
 * reason). Anything at all when `functionWords` is null: no language was
 * resolved, so no list applies. And the last remaining token — a query made
 * only of function words ("jak a kdy") keeps every one of them and stays as
 * strict as it is today, because a clause built from nothing is not a
 * broader search, it is no search.
 */
export const partitionCorpusFunctionWords = <Token extends CorpusQueryToken>(
  tokens: readonly Token[],
  functionWords: ReadonlySet<string> | null,
): CorpusQueryPartition<Token> => {
  if (functionWords === null) {
    return { required: tokens, dropped: [] };
  }
  const required: Token[] = [];
  const dropped: string[] = [];
  for (const token of tokens) {
    if (
      token.type === "term" &&
      functionWords.has(functionWordKey(token.value))
    ) {
      dropped.push(token.value);
      continue;
    }
    required.push(token);
  }
  if (required.length === 0) {
    return { required: tokens, dropped: [] };
  }
  return { required, dropped };
};

type PartitionCorpusQueryTokensOptions<Token extends CorpusQueryToken> = {
  tokens: readonly Token[];
  functionWords: ReadonlySet<string> | null;
  queryVariant: CorpusIndexQueryVariant;
  jurisdiction: string | undefined;
};

type PartitionCorpusQueryTokensResult<Token extends CorpusQueryToken> = {
  baseline: CorpusQueryPartition<Token>;
  partition: CorpusQueryPartition<Token>;
  profile: JurisdictionProfile | null;
  mentions: readonly CorpusProvisionMention[];
};

/** Share original provision spans between clause construction and query reporting. */
export const partitionCorpusQueryTokens = <Token extends CorpusQueryToken>({
  tokens,
  functionWords,
  queryVariant,
  jurisdiction,
}: PartitionCorpusQueryTokensOptions<Token>): PartitionCorpusQueryTokensResult<Token> => {
  const profile =
    CORPUS_QUERY_VARIANT_POLICY[queryVariant].provisions &&
    jurisdiction !== undefined
      ? provisionCitationProfileFor(jurisdiction)
      : null;
  const mentions =
    profile === null ? [] : readCorpusProvisionMentions(tokens, profile);
  const baseline = partitionCorpusFunctionWords(tokens, functionWords);
  if (mentions.length === 0 || baseline.dropped.length === 0) {
    return { baseline, partition: baseline, profile, mentions };
  }
  const retained = new Set<Token>(baseline.required);
  for (const { consumedRange } of mentions) {
    for (const token of tokens.slice(consumedRange.start, consumedRange.end)) {
      retained.add(token);
    }
  }
  const partition = {
    required: tokens.filter((token) => retained.has(token)),
    dropped: tokens.flatMap((token) =>
      token.type === "term" && !retained.has(token) ? [token.value] : [],
    ),
  };
  return { baseline, partition, profile, mentions };
};

/**
 * Tokens written back as a query string.
 *
 * The inverse of {@link tokenizeCorpusFreeText}, and a fixed point of it: a
 * phrase keeps its quotes, so re-tokenising this string yields the tokens it
 * was built from. That is what lets a caller send a reported `queryUsed`
 * back as `query` and get the same clause, instead of a query whose phrases
 * have decayed into loose words.
 */
export const formatCorpusQueryTokens = (
  tokens: readonly CorpusQueryToken[],
): string =>
  tokens
    .map((token) =>
      token.type === "phrase" ? `"${token.value}"` : token.value,
    )
    .join(" ");

/**
 * The words a search requires, written back as a query that asks for all the
 * original asked for: spaced letters stay apart, since a query holding only
 * the word they join to would no longer reach a decision that holds them.
 */
export const formatCorpusQueryWords = (
  words: readonly CorpusQueryWord[],
): string =>
  words
    .map((word, index) => {
      const apart =
        word.printed !== undefined || words[index - 1]?.printed !== undefined;
      const gap = apart ? "  " : " ";
      return `${index === 0 ? "" : gap}${word.printed ?? formatCorpusQueryTokens([word])}`;
    })
    .join("");

/**
 * One query that a decision matches when it holds the word, joined or in the
 * letters typed. `queryFor` builds the engine query of one text.
 */
export const corpusWordQuery = (
  word: CorpusQueryWord,
  queryFor: (text: string) => string,
): string => {
  const joined = queryFor(formatCorpusQueryTokens([word]));
  return word.printed === undefined
    ? joined
    : `(${joined}) OR (${queryFor(word.printed)})`;
};

/**
 * Extra surface forms to accept alongside a term the reader typed, most
 * useful first. The typed term is deliberately NOT part of the return value:
 * this builder always emits it first, so no expander can drop or reorder what
 * the reader actually wrote. An expander that has nothing to add returns an
 * empty array.
 */
export type CorpusTermExpander = (term: string) => readonly string[];

const noTermExpansion: CorpusTermExpander = () => [];

/**
 * Whether a token kind may be rewritten before it is quoted. A phrase is
 * verbatim because rewriting its words would silently change what the reader
 * asked to match adjacently; a term stands for a word and may carry that
 * word's other inflections. Total over the token union, so a new token kind
 * cannot reach the engine without a decision recorded here.
 *
 * This holds under every expansion mode: no dictionary form is ever
 * substituted into a phrase, so a phrase matches the exact surface forms the
 * reader typed and quoting stays the way to ask for those and no others. The
 * stem leaf beside it is the generation's own and is that same phrase,
 * stemmed word for word, not another wording of it.
 */
const TOKEN_EXPANSION_POLICY = {
  phrase: "verbatim",
  term: "expandable",
} as const satisfies Record<
  CorpusQueryToken["type"],
  "verbatim" | "expandable"
>;

/**
 * Quoted leaves one query may carry. Expansion multiplies leaves per term, so
 * without a ceiling a long query would hand the engine a clause whose cost is
 * quadratic in what the reader typed. `spendLeafBudget` decides which of a
 * token's alternatives the ceiling pays for.
 */
export const CORPUS_QUERY_LEAF_BUDGET = 24;

/**
 * The stem fields a query may name, and the language the reader's words are
 * stemmed against.
 *
 * Both halves are required and neither is guessed: the fields come from the
 * generation's manifest, because a `strict` index rejects a clause over a
 * field it never declared, and the language comes from the query's
 * jurisdiction, because the corpus was stemmed under that language when it was
 * projected. Null wherever either is missing, which is what keeps a query
 * against an older generation byte-identical to what it is today.
 */
export type CorpusStemming = {
  language: MorphologyLanguage;
  fields: readonly string[];
  /**
   * The members of `fields` the generation indexes without positions. A stem
   * of more than one word is a phrase, which the engine rejects on such a
   * field, so it goes only to the others; a one-word stem reaches them all.
   */
  positionlessFields: readonly string[];
};

/**
 * `field:"stem"` for each stem field, or nothing when the text stems to
 * nothing. The stem is computed from the words as typed, so it is right
 * exactly when the reader wrote the diacritics; a reader who did not still
 * matches the surface fields, and the dictionary expander is what supplies
 * the accented forms in that case.
 */
const stemLeaves = (
  value: string,
  stemming: CorpusStemming | null,
): string[] => {
  if (stemming === null) {
    return [];
  }
  const stem = stemCorpusText(value, stemming.language);
  if (stem === "") {
    return [];
  }
  const phrase = corpusTokens(stem).length > 1;
  return stemming.fields
    .filter((field) => !phrase || !stemming.positionlessFields.includes(field))
    .map((field) => `${field}:${quoteCorpusValue(stem)}`);
};

type FurtherStemLeavesOptions = {
  value: string;
  stemming: CorpusStemming | null;
  furtherStemmings: readonly CorpusStemming[];
};

/** The stems each further language adds, without those an earlier one gave. */
const furtherStemLeaves = ({
  value,
  stemming,
  furtherStemmings,
}: FurtherStemLeavesOptions): string[][] => {
  const given = new Set(stemLeaves(value, stemming));
  return furtherStemmings.map((further) => {
    const added = stemLeaves(value, further).filter((leaf) => !given.has(leaf));
    for (const leaf of added) {
      given.add(leaf);
    }
    return added;
  });
};

export type CorpusLegacyStemming = {
  fields: readonly string[];
  stemTerm: (term: string) => string;
};

type LegacyStemLeavesOptions = {
  token: CorpusQueryToken;
  legacyStemming: CorpusLegacyStemming;
  stemming: CorpusStemming | null;
};

/** Query compatibility with stems already stored by an older projection. */
const legacyStemLeaves = ({
  token,
  legacyStemming: { fields, stemTerm },
  stemming,
}: LegacyStemLeavesOptions): string[] => {
  if (token.type === "phrase") {
    return [];
  }
  const faithful = corpusTokens(token.value)
    .map((term) => {
      const normalized = normalizeUnicode(term, "NFC").toLowerCase();
      return stemTerm(normalized) || normalized;
    })
    .join(" ");
  const primaryLeaves = new Set(stemLeaves(token.value, stemming));
  return fields
    .map((field) => `${field}:${quoteCorpusValue(faithful)}`)
    .filter((leaf) => !primaryLeaves.has(leaf));
};

/**
 * `field:"word"` for each extra surface field: the reader's words as typed,
 * against a field the index does not search by default.
 *
 * Naming the field is the whole point. A default search field decides what a
 * bare term matches, and every hit is a passage whose stored `text` is handed
 * on as the excerpt that matched; a field written to the opening passage only
 * would answer with a passage whose text does not carry the terms. A caller
 * that wants those matches asks for them here, and one that needs every hit to
 * be a matching passage simply does not.
 */
const surfaceFieldLeaves = (
  value: string,
  fields: readonly string[],
): string[] => fields.map((field) => `${field}:${quoteCorpusValue(value)}`);

/**
 * Surface forms to accept beside the one the reader typed. A phrase gets
 * none: rewriting its words would silently change what it asked to match
 * adjacently. Total over the token union through `TOKEN_EXPANSION_POLICY`, so
 * a new token kind cannot reach the engine without that decision recorded.
 */
const expansionLeaves = (
  token: CorpusQueryToken,
  expand: CorpusTermExpander,
): string[] => {
  const policy = TOKEN_EXPANSION_POLICY[token.type];
  switch (policy) {
    case "verbatim":
      return [];
    case "expandable":
      return [...expand(token.value)].map(quoteCorpusValue);
    default:
      policy satisfies never;
      return panic(`Unhandled policy: ${String(policy)}`);
  }
};

/**
 * The legal-vocabulary alternatives a term stands for, each as a surface leaf
 * plus its own stem leaves, so "kauce" also finds "jistoty" and "jistotu". A
 * phrase gets none, under the same policy that keeps it from morphological
 * expansion: adding words to a phrase would change what it asked to match
 * adjacently.
 */
const legalAlternativeLeaves = (
  token: CorpusQueryToken,
  legalAlternatives: CorpusTermExpander | null,
  stemming: CorpusStemming | null,
): string[] => {
  if (legalAlternatives === null) {
    return [];
  }
  const policy = TOKEN_EXPANSION_POLICY[token.type];
  switch (policy) {
    case "verbatim":
      return [];
    case "expandable": {
      const leaves: string[] = [];
      for (const alternative of legalAlternatives(token.value)) {
        pushEach(leaves, [
          quoteCorpusValue(alternative),
          ...stemLeaves(alternative, stemming),
        ]);
      }
      return leaves;
    }
    default:
      policy satisfies never;
      return panic(`Unhandled policy: ${String(policy)}`);
  }
};

/**
 * The order the budget is spent in, which is deliberately not the order a
 * group is written in.
 *
 * Stems come first because they are the alternatives an AND clause cannot do
 * without. Every token is AND-ed, so a word the corpus carries only in
 * another case form matches nothing as a bare surface leaf and empties the
 * whole result set on its own; in an inflected language the most selective
 * word of a long query is routinely the last one, which is exactly the token
 * a single left-to-right pass starves. The stem pass costs tokens × stem
 * fields, so it is bounded by what the reader typed.
 *
 * Dictionary expansion and the other surface fields then spend what is left,
 * left to right. Rarest first would be the better order and no frequency
 * signal reaches this builder to give it: the dictionary payload carries a
 * per-bucket document frequency, but the loader keeps only the forms and
 * `CorpusTermExpander` hands over surface forms alone. Ordering by
 * selectivity means retaining that column at load and exposing it on the
 * expander.
 *
 * Legal-vocabulary alternatives come right after the stems, for the same
 * reason: a reader who typed the everyday word ("kauce") matches almost
 * nothing when the corpus writes the statutory one ("jistota"), so that
 * alternative is what keeps the AND clause from emptying.
 *
 * The classification field comes last, and being last is the point: it is a
 * generation's newest field and the weakest match on it — the terms a
 * publisher filed a decision under, not what the decision says — so it may
 * only spend what every token's stems and existing alternatives left behind.
 * A generation that maps no such field contributes an empty group, so its
 * clause is what it was before the field existed, leaf for leaf.
 */
const LEAF_BUDGET_PASSES = ["stem", "legal", "surface", "keywords"] as const;

/**
 * How the budget pays for one token's alternatives. `stem` is the
 * generation's stem fields, one leaf each; `surface` is every alternative
 * spelling of the word as written — the dictionary's other inflections and
 * the extra surface fields; `legal` is the legal-vocabulary alternatives
 * the term stands for, each with its own stems; `keywords` is the publisher's
 * classification field, a different kind of match and the one paid for last.
 *
 * Derived from the passes rather than declared beside them: a group exists
 * because a pass spends it, so there is no way to add one the budget never
 * grants, and every `Record<LeafGroup, …>` below is total over that same list.
 */
type LeafGroup = (typeof LEAF_BUDGET_PASSES)[number];

/**
 * Where a granted group is written inside its OR group, lowest first.
 *
 * A group has always been written surface alternatives first, stems last,
 * which is not the order the budget is spent in. A rank per group keeps the
 * two orders independent without a second hand-listed sequence to drift from
 * the first: the map is total over `LeafGroup`, so a new group has to choose
 * its place rather than inherit one. The classification leaves are written
 * after both, so the group a generation without that field writes stays a
 * prefix of the one it writes with it. Legal alternatives are written last
 * for the same reason: a query that carries none keeps its groups byte for
 * byte.
 */
const LEAF_EMIT_RANK = {
  stem: 1,
  surface: 0,
  keywords: 2,
  legal: 3,
} as const satisfies Record<LeafGroup, number>;

const LEAF_EMIT_ORDER = [...LEAF_BUDGET_PASSES].toSorted(
  (left, right) => LEAF_EMIT_RANK[left] - LEAF_EMIT_RANK[right],
);

type TokenLeaves = {
  alternatives: Record<LeafGroup, readonly string[]>;
  /** Its stems in each further language, in the order they are paid for. */
  furtherStems: readonly (readonly string[])[];
  typed: string;
};

type CoreStemLeaves = {
  primary: string[];
  faithful: string[];
};

type BudgetedToken = {
  granted: Record<LeafGroup, readonly string[]>;
  token: TokenLeaves;
};

/**
 * Which of each token's alternatives the ceiling could pay for.
 *
 * Both passes run the same rule: a group is granted whole or skipped, never
 * truncated into a clause asking for an arbitrary subset of a word's forms,
 * and a token no pass reaches keeps the surface leaf it always had. So a
 * query long enough that the stem pass alone would cross the ceiling
 * allocates stems left to right and leaves the remaining tokens bare, which
 * is what every token got before this pass existed.
 *
 * The stems of further languages follow the stem pass one language at a time,
 * so no token is paid a second language before every token was offered its
 * first.
 */
const spendLeafBudget = (
  tokens: readonly TokenLeaves[],
  reserved = 0,
): BudgetedToken[] => {
  const budgeted: BudgetedToken[] = tokens.map((token) => ({
    granted: { stem: [], surface: [], keywords: [], legal: [] },
    token,
  }));
  let leaves = tokens.length + reserved;

  const grant = (
    { granted }: BudgetedToken,
    group: LeafGroup,
    extras: readonly string[],
  ) => {
    if (
      extras.length === 0 ||
      leaves + extras.length > CORPUS_QUERY_LEAF_BUDGET
    ) {
      return;
    }
    leaves += extras.length;
    granted[group] = [...granted[group], ...extras];
  };
  const furtherLanguages = maxOf([
    0,
    ...tokens.map(({ furtherStems }) => furtherStems.length),
  ]);

  for (const pass of LEAF_BUDGET_PASSES) {
    for (const entry of budgeted) {
      grant(entry, pass, entry.token.alternatives[pass]);
    }
    if (pass !== "stem") {
      continue;
    }
    for (let language = 0; language < furtherLanguages; language += 1) {
      for (const entry of budgeted) {
        const stems = entry.token.furtherStems.at(language);
        if (stems !== undefined) {
          grant(entry, "stem", stems);
        }
      }
    }
  }

  return budgeted;
};

type ReserveCoreStemLeavesOptions = {
  tokens: readonly CorpusQueryToken[];
  leavesForTokens: TokenLeaves[];
  reserved: number;
  queryVariant: CorpusIndexQueryVariant;
  stemming: CorpusStemming | null;
  legacyStemming: CorpusLegacyStemming | null;
};

/** Reserve passage stems across all tokens before optional fields spend headroom. */
const reserveCoreStemLeaves = ({
  tokens,
  leavesForTokens,
  reserved,
  queryVariant,
  stemming,
  legacyStemming,
}: ReserveCoreStemLeavesOptions) => {
  const coreReserved: CoreStemLeaves[] = tokens.map(() => ({
    primary: [],
    faithful: [],
  }));
  let coreCount = 0;
  if (
    CORPUS_QUERY_VARIANT_POLICY[queryVariant].coreStemsFirst &&
    legacyStemming !== null &&
    legacyStemming.fields.length > 0
  ) {
    // Give every token its primary stem before spending on faithful variants.
    // Typed leaves remain mandatory even for all-token queries above the ceiling.
    for (const kind of ["primary", "faithful"] as const) {
      for (const [index, token] of tokens.entries()) {
        const leaves = leavesForTokens.at(index);
        const core = coreReserved.at(index);
        if (leaves === undefined || core === undefined) {
          return panic("Required corpus token has no core reservation");
        }
        const leaf =
          kind === "primary"
            ? leaves.alternatives.stem.at(0)
            : legacyStemLeaves({ token, legacyStemming, stemming }).at(0);
        if (
          leaf === undefined ||
          core.primary.includes(leaf) ||
          core.faithful.includes(leaf) ||
          tokens.length + reserved + coreCount >= CORPUS_QUERY_LEAF_BUDGET
        ) {
          continue;
        }
        core[kind].push(leaf);
        coreCount += 1;
      }
    }
    for (const [index, leaves] of leavesForTokens.entries()) {
      const core = coreReserved.at(index);
      if (core === undefined) {
        return panic("Corpus token has no core reservation");
      }
      leaves.alternatives.stem = leaves.alternatives.stem.filter(
        (leaf) => !core.primary.includes(leaf) && !core.faithful.includes(leaf),
      );
    }
  }
  return { coreReserved, coreCount };
};

const sameWork = (left: WorkIdentifier, right: WorkIdentifier): boolean =>
  left.number === right.number &&
  left.year === right.year &&
  left.collection === right.collection;

// Historical gazette numbers leave first; the typed act is always retained.
// Headnotes are optional, so their stem phrase leaves before passage stems.
const PROVISION_LEAF_DROP_ORDER = [
  "predecessorGazette",
  "headnoteStem",
  "stem",
  "surface",
  "titles",
  "gazette",
  "aliases",
] as const;

type ProvisionLeafDropGroup = (typeof PROVISION_LEAF_DROP_ORDER)[number];

type CorpusProvisionGroupsOptions = {
  spacingLeaves: number;
  tokens: readonly CorpusQueryToken[];
  requiredTokens: readonly CorpusQueryToken[];
  mentions: readonly CorpusProvisionMention[];
  profile: JurisdictionProfile;
  stemming: CorpusStemming | null;
  surfaceFields: readonly string[];
  leavesForToken: (token: CorpusQueryToken) => TokenLeaves;
};

/** Reserve act alternatives before the ordinary allocator spends any leaves. */
const corpusProvisionGroups = ({
  spacingLeaves,
  tokens,
  requiredTokens,
  mentions,
  profile,
  stemming,
  surfaceFields,
  leavesForToken,
}: CorpusProvisionGroupsOptions) => {
  if (mentions.length === 0) {
    return null;
  }
  const retained = new Set(requiredTokens);
  const required: CorpusQueryToken[] = [];
  const groups: {
    index: number;
    leaves: string[];
    dropGroups: Record<ProvisionLeafDropGroup, readonly string[]>;
    typedLeaf: string;
  }[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const mention = mentions.find(
      ({ consumedRange }) => consumedRange.start === index,
    );
    if (mention === undefined) {
      const token = tokens.at(index);
      if (token === undefined) {
        return panic("Corpus provision token index is missing");
      }
      if (retained.has(token)) {
        required.push(token);
      }
      continue;
    }
    const typed = tokens
      .slice(mention.actTokenRange.start, mention.actTokenRange.end)
      .map(({ value }) => value)
      .join(" ");
    const namesForWorks = (entries: JurisdictionProfile["titles"]) =>
      entries
        .filter(({ identifier }) =>
          mention.works.some((work) => sameWork(identifier, work)),
        )
        .flatMap(({ spellings }) =>
          spellings.map((spelling) =>
            quoteCorpusValue(corpusTokens(spelling).join(" ")),
          ),
        );
    const typedLeaf = quoteCorpusValue(typed);
    const titles = namesForWorks(profile.titles).filter(
      (leaf) => leaf !== typedLeaf,
    );
    const aliases = namesForWorks(profile.aliases);
    const gazetteLeaf = ({ number, year }: WorkIdentifier) =>
      quoteCorpusValue(corpusTokens(`${number} ${year}`).join(" "));
    const gazette = mention.works.map(gazetteLeaf);
    const key = foldToAscii(typed).toLowerCase();
    // Only the spelling actually cited determines succession. An older act's
    // explicit historical title may itself have an unbounded citation window.
    const citedEntries = [...profile.titles, ...profile.aliases].filter(
      ({ spellings }) =>
        spellings.some(
          (spelling) =>
            foldToAscii(corpusTokens(spelling).join(" ")).toLowerCase() === key,
        ),
    );
    const predecessorGazette = mention.works
      .filter((work) => {
        const entries = citedEntries.filter(({ identifier }) =>
          sameWork(identifier, work),
        );
        return (
          entries.length > 0 &&
          entries.every(({ citedUntil }) => citedUntil !== undefined)
        );
      })
      .map(gazetteLeaf);
    const surface = surfaceFieldLeaves(typed, surfaceFields);
    const stems = stemLeaves(typed, stemming);
    const leaves = [
      ...new Set([
        typedLeaf,
        ...titles,
        ...surface,
        ...stems,
        ...aliases,
        ...gazette,
      ]),
    ];
    const dropGroups = {
      predecessorGazette,
      headnoteStem: stems.filter((leaf) => leaf.startsWith("headnote_stem:")),
      stem: stems.filter((leaf) => !leaf.startsWith("headnote_stem:")),
      surface: surface.toReversed(),
      titles: titles.toReversed(),
      gazette: gazette.filter((leaf) => !predecessorGazette.includes(leaf)),
      aliases: aliases.toReversed(),
    } satisfies Record<ProvisionLeafDropGroup, readonly string[]>;
    groups.push({ index: required.length, leaves, dropGroups, typedLeaf });
    index = mention.consumedRange.end - 1;
  }
  const tokenLeaves = required.map(leavesForToken);
  // Preserve baseline stem coverage; the remaining optional alternatives use
  // the ordinary whole-group allocator after the act reservation.
  const baseline =
    spacingLeaves +
    tokenLeaves.length +
    tokenLeaves.reduce(
      (count, token) => count + token.alternatives.stem.length,
      0,
    );
  let reserved = groups.reduce(
    (count, group) => count + group.leaves.length,
    0,
  );
  for (const kind of PROVISION_LEAF_DROP_ORDER) {
    for (const group of groups.toReversed()) {
      for (const leaf of group.dropGroups[kind]) {
        if (baseline + reserved <= CORPUS_QUERY_LEAF_BUDGET) {
          break;
        }
        const index = group.leaves.indexOf(leaf);
        if (index !== -1 && leaf !== group.typedLeaf) {
          group.leaves.splice(index, 1);
          reserved -= 1;
        }
      }
    }
  }
  if (baseline + reserved > CORPUS_QUERY_LEAF_BUDGET) {
    return null;
  }
  return {
    required,
    reserved,
    groups: groups.map(({ index, leaves }) => ({
      index,
      clause:
        leaves.length === 1
          ? (leaves.at(0) ?? panic("Empty provision group"))
          : `(${leaves.join(" OR ")})`,
    })),
  };
};

export type CorpusFreeTextOptions = {
  queryVariant?: CorpusIndexQueryVariant | undefined;
  jurisdiction?: string | undefined;
  /** Whether content tokens are all required or ranked by coverage. */
  match?: "all" | "any" | undefined;
  /** Declared compatibility fields and algorithm; the variant controls reservation. */
  legacyStemming?: CorpusLegacyStemming | null | undefined;
  expand?: CorpusTermExpander | undefined;
  stemming?: CorpusStemming | null | undefined;
  /**
   * The other languages the searched documents were stemmed in, most wanted
   * first. They never cost a token the stem `stemming` gives it.
   */
  furtherStemmings?: readonly CorpusStemming[] | undefined;
  /**
   * Fields matched with the reader's words as typed, beside the default search
   * fields. Empty for a caller whose every hit has to be a passage that
   * carries the terms.
   */
  surfaceFields?: readonly string[] | undefined;
  /**
   * Classification fields, matched the same way and last in line for the leaf
   * budget, so naming one can never cost a token the alternatives it had
   * without it.
   */
  keywordFields?: readonly string[] | undefined;
  /**
   * Words this query may stop requiring, in the language it is asked in.
   * Null leaves every token required, which is what a query with no
   * resolved language, an identifier, or `strict` asks for.
   */
  functionWords?: ReadonlySet<string> | null | undefined;
  /**
   * The words the jurisdiction's statutes and courts use for what the reader
   * typed, ORed in beside each term with their own stems. Null adds none,
   * which is what `strict`, an identifier, and a reader with no AI ask for.
   */
  legalAlternatives?: CorpusTermExpander | null | undefined;
};

/**
 * Convert free user text into a safe corpus-index query clause. The engine's
 * query string syntax (field clauses, AND/OR, parentheses, quotes) must never
 * be reachable from user input, mirroring how the pg-fts path keeps user text
 * literal via plainto_tsquery: keep only unicode word characters, quote each
 * token, AND them. Returns null when no searchable token remains; callers
 * return an empty page without querying the engine.
 *
 * The default search fields record positions, so a bare quoted clause is a
 * positional phrase match over all of them. A phrase and a term are quoted
 * identically because a phrase is no more expressive than a term here: only
 * the grouping differs.
 *
 * A group mixes an unscoped leaf with field-scoped ones — `("slovo" OR
 * headnote:"slovo" OR text_stem:"slov" OR keywords:"slovo")` — which the
 * engine reads leaf by leaf: the first is matched against the default fields
 * and the rest against the field each names. Every extra leaf is an alternative beside the surface
 * leaf, never instead of it, so a generation with more fields answers
 * everything the same query answered without them, plus the wider matches —
 * a property the leaf budget has to preserve too, which is why its passes are
 * ordered oldest alternative first.
 *
 * With no expander, no extra fields and no stemming this emits exactly what it
 * emitted before any of them existed, byte for byte; the wider forms differ
 * only by OR groups in the positions those features chose. The query variant
 * off, or a query with no provision mention, keeps the existing path byte-identical.
 */
export const corpusFreeTextClause = (
  text: string,
  options: CorpusFreeTextOptions = {},
): string | null => {
  const { readings, printed } = readCorpusFreeText(text);
  if (readings.length === 1) {
    return clauseForTokens(printed.tokens, options)?.clause ?? null;
  }

  // Preserve the literal query when another complete reading would not fit.
  // Factor common requirements out of the OR so they spend one leaf each.
  const required = readings.map(
    ({ tokens }) =>
      partitionCorpusFunctionWords(tokens, options.functionWords ?? null)
        .required,
  );
  const key = ({ type, value }: CorpusQueryToken) => `${type}:${value}`;
  let shared = new Set(printed.tokens.map(key));
  for (const terms of required) {
    shared = shared.intersection(new Set(terms.map(key)));
  }
  const common = printed.tokens.filter((token) => shared.has(key(token)));
  const variants = required.map((terms) =>
    terms.filter((token) => !shared.has(key(token))),
  );
  let reserved =
    common.length + variants.reduce((count, terms) => count + terms.length, 0);
  if (reserved > CORPUS_QUERY_LEAF_BUDGET) {
    return clauseForTokens(printed.tokens, options)?.clause ?? null;
  }

  // Each whole reading has already dropped its own function words. Spend the
  // remaining budget on stems and expansions, starting with the shorter runs.
  const build = (tokens: CorpusQueryToken[]) => {
    reserved -= tokens.length;
    const built = clauseForTokens(
      tokens,
      { ...options, functionWords: null },
      reserved,
    );
    if (!built) {
      return null;
    }
    reserved += built.used;
    return built.clause;
  };
  const clauses =
    variants.some((terms) => terms.length === 0) && options.match !== "any"
      ? []
      : variants
          .toSorted((a, b) => a.length - b.length)
          .map(build)
          .filter((clause) => clause !== null);
  const base = build(common);
  if (clauses.length === 0) {
    return base;
  }
  const alternatives = `(${clauses.join(" OR ")})`;
  return base === null
    ? alternatives
    : `(${base} ${options.match === "any" ? "OR" : "AND"} ${alternatives})`;
};

const clauseForTokens = (
  tokens: CorpusQueryToken[],
  {
    match = "all",
    queryVariant = "off",
    jurisdiction,
    expand = noTermExpansion,
    stemming = null,
    furtherStemmings = [],
    surfaceFields = [],
    keywordFields = [],
    functionWords = null,
    legalAlternatives = null,
    legacyStemming = null,
  }: CorpusFreeTextOptions,
  spacingLeaves = 0,
) => {
  const { baseline, partition, profile, mentions } = partitionCorpusQueryTokens(
    {
      tokens,
      functionWords,
      queryVariant,
      jurisdiction,
    },
  );
  const partitionRequired =
    match === "any"
      ? baseline.required.slice(0, CORPUS_QUERY_LEAF_BUDGET)
      : baseline.required;
  if (partitionRequired.length === 0) {
    return null;
  }

  const leavesForToken = (token: CorpusQueryToken): TokenLeaves => ({
    alternatives: {
      stem: stemLeaves(token.value, stemming),
      surface: [
        ...expansionLeaves(token, expand),
        ...surfaceFieldLeaves(token.value, surfaceFields),
      ],
      keywords: surfaceFieldLeaves(token.value, keywordFields),
      legal: legalAlternativeLeaves(token, legalAlternatives, stemming),
    },
    furtherStems: furtherStemLeaves({
      value: token.value,
      stemming,
      furtherStemmings,
    }),
    typed: quoteCorpusValue(token.value),
  });
  const provisionGroups =
    profile !== null
      ? corpusProvisionGroups({
          spacingLeaves,
          tokens,
          requiredTokens: partition.required,
          mentions,
          profile,
          stemming,
          surfaceFields,
          leavesForToken,
        })
      : null;
  const required = provisionGroups?.required ?? partitionRequired;
  const reserved = (provisionGroups?.reserved ?? 0) + spacingLeaves;
  const tokenLeaves = required.map(leavesForToken);
  const { coreReserved, coreCount } = reserveCoreStemLeaves({
    tokens: required,
    leavesForTokens: tokenLeaves,
    reserved,
    queryVariant,
    stemming,
    legacyStemming,
  });
  const budgeted = spendLeafBudget(tokenLeaves, reserved + coreCount);

  let used =
    reserved +
    coreCount +
    budgeted.length +
    budgeted.reduce(
      (total, { granted }) =>
        total +
        LEAF_BUDGET_PASSES.reduce(
          (count, group) => count + granted[group].length,
          0,
        ),
      0,
    );
  const clauses = budgeted.map(({ granted, token }, index) => {
    const core = coreReserved.at(index);
    if (core === undefined) {
      return panic("Budgeted corpus token has no core reservation");
    }
    const extras = LEAF_EMIT_ORDER.flatMap((group) =>
      group === "stem" ? core.primary.concat(granted[group]) : granted[group],
    );
    pushEach(extras, core.faithful);
    // Additional compatibility fields spend only what the ordinary passes left.
    if (
      legacyStemming !== null &&
      legacyStemming.fields.length > 0 &&
      granted.stem.length > 0 &&
      used < CORPUS_QUERY_LEAF_BUDGET
    ) {
      const requiredToken = required.at(index);
      if (requiredToken === undefined) {
        return panic("Budgeted corpus token has no required token");
      }
      const faithful = [
        ...new Set(
          legacyStemLeaves({ token: requiredToken, legacyStemming, stemming }),
        ),
      ].filter((leaf) => !extras.includes(leaf));
      if (used + faithful.length <= CORPUS_QUERY_LEAF_BUDGET) {
        pushEach(extras, faithful);
        used += faithful.length;
      }
    }
    if (extras.length === 0) {
      return token.typed;
    }
    return `(${[token.typed, ...extras].join(" OR ")})`;
  });

  if (provisionGroups !== null) {
    for (const { index, clause } of provisionGroups.groups.toReversed()) {
      clauses.splice(index, 0, clause);
    }
  }
  return {
    clause: `(${clauses.join(match === "all" ? " AND " : " OR ")})`,
    used: used - spacingLeaves,
  };
};

const ALL_CORPUS_JURISDICTIONS = Symbol("all corpus jurisdictions");

/**
 * The engine clause for a request's `decisionType`. The index stores the type
 * as stated, in a raw (exact, case-sensitive) field, so a kind is every
 * spelling the census maps to it, and the catch-all kind is a stated type
 * none of them is. A value no kind claims is matched as stated. Omitting the
 * scope gives the base spellings.
 */
export const corpusDecisionTypeClause = (
  requested: string,
  jurisdiction?: string | typeof ALL_CORPUS_JURISDICTIONS,
): string => {
  const filter = decisionTypeFilter(requested);
  switch (filter.type) {
    case "kind": {
      const spellings = (stated: readonly string[]) =>
        `(${stated
          .map((spelling) => `document_type:${quoteCorpusValue(spelling)}`)
          .join(" OR ")})`;
      const other = filter.kind === DECISION_TYPE_KIND_OTHER;
      const base = other
        ? KINDED_DECISION_TYPES
        : statedDecisionTypesOf(filter.kind);
      const matchesKind = (kind: DecisionTypeKind) =>
        kind !== DECISION_TYPE_KIND_OTHER && (other || kind === filter.kind);
      let clause = spellings(base);
      for (const [country, kinds] of Object.entries(
        JURISDICTION_DECISION_TYPE_KINDS,
      )) {
        const scoped = Object.entries(kinds)
          .filter(([, kind]) => matchesKind(kind))
          .map(([stated]) => stated);
        if (scoped.length === 0) {
          continue;
        }
        if (jurisdiction === country) {
          clause = spellings([...base, ...scoped]);
        } else if (jurisdiction === ALL_CORPUS_JURISDICTIONS) {
          clause = `(${clause} OR (jurisdiction:${quoteCorpusValue(country)} AND ${spellings(scoped)}))`;
        }
      }
      return other ? `(document_type:* AND NOT ${clause})` : clause;
    }
    case "stated":
      return `document_type:${quoteCorpusValue(filter.stated)}`;
    default:
      filter satisfies never;
      return panic(`Unhandled decision type filter: ${String(filter)}`);
  }
};

/**
 * Filters a case-law corpus query may carry, named after the index fields
 * rather than after either caller's request shape. `jurisdiction` selects the
 * index first; it is a clause here only when that index holds other
 * jurisdictions too (`corpusIndexRoute` decides), so a scoped query stays
 * exact without every scoped query paying for a clause its index already
 * implies.
 */
export type CaseLawCorpusFilters = {
  court?: string | undefined;
  courts?: readonly string[] | undefined;
  /**
   * Partitions the court filter's documents all carry, added beside the
   * exact court clause so the engine can skip splits; never alone
   * (`courtPartitionsForCourtFilter`).
   */
  courtPartitions?: readonly string[] | undefined;
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  /**
   * The only decisions the query may return, as an id-set filter on the
   * documents' decision id. Every chunk of a decision carries its id, so the
   * engine's totals and facets count within the set.
   */
  decisionIds?: readonly string[] | undefined;
  documentType?: string | undefined;
  jurisdiction?: string | undefined;
  language?: string | undefined;
  /**
   * A provision the decisions must cite, as one whole key of the field the
   * index maps them under (`provisionKeyFilterOf`), with the terms its type
   * matches (`provisionKeyFilterTerms`). Every passage of a decision carries
   * all its keys, so the terms filter whole decisions.
   */
  provision?:
    { field: string; key: string; type: ProvisionKeyFilterType } | undefined;
  source?: string | undefined;
};

/** Typed against the manifests, so a renamed id field cannot drift from here. */
const DECISION_ID_FIELD: CorpusIndexManifest["projection"]["documentIdField"] =
  "document_id";

export type CaseLawCorpusQueryOptions = {
  queryVariant?: CorpusIndexQueryVariant | undefined;
  text: string;
  /** Query scope, independent of whether the target index needs a filter clause. */
  jurisdiction: string | undefined;
  filters: CaseLawCorpusFilters;
  legacyStemming?: CorpusLegacyStemming | null | undefined;
  expand?: CorpusTermExpander | undefined;
  stemming?: CorpusStemming | null | undefined;
  surfaceFields?: readonly string[] | undefined;
  keywordFields?: readonly string[] | undefined;
  functionWords?: ReadonlySet<string> | null | undefined;
  legalAlternatives?: CorpusTermExpander | null | undefined;
  /** "any" ranks partial matches by coverage; absent keeps the strict query. */
  match?: "all" | "any" | undefined;
};

/**
 * The one assembler for a case-law corpus-index query. Both read paths (the
 * public search handler and the shared search provider) go through it, so
 * there is a single answer to what the engine sees and a single escaping rule
 * to audit. Null when the free text carries no searchable term or the id-set
 * filter is empty: callers return an empty page rather than querying the
 * engine.
 */
export const caseLawCorpusQuery = ({
  text,
  jurisdiction,
  queryVariant,
  filters,
  expand,
  stemming,
  surfaceFields,
  keywordFields,
  functionWords,
  legalAlternatives,
  legacyStemming,
  match,
}: CaseLawCorpusQueryOptions): string | null => {
  // An empty id set admits nothing: the page is empty without asking.
  if (filters.decisionIds?.length === 0) {
    return null;
  }
  const freeText = corpusFreeTextClause(text, {
    jurisdiction,
    queryVariant,
    expand,
    stemming,
    surfaceFields,
    keywordFields,
    functionWords,
    legalAlternatives,
    legacyStemming,
    match,
  });
  if (freeText === null) {
    return null;
  }

  return [freeText, ...caseLawCorpusFilterClauses(filters, jurisdiction)].join(
    " AND ",
  );
};

/**
 * The request's filters as engine clauses, without the words: what scopes a
 * case-law query. The words and the scope are separate so a ranking can put
 * the scope where it does not score (`corpus-ranked-decision-query.ts`); the
 * query string above joins both, as it always has.
 */
export const caseLawCorpusFilterClauses = (
  filters: CaseLawCorpusFilters,
  jurisdiction?: string,
): string[] => {
  const clauses: string[] = [];
  if (filters.jurisdiction) {
    clauses.push(`jurisdiction:${quoteCorpusValue(filters.jurisdiction)}`);
  }
  if (filters.documentType) {
    clauses.push(
      corpusDecisionTypeClause(
        filters.documentType,
        filters.jurisdiction ?? jurisdiction ?? ALL_CORPUS_JURISDICTIONS,
      ),
    );
  }
  if (filters.source) {
    clauses.push(`source:${quoteCorpusValue(filters.source)}`);
  }
  if (filters.language) {
    clauses.push(`language:${quoteCorpusValue(filters.language)}`);
  }
  if (filters.court) {
    clauses.push(`court:${quoteCorpusValue(filters.court)}`);
    const partitions = filters.courtPartitions;
    if (partitions !== undefined && partitions.length > 0) {
      clauses.push(
        `(${partitions
          .map(
            (partition) =>
              `${COURT_PARTITION_FIELD}:${quoteCorpusValue(partition)}`,
          )
          .join(" OR ")})`,
      );
    }
  }
  if (filters.courts !== undefined && filters.courts.length > 0) {
    clauses.push(
      `(${filters.courts.map((court) => `court:${quoteCorpusValue(court)}`).join(" OR ")})`,
    );
  }
  if (filters.dateFrom || filters.dateTo) {
    clauses.push(
      `decision_date:[${filters.dateFrom ?? "*"} TO ${filters.dateTo ?? "*"}]`,
    );
  }
  if (filters.provision !== undefined) {
    const { field } = filters.provision;
    const terms = provisionKeyFilterTerms(filters.provision).map(
      (term) => `${field}:${quoteCorpusValue(term)}`,
    );
    clauses.push(
      terms.length === 1 ? terms.join("") : `(${terms.join(" OR ")})`,
    );
  }
  if (filters.decisionIds !== undefined) {
    clauses.push(
      `${DECISION_ID_FIELD}: IN [${filters.decisionIds.map(quoteCorpusValue).join(" ")}]`,
    );
  }
  return clauses;
};

/**
 * The clause that keeps a source whose redistribution permission was revoked
 * out of an answer.
 *
 * Projection is only the first half of the gate: revoking a permission queues
 * that source's documents for removal, and the engine applies the deletion
 * asynchronously, so a read that named no source clause would keep counting
 * revoked decisions for a reconciliation window. Null when nothing is
 * excluded, so a caller adds no clause rather than an empty one.
 */
export const corpusExcludedSourcesClause = (
  excludedSourceIds: readonly string[],
): string | null =>
  excludedSourceIds.length === 0
    ? null
    : `NOT (${excludedSourceIds
        .map((id) => `source:${quoteCorpusValue(id)}`)
        .join(" OR ")})`;
