import { panic, Result } from "better-result";
import { desc, eq } from "drizzle-orm";

/**
 * Keeps the route proofs of a generation flip current: walks every route of
 * the generations a flip or a flip back would read, one census page at a
 * time (`advanceCorpusIndexRouteProof`), for as long as the run's budget
 * lasts.
 *
 * Which generations. By default, the one the operator names, the family's
 * serving generation, and the one the family's latest flip demoted while it
 * is still building (the keep window): the flip reads the candidate's proofs,
 * a flip back reads the demoted one's, and both read the serving one's role
 * from the registry. Before a flip that is the candidate and the serving
 * generation; after it, the same two, roles swapped, so one run spans the
 * flip. With `onlyRequested`, the named generation alone: the flip reads only
 * the candidate's proofs, so a run preparing one spends no page on another.
 *
 * Which routes. A proof starts the route's next pass at the instant it is
 * recorded (the store), and a proof's age counts from its pass's start. Run
 * for its budget, the runner keeps walking every route, so each route's
 * proof keeps being renewed. Run `untilCurrent`, it walks only the routes
 * whose proof is not current (judged by the store's reading on the database
 * clock, the predicate the flip reads), and gives a route proven current no
 * page while another is not: the run ends once every route is current, so a
 * page on a current route would only delay that. It reads the proofs again
 * after every proof it records, and once its last reading is
 * `CORPUS_INDEX_ROUTE_PROOF_REFRESH_MS` old after the next page or within
 * any wait, so a proof revoked or expired while it runs is walked again. A pass a current route leaves idle either proves
 * later or, too old to prove, is started over by the store
 * (`pass_too_old_to_prove`). A crash or a stop resumes from the cursor the
 * store holds.
 *
 * Selected routes and renewal. A run may name routes of the requested
 * generation (`selection`); it then proves that generation alone, walks only
 * those routes, refuses a name that is not a route of the generation (one its
 * manifest declares or, when that routes any country, one its states name)
 * before writing anything, and its `untilCurrent` ends once those routes are
 * current. A renewal with a bound of N hours runs before the first page
 * (`renewCorpusIndexRouteProofsTx`): a route whose proof's pass started less
 * than N hours ago is left alone, any other route's open pass is kept if it
 * started less than N hours ago and started over otherwise, so a rerun after
 * a renewal, whole or partial, converges instead of starting passes over
 * again. It never touches a route's proof: the flip keeps reading that proof,
 * current or not, until a new pass replaces it, and the run counts a renewed
 * route current only once a pass that started less than N hours before the
 * renewal proves it. A renewal the fence refuses past the patience stops the
 * run as `lock_unavailable` with nothing written.
 *
 * Never inside a flip. Every transaction of the runner joins the shared side
 * of the projection mutation fence first, with a short lock timeout; the
 * flip holds its exclusive side for its whole decision, so no page is read or
 * recorded while a flip decides, whoever runs it. A page refused that way
 * records nothing; the runner waits and tries again, and stops as
 * `lock_unavailable` once locks have stayed refused past its patience. The fence
 * comes before any other lock a runner transaction takes (the drift repairs
 * take it first too), so a runner transaction never waits on a lock the flip
 * holds while holding one the flip wants.
 *
 * Ranges. A pass is split into key ranges (the store), so one large route is
 * walked by several workers at once: a worker takes the next route round
 * robin, and in it the first range that is neither ended in the pass nor
 * walked by another worker of the run. The run learns a pass's ranges from
 * the pages that read it; until a pass's first page lays them out, only its
 * first range is walked. Two runs on one route may take the same range; the
 * slower page of it is `superseded`, never recorded twice.
 *
 * Page size. Each route keeps its own census page size, adapted to how long
 * its census reads take (`nextCorpusIndexRouteCensusPageSize`), unless the
 * caller fixes one.
 *
 * Paced by the caller's governor (`admit`), one unit per page and per repair,
 * and by a bounded number of pages in flight at once (`concurrency`): set it
 * to the process's engine search slots, since a page beyond them waits for a
 * slot inside its census's own timeout. Engine failures and
 * transient database failures back off per route; a route the manifest no
 * longer lets anyone walk, or whose index is missing or holds documents
 * PostgreSQL does not know, is set aside and named in the report.
 */
import { minOf } from "@stll/collections";

import {
  corpusIndexGenerationFlips,
  corpusIndexGenerations,
} from "@/api/db/schema";
import { setSharedLockTimeout } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  CORPUS_INDEX_ACTIVE_GENERATION_STATUSES,
  type CorpusFamily,
} from "@/api/lib/legal-search/corpus-generation-contract";
import type {
  CorpusIndexClient,
  CorpusIndexError,
} from "@/api/lib/legal-search/corpus-index-client";
import { lockCorpusIndexProjectionWriterTx } from "@/api/lib/legal-search/corpus-index-projection-revision";
import {
  advanceCorpusIndexRouteProof,
  type CorpusIndexRouteCensusPageSize,
  type CorpusIndexRouteProofAdmission,
  type CorpusIndexRouteProofAdvance,
  type CorpusIndexRouteProofPage,
  initialCorpusIndexRouteCensusPageSize,
  isCorpusIndexReadTimeout,
  logCorpusIndexRoutePassRestart,
  nextCorpusIndexRouteCensusPageSize,
} from "@/api/lib/legal-search/corpus-index-route-proof";
import { CORPUS_INDEX_ROUTE_PROOF_RANGES_MAX } from "@/api/lib/legal-search/corpus-index-route-proof-contract";
import {
  type CorpusIndexGenerationRouteProofs,
  type CorpusIndexRoute,
  type CorpusIndexRouteRenewal,
  readCorpusIndexRouteProofsTx,
  renewCorpusIndexRouteProofsTx,
} from "@/api/lib/legal-search/corpus-index-route-proof-store";
import { isLockWaitRefusal } from "@/api/lib/pg-error";
import type { IngestionTransactionRunner } from "@/api/lib/replay-safe-ingestion";

