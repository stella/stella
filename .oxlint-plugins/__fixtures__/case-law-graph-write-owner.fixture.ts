// Passive regression fixture for
// `case-law-graph-write-owner/case-law-graph-write-owner`.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import {
  caseLawCitations,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
} from "@/api/db/schema";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import { replayRawWrite, replayWrite } from "@/api/lib/case-law/replay-write";

declare const where: Parameters<
  ReturnType<Transaction["delete"]>["where"]
>[0];
declare const rows: (typeof caseLawDecisionIdentifiers.$inferInsert)[];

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

declare const id: string;
declare const column: SQL;
declare const now: Date;

// MUST flag: a set object a later use changes cannot be read.
export const mutatedSetWrite = async (tx: Transaction) => {
  const set: { fulltext: string; citationKey?: null } = { fulltext: "" };
  set.citationKey = null;
  // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: a mutated set object
  await tx.update(caseLawDecisions).set(set).where(where);
};

// MUST flag: a replay plan stamps a resolution column through modifiedAt.
export const stampedResolutionWrite = async (tx: Transaction) => {
  const plan = replayWrite(
    caseLawDecisions,
    { fulltext: "" },
    { modifiedAt: { column: caseLawDecisions.decisionDate, value: now } },
  );
  // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: a modifiedAt resolution column
  await tx.update(caseLawDecisions).set(plan.set).where(where);
};

// MUST flag: a SET list runs past a subquery's FROM, and an interpolated
// column cannot be read.
export const rawSetListWrites = async (tx: Transaction) => {
  await tx.execute(
    // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: a key after a subquery
    sql`UPDATE case_law_decisions SET fulltext = (SELECT 'x' FROM case_law_sources LIMIT 1), citation_key = NULL WHERE id = ${id}`,
  );
  await tx.execute(
    // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: an interpolated column
    sql`UPDATE case_law_decisions SET ${column} = NULL WHERE id = ${id}`,
  );
};

// MUST flag: a replayRawWrite of citations outside a graph admission.
export const plainRawReplayWrite = async (tx: Transaction) =>
  // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: a raw replay citation write
  await replayRawWrite({
    table: caseLawCitations,
    values: { citedDecisionId: null },
    predicate: sql`${caseLawCitations.id} = ${id}::uuid`,
    operation: { kind: "update" },
    result: { kind: "rows", columns: sql`1` },
  }).execute({ kind: "drizzle", connection: tx });

// MUST flag: a constant template executed on a plain transaction.
export const constantTemplateWrite = async (
  graph: CitationGraphTransaction<Transaction>,
  tx: Transaction,
) => {
  // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: a constant run outside the graph
  const reopen = sql`UPDATE case_law_citations SET resolution_status = 'pending'`;
  await graph.execute(reopen);
  await tx.execute(reopen);
};

// Allowed: a write named only in a literal or a comment, and a raw citation
// update that sets only labels.
export const rawReadsAndLabels = async (tx: Transaction) => {
  await tx.execute(
    // expect-clean: case-law-graph-write-owner/case-law-graph-write-owner
    sql`SELECT 'DELETE FROM case_law_citations' AS label /* UPDATE case_law_decisions SET citation_key = NULL */`,
  );
  await tx.execute(
    // expect-clean: case-law-graph-write-owner/case-law-graph-write-owner
    sql`UPDATE case_law_citations SET doctrinal_treatment = NULL, polarity_rule_id = NULL WHERE id = ${id}::uuid`,
  );
};

// MUST flag: the citation statistics count by the polarity.
export const ungatedPolarityWrite = async (tx: Transaction) =>
  await tx.execute(
    // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: a counted label
    sql`UPDATE case_law_citations SET polarity = NULL WHERE id = ${id}::uuid`,
  );

// MUST flag: a table a computed sql.identifier names could be a guarded one.
export const computedTableWrite = async (tx: Transaction, table: string) =>
  await tx.execute(
    // oxlint-disable-next-line case-law-graph-write-owner/case-law-graph-write-owner -- fixture: a computed table name
    sql`DELETE FROM ${sql.identifier(table)} WHERE id = ${id}::uuid`,
  );

// Allowed: a table sql.identifier names that the rule does not guard.
export const namedUnguardedTableWrite = async (tx: Transaction) =>
  await tx.execute(
    // expect-clean: case-law-graph-write-owner/case-law-graph-write-owner
    sql`DELETE FROM ${sql.identifier("organization_notes")} WHERE id = ${id}::uuid`,
  );
