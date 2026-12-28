import type { GazetteerEntry, PipelineConfig } from "@stll/anonymize-wasm";
import { foldSearchMatchText } from "@stll/text-normalize";

import { buildChatAnonPipelineConfig, toChatAnonEntityLabel } from "./index";
import type {
  ChatAnonEntityLabel,
  ChatAnonPipeline,
  ChatAnonRuntime,
} from "./index";
import {
  findFileAnonymizationMatches,
  prepareFileAnonymizationText,
} from "./normalization";

export type ListedTerm = Pick<GazetteerEntry, "canonical" | "label"> & {
  variants: readonly string[];
};

/** UTF-16 range of the source text a listed term covers. */
export type ListedTermPassage = { start: number; end: number; label: string };

/** Scope name of the list-only engine; no detection depends on it. */
const LISTED_TERMS_SCOPE = "listed-terms";

/** The score the engine gives a passage only its typo rule found. */
const TYPO_MATCH_SCORE = 0.85;

const GERMAN_GENITIVE_ENDINGS = ["", "s", "es", "ens"] as const;

const foldedWords = (text: string): string[] =>
  Array.from(
    foldSearchMatchText(text).matchAll(/[\p{L}\p{N}]+/gu),
    ([word]) => word,
  );

/** Uncased scripts and capitals throughout both count as written like a name. */
const isLowerCase = (text: string): boolean =>
  text === text.toLowerCase() && text !== text.toUpperCase();

/**
 * Matches where a sentence starts. A period also follows a title, an initial or
 * a number, so it ends a sentence only after five lower-case letters.
 */
