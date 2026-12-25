import { panic } from "better-result";

import { searchDocumentMask } from "@/api/lib/files/document-mask-search";

/**
 * One listed name, found in an inflected form through the worker the runtime
 * resolves: a match only the native engine makes, so the bundle carries it.
 */
export const checkDocumentMaskWorker = async (): Promise<void> => {
  const search = await searchDocumentMask({
    text: "Bez Severního mola.",
    terms: [{ canonical: "Severní molo", label: "organization", variants: [] }],
    signal: new AbortController().signal,
  });
  if (search.status !== "searched") {
    panic("document mask worker gave no answer", { search });
  }
  if (search.matches.at(0)?.surface !== "Severního mola") {
    panic("document mask worker did not find the listed name");
  }
};
