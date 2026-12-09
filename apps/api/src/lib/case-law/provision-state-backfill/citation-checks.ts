/**
 * Validation of the NOT VALID CHECKs added to
 * `case_law_provision_citations` by the provision extraction migrations,
 * as the last step of the provision state backfill (a scheduler job, never
 * the migrate phase). Most constrain only columns their migration added
 * NULL, which every existing row satisfies; `provision_citations_work_number_shape`
 * and `provision_citations_eu_work_identity` also constrain columns that held
 * data before them, so an older row can violate them.
 *
 * A check that a row violates cannot validate until the row is repaired, so
 * it must not hold back the others: its VALIDATE fails with check_violation,
 * the check is set aside in this process with an error event, and the next
 * unit validates the next pending check. Completion stays incomplete and
 * names every check set aside. The record is process-local, like the pending
 * online drain's blocked units: nothing it waits on changes without an
 * operator, so this process does not scan it again. Bound: one scan per
 * violating check per scheduler process that runs the job. Runs of the job
 * are serialized by its lease.
 *
 * Cost: each VALIDATE reads the whole table, about 65 million rows.
 * PostgreSQL validates each CHECK with a scan of its own either way, so one
 * statement per constraint costs
 * nothing extra and makes every commit a checkpoint: an interrupted run loses
 * at most one scan. VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE, which
 * blocks neither reads nor writes; it waits only on vacuum and other DDL.
 */

import { panic, Result } from "better-result";
import { getTableConfig } from "drizzle-orm/pg-core";

import { caseLawProvisionCitations } from "@/api/db/schema";
import { logger } from "@/api/lib/observability/logger";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { isRecord } from "@/api/lib/type-guards";

import { inBackfillTransaction, PROVISION_BACKFILL_BUDGET } from "./step";
import type {
  ProvisionBackfillCompletion,
  ProvisionBackfillSession,
  ProvisionBackfillStep,
  ProvisionBackfillUnit,
} from "./step";

const REPAIR_NAME = "case-law-provision-citation-checks";
const TABLE_NAME = "case_law_provision_citations";

/** The CHECKs this step validates: every one the table declares. */
export const provisionCitationCheckNames = (): string[] =>
  getTableConfig(caseLawProvisionCitations).checks.map(({ name }) => name);

// A short wait for the lock: vacuum or DDL holding the table means trying
// again on the next run, not queueing behind it.
const VALIDATE_LOCK_TIMEOUT_MS = 10_000;
// One scan of a table of this size reads tens of gigabytes of heap: minutes
// at sequential-read speed. The budget leaves room for a slow disk and stays
// below the scheduler's 30-minute run ceiling, so the statement fails before
// the run is abandoned.
const VALIDATE_STATEMENT_TIMEOUT_MS = 25 * 60_000;

const READ_COMPLETION_SQL = `
  SELECT constraint_state.conname AS name,
    constraint_state.convalidated AS "isValidated"
  FROM pg_catalog.pg_constraint constraint_state
  JOIN pg_catalog.pg_class table_relation
    ON table_relation.oid = constraint_state.conrelid
  JOIN pg_catalog.pg_namespace table_namespace
    ON table_namespace.oid = table_relation.relnamespace
  WHERE table_namespace.nspname = 'public'
    AND table_relation.relname = $1
    AND constraint_state.conname = ANY(string_to_array($2, ','))
`;

/** Every constraint still NOT VALID, in declaration order. */
const readPendingConstraints = async (
  connection: ProvisionBackfillSession,
): Promise<string[]> => {
  const constraintNames = provisionCitationCheckNames();
  if (constraintNames.length === 0) {
    return panic(`Backfill step ${REPAIR_NAME}: no owned CHECK constraints`);
  }
  const rows = await connection.query(READ_COMPLETION_SQL, [
    TABLE_NAME,
    constraintNames.join(","),
  ]);
  const states = new Map<string, boolean>();
  for (const row of rows) {
    if (
      !isRecord(row) ||
      typeof row["name"] !== "string" ||
      typeof row["isValidated"] !== "boolean"
    ) {
      return panic(
        `Backfill step ${REPAIR_NAME}: constraint state has an invalid shape`,
      );
    }
    states.set(row["name"], row["isValidated"]);
  }
  return constraintNames.filter((constraintName) => {
    const isValidated = states.get(constraintName);
    if (isValidated === undefined) {
      return panic(
        `Backfill step ${REPAIR_NAME}: constraint ${constraintName} is missing`,
      );
    }
    return !isValidated;
  });
};

const validateOne = async (
  connection: ProvisionBackfillSession,
  constraintName: string,
): Promise<ProvisionBackfillUnit> =>
  await inBackfillTransaction(
    connection,
    {
      lockTimeout: VALIDATE_LOCK_TIMEOUT_MS,
      statementTimeout: VALIDATE_STATEMENT_TIMEOUT_MS,
    },
    async () => {
      await connection.execute(
        `ALTER TABLE public."${TABLE_NAME}" VALIDATE CONSTRAINT "${constraintName}"`,
      );
    },
  );

type CitationCheckStepOptions = {
  /** The checks a violating row kept from validating, in this process. */
  setAside?: Set<string>;
  report?: (event: { constraintName: string; tableName: string }) => void;
};

const reportViolatedCheck = (event: {
  constraintName: string;
  tableName: string;
}) => {
  logger.error("case_law.provision_check_violated", {
    "caseLawProvisionCheck.constraint": event.constraintName,
    "caseLawProvisionCheck.table": event.tableName,
  });
};

export const createProvisionCitationCheckStep = ({
  setAside = new Set<string>(),
  report = reportViolatedCheck,
}: CitationCheckStepOptions = {}): ProvisionBackfillStep => ({
  name: REPAIR_NAME,
  budget: PROVISION_BACKFILL_BUDGET.WHOLE_RUN,
  readCompletion: async (connection) => {
    const pending = await readPendingConstraints(connection);
    if (pending.length === 0) {
      return { type: "complete" };
    }
    const next = pending.find((name) => !setAside.has(name));
    const aside = pending.filter((name) => setAside.has(name));
    return {
      type: "incomplete",
      reason: [
        ...(next === undefined ? [] : [`constraint ${next} is not validated`]),
        ...(aside.length === 0
          ? []
          : [`rows violate ${aside.join(", ")}, set aside until a restart`]),
      ].join("; "),
    } satisfies ProvisionBackfillCompletion;
  },
  // Validates the first pending CHECK not set aside: one full-table scan.
  advance: async (connection) => {
    const next = (await readPendingConstraints(connection)).find(
      (name) => !setAside.has(name),
    );
    if (next === undefined) {
      return Result.ok(undefined);
    }
    const unit = await validateOne(connection, next);
    if (
      unit.isErr() &&
      getPgErrorCode(unit.error) === PG_ERROR.CHECK_VIOLATION
    ) {
      setAside.add(next);
      report({ constraintName: next, tableName: TABLE_NAME });
      return Result.ok(undefined);
    }
    return unit;
  },
});

/** The step the scheduler runs; its set-aside record lives as long as the process. */
export const PROVISION_CITATION_CHECK_STEP = createProvisionCitationCheckStep();
