import { panic } from "better-result";

import { headingPathsByAnchor } from "@stll/legal-ast";
import type { Block } from "@stll/legal-ast/document-ast";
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
  /** The hereinafter clause; group 1 is what follows the marker. */
  hereinafter: RegExp;
  /** A means clause with its term before the reflexive (`X se rozumí`). */
  meansBefore: RegExp;
  /** A means clause with its term inside (`se X rozumí`). */
  meansInside: RegExp;
  /** A block that ends by announcing lettered definitions. */
  meansLeadIn: RegExp;
  /** The opening of any purpose qualifier (`pro účely`). */
  purpose: RegExp;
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
const LETTER_ITEM = /^\(?[a-z]{1,2}\)\s+/u;
const POINT_ITEM = /^\d{1,3}[.)]\s+/u;

const GRAMMARS = {
  cs: {
    hereinafter:
      /\(\s*dále\s+(?:jen|též)\s+(?:jako\s+)?(?<body>[^()]{1,160}?)\s*\)/gu,
    meansBefore:
      /(?:^|[.;:]\s+|\(\d{1,3}[a-z]?\)\s*)(?<term>\p{Lu}[\p{L}-]*(?:\s+[\p{L}-]+){0,3})\s+se\s+(?:pro\s+účely\s+[^,.;:()]{1,60}?\s+)?rozumí(?![\p{L}])/gu,
    meansInside:
      /(?<![\p{L}])se\s+(?<term>[\p{L}-]+(?:\s+[\p{L}-]+){0,3})\s+rozumí(?![\p{L}])/gu,
    meansLeadIn: /(?:se\s+rozumí|rozumí\s+se)\s*:?\s*$/u,
    purpose: /pro\s+účely\s+/giu,
    provisionPurpose:
      /^pro\s+účely\s+(?:tohoto\s+(?:paragrafu|ustanovení|odstavce|písmene)|této\s+věty)/iu,
    localUnits: [
      { word: /^pro\s+účely\s+(?:této|teto)\s+části/iu, heading: /^část/iu },
      { word: /^pro\s+účely\s+této\s+hlavy/iu, heading: /^hlava/iu },
      { word: /^pro\s+účely\s+tohoto\s+dílu/iu, heading: /^díl/iu },
      { word: /^pro\s+účely\s+tohoto\s+oddílu/iu, heading: /^oddíl/iu },
      { word: /^pro\s+účely\s+tohoto\s+pododdílu/iu, heading: /^pododdíl/iu },
    ],
    instrumental: ["em", "ím", "ým", "ou", "ami", "emi", "ími", "ými", "mi"],
    instrumentalSoft: ["í"],
  },
  sk: {
    hereinafter:
      /\(\s*ďalej\s+(?:len|aj)\s+(?:ako\s+)?(?<body>[^()]{1,160}?)\s*\)/gu,
    meansBefore:
      /(?:^|[.;:]\s+|\(\d{1,3}[a-z]?\)\s*)(?<term>\p{Lu}[\p{L}-]*(?:\s+[\p{L}-]+){0,3})\s+sa\s+(?:na\s+účely\s+[^,.;:()]{1,60}?\s+)?rozumie(?![\p{L}])/gu,
    meansInside:
      /(?<![\p{L}])sa\s+(?<term>[\p{L}-]+(?:\s+[\p{L}-]+){0,3})\s+rozumie(?![\p{L}])/gu,
    meansLeadIn: /(?:sa\s+rozumie|rozumie\s+sa)\s*:?\s*$/u,
    purpose: /na\s+účely\s+/giu,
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

/** Heading levels a usage group is named by, outermost first. */
const USAGE_GROUP_DEPTH = 2;

type Definition = {
  term: string;
  key: string;
  stems: readonly string[];
  scope: DefinedTermScope;
  /** The block the definition stands in. */
  blockIndex: number;
  anchor: string;
  /** Block range a local definition binds, end exclusive. */
  container: { start: number; end: number } | null;
};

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
  definitionsByKey: ReadonlyMap<string, readonly Definition[]>;
  /** Units carrying a stem, in document order, each once. */
  unitsByStem: ReadonlyMap<string, readonly number[]>;
  /** Definition keys by their first stem. */
  keysByFirstStem: ReadonlyMap<string, readonly string[]>;
  /** Heading block index by anchor, first occurrence. */
  headingIndexByAnchor: ReadonlyMap<string, number>;
  /** The nearest heading at or above each block, -1 before the first. */
  headingOf: readonly number[];
  /** Units using each key, attributed to a definition; filled on demand. */
  usageByKey: Map<string, ReadonlyMap<Definition, readonly Unit[]>>;
};

const endsWithAny = (word: string, endings: readonly string[]): boolean =>
  endings.some((ending) => word.endsWith(ending));

/**
 * A means clause's term: every word instrumental, the last one with a
 * strong ending, so `obchodním závodem` is a term and `vlastníkem pozemku`
 * is not.
 */
const instrumentalTerm = (
  words: readonly string[],
  grammar: DefinitionGrammar,
): boolean => {
  const last = words.at(-1);
  if (last === undefined) {
    return false;
  }
  const lower = words.map((word) => word.toLowerCase());
  return (
    endsWithAny(last.toLowerCase(), grammar.instrumental) &&
    lower.every(
      (word) =>
        endsWithAny(word, grammar.instrumental) ||
        endsWithAny(word, grammar.instrumentalSoft),
    )
  );
};

/** The lettered item's leading instrumental words, when they end strong. */
const leadingInstrumentalTerm = (
  item: string,
  grammar: DefinitionGrammar,
): string | null => {
  const words = item.replace(LETTER_ITEM, "").split(/\s+/u).slice(0, 4);
  let end = 0;
  for (const [index, raw] of words.entries()) {
    const word = raw.toLowerCase();
    if (!/^[\p{L}-]+$/u.test(raw)) {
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

type TermCandidate = { surface: string; at: number };

const hereinafterTerms = (
  text: string,
  grammar: DefinitionGrammar,
): TermCandidate[] =>
  [...text.matchAll(grammar.hereinafter)].flatMap((match) => {
    const body = match.groups?.["body"] ?? "";
    const quoted = [...body.matchAll(QUOTED_TERM)].map(
      (quote) => quote.groups?.["term"] ?? "",
    );
    const surfaces = quoted.length > 0 ? quoted : [body];
    return surfaces.map((surface) => ({
      surface,
      at: match.index,
    }));
  });

/**
 * A means clause's term never holds a function word: `se pro účely tohoto
 * zákona rozumí` and `tím se rozumí` name no term.
 */
const meansTerms = (
  text: string,
  grammar: DefinitionGrammar,
  functionWords: ReadonlySet<string> | null,
): TermCandidate[] =>
  [grammar.meansBefore, grammar.meansInside].flatMap((pattern) =>
    [...text.matchAll(pattern)].flatMap((match) => {
      const surface = match.groups?.["term"] ?? "";
      const words = surface.split(/\s+/u);
      return instrumentalTerm(words, grammar) &&
        !words.some(
          (word) => functionWords?.has(functionWordKey(word)) ?? false,
        )
        ? [{ surface, at: match.index }]
        : [];
    }),
  );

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
  headingOf: readonly number[];
  headingIndexByAnchor: ReadonlyMap<string, number>;
  paths: ReturnType<typeof headingPathsByAnchor>;
};

const termStems = (
  surface: string,
  language: DefinitionLanguage,
): string[] | null => {
  const tokens = corpusTokens(surface);
  const functionWords = functionWordsFor(language);
  if (
    tokens.length === 0 ||
    tokens.length > TERM_WORDS_MAX ||
    tokens.every((token) => functionWords?.has(functionWordKey(token)) ?? false)
  ) {
    return null;
  }
  return tokens.map((token) => stemLegalTerm(token, language));
};

/** The block range a local definition binds, from its provision upward. */
const localContainer = (
  context: BuildContext,
  blockIndex: number,
  heading: RegExp | null,
): { start: number; end: number } => {
  const provision = context.headingOf[blockIndex] ?? -1;
  if (provision === -1) {
    return { start: blockIndex, end: blockIndex + 1 };
  }
  const provisionBlock =
    context.blocks[provision] ?? panic("A heading index left the act");
  const ancestors = context.paths.get(provisionBlock.anchorId) ?? [];
  const enclosing =
    heading === null
      ? undefined
      : ancestors.findLast((entry) => heading.test(entry.title.trim()));
  const start =
    enclosing === undefined
      ? provision
      : (context.headingIndexByAnchor.get(enclosing.anchorId) ?? provision);
  return { start, end: blockRangeEnd(context.blocks, start) };
};

const definitionsOf = (context: BuildContext): Definition[] => {
  const { blocks, grammar, language } = context;
  const definitions: Definition[] = [];
  let leadIn: string | null = null;
  for (const [blockIndex, block] of blocks.entries()) {
    if (block.type === "heading") {
      leadIn = null;
      continue;
    }
    const text = block.plainText.trim();
    const candidates: { candidate: TermCandidate; context: string }[] = [
      ...hereinafterTerms(text, grammar),
      ...meansTerms(text, grammar, functionWordsFor(language)),
    ].map((candidate) => ({
      candidate,
      context: text.slice(0, candidate.at),
    }));
    if (leadIn !== null && LETTER_ITEM.test(text)) {
      const surface = leadingInstrumentalTerm(text, grammar);
      if (surface !== null) {
        candidates.push({
          candidate: { surface, at: 0 },
          context: leadIn,
        });
      }
    } else if (!POINT_ITEM.test(text)) {
      leadIn = null;
    }
    if (grammar.meansLeadIn.test(text)) {
      leadIn = text;
    }
    for (const { candidate, context: before } of candidates) {
      const term = candidate.surface.replaceAll(/\s+/gu, " ").trim();
      const stems = termStems(term, language);
      if (stems === null) {
        continue;
      }
      const reading = scopeBefore(before, grammar);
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

const buildIndex = (
  blocks: readonly Block[],
  language: DefinitionLanguage,
): ActTermIndex => {
  const grammar = GRAMMARS[language];
  const paths = headingPathsByAnchor(blocks);
  const headingIndexByAnchor = new Map<string, number>();
  const headingOf: number[] = [];
  const units: Unit[] = [];
  let heading = -1;
  let pending: { blockIndex: number; texts: string[] } | null = null;
  const closeUnit = () => {
    if (pending === null || pending.texts.length < 2) {
      return;
    }
    const opening =
      blocks[pending.blockIndex] ?? panic("A unit lost its heading");
    units.push({
      anchor: opening.anchorId,
      blockIndex: pending.blockIndex,
      group: (paths.get(opening.anchorId) ?? [])
        .slice(0, USAGE_GROUP_DEPTH)
        .map((entry) => entry.title.trim()),
      stems: corpusTokens(pending.texts.join("\n")).map((token) =>
        stemLegalTerm(token, language),
      ),
    });
  };
  for (const [index, block] of blocks.entries()) {
    if (block.type === "heading") {
      closeUnit();
      heading = index;
      pending = { blockIndex: index, texts: [block.plainText] };
      if (!headingIndexByAnchor.has(block.anchorId)) {
        headingIndexByAnchor.set(block.anchorId, index);
      }
    } else {
      pending?.texts.push(block.plainText);
    }
    headingOf.push(heading);
  }
  closeUnit();

  const unitsByStem = new Map<string, number[]>();
  for (const [ordinal, unit] of units.entries()) {
    for (const stem of unit.stems) {
      const list = unitsByStem.get(stem);
      if (list === undefined) {
        unitsByStem.set(stem, [ordinal]);
      } else if (list.at(-1) !== ordinal) {
        list.push(ordinal);
      }
    }
  }

  const definitions = definitionsOf({
    blocks,
    grammar,
    language,
    headingOf,
    headingIndexByAnchor,
    paths,
  });
  const definitionsByKey = new Map<string, Definition[]>();
  const keysByFirstStem = new Map<string, string[]>();
  for (const definition of definitions) {
    const existing = definitionsByKey.get(definition.key);
    if (existing !== undefined) {
      existing.push(definition);
      continue;
    }
    definitionsByKey.set(definition.key, [definition]);
    const first = definition.stems.at(0) ?? panic("A term has no stem");
    keysByFirstStem.set(first, [
      ...(keysByFirstStem.get(first) ?? []),
      definition.key,
    ]);
  }
  return {
    language,
    units,
    definitions,
    definitionsByKey,
    unitsByStem,
    keysByFirstStem,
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

const startsAt = (
  haystack: readonly string[],
  at: number,
  needle: readonly string[],
): boolean => needle.every((stem, offset) => haystack[at + offset] === stem);

const containsSequence = (
  haystack: readonly string[],
  needle: readonly string[],
): boolean => {
  const first = needle.at(0);
  for (let at = haystack.indexOf(first ?? ""); at !== -1;) {
    if (startsAt(haystack, at, needle)) {
      return true;
    }
    at = haystack.indexOf(first ?? "", at + 1);
  }
  return false;
};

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
  const definitions = index.definitionsByKey.get(key) ?? [];
  const stems = definitions.at(0)?.stems ?? [];
  const defining = new Set(
    definitions.map((definition) => index.headingOf[definition.blockIndex]),
  );
  const usage = new Map<Definition, Unit[]>();
  for (const ordinal of index.unitsByStem.get(stems.at(0) ?? "") ?? []) {
    const unit = index.units[ordinal] ?? panic("A posting left the act");
    if (defining.has(unit.blockIndex) || !containsSequence(unit.stems, stems)) {
      continue;
    }
    const governing = governingDefinition(definitions, unit.blockIndex);
    if (governing !== undefined) {
      usage.set(governing, [...(usage.get(governing) ?? []), unit]);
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
      picked.set(key, [...(picked.get(key) ?? []), unit.anchor]);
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
        (
          blocks[definition.blockIndex] ?? panic("A definition left the act")
        ).plainText.trim(),
      )
    ) {
      continue;
    }
    ownKeys.add(definition.key);
    if (definesTerms.length === DEFINES_TERMS_MAX) {
      continue;
    }
    const units = usageOf(index, definition.key).get(definition) ?? [];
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
  const usesTerms: UsedTerm[] = [];
  const seen = new Set<string>();
  for (const [at, stem] of stems.entries()) {
    if (usesTerms.length === USES_TERMS_MAX) {
      break;
    }
    for (const key of index.keysByFirstStem.get(stem) ?? []) {
      if (ownKeys.has(key) || seen.has(key)) {
        continue;
      }
      const definitions = index.definitionsByKey.get(key) ?? [];
      const termStemsOfKey = definitions.at(0)?.stems ?? [];
      if (!startsAt(stems, at, termStemsOfKey)) {
        continue;
      }
      seen.add(key);
      const governing = governingDefinition(definitions, start);
      if (
        governing === undefined ||
        (governing.blockIndex >= start && governing.blockIndex < end) ||
        usesTerms.length === USES_TERMS_MAX
      ) {
        continue;
      }
      usesTerms.push({ term: governing.term, definedIn: governing.anchor });
    }
  }

  return {
    ...(definesTerms.length === 0 ? {} : { definesTerms }),
    ...(usesTerms.length === 0 ? {} : { usesTerms }),
  };
};
