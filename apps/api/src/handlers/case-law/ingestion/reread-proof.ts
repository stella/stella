import { panic } from "better-result";
import { sql, type SQLWrapper } from "drizzle-orm";

import {
  caseLawDecisions as d,
  caseLawRereadItems as items,
  systemAuditRuns,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { decisionStateSql } from "@/api/lib/case-law/saved-decision-state";
import { systemAuditRow } from "@/api/lib/system-audit/record";

import { restoredColumns } from "./reread-columns";

// Apart from the restore: the online pipeline reads these proofs and must not
// import the bulk writers a restore uses.
export type RereadItem = Pick<
  typeof items.$inferSelect,
  "runId" | "decisionId"
>;
export const AUDIT_ACTOR = "system:case-law-reread";
export const state = decisionStateSql(restoredColumns);
export type Phase = "written" | "restored";
// One indexed receipt per transaction. Bind replacement columns and satellites
// without keeping a second copy of the decision in the audit history.
export const digest = (value: SQLWrapper) =>
  sql<string>`encode(sha256(convert_to(${value},'UTF8')),'hex')`;
const proofKey = "writtenDigest";
export const replacementProof = { [proofKey]: digest(state) };
export const savedProof = sql`${items.priorSnapshot}->>${proofKey}::text`;

// Settlement may only certify the exact replacement that reserved the upload.
export const ownsPendingReread = ({ runId, decisionId }: RereadItem) =>
  sql`${replacementProof.writtenDigest} = (select ${savedProof} from ${items}
    where ${items.runId}=${runId} and ${items.decisionId}=${decisionId})`;

export const receipt = (
  runId: string | SQLWrapper,
  decisionId: string,
  phase: Phase,
) =>
  sql`left(${digest(sql`concat_ws('/',${AUDIT_ACTOR}::text,${phase}::text,${runId}::text,${decisionId}::text)`)},32)::uuid`;

export async function recordRereadTx(
  tx: Transaction,
  { runId, decisionId }: RereadItem,
  phase: Phase,
) {
  const row =
    systemAuditRow(AUDIT_ACTOR, {
      subject: runId,
      changedIds: [decisionId],
      counts: {
        written: phase === "written" ? 1 : 0,
        restored: phase === "restored" ? 1 : 0,
      },
    }) ?? panic("A reread phase changes one decision");
  // audit: skip — this insert is the reread audit itself.
  await tx.insert(systemAuditRuns).values({
    ...row,
    id: receipt(runId, decisionId, phase),
    subject: sql`(select ${runId}::text || '/' || ${digest(state)} from ${d} where ${d.id}=${decisionId})`,
  });
}