type Runner = IngestionTransactionRunner<Transaction>;

type ProofClient = Pick<
  CorpusIndexClient,
  "aggregate" | "readIndexIncarnation" | "search"
>;

/** How long a runner transaction waits for the fence or any other lock. */
const ROUTE_PROOF_RUNNER_LOCK_TIMEOUT_MS = 2000;

/** Consecutive failures of one route before the run stops on it. */
const MAX_CONSECUTIVE_FAILURES = 8;
/** Backoff after a route's failure: doubling from this, up to the cap. */
const FAILURE_BACKOFF_MS = 2000;
const FAILURE_BACKOFF_CAP_MS = 120_000;
/** How long a route whose index is missing or unknown waits to be read again. */
const RECHECK_MS = 5 * 60_000;
/** Routes a run walks, and registry rows a family holds: a handful each. */
const ROUTES_MAX = 64;
/** How long a worker with no route due waits before looking again. */
const IDLE_POLL_MS = 50;
/**
 * How old an `untilCurrent` run's reading of which routes are current may
 * grow before it reads the proofs again (after the next page, or ending a
 * wait).
 */
export const CORPUS_INDEX_ROUTE_PROOF_REFRESH_MS = 60_000;

/** Why a generation joined the run. */
type CorpusIndexProofRole = "requested" | "serving" | "kept";

type CorpusIndexProofGeneration = {
  family: CorpusFamily;
  generation: string;
  roles: CorpusIndexProofRole[];
};

/** Whether the database takes background work now, after waiting for it. */
type CorpusIndexRouteProofPace =
  { type: "start" } | { type: "braked"; waitedMs: number };

/**
 * The database-load brake of a proof run, read through `readDecision` at
 * most every `recheckMs` (a decision to start is trusted that long, so pages
 * in between pay no load read):
 *
 * - `pace`, before each page: waits until the database takes background
 *   work, or answers `braked` after `maxWaitMs` of waiting, and the run stops;
 * - `admit`, the governor every unit of a page goes through (the page, its
 *   repair): waits the same way, but a unit of a page already paced in is
 *   never abandoned, so after `maxWaitMs` it runs and the next `pace` stops
 *   the run.
 */
export const createCorpusIndexRouteProofBrake = ({
  readDecision,
  maxWaitMs,
  recheckMs,
  now,
  sleep,
}: {
  readDecision: () => Promise<"start" | "wait">;
  maxWaitMs: number;
  recheckMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}): {
  pace: () => Promise<CorpusIndexRouteProofPace>;
  admit: CorpusIndexRouteProofAdmission;
} => {
  const admitted = { until: Number.NEGATIVE_INFINITY };
  const pace = async (): Promise<CorpusIndexRouteProofPace> => {
    const startedAt = now();
    while (now() >= admitted.until) {
      const decision = await readDecision();
      if (decision === "start") {
        admitted.until = now() + recheckMs;
        return { type: "start" };
      }
      const waitedMs = now() - startedAt;
      if (waitedMs >= maxWaitMs) {
        return { type: "braked", waitedMs };
      }
      await sleep(Math.min(recheckMs, maxWaitMs - waitedMs));
    }
    return { type: "start" };
  };
  return {
    pace,
    admit: async (_unit, work) => {
      await pace();
      return await work();
    },
  };
};

type GenerationsRefusal = {
  type: "refused";
  generation: string;
  /** The requested generation's registry status; null when unregistered. */
  status: string | null;
};

/** Routes a run was asked to walk that the requested generation does not declare. */
type UnknownRoutesRefusal = {
  type: "unknown_routes";
  generation: string;
  unknown: string[];
  /** The routes the generation's registered manifest declares. */
  declared: string[];
};

/**
 * Which routes a run walks: every declared route of every proven generation,
 * or the named routes of the requested generation alone, optionally renewed
 * first (see the header).
 */
export type CorpusIndexRouteProofSelection =
  | { type: "every_route" }
  | {
      type: "routes";
      indexIds: readonly string[];
      /**
       * Renew each named route whose proof's pass started longer ago than
       * this many hours (`renewCorpusIndexRouteProofsTx`); null to only walk.
       */
      renewOlderThanHours: number | null;
    };

/**
 * The generations a run proves: the requested one (building or serving),
 * and unless `onlyRequested`, the family's serving generation and the
 * generation the family's latest flip demoted while it is still building.
 */
const readCorpusIndexProofGenerationsTx = async (
  tx: Transaction,
  { family, generation: requested }: Omit<CorpusIndexRoute, "indexId">,
  onlyRequested: boolean,
): Promise<
  | { type: "resolved"; generations: CorpusIndexProofGeneration[] }
  | GenerationsRefusal
