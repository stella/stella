import { panic } from "better-result";

import { lawHeadingPathsByAnchor } from "@stll/legal-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import { lawBlockText, trimTextWithGaps } from "@stll/legal-ast/text-gap";
import type { GapInText } from "@stll/legal-ast/text-gap";
import { corpusTokens } from "@stll/legal-morphology/corpus-tokens";
import {
  functionWordKey,
  functionWordsFor,
} from "@stll/legal-morphology/function-words";
import { stemLegalTerm } from "@stll/legal-morphology/stem";

import {
  DEFINED_TERM_GENERIC_PROVISIONS,
  DEFINED_TERM_SCOPE,
  DEFINED_TERM_USED_IN_MAX,
  DEFINES_TERMS_MAX,
  USES_TERMS_MAX,
} from "@/api/lib/legal-search/legislation-provision-vocabulary";
import type { DefinedTermScope } from "@/api/lib/legal-search/legislation-provision-vocabulary";

/**
 * Terms an act defines for itself and the provisions that use them, read off
 * the act's blocks with a fixed grammar per language.
 *
 * A definition is one of the forms a drafter writes to bind a term:
 * the hereinafter clause (`(dále jen „společnost“)`, `(ďalej len „zmluva“)`)
 * and the means clause (`Podnikatelem se rozumí…`, `…se spotřebitelem
 * rozumí…`, or a `se rozumí` lead-in whose lettered items each open with the
 * term). A means clause names its term in the instrumental case, so a term is
 * taken only when its words carry an instrumental ending; a span the grammar
 * cannot bound is left out rather than guessed. A `pro účely této hlavy`
 * qualifier before a definition confines it to that unit (`local`); every
 * other definition binds the act from where it stands (`act`).
 *
 * Usage is matched on stems, word for word and in order, so an inflected
 * `obchodních korporací` is a use of `obchodní korporace`. Each provision
 * that uses a term is attributed to the nearest definition of that term
 * before it whose scope covers it, or to the first covering one when none
 * precedes; a provision that defines the term itself is not a usage.
 *
 * Only languages with a grammar here answer; any other act yields nothing,
 * which is the absence of a claim, never a claim that the act defines
 * nothing.
 *
 * Every pattern here is linear: a means clause is found by walking the
 * block's words rather than by one pattern spanning the clause, since a
 * statute block runs to thousands of characters.
 */

const DEFINITION_LANGUAGES = ["cs", "sk"] as const;
type DefinitionLanguage = (typeof DEFINITION_LANGUAGES)[number];

const isDefinitionLanguage = (
  language: string,
): language is DefinitionLanguage =>
  DEFINITION_LANGUAGES.some((candidate) => candidate === language);

/** A unit a local qualifier can name, by the heading word that opens it. */
type ScopeUnit = { word: RegExp; heading: RegExp };

type DefinitionGrammar = {
  /** The hereinafter marker's opening; the term follows up to `)`. */
  hereinafter: RegExp;
  /** A leading `jako` the hereinafter clause may carry before its term. */
  hereinafterLead: RegExp;
  /** The reflexive and the verb of a means clause (`se`, `rozumí`). */
  reflexive: string;
  means: string;
  /** The opening of any purpose qualifier (`pro účely`). */
  purpose: RegExp;
  /** The same opening at the start of a span. */
  purposeOpening: RegExp;
  /** A purpose qualifier naming the provision it stands in. */
  provisionPurpose: RegExp;
  /** Qualifiers naming a unit; `heading` finds it among the ancestors. */
  localUnits: readonly ScopeUnit[];
  /** Instrumental endings a term's last word must carry. */
  instrumental: readonly string[];
  /** Endings a term's inner words may carry besides the instrumental ones. */
  instrumentalSoft: readonly string[];
};

