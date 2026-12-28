import type { ChatAnonPair } from "@stll/anonymize-chat";
import type { ListedTerm } from "@stll/anonymize-chat/listed-terms";
import { normalizeForExclusion } from "@stll/anonymize-chat/normalization";

export type FileAnonymizationVocabulary = readonly {
  enabled: boolean;
  canonical: string;
  label: string;
  variants: readonly string[];
}[];

// Folio reports a match under the group's canonical. When that spelling
// is excluded, the remaining aliases must report under their own names.
export const activeFileVocabulary = (
  vocabulary: FileAnonymizationVocabulary,
  excluded: ReadonlySet<string>,
) => {
  const included = (text: string) => !excluded.has(normalizeForExclusion(text));
  return vocabulary.flatMap(({ enabled, canonical, label, variants }) => {
    if (!enabled) {
      return [];
    }
    const aliases = variants.filter(included);
    return included(canonical)
      ? [{ canonical, label, variants: aliases }]
      : aliases.map((alias) => ({ canonical: alias, label, variants: [] }));
  });
};

/** The terms detection searches for: enabled ones, without excepted spellings. */
export const listedFileTerms = (
  vocabulary: FileAnonymizationVocabulary,
  excludedCanonicals: Iterable<string>,
): ListedTerm[] =>
  activeFileVocabulary(
    vocabulary,
    new Set(Array.from(excludedCanonicals, normalizeForExclusion)),
  );

type CollectFileAnonymizationTermsOptions = {
  detected: readonly Pick<ChatAnonPair, "original" | "label">[];
  vocabulary: FileAnonymizationVocabulary;
  excludedCanonicals: readonly string[];
};

export const collectFileAnonymizationTerms = ({
  detected,
  vocabulary,
  excludedCanonicals,
}: CollectFileAnonymizationTermsOptions) => {
  const excluded = new Set(excludedCanonicals.map(normalizeForExclusion));
  const terms = new Map<string, { text: string; label: string }>();
  for (const { original, label } of detected) {
    const key = normalizeForExclusion(original);
    if (!excluded.has(key)) {
      terms.set(key, { text: original, label });
    }
  }
  for (const { canonical, variants, label } of activeFileVocabulary(
    vocabulary,
    excluded,
  )) {
    for (const text of [canonical, ...variants]) {
      terms.set(normalizeForExclusion(text), { text, label });
    }
  }
  return [...terms.values()];
};
