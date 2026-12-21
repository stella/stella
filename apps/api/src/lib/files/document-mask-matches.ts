import type { GazetteerEntry } from "@stll/anonymize";
import {
  findFileAnonymizationMatches,
  prepareFileAnonymizationText,
} from "@stll/anonymize-chat/normalization";

/** Only matched document text crosses the boundary, never the catalog spelling or its other aliases. */
export const documentMaskMatches = (
  text: string,
  terms: readonly Pick<GazetteerEntry, "canonical" | "variants" | "label">[],
) => {
  const prepared = prepareFileAnonymizationText(text);
  const matches = new Map<string, string>();
  for (const { canonical, variants, label } of terms) {
    for (const spelling of [canonical, ...variants]) {
      for (const { start, end } of findFileAnonymizationMatches(
        prepared,
        spelling,
      )) {
        matches.set(text.slice(start, end), label);
      }
    }
  }
  return Array.from(matches, ([surface, label]) => ({ surface, label }));
};
