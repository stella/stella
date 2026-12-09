import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const HEADER = [
  'import { sql } from "drizzle-orm";',
  'import { caseLawCitations, caseLawDecisionIdentifiers, caseLawDecisions } from "@/api/db/schema";',
  'import type { Transaction } from "@/api/db/types";',
  'import { runCitationGraphTransaction, type CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";',
  'import { writeDecisionResolution, type DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";',
  'import { readOutcomeMetadataSql } from "@/api/lib/case-law/decision-key-scoped-metadata";',
  'import { replayWrite } from "@/api/lib/case-law/replay-write";',
];

/** Lines (1-based, after the header) the rule reports. */
const lint = async (
  statements: readonly string[],
  sourcePath = "apps/api/src/handlers/case-law/example.ts",
) =>
  (
    await lintSingleRule(
      "case-law-graph-write-owner",
      [...HEADER, ...statements, ""].join("\n"),
      { sourcePath, cwd: "scratch" },
    )
  ).map((line) => line - HEADER.length);

describe.serial("case-law graph write owner", () => {
  test("refuses resolution writes outside the resolution write", async () => {
    expect(
      await lint([
        // An identifier write on a plain transaction.
        "const a = async (tx: Transaction) => await tx.insert(caseLawDecisionIdentifiers).values(rows);",
        // A graph admission is not enough for an identifier or key write.
        "const b = async (tx: CitationGraphTransaction<Transaction>) => await tx.delete(caseLawDecisionIdentifiers).where(w);",
        "const c = async (tx: CitationGraphTransaction<Transaction>) => await tx.update(caseLawDecisions).set({ citationKey: null }).where(w);",
        // A set whose columns cannot be read counts as setting them.
        "const d = async (tx: CitationGraphTransaction<Transaction>, set: object) => await tx.update(caseLawDecisions).set(set).where(w);",
        // The same through a replay plan, and through raw SQL.
        "const e = async (tx: CitationGraphTransaction<Transaction>) => { const p = replayWrite(caseLawDecisions, { decisionDate: day }); await tx.update(caseLawDecisions).set(p.set).where(w); };",
        "const f = async (tx: CitationGraphTransaction<Transaction>) => await tx.execute(sql`UPDATE case_law_decisions SET citation_key = NULL`);",
        // A module-level fragment has no admitted receiver.
        "const g = sql`INSERT INTO case_law_decision_identifiers (decision_id) SELECT id FROM page`;",
      ]),
    ).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("refuses graph writes outside a graph admission", async () => {
    expect(
      await lint([
        "const a = async (tx: Transaction) => await tx.delete(caseLawCitations).where(w);",
        "const b = async (tx: Transaction) => await tx.update(caseLawCitations).set({ polarity: null, resolutionStatus: s }).where(w);",
        "const c = async (tx: Transaction) => await tx.execute(sql`UPDATE case_law_citation_arrivals SET jurisdiction = 'CZE'`);",
      ]),
    ).toEqual([1, 2, 3]);
  });

  test("admits writes under their owners and writes resolution never reads", async () => {
    expect(
      await lint([
        "const a = async (tx: DecisionResolutionWriteTransaction<CitationGraphTransaction<Transaction>>) => await tx.insert(caseLawDecisionIdentifiers).values(rows);",
        "const b = async (tx: CitationGraphTransaction<Transaction>) => await writeDecisionResolution(tx, ids, async (rowTx) => { await rowTx.update(caseLawDecisions).set({ citationKey: null }).where(w); return { value: null, written }; });",
        "const c = async (db: Db) => await runCitationGraphTransaction(db, async (tx) => await tx.delete(caseLawCitations).where(w));",
        // Columns resolution does not read, on a plain transaction.
        "const d = async (tx: Transaction) => await tx.update(caseLawDecisions).set({ fulltext: text, updatedAt: now }).where(w);",
        "const e = async (tx: Transaction) => { const p = replayWrite(caseLawDecisions, { sourceObservationOrder: o, metadata: readOutcomeMetadataSql(outcome) }); await tx.update(caseLawDecisions).set(p.set).where(w); };",
        "const f = async (tx: Transaction) => await tx.update(caseLawCitations).set({ polarity: null, polarityRuleId: null }).where(w);",
      ]),
    ).toEqual([]);
  });

  test("a metadata value from anywhere else is a resolution write", async () => {
    expect(
      await lint([
        "const a = async (tx: Transaction) => await tx.update(caseLawDecisions).set({ metadata: {} }).where(w);",
        "const b = async (tx: Transaction) => await tx.update(caseLawDecisions).set({ metadata: sql`metadata - 'sheetNumber'` }).where(w);",
      ]),
    ).toEqual([1, 2]);
  });

  test("leaves tests alone", async () => {
    expect(
      await lint(
        [
          "const a = async (tx: Transaction) => await tx.delete(caseLawDecisionIdentifiers).where(w);",
        ],
        "apps/api/src/handlers/case-law/example.db.test.ts",
      ),
    ).toEqual([]);
  });
});
