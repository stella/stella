import { panic, Result } from "better-result";
import { and, count, eq, gt, sql } from "drizzle-orm";
import * as v from "valibot";

import { PARSER_VERSIONS } from "@stll/case-law-ingestion-core/case-law-consts";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions as decisions,
  caseLawRereadItems as items,
  caseLawRereadRuns as runs,
  caseLawSources as sources,
  systemAuditRuns as audits,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { REREAD_CHANGES } from "@/api/lib/case-law/reread-gate";
import {
  claimNext,
  releaseReread,
  rereadEnding,
  stopReread,
} from "@/api/lib/case-law/reread-ledger";
import {
  checkRereadLimit,
  createSealedRereadRunTx,
  rereadRefusal,
} from "@/api/lib/case-law/reread-store";
import { jsonbParameter } from "@/api/lib/db/incoming-rows";

import { czNsAdapter } from "./adapters/cz-ns";
import {
  AUDIT_ACTOR,
  type Phase,
  receipt,
  replacementProof,
} from "./reread-proof";
import { restoreDecision } from "./reread-restore";
import {
  applyReread,
  prepareReread,
  readPrior,
  type RereadContext,
} from "./reread-run";

const version = PARSER_VERSIONS[czNsAdapter.key];
const refuse = () => panic("Offline reread");
export const offlineGate = {
  createPublisherRequestSlot: refuse,
  openPublisherConnection: refuse,
  publisherGateReserves: () => true,
};

