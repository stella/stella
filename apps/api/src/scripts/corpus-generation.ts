import { panic, Result, TaggedError } from "better-result";
/**
 * The operator command for the corpus generation registry: which generation
 * of each corpus family is registered, and which one serves.
 *
 *   bun run src/scripts/corpus-generation.ts status
 *   bun run src/scripts/corpus-generation.ts register --family case_law --generation case_law_v7 [--apply]
 *   bun run src/scripts/corpus-generation.ts serve --family case_law --generation case_law_v10 [--accept-proof-age-hours 120] [--replacing case_law_v7 --actor <id> --reason <text> --apply]
 *   bun run src/scripts/corpus-generation.ts parity --family case_law --generation case_law_v10 [--exempt-minutes 20] [--coverage-pages 2000] [--coverage-from <entity|start>] [--list]
 *   bun run src/scripts/corpus-generation.ts seed --family case_law --generation case_law_v10 [--pages 1000]
 *   bun run src/scripts/corpus-generation.ts walk-dates --family case_law --generation case_law_v13 [--pages 1000]
 *   bun run src/scripts/corpus-generation.ts prove --family case_law --generation case_law_v10 [--hours 11] [--until-current] [--only-requested] [--concurrency 4] [--ranges 8]
 *   bun run src/scripts/corpus-generation.ts retire --family case_law --generation case_law_v8 [--defer-cleanup] [--actor <id> --reason <text> --apply]
 *   bun run src/scripts/corpus-generation.ts wake-deferred --family case_law --generation case_law_v11 [--dry-run | --apply]
 *   bun run src/scripts/corpus-generation.ts projection-quarantine --family case_law --generation case_law_v11
 *   bun run src/scripts/corpus-generation.ts requeue-stalled-cleanup --family case_law --generation case_law_v11 [--dry-run | --apply]
 *   bun run src/scripts/corpus-generation.ts route-mode --family case_law --generation case_law_v11 --jurisdiction USA --mode erase-only [--actor <id> --reason <text> --apply]
 *   bun run src/scripts/corpus-generation.ts stale-held --family case_law --generation case_law_v11 --jurisdiction USA
 *
 * `serve` runs the guarded flip (`corpus-index-generation-flip.ts`), the one
 * owner of the decision: phase 1 reads the engine and walks the parity
 * coverage with no lock held, phase 2 re-checks everything PostgreSQL holds
 * under the activation and exclusive projection fences, refusing rather than
 * waiting, then swaps the pair and writes the receipt. The generation it
 * replaces stays building, so `serve` with the pair reversed flips back
 * through the same guard. A dry run (the default) takes the same transaction
 * and fences and swaps nothing; it holds projection writers back for as long
 * as its checks under the fence take (seconds), so run it as you would the
 * flip itself. `serve --apply` takes the decided watermark only: a
 * `--exempt-minutes` other than the default is for `parity` and dry runs.
 * `--accept-proof-age-hours` accepts, for that one invocation, unrevoked
 * route proofs older than the maximum age up to the hours named; it is never
 * remembered, so the dry run and the apply each name it, and the receipt
 * records it with each proving pass's start and age. `--give-up` names, for
 * that one invocation alike, a country whose copies a flip back loses because
 * the generation taking over holds none of it: only a generation that routes
 * any country takes it, and any other loss still refuses.
 *
 * `register` covers an environment with no generation registered; it reports
 * the planned transition and writes only under `--apply`, in one transaction
 * that re-checks the registry under the activation fence and records a system
 * audit run.
 *
 * `parity` only reads: what readers would lose if the family's serving
 * generation were replaced by the named one, decision by decision
 * (`corpus-index-flip-parity.ts`).
 *
 * `seed` advances the generation's seeding pass (`corpus-index-route-seeding.ts`)
 * by bounded pages under the database-load brake, resuming from the cursor
 * the database stores, and stops when every route is seeded or the page
 * budget is spent. A page that loses a lock wait (a writer holds a row it
 * reads past the page's lock timeout) rolled back whole; the run backs off
 * and walks it again, and stops as busy only once locks stayed refused past
 * its patience. `retire`'s history cleanup does the same. A generation that
 * walks a route by decision date is refused until `walk-dates` has walked it.
 *
 * `walk-dates` advances the decision-date walk of each route the generation
 * walks by date (`corpus-index-route-date-walk.ts`), one route after the
 * other, by bounded pages under the same brake, resuming from the cursor the
 * database stores, and stops when every walk has completed or the page
 * budget is spent. `seed` then runs as for any generation.
 *
 * `prove` keeps the route proofs a flip reads current
 * (`corpus-index-route-proof-runner.ts`): it walks every route of the named
 * generation, the serving one and the one the latest flip demoted (while it
 * is building), or with `--only-requested` the named generation's alone, one
 * census page at a time under the database-load brake, until its hours are
 * spent. With `--until-current` it walks only the routes whose proof is not
 * current (on the database clock, as the flip judges it), walking again any
 * proof revoked or expired meanwhile, and stops once every route is current.
 * It takes no maintenance lane: it writes route proofs and the
 * projection's own drift repairs, never canonical rows, and holding the lane
 * for hours would starve the replay ticks. It never runs inside a flip: each
 * of its transactions joins the projection mutation fence the flip holds
 * exclusively. Stop it before a flip all the same: a proof it records while
 * the flip walks makes the flip refuse (`proof_changed`).
 * `retire` retires a generation for good (`corpus-index-generation-retire.ts`):
 * a dry run (the default) reads the decision, the history the generation
 * holds and the engine indexes it owns, and changes nothing; `--apply` moves
 * it to retired in one fenced transaction with its receipt, deletes its
 * engine indexes, then deletes its projection history page by page under
 * the database-load brake. Running it again on a retired generation resumes
 * the cleanup.
 *
 * `wake-deferred` moves to the present the projection states of a generation
 * whose hits carry their revision that an earlier release queued at a retired
 * revision's settlement bound (`corpus-index-projection-deferred-wake.ts`):
 * exactly those the append walk would take but for that instant. A dry run
 * (the default) prints how many and a digest of their ids, and with
 * `--results-out` writes the ids themselves to a new private file, read in
 * the same transaction and checked against that digest; `--apply` wakes
 * them in bounded batches that never wait on a writer's rows, then prints
 * what it passed over, which a rerun takes.
 *
 * `projection-quarantine` only reads: the generation's blocked states by
 * failure kind, and its quarantined ones (`canonical_invalid`: a canonical
 * row that cannot become projection input) with the reason and derivation
 * revision each was refused at. The append cycle queues them again on its
 * own once the derivation revision moves. It also counts the states held on
 * a stalled cleanup: every canonical upsert of them is passed by until the
 * stall is requeued (an erasure is written at once and stops naming the
 * copy), and every stalled cleanup revision, named or not: an erased copy
 * still waits in the engine until the requeue.
 *
 * `requeue-stalled-cleanup` is the way out of a stall: a dry run (the
 * default) prints both counts; `--apply` moves each of the generation's
 * `cleanup_stalled` revisions back to `cleanup_pending` with a fresh delete
 * re-issue budget, one transaction per revision, and in that transaction
 * re-derives the one state naming it from its canonical row
 * (`requeueStalledCorpusProjectionCleanups`). It prints one line per
 * revision with the re-issues its stall had spent. Resumable.
 *
 * `route-mode` sets what a generation is told about one jurisdiction it
 * covers (`setCorpusIndexRouteModeTx`): `erase-only` keeps the copies it
 * holds until an erasure removes them and adds nothing new; `upsert` is the
 * manifest's default. Erase-only is final: setting such a route back to
 * upsert is refused. A dry run (the default) runs every check `--apply` runs
 * (`planCorpusIndexRouteModeTx`), refuses what it would, and prints the mode
 * now and the one asked for; `--apply` sets it under the activation and
 * exclusive projection fences with its receipt and a system audit run. No
 * projection state is written either way.
 *
 * `stale-held` only reads: how many decisions of one jurisdiction a case-law
 * generation holds an upsert copy of that is older than the decision's
 * projection epoch (`readCorpusIndexStaleHeldCopiesTx`), exact up to its cap.
 * It probes every decision of the jurisdiction the generation holds.
 */
import { eq } from "drizzle-orm";
import { type FileHandle, open } from "node:fs/promises";
import { parseArgs } from "node:util";