> => {
  const registry = await readBounded(
    tx
      .select({
        generation: corpusIndexGenerations.generation,
        status: corpusIndexGenerations.status,
      })
      .from(corpusIndexGenerations)
      .where(eq(corpusIndexGenerations.family, family))
      .orderBy(corpusIndexGenerations.generation),
    ROUTES_MAX,
  );
  const active =
    registry.type === "overflow"
      ? panic(`More generations registered than a family holds: ${family}`)
      : registry.rows;
  const requestedRow = active.find(
    ({ generation }) => generation === requested,
  );
  if (requestedRow === undefined) {
    return { type: "refused", generation: requested, status: null };
  }
  if (
    !CORPUS_INDEX_ACTIVE_GENERATION_STATUSES.some(
      (status) => status === requestedRow.status,
    )
  ) {
    return {
      type: "refused",
      generation: requested,
      status: requestedRow.status,
    };
  }
  if (onlyRequested) {
    return {
      type: "resolved",
      generations: [{ family, generation: requested, roles: ["requested"] }],
    };
  }
  const latestFlip = (
    await tx
      .select({ from: corpusIndexGenerationFlips.fromGeneration })
      .from(corpusIndexGenerationFlips)
      .where(eq(corpusIndexGenerationFlips.family, family))
      .orderBy(desc(corpusIndexGenerationFlips.flippedAt))
      .limit(1)
  ).at(0);
  const kept = latestFlip?.from ?? null;
  const joined: { generation: string; role: CorpusIndexProofRole }[] = [
    { generation: requested, role: "requested" },
    ...active.flatMap(
      ({
        generation,
        status,
      }): { generation: string; role: CorpusIndexProofRole }[] => {
        if (status === "serving") {
          return [{ generation, role: "serving" as const }];
        }
        return generation === kept && status === "building"
          ? [{ generation, role: "kept" as const }]
          : [];
      },
    ),
  ];
  const names = [...new Set(joined.map(({ generation }) => generation))];
  return {
    type: "resolved",
    generations: names.map((generation) => ({
      family,
      generation,
      roles: joined
        .filter((entry) => entry.generation === generation)
        .map(({ role }) => role),
    })),
  };
};

/** Read every proven generation's proofs, in one transaction. */
const readProofsTx = async (
  tx: Transaction,
  generations: readonly CorpusIndexProofGeneration[],
): Promise<Map<string, CorpusIndexGenerationRouteProofs>> => {
  const read = new Map<string, CorpusIndexGenerationRouteProofs>();
  for (const target of generations) {
    // db-await-in-loop: one bounded read per generation, at most three
    read.set(target.generation, await readCorpusIndexRouteProofsTx(tx, target));
  }
  return read;
};

const allCurrent = (
  proofs: ReadonlyMap<string, CorpusIndexGenerationRouteProofs>,
): boolean =>
  proofs.size > 0 &&
  [...proofs.values()].every((proof) => proof.type === "all_current");

/** A route set aside for the rest of the run, or until it is read again. */
type SetAside =
  | { type: "refused"; refusal: string }
  | { type: "index_missing"; until: number }
  | { type: "unknown_documents"; documents: number; until: number };

/**
 * The ranges of a route's pass as the run last read them: the pass, how many
 * ranges it has (null until its first page lays them out), which ended.
 */
type RangeLayout = {
  passNumber: number;
  count: number | null;
  completed: Set<number>;
};

type CorpusIndexRouteProofRouteReport = {
  route: CorpusIndexRoute;
  /** Whether the run's latest reading of the proofs found this one current. */
  current: boolean;
  /**
   * When the run renewed the route, the earliest start of a proving pass the
   * renewal accepts (epoch microseconds, the renewal's instant less its
   * bound): only a proof whose pass started then or later counts as current
   * for the run. Null when the route was not renewed.
   */
  renewedFromUs: string | null;
  pages: number;
  proofs: number;
  repairs: number;
  failures: number;
  setAside: SetAside | null;
  /** A failed or refused page waits until this instant before the next. */
  backoffUntil: number;
  layout: RangeLayout;
  /** Ranges a worker of this run is walking now. */
  walking: Set<number>;
  /** The route's census page size. */
  pageSize: CorpusIndexRouteCensusPageSize;
};

type CorpusIndexRouteProofStop =
  /**
   * Every route of every proven generation, or every selected route, is
   * current (`untilCurrent`).
   */
  | { type: "all_current" }
  /** The run's time or page budget is spent. */
  | { type: "budget_spent" }
  /** The governor gave up waiting on the database's load. */
  | { type: "braked"; waitedMs: number }
  /**
   * Locks stayed refused past the patience: a flip holds the projection
   * fence, or another writer held a lock past the runner's lock timeout.
   */
  | { type: "lock_unavailable"; heldMs: number }
  /** Every route is set aside; nothing is left to walk. */
  | { type: "nothing_to_walk" }
  /** One route failed this many times in a row. */
  | {
      type: "failed";
      route: CorpusIndexRoute;
      failures: number;
      cause: unknown;
    };

export type CorpusIndexRouteProofRun =
  | GenerationsRefusal
  | UnknownRoutesRefusal
  | {
      type: "ran";
      generations: CorpusIndexProofGeneration[];
      stop: CorpusIndexRouteProofStop;
      routes: CorpusIndexRouteProofRouteReport[];
      /** Every proven generation's proofs, read after the last page. */
      proofs: Map<string, CorpusIndexGenerationRouteProofs>;
    };

