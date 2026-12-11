import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { EmptyAst } from "@stll/legal-ast/document-types";

import { parseCachedDecisionAst } from "@/api/lib/case-law/decision-ast-normalization";
import {
  type DecisionTextAvailabilityColumns,
  decisionTextShown,
} from "@/api/lib/case-law/decision-text-availability";
import type { DecisionPayloadVersion } from "@/api/lib/case-law/decision-versioned-payload";
import {
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawAstWithTombstones,
} from "@/api/lib/case-law/payload-read-authority";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import {
  parsePersistedCorpusAst,
  readCorpusForRecovery,
  readCorpusPayloadOrFallback,
} from "@/api/lib/legal-search/corpus-storage";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";

type DecisionAnalysisAstPointers = Omit<
  DecisionPayloadVersion,
  "versionTimestamp"
> &
  DecisionTextAvailabilityColumns & { documentAst: unknown };

export type ReadDecisionAnalysisAstOptions = {
  storageMode: CorpusStorageMode;
  readTombstones: CorpusTombstoneReader;
  readPgAst?: () => Promise<DocumentAst | EmptyAst | null>;
};

type ResolveDecisionAnalysisAstOptions = ReadDecisionAnalysisAstOptions & {
  /** Application readers with a selected row revision can reuse a parsed AST. */
  readCachedAst?: (key: string) => Promise<DocumentAst | EmptyAst | null>;
};

/** Resolve the stored AST with the caller's tombstone reader and row fallback. */
export const resolveDecisionAnalysisAst = async (
  pointers: DecisionAnalysisAstPointers,
  {
    storageMode,
    readTombstones,
    readPgAst,
    readCachedAst,
  }: ResolveDecisionAnalysisAstOptions,
): Promise<DocumentAst | null> => {
  if (!decisionTextShown(pointers)) {
    return null;
  }
  const { astS3Key, contentHash, documentAst, id } = pointers;
  const recovered = await readCorpusForRecovery({
    documentId: id,
    read: async () => {
      const readRowAst = async () =>
        readPgAst === undefined
          ? parsePersistedCorpusAst(documentAst, id)
          : await readPgAst();
      if (storageMode === "off" || astS3Key === null || contentHash === null) {
        return parseCachedDecisionAst(await readRowAst());
      }
      const stored = await readCorpusPayloadOrFallback({
        documentId: id,
        key: astS3Key,
        step: "analysis.readDecisionAst",
        read: async () => {
          if (readCachedAst !== undefined) {
            return await readCachedAst(astS3Key);
          }
          const read = await readAdmittedCaseLawAstWithTombstones(
            caseLawPayloadOwnerFromRow({
              decisionId: id,
              generation: contentHash,
              redactedAt: pointers.redactedAt,
              textWithdrawnAt: pointers.textWithdrawnAt,
            }),
            astS3Key,
            { readTombstones, report: { documentId: id } },
          );
          return read.unwrapOr(null);
        },
        fallback: readRowAst,
      });
      return parseCachedDecisionAst(stored);
    },
  });
  return recovered.match({ ok: (ast) => ast, err: () => null });
};
