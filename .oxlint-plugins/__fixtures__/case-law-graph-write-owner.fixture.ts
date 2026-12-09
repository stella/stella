// Passive regression fixture for
// `case-law-graph-write-owner/case-law-graph-write-owner`.
import { sql } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import {
  caseLawCitations,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
} from "@/api/db/schema";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";

declare const where: Parameters<
  ReturnType<Transaction["delete"]>["where"]
>[0];
declare const rows: Parameters<
  ReturnType<Transaction["insert"]>["values"]
>[0];

// MUST flag: an identifier write on a plain transaction invalidates nothing.
export const plainIdentifierWrite = async (tx: Transaction) =>
  // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: identifiers outside the resolution write
  await tx.insert(caseLawDecisionIdentifiers).values(rows);

// MUST flag: a graph admission is not a resolution write.
export const admittedKeyWrite = async (
  tx: CitationGraphTransaction<Transaction>,
) => {
  // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: a citation key outside the resolution write
  const update = tx.update(caseLawDecisions);
  await update.set({ citationKey: null }).where(where);
};

// MUST flag: a graph write outside a graph admission.
export const plainGraphWrite = async (tx: Transaction) =>
  // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: citations outside a graph admission
  await tx.delete(caseLawCitations).where(where);

// MUST flag: the same write spelled as SQL.
export const plainGraphSql = async (tx: Transaction) =>
  await tx.execute(
    // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: SQL citation write outside a graph admission
    sql`UPDATE case_law_citations SET resolution_status = 'pending'`,
  );

// Allowed: the resolution write's own transaction.
export const ownedIdentifierWrite = async (
  tx: DecisionResolutionWriteTransaction<CitationGraphTransaction<Transaction>>,
) =>
  // expect-clean: case-law-graph-write-owner/case-law-graph-write-owner
  await tx.insert(caseLawDecisionIdentifiers).values(rows);

// Allowed: a column resolution never reads, on a plain transaction.
export const unreadColumnWrite = async (tx: Transaction) =>
  // expect-clean: case-law-graph-write-owner/case-law-graph-write-owner
  await tx.update(caseLawDecisions).set({ fulltext: "" }).where(where);