const SENTENCE_START =
  /(?<=(?:^|(?:[!?…]|\p{Ll}{5}\.)[\p{Ps}\p{Pe}\p{Pi}\p{Pf}"']*\s)[\s\p{Ps}\p{Pe}\p{Pi}\p{Pf}"']*)/uy;

const startsSentence = (text: string, index: number): boolean => {
  SENTENCE_START.lastIndex = index;
  return SENTENCE_START.test(text);
};

/** Whether the words of a term appear in order, each bare or with a genitive ending. */
const spellsInflected = (
  surface: readonly string[],
  term: readonly string[],
): boolean =>
  term.length > 0 &&
  surface.some((_, start) =>
    term.every((word, offset) =>
      GERMAN_GENITIVE_ENDINGS.some(
        (ending) => surface[start + offset] === `${word}${ending}`,
      ),
    ),
  );

const sharedBeginning = (word: string, other: string): number => {
  let length = 0;
  while (length < word.length && word[length] === other[length]) {
    length += 1;
  }
  return length;
};

/**
 * Letters each word of a passage shares with the start of a term's word. The
 * words pair up wherever they stand: a person's surname may come first.
 */
const sharedBeginnings = (
  surface: readonly string[],
  term: readonly string[],
): number => {
  let shared = 0;
  if (surface.length !== term.length) {
    return shared;
  }
  for (const word of surface) {
    let best = 0;
    for (const other of term) {
      best = Math.max(best, sharedBeginning(word, other));
    }
    shared += best;
  }
  return shared;
};

/** Letters at the end of a word that a declension may change. */
const ENDING_LETTERS = 3;

/**
 * Whether a word is another word than these terms, as "contact" is than
 * "contract": it ends like one of them and differs before that. A word that
 * begins like a term up to its ending may be a form of the name.
 */
const isAnotherWord = (word: string, terms: readonly ListedTerm[]): boolean => {
  let endsLikeTerm = false;
  for (const { canonical, variants } of terms) {
    for (const spelling of [canonical, ...variants]) {
      const [other, ...more] = foldedWords(spelling);
      if (other === undefined || more.length > 0) {
        continue;
      }
      const longest = Math.max(word.length, other.length);
      if (sharedBeginning(word, other) >= longest - ENDING_LETTERS) {
        return false;
      }
      endsLikeTerm ||=
        word.slice(-ENDING_LETTERS) === other.slice(-ENDING_LETTERS);
    }
  }
  return endsLikeTerm;
};

const PERSON_LABEL = "person" satisfies ChatAnonEntityLabel;

/** The engine label of one term, so a match says which term it belongs to. */
const termLabel = (index: number): string => `listed-term-${index}`;

/**
 * A term under its own label. A person's name is given as `person` as well:
 * that is what makes the engine read it in the word orders names take.
 */
const engineEntries = (
  { canonical, label, variants }: ListedTerm,
  index: number,
): GazetteerEntry[] => {
  const labels =
    toChatAnonEntityLabel(label) === PERSON_LABEL
      ? [termLabel(index), PERSON_LABEL]
      : [termLabel(index)];
  return labels.map((entryLabel) => ({
    id: `${entryLabel}-${index}`,
    canonical,
    label: entryLabel,
    variants: [...variants],
    workspaceId: LISTED_TERMS_SCOPE,
    createdAt: 0,
    source: "manual",
  }));
};

type ListedTermRuntime<
  TBinding,
  TPipelineContext,
  TPipeline extends ChatAnonPipeline,
> = Pick<
  ChatAnonRuntime<TBinding, TPipelineContext, TPipeline>,
  "createNativePipelineFromConfig" | "createPipelineContext" | "getBinding"
>;

type FindListedTermPassagesOptions = {
  terms: readonly ListedTerm[];
  text: string;
};

/**
 * A finder of the passages of a document's text the listed terms cover: what
 * the engine finds for the same list in chat, plus every occurrence of a
 * listed spelling. Black bars cannot be undone by the reader the way a chat
 * placeholder is, so a lower-case word only the typo rule relates to a term
 * stays readable.
 *
 * It keeps the engine of the last list, so repeated runs over an edited
 * document build none; another list replaces it.
 */
export const createListedTermFinder = <
  TBinding,
  TPipelineContext,
  TPipeline extends ChatAnonPipeline,
>(
  runtime: ListedTermRuntime<TBinding, TPipelineContext, TPipeline>,
) => {
  let last: { key: string; pipeline: TPipeline } | null = null;

  const buildPipeline = async (terms: readonly ListedTerm[]) => {
    const config: PipelineConfig = {
      ...buildChatAnonPipelineConfig({
        hasGazetteer: true,
        workspaceId: LISTED_TERMS_SCOPE,
      }),
      enableTriggerPhrases: false,
      enableRegex: false,
      enableNameCorpus: false,
      enableCoreference: false,
      enableLegalForms: false,
      // A spelling takes the first of its labels in this order.
      labels: [...terms.map((_term, index) => termLabel(index)), PERSON_LABEL],
    };
    return await runtime.createNativePipelineFromConfig({
      binding: await runtime.getBinding(),
      config,
      context: runtime.createPipelineContext(),
      gazetteerEntries: terms.flatMap(engineEntries),
    });
  };

  const pipelineFor = async (terms: readonly ListedTerm[]) => {
    const key = JSON.stringify(
      terms.map(({ canonical, label, variants }) => [
        canonical,
        toChatAnonEntityLabel(label),
        variants,
      ]),
    );
    if (last?.key === key) {
      return last.pipeline;
    }
    const pipeline = await buildPipeline(terms);
    last = { key, pipeline };
    return pipeline;
  };

  return async ({
    terms,
    text,
  }: FindListedTermPassagesOptions): Promise<ListedTermPassage[]> => {
    if (terms.length === 0 || text.trim().length === 0) {
      return [];
    }
    const pipeline = await pipelineFor(terms);

    const spellings = terms.flatMap(({ canonical, variants }) =>
      [canonical, ...variants].map(foldedWords),
    );
    const termsByLabel = new Map(
      terms.map((term, index) => [termLabel(index), term]),
    );
    const closest = new Map<
      string,
      ListedTermPassage & { closeness: number }
    >();
    for (const { start, end, label, score } of pipeline.redactText(text)
      .resolvedEntities) {
      const surface = text.slice(start, end);
      const words = foldedWords(surface);
      const [word, ...more] = words;
      const named = termsByLabel.get(label);
      // A match under any other label is the term's it is spelled most like.
      const candidates = named === undefined ? terms : [named];
      if (
        score === TYPO_MATCH_SCORE &&
        word !== undefined &&
        more.length === 0 &&
        !spellings.some((spelling) => spellsInflected(words, spelling)) &&
        // A sentence gives any word it starts with a capital.
        (isLowerCase(surface) ||
          (startsSentence(text, start) &&
            isLowerCase(surface.slice(1)) &&
            isAnotherWord(word, candidates)))
      ) {
        continue;
      }
      const span = `${start}:${end}`;
      for (const term of candidates) {
        let closeness = 0;
        for (const spelling of [term.canonical, ...term.variants]) {
          closeness = Math.max(
            closeness,
            sharedBeginnings(words, foldedWords(spelling)),
          );
        }
        // A form several names share is reported once for each of them.
        const rival = closest.get(span);
        if (rival === undefined || closeness > rival.closeness) {
          closest.set(span, { closeness, start, end, label: term.label });
        }
      }
    }
    const passages: ListedTermPassage[] = Array.from(
      closest.values(),
      ({ start, end, label }) => ({ start, end, label }),
    );

    const prepared = prepareFileAnonymizationText(text);
    for (const { canonical, label, variants } of terms) {
      for (const spelling of [canonical, ...variants]) {
        for (const { start, end } of findFileAnonymizationMatches(
          prepared,
          spelling,
        )) {
          passages.push({ start, end, label });
        }
      }
    }
    return passages;
  };
};

/** The distinct wordings of the passages, as the text spells them. */
export const listedTermSurfaces = (
  text: string,
  passages: readonly ListedTermPassage[],
) =>
  Array.from(
    new Map(
      passages.map(({ start, end, label }) => [text.slice(start, end), label]),
    ),
    ([surface, label]) => ({ surface, label }),
  );