export async function listHistory({ sourceId, scopedDb }: RereadContext) {
  return await scopedDb(async (tx) => {
    const [history] = await tx
      .select({
        changedLast30Days: sql<number>`count(distinct ${items.decisionId})::int`,
        blocked: sql<
          string | null
        >`max(${runs.status}) filter(where ${runs.status} in ('active','paused'))`,
      })
      .from(runs)
      .leftJoin(
        items,
        sql`${items.runId}=${runs.id} and ${items.state}='done' and ${items.completedAt}>=now()-interval '30 days'`,
      )
      .where(eq(runs.sourceId, sourceId));
    return history ?? panic("Missing run history");
  });
}
type RunId = SafeId<"caseLawRereadRun">;
type ListOptions = {
  decisionIds: SafeId<"caseLawDecision">[];
  stopAfter: number;
  apply: boolean;
  signal?: AbortSignal;
  progress?: (item: unknown) => void;
};
export async function createList(
  ctx: RereadContext,
  { decisionIds, stopAfter, apply, signal, progress }: ListOptions,
) {
  const { sourceId, scopedDb } = ctx;
  checkRereadLimit(decisionIds.length, stopAfter);
  const counts = new Map<string, number>();
  const entries: Parameters<
    typeof createSealedRereadRunTx
  >[1]["entries"][number][] = [];
  for (const id of new Set(decisionIds)) {
    signal?.throwIfAborted();
    // db-await-in-loop: every plan needs the stored original, read one at a time to bound memory
    const plan = await prepareReread({ ...ctx, signal }, id);
    let reason = "eligible";
    if (typeof plan === "string") {
      reason = plan;
    } else if (plan.gate.type === "refuse") {
      reason = plan.gate.reason;
    } else if (plan.gate.type === "unchanged") {
      reason = "unchanged";
    } else {
      entries.push({
        decisionId: id,
        inputDigest: plan.inputDigest,
        outputDigest: plan.outputDigest,
      });
    }
    if (!apply) {
      progress?.({
        id,
        status:
          reason === "eligible" || reason === "unchanged" ? reason : "refused",
        reason,
        diffClasses: typeof plan === "string" ? [] : plan.diffClasses,
      });
    }
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  signal?.throwIfAborted();
  const preview = Object.fromEntries(counts);
  if (!apply || !entries.length) {
    return preview;
  }
  return await scopedDb(async (tx) => {
    const sealed = await createSealedRereadRunTx(tx, {
      sourceId,
      entries,
      parserVersion: version,
      stopAfter,
    });
    signal?.throwIfAborted();
    return { ...preview, ...sealed };
  });
}

export async function sourceForList(db: ScopedDb, runId?: RunId) {
  const source = eq(sources.adapterKey, czNsAdapter.key);
  const filter = runId
    ? sql`exists(select 1 from ${runs} where ${runs.id}=${runId} and ${runs.sourceId}=${sources.id} and ${runs.sealedAt} is not null)`
    : undefined;
  const [row] = await db(
    async (tx) =>
      await tx
        .select({ id: sources.id })
        .from(sources)
        .where(and(source, filter))
        .limit(1),
  );
  return row?.id ?? panic("Unknown source or run");
}

type Controls = {
  maintenance: ScopedDb;
  progress?: (value: unknown) => void;
  signal: AbortSignal;
  admitted: () => Promise<boolean>;
  clock: () => number;
  wait: () => Promise<void>;
};
export async function runList(
  ctx: RereadContext,
  runId: RunId,
  { signal, admitted, clock, wait, maintenance, progress }: Controls,
) {
  let denied: number | undefined;
  let errors = 0;
  let reason = "signal";
  let code = 75;
  const step = async () => {
    if (!(await admitted())) {
      denied ??= clock();
      if (clock() - denied > 600_000) {
        return "load";
      }
      await wait();
      return "retry";
    }
    if (signal.aborted) {
      return "signal";
    }
    denied = undefined;
    const item = await claimNext(maintenance, runId, version);
    if (typeof item !== "object") {
      return item;
    }
    if (item.settled && item.settled % 25 === 0) {
      progress?.({ settled: item.settled });
    }
    const attempt = await Result.tryPromise(
      async () => await applyReread(ctx, item),
    );
    if (attempt.isOk() && attempt.value === "finished") {
      return "retry";
    }
    const busy = attempt.isOk() && attempt.value === "busy";
    await maintenance(async (tx) => await releaseReread(tx, item, busy));
    return busy ? "source_busy" : "retry";
  };
  while (!signal.aborted) {
    const result = await Result.tryPromise(step);

    if (result.isErr()) {
      if (++errors < 3) {
        await wait();
        continue;
      }
      code = 1;
      reason = "technical";
      break;
    }
    errors = 0;
    if (result.value === "retry") {
      continue;
    }
    if (typeof result.value === "number") {
      code = result.value;
      reason = "leased";
    } else {
      reason = result.value;
    }
    break;
  }
  if (errors === 3) {
    await maintenance(async (tx) => await stopReread(tx, runId, "technical"));
  }
  const summary = await reportList(maintenance, runId, false);
  if (summary.changedAfterWrite && code === 0) {
    progress?.({ ...summary, reason: "changed_after_write" });
    return 1;
  }
  const completion = summary.status === "paused" ? "cap" : summary.status;
  const mirrorReason = summary.aliasMirrors ? "alias" : "mirrors";
  const finalReason = summary.stopReason ?? (code === 0 ? completion : reason);
  progress?.({
    ...summary,
    reason: summary.openMirrors && code === 0 ? mirrorReason : finalReason,
  });
  if (summary.status === "stopped") {
    return 1;
  }
  return summary.openMirrors && code === 0 ? 75 : code;
}

/** Ends a run so that its source can take a new list; without `apply`, reports. */
export async function stopList(
  { maintenance }: Pick<Controls, "maintenance">,
  runId: RunId,
  apply: boolean,
) {
  if (apply) {
    await maintenance(async (tx) => await stopReread(tx, runId, "operator"));
  }
  return await reportList(maintenance, runId, false);
}

const restoration = (runId: RunId) =>
  and(
    eq(audits.id, receipt(runId, items.decisionId, "restored")),
    eq(audits.actor, AUDIT_ACTOR),
  );
export async function reportList(db: ScopedDb, runId: RunId, ids: boolean) {
  const proof = (phase: Phase) =>
    sql`(select ${audits.subject} from ${audits}
      where ${audits.id}=${receipt(runId, items.decisionId, phase)} and ${audits.actor}=${AUDIT_ACTOR})`;
  const report = await db(async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (!run) {
      return panic("Missing run");
    }
    const rows = await tx
      .select({
        state: items.state,
        reason: items.refusalReason,
        n: count(),
        attempts: sql<number>`sum(${items.attempts})::int`,
        leases: sql<number>`count(*) filter(where ${items.leaseUntil}>statement_timestamp())::int`,
        drift: sql<number>`count(*) filter(where ${items.state}='done' and not exists(
          select from ${decisions}
          where ${decisions.id}=${items.decisionId} and (${decisions.corpusMirrorStatus}<>'settled'
            or coalesce(${proof("restored")}, ${proof("written")})=${runId}::text || '/' || ${replacementProof.writtenDigest})))::int`,
        restoredLinksRebuilt: sql<number>`coalesce(sum((${audits.counts}->>'restoredLinksRebuilt')::int),0)::int`,
        removedLinks: sql<number>`coalesce(sum((${audits.counts}->>'removedLinks')::int),0)::int`,
        writtenLinks: sql<number>`coalesce(sum((${audits.counts}->>'writtenLinks')::int),0)::int`,
        removedReviews: sql<number>`coalesce(sum((${audits.counts}->>'removedReviews')::int),0)::int`,
        writtenReviews: sql<number>`coalesce(sum((${audits.counts}->>'writtenReviews')::int),0)::int`,
        aliasMirrors: sql<number>`count(*) filter(where ${items.state}='done' and exists(select from ${decisions} where ${decisions.id}=${items.decisionId} and ${decisions.corpusMirrorStatus}<>'settled' and ${rereadRefusal}='alias'))::int`,
        mirrors: sql<number>`count(*) filter(where ${items.state}='done' and exists(select 1 from ${decisions} where ${decisions.id}=${items.decisionId} and ${decisions.corpusMirrorStatus}<>'settled'))::int`,
        ...(ids
          ? {
              diffClasses:
                sql`jsonb_object_agg(${items.decisionId}, case when pg_input_is_valid(${items.outputDigest}, 'jsonb') then ${items.outputDigest}::text::jsonb->'diffClasses' end)`.mapWith(
                  (value: unknown) =>
                    v.parse(
                      v.record(
                        v.string(),
                        v.fallback(
                          v.array(
                            v.fallback(
                              v.picklist([...REREAD_CHANGES, "unknown"]),
                              "unknown" as const,
                            ),
                          ),
                          ["unknown" as const],
                        ),
                      ),
                      value,
                    ),
                ),
              ids: sql<
                string[]
              >`array_agg(${items.decisionId} order by ${items.seq})`,
            }
          : {}),
      })
      .from(items)
      .leftJoin(audits, restoration(runId))
      .where(eq(items.runId, runId))
      .groupBy(items.state, items.refusalReason);
    const preview = async () => {
      if (run.status !== "active") {
        return { action: "none", status: run.status };
      }
      const ending = await rereadEnding(tx, run, version);
      if (ending) {
        return { action: "finish", ...ending };
      }
      return {
        action: "process",
        atMost:
          Math.min(run.stopAfter ?? run.listedCount, run.listedCount) -
          run.settledCount,
      };
    };
    return { run, rows, preview: ids ? await preview() : undefined };
  });
  const { run, rows } = report;
  const counts = new Map(rows.map((row) => [row.state, row.n]));
  return {
    ...(report.preview ? { preview: report.preview } : {}),
    status: run.status,
    cap: run.stopAfter,
    stopReason: run.stopReason,
    attempts: rows.reduce((n, r) => n + r.attempts, 0),
    openLeases: rows.reduce((n, r) => n + r.leases, 0),
    restoredLinksRebuilt: rows.reduce((n, r) => n + r.restoredLinksRebuilt, 0),
    removedLinks: rows.reduce((n, r) => n + r.removedLinks, 0),
    writtenLinks: rows.reduce((n, r) => n + r.writtenLinks, 0),
    removedReviews: rows.reduce((n, r) => n + r.removedReviews, 0),
    writtenReviews: rows.reduce((n, r) => n + r.writtenReviews, 0),
    aliasMirrors: rows.reduce((n, r) => n + r.aliasMirrors, 0),
    openMirrors: rows.reduce((n, r) => n + r.mirrors, 0),
    listed: rows.reduce((total, row) => total + row.n, 0),
    changedAfterWrite: rows.reduce((n, r) => n + r.drift, 0),
    changed: counts.get("done") ?? 0,
    pending: counts.get("pending") ?? 0,
    moved: counts.get("moved") ?? 0,
    unchanged: counts.get("unchanged") ?? 0,
    refused: Object.fromEntries(
      rows
        .filter((row) => row.state === "refused")
        .map((row) => [row.reason ?? panic("Missing refusal reason"), row.n]),
    ),
    ...(ids ? { groups: rows } : {}),
  };
}

