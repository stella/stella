import { panic } from "better-result";
import { getColumns, sql, type SQLWrapper } from "drizzle-orm";

import { isOwnKey } from "@stll/api-contract/own-key";

import {
  caseLawCitations as citations,
  caseLawDecisionReviews as reviews,
  caseLawDecisions as d,
  caseLawDecisionSupplements,
  caseLawRereadItems as items,
  systemAuditRuns,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { rereadRefusal } from "@/api/lib/case-law/reread-store";
import {
  currentRowSql,
  decisionStateSql,
} from "@/api/lib/case-law/saved-decision-state";
import { READ_OUTCOME_METADATA_KEY } from "@/api/lib/errors/read-outcome";
import { systemAuditRow } from "@/api/lib/system-audit/record";

import { contentColumns, restoredColumns } from "./reread-columns";

// Apart from the restore: the online pipeline reads these proofs and must not
// import the bulk writers a restore uses.
export type RereadItem = Pick<
  typeof items.$inferSelect,
  "runId" | "decisionId"
>;
export const AUDIT_ACTOR = "system:case-law-reread";

export type Phase = "written" | "restored";
// One indexed receipt per transaction. Bind replacement columns and satellites
// without keeping a second copy of the decision in the audit history.
const digest = (value: SQLWrapper) =>
  sql<string>`encode(sha256(convert_to(${value},'UTF8')),'hex')`;
export const liveMetadataKeys = sql`array[${READ_OUTCOME_METADATA_KEY}]::text[]`;
const proofKey = "writtenDigest";
// Unsettled uploads have no content hash yet. Bind the only copy until
// settlement issues the receipt for the content-addressed document.
export const contentDigest = (row: SQLWrapper) =>
  digest(sql`(select (
  jsonb_object_agg(k,case
    when k='metadata' then nullif(nullif(v,'null'::jsonb)-${liveMetadataKeys},'{}'::jsonb)
    when k='contentHash' and v='null'::jsonb then jsonb_build_array(${d.fulltext},${d.sections},${d.documentAst})
    else v end))::text from jsonb_each(${row}) fields(k,v)
    where k=any(string_to_array(${Object.keys(contentColumns).join(",")}::text,',')))`);
export const replacementProof = {
  [proofKey]: contentDigest(currentRowSql(contentColumns)),
};
type ExtractionProof = { count: number; digest: string };
export type GraphProof = { links: ExtractionProof; reviews: ExtractionProof };
function extractionProof<T extends typeof citations | typeof reviews>(
  table: T,
  owner: SQLWrapper,
  fields: Record<keyof T["$inferSelect"], "text" | "live">,
) {
  const columns = Object.fromEntries(
    Object.entries(getColumns(table)).filter(
      ([key]) => isOwnKey(fields, key) && fields[key] === "text",
    ),
  );
  // Canonical order includes duplicates and never depends on generated ids.
  return sql`(select jsonb_build_object('count',count(*),'digest',
    ${digest(sql`coalesce(jsonb_agg(e order by e::text collate "C"),'[]')::text`)})
    from (select ${currentRowSql(columns)} e from ${table} where ${owner}=${d.id}) edges)`;
}
const links = extractionProof(citations, citations.citingDecisionId, {
  id: "live",
  citingDecisionId: "live",
  citedDecisionId: "live",
  createdAt: "live",
  identifierMatchKey: "live",
  resolutionStatus: "live",
  resolutionAttemptedAt: "live",
  resolutionRuleId: "live",
  citationText: "text",
  citationKey: "text",
  identifierType: "text",
  normalizedIdentifierValue: "text",
  kind: "text",
  citedDecisionTypeHint: "text",
  citedCourtHint: "text",
  citedCourtCountry: "text",
  citedSheetNumber: "text",
  citedDecisionDate: "text",
  sectionIndex: "text",
  polarity: "text",
  doctrinalTreatment: "live",
  polaritySource: "text",
  polarityClassifierVersion: "text",
  polarityEvidenceWindows: "text",
  polarityConfidence: "text",
  citedPart: "text",
  polarityRuleId: "text",
});
const reviewProof = extractionProof(reviews, reviews.reviewingDecisionId, {
  reviewingDecisionId: "live",
  reviewedDecisionId: "live",
  reviewedCaseNumber: "text",
  reviewedCitationKey: "text",
  reviewedDocketFamilyKey: "text",
  reviewedCourt: "text",
  reviewedDecisionDate: "text",
  reviewedSheetNumber: "text",
  outcome: "text",
  source: "text",
  evidenceClassification: "text",
  openingEvidence: "text",
  parserVersion: "text",
});
export const graphProof = sql<GraphProof>`jsonb_build_object('links',${links},'reviews',${reviewProof})`;
export const state = sql`(${decisionStateSql(restoredColumns)}::text::jsonb || jsonb_build_object(
  'graph', ${graphProof}, 'id',${d.id},
  'supplements',(select jsonb_object_agg(s.source_document_id,s.merged_source_hash)
    from ${caseLawDecisionSupplements} s where s.decision_id=${d.id})))::text`;
export const savedProof = sql`${items.priorSnapshot}->>${proofKey}::text`;

// Settlement may only certify the exact replacement that reserved the upload.
export const ownsPendingReread = ({ runId, decisionId }: RereadItem) =>
  sql`${rereadRefusal} is null and ${replacementProof.writtenDigest} = (select ${savedProof} from ${items}
    where ${items.runId}=${runId} and ${items.decisionId}=${decisionId})`;

export const receipt = (
  runId: string | SQLWrapper,
  decisionId: string | SQLWrapper,
  phase: Phase,
) =>
  sql`left(${digest(sql`concat_ws('/',${AUDIT_ACTOR}::text,${phase}::text,${runId}::text,${decisionId}::text)`)},32)::uuid`;

export async function recordRereadTx(
  tx: Transaction,
  { runId, decisionId }: RereadItem,
  phase:
    Phase | Record<`${"removed" | "written"}${"Links" | "Reviews"}`, number>,
) {
  const row =
    systemAuditRow(AUDIT_ACTOR, {
      subject: runId,
      changedIds: [decisionId],
      counts: {
        written: phase === "written" ? 1 : 0,
        restored: phase === "written" ? 0 : 1,
        restoredLinksRebuilt: typeof phase === "object" ? 1 : 0,
        removedLinks: typeof phase === "object" ? phase.removedLinks : 0,
        writtenLinks: typeof phase === "object" ? phase.writtenLinks : 0,
        removedReviews: typeof phase === "object" ? phase.removedReviews : 0,
        writtenReviews: typeof phase === "object" ? phase.writtenReviews : 0,
      },
    }) ?? panic("A reread phase changes one decision");
  await tx.insert(systemAuditRuns).values({
    ...row,
    id: receipt(runId, decisionId, phase === "written" ? phase : "restored"),
    subject: sql`(select ${runId}::text || '/' || ${replacementProof.writtenDigest} from ${d} where ${d.id}=${decisionId})`,
  });
}
