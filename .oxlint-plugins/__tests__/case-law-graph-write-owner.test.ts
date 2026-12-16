import { describe, expect, test } from "bun:test";

import { caseLawDecisionInputsFor } from "../../apps/api/src/db/case-law-decision-trigger-inputs.ts";
import { lintSingleRule } from "./lint-single-rule.ts";

const HEADER = [
  'import { sql } from "drizzle-orm";',
  'import { caseLawCitations, caseLawDecisionIdentifiers, caseLawDecisions } from "@/api/db/schema";',
  'import type { Transaction } from "@/api/db/types";',
  'import { runCitationGraphTransaction, type CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";',
  'import { writeDecisionResolution, type DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";',
  'import { readOutcomeMetadataSql } from "@/api/lib/case-law/decision-key-scoped-metadata";',
  'import { replayRawWrite, replayWrite } from "@/api/lib/case-law/replay-write";',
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

  test("refuses every column the statistics count by outside the resolution write", async () => {
    const columns = caseLawDecisionInputsFor("citation-statistics").map(
      ({ column }) => column,
    );
    expect(columns.length).toBeGreaterThan(0);
    expect(
      await lint(
        columns.map(
          (column, index) =>
            `const w${index} = async (tx: CitationGraphTransaction<Transaction>) => await tx.update(caseLawDecisions).set({ ${column}: value }).where(w);`,
        ),
      ),
    ).toEqual(columns.map((_, index) => index + 1));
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
        "const f = async (tx: Transaction) => await tx.update(caseLawCitations).set({ doctrinalTreatment: null, polarityRuleId: null }).where(w);",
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

  test("a set object a later use changes cannot be read", async () => {
    expect(
      await lint([
        "const a = async (tx: Transaction) => { const set = { fulltext: text }; set.citationKey = null; await tx.update(caseLawDecisions).set(set).where(w); };",
        "const b = async (tx: Transaction) => { const set = { fulltext: text }; Object.assign(set, extra); await tx.update(caseLawDecisions).set(set).where(w); };",
        "const c = async (tx: Transaction) => { const set = { fulltext: text }; (set as Record<string, unknown>)['ecli'] = e; await tx.update(caseLawDecisions).set(set).where(w); };",
        "const d = async (tx: Transaction) => { const p = replayWrite(caseLawDecisions, { fulltext: text }); p.set.court = c; await tx.update(caseLawDecisions).set(p.set).where(w); };",
        // Read only: the object stays readable.
        "const e = async (tx: Transaction) => { const set = { fulltext: text }; log(set.fulltext); await tx.update(caseLawDecisions).set(set).where(w); };",
      ]),
    ).toEqual([1, 2, 3, 4]);
  });

  test("a replay plan's modifiedAt column is a column it sets", async () => {
    expect(
      await lint([
        "const a = async (tx: Transaction) => { const p = replayWrite(caseLawDecisions, { fulltext: text }, { modifiedAt: { column: caseLawDecisions.decisionDate, value: now } }); await tx.update(caseLawDecisions).set(p.set).where(w); };",
        "const b = async (tx: Transaction, options: object) => { const p = replayWrite(caseLawDecisions, { fulltext: text }, options); await tx.update(caseLawDecisions).set(p.set).where(w); };",
        "const c = async (tx: Transaction) => { const p = replayWrite(caseLawDecisions, { fulltext: text }, { modifiedAt: { column: caseLawDecisions.updatedAt, value: now } }); await tx.update(caseLawDecisions).set(p.set).where(w); };",
      ]),
    ).toEqual([1, 2]);
  });

  test("a raw SET list ends at its own clause, and an interpolated column cannot be read", async () => {
    expect(
      await lint([
        "const a = async (tx: Transaction) => await tx.execute(sql`UPDATE case_law_decisions SET fulltext = (SELECT t FROM page), citation_key = NULL WHERE id = 1`);",
        `const b = async (tx: Transaction) => await tx.execute(sql\`UPDATE case_law_decisions SET \${column} = NULL WHERE id = 1\`);`,
        "const c = async (tx: Transaction) => await tx.execute(sql`UPDATE case_law_decisions SET fulltext = (SELECT t FROM page) WHERE id = 1`);",
      ]),
    ).toEqual([1, 2]);
  });

  test("raw SQL reads no write in a literal or a comment", async () => {
    expect(
      await lint([
        "const a = async (tx: Transaction) => await tx.execute(sql`SELECT 'UPDATE case_law_citations SET x = 1' AS label`);",
        "const b = async (tx: Transaction) => await tx.execute(sql`SELECT 1 -- DELETE FROM case_law_citations\n`);",
        "const c = async (tx: Transaction) => await tx.execute(sql`SELECT /* INSERT INTO case_law_citation_arrivals */ 1`);",
        // A literal value is no column; the write it sits in still counts.
        "const d = async (tx: Transaction) => await tx.execute(sql`UPDATE case_law_decisions SET fulltext = 'x, citation_key = y' WHERE id = 1`);",
        "const e = async (tx: Transaction) => await tx.execute(sql`UPDATE case_law_citations SET resolution_status = 'pending' -- polarity = NULL\n`);",
        // A backslash-escaped quote does not end an E'' string early.
        "const f = async (tx: Transaction) => await tx.execute(sql`SELECT E'it\\\\'s' AS a; DELETE FROM case_law_citations`);",
      ]),
      // The line comment in `b` ends a line of its own, so `e` is line 6.
    ).toEqual([6, 8]);
  });

  test("a raw citation update setting only labels needs no admission", async () => {
    expect(
      await lint([
        "const a = async (tx: Transaction) => await tx.execute(sql`UPDATE case_law_citations SET doctrinal_treatment = NULL, polarity_rule_id = NULL WHERE id = 1`);",
        "const b = async (tx: Transaction) => await tx.execute(sql`UPDATE case_law_citations SET polarity_rule_id = NULL, cited_decision_id = NULL WHERE id = 1`);",
        `const c = async (tx: Transaction) => await tx.execute(sql\`UPDATE case_law_citations SET \${column} = NULL WHERE id = 1\`);`,
      ]),
    ).toEqual([2, 3]);
  });

  test("a polarity write needs its admission: the statistics count by it", async () => {
    expect(
      await lint([
        "const a = async (tx: Transaction) => await tx.update(caseLawCitations).set({ polarity: null, polarityRuleId: null }).where(w);",
        "const b = async (tx: Transaction) => await tx.execute(sql`UPDATE case_law_citations SET polarity = NULL WHERE id = 1`);",
        "const c = async (tx: CitationGraphTransaction<Transaction>) => await tx.update(caseLawCitations).set({ polarity: null }).where(w);",
      ]),
    ).toEqual([1, 2]);
  });

  test("a replayRawWrite on a guarded table needs its admission", async () => {
    expect(
      await lint([
        "const a = async (tx: Transaction) => await replayRawWrite({ table: caseLawCitations, values: { citedDecisionId: null }, predicate: p, operation: { kind: 'update' }, result: r }).execute(e);",
        "const b = async (tx: Transaction) => await replayRawWrite({ table: caseLawDecisions, values: { citationKey: null }, predicate: p, operation: { kind: 'update' }, result: r }).execute(e);",
        "const c = async (tx: Transaction) => await replayRawWrite({ table: caseLawDecisions, values: v, predicate: p, operation: { kind: 'upsert', columns, source, target }, result: r }).execute(e);",
        // Admitted, or setting columns resolution never reads.
        "const d = async (tx: CitationGraphTransaction<Transaction>) => await replayRawWrite({ table: caseLawCitations, values: { citedDecisionId: null }, predicate: p, operation: { kind: 'update' }, result: r }).execute(e);",
        "const e = async (tx: Transaction) => await replayRawWrite({ table: caseLawDecisions, values: { reviewExtractionVersion: null }, predicate: p, operation: { kind: 'update' }, result: r }).execute(e);",
        "const f = async (tx: Transaction) => await replayRawWrite({ table: caseLawCitations, values: { polarityRuleId: null }, predicate: p, operation: { kind: 'update' }, result: r }).execute(e);",
      ]),
    ).toEqual([1, 2, 3]);
  });

  test("a constant template is held to every receiver it is executed on", async () => {
    expect(
      await lint([
        "const a = async (graph: CitationGraphTransaction<Transaction>, tx: Transaction) => { const q = sql`DELETE FROM case_law_citations`; await graph.execute(q); await tx.execute(q); };",
        "const b = async (graph: CitationGraphTransaction<Transaction>) => { const q = sql`DELETE FROM case_law_citations`; await graph.execute(q); };",
      ]),
    ).toEqual([1]);
  });

  test("a table sql.raw or sql.identifier names is read, and a computed one is guarded", async () => {
    expect(
      await lint([
        `const a = async (tx: Transaction, name: string) => await tx.execute(sql\`DELETE FROM \${sql.identifier(name)} WHERE id = 1\`);`,
        `const b = async (tx: Transaction) => await tx.execute(sql\`DELETE FROM \${sql.identifier("case_law_citations")} WHERE id = 1\`);`,
        `const c = async (tx: Transaction) => { const table = "case_law_citation_arrivals"; await tx.execute(sql\`DELETE FROM \${sql.raw(table)}\`); };`,
        `const d = async (tx: Transaction, name: string) => await tx.execute(sql\`UPDATE \${sql.raw(\`\${name}\`)} SET fulltext = NULL\`);`,
        // Named, and not guarded.
        `const e = async (tx: Transaction) => await tx.execute(sql\`DELETE FROM \${sql.identifier("organization_notes")} WHERE id = 1\`);`,
        `const f = async (tx: Transaction) => { const table = \`audit_log\`; await tx.execute(sql\`DELETE FROM \${sql.raw(table)}\`); };`,
      ]),
    ).toEqual([1, 2, 3, 4]);
  });

  test("a computed table name is guarded only where the module reaches case law", async () => {
    const statement = `export const a = async (tx: { execute: (query: unknown) => Promise<unknown> }, name: string) => await tx.execute(sql\`DELETE FROM \${sql.identifier(name)} WHERE id = 1\`);`;
    const source = ['import { sql } from "drizzle-orm";', statement, ""].join(
      "\n",
    );
    expect(
      await lintSingleRule("case-law-graph-write-owner", source, {
        sourcePath: "apps/api/src/lib/review-organization/example.ts",
        cwd: "scratch",
      }),
    ).toEqual([]);
    expect(
      await lintSingleRule("case-law-graph-write-owner", source, {
        sourcePath: "apps/api/src/lib/legal-search/example.ts",
        cwd: "scratch",
      }),
    ).toEqual([2]);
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
