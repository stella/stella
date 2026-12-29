import { panic } from "better-result";
import { and, count, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions as decisions,
  caseLawRereadItems as items,
  caseLawRereadRuns as runs,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockRereadRunTx } from "@/api/lib/db/aggregate-lock";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";

import {
  checkRereadLimit,
  mirrorCapacity,
  replayOff,
  rereadRefusal,
  settleRereadItemTx,
} from "./reread-store";

type Run = typeof runs.$inferSelect;
type RunId = Run["id"];
type Attempt = Pick<typeof items.$inferSelect, "runId" | "seq" | "attempts">;
const technical = "technical";

type Ending =
  { to: "completed" | "paused" } | { to: "stopped"; reason: string };

async function finish(tx: Transaction, id: RunId, ending: Ending) {
  const result = await transition({
    tx,
    spec: TRANSITIONS.caseLawRereadRuns,
    id,
    options: {
      from: ending.to === "stopped" ? ["active", "paused"] : ["active"],
      to: ending.to,
      set: { stopReason: ending.to === "stopped" ? ending.reason : null },
    },
    recordTransitionAuditEvent: async () => {
      // audit: skip — internal public corpus run state
    },
  });
  if (result.type !== "transitioned") {
    tx.rollback();
  }
  return ending.to === "stopped" ? (1 as const) : (0 as const);
}

/** Ends a run for good, whether it is working or paused at its cap. */
export async function stopReread(tx: Transaction, id: RunId, reason: string) {
  const status = (await lockRereadRunTx(tx, id))?.status;
  if (status === "active" || status === "paused") {
    await finish(tx, id, { to: "stopped", reason });
  }
}

// Called under the run lock, once per abandoned or failed attempt.
async function release(
  tx: Transaction,
  run: Run,
  { seq, attempts }: Attempt,
  busy: boolean,
) {
  // audit: skip — internal public corpus retry accounting
  const runId = run.id;
  const technicalStreak = run.technicalStreak + 1;
  if (!busy) {
    const counters = replayWrite(runs, { technicalStreak });
    await tx
      .update(runs)
      .set(counters.set)
      .where(and(counters.setWhere, eq(runs.id, runId)));
  }
  if (!busy && attempts >= 3) {
    if (
      !(await settleRereadItemTx(tx, {
        runId,
        seq,
        outcome: { state: "refused", refusalReason: technical },
      }))
    ) {
      tx.rollback();
    }
  } else {
    const change = replayWrite(items, {
      leaseUntil: null,
      attempts: busy ? attempts - 1 : attempts,
    });
    await tx
      .update(items)
      .set(change.set)
      .where(and(change.setWhere, eq(items.runId, runId), eq(items.seq, seq)));
  }
  if (!busy && technicalStreak >= 3) {
    await finish(tx, runId, { to: "stopped", reason: technical });
  }
}

export async function releaseReread(
  tx: Transaction,
  item: Attempt & { leaseUntil: Date },
  busy: boolean,
) {
  const run = await lockRereadRunTx(tx, item.runId);
  if (run?.status !== "active") {
    return;
  }
  const [held] = await tx
    .select({ seq: items.seq })
    .from(items)
    .where(
      and(
        eq(items.runId, item.runId),
        eq(items.seq, item.seq),
        eq(items.attempts, item.attempts),
        eq(items.leaseUntil, item.leaseUntil),
        sql`${items.leaseUntil}>clock_timestamp()`,
      ),
    );
  if (held) {
    await release(tx, run, item, busy);
  }
}