const QUOTED_TERM = /[„"“”‚'](?<term>[^„"“”]{1,80})[“"”‘']/gu;
const LETTER_ITEM = /^\(?[a-z]{1,2}\)\s/u;
const POINT_ITEM = /^\d{1,3}[.)]\s/u;
/** A word, or one mark of punctuation: what the means walk reads. */
const WORD_OR_MARK = /[\p{L}-]+|[^\p{L}\s-]/gu;
const WORD = /^[\p{L}-]+$/u;
/** Marks that end a sentence or open a numbered unit before a term. */
const CLAUSE_BREAK = new Set([".", ";", ":", ")"]);

const GRAMMARS = {
  cs: {
    hereinafter: /\(\s*dále\s+(?:jen|též)(?<body>[^()]{1,160})\)/gu,
    hereinafterLead: /^jako\s/u,
    reflexive: "se",
    means: "rozumí",
    purpose: /pro\s+účely\s/giu,
    purposeOpening: /^pro\s+účely\s/iu,
    provisionPurpose:
      /^pro\s+účely\s+(?:tohoto\s+(?:paragrafu|ustanovení|odstavce|písmene)|této\s+věty)/iu,
    localUnits: [
      { word: /^pro\s+účely\s+této\s+části/iu, heading: /^část/iu },
      { word: /^pro\s+účely\s+této\s+hlavy/iu, heading: /^hlava/iu },
      { word: /^pro\s+účely\s+tohoto\s+dílu/iu, heading: /^díl/iu },
      { word: /^pro\s+účely\s+tohoto\s+oddílu/iu, heading: /^oddíl/iu },
      { word: /^pro\s+účely\s+tohoto\s+pododdílu/iu, heading: /^pododdíl/iu },
    ],
    instrumental: ["em", "ím", "ým", "ou", "ami", "emi", "ími", "ými", "mi"],
    instrumentalSoft: ["í"],
  },
  sk: {
    hereinafter: /\(\s*ďalej\s+(?:len|aj)(?<body>[^()]{1,160})\)/gu,
    hereinafterLead: /^ako\s/u,
    reflexive: "sa",
    means: "rozumie",
    purpose: /na\s+účely\s/giu,
    purposeOpening: /^na\s+účely\s/iu,
    provisionPurpose:
      /^na\s+účely\s+(?:tohto\s+(?:paragrafu|ustanovenia|odseku|písmena)|tejto\s+vety)/iu,
    localUnits: [
      { word: /^na\s+účely\s+tejto\s+časti/iu, heading: /^časť/iu },
      { word: /^na\s+účely\s+tejto\s+hlavy/iu, heading: /^hlava/iu },
      { word: /^na\s+účely\s+tohto\s+dielu/iu, heading: /^diel/iu },
      { word: /^na\s+účely\s+tohto\s+oddielu/iu, heading: /^oddiel/iu },
      { word: /^na\s+účely\s+tohto\s+pododdielu/iu, heading: /^pododdiel/iu },
    ],
    instrumental: ["om", "ou", "ým", "ím", "ami", "ými", "ími", "mi"],
    instrumentalSoft: ["í"],
  },
} as const satisfies Record<DefinitionLanguage, DefinitionGrammar>;

/** Words a term may have; a longer span is a clause, not a name. */
const TERM_WORDS_MAX = 6;
/** Words a means clause's term may have. */
const MEANS_TERM_WORDS_MAX = 4;
/** Words a purpose qualifier inside a means clause may have. */
const MEANS_QUALIFIER_WORDS_MAX = 8;

/** Heading levels a usage group is named by, outermost first. */
const USAGE_GROUP_DEPTH = 2;

type Definition = {
  term: string;
  key: string;
  scope: DefinedTermScope;
  /** The block the definition stands in. */
  blockIndex: number;
  anchor: string;
  /** Block range a local definition binds, end exclusive. */
  container: { start: number; end: number } | null;
};

/** Every definition of one term, in document order, and the term's stems. */
type TermEntry = { stems: readonly string[]; definitions: Definition[] };