export async function* restoreCheck(
  ctx: RereadContext,
  runId: RunId,
  signal?: AbortSignal,
) {
  for await (const row of savedItems(ctx, runId, signal)) {
    const { id, until, readable, counts } = row;
    if (!row.reason && counts?.["restoredLinksRebuilt"] === 1) {
      yield {
        id,
        until,
        readable,
        reason: "restored_links_rebuilt",
        removedLinks: counts["removedLinks"],
        writtenLinks: counts["writtenLinks"],
        removedReviews: counts["removedReviews"],
        writtenReviews: counts["writtenReviews"],
      };
      continue;
    }
    // db-await-in-loop: Each decision needs its own restore transaction and independent outcome.
    const result = await restoreDecision(ctx, {
      ...row,
      decisionId: id,
      runId,
      apply: false,
    });
    yield {
      id,
      until,
      readable,
      ...(typeof result === "string" ? { reason: result } : result),
    };
  }
}
async function* savedItems(
  ctx: RereadContext,
  runId: RunId,
  signal?: AbortSignal,
  selected?: IterableIterator<number>,
) {
  let after = 0;
  for (;;) {
    if (signal?.aborted) {
      return;
    }
    const cursor = after;
    const next = selected?.next();
    if (next?.done) {
      return;
    }
    // db-await-in-loop: a cursor walk over an unbounded run, one row per step
    const [row] = await ctx.scopedDb(
      async (tx) =>
        await tx
          .select({
            counts: audits.counts,
            refusal: rereadRefusal,
            seq: items.seq,
            id: items.decisionId,
            prior: items.priorSnapshot,
            reason: items.priorClearReason,
            until: items.priorExpiresAt,
            live: sql<boolean>`${items.priorExpiresAt}>now()`,
          })
          .from(items)
          .leftJoin(audits, restoration(runId))
          .leftJoin(decisions, eq(decisions.id, items.decisionId))
          .where(
            and(
              eq(items.runId, runId),
              next ? eq(items.seq, next.value) : gt(items.seq, cursor),
              eq(items.state, "done"),
            ),
          )
          .orderBy(items.seq)
          .limit(1),
    );
    if (!row) {
      return;
    }
    after = row.seq;
    const { prior, id, until } = row;
    const check = await Result.tryPromise(async () => {
      if (
        row.refusal ||
        !prior ||
        !row.live ||
        !v.is(v.object({ id: v.literal(id) }), JSON.parse(prior.decisionState))
      ) {
        return null;
      }
      return (await readPrior({ ...ctx, signal }, id, prior))?.prior;
    });
    yield {
      id,
      until,
      prior: row.refusal ? null : prior,
      counts: row.counts,
      reason: row.refusal ?? row.reason,
      payload: check.isOk() ? check.value : null,
      readable: check.isOk() ? !!check.value : "unknown",
    };
  }
}