export type CorpusIndexRouteProofRunOptions = {
  /** A transaction on the runner's own session; the runner fences each. */
  runInTransaction: Runner;
  clientFor: (target: Omit<CorpusIndexRoute, "indexId">) => ProofClient;
  admit: CorpusIndexRouteProofAdmission;
  /** Waits before each page until the database takes background work. */
  pace: () => Promise<CorpusIndexRouteProofPace>;
  target: Omit<CorpusIndexRoute, "indexId">;
  /** The run ends at this instant (`now()`), or after this many pages. */
  budget: { endsAt: number; pages: number };
  /**
   * Prove the target generation alone, not the serving one or the one the
   * latest flip kept.
   */
  onlyRequested: boolean;
  /**
   * Stop as soon as every route of every proven generation is current, and
   * walk no route whose proof is current while another's is not.
   */
  untilCurrent: boolean;
  /**
   * The routes to walk (`CorpusIndexRouteProofSelection`). Named routes
   * belong to the requested generation, so a run selecting routes proves that
   * generation alone.
   */
  selection: CorpusIndexRouteProofSelection;
  /**
   * Pages in flight at once, over every route and range; their transactions
   * still run one at a time.
   */
  concurrency: number;
  /**
   * How many key ranges a pass this run lays out may have at most (default
   * one: the whole route walked by one cursor).
   */
  rangesPerRoute?: number;
  /** How long the fence may stay held before the run stops. */
  fencePatienceMs: number;
  /**
   * Revisions per census page, fixed; when omitted each route adapts its own
   * (`nextCorpusIndexRouteCensusPageSize`).
   */
  pageLimit?: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** One line per event an operator acts on. */
  write: (line: string) => void;
};

/** A transaction that joins the projection fence before its work. */
const fencedRunner =
  (runInTransaction: Runner): Runner =>
  async (work) =>
    await runInTransaction(async (tx) => {
      await setSharedLockTimeout(tx, ROUTE_PROOF_RUNNER_LOCK_TIMEOUT_MS);
      await lockCorpusIndexProjectionWriterTx(tx);
      return await work(tx);
    });

const routeName = ({ generation, indexId }: CorpusIndexRoute) =>
  `${generation}/${indexId}`;

type Step =
  | { type: "advanced"; page: CorpusIndexRouteProofPage }
  | { type: "engine_failed"; error: CorpusIndexError }
  | { type: "lock_refused" }
  | { type: "braked"; waitedMs: number }
  | { type: "failed"; cause: unknown };

type RouteReport = CorpusIndexRouteProofRouteReport;

/** What every worker of one run shares. */
type Walk = {
  options: CorpusIndexRouteProofRunOptions;
  runInTransaction: Runner;
  read: Runner;
  generations: readonly CorpusIndexProofGeneration[];
  reports: RouteReport[];
  pages: number;
  stop: CorpusIndexRouteProofStop | null;
  lockRefusedSince: number | null;
  next: number;
  /** Pages in flight. */
  inFlight: number;
  /** Resolved, and replaced, each time a page in flight settles. */
  pageSettled: PromiseWithResolvers<void>;
  /** When an `untilCurrent` run reads the proofs again (`now()`). */
  refreshAt: number;
  /** Readings of the proofs started, and the latest one applied. */
  refreshes: { started: number; applied: number };
};

/** When a route not refused may be walked again (0: now). */
const dueAt = (report: RouteReport): number =>
  Math.max(
    report.backoffUntil,
    report.setAside === null || report.setAside.type === "refused"
      ? 0
      : report.setAside.until,
  );

/** A route an `untilCurrent` run gives no page: its proof is current. */
const heldCurrent = (walk: Walk, report: RouteReport): boolean =>
  walk.options.untilCurrent && report.current;

/**
 * The first range of the route's pass that has not ended and no worker is
 * walking, or null. Before the pass's ranges are laid out, only the first.
 */
const freeRange = (report: RouteReport): number | null => {
  const { count, completed } = report.layout;
  for (let range = 0; range < (count ?? 1); range += 1) {
    if (!completed.has(range) && !report.walking.has(range)) {
      return range;
    }
  }
  return null;
};

const waiting = (walk: Walk, report: RouteReport): boolean =>
  report.setAside?.type === "refused" || heldCurrent(walk, report);

/** The next route and range to walk, round robin, or how long to wait. */
const takeRange = (
  walk: Walk,
):
  | { type: "range"; report: RouteReport; range: number }
  /**
   * Nothing to walk until a page in flight settles, which may free a range,
   * or until `ms` from now, when a route set aside or backing off is due
   * again (null when none is).
   */
  | { type: "settle"; ms: number | null }
  | { type: "wait"; ms: number }
  | { type: "none" } => {
  const at = walk.options.now();
  const { reports } = walk;
  for (let offset = 0; offset < reports.length; offset += 1) {
    const index = (walk.next + offset) % reports.length;
    const report = reports[index] ?? panic("Route index out of range");
    const range =
      waiting(walk, report) || dueAt(report) > at ? null : freeRange(report);
    if (range !== null) {
      walk.next = index + 1;
      return { type: "range", report, range };
    }
  }
  const waits = reports.flatMap((report) =>
    waiting(walk, report) || freeRange(report) === null
      ? []
      : [dueAt(report) - at],
  );
  const due = waits.length === 0 ? null : Math.max(minOf(waits), 0);
  // A page in flight may lay out its pass's ranges or end its route's pass,
  // giving a waiting worker a range at once, so the worker waits for it, or
  // for the next route due, whichever comes first.
  if (walk.inFlight > 0) {
    return { type: "settle", ms: due };
  }
  return due === null ? { type: "none" } : { type: "wait", ms: due };
};

const stepOf = async (
  walk: Walk,
  report: RouteReport,
  range: number,
): Promise<Step> => {
  const { options } = walk;
  const ran = await Result.tryPromise({
    try: async () =>
      await advanceCorpusIndexRouteProof({
        runInTransaction: walk.runInTransaction,
        client: options.clientFor(report.route),
        admit: options.admit,
        route: report.route,
        range,
        ranges: options.rangesPerRoute ?? 1,
        limit: options.pageLimit ?? report.pageSize.limit,
      }),
    catch: (cause) => cause,
  });
  if (ran.isErr()) {
    return isLockWaitRefusal(ran.error)
      ? { type: "lock_refused" }
      : { type: "failed", cause: ran.error };
  }
  return ran.value.isErr()
    ? { type: "engine_failed", error: ran.value.error }
    : { type: "advanced", page: ran.value.value };
};

