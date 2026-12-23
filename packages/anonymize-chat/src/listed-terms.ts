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

type FindListedTermPassagesOptions<
  TBinding,
  TPipelineContext,
  TPipeline extends ChatAnonPipeline,
> = {
  runtime: Pick<
    ChatAnonRuntime<TBinding, TPipelineContext, TPipeline>,
    "createNativePipelineFromConfig" | "createPipelineContext" | "getBinding"
  >;
  terms: readonly ListedTerm[];
  text: string;
};

/**
 * Which passages of a document's text the listed terms cover: what the engine
 * finds for the same list in chat, plus every occurrence of a listed spelling.
 * Black bars cannot be undone by the reader the way a chat placeholder is, so
 * a lower-case word only the typo rule relates to a term stays readable.
 */
export const findListedTermPassages = async <
  TBinding,
  TPipelineContext,
  TPipeline extends ChatAnonPipeline,
>({
  runtime,
  terms,
  text,
}: FindListedTermPassagesOptions<
  TBinding,
  TPipelineContext,
  TPipeline
>): Promise<ListedTermPassage[]> => {
  if (terms.length === 0 || text.trim().length === 0) {
    return [];
  }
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
  const pipeline = await runtime.createNativePipelineFromConfig({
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

  const spellings = terms.flatMap(({ canonical, variants }) =>
    [canonical, ...variants].map(foldedWords),
  );
  const passages: ListedTermPassage[] = pipeline
    .redactText(text)
    .resolvedEntities.filter((entity) => {
      const surface = text.slice(entity.start, entity.end);
      if (entity.score !== TYPO_MATCH_SCORE || !isLowerCase(surface)) {
        return true;
      }
      const words = foldedWords(surface);
      return spellings.some((spelling) => spellsInflected(words, spelling));
    })
    .map(({ start, end, label }) => ({ start, end, label }));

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
