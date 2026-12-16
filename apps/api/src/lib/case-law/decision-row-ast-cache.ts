import { createWindowReadCache } from "@/api/lib/files/window-read-cache";
import { parsePersistedCorpusAst } from "@/api/lib/legal-search/corpus-storage";
import { deepFreeze } from "@/api/lib/legal-search/deep-freeze";
import {
  awaitSharedRead,
  type SharedRead,
  startSharedRead,
} from "@/api/lib/legal-search/public-read-timeout-context";
import { LIMITS } from "@/api/lib/limits";
import { recordReadWork } from "@/api/lib/observability/request-work";

type DecisionRowAst = ReturnType<typeof parsePersistedCorpusAst>;
type DecisionRowAstLoad =
  DecisionRowAst | typeof DECISION_ROW_AST_VERSION_CHANGED;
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
  const inFlight = new Map<string, SharedRead<DecisionRowAstLoad>>();
  return async ({
    documentId,
    key,
    read,
    onVersionChanged,
  }: ReadDecisionRowAstOptions) => {
    const cached = cache.get(key);
    if (cached !== undefined) {
      recordReadWork("cacheHits");
      return cached;
    }
    const load = async (): Promise<DecisionRowAstLoad> => {
      const value = await read();
      if (value === DECISION_ROW_AST_VERSION_CHANGED) {
        return value;
      }
      const ast = deepFreeze(parsePersistedCorpusAst(value, documentId));
      cache.set(key, ast);
      return ast;
    };
    const pending = inFlight.get(key);
    if (pending !== undefined) {
      recordReadWork("cacheHits");
      const result = await awaitSharedRead(pending, load);
      if (result === DECISION_ROW_AST_VERSION_CHANGED) {
        onVersionChanged?.();
        return null;
      }
      return result;
    }
    const loading = startSharedRead(load);
    inFlight.set(key, loading);
    const result = await loading.own.finally(() => {
      inFlight.delete(key);
    });
    if (result === DECISION_ROW_AST_VERSION_CHANGED) {
      onVersionChanged?.();
      return null;
    }
    return result;
  };
};

export const readCachedDecisionRowAst = createDecisionRowAstCache({
  maxBytes: LIMITS.caseLawDecisionAstCacheMaxHeapBytes,
});