export async function rereadEnding(
  tx: Transaction,
  run: Run,
  parserVersion: number,
): Promise<Ending | null> {
  if (run.parserVersion !== parserVersion) {
    return { to: "stopped", reason: "reader_version" };
  }
  const { settledCount, id } = run;
  if (settledCount >= 3) {
    const recent = await tx
      .select({
        state: items.state,
        open: sql<boolean>`case when ${items.settleNo} > ${settledCount - 3} then exists(select 1 from ${decisions} where ${decisions.id}=${items.decisionId} and ${decisions.corpusMirrorStatus} <> 'settled') else false end`,
      })
      .from(items)
      .where(and(eq(items.runId, id), isNotNull(items.settleNo)))
      .orderBy(desc(items.settleNo))
      .limit(settledCount >= 100 ? 100 : 3);
    if (recent.slice(0, 3).every((row) => row.state === "done" && row.open)) {
      return { to: "stopped", reason: "mirrors" };
    }
    if (
      recent.length === 100 &&
      recent.filter((row) => row.state === "refused").length > 10
    ) {
      return { to: "stopped", reason: "refusals" };
    }
  }
  if (settledCount === run.listedCount) {
    return { to: "completed" };
  }
  if (settledCount === (run.stopAfter ?? run.listedCount)) {
    return { to: "paused" };
  }
  return null;
}

export async function claimNext(
  db: ScopedDb,
  runId: RunId,
  parserVersion: number,
) {
  return await db(async (tx) => {
    // audit: skip — internal public corpus claim bookkeeping
    const run = await lockRereadRunTx(tx, runId);
    if (!run?.sealedAt) {
      return panic("Unknown run");
    }
    const limit = run.stopAfter ?? run.listedCount;
    checkRereadLimit(limit);
    if (run.status !== "active") {
      return run.status === "stopped" ? (1 as const) : (0 as const);
    }
    if (!(await replayOff(tx, run.sourceId))) {
      return 1 as const;
    }
    const capacity = await mirrorCapacity(tx, run.sourceId);
    if (capacity === "full") {
      return await finish(tx, runId, { to: "stopped", reason: "mirrors" });
    }
    if (capacity === "leased") {
      return 75 as const;
    }
    const ending = await rereadEnding(tx, run, parserVersion);
    if (ending) {
      return await finish(tx, runId, ending);
    }
    const listed = eq(items.runId, runId);
    const [expired] = await tx
      .select({ runId: items.runId, seq: items.seq, attempts: items.attempts })
      .from(items)
      .where(and(listed, sql`${items.leaseUntil}<=statement_timestamp()`))
      .orderBy(items.leaseUntil)
      .limit(1);
    if (expired) {
      await release(tx, run, expired, false);
      return "retry" as const;
    }
    // Count even leases expiring between these statements until their failure is recorded.
    const [leases] = await tx
      .select({ n: count() })
      .from(items)
      .where(and(listed, isNotNull(items.leaseUntil)));
    if (run.settledCount + (leases ?? panic("Missing count")).n >= limit) {
      return 75 as const;
    }
    const available = and(
      listed,
      sql`${items.state}='pending'`,
      isNull(items.leaseUntil),
    );
    const head = tx
      .select({ seq: items.seq })
      .from(items)
      .where(available)
      .orderBy(items.seq)
      .limit(1);
    const change = replayWrite(items, {
      attempts: sql`${items.attempts}+1`,
      leaseUntil: sql`date_trunc('milliseconds',clock_timestamp())+interval '2 minutes'`,
    });
    const [item] = await tx
      .update(items)
      .set(change.set)
      .where(and(change.setWhere, available, eq(items.seq, head)))
      .returning({
        seq: items.seq,
        decisionId: items.decisionId,
        leaseUntil: items.leaseUntil,
        attempts: items.attempts,
        inputDigest: items.inputDigest,
        outputDigest: items.outputDigest,
      });
    if (item?.leaseUntil) {
      const [row] = await tx
        .select({ reason: rereadRefusal })
        .from(decisions)
        .where(eq(decisions.id, item.decisionId));
      if (row?.reason) {
        if (
          !(await settleRereadItemTx(tx, {
            runId,
            seq: item.seq,
            leaseUntil: item.leaseUntil,
            outcome: { state: "refused", refusalReason: row.reason },
          }))
        ) {
          tx.rollback();
        }
        return "retry" as const;
      }
    }
    return item?.leaseUntil
      ? {
          ...item,
          runId,
          leaseUntil: item.leaseUntil,
          settled: run.settledCount,
        }
      : (75 as const);
  });
}
