import type { GazetteerEntry, PipelineConfig } from "@stll/anonymize-wasm";
import { foldSearchMatchText } from "@stll/text-normalize";

import { buildChatAnonPipelineConfig, toChatAnonEntityLabel } from "./index";
import type { ChatAnonPipeline, ChatAnonRuntime } from "./index";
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
  foldSearchMatchText(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/** Uncased scripts and capitals throughout both count as written like a name. */
const isLowerCase = (text: string): boolean =>
  text === text.toLowerCase() && text !== text.toUpperCase();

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

const commonPrefixLength = (left: string, right: string): number => {
  let length = 0;
  while (length < left.length && left[length] === right[length]) {
    length += 1;
  }
  return length;
};

/**
 * The stored label of the term an engine passage belongs to. The engine names
 * the kind but not the term, so among terms of that kind the one whose
 * spelling starts most like the passage names it. Only the shown label depends
 * on this, never whether the passage is hidden.
 */
const storedLabelOf = (
  surface: string,
  engineLabel: string,
  terms: readonly ListedTerm[],
): string => {
  const folded = foldSearchMatchText(surface);
  let best = { label: engineLabel, shared: -1 };
  for (const { canonical, label, variants } of terms) {
    if (toChatAnonEntityLabel(label) !== engineLabel) {
      continue;
    }
    for (const spelling of [canonical, ...variants]) {
      const shared = commonPrefixLength(folded, foldSearchMatchText(spelling));
      if (shared > best.shared) {
        best = { label, shared };
      }
    }
  }
  return best.label;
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
  let last: { key: string; pipeline: Promise<TPipeline> } | null = null;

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
    };
    return await runtime.createNativePipelineFromConfig({
      binding: await runtime.getBinding(),
      config,
      context: runtime.createPipelineContext(),
      gazetteerEntries: terms.map(({ canonical, label, variants }) => ({
        id: canonical,
        canonical,
        label: toChatAnonEntityLabel(label),
        variants: [...variants],
        workspaceId: LISTED_TERMS_SCOPE,
        createdAt: 0,
        source: "manual",
      })),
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
    if (last?.key !== key) {
      last = { key, pipeline: buildPipeline(terms) };
    }
    const current = last;
    try {
      return await current.pipeline;
    } catch (error) {
      // A failed build is not kept: the next run tries again.
      if (last === current) {
        last = null;
      }
      throw error;
    }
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
    const passages: ListedTermPassage[] = [];
    for (const { start, end, label, score } of pipeline.redactText(text)
      .resolvedEntities) {
      const surface = text.slice(start, end);
      const words = foldedWords(surface);
      if (
        score === TYPO_MATCH_SCORE &&
        isLowerCase(surface) &&
        !spellings.some((spelling) => spellsInflected(words, spelling))
      ) {
        continue;
      }
      passages.push({
        start,
        end,
        label: storedLabelOf(surface, label, terms),
      });
    }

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
