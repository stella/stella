/**
 * Binds a citation's resolution rule to its state: a rule names the arm that
 * drew a resolved edge, so an unresolved row carries none. Every writer keeps
 * that already; the repair proves it for stored rows and then makes the
 * database refuse anything else, in three phases that run in order inside
 * one unit:
 *
 * 1. clear any rule an unresolved row still carries, in bounded windows of
 *    the primary key, each under the citation graph lock and recorded with
 *    its count;
 * 2. after the full walk, install the CHECK as NOT VALID through
 *    the gate's writer-blocking ladder, so new writes are held to it;
 * 3. validate it, which proves every stored row satisfies it.
 *
 * Nothing is enforced before the stored rows are clear, and no statement
 * waits on the table's ACCESS EXCLUSIVE lock past the ladder's bound.
 */
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { runBackfillPass } from "@stll/db-load-gate/backfill-pass";
import type { Verdict } from "@stll/db-load-gate/health";

import { caseLawCitations } from "@/api/db/schema";
import {
  CITATION_RESOLUTION_STATUS,
  CITATION_RULE_REQUIRES_RESOLVED,
} from "@/api/handlers/case-law/citation-resolution-status";
import { createSafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { replayRawWrite } from "@/api/lib/case-law/replay-write";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

import { loadGateHealthConfig } from "../env-online-index";
import { createBackfillRuntime } from "./backfill-runtime";
import {
  readBackfillCheckpointCompletion,
  readConstraintCompletion,
} from "./online-constraint-completion";
import {
  ensureCheckConstraintNotValid,
  validateOnlineConstraints,
} from "./online-ddl";
import type { OnlineCheckConstraint } from "./online-ddl";
import { onlineMigrationParams } from "./online-migration-connection";
import type {
  MigrationOwnedOnlineRepair,
  OnlineMigrationConnection,
  OnlineRepairCompletion,
} from "./online-migration-connection";

const REPAIR_NAME = "case-law-citation-rule-state";
const TABLE_NAME = "case_law_citations";
/** Primary-key window per batch: the walk's cost per batch, cleared or not. */
const WINDOW = 1000;

export const CITATION_RULE_STATE_CONSTRAINT = {
  tableName: TABLE_NAME,
  ...CITATION_RULE_REQUIRES_RESOLVED,
} as const satisfies OnlineCheckConstraint;

const dialect = new PgDialect();

/** A drizzle fragment rendered onto the reserved connection's session. */
const bindTo = (connection: Pick<OnlineMigrationConnection, "query">) => ({
  execute: async (query: SQL): Promise<unknown> => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    return await connection.query(text, onlineMigrationParams(params));
  },
});

const countOf = (row: Record<string, unknown>, key: string): number => {
  const value = Number(row[key]);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
};

type RepairRuntimeOptions = {
  readVerdict?: () => Promise<Verdict>;
  sleep?: (milliseconds: number) => Promise<void>;
  clock?: () => number;
  log?: (record: unknown) => void;
};

