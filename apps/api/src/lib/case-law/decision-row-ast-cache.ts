import { createWindowReadCache } from "@/api/lib/files/window-read-cache";
import { parsePersistedCorpusAst } from "@/api/lib/legal-search/corpus-storage";
import { deepFreeze } from "@/api/lib/legal-search/deep-freeze";
import { LIMITS } from "@/api/lib/limits";
import { recordReadWork } from "@/api/lib/observability/request-work";

type DecisionRowAst = ReturnType<typeof parsePersistedCorpusAst>;
export const DECISION_ROW_AST_VERSION_CHANGED = Symbol(
  "decision-row-ast-version-changed",
);
type ReadDecisionRowAstOptions = {
  documentId: string;
  /** Live row id, update timestamp and payload identity, resolved after admission. */
  key: string;
  read: () => Promise<unknown>;
  onVersionChanged?: () => void;
};

/** The row payload is fetched only after its live metadata names a cache miss. */
export const createDecisionRowAstCache = ({
  maxBytes,
}: {
  maxBytes: number;
}) => {
  const cache = createWindowReadCache<DecisionRowAst>({
    maxBytes,
    sizeOf: (ast) => JSON.stringify(ast).length * 3,
  });
  // Only settled ASTs are kept, never a load in flight: a miss reads within
  // its own caller's deadline and cancellation.
  const read = async ({
    documentId,
    key,
    read: readRow,
    onVersionChanged,
  }: ReadDecisionRowAstOptions) => {
    const cached = cache.get(key);
    if (cached !== undefined) {
      recordReadWork("cacheHits");
      return cached;
    }
    const value = await readRow();
    if (value === DECISION_ROW_AST_VERSION_CHANGED) {
      onVersionChanged?.();
      return null;
    }
    const ast = deepFreeze(parsePersistedCorpusAst(value, documentId));
    cache.set(key, ast);
    return ast;
  };
  /** Estimated heap held. Exposed for the bound's tests. */
  read.heldBytes = cache.heldBytes;
  return read;
};

export const readCachedDecisionRowAst = createDecisionRowAstCache({
  maxBytes: LIMITS.caseLawDecisionAstCacheMaxHeapBytes,
});