/** A heading and the wording it owns directly, as stems. */
type Unit = {
  anchor: string;
  blockIndex: number;
  group: readonly string[];
  stems: readonly string[];
};

type ActTermIndex = {
  language: DefinitionLanguage;
  units: readonly Unit[];
  definitions: readonly Definition[];
  terms: ReadonlyMap<string, TermEntry>;
  /** Units carrying a stem, in document order, each once. */
  unitsByStem: ReadonlyMap<string, readonly number[]>;
  /** Heading block index by anchor, first occurrence. */
  headingIndexByAnchor: ReadonlyMap<string, number>;
  /** The nearest heading at or above each block, -1 before the first. */
  headingOf: readonly number[];
  /** Units using each key, per definition; filled on demand. */
  usageByKey: Map<string, ReadonlyMap<Definition, readonly Unit[]>>;
};

const endsWithAny = (word: string, endings: readonly string[]): boolean =>
  endings.some((ending) => word.endsWith(ending));

/**
 * A means clause's term: every word instrumental and the last one with a
 * strong ending, so `obchodním závodem` is a term and `vlastníkem pozemku`
 * is not. A function word (`pro`, `tím`) makes no term.
 */
const isInstrumentalTerm = (
  words: readonly string[],
  grammar: DefinitionGrammar,
  functionWords: ReadonlySet<string>,
): boolean => {
  const lower = words.map((word) => word.toLowerCase());
  const last = lower.at(-1);
  return (
    last !== undefined &&
    lower.length <= MEANS_TERM_WORDS_MAX &&
    endsWithAny(last, grammar.instrumental) &&
    lower.every(
      (word) =>
        WORD.test(word) &&
        !functionWords.has(functionWordKey(word)) &&
        (endsWithAny(word, grammar.instrumental) ||
          endsWithAny(word, grammar.instrumentalSoft)),
    )
  );
};

const hasGapIn = (
  gaps: readonly GapInText[],
  start: number,
  end: number,
): boolean => gaps.some(({ at }) => at >= start && at < end);

/**
 * The lettered item's leading instrumental words, when they end strong. Words
 * missing right after them may belong to the term, so then it has none.
 */
const leadingInstrumentalTerm = (
  item: string,
  gaps: readonly GapInText[],
  grammar: DefinitionGrammar,
): string | null => {
  const prefix = LETTER_ITEM.exec(item)?.[0].length ?? 0;
  const words = item.slice(prefix).split(/\s/u).slice(0, MEANS_TERM_WORDS_MAX);
  let end = 0;
  let offset = prefix;
  for (const [index, raw] of words.entries()) {
    const word = raw.toLowerCase();
    const wordEnd = offset + raw.length;
    if (hasGapIn(gaps, offset, wordEnd)) {
      return null;
    }
    offset = wordEnd + 1;
    if (!WORD.test(raw)) {
      break;
    }
    if (endsWithAny(word, grammar.instrumental)) {
      end = index + 1;
      continue;
    }
    if (!endsWithAny(word, grammar.instrumentalSoft)) {
      break;
    }
  }
  return end === 0 ? null : words.slice(0, end).join(" ");
};

/** A term a block defines, and the wording before it that may scope it. */
type TermCandidate = { surface: string; context: string };