/** Phase 1: one full walk of the primary key; returns the rules it cleared. */
const clearStrayRules = async (
  connection: OnlineMigrationConnection,
  { readVerdict, sleep = Bun.sleep, clock, log }: RepairRuntimeOptions,
) => {
  const runtime = createBackfillRuntime({
    name: REPAIR_NAME,
    tableName: TABLE_NAME,
    initialSize: WINDOW,
    config: loadGateHealthConfig(),
    connection,
    readVerdict,
    clock,
    log,
  });
  const subject = createSafeId<"systemScriptRun">();
  try {
    return await runBackfillPass({
      holdPolicy: "propagate",
      sleep,
      step: async () =>
        await runtime.step(async ({ tx, size, cursor }) => {
          const page = Math.min(size, WINDOW);
          const batch = await runCitationGraphTransaction(
            async (run) => await run(bindTo(tx)),
            async (graphTx) => {
              const rows = await replayRawWrite({
                table: caseLawCitations,
                values: { resolutionRuleId: null },
                predicate: sql`${caseLawCitations.id} = "page".id
                  AND ${caseLawCitations.resolutionStatus} <> ${CITATION_RESOLUTION_STATUS.RESOLVED}`,
                operation: { kind: "update", from: sql`"page"` },
                ctes: [
                  {
                    name: "page",
                    query: sql`SELECT ${caseLawCitations.id} AS id
                      FROM ${caseLawCitations}
                      WHERE ${caseLawCitations.id} > coalesce(${cursor}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
                      ORDER BY ${caseLawCitations.id}
                      LIMIT ${page}`,
                  },
                ],
                result: {
                  kind: "query",
                  name: "cleared",
                  columns: sql`1`,
                  query: sql`SELECT
                    (SELECT count(*) FROM "page")::int AS scanned,
                    (SELECT id::text FROM "page" ORDER BY id DESC LIMIT 1) AS last,
                    (SELECT count(*) FROM "cleared")::int AS cleared`,
                },
              }).execute({ kind: "session", connection: tx });
              const row = Array.isArray(rows) ? rows.at(0) : undefined;
              const summary = isRecord(row) ? row : {};
              const cleared = countOf(summary, "cleared");
              await recordSystemAudit(
                graphTx,
                "system:case-law-citation-rule-clear",
                { subject, counts: { clearedRules: cleared } },
              );
              return {
                scanned: countOf(summary, "scanned"),
                last:
                  typeof summary["last"] === "string" ? summary["last"] : null,
                cleared,
              };
            },
          );
          return {
            cursor: batch.last,
            done: batch.scanned < page,
            value: batch.cleared,
          };
        }),
    });
  } finally {
    await runtime.close();
  }
};

const isInstalled = async (
  connection: Pick<OnlineMigrationConnection, "query">,
): Promise<boolean> =>
  (
    await connection.query(
      `SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = $1
          AND conrelid = 'public.${TABLE_NAME}'::regclass`,
      [CITATION_RULE_STATE_CONSTRAINT.constraintName],
    )
  ).length > 0;

const readCompletion = async (
  connection: OnlineMigrationConnection,
): Promise<OnlineRepairCompletion> => {
  if (!(await isInstalled(connection))) {
    // The walk's checkpoint is the durable pending work before the CHECK.
    return await readBackfillCheckpointCompletion({
      connection,
      repairName: REPAIR_NAME,
      backfillName: REPAIR_NAME,
      reason: `constraint ${CITATION_RULE_STATE_CONSTRAINT.constraintName} awaits its stored rows`,
    });
  }
  return await readConstraintCompletion({
    connection,
    constraintName: CITATION_RULE_STATE_CONSTRAINT.constraintName,
    repairName: REPAIR_NAME,
    backfillName: REPAIR_NAME,
    tableName: TABLE_NAME,
  });
};

export const createCitationRuleStateRepair = (
  options: RepairRuntimeOptions = {},
): MigrationOwnedOnlineRepair => ({
  introducedBy: "20261207140000_case_law_citation_rule_state",
  name: REPAIR_NAME,
  readCompletion,
  repair: async (connection, tables) => {
    // Phase 1, one walk of the stored rows, unless the CHECK already holds
    // new writes (installed after an earlier walk). No writer adds a stray
    // rule, so a full walk leaves none; if one did, the validation below
    // names it and blocks only this unit. An empty table has nothing to walk.
    const empty =
      (await connection.query(`SELECT 1 FROM public.${TABLE_NAME} LIMIT 1`))
        .length === 0;
    if (!empty && !(await isInstalled(connection))) {
      const pass = await clearStrayRules(connection, options);
      if (pass.isErr()) {
        throw pass.error;
      }
    }
    // Phase 2: only now are new writes held to the rule.
    const installed = await ensureCheckConstraintNotValid({
      connection,
      tables,
      constraint: CITATION_RULE_STATE_CONSTRAINT,
      step: REPAIR_NAME,
    });
    if (installed.type === "deferred") {
      return installed;
    }
    // Phase 3: prove the stored rows.
    return await validateOnlineConstraints({
      connection,
      tables,
      constraints: [CITATION_RULE_STATE_CONSTRAINT],
    });
  },
});

export const CITATION_RULE_STATE_REPAIR = createCitationRuleStateRepair();
