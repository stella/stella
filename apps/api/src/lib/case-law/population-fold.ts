import { panic } from "better-result";
import { type SQL, sql } from "drizzle-orm";

import {
  CASE_LAW_POPULATION_FOLD_BATCH_LIMIT,
  CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER,
} from "@/api/lib/case-law/population-count-limits";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  recordSystemAudit,
  type SystemAuditEvent,
} from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

type FoldSubject =
  SystemAuditEvent<"system:case-law-population-fold">["subject"];

type FoldTransaction = { execute: (query: SQL) => PromiseLike<unknown> };

export const foldCaseLawPopulationStep = async (
  tx: FoldTransaction,
  { size, subject }: { size: number; subject: FoldSubject },
) => {
  // The calendar queue is folded beside the population queue, by
  // its own lock, in the same bounded transaction.
  const row = executedRows(
    await tx.execute(sql`
      SELECT population.folded AS population,
        calendar.folded AS calendar,
        population.done AND calendar.done AS done,
        calendar.busy AS busy
      FROM public.fold_case_law_population_counts(${size}) population,
        public.fold_case_law_calendar_counts(${size}) calendar
    `),
  ).find(isRecord);
  if (
    !row ||
    typeof row["population"] !== "number" ||
    typeof row["calendar"] !== "number" ||
    typeof row["done"] !== "boolean" ||
    typeof row["busy"] !== "boolean"
  ) {
    return panic("Invalid case-law population fold result");
  }
  await recordSystemAudit(tx, "system:case-law-population-fold", {
    subject,
    counts: {
      deltas: row["population"],
      calendarDeltas: row["calendar"],
    },
  });

  return {
    population: row["population"],
    calendar: row["calendar"],
    done: row["done"],
    busy: row["busy"],
  };
};

export const CASE_LAW_POPULATION_FOLD_STEPS_PER_CHUNK = Math.ceil(
  CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER /
    CASE_LAW_POPULATION_FOLD_BATCH_LIMIT,
);

export type PopulationFoldSummary = {
  outcome: "done" | "contended" | "bounded";
  deltas: number;
  calendarDeltas: number;
  steps: number;
};

type AfterChunkOptions = {
  rootDb: {
    transaction: <T>(work: (tx: FoldTransaction) => Promise<T>) => Promise<T>;
  };
  subject: FoldSubject;
  signal: AbortSignal;
};

export const foldCaseLawPopulationAfterChunk = async ({
  rootDb,
  subject,
  signal,
}: AfterChunkOptions): Promise<PopulationFoldSummary> => {
  let deltas = 0;
  let calendarDeltas = 0;
  let steps = 0;
  while (steps < CASE_LAW_POPULATION_FOLD_STEPS_PER_CHUNK) {
    signal.throwIfAborted();
    // db-await-in-loop: release both locks and check progress before the next batch.
    const step = await withAggregateTransaction(
      rootDb,
      async (tx) =>
        await foldCaseLawPopulationStep(tx, {
          size: CASE_LAW_POPULATION_FOLD_BATCH_LIMIT,
          subject,
        }),
    );
    steps += 1;
    deltas += step.population;
    calendarDeltas += step.calendar;
    if (step.done) {
      return { outcome: "done", deltas, calendarDeltas, steps };
    }
    if (step.population + step.calendar === 0) {
      return { outcome: "contended", deltas, calendarDeltas, steps };
    }
  }
  return { outcome: "bounded", deltas, calendarDeltas, steps };
};