const hereinafterTerms = (
  text: string,
  gaps: readonly GapInText[],
  grammar: DefinitionGrammar,
): TermCandidate[] =>
  [...text.matchAll(grammar.hereinafter)].flatMap((match) => {
    const rawBody =
      match.groups?.["body"] ??
      panic("The hereinafter pattern captures its body");
    const bodyOffset = match.index + match[0].lastIndexOf(rawBody);
    const leadingTrim = rawBody.length - rawBody.trimStart().length;
    const trimmedBody = rawBody.trim();
    const leadLength =
      grammar.hereinafterLead.exec(trimmedBody)?.[0].length ?? 0;
    const bodyStart = bodyOffset + leadingTrim + leadLength;
    const body = trimmedBody.slice(leadLength);
    const quoted = [...body.matchAll(QUOTED_TERM)].map((quote) => {
      const term =
        quote.groups?.["term"] ?? panic("The quote pattern captures its term");
      const termStart = bodyStart + quote.index + 1;
      return { surface: term, start: termStart, end: termStart + term.length };
    });
    const context = text.slice(0, match.index);
    const surfaces =
      quoted.length > 0
        ? quoted
        : [{ surface: body, start: bodyStart, end: bodyStart + body.length }];
    // A name that lacks some of its words is not the term the act defines.
    return surfaces
      .filter(({ end, start }) => !hasGapIn(gaps, start, end))
      .map(({ surface }) => ({ surface, context }));
  });

type Token = { value: string; end: number };

/** The verb closing a means clause opened by the reflexive at `at`. */
const meansVerbAfter = (
  tokens: readonly Token[],
  at: number,
  grammar: DefinitionGrammar,
): number | null => {
  const last = Math.min(tokens.length, at + MEANS_QUALIFIER_WORDS_MAX + 2);
  for (let index = at + 1; index < last; index += 1) {
    const value = (tokens[index] ?? panic("A token index left the block"))
      .value;
    if (value.toLowerCase() === grammar.means) {
      return index;
    }
    if (!WORD.test(value)) {
      return null;
    }
  }
  return null;
};

/** Where the clause before the reflexive at `at` opens, if close enough. */
const clauseOpeningBefore = (
  tokens: readonly Token[],
  at: number,
): number | null => {
  const first = Math.max(0, at - MEANS_TERM_WORDS_MAX - 1);
  for (let index = at - 1; index >= first; index -= 1) {
    const value = (tokens[index] ?? panic("A token index left the block"))
      .value;
    if (CLAUSE_BREAK.has(value)) {
      return index + 1;
    }
  }
  return first === 0 ? 0 : null;
};

/**
 * Means clauses, read word by word: `X se rozumí` with X opening its
 * clause, `X se pro účely … rozumí`, and `se X rozumí`. The context runs
 * to the verb, so a qualifier inside the clause scopes it.
 */
const meansTerms = (
  text: string,
  grammar: DefinitionGrammar,
  functionWords: ReadonlySet<string>,
): TermCandidate[] => {
  const tokens: Token[] = [];
  for (const match of text.matchAll(WORD_OR_MARK)) {
    tokens.push({
      value: match[0],
      end: match.index + match[0].length,
    });
  }
  const words = (from: number, to: number) =>
    tokens.slice(from, to).map(({ value }) => value);
  const candidates: TermCandidate[] = [];
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token?.value.toLowerCase() !== grammar.reflexive) {
      continue;
    }
    const verb = meansVerbAfter(tokens, at, grammar);
    if (verb === null) {
      continue;
    }
    const context = text.slice(
      0,
      (tokens[verb] ?? panic("The verb token was just found")).end,
    );
    const inside = words(at + 1, verb);
    if (
      inside.length > 0 &&
      isInstrumentalTerm(inside, grammar, functionWords)
    ) {
      candidates.push({ surface: inside.join(" "), context });
      continue;
    }
    const opening = clauseOpeningBefore(tokens, at);
    if (
      opening === null ||
      (inside.length > 0 && !grammar.purposeOpening.test(inside.join(" ")))
    ) {
      continue;
    }
    const term = words(opening, at);
    const first = term.at(0);
    if (
      first !== undefined &&
      first !== first.toLowerCase() &&
      isInstrumentalTerm(term, grammar, functionWords)
    ) {
      candidates.push({ surface: term.join(" "), context });
    }
  }
  return candidates;
};

