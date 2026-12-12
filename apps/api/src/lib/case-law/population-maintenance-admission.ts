import { panic, Result } from "better-result";

import type { Signal, Verdict } from "@stll/db-load-gate/health";

import { warnIndicatorFailure } from "@/api/db/indicator-query";
import type {
  IndicatorQuery,
  IndicatorWarningReporter,
} from "@/api/db/indicator-query";
import { getPgErrorCode } from "@/api/lib/pg-error";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { isRecord } from "@/api/lib/type-guards";

import {
  CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER,
  CASE_LAW_POPULATION_SEED_REPAIR_NAME,
} from "./population-count-limits";

/**
 * The only worker that lowers the backlog this gate reads: the fold job,
 * which every API release's scheduler runs each minute. Due for five of
 * those minutes with no lease, while a scheduler starts other runs, means
 * that scheduler does not claim it: a run ends within its 45 s budget and
 * its continuation is due at once.
 */
export const POPULATION_BACKLOG_OWNER = {
  schedulerJob: SCHEDULER_BACKFILL_IDS.populationCounts,
  staleAfterMs: 5 * 60_000,
} as const;

type PopulationMaintenanceAdmissionOptions = {
  query: IndicatorQuery;
  warn?: IndicatorWarningReporter | undefined;
  tableName: string;
  tableContention?: "write" | "shared-read" | undefined;
  name?: string;
  clock: () => number;
  verdict: Verdict;
};

/** Maintenance yields to the fold owner; ordinary ingestion never uses this gate. */
export const admitCaseLawPopulationMaintenance = async ({
  query,
  warn,
  tableName,
  tableContention = "write",
  name,
  clock,
  verdict,
}: PopulationMaintenanceAdmissionOptions): Promise<Verdict> => {
  if (
    tableName !== "case_law_decisions" ||
    tableContention === "shared-read" ||
    name === CASE_LAW_POPULATION_SEED_REPAIR_NAME
  ) {
    return verdict;
  }
  const reading = await Result.tryPromise(async () => {
    const installed = (
      await query(
        `SELECT to_regclass('public.case_law_population_deltas') IS NOT NULL AS installed,
          to_regclass('public.case_law_calendar_deltas') IS NOT NULL AS calendar,
          to_regprocedure('public.case_law_population_maintenance_backlog(integer)') IS NOT NULL AS bounded`,
      )
    ).at(0);
    if (!isRecord(installed) || typeof installed["installed"] !== "boolean") {
      return null;
    }
    // Earlier migrations can run repairs before the expand-only owner exists.
    if (!installed["installed"]) {
      return { type: "not_installed" } as const;
    }
    if (
      typeof installed["calendar"] !== "boolean" ||
      typeof installed["bounded"] !== "boolean"
    ) {
      return null;
    }
    // Only owner-run migration repairs need direct reads between table and function installation.
    const row = (
      await query(
        installed["bounded"]
          ? "SELECT public.case_law_population_maintenance_backlog($1::integer) AS pending"
          : `SELECT least(greatest(
            (SELECT coalesce(max(id) - min(id) + 1, 0) FROM public.case_law_population_deltas),
            ${
              installed["calendar"]
                ? "(SELECT coalesce(max(id) - min(id) + 1, 0) FROM public.case_law_calendar_deltas)"
                : "0"
            }
          ), $1::bigint)::integer AS pending`,
        [CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER + 1],
      )
    ).at(0);
    if (
      !isRecord(row) ||
      typeof row["pending"] !== "number" ||
      !Number.isInteger(row["pending"]) ||
      row["pending"] < 0 ||
      row["pending"] > CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER + 1
    ) {
      return null;
    }
    return { type: "measured", pending: row["pending"] } as const;
  });
  const signal: Signal = {
    indicator: "population_backlog",
    kind: "unknown",
    value: null,
    threshold: CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER,
    observedAt: new Date(clock()).toISOString(),
    reason: "Population backlog could not be read; maintenance held",
  };
  if (Result.isOk(reading) && reading.value !== null) {
    switch (reading.value.type) {
      case "not_installed":
        signal.kind = "not_configured";
        signal.reason = "Population owner is not installed yet";
        break;
      case "measured":
        signal.value = reading.value.pending;
        signal.kind =
          reading.value.pending > CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER
            ? "stop"
            : "normal";
        signal.reason =
          signal.kind === "stop"
            ? `Population backlog exceeds maintenance high water; maintenance held until scheduler job ${POPULATION_BACKLOG_OWNER.schedulerJob} folds it`
            : "Population backlog is within maintenance high water; maintenance admitted";
        break;
      default:
        reading.value satisfies never;
        return panic("Invalid population maintenance reading");
    }
  } else {
    const sqlState = Result.isError(reading)
      ? getPgErrorCode(reading.error)
      : undefined;
    warnIndicatorFailure({
      failureCause: "population_backlog_unread",
      now: clock(),
      ...(sqlState === undefined ? {} : { sqlState }),
      warn,
    });
  }
  // Injected verdicts can have no signals: retain their severity explicitly.
  let kind = verdict.kind;
  if (signal.kind === "stop" || verdict.kind === "stop") {
    kind = "stop";
  } else if (signal.kind === "unknown") {
    kind = "unknown";
  }
  return { kind, signals: [...verdict.signals, signal] };
};