/** Count a route's failure: back it off, or stop the run after too many. */
const recordFailure = (
  walk: Walk,
  report: RouteReport,
  cause: unknown,
  line: string,
) => {
  report.failures += 1;
  const { failures } = report;
  walk.options.write(
    `  ${routeName(report.route)}: ${line} (${String(failures)} in a row)`,
  );
  if (failures >= MAX_CONSECUTIVE_FAILURES) {
    walk.stop ??= { type: "failed", route: report.route, failures, cause };
    return;
  }
  report.backoffUntil =
    walk.options.now() +
    Math.min(FAILURE_BACKOFF_MS * 2 ** (failures - 1), FAILURE_BACKOFF_CAP_MS);
};

/** Record what one page did to its route; true when a proof was made. */
const settle = (
  { now, write }: Pick<CorpusIndexRouteProofRunOptions, "now" | "write">,
  report: RouteReport,
  advance: CorpusIndexRouteProofAdvance,
): boolean => {
  report.failures = 0;
  report.pages += 1;
  const name = routeName(report.route);
  switch (advance.type) {
    case "advanced":
    case "phase_completed":
    case "range_completed":
    case "range_idle":
      report.setAside = null;
      return false;
    case "superseded":
      // Another page moved the pass after this one read the engine, so this
      // page's observation is older than whatever set the route aside.
      return false;
    case "proven":
      report.proofs += 1;
      report.setAside = null;
      write(`  ${name}: proven`);
      return true;
    case "drift_repaired":
      report.repairs += 1;
      write(
        `  ${name}: ${advance.expectation} drift on ${String(advance.repaired)} revisions repaired; the proof is revoked and the pass starts over`,
      );
      return false;
    case "refused":
      report.setAside = {
        type: "refused",
        refusal:
          advance.refusal.type === "unattested"
            ? `unattested (${advance.refusal.reason})`
            : advance.refusal.type,
      };
      write(`  ${name}: set aside, ${report.setAside.refusal}`);
      return false;
    case "index_missing":
      report.setAside = { type: "index_missing", until: now() + RECHECK_MS };
      write(`  ${name}: the engine holds no such index; read again later`);
      return false;
    case "unknown_documents":
      report.setAside = {
        type: "unknown_documents",
        documents: advance.documents,
        until: now() + RECHECK_MS,
      };
      write(
        `  ${name}: PostgreSQL records nothing applied, the index holds ${String(advance.documents)} documents; read again later`,
      );
      return false;
    default:
      advance satisfies never;
      return panic("Unhandled route proof advance");
  }
};

/** A pass the run knows only by its number: its ranges are not read yet. */
const unknownLayout = (passNumber: number): RangeLayout => ({
  passNumber,
  count: null,
  completed: new Set(),
});

/**
 * Learn the route's ranges from what one page read. A page of a later pass
 * replaces what the run knew, one of the same pass adds the ranges it saw
 * ended, an older one says nothing. A page that proved the route moved it to
 * a new pass whose ranges are not laid out yet. A page that repaired drift
 * may or may not have moved it (a repair that changed nothing revokes
 * nothing), so the run forgets that pass's ranges but not its number: the
 * next page's reading, of the same pass or a later one, lays them out again.
 * Either applies only to a page of the pass the run knows or a later one, so
 * a page delayed past a later pass's reading moves nothing back.
 */
const learnLayout = (
  report: RouteReport,
  { advance, layout }: CorpusIndexRouteProofPage,
): void => {
  if (layout !== null && layout.passNumber >= report.layout.passNumber) {
    const completed =
      layout.passNumber === report.layout.passNumber
        ? new Set([...report.layout.completed, ...layout.completed])
        : new Set(layout.completed);
    report.layout = {
      passNumber: layout.passNumber,
      count: layout.count,
      completed,
    };
  }
  if (advance.type !== "proven" && advance.type !== "drift_repaired") {
    return;
  }
  const pagePass = layout?.passNumber ?? report.layout.passNumber;
  if (pagePass < report.layout.passNumber) {
    return;
  }
  report.layout = unknownLayout(
    advance.type === "proven" ? pagePass + 1 : pagePass,
  );
};

/** Adapt the route's census page size to what one page's census took. */
const learnPageSize = (report: RouteReport, step: Step): void => {
  if (step.type === "engine_failed" && isCorpusIndexReadTimeout(step.error)) {
    report.pageSize = nextCorpusIndexRouteCensusPageSize(report.pageSize, {
      type: "timed_out",
    });
    return;
  }
  if (step.type !== "advanced" || step.page.censusMs === null) {
    return;
  }
  const { advance, censusMs } = step.page;
  report.pageSize = nextCorpusIndexRouteCensusPageSize(report.pageSize, {
    type: "read",
    censusMs,
    revisions: "inspected" in advance ? advance.inspected : 0,
  });
};