/** Whether a block's last words announce lettered definitions. */
const announcesMeansList = (
  text: string,
  grammar: DefinitionGrammar,
): boolean => {
  const last = [...text.matchAll(WORD_OR_MARK)]
    .map((match) => match[0].toLowerCase())
    .filter((value) => value !== ":")
    .slice(-2);
  return (
    last.length === 2 &&
    last.includes(grammar.reflexive) &&
    last.includes(grammar.means)
  );
};

type ScopeReading =
  | { scope: typeof DEFINED_TERM_SCOPE.act }
  | { scope: typeof DEFINED_TERM_SCOPE.local; heading: RegExp | null };

/**
 * The last purpose qualifier before a definition decides its scope. Only a
 * qualifier naming a unit of the act confines it; a purpose stated in other
 * words (`pro účely daně`) is not a boundary in the act's structure.
 */
const scopeBefore = (
  context: string,
  grammar: DefinitionGrammar,
): ScopeReading => {
  const last = [...context.matchAll(grammar.purpose)].at(-1);
  if (last === undefined) {
    return { scope: DEFINED_TERM_SCOPE.act };
  }
  const qualifier = context.slice(last.index);
  if (grammar.provisionPurpose.test(qualifier)) {
    return { scope: DEFINED_TERM_SCOPE.local, heading: null };
  }
  const unit = grammar.localUnits.find(({ word }) => word.test(qualifier));
  return unit === undefined
    ? { scope: DEFINED_TERM_SCOPE.act }
    : { scope: DEFINED_TERM_SCOPE.local, heading: unit.heading };
};

const blockRangeEnd = (blocks: readonly Block[], start: number): number => {
  const heading = blocks[start];
  if (heading?.type !== "heading") {
    return start + 1;
  }
  const next = blocks.findIndex(
    (block, index) =>
      index > start && block.type === "heading" && block.level <= heading.level,
  );
  return next === -1 ? blocks.length : next;
};

type BuildContext = {
  blocks: readonly Block[];
  grammar: DefinitionGrammar;
  language: DefinitionLanguage;
  functionWords: ReadonlySet<string>;
  headingOf: readonly number[];
  headingIndexByAnchor: ReadonlyMap<string, number>;
  paths: ReturnType<typeof lawHeadingPathsByAnchor>;
};

const headingPathOf = (
  paths: ReturnType<typeof lawHeadingPathsByAnchor>,
  anchor: string,
) => paths.get(anchor) ?? panic("Every AST anchor has a heading path");

/** The block range a local definition binds, from its provision upward. */
const localContainer = (
  context: BuildContext,
  blockIndex: number,
  heading: RegExp | null,
): { start: number; end: number } => {
  const provision =
    context.headingOf[blockIndex] ?? panic("Every block has a heading slot");
  if (provision === -1) {
    return { start: blockIndex, end: blockIndex + 1 };
  }
  const provisionBlock =
    context.blocks[provision] ?? panic("A heading index left the act");
  const enclosing =
    heading === null
      ? undefined
      : headingPathOf(context.paths, provisionBlock.anchorId).findLast(
          (entry) => heading.test(entry.title.trim()),
        );
  const start =
    enclosing === undefined
      ? provision
      : (context.headingIndexByAnchor.get(enclosing.anchorId) ??
        panic("An enclosing heading has an index"));
  return { start, end: blockRangeEnd(context.blocks, start) };
};

type DefinitionCandidate = Definition & { stems: readonly string[] };