export async function restoreList(
  ctx: RereadContext,
  runId: RunId,
  controls: Controls & {
    apply: boolean;
    selection?: ListOptions["decisionIds"] | undefined;
  },
) {
  const { signal, clock, progress, apply, selection } = controls;
  const selected = new Map<SafeId<"caseLawDecision">, number>();
  const window: boolean[] = [];
  let processed = 0;
  let errors = 0;
  let refused = 0;
  const stop = (reason: string, code: number) => {
    for (const id of selected.keys()) {
      progress?.({ id, reason: "not_processed" });
    }
    progress?.({ reason, processed, refused });
    return code;
  };
  if (selection) {
    // Resolve membership once, before a stop rule can cut the list short.
    const missing = new Set(selection);
    const members = await ctx.scopedDb(
      async (tx) =>
        await tx
          .select({ id: items.decisionId, seq: items.seq, state: items.state })
          .from(items)
          .where(
            and(
              eq(items.runId, runId),
              sql`${items.decisionId} in (select value::uuid from jsonb_array_elements_text(${jsonbParameter([...missing])}))`,
            ),
          )
          .orderBy(items.seq)
          .limit(missing.size),
    );
    for (const { id, seq, state } of members) {
      missing.delete(id);
      if (state === "done") {
        selected.set(id, seq);
      } else {
        progress?.({ id, reason: "not_changed" });
        refused++;
      }
    }
    for (const id of missing) {
      progress?.({ id, reason: "not_in_run" });
    }
    refused += missing.size;
    processed = refused;
  }
  for await (const row of savedItems(
    { ...ctx, scopedDb: controls.maintenance },
    runId,
    signal,
    selection ? selected.values() : undefined,
  )) {
    const start = clock();
    while (!signal.aborted && !(await controls.admitted())) {
      if (clock() - start > 600_000) {
        return stop("load", 75);
      }
      await controls.wait();
    }
    if (signal.aborted) {
      return stop("signal", 75);
    }
    selected.delete(row.id);
    const attempt = await Result.tryPromise(
      async () =>
        // db-await-in-loop: each decision is restored in its own transaction, in order, so a stop leaves a clear state
        await restoreDecision(
          { ...ctx, scopedDb: controls.maintenance },
          { ...row, decisionId: row.id, runId, apply },
        ),
    );
    const result = attempt.isOk() ? attempt.value : "technical";
    const outcome = typeof result === "string" ? { reason: result } : result;
    const { reason } = outcome;
    progress?.({ id: row.id, ...outcome });
    processed++;
    const rejected = ![
      "restored",
      "restored_links_rebuilt",
      "already_restored",
    ].includes(reason);
    if (rejected) {
      refused++;
    }
    window.push(rejected);
    if (window.length > 100) {
      window.shift();
    }
    if (window.length === 100 && window.filter(Boolean).length > 10) {
      return stop("refusals", 1);
    }
    errors = attempt.isErr() || row.readable === "unknown" ? errors + 1 : 0;
    if (errors === 3) {
      return stop("technical", 1);
    }
  }
  if (signal.aborted) {
    return stop("signal", 75);
  }
  return stop("completed", refused || !processed || selected.size ? 1 : 0);
}