import {
  CASE_LAW_JURISDICTIONS,
  isCaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import { pushEach } from "@stll/collections";
import {
  BackfillLockWaitError,
  type BackfillWaitRecord,
  logBackfillWait,
  runBackfillPass,
} from "@stll/db-load-gate/backfill-pass";
import { decideStart } from "@stll/db-load-gate/health";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import {
  createDatabaseLoadVerdictReader,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { corpusIndexGenerations } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { loadGateHealthConfig } from "@/api/env-online-index";
import { createSafeId } from "@/api/lib/branded-types";
import {
  type CaseLawRootHandle,
  describeMaintenanceLaneHolder,
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import type { CaseLawReadKind } from "@/api/lib/case-law/read-brake";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import {
  CORPUS_FAMILIES,
  CORPUS_INDEX_ROUTE_MODES,
  type CorpusFamily,
  type CorpusIndexGenerationStatus,
  type CorpusIndexRouteMode,
  parseCorpusFamily,
  parseCorpusIndexClusterForGeneration,
  parseCorpusIndexRouteMode,
} from "@/api/lib/legal-search/corpus-generation-contract";
import {
  type CorpusIndexClient,
  getCorpusIndexClient,
  readCorpusIndexSearchBaseUrl,
} from "@/api/lib/legal-search/corpus-index-client";
import { corpusIndexDateWalkedRoutes } from "@/api/lib/legal-search/corpus-index-date-walk-gate";
import {
  CORPUS_INDEX_FLIP_LAG,
  type CorpusIndexFlipCoverageCursor,
  type CorpusIndexFlipPairRefusedError,
  type CorpusIndexFlipParity,
  type CorpusIndexFlipParityReadError,
  readCorpusIndexFlipParity,
} from "@/api/lib/legal-search/corpus-index-flip-parity";
import {
  corpusIndexFlipBusyReasonOf,
  type CorpusIndexFlipEngine,
  type CorpusIndexFlipOutcome,
  type CorpusIndexFlipPlan,
  type CorpusIndexFlipProofAge,
  type CorpusIndexFlipRefusal,
  type CorpusIndexGenerationFlipRefusedError,
  prepareCorpusIndexGenerationFlip,
  runCorpusIndexGenerationFlip,
} from "@/api/lib/legal-search/corpus-index-generation-flip";
import {
  corpusIndexBelongsToGeneration,
  type CorpusIndexGenerationRetireRefusedError,
  type CorpusIndexRetireDecision,
  type CorpusIndexRetireEngine,
  type CorpusIndexRetireRefusal,
  deleteRetiredCorpusIndexGenerationIndexes,
  readCorpusIndexRetireTx,
  recordCorpusIndexRetireCleanupTx,
  retireCorpusIndexGeneration,
} from "@/api/lib/legal-search/corpus-index-generation-retire";
import {
  lockCorpusIndexGenerationActivationTx,
  registerCorpusIndexGenerationTx,
} from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  type CorpusIndexManifest,
  corpusIndexManifestDigest,
  corpusIndexRevisionRetrieval,
  corpusIndexRouteSetIsOpen,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CorpusIndexRouteModeRefusedError,
  planCorpusIndexRouteModeTx,
  readCorpusIndexStaleHeldCopiesTx,
  setCorpusIndexRouteModeTx,
} from "@/api/lib/legal-search/corpus-index-projected-generations";
import { CURRENT_CORPUS_PROJECTION_DERIVATION } from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import {
  countBlockedCorpusProjectionStatesTx,
  countStalledCleanupCorpusProjectionTx,
  type StalledCleanupCorpusProjectionCensus,
} from "@/api/lib/legal-search/corpus-index-projection-census-store";
import { requeueStalledCorpusProjectionCleanups } from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import {
  DEFERRED_WAKE_LOCK_TIMEOUT_MS,
  type DeferredAppendStates,
  type DeferredWakeTarget,
  readDeferredAppendStateIdsTx,
  readDeferredAppendStatesTx,
  wakeDeferredAppendStatesBatchTx,
} from "@/api/lib/legal-search/corpus-index-projection-deferred-wake";
import { readQuarantinedCorpusProjectionStatesTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";
import type { CorpusIndexProjectionFenceBusyError } from "@/api/lib/legal-search/corpus-index-projection-revision";
import {
  type BoundedHistoryCount,
  CORPUS_INDEX_RETIRED_HISTORY_PAGE_SIZE,
  countRetiredHistoryTx,
  formatRetiredBookkeepingKeyset,
  formatRetiredEntityKeyset,
  parseRetiredBookkeepingKeyset,
  parseRetiredEntityKeyset,
  purgeRetiredBookkeepingPageTx,
  purgeRetiredEntityPageTx,
  readRetiredHistoryClearedTx,
  retiredHistoryCheckpointNames,
} from "@/api/lib/legal-search/corpus-index-retired-history-store";
import {
  advanceCorpusIndexRouteDateWalkTx,
  type CorpusIndexDateWalkAdvance,
} from "@/api/lib/legal-search/corpus-index-route-date-walk";
import {
  acceptCorpusIndexRouteProofAge,
  CORPUS_INDEX_ROUTE_PROOF_ACCEPTED_AGE_MAX_HOURS,
  CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
  CORPUS_INDEX_ROUTE_PROOF_RANGES_MAX,
  corpusIndexRouteProofAgeHours,
} from "@/api/lib/legal-search/corpus-index-route-proof-contract";
import {
  type CorpusIndexRouteProofRun,
  type CorpusIndexRouteProofSelection,
  createCorpusIndexRouteProofBrake,
  runCorpusIndexRouteProofs,
} from "@/api/lib/legal-search/corpus-index-route-proof-runner";
import type {
  CorpusIndexGenerationRouteProofs,
  CurrentCorpusIndexRouteProof,
} from "@/api/lib/legal-search/corpus-index-route-proof-store";
import {
  advanceCorpusIndexGenerationSeedingTx,
  type CorpusIndexSeedingAdvance,
  readCorpusIndexRouteSeedingsTx,
} from "@/api/lib/legal-search/corpus-index-route-seeding";
import { isCorpusIndexJurisdiction } from "@/api/lib/legal-search/index-naming";
import { logger } from "@/api/lib/observability/logger";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import type { IngestionTransactionRunner } from "@/api/lib/replay-safe-ingestion";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

/**
 * One commit window of the slowest generation (600 s) plus the time its
 * presence proof takes: a serving apply younger than this is the candidate's
 * expected lag.
 */
const PARITY_DEFAULT_EXEMPT_MINUTES = 20;
/** The longest exemption an operator may ask for: one day. */
const PARITY_MAX_EXEMPT_MINUTES = 1440;
/** Serving copies one coverage transaction reads. */
const PARITY_COVERAGE_PAGE = 1000;
/** Coverage pages one run reads by default: two million serving copies. */
const PARITY_DEFAULT_COVERAGE_PAGES = 2000;
/** The most coverage pages one run may be asked for. */
const PARITY_MAX_COVERAGE_PAGES = 20_000;
/** Canonical ids one seeding page walks: the bootstrap page's bound. */
const SEED_PAGE_LIMIT = 1000;
/** Seeding pages one run walks by default: a million canonical rows. */
const SEED_DEFAULT_PAGES = 1000;
/** The most seeding pages one run may be asked for. */
const SEED_MAX_PAGES = 99_999;
/**
 * Hours one proof run walks by default, and at most: under the twelve hours
 * an operator one-off of the API task may run, so the run ends on its own.
 */
const PROVE_DEFAULT_HOURS = 11;
const PROVE_MAX_HOURS = 11;
/** Routes one proof run walks at once by default, and at most. */
const PROVE_DEFAULT_CONCURRENCY = 4;
const PROVE_MAX_CONCURRENCY = 16;
/** Key ranges a large route's pass is split into, each walked on its own. */
const PROVE_DEFAULT_RANGES = 8;
/** Census pages one proof run reads at most: no run reaches it in its hours. */
const PROVE_MAX_PAGES = 10_000_000;
/** How long the proof run waits on locks (a flip's fence) or the brake. */
const PROVE_PATIENCE_MS = 15 * 60_000;
/** A load reading that admits work is trusted this long. */
const PROVE_LOAD_RECHECK_MS = 10_000;
/** The proof session's statement and lock bounds. */
const PROVE_STATEMENT_TIMEOUT_MS = 60_000;
const PROVE_LOCK_TIMEOUT_MS = 10_000;
/** The session outlives the run's hours by this much, to read its report. */
const PROVE_SESSION_GRACE_MS = 10 * 60_000;

const USAGE = `Usage: bun run src/scripts/corpus-generation.ts <command> [options]

Commands:
  status                 Print every registered generation of every family.
  register               Register a declared generation as building.
  serve                  Flip the family's serving generation to a building one,
                         guarded by parity, route proofs, seeding and engine
                         counts; the one it replaces stays building, so the
                         same command flips back. A dry run takes the same
                         fences and holds projection writers back for as long
                         as its checks under them take (seconds).
  parity                 Report what readers would lose if the generation
                         replaced the one serving its family. Reads only.
  seed                   Walk the generation's seeding pass, giving every
                         canonical row a desired state, until every route
                         is seeded or the page budget is spent. Resumable.
                         Refused until walk-dates has completed for a
                         generation that walks a route by decision date.
  walk-dates             Walk each route the generation walks by decision
                         date, undated decisions first, giving every decision
                         a desired state in that order, until every walk has
                         completed or the page budget is spent. Resumable.
  prove                Keep the route proofs a flip reads current: walk
                         every route of the generation, the serving one and
                         the one the latest flip demoted (while building),
                         or only the generation's (--only-requested), page
                         by page, until the hours are spent or, with
                         --until-current, every route is current. Resumable.
                         Stop it before a flip.
  wake-deferred          Requeue at the present the projection states of a
                         generation whose hits carry their revision that an
                         earlier release queued at a retired revision's
                         settlement bound. Never waits on a writer's rows;
                         rerun to take what it passed over.
  projection-quarantine  List the generation's quarantined projection states
                         (canonical rows that cannot become projection
                         input), its blocked states by failure kind, its
                         states held on a stalled cleanup and every stalled
                         cleanup revision. Reads only.
  requeue-stalled-cleanup
                         Move the generation's stalled cleanups back to
                         cleanup and re-derive each state naming one, one
                         revision per transaction. Resumable.
  retire               Retire a building generation for good: no writer
                         projects it again, its engine indexes and its
                         projection history are deleted. Refused for the
                         serving generation, one a flip named within the
                         keep window, one a jurisdiction pointer names and
                         one a runner holds leases on. Resumable.
  route-mode             Set what a case-law generation is told about one
                         jurisdiction it covers: erase-only keeps the copies
                         it holds until an erasure removes them and adds
                         nothing new; upsert is the default. Erase-only is
                         final. Writes no projection state.
  stale-held             Count the decisions of one jurisdiction a case-law
                         generation holds an older copy of than the decision
                         (exact up to a cap). Probes every decision of the
                         jurisdiction the generation holds. Reads only.

Options (register, serve, parity, seed, walk-dates, prove, retire,
         wake-deferred, projection-quarantine, requeue-stalled-cleanup,
         route-mode, stale-held):
  --family <family>      ${CORPUS_FAMILIES.join(" | ")}
  --generation <name>    A generation declared in code, e.g. case_law_v7.

Options (register, serve, retire, wake-deferred, requeue-stalled-cleanup,
         route-mode; refused by the others):
  --apply             Perform the change. Omitted, the run only reports.
  --dry-run              Report only, the default; contradicts --apply.

Options (serve, retire, route-mode):
  --actor <id>           Who makes the change, for its receipt; required with --apply.
  --reason <text>        Why (the go it rests on), for its receipt; required with --apply.

Options (route-mode, stale-held):
  --jurisdiction <code>  A declared case-law jurisdiction, e.g. USA.

Options (route-mode):
  --mode <mode>          ${CORPUS_INDEX_ROUTE_MODES.join(" | ")}

Options (retire):
  --defer-cleanup        Retire and delete the engine indexes, but leave the
                         projection history for a later run of retire, which
                         deletes it (after other work that must not share the
                         database with it).
  --results-out <path>   wake-deferred: write each owed state's id, as read
                         before any wake, to this new private file (one JSON
                         line each, mode 0600); an existing file is refused.

Options (serve):
  --replacing <g|none>   The generation the flip replaces, as the operator expects
                         it; required with --apply.
  --max-proof-age-hours <n>
                         Oldest route proof accepted, from its pass's start
                         (default and most ${String(CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS)}).
  --accept-proof-age-hours <n>
                         Accept, for this run only, unrevoked route proofs
                         whose pass started up to n hours ago (above ${String(CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS)}, at
                         most ${String(CORPUS_INDEX_ROUTE_PROOF_ACCEPTED_AGE_MAX_HOURS)}). Only age is accepted: a revoked, never
                         proven, unattested or replaced route still refuses.
                         Name it on the dry run and on --apply alike; the
                         receipt records it. Contradicts --max-proof-age-hours.
  --give-up <country>    Give up, for this run only, the copies of this country
                         (repeatable), e.g. USA: the generation to serve holds
                         none of it, so its route needs no proof and its loss
                         is accepted. Only for a generation that routes any
                         country; refused for a country it holds or never
                         names. Name it on the dry run and on --apply alike;
                         the receipt records it.

Options (serve, parity):
  --exempt-minutes <n>   Serving applies newer than this many minutes are the
                         candidate's expected lag (default ${String(PARITY_DEFAULT_EXEMPT_MINUTES)}; serve --apply
                         takes the default only). Legislation exempts none.
  --coverage-pages <n>   Coverage pages of ${String(PARITY_COVERAGE_PAGE)} serving copies to read
                         (default ${String(PARITY_DEFAULT_COVERAGE_PAGES)} for parity, ${String(PARITY_MAX_COVERAGE_PAGES)} for serve, at most
                         ${String(PARITY_MAX_COVERAGE_PAGES)}); a walk that does not reach the end leaves
                         the verdict undecided.

Options (parity):
  --coverage-from <e>    Resume a walk after serving entity e (or "start");
                         a resumed walk never proves the verdict.
  --list                 Also print up to 50 decisions of each kind by id.

Options (seed, walk-dates):
  --pages <n>            Pages of ${String(SEED_PAGE_LIMIT)} canonical rows to walk (default
                         ${String(SEED_DEFAULT_PAGES)}, at most ${String(SEED_MAX_PAGES)}); the next run resumes.

Options (prove):
  --hours <n>            Hours to walk (default and most ${String(PROVE_MAX_HOURS)}).
  --until-current        Walk only the routes whose proof is not current
                         (again once one is revoked or expires), and stop as
                         soon as every route of every proven generation is
                         current.
  --only-requested       Prove the named generation alone: not the serving
                         one, nor the one the latest flip demoted.
  --concurrency <n>      Pages walked at once, over every route and range
                         (default ${String(PROVE_DEFAULT_CONCURRENCY)}, at most ${String(PROVE_MAX_CONCURRENCY)}).
  --ranges <n>           Key ranges a route's new pass is split into, each
                         walked on its own (default ${String(PROVE_DEFAULT_RANGES)}, at most ${String(CORPUS_INDEX_ROUTE_PROOF_RANGES_MAX)});
                         a route whose last clean pass was small gets fewer.
  --route <index>        Walk only this route of the named generation
                         (repeatable); a route the generation does not declare
                         is refused. --until-current then stops once the named
                         routes are current.
  --renew-older-than <h> Renew each named route whose proof's pass started
                         at least h hours ago (1 to ${String(CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS - 1)}): its open pass
                         resumes if it started less than h hours ago and
                         starts over otherwise. The route's proof stays read
                         until a new pass proves it; a route renewed less
                         than h hours ago is left alone, so a rerun
                         converges. Needs --route.

Exit codes (serve): 0 flipped (or, dry run, every check passed), 3 parity
regressions, 4 undecided, 10 registry, 11 route proofs, 12 seeding, 13 engine
evidence, 14 busy (a fence or read timed out; nothing changed), 15 a country
that cannot be given up, 1 refused.
Exit codes (parity): 0 no regression, 3 regressions, 4 undecided, 1 refused.
Exit codes (seed): 0 every route seeded, 5 page budget spent, 6 paused by
the database-load brake (after 15 minutes of waiting), 7 next row held by a
writer, or locks refused past 15 minutes, 8 a route appeared after the pass
began, 9 a route walked by decision date has no completed walk (run
walk-dates), 1 refused.
Exit codes (walk-dates): 0 every walk completed, 5 page budget spent, 6
paused by the database-load brake (after 15 minutes of waiting), 7 next
decision held by a writer, or locks refused past 15 minutes, 10 the
generation held states of a route before its walk began (build the next
generation), 1 refused.
Exit codes (prove): 0 every route of every proven generation current, 5 hours
spent with a route not current, 6 paused by the database-load brake, 7 locks
refused past 15 minutes (a flip holds the projection fence), 8 a route set
aside (not attested, index missing or unknown documents), 9 a route failed
repeatedly, 1 refused.
Exit codes (wake-deferred): 0 nothing left owed (or, dry run, the count was
read), 7 states held by a writer or a batch cap left owed, or the owed set
changed while --results-out read it (rerun), 14 busy (a
lock, such as a flip's fence, refused within its timeout; rerun), 1 refused.
Exit codes (retire): 0 retired and cleaned up, or with --defer-cleanup retired
with its history left for a later run (or, dry run, nothing refuses it), 6 paused by the database-load brake (run it again to resume), 10
registry, 11 a flip within the keep window, 12 a jurisdiction pointer, 13 a
runner holds leases, 14 busy (nothing changed, or the cleanup's locks
refused past 15 minutes: run it again to resume), 15 engine, 1 refused.
`;

/** The retire receipt's reason column holds this many characters. */
const RETIRE_REASON_MAX_LENGTH = 2048;
/** Rows of each kind one retired-history page deletes at most. */
const RETIRE_PAGE_LIMIT = CORPUS_INDEX_RETIRED_HISTORY_PAGE_SIZE;
/** How often the cleanup prints its progress, in pages. */
const RETIRE_PROGRESS_EVERY_PAGES = 100;

/** The most rows the registry holds; it has a handful per family. */
const REGISTRY_ROWS_MAX = 200;
/** One more row than that shows that a read is not the whole registry. */
const REGISTRY_READ_LIMIT = REGISTRY_ROWS_MAX + 1;
/** Budget for the write beyond its lane wait: re-check, flip, audit. */
const APPLY_TIMEOUT_MS = 60_000;
/** How long an operator write queues for the lane: past a scheduled tick, short of a long pass. */
const APPLY_LANE_WAIT_MS = 10 * 60_000;
const APPLY_QUERY_TIMEOUT_MS = 10_000;

const MODES = { dryRun: "dry_run", apply: "apply" } as const;
type Mode = (typeof MODES)[keyof typeof MODES];

const ACCESS = { read: "read", write: "write" } as const;
type Access = (typeof ACCESS)[keyof typeof ACCESS];

type GenerationTarget = { family: CorpusFamily; generation: string };

class CorpusGenerationUsageError extends TaggedError(
  "CorpusGenerationUsageError",
)<{ message: string }> {}

class CorpusGenerationUndeclaredError extends TaggedError(
  "CorpusGenerationUndeclaredError",
)<{ message: string; family: CorpusFamily; generation: string }> {}

class CorpusGenerationRetiringError extends TaggedError(
  "CorpusGenerationRetiringError",
)<{ message: string; family: CorpusFamily; generation: string }> {}

class CorpusGenerationRetiredError extends TaggedError(
  "CorpusGenerationRetiredError",
)<{ message: string; family: CorpusFamily; generation: string }> {}

class CorpusGenerationContractMismatchError extends TaggedError(
  "CorpusGenerationContractMismatchError",
)<{
  message: string;
  family: CorpusFamily;
  generation: string;
  registeredDigest: string;
  declaredDigest: string;
}> {}

class CorpusGenerationSearchEndpointMissingError extends TaggedError(
  "CorpusGenerationSearchEndpointMissingError",
)<{ message: string }> {}

class CorpusGenerationUnknownRouteError extends TaggedError(
  "CorpusGenerationUnknownRouteError",
)<{
  message: string;
  family: CorpusFamily;
  generation: string;
  unknown: string[];
  declared: string[];
}> {}

export class CorpusGenerationLaneBusyError extends TaggedError(
  "CorpusGenerationLaneBusyError",
)<{ message: string }> {}

type RegistryRefusal =
  | CorpusGenerationRetiringError
  | CorpusGenerationRetiredError
  | CorpusGenerationContractMismatchError;

type ParityRefusal =
  CorpusIndexFlipPairRefusedError | CorpusIndexFlipParityReadError;

type CorpusGenerationRefusal =
  | CorpusGenerationUsageError
  | CorpusGenerationUndeclaredError
  | RegistryRefusal
  | CorpusGenerationSearchEndpointMissingError
  | ParityRefusal
  | CorpusGenerationUnknownRouteError
  | CorpusGenerationLaneBusyError
  | CorpusIndexRouteModeRefusedError
  | CorpusIndexProjectionFenceBusyError;

/** A target the code declares, with the manifest it is bound to. */
type DeclaredTarget = GenerationTarget & {
  manifest: CorpusIndexManifest;
  manifestDigest: string;
};

type CorpusGenerationCommand =
  | { type: "status" }
  | { type: "register"; target: DeclaredTarget; mode: Mode }
  | {
      type: "serve";
      target: DeclaredTarget;
      mode: Mode;
      replacing:
        { type: "unchecked" } | { type: "named"; generation: string | null };
      receipt: { actor: string; reason: string } | null;
      exemptMinutes: number;
      coveragePages: number;
      proofAge: CorpusIndexFlipProofAge;
      giveUp: readonly string[];
    }
  | {
      type: "parity";
      target: DeclaredTarget;
      exemptMinutes: number;
      coveragePages: number;
      coverageFrom: CorpusIndexFlipCoverageCursor | null;
      listDecisions: boolean;
    }
  | { type: "seed"; target: DeclaredTarget; pages: number }
  | {
      type: "walk-dates";
      target: DeclaredTarget;
      /** The routes the generation walks by date, in the order walked. */
      routes: readonly string[];
      pages: number;
    }
  | {
      type: "prove";
      target: DeclaredTarget;
      hours: number;
      untilCurrent: boolean;
      onlyRequested: boolean;
      concurrency: number;
      ranges: number;
      selection: CorpusIndexRouteProofSelection;
    }
  | {
      type: "retire";
      target: DeclaredTarget;
      mode: Mode;
      receipt: { actor: string; reason: string } | null;
      /** Leave the projection history for a later run. */
      deferCleanup: boolean;
    }
  | {
      type: "wake-deferred";
      target: DeclaredTarget;
      wake: DeferredWakeTarget;
      mode: Mode;
      /** A private file the owed states' ids are written to; null for none. */
      resultsOut: string | null;
    }
  | { type: "projection-quarantine"; target: DeclaredTarget }
  | { type: "requeue-stalled-cleanup"; target: DeclaredTarget; mode: Mode }
  | {
      type: "route-mode";
      target: DeclaredTarget;
      jurisdiction: string;
      routeMode: CorpusIndexRouteMode;
      mode: Mode;
      receipt: { actor: string; reason: string } | null;
    }
  | { type: "stale-held"; target: DeclaredTarget; jurisdiction: string };

type GenerationRow = Pick<
  typeof corpusIndexGenerations.$inferSelect,
  | "family"
  | "generation"
  | "status"
  | "cluster"
  | "manifestDigest"
  | "updatedAt"
>;

const declaredTarget = (
  target: GenerationTarget,
): Result<DeclaredTarget, CorpusGenerationUndeclaredError> => {
  // The cluster declaration and the manifest set are bound at compile time
  // (`corpus-generation-contract.ts`), so a declared cluster means a manifest.
  if (
    parseCorpusIndexClusterForGeneration(target.family, target.generation) ===
    null
  ) {
    return Result.err(
      new CorpusGenerationUndeclaredError({
        message: `${target.family}/${target.generation} is not a generation the code declares; add its manifest before registering or serving it`,
        ...target,
      }),
    );
  }
  const manifest = requireCorpusIndexManifest(target.family, target.generation);
  return Result.ok({
    ...target,
    manifest,
    manifestDigest: corpusIndexManifestDigest(manifest),
  });
};

const COMMAND_NAMES = [
  "status",
  "register",
  "serve",
  "parity",
  "seed",
  "walk-dates",
  "prove",
  "retire",
  "wake-deferred",
  "projection-quarantine",
  "requeue-stalled-cleanup",
  "route-mode",
  "stale-held",
] as const;

const usageError = (message: string) =>
  Result.err(new CorpusGenerationUsageError({ message }));

/** Why `seed`'s or `walk-dates`' options do not fit the command, or null when they do. */
const seedOptionRefusal = (
  name: (typeof COMMAND_NAMES)[number],
  values: {
    pages?: string | undefined;
    apply?: boolean | undefined;
    "dry-run"?: boolean | undefined;
  },
): string | null => {
  if (name !== "seed" && name !== "walk-dates") {
    return values.pages === undefined
      ? null
      : "--pages belongs to seed and walk-dates.";
  }
  return values.apply === true || values["dry-run"] === true
    ? `${name} writes only desired states a writer owes; it takes no --apply or --dry-run.`
    : null;
};

/** The options `parseArgs` reads, as the command parsers see them. */
type CommandValues = {
  family?: string | undefined;
  generation?: string | undefined;
  apply?: boolean | undefined;
  "dry-run"?: boolean | undefined;
  "exempt-minutes"?: string | undefined;
  "coverage-pages"?: string | undefined;
  "coverage-from"?: string | undefined;
  list?: boolean | undefined;
  pages?: string | undefined;
  replacing?: string | undefined;
  actor?: string | undefined;
  reason?: string | undefined;
  "max-proof-age-hours"?: string | undefined;
  "accept-proof-age-hours"?: string | undefined;
  "give-up"?: string[] | undefined;
  "defer-cleanup"?: boolean | undefined;
  hours?: string | undefined;
  "until-current"?: boolean | undefined;
  "only-requested"?: boolean | undefined;
  concurrency?: string | undefined;
  ranges?: string | undefined;
  route?: string[] | undefined;
  "renew-older-than"?: string | undefined;
  "results-out"?: string | undefined;
  jurisdiction?: string | undefined;
  mode?: string | undefined;
};

/** Why `prove`'s options do not fit the command, or null when they do. */
const proveOptionRefusal = (
  name: (typeof COMMAND_NAMES)[number],
  values: CommandValues,
): string | null => {
  if (name === "prove") {
    if (values.apply === true || values["dry-run"] === true) {
      return "prove writes only route proofs and the repairs a census owes; it takes no --apply or --dry-run.";
    }
    return values["renew-older-than"] !== undefined &&
      values.route === undefined
      ? "--renew-older-than needs --route: name each route to renew; a whole generation is never renewed at once."
      : null;
  }
  return values.hours !== undefined ||
    values["until-current"] === true ||
    values["only-requested"] === true ||
    values.concurrency !== undefined ||
    values.ranges !== undefined ||
    values.route !== undefined ||
    values["renew-older-than"] !== undefined
    ? "--hours, --until-current, --only-requested, --concurrency, --ranges, --route and --renew-older-than belong to prove."
    : null;
};

/** Why an option only one command takes was given to another, or null. */
const singleCommandOptionRefusal = (
  name: (typeof COMMAND_NAMES)[number],
  values: CommandValues,
): string | null => {
  if (name !== "retire" && values["defer-cleanup"] === true) {
    return "--defer-cleanup belongs to retire.";
  }
  if (name !== "serve" && values["give-up"] !== undefined) {
    return "--give-up belongs to serve.";
  }
  if (name !== "route-mode" && values.mode !== undefined) {
    return "--mode belongs to route-mode.";
  }
  if (
    name !== "route-mode" &&
    name !== "stale-held" &&
    values.jurisdiction !== undefined
  ) {
    return "--jurisdiction belongs to route-mode and stale-held.";
  }
  return name !== "wake-deferred" && values["results-out"] !== undefined
    ? "--results-out belongs to wake-deferred."
    : null;
};

/** Commands that take serve's receipt (--actor, --reason) and nothing else of serve's. */
const RECEIPT_ONLY_COMMANDS: ReadonlySet<(typeof COMMAND_NAMES)[number]> =
  new Set(["retire", "route-mode"]);

/** Commands that only read, so take no --apply or --dry-run. */
const READ_ONLY_COMMANDS: ReadonlySet<(typeof COMMAND_NAMES)[number]> = new Set(
  ["parity", "projection-quarantine", "stale-held"],
);

/** Why the options do not fit the named command, or null when they do. */
const commandOptionRefusal = (
  name: (typeof COMMAND_NAMES)[number],
  values: CommandValues,
): string | null => {
  const walkOptions =
    values["exempt-minutes"] !== undefined ||
    values["coverage-pages"] !== undefined;
  const parityOptions =
    values["coverage-from"] !== undefined || values.list === true;
  const receiptOptions =
    values.actor !== undefined || values.reason !== undefined;
  const proofAgeOptions =
    values["max-proof-age-hours"] !== undefined ||
    values["accept-proof-age-hours"] !== undefined;
  const serveOptions =
    receiptOptions || values.replacing !== undefined || proofAgeOptions;
  const proveRefusal = proveOptionRefusal(name, values);
  if (proveRefusal !== null) {
    return proveRefusal;
  }
  const ownedOptionRefusal = singleCommandOptionRefusal(name, values);
  if (ownedOptionRefusal !== null) {
    return ownedOptionRefusal;
  }
  if (name === "status") {
    return values.family === undefined &&
      values.generation === undefined &&
      values.apply !== true &&
      !walkOptions &&
      !parityOptions &&
      !serveOptions
      ? null
      : "status takes no options.";
  }
  if (name !== "parity" && name !== "serve" && walkOptions) {
    return "--exempt-minutes and --coverage-pages belong to serve and parity.";
  }
  if (name !== "parity" && parityOptions) {
    return "--coverage-from and --list belong to parity.";
  }
  if (RECEIPT_ONLY_COMMANDS.has(name)) {
    return values.replacing === undefined && !proofAgeOptions
      ? null
      : "--replacing, --max-proof-age-hours and --accept-proof-age-hours belong to serve.";
  }
  if (name !== "serve" && serveOptions) {
    return "--replacing, --actor, --reason, --max-proof-age-hours and --accept-proof-age-hours belong to serve (--actor and --reason also to retire and route-mode).";
  }
  if (
    READ_ONLY_COMMANDS.has(name) &&
    (values.apply === true || values["dry-run"] === true)
  ) {
    return `${name} only reads; it takes no --apply or --dry-run.`;
  }
  return seedOptionRefusal(name, values);
};

/** `prove`: its budget, its pace and the routes it walks. */
const parseProveCommand = (
  target: DeclaredTarget,
  values: CommandValues,
): Result<CorpusGenerationCommand, CorpusGenerationUsageError> => {
  const hours = parseWholeNumber(
    values.hours,
    PROVE_DEFAULT_HOURS,
    PROVE_MAX_HOURS,
  );
  const concurrency = parseWholeNumber(
    values.concurrency,
    PROVE_DEFAULT_CONCURRENCY,
    PROVE_MAX_CONCURRENCY,
  );
  if (hours === null || hours === 0) {
    return usageError(
      `--hours must be a whole number from 1 to ${String(PROVE_MAX_HOURS)}.`,
    );
  }
  if (concurrency === null || concurrency === 0) {
    return usageError(
      `--concurrency must be a whole number from 1 to ${String(PROVE_MAX_CONCURRENCY)}.`,
    );
  }
  const ranges = parseWholeNumber(
    values.ranges,
    PROVE_DEFAULT_RANGES,
    CORPUS_INDEX_ROUTE_PROOF_RANGES_MAX,
  );
  if (ranges === null || ranges === 0) {
    return usageError(
      `--ranges must be a whole number from 1 to ${String(CORPUS_INDEX_ROUTE_PROOF_RANGES_MAX)}.`,
    );
  }
  const routes = values.route;
  if (routes?.some((route) => route.length === 0) === true) {
    return usageError("--route needs a route (index) id.");
  }
  const renewOlderThan = values["renew-older-than"];
  const renewOlderThanHours =
    renewOlderThan === undefined
      ? null
      : parseWholeNumber(
          renewOlderThan,
          0,
          CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS - 1,
        );
  if (
    renewOlderThan !== undefined &&
    (renewOlderThanHours === null || renewOlderThanHours === 0)
  ) {
    return usageError(
      `--renew-older-than must be a whole number of hours from 1 to ${String(CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS - 1)}.`,
    );
  }
  return Result.ok({
    type: "prove",
    target,
    hours,
    untilCurrent: values["until-current"] === true,
    onlyRequested: values["only-requested"] === true,
    concurrency,
    ranges,
    selection:
      routes === undefined
        ? { type: "every_route" }
        : {
            type: "routes",
            indexIds: [...new Set(routes)],
            renewOlderThanHours,
          },
  });
};

/**
 * `serve`'s proof age: the maximum age, tightened by `--max-proof-age-hours`,
 * or the operator's acceptance of older unrevoked proofs for this one run.
 */
const parseServeProofAge = (
  values: CommandValues,
): Result<CorpusIndexFlipProofAge, CorpusGenerationUsageError> => {
  const accepted = values["accept-proof-age-hours"];
  if (accepted !== undefined) {
    if (values["max-proof-age-hours"] !== undefined) {
      return usageError(
        "--accept-proof-age-hours and --max-proof-age-hours contradict each other; pass one.",
      );
    }
    const hours = parseWholeNumber(
      accepted,
      0,
      CORPUS_INDEX_ROUTE_PROOF_ACCEPTED_AGE_MAX_HOURS,
    );
    const acceptance =
      hours === null ? null : acceptCorpusIndexRouteProofAge(hours);
    return acceptance === null
      ? usageError(
          `--accept-proof-age-hours must be a whole number of hours above ${String(CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS)} (proofs that young are current without it) and at most ${String(CORPUS_INDEX_ROUTE_PROOF_ACCEPTED_AGE_MAX_HOURS)}.`,
        )
      : Result.ok({ type: "operator_acceptance", acceptance });
  }
  const maxAgeHours = parseWholeNumber(
    values["max-proof-age-hours"],
    CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
    CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
  );
  return maxAgeHours === null || maxAgeHours === 0
    ? usageError(
        `--max-proof-age-hours must be a whole number from 1 to ${String(CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS)}.`,
      )
    : Result.ok({ type: "maximum_age", maxAgeHours });
};

const parseServeCommand = (
  target: DeclaredTarget,
  mode: Mode,
  values: CommandValues,
  {
    exemptMinutes,
    coveragePages,
  }: { exemptMinutes: number; coveragePages: number },
): Result<CorpusGenerationCommand, CorpusGenerationUsageError> => {
  const proofAge = parseServeProofAge(values);
  if (proofAge.isErr()) {
    return Result.err(proofAge.error);
  }
  const giveUp = new Set(values["give-up"]);
  if (
    [...giveUp].some(
      (country) =>
        country !== country.toUpperCase() ||
        !isCorpusIndexJurisdiction(country),
    )
  ) {
    return usageError("--give-up needs an uppercase country code, e.g. USA.");
  }
  const replacing =
    values.replacing === undefined
      ? ({ type: "unchecked" } as const)
      : ({
          type: "named",
          generation: values.replacing === "none" ? null : values.replacing,
        } as const);
  const receipt =
    values.actor === undefined || values.reason === undefined
      ? null
      : { actor: values.actor, reason: values.reason.trim() };
  if (mode === MODES.apply && exemptMinutes !== PARITY_DEFAULT_EXEMPT_MINUTES) {
    return usageError(
      `serve --apply exempts the decided ${String(PARITY_DEFAULT_EXEMPT_MINUTES)} minutes only; another --exempt-minutes is for parity and dry runs.`,
    );
  }
  if (mode === MODES.apply) {
    if (replacing.type === "unchecked" || receipt === null) {
      return usageError(
        "serve --apply needs --replacing (the generation serving now, or none), --actor and --reason.",
      );
    }
    if (!RECEIPT_ACTOR.test(receipt.actor) || receipt.reason.length === 0) {
      return usageError(
        "--actor must be a lowercase id (letters, digits, :._@/-) and --reason must not be empty.",
      );
    }
  }
  return Result.ok({
    type: "serve",
    target,
    mode,
    replacing,
    receipt,
    exemptMinutes,
    coveragePages,
    proofAge: proofAge.value,
    giveUp: [...giveUp],
  });
};

const parseRetireCommand = (
  target: DeclaredTarget,
  mode: Mode,
  values: CommandValues,
): Result<CorpusGenerationCommand, CorpusGenerationUsageError> => {
  const receipt =
    values.actor === undefined || values.reason === undefined
      ? null
      : { actor: values.actor, reason: values.reason.trim() };
  if (mode === MODES.apply) {
    if (receipt === null) {
      return usageError("retire --apply needs --actor and --reason.");
    }
    if (
      !RECEIPT_ACTOR.test(receipt.actor) ||
      receipt.reason.length === 0 ||
      receipt.reason.length > RETIRE_REASON_MAX_LENGTH
    ) {
      return usageError(
        `--actor must be a lowercase id (letters, digits, :._@/-) and --reason must hold 1 to ${String(RETIRE_REASON_MAX_LENGTH)} characters.`,
      );
    }
  }
  return Result.ok({
    type: "retire",
    target,
    mode,
    receipt,
    deferCleanup: values["defer-cleanup"] === true,
  });
};

/** `seed` and `walk-dates`: a page budget, and for a walk the routes it walks. */
const parseSeedingCommand = (
  name: "seed" | "walk-dates",
  target: DeclaredTarget,
  values: CommandValues,
): Result<CorpusGenerationCommand, CorpusGenerationUsageError> => {
  const pages = parseWholeNumber(
    values.pages,
    SEED_DEFAULT_PAGES,
    SEED_MAX_PAGES,
  );
  if (pages === null || pages === 0) {
    return usageError(
      `--pages must be a whole number from 1 to ${String(SEED_MAX_PAGES)}.`,
    );
  }
  if (name === "seed") {
    return Result.ok({ type: "seed", target, pages });
  }
  const routes = corpusIndexDateWalkedRoutes(target.manifest);
  return routes.length === 0
    ? usageError(
        `${target.family}/${target.generation} walks no route by decision date; run seed.`,
      )
    : Result.ok({ type: "walk-dates", target, routes, pages });
};

const parseCorpusGenerationCommand = (
  args: readonly string[],
): Result<
  CorpusGenerationCommand,
  CorpusGenerationUsageError | CorpusGenerationUndeclaredError
> => {
  const parsed = Result.try({
    try: () =>
      parseArgs({
        args: [...args],
        allowPositionals: true,
        strict: true,
        options: {
          family: { type: "string" },
          generation: { type: "string" },
          apply: { type: "boolean" },
          "dry-run": { type: "boolean" },
          "exempt-minutes": { type: "string" },
          "coverage-pages": { type: "string" },
          "coverage-from": { type: "string" },
          list: { type: "boolean" },
          pages: { type: "string" },
          replacing: { type: "string" },
          actor: { type: "string" },
          reason: { type: "string" },
          "max-proof-age-hours": { type: "string" },
          "accept-proof-age-hours": { type: "string" },
          "give-up": { type: "string", multiple: true },
          "defer-cleanup": { type: "boolean" },
          "results-out": { type: "string" },
          hours: { type: "string" },
          "until-current": { type: "boolean" },
          "only-requested": { type: "boolean" },
          concurrency: { type: "string" },
          ranges: { type: "string" },
          route: { type: "string", multiple: true },
          "renew-older-than": { type: "string" },
          jurisdiction: { type: "string" },
          mode: { type: "string" },
        },
      }),
    catch: (cause) =>
      new CorpusGenerationUsageError({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });
  if (parsed.isErr()) {
    return Result.err(parsed.error);
  }
  const { positionals, values } = parsed.value;
  const name = COMMAND_NAMES.find(
    (candidate) => positionals.length === 1 && positionals.at(0) === candidate,
  );
  if (name === undefined) {
    return usageError(
      "Name exactly one command: status, register, serve, parity, seed, walk-dates, prove, retire, wake-deferred, projection-quarantine, requeue-stalled-cleanup, route-mode or stale-held.",
    );
  }
  if (values.apply === true && values["dry-run"] === true) {
    return usageError("--apply and --dry-run contradict each other; pass one.");
  }
  const optionRefusal = commandOptionRefusal(name, values);
  if (optionRefusal !== null) {
    return usageError(optionRefusal);
  }
  if (name === "status") {
    return Result.ok({ type: "status" });
  }
  const seedRefusal = seedOptionRefusal(name, values);
  if (seedRefusal !== null) {
    return usageError(seedRefusal);
  }
  const family = parseCorpusFamily(values.family);
  if (family === null) {
    return usageError(`--family must be one of ${CORPUS_FAMILIES.join(", ")}.`);
  }
  if (values.generation === undefined || values.generation.length === 0) {
    return usageError("--generation needs a value.");
  }
  const target = declaredTarget({ family, generation: values.generation });
  if (target.isErr()) {
    return Result.err(target.error);
  }
  const mode = values.apply === true ? MODES.apply : MODES.dryRun;
  if (
    values["exempt-minutes"] !== undefined &&
    CORPUS_INDEX_FLIP_LAG[family] === "never_exempt"
  ) {
    return usageError(
      `--exempt-minutes does not belong to ${family}: its flips exempt no lag.`,
    );
  }
  const exemptMinutes = parseWholeNumber(
    values["exempt-minutes"],
    PARITY_DEFAULT_EXEMPT_MINUTES,
    PARITY_MAX_EXEMPT_MINUTES,
  );
  if (exemptMinutes === null) {
    return usageError(
      `--exempt-minutes must be a whole number from 0 to ${String(PARITY_MAX_EXEMPT_MINUTES)}.`,
    );
  }
  const coveragePages = parseWholeNumber(
    values["coverage-pages"],
    PARITY_DEFAULT_COVERAGE_PAGES,
    PARITY_MAX_COVERAGE_PAGES,
  );
  if (coveragePages === null) {
    return usageError(
      `--coverage-pages must be a whole number from 0 to ${String(PARITY_MAX_COVERAGE_PAGES)}.`,
    );
  }
  switch (name) {
    case "register":
      return Result.ok({ type: "register", target: target.value, mode });
    case "serve":
      // A flip must read every serving state, so it walks as far as allowed
      // unless told otherwise.
      return parseServeCommand(target.value, mode, values, {
        exemptMinutes,
        coveragePages:
          values["coverage-pages"] === undefined
            ? PARITY_MAX_COVERAGE_PAGES
            : coveragePages,
      });
    case "parity": {
      const coverageFrom = parseCoverageCursor(values["coverage-from"]);
      if (coverageFrom === "malformed") {
        return usageError("--coverage-from must be an entity id or start.");
      }
      return Result.ok({
        type: "parity",
        target: target.value,
        exemptMinutes,
        coveragePages,
        coverageFrom,
        listDecisions: values.list === true,
      });
    }
    case "retire":
      return parseRetireCommand(target.value, mode, values);
    case "wake-deferred": {
      const retrieval = corpusIndexRevisionRetrieval(target.value.manifest);
      if (retrieval.type !== "stored") {
        return usageError(
          `${target.value.family}/${target.value.generation} does not store its revision on its hits; its appends wait for an older revision's delete by design, so there is nothing to wake.`,
        );
      }
      const resultsOut = values["results-out"] ?? null;
      if (resultsOut === "") {
        return usageError("--results-out needs a file path.");
      }
      return Result.ok({
        type: "wake-deferred",
        target: target.value,
        wake: {
          family: target.value.family,
          generation: target.value.generation,
          retrieval,
        },
        mode,
        resultsOut,
      });
    }
    case "seed":
    case "walk-dates":
      return parseSeedingCommand(name, target.value, values);
    case "prove":
      return parseProveCommand(target.value, values);
    case "projection-quarantine":
      return Result.ok({ type: "projection-quarantine", target: target.value });
    case "requeue-stalled-cleanup":
      return Result.ok({
        type: "requeue-stalled-cleanup",
        target: target.value,
        mode,
      });
    case "route-mode":
      return parseRouteModeCommand(target.value, mode, values);
    case "stale-held":
      return parseStaleHeldCommand(target.value, values);
    default:
      name satisfies never;
      return panic(`Unhandled command: ${String(name)}`);
  }
};

/** `stale-held`: one declared jurisdiction of a case-law generation. */
const parseStaleHeldCommand = (
  target: DeclaredTarget,
  values: CommandValues,
): Result<CorpusGenerationCommand, CorpusGenerationUsageError> => {
  if (target.family !== "case_law") {
    return usageError("stale-held reads case-law routes only.");
  }
  const jurisdiction = values.jurisdiction?.toUpperCase();
  if (jurisdiction === undefined || !isCaseLawJurisdiction(jurisdiction)) {
    return usageError(
      `stale-held needs --jurisdiction, one of ${CASE_LAW_JURISDICTIONS.join(", ")}.`,
    );
  }
  return Result.ok({ type: "stale-held", target, jurisdiction });
};

const parseRouteModeCommand = (
  target: DeclaredTarget,
  mode: Mode,
  values: CommandValues,
): Result<CorpusGenerationCommand, CorpusGenerationUsageError> => {
  const jurisdiction = values.jurisdiction?.toUpperCase();
  if (jurisdiction === undefined || jurisdiction.length === 0) {
    return usageError("route-mode needs --jurisdiction, e.g. USA.");
  }
  const routeMode = parseCorpusIndexRouteMode(values.mode);
  if (routeMode === null) {
    return usageError(
      `route-mode needs --mode, one of ${CORPUS_INDEX_ROUTE_MODES.join(", ")}.`,
    );
  }
  const receipt =
    values.actor === undefined || values.reason === undefined
      ? null
      : { actor: values.actor, reason: values.reason.trim() };
  if (mode === MODES.apply) {
    if (receipt === null) {
      return usageError("route-mode --apply needs --actor and --reason.");
    }
    if (
      !RECEIPT_ACTOR.test(receipt.actor) ||
      receipt.reason.length === 0 ||
      receipt.reason.length > RETIRE_REASON_MAX_LENGTH
    ) {
      return usageError(
        `--actor must be a lowercase id (letters, digits, :._@/-) and --reason must hold 1 to ${String(RETIRE_REASON_MAX_LENGTH)} characters.`,
      );
    }
  }
  return Result.ok({
    type: "route-mode",
    target,
    jurisdiction,
    routeMode,
    mode,
    receipt,
  });
};

const WHOLE_NUMBER = /^\d{1,5}$/u;

/** The receipt's actor shape, as its CHECK constraint states it. */
const RECEIPT_ACTOR = /^[a-z0-9][a-z0-9:._@/-]{0,127}$/u;

const parseWholeNumber = (
  raw: string | undefined,
  fallback: number,
  max: number,
): number | null => {
  if (raw === undefined) {
    return fallback;
  }
  if (!WHOLE_NUMBER.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return value <= max ? value : null;
};

const COVERAGE_CURSOR =
  /^(?<after>start|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;

const parseCoverageCursor = (
  raw: string | undefined,
): CorpusIndexFlipCoverageCursor | null | "malformed" => {
  if (raw === undefined) {
    return null;
  }
  const match = COVERAGE_CURSOR.exec(raw);
  const after = match?.groups?.["after"];
  if (after === undefined) {
    return "malformed";
  }
  return { after: after === "start" ? null : after };
};

type RowLock = "none" | "update";

/** A plan made from part of the registry could retire or serve the wrong index. */
const wholeRegistry = <TRow>(rows: TRow[]): TRow[] =>
  rows.length > REGISTRY_ROWS_MAX
    ? panic("The corpus index registry holds more rows than one read takes", {
        cap: REGISTRY_ROWS_MAX,
      })
    : rows;

const readFamilyRowsTx = async (
  tx: Transaction,
  family: CorpusFamily,
  lock: RowLock,
): Promise<GenerationRow[]> => {
  const query = tx
    .select({
      family: corpusIndexGenerations.family,
      generation: corpusIndexGenerations.generation,
      status: corpusIndexGenerations.status,
      cluster: corpusIndexGenerations.cluster,
      manifestDigest: corpusIndexGenerations.manifestDigest,
      updatedAt: corpusIndexGenerations.updatedAt,
    })
    .from(corpusIndexGenerations)
    .where(eq(corpusIndexGenerations.family, family))
    .orderBy(corpusIndexGenerations.generation)
    .limit(REGISTRY_READ_LIMIT);
  switch (lock) {
    case "none":
      return wholeRegistry(await query);
    case "update":
      return wholeRegistry(await query.for("update"));
    default:
      lock satisfies never;
      return panic(`Unhandled row lock: ${String(lock)}`);
  }
};

const requireMatchingDigest = (
  row: GenerationRow,
  target: DeclaredTarget,
): Result<void, CorpusGenerationContractMismatchError> =>
  row.manifestDigest === target.manifestDigest
    ? Result.ok()
    : Result.err(
        new CorpusGenerationContractMismatchError({
          message: `${target.family}/${target.generation} is registered with manifest digest ${row.manifestDigest}, but the code declares ${target.manifestDigest}`,
          family: target.family,
          generation: target.generation,
          registeredDigest: row.manifestDigest,
          declaredDigest: target.manifestDigest,
        }),
      );

type RegisterPlan =
  | { type: "insert"; target: DeclaredTarget }
  | {
      type: "already_registered";
      target: DeclaredTarget;
      status: Extract<CorpusIndexGenerationStatus, "building" | "serving">;
    };

/** What `register` would do to the registry as `rows` holds it. */
const planRegister = (
  rows: readonly GenerationRow[],
  target: DeclaredTarget,
): Result<RegisterPlan, RegistryRefusal> => {
  const row = rows.find(({ generation }) => generation === target.generation);
  if (row === undefined) {
    return Result.ok({ type: "insert", target });
  }
  switch (row.status) {
    case "building":
    case "serving": {
      const digest = requireMatchingDigest(row, target);
      return digest.isErr()
        ? Result.err(digest.error)
        : Result.ok({ type: "already_registered", target, status: row.status });
    }
    case "retiring":
      return Result.err(
        new CorpusGenerationRetiringError({
          message: `${target.family}/${target.generation} is retiring; it is being rebuilt or rolled back, not registered anew`,
          family: target.family,
          generation: target.generation,
        }),
      );
    case "retired":
      return Result.err(
        new CorpusGenerationRetiredError({
          message: `${target.family}/${target.generation} is retired and cannot be registered again; declare a new generation`,
          family: target.family,
          generation: target.generation,
        }),
      );
    default:
      row.status satisfies never;
      return panic(`Unhandled generation status: ${String(row.status)}`);
  }
};

/** Runs `work` on a database handle: read-only for reports, under the lane for writes. */
export type WithCorpusDatabase = <T>(
  access: Access,
  work: (rootDb: CaseLawRootHandle) => Promise<T>,
) => Promise<Result<T, CorpusGenerationLaneBusyError>>;

/**
 * How each command reads through the read-only door. The three that can lead
 * back from a flip are never held: that way must stand open while the database
 * is under load. Seeding and walking dates only write, and a proof has a door
 * and a load brake of its own, so theirs is never asked.
 */
const COMMAND_READS = {
  status: "interactive",
  "stale-held": "interactive",
  "projection-quarantine": "interactive",
  parity: "paged",
  register: "interactive",
  serve: "self-governed",
  seed: "interactive",
  "walk-dates": "interactive",
  prove: "interactive",
  retire: "self-governed",
  "wake-deferred": "interactive",
  "requeue-stalled-cleanup": "interactive",
  "route-mode": "self-governed",
} as const satisfies Record<CorpusGenerationCommand["type"], CaseLawReadKind>;

const operatorDatabase =
  (reads: CaseLawReadKind): WithCorpusDatabase =>
  async (access, work) => {
    switch (access) {
      case "read": {
        const { rootDb } = await openCaseLawReadOnlySession({ reads });
        return Result.ok(await work(rootDb));
      }
      case "write": {
        // Bounded: the write queues behind a pass already running, outlasting
        // a scheduled tick, but refuses instead of queueing a flip for hours
        // behind a long operator pass.
        const ran = await enterCaseLawMaintenanceLane({
          mode: "bounded",
          laneWaitMs: APPLY_LANE_WAIT_MS,
          workTimeoutMs: APPLY_TIMEOUT_MS,
          signal: AbortSignal.timeout(APPLY_LANE_WAIT_MS + APPLY_TIMEOUT_MS),
          statementTimeout: APPLY_QUERY_TIMEOUT_MS,
          lockTimeout: APPLY_QUERY_TIMEOUT_MS,
          work: async ({ rootDb }) => await work(rootDb),
        });
        if (ran.status === "overran") {
          // The flip and the retire read a spent lane budget as this error
          // (`corpusIndexFlipBusyReasonOf`), before or after their transaction.
          return await Promise.reject(
            new DOMException(
              `The case-law maintenance lane's ${String(ran.workTimeoutMs)} ms work budget ran out`,
              "TimeoutError",
            ),
          );
        }
        return ran.status === "busy"
          ? Result.err(
              new CorpusGenerationLaneBusyError({
                message: `Another case-law maintenance pass (${describeMaintenanceLaneHolder(ran.holder)}) held the lane for ${APPLY_LANE_WAIT_MS / 60_000} minutes; retry once it finishes`,
              }),
            )
          : Result.ok(ran.value);
      }
      default:
        access satisfies never;
        return panic(`Unhandled database access: ${String(access)}`);
    }
  };

/**
 * Runs a long seeding run on the root handle, holding the case-law
 * maintenance lane for the run, as the backfill scripts do.
 */
type WithSeedingDatabase = <T>(
  work: (rootDb: CaseLawRootHandle) => Promise<T>,
) => Promise<T>;

const withSeedingLane: WithSeedingDatabase = async (work) => {
  const { rootDb } = await enterCaseLawMaintenanceLane();
  return await work(rootDb);
};

/** How the seed command meets the database-load brake. */
type SeedingBrake = {
  /** The page runtime; a test replaces its load reading. */
  createRuntime: typeof createScriptBackfillRuntime;
  /** How long a run waits on the brake before it stops with `braked`. */
  maxWaitMs: number;
  /** How long pages may keep losing lock waits in a row before it stops as busy. */
  maxLockWaitMs: number;
};

const SEEDING_BRAKE: SeedingBrake = {
  createRuntime: createScriptBackfillRuntime,
  maxWaitMs: 15 * 60_000,
  maxLockWaitMs: 15 * 60_000,
};

/**
 * The page pass's wait log, plus one operator line per lost lock wait, so a
 * run that waits on a writer says so before it either goes on or stops.
 */
const pageWaitLog =
  (write: (line: string) => void) => (record: BackfillWaitRecord) => {
    logBackfillWait(record);
    if (record.reason === "lock_wait" && record.action === "wait") {
      write(
        `a page waits on a lock${lockedRelation(record.relation)} held by a writer; walking it again in ${String(Math.ceil(record.sleepMs / 1000))} s`,
      );
    }
  };

const lockedRelation = (relation: string | null) =>
  relation === null ? "" : ` on ${relation}`;

/** The line a page pass ends with when locks stayed refused past its patience. */
const lockWaitStopLine = (
  error: BackfillLockWaitError,
  maxLockWaitMs: number,
) =>
  `a lock${lockedRelation(error.relation)} stayed held by a writer past ${String(Math.round(maxLockWaitMs / 60_000))} minutes; nothing of the refused page was written; rerun to resume`;

type ProofTransaction = IngestionTransactionRunner<Transaction>;

/**
 * Runs a proof run on its own session for `budgetMs` (and a grace to read the
 * report): no maintenance lane (see the header), every transaction under the
 * shared corpus schema lane, one at a time on the session.
 */
type WithProofDatabase = <T>(
  budgetMs: number,
  work: (runInTransaction: ProofTransaction) => Promise<T>,
) => Promise<T>;

const withProofSession: WithProofDatabase = async (budgetMs, work) => {
  const [{ withLongRunningConnection }, { runUnderCorpusSchemaLane }] =
    await Promise.all([
      import("@/api/db/long-running-connection"),
      import("@/api/db/corpus-schema-lane"),
    ]);
  const signal = AbortSignal.timeout(budgetMs + PROVE_SESSION_GRACE_MS);
  return await withLongRunningConnection(
    {
      statementTimeout: PROVE_STATEMENT_TIMEOUT_MS,
      lockTimeout: PROVE_LOCK_TIMEOUT_MS,
      signal,
    },
    async ({ db }) => {
      // Routes are walked at once, but one session runs one transaction at
      // a time: each waits for the one before it.
      let pending = Promise.resolve();
      const transaction = async <Value>(
        fn: (tx: Transaction) => Promise<Value>,
      ): Promise<Value> => {
        const current = pending.then(
          async () =>
            await runUnderCorpusSchemaLane({
              database: db,
              laneWaitMs: PROVE_LOCK_TIMEOUT_MS,
              signal,
              work: fn,
            }),
        );
        pending = Result.tryPromise(async () => await current).then(
          () => undefined,
        );
        return await current;
      };
      return await work(
        async (fn) => await withAggregateTransaction({ transaction }, fn),
      );
    },
  );
};

/** How the proof run meets the database-load brake. */
type ProofBrake = {
  /** Whether the database admits background work now. */
  readDecision: (
    runInTransaction: ProofTransaction,
  ) => Promise<"start" | "wait">;
  /** How long a run waits on the brake before it stops with `braked`. */
  maxWaitMs: number;
};

const PROOF_BRAKE: ProofBrake = {
  readDecision: async (runInTransaction) => {
    const config = loadGateHealthConfig();
    const verdict = await createDatabaseLoadVerdictReader({
      warn: logger.warn,
      db: { transaction: async (work) => await runInTransaction(work) },
      tableName: "corpus_index_projection_states",
      config,
    })();
    return decideStart(verdict, "backfill_batch", config).decision;
  },
  maxWaitMs: PROVE_PATIENCE_MS,
};

type CommandContext = {
  withDatabase: WithCorpusDatabase;
  withSeedingDatabase: WithSeedingDatabase;
  seedingBrake: SeedingBrake;
  withProofDatabase: WithProofDatabase;
  proofBrake: ProofBrake;
  proofClient: (
    manifest: CorpusIndexManifest,
  ) => Pick<CorpusIndexClient, "aggregate" | "readIndexIncarnation" | "search">;
  indexClient: (manifest: CorpusIndexManifest) => CorpusIndexFlipEngine;
  retireEngine: (manifest: CorpusIndexManifest) => CorpusIndexRetireEngine;
  searchEndpoint: (manifest: CorpusIndexManifest) => string | null;
  write: (line: string) => void;
  writeError: (line: string) => void;
};

const describeRow = ({
  family,
  generation,
  status,
  cluster,
  updatedAt,
}: GenerationRow): string =>
  [
    family.padEnd(12),
    generation.padEnd(18),
    status.padEnd(9),
    cluster.padEnd(5),
    updatedAt.toISOString(),
  ].join(" ");

const runStatus = async ({
  withDatabase,
  write,
}: CommandContext): Promise<Result<void, CorpusGenerationRefusal>> => {
  const rows = await withDatabase(
    ACCESS.read,
    async (rootDb) =>
      await rootDb.transaction(
        async (tx) =>
          await tx
            .select({
              family: corpusIndexGenerations.family,
              generation: corpusIndexGenerations.generation,
              status: corpusIndexGenerations.status,
              cluster: corpusIndexGenerations.cluster,
              manifestDigest: corpusIndexGenerations.manifestDigest,
              updatedAt: corpusIndexGenerations.updatedAt,
            })
            .from(corpusIndexGenerations)
            .orderBy(
              corpusIndexGenerations.family,
              corpusIndexGenerations.generation,
            )
            .limit(REGISTRY_READ_LIMIT),
      ),
  );
  if (rows.isErr()) {
    return Result.err(rows.error);
  }
  write(
    [
      "family".padEnd(12),
      "generation".padEnd(18),
      "status".padEnd(9),
      "cluster".padEnd(5),
      "updated_at",
    ].join(" "),
  );
  const registry = wholeRegistry(rows.value);
  for (const row of registry) {
    write(describeRow(row));
  }
  for (const family of CORPUS_FAMILIES) {
    if (
      !registry.some((row) => row.family === family && row.status === "serving")
    ) {
      write(`${family}: no generation serves`);
    }
  }
  return Result.ok();
};

const declaredLine = ({
  family,
  generation,
  manifest,
  manifestDigest,
}: DeclaredTarget) =>
  `checked: ${family}/${generation} is declared in code (cluster ${manifest.cluster}, manifest ${manifestDigest})`;

const modeLine = (mode: Mode, applied: string): string => {
  switch (mode) {
    case "dry_run":
      return "Dry run: nothing written. Re-run with --apply to perform it.";
    case "apply":
      return applied;
    default:
      mode satisfies never;
      return panic(`Unhandled mode: ${String(mode)}`);
  }
};

const planRegisterTx = async (tx: Transaction, target: DeclaredTarget) =>
  planRegister(await readFamilyRowsTx(tx, target.family, "none"), target);

const runRegister = async (
  context: CommandContext,
  { target, mode }: Extract<CorpusGenerationCommand, { type: "register" }>,
): Promise<Result<void, CorpusGenerationRefusal>> => {
  const { withDatabase, write } = context;
  write(`register ${target.family}/${target.generation} (${mode})`);
  write(declaredLine(target));
  const planned = await withDatabase(
    ACCESS.read,
    async (rootDb) =>
      await rootDb.transaction(async (tx) => await planRegisterTx(tx, target)),
  );
  if (planned.isErr()) {
    return Result.err(planned.error);
  }
  if (planned.value.isErr()) {
    return Result.err(planned.value.error);
  }
  const plan = planned.value.value;
  switch (plan.type) {
    case "already_registered":
      write(
        `checked: already registered as ${plan.status} with the declared manifest; nothing to do`,
      );
      return Result.ok();
    case "insert":
      write(`plan: register ${target.generation} as building`);
      break;
    default:
      plan satisfies never;
      return panic(`Unhandled register plan: ${String(plan)}`);
  }
  if (mode === MODES.dryRun) {
    write(modeLine(mode, ""));
    return Result.ok();
  }
  const applied = await withDatabase(
    ACCESS.write,
    async (rootDb) =>
      await rootDb.transaction(async (tx) => {
        // The activation fence first, as canonical writers take their source
        // lock before any registry row; it also serializes every
        // registration of the family, so the re-check needs no row lock, and
        // a row lock here would precede the projection mutation fence the
        // insert takes, which projection writers take before the row.
        await lockCorpusIndexGenerationActivationTx(tx, target.family);
        const locked = await planRegisterTx(tx, target);
        if (locked.isErr() || locked.value.type === "already_registered") {
          return locked;
        }
        await registerCorpusIndexGenerationTx(tx, target.manifest);
        await recordSystemAudit(tx, "system:corpus-generation-operator", {
          subject: createSafeId<"systemScriptRun">(),
          counts: { registered: 1, promoted: 0, demoted: 0 },
        });
        return locked;
      }),
  );
  if (applied.isErr()) {
    return Result.err(applied.error);
  }
  if (applied.value.isErr()) {
    return Result.err(applied.value.error);
  }
  write(
    modeLine(
      mode,
      applied.value.value.type === "insert"
        ? `Applied: ${target.family}/${target.generation} is registered as building.`
        : `Applied: nothing to do; ${target.family}/${target.generation} was registered meanwhile.`,
    ),
  );
  return Result.ok();
};

/** Exit codes of `serve`, one per class of refusal, so a wrapper can tell them apart. */
const SERVE_EXIT = {
  flipped: 0,
  parity: 3,
  undecided: 4,
  registry: 10,
  routeProofs: 11,
  seeding: 12,
  engine: 13,
  busy: 14,
  giveUp: 15,
} as const satisfies Record<string, number>;

const serveExitCode = ({ class: refusalClass }: CorpusIndexFlipRefusal) => {
  switch (refusalClass) {
    case "parity":
      return SERVE_EXIT.parity;
    case "undecided":
      return SERVE_EXIT.undecided;
    case "registry":
      return SERVE_EXIT.registry;
    case "route_proofs":
      return SERVE_EXIT.routeProofs;
    case "seeding":
      return SERVE_EXIT.seeding;
    case "engine":
      return SERVE_EXIT.engine;
    case "busy":
      return SERVE_EXIT.busy;
    case "give_up":
      return SERVE_EXIT.giveUp;
    default:
      refusalClass satisfies never;
      return panic(`Unhandled flip refusal class: ${String(refusalClass)}`);
  }
};

/** The proof age rule a run judges route proofs by, as one line. */
const proofAgeRuleLine = (age: CorpusIndexFlipProofAge): string => {
  switch (age.type) {
    case "maximum_age":
      return `proof age: a route proof is current while its pass started at most ${String(age.maxAgeHours)} h ago`;
    case "operator_acceptance":
      return `proof age: current by default while its pass started at most ${String(CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS)} h ago; the operator accepts unrevoked proofs up to ${String(age.acceptance.hours)} h for this run, recorded in the receipt`;
    default:
      age satisfies never;
      return panic("Unhandled flip proof age");
  }
};

const currentByLine = (
  currentBy: CurrentCorpusIndexRouteProof["currentBy"],
  age: CorpusIndexFlipProofAge,
): string => {
  switch (currentBy) {
    case "maximum_age":
      return "current by default";
    case "operator_acceptance":
      return age.type === "operator_acceptance"
        ? `current only by the operator's acceptance of ${String(age.acceptance.hours)} h`
        : panic("A proof current by an acceptance no run gave");
    default:
      currentBy satisfies never;
      return panic("Unhandled proof currency");
  }
};

/** What phase 1 found, line by line. */
const describePlan = (
  plan: Extract<CorpusIndexFlipPlan, { type: "flip" }>,
): string[] => [
  plan.serving === null
    ? `checked: no generation serves ${plan.request.family}; nothing to compare against`
    : `checked: ${plan.serving.generation} serves ${plan.request.family}; ${plan.request.candidate} is building`,
  proofAgeRuleLine(plan.request.proofAge),
  ...plan.proofs.map(
    ({
      indexId,
      incarnation,
      provenPassStartedAtUs,
      provenPassAgeUs,
      currentBy,
      inspected,
    }) =>
      `checked: ${indexId} proven by a pass started ${Temporal.Instant.fromEpochMilliseconds(Math.floor(Number(provenPassStartedAtUs) / 1000)).toString()}, ${corpusIndexRouteProofAgeHours(provenPassAgeUs)} h ago, ${currentByLine(currentBy, plan.request.proofAge)} (${String(inspected)} revisions), engine incarnation ${incarnation} still held`,
  ),
  ...plan.documents.map(
    ({ indexId, engine, expected, appliedRevisions }) =>
      `checked: ${indexId} holds ${String(engine)} documents in total, no fewer than its ${String(appliedRevisions)} applied revisions expect (${String(expected)}); a total, not a per-revision census`,
  ),
  ...(plan.walk === null
    ? []
    : [
        `checked: coverage walk read every state of ${plan.walk.pair.serving} (${String(plan.walk.coverage.walked)} in ${String(plan.walk.pages)} pages); none that wants an upsert without a state in ${plan.request.candidate}`,
      ]),
];

const behindCursorLine = (
  behind: CorpusIndexFlipParity["behindCursor"],
): string => {
  switch (behind.type) {
    case "read":
      return `behind the walk's cursor: ${String(behind.inserted)} states inserted since the walk began; ${String(behind.reread)} states probed again, ${String(behind.missing)} without a candidate state`;
    case "not_read":
      return "behind the walk's cursor: not read (the walk did not reach its end)";
    case "unprovable":
      return `behind the walk's cursor: cannot be proven (${behind.reason})`;
    default:
      behind satisfies never;
      return panic("Unhandled behind-cursor reading");
  }
};

/** The routes current under the fence only by the operator's acceptance. */
const acceptedProofsLine = ({
  proofAge,
  routeProofs,
}: Extract<CorpusIndexFlipOutcome, { type: "checked" }>["evidence"]) => {
  if (proofAge.type !== "operator_acceptance") {
    return "";
  }
  const accepted = routeProofs.filter(
    ({ currentBy }) => currentBy === "operator_acceptance",
  );
  return accepted.length === 0
    ? `; none relies on the operator's acceptance of ${String(proofAge.acceptedHours)} h`
    : `; ${String(accepted.length)} only by the operator's acceptance of ${String(proofAge.acceptedHours)} h (${accepted.map(({ indexId, provenPassAgeUs }) => `${indexId} ${corpusIndexRouteProofAgeHours(provenPassAgeUs)} h`).join(", ")})`;
};

/** What phase 2 decided under the fence, line by line. */
const describeOutcome = (
  outcome: Exclude<CorpusIndexFlipOutcome, { type: "already_serving" }>,
): string[] => {
  const { evidence } = outcome;
  return [
    ...(evidence.parity === null
      ? []
      : [
          `checked under the fence: no regression against ${evidence.from ?? "(none)"}; tail ${evidence.parity.tail.type === "read" ? `${String(evidence.parity.tail.walked)} states read` : evidence.parity.tail.type}; walked ${String(evidence.parity.walked.pending)} pending, ${String(evidence.parity.walked.blocked)} blocked, ${String(evidence.parity.walked.absent)} proven gone, ${String(evidence.parity.walked.atRisk)} with a delete in flight; ${String(evidence.parity.exempt)} exempt as lag younger than ${evidence.parity.watermark} (${String(evidence.parity.exemptMinutes)} minutes)`,
          `checked under the fence: ${behindCursorLine(evidence.parity.behindCursor)}`,
        ]),
    ...evidence.givenUp.map(
      ({ country, lostCopies }) =>
        `given up by the operator, recorded in the receipt: ${country} (${evidence.to} holds no copy; ${evidence.from ?? "no generation"} holds ${String(lostCopies)})`,
    ),
    `checked under the fence: ${String(evidence.routeProofs.length)} route proofs current and unchanged since the engine was read${acceptedProofsLine(evidence)}`,
    `checked under the fence: every route of ${evidence.to} seeded (${evidence.seedings.candidate.map(({ indexId, passNumber }) => `${indexId} pass ${String(passNumber)}`).join(", ")})`,
    ...(evidence.seedings.serving === null
      ? []
      : [
          `checked under the fence: every route of ${evidence.from ?? "(none)"} seeded (${evidence.seedings.serving.map(({ indexId, passNumber }) => `${indexId} pass ${String(passNumber)}`).join(", ")})`,
        ]),
    ...(outcome.type === "flipped"
      ? [
          `receipt ${outcome.receiptId}, evidence digest ${outcome.evidenceDigest} (computed by PostgreSQL from the stored row), audit run ${outcome.evidence.auditRun ?? "-"}`,
        ]
      : []),
  ];
};

type FlipAnswer = Awaited<ReturnType<typeof runCorpusIndexGenerationFlip>>;

/** What became of the generation the flip replaced, and whether it can serve again. */
const replacedLine = (family: CorpusFamily, from: string | null): string => {
  if (from === null) {
    return "";
  }
  const building = `; ${from} is building and can serve again through the same guard`;
  return corpusIndexRouteSetIsOpen(requireCorpusIndexManifest(family, from))
    ? `${building}, once every route its states name is proven; a country it holds no copy of has to be given up by name (--give-up)`
    : building;
};

const runServe = async (
  context: CommandContext,
  command: Extract<CorpusGenerationCommand, { type: "serve" }>,
): Promise<Result<number, CorpusGenerationRefusal>> => {
  const { target, mode } = command;
  const { withDatabase, write, writeError } = context;
  write(`serve ${target.family}/${target.generation} (${mode})`);
  write(declaredLine(target));
  const endpoint = context.searchEndpoint(target.manifest);
  if (endpoint === null) {
    return Result.err(
      new CorpusGenerationSearchEndpointMissingError({
        message: `No search endpoint is configured for cluster ${target.manifest.cluster}; the indexes cannot be checked`,
      }),
    );
  }
  const refused = (error: CorpusIndexGenerationFlipRefusedError) => {
    writeError(
      `refused (${error.refusal.class}: ${error.refusal.reason}): ${error.message}`,
    );
    for (const line of error.details) {
      writeError(`  ${line}`);
    }
    return Result.ok(serveExitCode(error.refusal));
  };
  const request = {
    family: target.family,
    candidate: target.generation,
    replacing: command.replacing,
    exemptMinutes: command.exemptMinutes,
    coverage: {
      pageSize: PARITY_COVERAGE_PAGE,
      pageBudget: command.coveragePages,
    },
    proofAge: command.proofAge,
    giveUp: command.giveUp,
  };
  // Phase 1: no lock held, read-only transactions.
  const prepared = await withDatabase(
    ACCESS.read,
    async (rootDb) =>
      await prepareCorpusIndexGenerationFlip({
        runInTransaction: async (work) =>
          await withAggregateTransaction(rootDb, work),
        engine: context.indexClient(target.manifest),
        request,
      }),
  );
  if (prepared.isErr()) {
    return Result.err(prepared.error);
  }
  if (prepared.value.isErr()) {
    return refused(prepared.value.error);
  }
  const plan = prepared.value.value;
  if (plan.type === "already_serving") {
    write("checked: already serving with the declared manifest; nothing to do");
    return Result.ok(SERVE_EXIT.flipped);
  }
  for (const line of describePlan(plan)) {
    write(line);
  }
  write(
    plan.serving === null
      ? `plan: ${target.generation} building -> serving (first serving generation of ${target.family})`
      : `plan: ${target.generation} building -> serving; ${plan.serving.generation} serving -> building`,
  );
  // Phase 2: one transaction under the fences, on the lane even for a dry
  // run, which takes the same fences and writes nothing. The lane can run out
  // of time after the flip's transaction ended; the flip's own answer, kept
  // here, then still says whether it committed.
  const settled: { value?: FlipAnswer } = {};
  const lane = await Result.tryPromise({
    try: async () =>
      await withDatabase(ACCESS.write, async (rootDb) => {
        settled.value = await runCorpusIndexGenerationFlip(
          async (work) => await withAggregateTransaction(rootDb, work),
          plan,
          mode === MODES.apply && command.receipt !== null
            ? { mode: "apply", ...command.receipt }
            : { mode: "dry_run" },
        );
        return settled.value;
      }),
    catch: (cause) => cause,
  });
  if (lane.isOk() && lane.value.isErr()) {
    return Result.err(lane.value.error);
  }
  const answer = settled.value;
  if (answer === undefined) {
    if (lane.isOk()) {
      return panic("The flip lane returned without the flip's answer");
    }
    const busy = corpusIndexFlipBusyReasonOf(lane.error);
    if (busy === null) {
      return panic("The flip lane failed before the flip ran", lane.error);
    }
    writeError(
      `refused (busy: ${busy}): the lane or the database declined the flip its time before it ran; nothing changed, retry`,
    );
    return Result.ok(SERVE_EXIT.busy);
  }
  if (lane.isErr()) {
    writeError(
      "note: the operator lane's time budget ran out after the flip's transaction ended; its outcome below stands",
    );
  }
  if (answer.isErr()) {
    return refused(answer.error);
  }
  const outcome = answer.value;
  switch (outcome.type) {
    case "already_serving":
      write("checked: already serving; nothing to do");
      return Result.ok(SERVE_EXIT.flipped);
    case "checked":
      for (const line of describeOutcome(outcome)) {
        write(line);
      }
      write(modeLine(mode, ""));
      return Result.ok(SERVE_EXIT.flipped);
    case "flipped":
      for (const line of describeOutcome(outcome)) {
        write(line);
      }
      write(
        `Applied: ${target.family}/${target.generation} serves${replacedLine(target.family, outcome.evidence.from)}. Receipt ${outcome.receiptId}.`,
      );
      return Result.ok(SERVE_EXIT.flipped);
    default:
      outcome satisfies never;
      return panic("Unhandled flip outcome");
  }
};

/** Exit codes of `parity`, so a wrapper can gate on the verdict. */
const PARITY_EXIT = {
  noRegression: 0,
  regressions: 3,
  undecided: 4,
} as const;

const describeParity = (
  parity: CorpusIndexFlipParity,
  listDecisions: boolean,
): string[] => {
  const { coverage, regressions, verdict } = parity;
  const { walked } = regressions;
  const counts =
    regressions.type === "exact"
      ? regressions.byRoute
      : regressions.lowerBoundByRoute;
  const total = counts.reduce((sum, { count }) => sum + count, 0);
  const coverageLine = (() => {
    switch (coverage.type) {
      case "complete":
        return `checked: every serving state walked (${String(coverage.walked)}); ${String(coverage.missing)} without a candidate state`;
      case "incomplete":
        return `not checked in full: ${String(coverage.walked)} serving states walked, ${String(coverage.missing)} without a candidate state; ${
          coverage.next === null
            ? "the walk resumed from a cursor, so it proves nothing"
            : `resume with --coverage-from ${coverage.next.after ?? "start"}`
        }`;
      default:
        coverage satisfies never;
        return panic("Unhandled flip coverage");
    }
  })();
  const verdictLine = (() => {
    switch (verdict.type) {
      case "no_regression":
        return "verdict: no regression";
      case "regressions":
        return `verdict: regressions remain (${String(verdict.missing)} without a candidate state, ${String(verdict.regressions)} not shown or stale)`;
      case "undecided":
        return `verdict: undecided (${verdict.reason}); known so far: ${String(verdict.knownMissing)} without a candidate state, ${String(verdict.knownRegressions)} not shown or stale`;
      default:
        verdict satisfies never;
        return panic("Unhandled flip verdict");
    }
  })();
  return [
    `checked: compared with ${parity.pair.serving}, which serves ${parity.pair.family}; pending changes younger than ${parity.watermark.toString()} are expected lag`,
    coverageLine,
    behindCursorLine(parity.behindCursor),
    `checked: unconverged states of the candidate walked: ${String(walked.pending)} pending, ${String(walked.blocked)} blocked, ${String(walked.absent)} proven gone, ${String(walked.atRisk)} with a delete in flight; ${String(regressions.exempt)} exempt as expected lag`,
    regressions.type === "exact"
      ? `not shown or stale (exact): ${String(total)}`
      : `not shown or stale (at least; a walk stopped at its cap, so this proves nothing): ${String(total)}`,
    ...counts.map(
      ({ route, kind, count }) =>
        `  ${route ?? "(no route)"} ${kind} ${String(count)}`,
    ),
    ...(listDecisions
      ? [
          ...coverage.sample.map((entityId) => `  no state: ${entityId}`),
          ...regressions.sample.map(
            ({
              entityId,
              route,
              kind,
              servingEpoch,
              candidateEpoch,
              appendHold,
              unsettledDeletes,
              oldestUnsettledDeleteAt,
            }) =>
              `  ${kind}: ${entityId} ${route ?? "(no route)"}, serving epoch ${String(servingEpoch)}, candidate epoch ${candidateEpoch === null ? "none" : String(candidateEpoch)}, append ${appendHold}, ${String(unsettledDeletes)} unsettled deletes${oldestUnsettledDeleteAt === null ? "" : ` (oldest ${oldestUnsettledDeleteAt})`}`,
          ),
        ]
      : []),
    verdictLine,
  ];
};

const parityExitCode = ({ verdict }: CorpusIndexFlipParity): number => {
  switch (verdict.type) {
    case "no_regression":
      return PARITY_EXIT.noRegression;
    case "regressions":
      return PARITY_EXIT.regressions;
    case "undecided":
      return PARITY_EXIT.undecided;
    default:
      verdict satisfies never;
      return panic("Unhandled flip verdict");
  }
};

/**
 * Read-only: the coverage walk and the regression statement, in the order the
 * library owns, on one read-only session with a short transaction per page.
 * Resolves with the exit code its verdict maps to.
 */
const runParity = async (
  { withDatabase, write }: CommandContext,
  {
    target,
    exemptMinutes,
    coveragePages,
    coverageFrom,
    listDecisions,
  }: Extract<CorpusGenerationCommand, { type: "parity" }>,
): Promise<Result<number, CorpusGenerationRefusal>> => {
  write(`parity ${target.family}/${target.generation} (read only)`);
  write(declaredLine(target));
  const read = await withDatabase(
    ACCESS.read,
    async (rootDb) =>
      await readCorpusIndexFlipParity({
        runInTransaction: async (work) =>
          await withAggregateTransaction(rootDb, work),
        family: target.family,
        candidate: target.generation,
        exemptMinutes,
        coverage: {
          pageSize: PARITY_COVERAGE_PAGE,
          pageBudget: coveragePages,
          resumeFrom: coverageFrom,
        },
      }),
  );
  if (read.isErr()) {
    return Result.err(read.error);
  }
  if (read.value.isErr()) {
    return Result.err(read.value.error);
  }
  for (const line of describeParity(read.value.value, listDecisions)) {
    write(line);
  }
  return Result.ok(parityExitCode(read.value.value));
};

/**
 * Exit codes of `seed`, one per reason a run stops short, so a wrapper can
 * tell a run to repeat from one to wait or to look at.
 */
const SEED_EXIT = {
  seeded: 0,
  /** The page budget ran out before the pass did; rerun to resume. */
  budgetSpent: 5,
  /** The database-load brake paused the run; rerun later. */
  braked: 6,
  /**
   * A writer holds the next row, or a lock a page needs stayed held past the
   * run's patience; rerun once it commits.
   */
  busy: 7,
  /** A route appeared after the pass began; rerun to walk a new pass. */
  routeAppeared: 8,
  /** A route walked by decision date has no completed walk; run walk-dates. */
  dateWalkPending: 9,
} as const;

const CANONICAL_TABLES = {
  case_law: "case_law_decisions",
  legislation: "legislation_documents",
} as const satisfies Record<CorpusFamily, string>;

/** A seeding outcome that moved or read the generation's pass. */
type SeedingPassOutcome = Exclude<
  CorpusIndexSeedingAdvance,
  { type: "inactive" | "date_walk_pending" }
>;

const describeSeedingPage = (
  outcome: SeedingPassOutcome,
  pages: number,
): string => {
  const { pass } = outcome;
  return `pass ${String(pass.number)}: ${outcome.type}; walked ${String(pass.walked)}, seeded ${String(pass.seeded)}, deferred (text not settled) ${String(pass.deferred)}, routes ${String(pass.routes.length)}, pages ${String(pages)}, last ${pass.afterEntityId ?? "-"}`;
};

/**
 * The exit code of a seed run, from how its pass ended and the route rows it
 * left: one code per reason a run stops short.
 */
export const seedRunExit = ({
  target,
  paused,
  outcome,
  seedings,
  write,
}: {
  target: Pick<DeclaredTarget, "family" | "generation">;
  /** The run stopped waiting on the database-load brake. */
  paused: boolean;
  /** The last page's outcome; null when no page ran. */
  outcome: CorpusIndexSeedingAdvance | null;
  seedings: Awaited<ReturnType<typeof readCorpusIndexRouteSeedingsTx>>;
  write: (line: string) => void;
}): Result<number, CorpusGenerationRefusal> => {
  if (paused || outcome === null) {
    write("paused by the database-load brake; rerun to resume");
    return Result.ok(SEED_EXIT.braked);
  }
  switch (outcome.type) {
    case "inactive":
      return Result.err(
        new CorpusGenerationRetiringError({
          message: `${target.family}/${target.generation} is ${outcome.status ?? "not registered"}; only a building or serving generation is seeded`,
          family: target.family,
          generation: target.generation,
        }),
      );
    case "date_walk_pending":
      write(outcome.message);
      return Result.ok(SEED_EXIT.dateWalkPending);
    case "complete":
    case "completed":
      // A completed pass covers the routes it captured as it began; a
      // route that appeared since needs another pass.
      if (
        seedings === null ||
        seedings.routes.some(({ state }) => state === "unseeded")
      ) {
        write("a route appeared after the pass began; rerun to walk it");
        return Result.ok(SEED_EXIT.routeAppeared);
      }
      write("every route of the generation is seeded");
      return Result.ok(SEED_EXIT.seeded);
    case "busy":
      write("the next row is held by a writer; rerun to resume");
      return Result.ok(SEED_EXIT.busy);
    case "advanced":
      write("page budget spent; rerun to resume from the stored cursor");
      return Result.ok(SEED_EXIT.budgetSpent);
    default:
      outcome satisfies never;
      return panic(`Unhandled seeding outcome: ${String(outcome)}`);
  }
};

/**
 * Advance the seeding pass page by page under the database-load brake
 * (`createScriptBackfillRuntime`). Each page seeds and records its cursor in
 * one transaction, so an interrupted run resumes where the database says.
 */
const runSeed = async (
  { withSeedingDatabase, seedingBrake, write }: CommandContext,
  { target, pages }: Extract<CorpusGenerationCommand, { type: "seed" }>,
): Promise<Result<number, CorpusGenerationRefusal>> => {
  write(
    `seed ${target.family}/${target.generation} (at most ${String(pages)} pages)`,
  );
  write(declaredLine(target));
  return await withSeedingDatabase(async (rootDb) => {
    const runtime = seedingBrake.createRuntime({
      slotPriority: { kind: "backfill" },
      name: `corpus-seeding:${target.family}:${target.generation}`,
      tableName: CANONICAL_TABLES[target.family],
      initialSize: SEED_PAGE_LIMIT,
      db: rootDb,
    });
    let walkedPages = 0;
    // Written by the batch callback, read after the pass.
    const progress: { last: CorpusIndexSeedingAdvance | null } = {
      last: null,
    };
    const startedAt = Temporal.Now.instant().epochMilliseconds;
    const ran: { paused: boolean; lockWait: BackfillLockWaitError | null } = {
      paused: false,
      lockWait: null,
    };
    try {
      const pass = await runBackfillPass({
        step: async () =>
          await runtime.step(async ({ tx, size }) => {
            const outcome = await advanceCorpusIndexGenerationSeedingTx(
              tx,
              target,
              { limit: Math.max(1, Math.min(size, SEED_PAGE_LIMIT)) },
            );
            const advanced = outcome.type === "advanced";
            return {
              cursor:
                outcome.type === "inactive" ||
                outcome.type === "date_walk_pending"
                  ? null
                  : outcome.pass.afterEntityId,
              done: !advanced || walkedPages + 1 >= pages,
              value: outcome,
            };
          }),
        onBatch: ({ value }) => {
          progress.last = value;
          if (value.type === "inactive" || value.type === "date_walk_pending") {
            return;
          }
          walkedPages += 1;
          const hours =
            (Temporal.Now.instant().epochMilliseconds - startedAt) / 3_600_000;
          const rate = hours > 0 ? Math.round(value.pass.walked / hours) : 0;
          write(
            `${describeSeedingPage(value, walkedPages)}; ${String(rate)} rows/h this run`,
          );
        },
        sleep: Bun.sleep,
        // A run that waits on the brake this long stops, so a wrapper sees
        // `braked` instead of a run that never returns.
        maxWaitMs: seedingBrake.maxWaitMs,
        maxLockWaitMs: seedingBrake.maxLockWaitMs,
        log: pageWaitLog(write),
      });
      if (pass.isErr()) {
        if (!(pass.error instanceof BackfillLockWaitError)) {
          throw pass.error;
        }
        ran.lockWait = pass.error;
      } else {
        ran.paused = pass.value.status === "paused";
      }
    } finally {
      await runtime.close();
    }
    if (ran.lockWait !== null) {
      write(lockWaitStopLine(ran.lockWait, seedingBrake.maxLockWaitMs));
      return Result.ok(SEED_EXIT.busy);
    }
    const outcome = progress.last;
    const seedings = await withAggregateTransaction(
      rootDb,
      async (tx) => await readCorpusIndexRouteSeedingsTx(tx, target),
    );
    for (const route of seedings === null ? [] : seedings.routes) {
      write(
        route.state === "seeded"
          ? `  ${route.indexId}: seeded by pass ${String(route.passNumber)} (${route.jurisdictions.join(", ")})`
          : `  ${route.indexId}: unseeded, ${route.reason} (${route.jurisdictions.join(", ")})`,
      );
    }
    return seedRunExit({
      target,
      paused: ran.paused,
      outcome,
      seedings,
      write,
    });
  });
};

/** Exit codes of `walk-dates`, shared with `seed` where the reason is the same. */
const WALK_DATES_EXIT = {
  completed: 0,
  budgetSpent: SEED_EXIT.budgetSpent,
  braked: SEED_EXIT.braked,
  busy: SEED_EXIT.busy,
  /**
   * The generation held states of a route before its walk began, which no
   * walk can number by date; build the next generation.
   */
  statesPredateWalk: 10,
} as const;

/** A walk outcome that read the route's walk row. */
type DateWalkOutcome = Extract<CorpusIndexDateWalkAdvance, { walk: unknown }>;

const describeDateWalkPage = (
  { type, walk }: DateWalkOutcome,
  pages: number,
): string =>
  `${walk.indexId}: ${type}; walked ${String(walk.walked)}, seeded ${String(walk.seeded)}, deferred (text not settled) ${String(walk.deferred)}, pages ${String(pages)}, last ${walk.after === null ? "-" : `${walk.after.date} ${walk.after.entityId}`}`;

/** How one route's walk pass ended. */
type DateWalkRouteRun =
  | { type: "lock_wait"; error: BackfillLockWaitError }
  /** The database-load brake paused the pass; its last page, if any, committed. */
  | { type: "braked" }
  /** The pass stopped on its own, after this outcome. */
  | { type: "stopped"; last: CorpusIndexDateWalkAdvance };

/**
 * Walk each route the generation walks by date, one after the other, page by
 * page under the database-load brake. Each page seeds and records its cursor
 * in one transaction, so an interrupted run resumes where the database says,
 * never from an argument.
 */
const runWalkDates = async (
  { withSeedingDatabase, seedingBrake, write }: CommandContext,
  {
    target,
    routes,
    pages,
  }: Extract<CorpusGenerationCommand, { type: "walk-dates" }>,
): Promise<Result<number, CorpusGenerationRefusal>> => {
  write(
    `walk-dates ${target.family}/${target.generation} (routes ${routes.join(", ")}; at most ${String(pages)} pages)`,
  );
  write(declaredLine(target));
  return await withSeedingDatabase(async (rootDb) => {
    const counter = { pages: 0 };
    const walkRoute = async (indexId: string): Promise<DateWalkRouteRun> => {
      const runtime = seedingBrake.createRuntime({
        slotPriority: { kind: "backfill" },
        name: `corpus-date-walk:${target.family}:${target.generation}:${indexId}`,
        tableName: CANONICAL_TABLES[target.family],
        initialSize: SEED_PAGE_LIMIT,
        db: rootDb,
      });
      // Written by the batch callback, read after the pass.
      const progress: { last: CorpusIndexDateWalkAdvance | null } = {
        last: null,
      };
      try {
        const pass = await runBackfillPass({
          step: async () =>
            await runtime.step(async ({ tx, size }) => {
              const outcome = await advanceCorpusIndexRouteDateWalkTx(
                tx,
                { ...target, indexId },
                { limit: Math.max(1, Math.min(size, SEED_PAGE_LIMIT)) },
              );
              return {
                cursor:
                  outcome.type === "advanced"
                    ? (outcome.walk.after?.entityId ?? null)
                    : null,
                done: outcome.type !== "advanced" || counter.pages + 1 >= pages,
                value: outcome,
              };
            }),
          onBatch: ({ value }) => {
            progress.last = value;
            if (
              value.type === "inactive" ||
              value.type === "undeclared" ||
              value.type === "states_predate_walk"
            ) {
              return;
            }
            counter.pages += 1;
            write(describeDateWalkPage(value, counter.pages));
          },
          sleep: Bun.sleep,
          maxWaitMs: seedingBrake.maxWaitMs,
          maxLockWaitMs: seedingBrake.maxLockWaitMs,
          log: pageWaitLog(write),
        });
        if (pass.isErr()) {
          if (!(pass.error instanceof BackfillLockWaitError)) {
            throw pass.error;
          }
          return { type: "lock_wait", error: pass.error };
        }
        if (pass.value.status === "paused") {
          return { type: "braked" };
        }
        return {
          type: "stopped",
          last:
            progress.last ??
            panic(`The date walk of ${indexId} stopped before its first page`),
        };
      } finally {
        await runtime.close();
      }
    };
    for (const indexId of routes) {
      if (counter.pages >= pages) {
        write("page budget spent; rerun to resume from the stored cursor");
        return Result.ok(WALK_DATES_EXIT.budgetSpent);
      }
      // db-await-in-loop: one route after the other, each from its stored cursor
      const ran = await walkRoute(indexId);
      switch (ran.type) {
        case "lock_wait":
          write(lockWaitStopLine(ran.error, seedingBrake.maxLockWaitMs));
          return Result.ok(WALK_DATES_EXIT.busy);
        case "braked":
          write("paused by the database-load brake; rerun to resume");
          return Result.ok(WALK_DATES_EXIT.braked);
        case "stopped":
          break;
        default:
          ran satisfies never;
          return panic(`Unhandled date walk run: ${String(ran)}`);
      }
      const { last } = ran;
      switch (last.type) {
        case "inactive":
          return Result.err(
            new CorpusGenerationRetiringError({
              message: `${target.family}/${target.generation} is ${last.status ?? "not registered"}; only a building or serving generation is seeded`,
              family: target.family,
              generation: target.generation,
            }),
          );
        case "undeclared":
          return panic(
            `${indexId} is not a date-walked route of ${target.generation}: ${last.routes.join(", ")}`,
          );
        case "busy":
          write("the next decision is held by a writer; rerun to resume");
          return Result.ok(WALK_DATES_EXIT.busy);
        case "states_predate_walk":
          write(last.message);
          return Result.ok(WALK_DATES_EXIT.statesPredateWalk);
        case "advanced":
          write("page budget spent; rerun to resume from the stored cursor");
          return Result.ok(WALK_DATES_EXIT.budgetSpent);
        case "complete":
        case "completed": {
          const { walk } = last;
          write(
            `  ${indexId}: walked by date (${String(walk.walked)} decisions, created_seq ${walk.createdSeqs === null ? "none" : `${String(walk.createdSeqs.first)}..${String(walk.createdSeqs.last)}`})`,
          );
          break;
        }
        default:
          last satisfies never;
          return panic(`Unhandled date walk outcome: ${String(last)}`);
      }
    }
    write(
      `every date walk of the generation has completed; run seed --family ${target.family} --generation ${target.generation}`,
    );
    return Result.ok(WALK_DATES_EXIT.completed);
  });
};

const PROVE_EXIT = {
  current: 0,
  budgetSpent: 5,
  braked: 6,
  lockUnavailable: 7,
  setAside: 8,
  failed: 9,
} as const;

/** The exit code a proof run ends with, and the line that says why. */
const proveRunExit = (
  run: Extract<CorpusIndexRouteProofRun, { type: "ran" }>,
  selection: CorpusIndexRouteProofSelection,
): { code: number; line: string } => {
  if (selection.type === "routes") {
    // A selected route counts as the run last read it: a renewed one only
    // once a pass started within the renewal's bound proved it.
    if (run.routes.length > 0 && run.routes.every(({ current }) => current)) {
      return {
        code: PROVE_EXIT.current,
        line:
          selection.renewOlderThanHours === null
            ? "every selected route is current"
            : `every selected route is current, proven by a pass started less than ${String(selection.renewOlderThanHours)} h before the renewal`,
      };
    }
  } else if (
    [...run.proofs.values()].every(({ type }) => type === "all_current")
  ) {
    return {
      code: PROVE_EXIT.current,
      line: "every route of every proven generation is current",
    };
  }
  const { stop } = run;
  switch (stop.type) {
    case "all_current":
    case "budget_spent":
      return run.routes.some(({ setAside }) => setAside !== null)
        ? {
            code: PROVE_EXIT.setAside,
            line: "a route is set aside (see above); fix it, then rerun",
          }
        : {
            code: PROVE_EXIT.budgetSpent,
            line: "hours spent with a route not current; rerun to resume from the stored passes",
          };
    case "nothing_to_walk":
      return {
        code: PROVE_EXIT.setAside,
        line: "every route not current is set aside (see above); nothing was left to walk",
      };
    case "braked":
      return {
        code: PROVE_EXIT.braked,
        line: "paused by the database-load brake; rerun to resume",
      };
    case "lock_unavailable":
      return {
        code: PROVE_EXIT.lockUnavailable,
        line: "locks stayed refused (a flip holds the projection fence); rerun after it",
      };
    case "failed":
      return {
        code: PROVE_EXIT.failed,
        line: `${stop.route.generation}/${stop.route.indexId} failed ${String(stop.failures)} times in a row; rerun to resume`,
      };
    default:
      stop satisfies never;
      return panic(`Unhandled proof run stop: ${String(stop)}`);
  }
};

const describeProofs = (
  run: Extract<CorpusIndexRouteProofRun, { type: "ran" }>,
): string[] =>
  [...run.proofs].flatMap(([generation, proofs]) => {
    switch (proofs.type) {
      case "all_current":
        return proofs.routes.map(
          ({ indexId, inspected }) =>
            `  ${generation}/${indexId}: current (${String(inspected)} revisions)`,
        );
      case "not_ready":
        return proofs.routes.map(
          ({ indexId, status }) => `  ${generation}/${indexId}: ${status.type}`,
        );
      case "generation_absent":
        return [`  ${generation}: ${proofs.type}`];
      default:
        proofs satisfies never;
        return panic("Unhandled route proofs reading");
    }
  });

/**
 * Walk the route proofs of the generation, and unless `--only-requested` the
 * serving one and the kept one, until the hours are spent or, with
 * `--until-current`, every route is current (`runCorpusIndexRouteProofs`). Every page records
 * its pass in the database, so a stopped or crashed run resumes there.
 */
const runProve = async (
  { withProofDatabase, proofBrake, proofClient, write }: CommandContext,
  {
    target,
    hours,
    untilCurrent,
    onlyRequested,
    concurrency,
    ranges,
    selection,
  }: Extract<CorpusGenerationCommand, { type: "prove" }>,
): Promise<Result<number, CorpusGenerationRefusal>> => {
  write(
    `prove ${target.family}/${target.generation} (at most ${String(hours)} h${untilCurrent ? ", until every route is current" : ""}${onlyRequested ? ", this generation only" : ""}${selectionLabel(selection)})`,
  );
  write(declaredLine(target));
  const budgetMs = hours * 3_600_000;
  const now = () => Temporal.Now.instant().epochMilliseconds;
  const endsAt = now() + budgetMs;
  const run = await withProofDatabase(budgetMs, async (runInTransaction) => {
    const brake = createCorpusIndexRouteProofBrake({
      readDecision: async () => await proofBrake.readDecision(runInTransaction),
      maxWaitMs: proofBrake.maxWaitMs,
      recheckMs: PROVE_LOAD_RECHECK_MS,
      now,
      sleep: Bun.sleep,
    });
    return await runCorpusIndexRouteProofs({
      runInTransaction,
      clientFor: ({ family, generation }) =>
        proofClient(requireCorpusIndexManifest(family, generation)),
      admit: brake.admit,
      pace: brake.pace,
      target,
      budget: { endsAt, pages: PROVE_MAX_PAGES },
      onlyRequested,
      untilCurrent,
      selection,
      concurrency,
      rangesPerRoute: ranges,
      fencePatienceMs: PROVE_PATIENCE_MS,
      now,
      sleep: Bun.sleep,
      write,
    });
  });
  if (run.type === "refused") {
    return Result.err(
      new CorpusGenerationRetiringError({
        message: `${target.family}/${run.generation} is ${run.status ?? "not registered"}; only a building or serving generation is proven`,
        family: target.family,
        generation: run.generation,
      }),
    );
  }
  if (run.type === "unknown_routes") {
    return Result.err(
      new CorpusGenerationUnknownRouteError({
        message: `${target.family}/${run.generation} declares no route ${run.unknown.join(", ")}; its routes are ${run.declared.length === 0 ? "none" : run.declared.join(", ")}`,
        family: target.family,
        generation: run.generation,
        unknown: run.unknown,
        declared: run.declared,
      }),
    );
  }
  for (const report of run.routes) {
    write(
      `  ${report.route.generation}/${report.route.indexId}: ${String(report.pages)} pages, ${String(report.proofs)} proofs, ${String(report.repairs)} drift repairs this run`,
    );
  }
  for (const line of describeProofs(run)) {
    write(line);
  }
  if (selection.type === "routes") {
    for (const line of selectedExpiryLines(run)) {
      write(line);
    }
  }
  const exit = proveRunExit(run, selection);
  write(exit.line);
  return Result.ok(exit.code);
};

/** How the run's opening line names its routes: nothing for every route. */
const selectionLabel = (selection: CorpusIndexRouteProofSelection): string =>
  selection.type === "every_route"
    ? ""
    : `, routes ${selection.indexIds.join(", ")}${selection.renewOlderThanHours === null ? "" : `, renewing those proven ${String(selection.renewOlderThanHours)} h ago or more`}`;

/** When the route's current proof's pass started; null when not current. */
const currentProofStartUs = (
  proofs: CorpusIndexGenerationRouteProofs | undefined,
  indexId: string,
): string | null => {
  switch (proofs?.type) {
    case undefined:
    case "generation_absent":
      return null;
    case "all_current":
      return (
        proofs.routes.find((route) => route.indexId === indexId)
          ?.provenPassStartedAtUs ?? null
      );
    case "not_ready": {
      const status = proofs.routes.find(
        (reading) => reading.indexId === indexId,
      )?.status;
      return status?.type === "current" ? status.provenPassStartedAtUs : null;
    }
    default:
      proofs satisfies never;
      return panic("Unhandled route proofs reading");
  }
};

/** Where an operator reads proof expiries: the team's clock. */
const PROOF_EXPIRY_TIME_ZONE = "Europe/Prague";

/**
 * Until when each selected route's proof counts: its proving pass's start
 * plus the maximum age, as the run last read it.
 */
const selectedExpiryLines = (
  run: Extract<CorpusIndexRouteProofRun, { type: "ran" }>,
): string[] =>
  run.routes.map(({ route }) => {
    const startUs = currentProofStartUs(
      run.proofs.get(route.generation),
      route.indexId,
    );
    if (startUs === null) {
      return `  ${route.generation}/${route.indexId}: no current proof`;
    }
    const expires = Temporal.Instant.fromEpochMilliseconds(
      Number(BigInt(startUs) / 1000n) +
        CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS * 3_600_000,
    ).toZonedDateTimeISO(PROOF_EXPIRY_TIME_ZONE);
    return `  ${route.generation}/${route.indexId}: proof counts until ${expires.toString({ smallestUnit: "minute" })}`;
  });

/** Exit codes of `retire`, one per class of refusal, so a wrapper can tell them apart. */
const RETIRE_EXIT = {
  done: 0,
  braked: 6,
  registry: 10,
  flip: 11,
  pointer: 12,
  inFlight: 13,
  busy: 14,
  engine: 15,
} as const;

const retireExitCode = ({ class: refusalClass }: CorpusIndexRetireRefusal) => {
  switch (refusalClass) {
    case "registry":
      return RETIRE_EXIT.registry;
    case "flip":
      return RETIRE_EXIT.flip;
    case "pointer":
      return RETIRE_EXIT.pointer;
    case "in_flight":
      return RETIRE_EXIT.inFlight;
    case "busy":
      return RETIRE_EXIT.busy;
    default:
      refusalClass satisfies never;
      return panic(`Unhandled retire refusal: ${String(refusalClass)}`);
  }
};

const describeRetired = (
  decision: Extract<CorpusIndexRetireDecision, { type: "already_retired" }>,
): string =>
  decision.receipt === null
    ? "checked: already retired (before the retire command recorded receipts); its cleanup resumes"
    : `checked: already retired at ${decision.receipt.retiredAt.toISOString()} by ${decision.receipt.retireActor} (${decision.receipt.retireReason}); its cleanup resumes`;

type RetireCommand = Extract<CorpusGenerationCommand, { type: "retire" }>;

const retireRefused = (
  { writeError }: CommandContext,
  error: CorpusIndexGenerationRetireRefusedError,
) => {
  writeError(
    `refused (${error.refusal.class}: ${error.refusal.reason}): ${error.message}`,
  );
  for (const line of error.details) {
    writeError(`  ${line}`);
  }
  return Result.ok(retireExitCode(error.refusal));
};

const readRetireDecision = async (
  { withDatabase }: CommandContext,
  target: DeclaredTarget,
) =>
  await withDatabase(
    ACCESS.read,
    async (rootDb) =>
      await withAggregateTransaction(
        rootDb,
        async (tx) => await readCorpusIndexRetireTx(tx, target),
      ),
  );

/** One line saying how much history the generation holds; a failed count says so. */
const retireHistoryLine = async (
  { withDatabase }: CommandContext,
  target: DeclaredTarget,
  label: string,
): Promise<string> => {
  const history = await Result.tryPromise({
    try: async () =>
      await withDatabase(
        ACCESS.read,
        async (rootDb) =>
          await withAggregateTransaction(
            rootDb,
            async (tx) => await countRetiredHistoryTx(tx, target),
          ),
      ),
    catch: (cause) => cause,
  });
  if (history.isErr()) {
    return `${label}: unavailable (${history.error instanceof Error ? history.error.message : String(history.error)})`;
  }
  if (history.value.isErr()) {
    return `${label}: unavailable (${history.value.error.message})`;
  }
  const { states, intents, deleteTasks, revisions } = history.value.value;
  const shown = ({ count, capped }: BoundedHistoryCount) =>
    capped ? `${String(count)}+` : String(count);
  return `${label}: ${shown(states)} projection states, ${shown(intents)} revisions, ${shown(deleteTasks)} delete tasks, ${shown(revisions)} revision log rows`;
};

/** The fenced transition, on the bounded lane; null when it went through. */
const applyRetireTransition = async (
  context: CommandContext,
  {
    target,
    receipt,
  }: RetireCommand & { receipt: { actor: string; reason: string } },
): Promise<Result<number | null, CorpusGenerationRefusal>> => {
  // The lane can run out of time after the retire's transaction ended; the
  // retire's own answer, kept here, then still says whether it committed.
  const settled: {
    value?: Awaited<ReturnType<typeof retireCorpusIndexGeneration>>;
  } = {};
  const lane = await Result.tryPromise({
    try: async () =>
      await context.withDatabase(ACCESS.write, async (rootDb) => {
        settled.value = await retireCorpusIndexGeneration(
          async (work) => await withAggregateTransaction(rootDb, work),
          target,
          receipt,
        );
        return settled.value;
      }),
    catch: (cause) => cause,
  });
  if (lane.isOk() && lane.value.isErr()) {
    return Result.err(lane.value.error);
  }
  const retired = settled.value;
  if (retired === undefined) {
    if (lane.isOk()) {
      return panic("The retire lane returned without the retire's answer");
    }
    const busy = corpusIndexFlipBusyReasonOf(lane.error);
    if (busy === null) {
      return panic("The retire lane failed before the retire ran", lane.error);
    }
    context.writeError(
      `refused (busy: ${busy}): the lane or the database declined the retire its time before it ran; nothing changed, retry`,
    );
    return Result.ok(RETIRE_EXIT.busy);
  }
  if (lane.isErr()) {
    context.writeError(
      "note: the operator lane's time budget ran out after the retire's transaction ended; its outcome below stands",
    );
  }
  if (retired.isErr()) {
    return retireRefused(context, retired.error);
  }
  context.write(
    retired.value.type === "retired"
      ? `Applied: ${target.family}/${target.generation} is retired as of ${retired.value.retiredAt.toISOString()}.`
      : `checked: ${target.family}/${target.generation} was retired meanwhile.`,
  );
  return Result.ok(null);
};

type RetirePassEnd =
  | { kind: "finished" }
  | { kind: "paused" }
  | { kind: "busy"; lockWait: BackfillLockWaitError };

type RetirePurgeStep<Value> = (page: {
  tx: Transaction;
  limit: number;
  cursor: string | null;
}) => Promise<{ cursor: string | null; done: boolean; value: Value }>;

/**
 * Delete the projection history of a retired generation page by page under
 * the database-load brake, then record what the run deleted: first every
 * entity's states and revisions, then the delete tasks and revision log rows
 * left behind. The bookkeeping page that finds nothing left records the
 * history as cleared, which ends the cleanup the generation is owed. Each
 * page runtime keeps its cursor, so a run that stops resumes where it
 * stopped; progress is the run's own page totals, never a full count.
 */
const purgeRetiredHistory = async (
  context: CommandContext,
  target: DeclaredTarget,
  deletedIndexes: number,
): Promise<Result<number, CorpusGenerationRefusal>> => {
  const { withSeedingDatabase, seedingBrake, write, writeError } = context;
  return await withSeedingDatabase(async (rootDb) => {
    const deleted = {
      pages: 0,
      states: 0,
      intents: 0,
      deleteTasks: 0,
      revisions: 0,
    };
    const progress = (through: string) => {
      deleted.pages += 1;
      if (deleted.pages % RETIRE_PROGRESS_EVERY_PAGES === 0) {
        write(
          `  page ${String(deleted.pages)}: ${String(deleted.states)} states, ${String(deleted.intents)} revisions, ${String(deleted.deleteTasks)} delete tasks, ${String(deleted.revisions)} revision log rows deleted, through ${through}`,
        );
      }
    };
    /** One paged pass, and how it ended. */
    const runPass = async <Value>(
      { name, tableName }: { name: string; tableName: string },
      page: RetirePurgeStep<Value>,
      onPage: (value: Value) => void,
    ): Promise<RetirePassEnd> => {
      const runtime = seedingBrake.createRuntime({
        slotPriority: { kind: "backfill" },
        name,
        tableName,
        initialSize: RETIRE_PAGE_LIMIT,
        db: rootDb,
      });
      try {
        const pass = await runBackfillPass({
          step: async () =>
            await runtime.step(
              async ({ tx, size, cursor }) =>
                await page({
                  tx,
                  limit: Math.max(1, Math.min(size, RETIRE_PAGE_LIMIT)),
                  cursor,
                }),
            ),
          onBatch: ({ value }) => onPage(value),
          sleep: Bun.sleep,
          maxWaitMs: seedingBrake.maxWaitMs,
          maxLockWaitMs: seedingBrake.maxLockWaitMs,
          log: pageWaitLog(write),
        });
        if (pass.isErr()) {
          if (!(pass.error instanceof BackfillLockWaitError)) {
            throw pass.error;
          }
          return { kind: "busy", lockWait: pass.error };
        }
        return pass.value.status === "paused"
          ? { kind: "paused" }
          : { kind: "finished" };
      } finally {
        await runtime.close();
      }
    };
    const names = retiredHistoryCheckpointNames(target);
    // A part recorded cleared is not walked again: its runtime reset its
    // cursor when it finished, so a walk would start at the range start.
    const cleared = await withAggregateTransaction(
      rootDb,
      async (tx) => await readRetiredHistoryClearedTx(tx, target),
    );
    // Set by the passes below before any read; a throw skips every read.
    let end: RetirePassEnd = { kind: "paused" };
    try {
      end = cleared.entities
        ? { kind: "finished" }
        : await runPass(
            {
              name: names.entities,
              tableName: "corpus_index_projection_states",
            },
            async ({ tx, limit, cursor }) => {
              const page = await purgeRetiredEntityPageTx(tx, target, {
                keyset: parseRetiredEntityKeyset(cursor),
                limit,
              });
              return {
                cursor: formatRetiredEntityKeyset(page.keyset),
                done: page.cleared,
                value: page,
              };
            },
            (page) => {
              if (page.cleared) {
                return;
              }
              deleted.states += page.deletedStates;
              deleted.intents += page.deletedIntents;
              progress(page.keyset.intent?.entityId ?? page.keyset.state ?? "");
            },
          );
      if (end.kind === "finished" && !cleared.history) {
        end = await runPass(
          {
            name: names.bookkeeping,
            tableName: "corpus_index_projection_revisions",
          },
          async ({ tx, limit, cursor }) => {
            const page = await purgeRetiredBookkeepingPageTx(tx, target, {
              keyset: parseRetiredBookkeepingKeyset(cursor),
              limit,
            });
            return {
              cursor: formatRetiredBookkeepingKeyset(page.keyset),
              done: page.cleared,
              value: page,
            };
          },
          (page) => {
            if (page.cleared) {
              return;
            }
            deleted.deleteTasks += page.deletedDeleteTasks;
            deleted.revisions += page.deletedRevisions;
            progress("bookkeeping");
          },
        );
      }
    } finally {
      await withAggregateTransaction(
        rootDb,
        async (tx) =>
          await recordCorpusIndexRetireCleanupTx(tx, {
            indexes: deletedIndexes,
            states: deleted.states,
            intents: deleted.intents,
            deleteTasks: deleted.deleteTasks,
            revisions: deleted.revisions,
          }),
      );
    }
    write(
      `deleted this run: ${String(deleted.states)} projection states, ${String(deleted.intents)} revisions, ${String(deleted.deleteTasks)} delete tasks, ${String(deleted.revisions)} revision log rows in ${String(deleted.pages)} pages`,
    );
    write(await retireHistoryLine(context, target, "left"));
    if (end.kind === "busy") {
      writeError(
        `busy: ${lockWaitStopLine(end.lockWait, seedingBrake.maxLockWaitMs)}`,
      );
      return Result.ok(RETIRE_EXIT.busy);
    }
    if (end.kind === "paused") {
      writeError(
        "paused: the database-load brake held the cleanup; run retire again to resume",
      );
      return Result.ok(RETIRE_EXIT.braked);
    }
    write(
      `Applied: the projection history of ${target.family}/${target.generation} is gone.`,
    );
    return Result.ok(RETIRE_EXIT.done);
  });
};

/**
 * End a `--defer-cleanup` run: record the indexes it deleted and say that the
 * history stays for a later run. The generation is retired, so no writer adds
 * to that history meanwhile; a later `retire` of it goes straight to the
 * cleanup.
 */
const deferRetiredHistory = async (
  context: CommandContext,
  target: DeclaredTarget,
  {
    deletedIndexes,
    engineFailure,
  }: { deletedIndexes: number; engineFailure: string | null },
): Promise<Result<number, CorpusGenerationRefusal>> => {
  if (deletedIndexes > 0) {
    await context.withSeedingDatabase(
      async (rootDb) =>
        await withAggregateTransaction(
          rootDb,
          async (tx) =>
            await recordCorpusIndexRetireCleanupTx(tx, {
              indexes: deletedIndexes,
              states: 0,
              intents: 0,
              deleteTasks: 0,
              revisions: 0,
            }),
        ),
    );
  }
  context.write(await retireHistoryLine(context, target, "left"));
  context.write(
    `Deferred: the history cleanup of ${target.family}/${target.generation} stays owed (its history is not recorded as cleared) until a later run finishes it; run retire again without --defer-cleanup to delete it.`,
  );
  if (engineFailure !== null) {
    context.writeError(`refused (engine): ${engineFailure}; run retire again`);
    return Result.ok(RETIRE_EXIT.engine);
  }
  return Result.ok(RETIRE_EXIT.done);
};

const runRetire = async (
  context: CommandContext,
  command: RetireCommand,
): Promise<Result<number, CorpusGenerationRefusal>> => {
  const { target, mode, receipt } = command;
  const { write, writeError } = context;
  write(`retire ${target.family}/${target.generation} (${mode})`);
  write(declaredLine(target));
  if (context.searchEndpoint(target.manifest) === null) {
    return Result.err(
      new CorpusGenerationSearchEndpointMissingError({
        message: `No search endpoint is configured for cluster ${target.manifest.cluster}; the indexes cannot be listed`,
      }),
    );
  }
  const read = await readRetireDecision(context, target);
  if (read.isErr()) {
    return Result.err(read.error);
  }
  if (read.value.isErr()) {
    return retireRefused(context, read.value.error);
  }
  const decision = read.value.value;
  write(
    decision.type === "already_retired"
      ? describeRetired(decision)
      : `plan: ${target.generation} building -> retired; no writer projects it from that commit on`,
  );
  write(await retireHistoryLine(context, target, "holds"));
  const engine = context.retireEngine(target.manifest);
  const listed = await engine.readPublishedSplitCounts({
    includes: (indexId) =>
      corpusIndexBelongsToGeneration(target.generation, indexId),
    observer: "unobserved",
  });
  if (listed.isErr()) {
    writeError(
      `engine: the engine did not list the indexes of ${target.generation}: ${listed.error.message}`,
    );
    // A dry run stops here. An apply goes on: the retire and the history
    // need no engine, and the engine step reports its own failure.
    if (mode === MODES.dryRun || receipt === null) {
      return Result.ok(RETIRE_EXIT.engine);
    }
  } else {
    write(
      listed.value.length === 0
        ? "plan: the engine holds no index of this generation"
        : `plan: delete ${String(listed.value.length)} engine indexes: ${listed.value
            .map(
              ({ indexId, publishedSplits }) =>
                `${indexId} (${String(publishedSplits)} splits)`,
            )
            .join(", ")}`,
    );
  }
  write(
    command.deferCleanup
      ? "plan: leave its projection history for a later run of retire (--defer-cleanup)"
      : `plan: delete its projection history in pages of at most ${String(RETIRE_PAGE_LIMIT)} rows of each kind, under the database-load brake`,
  );
  if (mode === MODES.dryRun || receipt === null) {
    write(modeLine(MODES.dryRun, ""));
    return Result.ok(RETIRE_EXIT.done);
  }
  if (decision.type === "retire") {
    const transition = await applyRetireTransition(context, {
      ...command,
      receipt,
    });
    if (transition.isErr()) {
      return Result.err(transition.error);
    }
    if (transition.value !== null) {
      return Result.ok(transition.value);
    }
  }
  // The engine and the history only once the registry says retired: from
  // then on nothing serves the generation and no writer may touch it.
  const again = await readRetireDecision(context, target);
  if (again.isErr()) {
    return Result.err(again.error);
  }
  if (again.value.isErr() || again.value.value.type !== "already_retired") {
    return panic(
      `${target.family}/${target.generation} is not retired after the retire committed`,
    );
  }
  const indexes = await deleteRetiredCorpusIndexGenerationIndexes({
    engine,
    target,
  });
  const deletedIndexes = indexes.isErr()
    ? indexes.error.deleted
    : indexes.value.deleted;
  for (const indexId of deletedIndexes) {
    write(`  deleted engine index ${indexId}`);
  }
  if (indexes.isOk()) {
    write(
      `Applied: the engine holds no index of ${target.generation} (${String(deletedIndexes.length)} deleted).`,
    );
  }
  if (command.deferCleanup) {
    return await deferRetiredHistory(context, target, {
      deletedIndexes: deletedIndexes.length,
      engineFailure: indexes.isErr() ? indexes.error.message : null,
    });
  }
  // The history goes either way: nothing reads it once the generation is
  // retired, and an engine that is down only delays its own step.
  const purged = await purgeRetiredHistory(
    context,
    target,
    deletedIndexes.length,
  );
  if (indexes.isErr()) {
    writeError(`refused (engine): ${indexes.error.message}; run retire again`);
    return purged.isErr() ? purged : Result.ok(RETIRE_EXIT.engine);
  }
  return purged;
};

/** States one wake batch takes at most: a few hundred row locks and probes. */
const WAKE_BATCH_STATES = 500;
/** Batches one run takes at most; a larger backlog is finished by a rerun. */
const WAKE_MAX_BATCHES = 60;

type WakeProgress = { woken: number; busy: boolean };

/**
 * Wakes owed states one committed batch at a time, recursing while batches
 * come back full and at most `batchesLeft` more times; a larger backlog is
 * finished by a rerun. A batch that meets a held row lock stops the run as
 * busy with what earlier batches already woke.
 */
const wakeDeferredBatches = async (
  rootDb: CaseLawRootHandle,
  wake: DeferredWakeTarget,
  batchesLeft: number,
): Promise<WakeProgress> => {
  if (batchesLeft <= 0) {
    return { woken: 0, busy: false };
  }
  const step = await Result.tryPromise({
    try: async () =>
      await withAggregateTransaction(
        rootDb,
        async (tx) =>
          await wakeDeferredAppendStatesBatchTx(tx, wake, WAKE_BATCH_STATES),
      ),
    catch: (cause) => cause,
  });
  if (step.isErr()) {
    if (getPgErrorCode(step.error) === PG_ERROR.LOCK_NOT_AVAILABLE) {
      return { woken: 0, busy: true };
    }
    return panic("A deferred-state wake batch failed", step.error);
  }
  if (step.value < WAKE_BATCH_STATES) {
    return { woken: step.value, busy: false };
  }
  const rest = await wakeDeferredBatches(rootDb, wake, batchesLeft - 1);
  return { woken: step.value + rest.woken, busy: rest.busy };
};

const deferredLine = (
  label: string,
  { count, idsSha256 }: DeferredAppendStates,
) => `${label}: ${String(count)} deferred state(s), ids sha256 ${idsSha256}`;

/** Owed ids one read of a receipt takes at most. */
const WAKE_RECEIPT_PAGE_IDS = 5000;

/**
 * Reads every owed state's id into `ids`, page by page in key order, in the
 * transaction that counted them.
 */
const readOwedIds = async (
  tx: Transaction,
  wake: DeferredWakeTarget,
  after: string | null,
  ids: string[],
): Promise<string[]> => {
  const page = await readDeferredAppendStateIdsTx(tx, wake, {
    after,
    limit: WAKE_RECEIPT_PAGE_IDS,
  });
  pushEach(ids, page);
  const last = page.at(-1);
  return page.length < WAKE_RECEIPT_PAGE_IDS || last === undefined
    ? ids
    : await readOwedIds(tx, wake, last, ids);
};

/**
 * Opens the private receipt before anything is read. A path that exists is
 * refused rather than appended to, so one file never mixes two runs.
 */
const openReceipt = async (path: string) =>
  await Result.tryPromise({
    try: async () => ({ path, handle: await open(path, "wx", 0o600) }),
    catch: (cause) =>
      new CorpusGenerationUsageError({
        message: `--results-out ${path} cannot be created (${cause instanceof Error ? cause.message : String(cause)}); a receipt is never written over or appended to an existing file.`,
      }),
  });

/**
 * Writes one JSON line per owed state to the receipt and says whether its
 * ids digest to the count's digest: they differ only when the owed set
 * changed between the two reads.
 */
const writeReceipt = async (
  {
    path,
    handle,
    ids,
  }: { path: string; handle: FileHandle; ids: readonly string[] },
  { target, owed }: { target: DeclaredTarget; owed: DeferredAppendStates },
): Promise<{ line: string; consistent: boolean }> => {
  await handle.writeFile(
    ids
      .map(
        (entityId) =>
          `${JSON.stringify({ family: target.family, generation: target.generation, entityId })}\n`,
      )
      .join(""),
  );
  await handle.close();
  const idsSha256 = sha256Hex(ids.join(","));
  return {
    line: `receipt: ${String(ids.length)} owed state id(s) written to ${path}, ids sha256 ${idsSha256}`,
    consistent: ids.length === owed.count && idsSha256 === owed.idsSha256,
  };
};

/** Quarantined states one listing prints at most. */
const QUARANTINE_LIST_LIMIT = 200;

/**
 * The held states and every stalled revision: an erasure over a stalled copy
 * leaves the held count but still waits on the requeue, so any
 * `stalled_intents` above zero calls for `requeue-stalled-cleanup --apply`.
 */
const heldStalledCleanupLine = ({
  heldStates,
  stalledCleanupIntents,
}: StalledCleanupCorpusProjectionCensus): string =>
  `held: stalled_cleanup=${String(heldStates)} stalled_intents=${String(stalledCleanupIntents)}`;

const runRequeueStalledCleanup = async (
  { withDatabase, write }: CommandContext,
  {
    target,
    mode,
  }: Extract<CorpusGenerationCommand, { type: "requeue-stalled-cleanup" }>,
): Promise<Result<void, CorpusGenerationRefusal>> => {
  write(
    `requeue-stalled-cleanup ${target.family}/${target.generation} (${mode})`,
  );
  const held = await withDatabase(
    ACCESS.read,
    async (rootDb) =>
      await withAggregateTransaction(
        rootDb,
        async (tx) => await countStalledCleanupCorpusProjectionTx(tx, target),
      ),
  );
  if (held.isErr()) {
    return Result.err(held.error);
  }
  write(heldStalledCleanupLine(held.value));
  if (mode === MODES.dryRun) {
    return Result.ok();
  }
  const applied = await withDatabase(
    ACCESS.write,
    async (rootDb) =>
      await requeueStalledCorpusProjectionCleanups({
        runInTransaction: async (work) =>
          await withAggregateTransaction(rootDb, work),
        family: target.family,
        generation: target.generation,
        // The requeue resets each stall's delete re-issue budget; the line
        // keeps what the stall had spent.
        onRequeued: ({
          revision,
          entityId,
          outcome,
          previousDeleteReissues,
        }) => {
          write(
            `requeued: revision=${revision} entity=${entityId} ${outcome} previous_delete_reissues=${String(previousDeleteReissues)}`,
          );
        },
      }),
  );
  if (applied.isErr()) {
    return Result.err(applied.error);
  }
  const { rederived, requeued, not_stalled: notStalled } = applied.value;
  write(
    `applied: ${String(rederived + requeued)} stalled cleanup(s) requeued, ${String(rederived)} state(s) re-derived, ${String(notStalled)} already requeued meanwhile`,
  );
  return Result.ok();
};

const runProjectionQuarantine = async (
  { withDatabase, write }: CommandContext,
  {
    target,
  }: Extract<CorpusGenerationCommand, { type: "projection-quarantine" }>,
): Promise<Result<void, CorpusGenerationRefusal>> => {
  const read = await withDatabase(
    ACCESS.read,
    async (rootDb) =>
      await withAggregateTransaction(rootDb, async (tx) => ({
        blocked: await countBlockedCorpusProjectionStatesTx(tx, target),
        heldStalledCleanup: await countStalledCleanupCorpusProjectionTx(
          tx,
          target,
        ),
        quarantined: await readQuarantinedCorpusProjectionStatesTx(tx, {
          family: target.family,
          generation: target.generation,
          limit: QUARANTINE_LIST_LIMIT,
        }),
      })),
  );
  if (read.isErr()) {
    return Result.err(read.error);
  }
  const { blocked, heldStalledCleanup, quarantined } = read.value;
  write(
    `projection-quarantine ${target.family}/${target.generation} (derivation revision ${String(CURRENT_CORPUS_PROJECTION_DERIVATION.derivationRevision)}, identifier cap ${String(CURRENT_CORPUS_PROJECTION_DERIVATION.identifierCap)})`,
  );
  write(
    `blocked by kind: ${blocked.map(({ kind, count }) => `${kind}=${String(count)}`).join(" ")}`,
  );
  write(heldStalledCleanupLine(heldStalledCleanup));
  write(
    [
      "generation".padEnd(18),
      "index".padEnd(24),
      "entity".padEnd(36),
      "reason".padEnd(25),
      "revision".padEnd(8),
      "cap".padEnd(5),
      "since",
    ].join(" "),
  );
  for (const state of quarantined) {
    write(
      [
        target.generation.padEnd(18),
        (state.indexId ?? "-").padEnd(24),
        state.entityId.padEnd(36),
        (state.quarantine?.reason ?? "unparsed").padEnd(25),
        String(state.quarantine?.derivationRevision ?? "-").padEnd(8),
        String(state.quarantine?.identifierCap ?? "-").padEnd(5),
        state.since.toISOString(),
      ].join(" "),
    );
  }
  if (quarantined.length === QUARANTINE_LIST_LIMIT) {
    write(`listed the first ${String(QUARANTINE_LIST_LIMIT)} by entity id`);
  }
  return Result.ok();
};

const runWakeDeferred = async (
  { withDatabase, write }: CommandContext,
  {
    target,
    wake,
    mode,
    resultsOut,
  }: Extract<CorpusGenerationCommand, { type: "wake-deferred" }>,
): Promise<Result<number, CorpusGenerationRefusal>> => {
  write(`wake-deferred ${target.family}/${target.generation} (${mode})`);
  write(declaredLine(target));
  const opened =
    resultsOut === null ? Result.ok(null) : await openReceipt(resultsOut);
  if (opened.isErr()) {
    return Result.err(opened.error);
  }
  const receipt = opened.value;
  const owed = await withDatabase(
    ACCESS.read,
    async (rootDb) =>
      await withAggregateTransaction(rootDb, async (tx) => ({
        states: await readDeferredAppendStatesTx(tx, wake),
        receipt:
          receipt === null
            ? null
            : { ...receipt, ids: await readOwedIds(tx, wake, null, []) },
      })),
  );
  if (owed.isErr()) {
    await receipt?.handle.close();
    return Result.err(owed.error);
  }
  const before = owed.value.states;
  write(deferredLine("owed", before));
  if (owed.value.receipt !== null) {
    const written = await writeReceipt(owed.value.receipt, {
      target,
      owed: before,
    });
    write(written.line);
    if (!written.consistent) {
      write(
        "the owed states changed between the count and the receipt's read; nothing was woken; rerun for a consistent receipt",
      );
      return Result.ok(7);
    }
  }
  if (mode === MODES.dryRun || before.count === 0) {
    write(modeLine(mode, "applied: nothing owed"));
    return Result.ok(0);
  }
  const applied = await withDatabase(
    ACCESS.write,
    async (rootDb) => await wakeDeferredBatches(rootDb, wake, WAKE_MAX_BATCHES),
  );
  if (applied.isErr()) {
    return Result.err(applied.error);
  }
  write(`applied: woke ${String(applied.value.woken)} state(s)`);
  const after = await withDatabase(
    ACCESS.read,
    async (rootDb) =>
      await withAggregateTransaction(
        rootDb,
        async (tx) => await readDeferredAppendStatesTx(tx, wake),
      ),
  );
  if (after.isErr()) {
    return Result.err(after.error);
  }
  write(deferredLine("left", after.value));
  if (applied.value.busy) {
    write(
      `a lock stayed held past ${String(DEFERRED_WAKE_LOCK_TIMEOUT_MS)} ms (a flip holds the projection fence); rerun`,
    );
    return Result.ok(14);
  }
  if (after.value.count > 0) {
    write(
      "the states left were held by a writer when their batch ran, or past this run's batch cap; rerun",
    );
    return Result.ok(7);
  }
  return Result.ok(0);
};

const runRouteMode = async (
  { withDatabase, write }: CommandContext,
  {
    target,
    jurisdiction,
    routeMode,
    mode,
    receipt,
  }: Extract<CorpusGenerationCommand, { type: "route-mode" }>,
): Promise<Result<void, CorpusGenerationRefusal>> => {
  const label = `${target.family}/${target.generation} ${jurisdiction}`;
  write(`route-mode ${label} (${mode})`);
  write(declaredLine(target));
  if (mode === MODES.dryRun) {
    // The validation --apply runs, so the dry run refuses what it would.
    const planned = await withDatabase(
      ACCESS.read,
      async (rootDb) =>
        await withAggregateTransaction(
          rootDb,
          async (tx) =>
            await planCorpusIndexRouteModeTx(tx, {
              family: target.family,
              generation: target.generation,
              jurisdiction,
              mode: routeMode,
            }),
        ),
    );
    if (planned.isErr()) {
      return Result.err(planned.error);
    }
    if (planned.value.isErr()) {
      return Result.err(planned.value.error);
    }
    const { before, after, changed } = planned.value.value;
    write(`before: ${before}`);
    write(
      changed
        ? `after: ${after}`
        : `after: ${after} (already set; --apply writes nothing)`,
    );
    write(modeLine(mode, ""));
    return Result.ok();
  }
  if (receipt === null) {
    return panic("route-mode --apply was parsed without its receipt");
  }
  const applied = await withDatabase(
    ACCESS.write,
    async (rootDb) =>
      await withAggregateTransaction(
        rootDb,
        async (tx) =>
          await setCorpusIndexRouteModeTx(tx, {
            family: target.family,
            generation: target.generation,
            jurisdiction,
            mode: routeMode,
            actor: receipt.actor,
            reason: receipt.reason,
          }),
      ),
  );
  if (applied.isErr()) {
    return Result.err(applied.error);
  }
  if (applied.value.isErr()) {
    return Result.err(applied.value.error);
  }
  const { before, after, changed } = applied.value.value;
  write(`before: ${before}`);
  write(`after: ${after}`);
  write(
    modeLine(
      mode,
      changed
        ? `Applied: ${label} is ${after}.`
        : `Applied: nothing to do; ${label} was already ${after}.`,
    ),
  );
  return Result.ok();
};

/** `stale-held`: the count, read once; writes nothing. */
const runStaleHeld = async (
  { withDatabase, write }: CommandContext,
  {
    target,
    jurisdiction,
  }: Extract<CorpusGenerationCommand, { type: "stale-held" }>,
): Promise<Result<void, CorpusGenerationRefusal>> => {
  const read = await withDatabase(
    ACCESS.read,
    async (rootDb) =>
      await withAggregateTransaction(
        rootDb,
        async (tx) =>
          await readCorpusIndexStaleHeldCopiesTx(tx, {
            generation: target.generation,
            jurisdiction,
          }),
      ),
  );
  if (read.isErr()) {
    return Result.err(read.error);
  }
  const { count, bound } = read.value;
  write(
    `stale-held ${target.family}/${target.generation} ${jurisdiction}: count=${String(count)} bound=${bound}`,
  );
  return Result.ok();
};

type RunCorpusGenerationOptions = {
  args: readonly string[];
  withDatabase?: WithCorpusDatabase;
  withSeedingDatabase?: WithSeedingDatabase;
  seedingBrake?: SeedingBrake;
  withProofDatabase?: WithProofDatabase;
  proofBrake?: ProofBrake;
  proofClient?: CommandContext["proofClient"];
  indexClient?: (manifest: CorpusIndexManifest) => CorpusIndexFlipEngine;
  retireEngine?: (manifest: CorpusIndexManifest) => CorpusIndexRetireEngine;
  searchEndpoint?: (manifest: CorpusIndexManifest) => string | null;
  write?: (line: string) => void;
  writeError?: (line: string) => void;
};

/** Run one command; resolves with the process exit code. */
export const runCorpusGenerationCommand = async ({
  args,
  withDatabase,
  withSeedingDatabase = withSeedingLane,
  seedingBrake = SEEDING_BRAKE,
  withProofDatabase = withProofSession,
  proofBrake = PROOF_BRAKE,
  proofClient = (manifest) => getCorpusIndexClient(manifest.cluster),
  indexClient = (manifest) => getCorpusIndexClient(manifest.cluster),
  retireEngine = (manifest) => getCorpusIndexClient(manifest.cluster),
  searchEndpoint = (manifest) => readCorpusIndexSearchBaseUrl(manifest.cluster),
  write = (line) => process.stdout.write(`${line}\n`),
  writeError = (line) => process.stderr.write(`${line}\n`),
}: RunCorpusGenerationOptions): Promise<number> => {
  if (args.length === 1 && args.at(0) === "--help") {
    write(USAGE);
    return 0;
  }
  const command = parseCorpusGenerationCommand(args);
  if (command.isErr()) {
    writeError(`refused (${command.error._tag}): ${command.error.message}`);
    if (command.error._tag === "CorpusGenerationUsageError") {
      writeError(USAGE);
    }
    return 1;
  }
  const context: CommandContext = {
    withDatabase:
      withDatabase ?? operatorDatabase(COMMAND_READS[command.value.type]),
    withSeedingDatabase,
    seedingBrake,
    withProofDatabase,
    proofBrake,
    proofClient,
    indexClient,
    retireEngine,
    searchEndpoint,
    write,
    writeError,
  };
  const outcome = await (async () => {
    switch (command.value.type) {
      case "status":
        return await runStatus(context);
      case "register":
        return await runRegister(context, command.value);
      case "serve":
        return await runServe(context, command.value);
      case "parity":
        return await runParity(context, command.value);
      case "seed":
        return await runSeed(context, command.value);
      case "walk-dates":
        return await runWalkDates(context, command.value);
      case "prove":
        return await runProve(context, command.value);
      case "retire":
        return await runRetire(context, command.value);
      case "wake-deferred":
        return await runWakeDeferred(context, command.value);
      case "projection-quarantine":
        return await runProjectionQuarantine(context, command.value);
      case "requeue-stalled-cleanup":
        return await runRequeueStalledCleanup(context, command.value);
      case "route-mode":
        return await runRouteMode(context, command.value);
      case "stale-held":
        return await runStaleHeld(context, command.value);
      default:
        command.value satisfies never;
        return panic(`Unhandled command: ${String(command.value)}`);
    }
  })();
  if (outcome.isErr()) {
    writeError(`refused (${outcome.error._tag}): ${outcome.error.message}`);
    return 1;
  }
  return outcome.value ?? 0;
};

if (import.meta.main) {
  await runScriptWithErrorOutput(async () => {
    // The door's connections stay open otherwise.
    process.exit(
      await runCorpusGenerationCommand({ args: process.argv.slice(2) }),
    );
  });
}