const definitionsOf = (context: BuildContext): DefinitionCandidate[] => {
  const { blocks, grammar, language, functionWords } = context;
  const definitions: DefinitionCandidate[] = [];
  let leadIn: string | null = null;
  for (const [blockIndex, block] of blocks.entries()) {
    if (block.type === "heading") {
      leadIn = null;
      continue;
    }
    const { gaps, text } = trimTextWithGaps(lawBlockText(block));
    const candidates = [
      ...hereinafterTerms(text, gaps, grammar),
      ...meansTerms(text, grammar, functionWords),
    ];
    if (leadIn !== null && LETTER_ITEM.test(text)) {
      const surface = leadingInstrumentalTerm(text, gaps, grammar);
      if (surface !== null) {
        candidates.push({ surface, context: leadIn });
      }
    } else if (!POINT_ITEM.test(text)) {
      leadIn = null;
    }
    if (announcesMeansList(text, grammar)) {
      leadIn = text;
    }
    for (const candidate of candidates) {
      const term = candidate.surface.replaceAll(/\s+/gu, " ").trim();
      const tokens = corpusTokens(term);
      if (
        tokens.length === 0 ||
        tokens.length > TERM_WORDS_MAX ||
        tokens.every((token) => functionWords.has(functionWordKey(token)))
      ) {
        continue;
      }
      const stems = tokens.map((token) => stemLegalTerm(token, language));
      const reading = scopeBefore(candidate.context, grammar);
      definitions.push({
        term,
        key: stems.join(" "),
        stems,
        scope: reading.scope,
        blockIndex,
        anchor: block.anchorId,
        container:
          reading.scope === DEFINED_TERM_SCOPE.act
            ? null
            : localContainer(context, blockIndex, reading.heading),
      });
    }
  }
  return definitions;
};

/** Appends to a list kept in a map, opening the list on first use. */
const appendTo = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list === undefined) {
    map.set(key, [value]);
  } else {
    list.push(value);
  }
};

const buildIndex = (
  blocks: readonly Block[],
  language: DefinitionLanguage,
): ActTermIndex => {
  const grammar = GRAMMARS[language];
  const functionWords =
    functionWordsFor(language) ??
    panic("Every definition language has function words");
  const paths = lawHeadingPathsByAnchor(blocks);
  const headingIndexByAnchor = new Map<string, number>();
  const headingOf: number[] = [];
  const units: Unit[] = [];
  const unitsByStem = new Map<string, number[]>();
  let heading = -1;
  let pending: { blockIndex: number; texts: string[] } | null = null;
  const closeUnit = () => {
    if (pending === null || pending.texts.length < 2) {
      return;
    }
    const opening =
      blocks[pending.blockIndex] ?? panic("A unit lost its heading");
    const ordinal = units.length;
    const stems: string[] = [];
    for (const token of corpusTokens(pending.texts.join("\n"))) {
      const stem = stemLegalTerm(token, language);
      stems.push(stem);
      // Units arrive in order, so only the last posting can repeat.
      const postings = unitsByStem.get(stem);
      if (postings === undefined) {
        unitsByStem.set(stem, [ordinal]);
      } else if (postings.at(-1) !== ordinal) {
        postings.push(ordinal);
      }
    }
    units.push({
      anchor: opening.anchorId,
      blockIndex: pending.blockIndex,
      group: headingPathOf(paths, opening.anchorId)
        .slice(0, USAGE_GROUP_DEPTH)
        .map((entry) => entry.title.trim()),
      stems,
    });
  };
  for (const block of blocks) {
    if (block.type === "heading") {
      const index = headingOf.length;
      closeUnit();
      heading = index;
      pending = { blockIndex: index, texts: [lawBlockText(block).text] };
      if (!headingIndexByAnchor.has(block.anchorId)) {
        headingIndexByAnchor.set(block.anchorId, index);
      }
    } else {
      pending?.texts.push(lawBlockText(block).text);
    }
    headingOf.push(heading);
  }
  closeUnit();

  const candidates = definitionsOf({
    blocks,
    grammar,
    language,
    functionWords,
    headingOf,
    headingIndexByAnchor,
    paths,
  });
  const terms = new Map<string, TermEntry>();
  const definitions = candidates.map(({ stems, ...definition }) => {
    const entry = terms.get(definition.key);
    if (entry === undefined) {
      terms.set(definition.key, { stems, definitions: [definition] });
      // A term defined before the act's first heading may occur in no unit.
      const first = stems.at(0) ?? panic("A term has a stem");
      if (!unitsByStem.has(first)) {
        unitsByStem.set(first, []);
      }
    } else {
      entry.definitions.push(definition);
    }
    return definition;
  });
  return {
    language,
    units,
    definitions,
    terms,
    unitsByStem,
    headingIndexByAnchor,
    headingOf,
    usageByKey: new Map(),
  };
};

