import { hasBlockInlines, plainTextOf } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";

import { DECISION_ROW_AST_VERSION_CHANGED } from "@/api/lib/case-law/decision-row-ast-cache";
import { createWindowReadCache } from "@/api/lib/files/window-read-cache";
import { deepFreeze } from "@/api/lib/legal-search/deep-freeze";
import { LIMITS } from "@/api/lib/limits";
import { recordReadWork } from "@/api/lib/observability/request-work";

type SectionIndex = Omit<DecisionSection, "text"> & { blockIndices: number[] };

type ReadSectionIndexOptions = {
  /** Live, authorized row identity, including its update and projection version. */
  key: string;
  ast: DocumentAst;
  readSections: () => Promise<
    DecisionSection[] | null | typeof DECISION_ROW_AST_VERSION_CHANGED
  >;
  onVersionChanged?: () => void;
};

const indexSections = (sections: DecisionSection[], ast: DocumentAst) => {
  const matches = sections.map(({ text, ...section }) => {
    const blockIndices: number[] = [];
    return { text, entry: { ...section, blockIndices } };
  });
  if (matches.length === 0) {
    return [];
  }
  for (const [index, block] of ast.blocks.entries()) {
    if (!hasBlockInlines(block)) {
      continue;
    }
    const blockText = plainTextOf(block.inlines);
    if (blockText.length === 0) {
      continue;
    }
    for (const { text, entry } of matches) {
      if (text.includes(blockText)) {
        entry.blockIndices.push(index);
      }
    }
  }
  return matches.map(({ entry }) => entry);
};

/** Section membership travels as block references; the AST carries the text. */
export const createDecisionSectionCache = ({
  maxBytes,
}: {
  maxBytes: number;
}) => {
  const cache = createWindowReadCache<SectionIndex[] | null>({
    maxBytes,
    sizeOf: (value) => JSON.stringify(value).length * 2,
  });
  return async ({
    key,
    ast,
    readSections,
    onVersionChanged,
  }: ReadSectionIndexOptions) => {
    const cached = cache.get(key);
    if (cached !== undefined) {
      recordReadWork("cacheHits");
      return cached;
    }
    const sections = await readSections();
    if (sections === DECISION_ROW_AST_VERSION_CHANGED) {
      onVersionChanged?.();
      return null;
    }
    const index = sections === null ? null : indexSections(sections, ast);
    deepFreeze(index);
    cache.set(key, index);
    return index;
  };
};

export const readDecisionSectionIndex = createDecisionSectionCache({
  maxBytes: LIMITS.caseLawDecisionSectionCacheMaxHeapBytes,
});