/** Apply one page's step to the run; resolves once its effects are read. */
const applyStep = async (
  walk: Walk,
  report: RouteReport,
  step: Step,
): Promise<void> => {
  const { now } = walk.options;
  if (step.type === "lock_refused") {
    walk.pages -= 1;
    walk.lockRefusedSince ??= now();
    const heldMs = now() - walk.lockRefusedSince;
    if (heldMs >= walk.options.fencePatienceMs) {
      walk.stop ??= { type: "lock_unavailable", heldMs };
      return;
    }
    report.backoffUntil = now() + FAILURE_BACKOFF_MS;
    return;
  }
  walk.lockRefusedSince = null;
  learnPageSize(report, step);
  switch (step.type) {
    case "braked":
      walk.stop ??= { type: "braked", waitedMs: step.waitedMs };
      return;
    case "engine_failed":
      recordFailure(
        walk,
        report,
        step.error,
        `engine read failed: ${step.error.message}`,
      );
      return;
    case "failed":
      recordFailure(
        walk,
        report,
        step.cause,
        `page failed: ${step.cause instanceof Error ? step.cause.message : String(step.cause)}`,
      );
      return;
    case "advanced": {
      learnLayout(report, step.page);
      const proven = settle(walk.options, report, step.page.advance);
      if (walk.options.untilCurrent && (proven || now() >= walk.refreshAt)) {
        await refreshProofs(walk);
      }
      return;
    }
    default:
      step satisfies never;
      panic("Unhandled route proof step");
  }
};

/**
 * When the current proof of the route, in one reading of its generation's
 * proofs, started its pass (epoch microseconds); null when it is not current.
 */
const currentProofStartUs = (
  read: CorpusIndexGenerationRouteProofs | undefined,
  indexId: string,
): string | null => {
  if (read === undefined) {
    return null;
  }
  switch (read.type) {
    case "all_current":
      return (
        read.routes.find((route) => route.indexId === indexId)
          ?.provenPassStartedAtUs ?? null
      );
    case "not_ready": {
      const status = read.routes.find(
        (reading) => reading.indexId === indexId,
      )?.status;
      return status?.type === "current" ? status.provenPassStartedAtUs : null;
    }
    case "generation_absent":
      return null;
    default:
      read satisfies never;
      return panic("Unhandled route proofs reading");
  }
};

/**
 * Whether one reading of a generation's proofs found the route current: and
 * for a route the run renewed, proven by a pass started at the renewal or
 * later.
 */
const isCurrent = (
  read: CorpusIndexGenerationRouteProofs | undefined,
  report: RouteReport,
): boolean => {
  if (report.renewedFromUs === null) {
    return isAnyProofCurrent(read, report.route.indexId);
  }
  const startUs = currentProofStartUs(read, report.route.indexId);
  return startUs !== null && BigInt(startUs) >= BigInt(report.renewedFromUs);
};

/** Whether one reading of a generation's proofs found the route current. */
const isAnyProofCurrent = (
  read: CorpusIndexGenerationRouteProofs | undefined,
  indexId: string,
): boolean => {
  if (read === undefined) {
    return false;
  }
  switch (read.type) {
    case "all_current":
      return true;
    case "not_ready":
      return read.routes.some(
        (reading) =>
          reading.indexId === indexId && reading.status.type === "current",
      );
    case "generation_absent":
      return false;
    default:
      read satisfies never;
      return panic("Unhandled route proofs reading");
  }
};

/** Mark each route current or not, as one reading of the proofs found it. */
const markCurrent = (
  reports: readonly RouteReport[],
  proofs: ReadonlyMap<string, CorpusIndexGenerationRouteProofs>,
): void => {
  for (const report of reports) {
    report.current = isCurrent(proofs.get(report.route.generation), report);
  }
};

/**
 * Read every proven generation's proofs again (an `untilCurrent` run): mark
 * which routes are current, and stop once all are. A reading that started
 * before one already applied is dropped, so a slow read never marks a route
 * proven since then as not current.
 */
const refreshProofs = async (walk: Walk): Promise<void> => {
  walk.refreshAt = walk.options.now() + CORPUS_INDEX_ROUTE_PROOF_REFRESH_MS;
  walk.refreshes.started += 1;
  const reading = walk.refreshes.started;
  const proofs = await walk.read(
    async (tx) => await readProofsTx(tx, walk.generations),
  );
  if (reading < walk.refreshes.applied) {
    return;
  }
  walk.refreshes.applied = reading;
  markCurrent(walk.reports, proofs);
  walk.stop ??= untilCurrentStop(walk.options, proofs, walk.reports);
};

/**
 * One turn of a worker on what `takeRange` gave it: with no range due, read
 * the proofs again if an `untilCurrent` run's reading is due, or else wait,
 * never past the run's end nor (`untilCurrent`) past the next reading; with
 * a route, walk one page of it and apply what the page did.
 */
const turn = async (
  walk: Walk,
  taken: Exclude<ReturnType<typeof takeRange>, { type: "none" }>,
): Promise<void> => {
  const { now, sleep, budget, untilCurrent } = walk.options;
  if (taken.type === "settle" || taken.type === "wait") {
    if (untilCurrent && now() >= walk.refreshAt) {
      await refreshProofs(walk);
      return;
    }
    const until = untilCurrent
      ? Math.min(budget.endsAt, walk.refreshAt)
      : budget.endsAt;
    if (taken.type === "wait") {
      await sleep(Math.min(taken.ms, Math.max(until - now(), 0)));
      return;
    }
    // A worker waiting for a page to settle still wakes when the next route
    // is due; a reading of the proofs that falls due meanwhile is taken on
    // its next turn, as above.
    await (taken.ms === null
      ? walk.pageSettled.promise
      : Promise.race([
          walk.pageSettled.promise,
          sleep(Math.min(taken.ms, Math.max(until - now(), 0))),
        ]));
    return;
  }
  const { report, range } = taken;
  report.walking.add(range);
  walk.inFlight += 1;
  walk.pages += 1;
  const paced = await walk.options.pace();
  if (paced.type !== "braked" && heldCurrent(walk, report)) {
    // A reading while the brake held this worker found the route current.
    report.walking.delete(range);
    walk.inFlight -= 1;
    walk.pages -= 1;
    settlePage(walk);
    return;
  }
  const step: Step =
    paced.type === "braked" ? paced : await stepOf(walk, report, range);
  report.walking.delete(range);
  // The page stays in flight until what it did is applied, a reading of the
  // proofs included, so no other worker ends the run on the page budget
  // before that reading decides how the run stops.
  try {
    await applyStep(walk, report, step);
  } finally {
    walk.inFlight -= 1;
    settlePage(walk);
  }
};