/**
 * Indexes by the block list they were built from. A consolidation read
 * through the shared AST cache hands every request the same frozen list, so
 * the index lives exactly as long as the cached consolidation does.
 */
const indexes = new WeakMap<readonly Block[], ActTermIndex>();

const actTermIndex = (
  blocks: readonly Block[],
  language: DefinitionLanguage,
): ActTermIndex => {
  const cached = indexes.get(blocks);
  if (cached?.language === language) {
    return cached;
  }
  const built = buildIndex(blocks, language);
  indexes.set(blocks, built);
  return built;
};

const termOf = (index: ActTermIndex, key: string): TermEntry =>
  index.terms.get(key) ?? panic("A term key names an indexed term");

const startsAt = (
  haystack: readonly string[],
  at: number,
  needle: readonly string[],
): boolean => needle.every((stem, offset) => haystack[at + offset] === stem);

const containsSequence = (
  haystack: readonly string[],
  needle: readonly string[],
): boolean =>
  haystack.some(
    (stem, at) => stem === needle.at(0) && startsAt(haystack, at, needle),
  );

const covers = (definition: Definition, blockIndex: number): boolean =>
  definition.container === null ||
  (blockIndex >= definition.container.start &&
    blockIndex < definition.container.end);

/** The definition of a key that governs a position; see the module note. */
const governingDefinition = (
  definitions: readonly Definition[],
  blockIndex: number,
): Definition | undefined => {
  const covering = definitions.filter((definition) =>
    covers(definition, blockIndex),
  );
  return (
    covering.findLast((definition) => definition.blockIndex < blockIndex) ??
    covering.at(0)
  );
};

const usageOf = (
  index: ActTermIndex,
  key: string,
): ReadonlyMap<Definition, readonly Unit[]> => {
  const cached = index.usageByKey.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const { stems, definitions } = termOf(index, key);
  const defining = new Set(
    definitions.map((definition) => index.headingOf[definition.blockIndex]),
  );
  const usage = new Map<Definition, Unit[]>(
    definitions.map((definition) => [definition, []]),
  );
  const postings =
    index.unitsByStem.get(stems.at(0) ?? panic("A term has a stem")) ??
    panic("Every term's first stem has a posting list");
  for (const ordinal of postings) {
    const unit = index.units[ordinal] ?? panic("A posting left the act");
    if (defining.has(unit.blockIndex) || !containsSequence(unit.stems, stems)) {
      continue;
    }
    const governing = governingDefinition(definitions, unit.blockIndex);
    if (governing !== undefined) {
      (usage.get(governing) ?? panic("Every definition has a usage list")).push(
        unit,
      );
    }
  }
  index.usageByKey.set(key, usage);
  return usage;
};

type DefinedTermUsage = { headingPath: string[]; anchors: string[] };

type DefinedTerm = {
  term: string;
  scope: DefinedTermScope;
  usedIn?: DefinedTermUsage[];
  usedInTotal: number;
};

type UsedTerm = { term: string; definedIn: string };

type StatuteTermFields = {
  definesTerms?: DefinedTerm[];
  usesTerms?: UsedTerm[];
};

/**
 * Up to the bound, one anchor from each heading group in turn, so a term
 * used across two titles names provisions from both rather than only the
 * first title's.
 */
