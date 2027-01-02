import { Result } from "better-result";
import { and, eq, inArray, isNotNull } from "drizzle-orm";

import { parseCaseLawDecisionAst } from "@stll/legal-ast/case-law-reader";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { EmptyAst } from "@stll/legal-ast/document-types";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import {
  type DecisionTextAvailabilityColumns,
  decisionTextAvailabilitySelection,
  decisionTextReadableSql,
} from "@/api/lib/case-law/decision-text-availability";
import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import {
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawAst,
  readAdmittedCaseLawPayload,
  readAdmittedCaseLawText,
} from "@/api/lib/case-law/payload-read-admission";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { isMissingCorpusObjectError } from "@/api/lib/s3";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

import type { RecheckTarget } from "./citation-probe-recheck";

export type AstRead =
  | { status: "usable"; ast: DocumentAst }
  | { status: "unavailable" }
  | { status: "unusable" };

export const readAst = async (
  astKey: string | null,
  readObject: (key: string) => Promise<DocumentAst | EmptyAst | null>,
): Promise<AstRead> => {
  if (astKey === null) {
    return { status: "unavailable" };
  }
  const raw = await Result.tryPromise({
    try: async () => await readObject(astKey),
    catch: (cause) => cause,
  });
  if (Result.isError(raw)) {
    if (isMissingCorpusObjectError(raw.error)) {
      return { status: "unavailable" };
    }
    throw raw.error;
  }
  const ast = parseCaseLawDecisionAst(raw.value);
  return ast === null ? { status: "unusable" } : { status: "usable", ast };
};

export const readCitationProbeRows = async (
  targets: readonly RecheckTarget[],
) => {
  const ids = [...new Set(targets.map(({ documentId }) => documentId))].map(
    brandPersistedCaseLawDecisionId,
  );
  if (ids.length === 0) {
    return [];
  }
  const { ingestionDb } = await openCaseLawReadOnlySession({
    reads: "interactive",
  });
  return await ingestionDb(
    async (tx) =>
      await tx
        .select({
          id: caseLawDecisions.id,
          country: caseLawDecisions.country,
          sourceKey: caseLawSources.adapterKey,
          caseNumber: caseLawDecisions.caseNumber,
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
          language: caseLawDecisions.language,
          updateToken: timestampCasToken(caseLawDecisions.updatedAt),
          textS3Key: caseLawDecisions.textS3Key,
          astS3Key: caseLawDecisions.astS3Key,
          ...decisionTextAvailabilitySelection(caseLawDecisions),
        })
        .from(caseLawDecisions)
        .innerJoin(
          caseLawSources,
          eq(caseLawSources.id, caseLawDecisions.sourceId),
        )
        .where(
          and(
            inArray(caseLawDecisions.id, ids),
            decisionTextReadableSql(caseLawDecisions),
            isNotNull(caseLawDecisions.textS3Key),
          ),
        ),
  );
};

type CitationProbePayloadOptions = {
  row: DecisionTextAvailabilityColumns & {
    id: string;
    updateToken: string;
    textS3Key: string;
    astS3Key: string | null;
  };
  wantsAst: boolean;
  readText?: typeof readAdmittedCaseLawText;
  readDocumentAst?: typeof readAdmittedCaseLawAst;
};

export const readCitationProbePayload = async ({
  row,
  wantsAst,
  readText = readAdmittedCaseLawText,
  readDocumentAst = readAdmittedCaseLawAst,
}: CitationProbePayloadOptions) => {
  const owner = caseLawPayloadOwnerFromRow({
    decisionId: row.id,
    generation: row.updateToken,
    redactedAt: row.redactedAt,
    textWithdrawnAt: row.textWithdrawnAt,
  });
  return await readAdmittedCaseLawPayload(owner, async () => {
    const text = await readText(owner, row.textS3Key);
    const ast =
      wantsAst && text.trim().length > 0
        ? await readAst(
            row.astS3Key,
            async (key) => await readDocumentAst(owner, key),
          )
        : null;
    return { text, ast };
  });
};

export const hasNoUsableDocuments = (
  sampledKeys: number,
  docs: readonly { empty: boolean; unread: boolean }[],
): boolean => sampledKeys > 0 && docs.every((doc) => doc.empty || doc.unread);