/** Wake the workers waiting for a page to settle. */
const settlePage = (walk: Walk): void => {
  const settled = walk.pageSettled;
  walk.pageSettled = Promise.withResolvers();
  settled.resolve();
};

/** One worker: take the next due range, walk one page, until the run stops. */
const work = async (walk: Walk): Promise<void> => {
  const { now, budget } = walk.options;
  while (walk.stop === null) {
    // A page another worker reserved may still be handed back (its route
    // found current), so the page budget is spent only once none is held.
    const pagesSpent = walk.pages >= budget.pages;
    if (now() >= budget.endsAt || (pagesSpent && walk.inFlight === 0)) {
      walk.stop = { type: "budget_spent" };
      return;
    }
    const taken = pagesSpent
      ? ({ type: "wait", ms: IDLE_POLL_MS } as const)
      : takeRange(walk);
    if (taken.type === "none") {
      walk.stop = { type: "nothing_to_walk" };
      return;
    }
    // db-await-in-loop: one page or one reading of the proofs per turn
    await turn(walk, taken);
  }
};

/**
 * An `untilCurrent` run's stop once every route it proves is current: every
 * route of every proven generation, or every selected route.
 */
const untilCurrentStop = (
  {
    untilCurrent,
    selection,
  }: Pick<CorpusIndexRouteProofRunOptions, "untilCurrent" | "selection">,
  proofs: ReadonlyMap<string, CorpusIndexGenerationRouteProofs>,
  reports: readonly RouteReport[],
): CorpusIndexRouteProofStop | null => {
  if (!untilCurrent) {
    return null;
  }
  const current =
    selection.type === "every_route"
      ? allCurrent(proofs)
      : reports.length > 0 && reports.every((report) => report.current);
  return current ? { type: "all_current" } : null;
};

/** One report per declared route of every generation that has a route set. */
const routeReports = (
  generations: readonly CorpusIndexProofGeneration[],
  proofs: ReadonlyMap<string, CorpusIndexGenerationRouteProofs>,
  write: (line: string) => void,
): RouteReport[] =>
  generations.flatMap((target) => {
    write(`proving ${target.generation} (${target.roles.join(", ")})`);
    const read =
      proofs.get(target.generation) ?? panic("A generation was not read");
    if (read.type !== "all_current" && read.type !== "not_ready") {
      write(`  ${target.generation}: no route can be proven (${read.type})`);
      return [];
    }
    return read.routes.map(({ indexId }) => ({
      route: { ...target, indexId },
      current: false,
      renewedFromUs: null,
      pages: 0,
      proofs: 0,
      repairs: 0,
      failures: 0,
      setAside: null,
      backoffUntil: 0,
      layout: unknownLayout(0),
      walking: new Set(),
      pageSize: initialCorpusIndexRouteCensusPageSize(),
    }));
  });

/**
 * The reports of the routes the run walks: every declared one, or the named
 * routes of the requested generation, each of which it must declare.
 */
const selectRoutes = (
  target: Omit<CorpusIndexRoute, "indexId">,
  selection: CorpusIndexRouteProofSelection,
  declared: RouteReport[],
): { type: "selected"; reports: RouteReport[] } | UnknownRoutesRefusal => {
  if (selection.type === "every_route") {
    return { type: "selected", reports: declared };
  }
  const requested = declared.filter(
    ({ route }) => route.generation === target.generation,
  );
  const declaredIds = new Set(requested.map(({ route }) => route.indexId));
  const unknown = selection.indexIds.filter(
    (indexId) => !declaredIds.has(indexId),
  );
  if (unknown.length > 0) {
    return {
      type: "unknown_routes",
      generation: target.generation,
      unknown,
      declared: [...declaredIds],
    };
  }
  const named = new Set(selection.indexIds);
  return {
    type: "selected",
    reports: requested.filter(({ route }) => named.has(route.indexId)),
  };
};

/**
 * Renew the selected routes before the first page
 * (`renewCorpusIndexRouteProofsTx`) and record, on each report, the earliest
 * start of a proving pass the renewal accepts. The renewal joins the fence as
 * every page does: refused, it is tried again until the fence patience is
 * spent, and then the run stops as `lock_unavailable` with nothing written.
 * Any other failure stops the run as `failed`, also with nothing written.
 */
const renewRoutes = async (
  { runInTransaction, options }: Pick<Walk, "runInTransaction" | "options">,
  reports: readonly RouteReport[],
  olderThanHours: number,
  refusedSince: number | null = null,
): Promise<CorpusIndexRouteProofStop | null> => {
  const first = reports.at(0);
  if (first === undefined) {
    return null;
  }
  const renewed = await Result.tryPromise({
    try: async () =>
      await runInTransaction(
        async (tx) =>
          await renewCorpusIndexRouteProofsTx(tx, {
            family: first.route.family,
            generation: first.route.generation,
            indexIds: reports.map(({ route }) => route.indexId),
            olderThanHours,
          }),
      ),
    catch: (cause) => cause,
  });
  if (renewed.isErr()) {
    if (!isLockWaitRefusal(renewed.error)) {
      return {
        type: "failed",
        route: first.route,
        failures: 1,
        cause: renewed.error,
      };
    }
    const since = refusedSince ?? options.now();
    const heldMs = options.now() - since;
    if (heldMs >= options.fencePatienceMs) {
      return { type: "lock_unavailable", heldMs };
    }
    await options.sleep(FAILURE_BACKOFF_MS);
    return await renewRoutes(
      { runInTransaction, options },
      reports,
      olderThanHours,
      since,
    );
  }
  const { boundUs, renewals } = renewed.value;
  for (const report of reports) {
    report.renewedFromUs = boundUs;
    options.write(
      `  ${routeName(report.route)}: ${renewalLine(report, renewals.get(report.route.indexId), olderThanHours)}`,
    );
  }
  return null;
};

