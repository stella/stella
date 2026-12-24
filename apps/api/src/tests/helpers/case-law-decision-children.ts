/**
 * Every row that hangs off a source's decisions, counted: the tables come
 * from the schema's own references to a decision, so a new one is counted
 * without being named here.
 */
import { panic } from "better-result";
import { getTableName, is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as v from "valibot";

import type { ScopedDb } from "@/api/db/safe-db-types";
import * as schema from "@/api/db/schema";
import {
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawSavedStates,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";

/** A table's column that holds a decision's id. */
type DecisionReference = { table: string; column: string };

/** A reference kept without a foreign key, such as a pack's, by its name. */
const UNCONSTRAINED_REFERENCE = "decision_id";

const decisionReferences = (): DecisionReference[] => {
  const references = new Map<string, DecisionReference>();
  for (const table of Object.values(schema)) {
    // A reservation and a save belong to one start of a load, not to the
    // decision: a load cut off and started again has made another save.
    if (
      !is(table, PgTable) ||
      table === caseLawCorpusUploadIntents ||
      table === caseLawSavedStates
    ) {
      continue;
    }
    const { columns, foreignKeys } = getTableConfig(table);
    const named = columns.filter(
      (column) =>
        column.name === UNCONSTRAINED_REFERENCE &&
        column.getSQLType() === "uuid",
    );
    const constrained = foreignKeys.flatMap((foreignKey) => {
      const reference = foreignKey.reference();
      if (
        getTableName(reference.foreignTable) !== getTableName(caseLawDecisions)
      ) {
        return [];
      }
      const at = reference.foreignColumns.findIndex(
        ({ name }) => name === caseLawDecisions.id.name,
      );
      return [reference.columns[at] ?? panic("A reference without its column")];
    });
    for (const column of [...named, ...constrained]) {
      const reference = { table: getTableName(table), column: column.name };
      references.set(`${reference.table}.${reference.column}`, reference);
    }
  }
  return [...references.values()];
};

const childRowsSchema = v.object({
  child: v.string(),
  document: v.string(),
  rows: v.number(),
  writtenBy: v.string(),
});

/** By `table.column`: how many rows, and the transactions that wrote them. */
type DecisionChildren = Record<string, { rows: number; writtenBy: string }>;

/** Keyed as a decision's `sourceDocumentId`, which the column lets be null. */
type ByDocument<Value> = Map<string | null, Value>;

/** The rows of each decision of a source, by the publisher's document id. */
export const decisionChildren = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
): Promise<ByDocument<DecisionChildren>> =>
  await scopedDb(async (tx) => {
    const stored = new Set(
      executedRows(
        await tx.execute(sql`
          SELECT relation.relname::text AS name
            FROM pg_class AS relation
           WHERE relation.oid = to_regclass(quote_ident(relation.relname))
             AND relation.relkind IN ('r', 'p')`),
      ).map((row) => v.parse(v.object({ name: v.string() }), row).name),
    );
    const counts = decisionReferences()
      .filter(({ table }) => stored.has(table))
      .map(
        ({ table, column }) => sql`
          SELECT ${`${table}.${column}`}::text AS child,
                 decision.source_document_id AS document,
                 count(*)::int AS rows,
                 string_agg(held.xmin::text, ',' ORDER BY held.xmin::text) AS "writtenBy"
            FROM ${sql.identifier(table)} AS held
            JOIN case_law_decisions AS decision
              ON decision.id = held.${sql.identifier(column)}
           WHERE decision.source_id = ${sourceId}::uuid
           GROUP BY decision.source_document_id`,
      );
    const children: ByDocument<DecisionChildren> = new Map();
    for (const row of executedRows(
      await tx.execute(sql.join(counts, sql` UNION ALL `)),
    )) {
      const { child, document, rows, writtenBy } = v.parse(
        childRowsSchema,
        row,
      );
      children.set(document, {
        ...children.get(document),
        [child]: { rows, writtenBy },
      });
    }
    return children;
  });

/** Only how many rows each decision has in each table. */
export const childCounts = (
  children: Readonly<ByDocument<DecisionChildren>>,
): ByDocument<Record<string, number>> =>
  new Map(
    [...children].map(([document, held]) => [
      document,
      Object.fromEntries(
        Object.entries(held).map(([child, { rows }]) => [child, rows]),
      ),
    ]),
  );
