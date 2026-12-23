import { inArray, sql } from "drizzle-orm";

import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";

/** What a comparison of a portal decision with its stored PDF reads of it. */
const PORTAL_DOCUMENT_COLUMNS = {
  id: caseLawDecisions.id,
  ecli: caseLawDecisions.ecli,
  caseNumber: caseLawDecisions.caseNumber,
  court: caseLawDecisions.court,
  decisionDate: caseLawDecisions.decisionDate,
  decisionType: caseLawDecisions.decisionType,
  fileNumber: sql<
    string | null
  >`${caseLawDecisions.metadata} ->> 'identifikacneCislo'`.as(
    "portal_file_number",
  ),
  judge: sql<string | null>`${caseLawDecisions.metadata} ->> 'judge'`.as(
    "portal_judge",
  ),
  fulltext: caseLawDecisions.fulltext,
  sections: caseLawDecisions.sections,
  documentAst: caseLawDecisions.documentAst,
  textS3Key: caseLawDecisions.textS3Key,
  normalizedS3Key: caseLawDecisions.normalizedS3Key,
  astS3Key: caseLawDecisions.astS3Key,
  contentHash: caseLawDecisions.contentHash,
  sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
  redactedAt: caseLawDecisions.redactedAt,
  textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
  updateToken: timestampCasToken(caseLawDecisions.updatedAt),
};

export const selectPortalDocuments = async (
  tx: Transaction,
  ids: readonly SafeId<"caseLawDecision">[],
) =>
  ids.length === 0
    ? []
    : await tx
        .select(PORTAL_DOCUMENT_COLUMNS)
        .from(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, [...ids]));

export type PortalDocument = Awaited<
  ReturnType<typeof selectPortalDocuments>
>[number];