/** What one route's renewal did, as the run reports it. */
const renewalLine = (
  report: RouteReport,
  renewal: CorpusIndexRouteRenewal | undefined,
  olderThanHours: number,
): string => {
  if (renewal === undefined) {
    return "no pass yet; its first pass starts with its first page";
  }
  switch (renewal.type) {
    case "fresh":
      return `its proof's pass started less than ${String(olderThanHours)} h ago; nothing to renew`;
    case "kept":
      return `renewing; pass ${String(renewal.pass.number)} started less than ${String(olderThanHours)} h ago and resumes (${String(renewal.pass.inspected)} rows walked)`;
    case "moved":
      return `renewing; another run moved its pass first, so pass ${String(renewal.pass.number)} stands (${String(renewal.pass.inspected)} rows walked)`;
    case "restarted":
      logCorpusIndexRoutePassRestart({
        route: report.route,
        pass: renewal.pass,
        restarted: renewal.restart,
      });
      return `renewing; pass ${String(renewal.restart.abandoned.number)} (${String(renewal.restart.abandoned.inspected)} rows walked) started over as pass ${String(renewal.pass.number)}, and the route's proof stays read until the new pass proves it`;
    default:
      renewal satisfies never;
      return panic("Unhandled route renewal");
  }
};

/**
 * Walk the proofs until the budget ends, or with `untilCurrent` until every
 * route is current (`CorpusIndexRouteProofRun`). Safe to run beside another
 * runner on the same routes: every record is a compare-and-set on the pass it
 * read, so the slower one is `superseded`.
 */
export const runCorpusIndexRouteProofs = async (
  options: CorpusIndexRouteProofRunOptions,
): Promise<CorpusIndexRouteProofRun> => {
  const { budget, concurrency } = options;
  const ranges = options.rangesPerRoute ?? 1;
  if (
    !Number.isSafeInteger(ranges) ||
    ranges < 1 ||
    ranges > CORPUS_INDEX_ROUTE_PROOF_RANGES_MAX ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    !Number.isSafeInteger(budget.pages) ||
    budget.pages < 0
  ) {
    return panic(
      "Route proof runner budget, concurrency or ranges out of range",
    );
  }
  // Pages read and write under the fence; the run's own reports only read.
  const read = options.runInTransaction;
  const { selection } = options;
  const resolved = await read(
    async (tx) =>
      await readCorpusIndexProofGenerationsTx(
        tx,
        options.target,
        options.onlyRequested || selection.type === "routes",
      ),
  );
  if (resolved.type === "refused") {
    return resolved;
  }
  const { generations } = resolved;
  const initial = await read(async (tx) => await readProofsTx(tx, generations));
  const declared = routeReports(generations, initial, options.write);
  const selected = selectRoutes(options.target, selection, declared);
  if (selected.type === "unknown_routes") {
    return selected;
  }
  const { reports } = selected;
  if (reports.length > ROUTES_MAX) {
    return panic("More routes than a run can walk");
  }
  const runInTransaction = fencedRunner(options.runInTransaction);
  const renews =
    selection.type === "routes" && selection.renewOlderThanHours !== null;
  const renewalStop =
    selection.type === "routes" && selection.renewOlderThanHours !== null
      ? await renewRoutes(
          { runInTransaction, options },
          reports,
          selection.renewOlderThanHours,
        )
      : null;
  if (renewalStop !== null) {
    // The renewal was refused: nothing was written, and no route is judged.
    return {
      type: "ran",
      generations,
      stop: renewalStop,
      routes: reports,
      proofs: initial,
    };
  }
  // A renewal runs after the first reading: judge the routes from a reading
  // taken after it, so a proof revoked in between is never taken as current.
  const judged = renews
    ? await read(async (tx) => await readProofsTx(tx, generations))
    : initial;
  markCurrent(reports, judged);
  const walk: Walk = {
    options,
    runInTransaction,
    read,
    generations,
    reports,
    pages: 0,
    stop: untilCurrentStop(options, judged, reports),
    lockRefusedSince: null,
    next: 0,
    inFlight: 0,
    pageSettled: Promise.withResolvers(),
    refreshAt: options.now() + CORPUS_INDEX_ROUTE_PROOF_REFRESH_MS,
    refreshes: { started: 0, applied: 0 },
  };
  if (walk.stop === null && reports.length > 0) {
    await Promise.all(
      Array.from(
        {
          length: Math.min(
            concurrency,
            reports.length * (options.rangesPerRoute ?? 1),
          ),
        },
        async () => await work(walk),
      ),
    );
  }
  const proofs = await read(async (tx) => await readProofsTx(tx, generations));
  if (selection.type === "routes") {
    // The run's verdict on its selected routes is the reading after its last
    // page, renewals included.
    markCurrent(reports, proofs);
  }
  return {
    type: "ran",
    generations,
    stop: walk.stop ?? { type: "nothing_to_walk" },
    routes: reports,
    proofs,
  };
};