const groupedUsage = (units: readonly Unit[]): DefinedTermUsage[] => {
  const groups = new Map<string, { headingPath: string[]; units: Unit[] }>();
  for (const unit of units) {
    const key = JSON.stringify(unit.group);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { headingPath: [...unit.group], units: [unit] });
    } else {
      group.units.push(unit);
    }
  }
  const picked = new Map<string, string[]>();
  let remaining = DEFINED_TERM_USED_IN_MAX;
  for (let round = 0; remaining > 0; round += 1) {
    let added = false;
    for (const [key, group] of groups) {
      const unit = group.units[round];
      if (unit === undefined || remaining === 0) {
        continue;
      }
      appendTo(picked, key, unit.anchor);
      remaining -= 1;
      added = true;
    }
    if (!added) {
      break;
    }
  }
  return [...groups].flatMap(([key, group]) => {
    const anchors = picked.get(key);
    return anchors === undefined
      ? []
      : [{ headingPath: group.headingPath, anchors }];
  });
};

type StatuteTermFieldsOptions = {
  blocks: readonly Block[];
  language: string;
  /** The heading a read sits under (`ProvisionReading.provisionAnchor`). */
  provisionAnchor: string;
  /** The read's own wording. */
  text: string;
};

/**
 * The terms one provision read defines, with where the act uses them, and
 * the terms it uses that the act defines elsewhere. Empty lists are left
 * out.
 */
export const statuteTermFields = ({
  blocks,
  language,
  provisionAnchor,
  text,
}: StatuteTermFieldsOptions): StatuteTermFields => {
  const normalizedLanguage = language.toLowerCase();
  if (!isDefinitionLanguage(normalizedLanguage)) {
    return {};
  }
  const index = actTermIndex(blocks, normalizedLanguage);
  const start = index.headingIndexByAnchor.get(provisionAnchor);
  if (start === undefined) {
    return {};
  }
  const end = blockRangeEnd(blocks, start);

  const ownKeys = new Set<string>();
  const definesTerms: DefinedTerm[] = [];
  for (const definition of index.definitions) {
    if (
      definition.blockIndex < start ||
      definition.blockIndex >= end ||
      ownKeys.has(definition.key) ||
      !text.includes(
        lawBlockText(
          blocks[definition.blockIndex] ?? panic("A definition left the act"),
        ).text.trim(),
      )
    ) {
      continue;
    }
    ownKeys.add(definition.key);
    if (definesTerms.length === DEFINES_TERMS_MAX) {
      continue;
    }
    const units =
      usageOf(index, definition.key).get(definition) ??
      panic("Every definition has a usage list");
    definesTerms.push({
      term: definition.term,
      scope: definition.scope,
      ...(units.length === 0 || units.length > DEFINED_TERM_GENERIC_PROVISIONS
        ? {}
        : { usedIn: groupedUsage(units) }),
      usedInTotal: units.length,
    });
  }

  const stems = corpusTokens(text).map((token) =>
    stemLegalTerm(token, normalizedLanguage),
  );
  const present = new Set(stems);
  const usesTerms = [...index.terms]
    .flatMap(([key, term]) => {
      const first = term.stems.at(0) ?? panic("A term has a stem");
      if (ownKeys.has(key) || !present.has(first)) {
        return [];
      }
      const at = stems.findIndex(
        (stem, position) =>
          stem === first && startsAt(stems, position, term.stems),
      );
      const governing = governingDefinition(term.definitions, start);
      return at === -1 ||
        governing === undefined ||
        (governing.blockIndex >= start && governing.blockIndex < end)
        ? []
        : [{ at, used: { term: governing.term, definedIn: governing.anchor } }];
    })
    .toSorted((left, right) => left.at - right.at)
    .slice(0, USES_TERMS_MAX)
    .map(({ used }): UsedTerm => used);

  return {
    ...(definesTerms.length === 0 ? {} : { definesTerms }),
    ...(usesTerms.length === 0 ? {} : { usesTerms }),
  };
};
