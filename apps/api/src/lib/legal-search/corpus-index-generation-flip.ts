/**
 * The one guarded flip of a corpus family's serving generation, and the only
 * owner of the decision to make it. A flip back is the same call with the
 * pair reversed: the generation a flip replaces stays `building`, so it keeps
 * taking every change and passes the same guard.
 *
 * Which routes it must prove. Those the candidate declares; a candidate that
 * routes any country declares none, so those its own projection states name
 * (`corpus-index-named-routes.ts`), read in phase 1 and again under the
 * fence: a state that names a further route meanwhile refuses. For such a
 * candidate alone the operator may give up, by name and for this one flip,
 * countries it holds no copy of (`corpus-index-flip-give-up.ts`): their
 * routes need no proof, the parity accepts the loss of their copies and of
 * no other, and the receipt records them. Their routes must still be seeded.
 *
 * Two phases, so nothing slow ever runs under the fence.
 *
 * Phase 1 (`prepareCorpusIndexGenerationFlip`), short read-only transactions
 * whose statements are each bounded by a page or fetch size, to fail fast and
 * to gather what the fence cannot afford:
 * - the pair as the registry holds it (status and update time of each row);
 * - every route proof of the candidate current (`readCorpusIndexRouteProofsTx`);
 * - the parity coverage walk over the serving generation's states, the long
 *   part (`walkCorpusIndexFlipCoverage`), after an insert watermark it takes
 *   under the exclusive projection fence for one statement, its only lock;
 * - then, last, so the window before the fence is seconds and not the walk's
 *   length: the route proofs again, and the engine read against them. Every
 *   proven index must still be the incarnation its proof walked, and hold at
 *   least as many documents in total as the revisions PostgreSQL records as
 *   applied there expect (one sum per index over one snapshot, read in
 *   bounded fetches, then one exact count, so a revision applied after the
 *   snapshot only adds to the count).
 *
 * Phase 2 (`commitCorpusIndexGenerationFlipTx`), one transaction with a short
 * `lock_timeout` and `statement_timeout`, so a busy database refuses instead
 * of making writers wait: the activation fence (canonical sources), then the
 * exclusive projection mutation fence, in the order canonical writers take
 * their side of each, so no writer can close a deadlock cycle with it. Under
 * the fence no projection state, intent or registry row can change, and it
 * re-reads, from PostgreSQL only:
 * - the pair, by identity (any lifecycle transition since phase 1 refuses);
 * - the countries given up, each of which the candidate must still hold no
 *   copy of;
 * - the parity verdict (`decideCorpusIndexFlipParityTx`: the walk's tail,
 *   what changed behind its cursor, and the regression statement; that module
 *   says why that makes the walk exact);
 * - the route proofs, which must be the very proofs phase 1 checked against
 *   the engine (same incarnation and pass), so an engine read is never taken
 *   under the fence and never trusted for a proof it did not read;
 * - every route of BOTH generations seeded.
 * Then it swaps: candidate building -> serving, the replaced one serving ->
 * building, and writes the receipt (whose digest PostgreSQL computes from the
 * stored row) and the system audit run with it. A dry run takes the same
 * transaction and the same fences, holding projection writers back for as
 * long as its reads take, and writes nothing: it takes no row lock, so it is
 * never even assigned a transaction id.
 *
 * Any refusal of the database to give the flip its locks or its time (a lock
 * or statement timeout, a deadlock, the operator lane's budget) is `busy`:
 * nothing was written, and a retry when the projection is quieter may pass.
 *
 * What it does not check: the search evaluation (run by hand and attached to
 * the go), and that every revision's documents are in the engine one by one:
 * the count is a total, which superseded copies not yet cleaned up also add
 * to, so it catches a loss larger than those leftovers and no other. The
 * route proof's census is what reads each revision: at most the maximum age
 * old, or, when the operator accepts older unrevoked proofs for this one flip
 * (`proofAge`), at most the accepted age; phase 2 judges the proofs by the
 * same rule under the fence, and the receipt records the rule and, per
 * route, the proving pass's start and its age then.
 */
import { panic, Result, TaggedError } from "better-result";
import { eq, type SQL, sql } from "drizzle-orm";

import { declareFingerprintFields } from "@stll/errors";

import { CorpusSchemaLaneUnavailableError } from "@/api/db/corpus-schema-lane";
import {
  corpusIndexGenerationFlips,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { clampSharedPoolTimeout } from "@/api/db/shared-pool-timeout-policy";
import {
  setSharedTransactionTimeouts,
  sharedPoolTimeoutPolicy,
} from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readBounded } from "@/api/lib/db/read-bounded";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import type { CorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import {
  type CorpusIndexFlipGivenUp,
  type CorpusIndexFlipGiveUpRefusedError,
  readCorpusIndexFlipGivenUpTx,
} from "@/api/lib/legal-search/corpus-index-flip-give-up";
import {
  CORPUS_INDEX_FLIP_WATERMARK_LOCK_TIMEOUT_MS,
  type CorpusIndexFlipCoverageWalk,
  type CorpusIndexFlipPairRefusedError,
  type CorpusIndexFlipParity,
  type CorpusIndexFlipParityReadError,
  decideCorpusIndexFlipParityTx,
  walkCorpusIndexFlipCoverage,
} from "@/api/lib/legal-search/corpus-index-flip-parity";
import { corpusIndexGenerationFlipReceiptDigest } from "@/api/lib/legal-search/corpus-index-generation-flip-receipt";
import {
  CorpusOrphanErasesPendingError,
  lockCorpusIndexGenerationActivationTx,
  requireRemovedDocumentsErasedTx,
  setServingCorpusIndexGenerationTx,
} from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  corpusIndexManifestDigest,
  corpusIndexManifestIsPartial,
  corpusIndexRouteSetIsOpen,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CorpusIndexProjectionFenceBusyError,
  type CorpusIndexProjectionFlipFence,
  lockCorpusIndexProjectionFlipTx,
} from "@/api/lib/legal-search/corpus-index-projection-revision";
import {
  CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
  type CorpusIndexRouteProofAgeAcceptance,
  corpusIndexRouteProofAgeHours,
} from "@/api/lib/legal-search/corpus-index-route-proof-contract";
import {
  checkCorpusIndexRouteProofIncarnations,
  type CorpusIndexGenerationRouteProofs,
  type CurrentCorpusIndexRouteProof,
  readCorpusIndexRouteProofsTx,
} from "@/api/lib/legal-search/corpus-index-route-proof-store";
import { readCorpusIndexRouteSeedingsUnderFlipFenceTx } from "@/api/lib/legal-search/corpus-index-route-seeding";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import type { IngestionTransactionRunner } from "@/api/lib/replay-safe-ingestion";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

/** How long the flip waits for any one lock before it refuses. */
const FLIP_LOCK_TIMEOUT_MS = 2000;
/** How long any one statement under the fence may run before it refuses. */
const FLIP_STATEMENT_TIMEOUT_MS = 20_000;

/** Registry rows one family holds: a handful. */
const REGISTRY_READ_LIMIT = 64;

/** What the engine side of the flip reads. */
export type CorpusIndexFlipEngine = Pick<
  CorpusIndexClient,
  "search" | "readIndexIncarnation"
>;

/**
 * Why a flip did not happen, by class, so a caller can tell a refusal to fix
 * (registry, parity, proofs, seeding, engine) from one to retry (busy) or to
 * finish reading (undecided).
 */
export type CorpusIndexFlipRefusal =
  | {
      class: "registry";
      reason:
        | "not_registered"
        | "not_building"
        | "contract_mismatch"
        | "partial_generation"
        | "replacing_mismatch"
        | "generation_changed"
        | "jurisdiction_serving_pointer";
    }
  | {
      class: "give_up";
      reason: CorpusIndexFlipGiveUpRefusedError["reason"] | "country_indexed";
    }
  | { class: "parity"; reason: "regressions" }
  | { class: "registry"; reason: "orphan_erases_pending"; pending: number }
  | { class: "route_proofs"; reason: "not_current" | "proof_changed" }
  | { class: "seeding"; reason: "candidate_unseeded" | "serving_unseeded" }
  | { class: "engine"; reason: "index_replaced" | "documents_missing" }
  | {
      class: "busy";
      reason:
        | "lock_unavailable"
        | "statement_timeout"
        | "deadlock_victim"
        | "lane_budget_spent";
      phase: CorpusIndexFlipPhase;
      limit: CorpusIndexFlipBusyLimit;
    }
  | {
      class: "undecided";
      reason: "parity_undecided" | "engine_unreadable" | "read_failed";
    };

export class CorpusIndexGenerationFlipRefusedError extends TaggedError(
  "CorpusIndexGenerationFlipRefusedError",
)<{
  message: string;
  refusal: CorpusIndexFlipRefusal;
  /** The refusal's reason, the field failures are grouped by. */
  reason: CorpusIndexFlipRefusal["reason"];
  /** One line per finding an operator acts on (routes, counts, statuses). */
  details: readonly string[];
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const refuse = (
  refusal: CorpusIndexFlipRefusal,
  message: string,
  details: readonly string[] = [],
) =>
  Result.err(
    new CorpusIndexGenerationFlipRefusedError({
      message,
      refusal,
      reason: refusal.reason,
      details,
    }),
  );

type BusyReason = Extract<CorpusIndexFlipRefusal, { class: "busy" }>["reason"];

/**
 * Whether `cause` is the database or the operator lane declining the flip its
 * locks or its time, and which. Every such failure aborts the transaction it
 * happened in, so nothing it was part of is written.
 */
export const corpusIndexFlipBusyReasonOf = (
  cause: unknown,
): BusyReason | null => {
  if (
    isPgError(cause, PG_ERROR.LOCK_NOT_AVAILABLE) ||
    cause instanceof CorpusIndexProjectionFenceBusyError
  ) {
    return "lock_unavailable";
  }
  if (isPgError(cause, PG_ERROR.QUERY_CANCELED)) {
    return "statement_timeout";
  }
  if (isPgError(cause, PG_ERROR.DEADLOCK_DETECTED)) {
    return "deadlock_victim";
  }
  if (
    cause instanceof CorpusSchemaLaneUnavailableError ||
    (cause instanceof DOMException &&
      (cause.name === "TimeoutError" || cause.name === "AbortError"))
  ) {
    return "lane_budget_spent";
  }
  return null;
};

/** The phase of the flip the database or the lane declined. */
type CorpusIndexFlipPhase = { type: "prepare" } | { type: "commit" };

const PHASES = {
  prepare: { type: "prepare" },
  commit: { type: "commit" },
} as const satisfies {
  [Type in CorpusIndexFlipPhase["type"]]: Extract<
    CorpusIndexFlipPhase,
    { type: Type }
  >;
};

/**
 * The limit the refused statement ran under, as the shared pool's policy
 * puts it in force: `ms` null where the pool sets none, so the server's
 * default applies; `none` for a refusal no timeout made (a deadlock victim,
 * the lane's budget).
 */
type CorpusIndexFlipBusyLimit =
  | { type: "lock_timeout"; ms: number | null }
  | { type: "statement_timeout"; ms: number | null }
  | { type: "none" };

const inForce = (requestedMs: number) =>
  clampSharedPoolTimeout(requestedMs, sharedPoolTimeoutPolicy);

/**
 * The limits each phase's statements run under. Phase 1 sets one lock
 * timeout, for its insert watermark's wait for the fence; every other phase 1
 * statement runs under the pool's statement timeout and the server's lock
 * timeout. Phase 2 sets both for its one transaction.
 */
export const CORPUS_INDEX_FLIP_LIMITS = {
  prepare: {
    statementTimeoutMs: sharedPoolTimeoutPolicy.effectiveStatementTimeoutMs,
    watermarkLockTimeoutMs: inForce(
      CORPUS_INDEX_FLIP_WATERMARK_LOCK_TIMEOUT_MS,
    ),
    lockTimeoutMs: null,
  },
  commit: {
    statementTimeoutMs: inForce(FLIP_STATEMENT_TIMEOUT_MS),
    lockTimeoutMs: inForce(FLIP_LOCK_TIMEOUT_MS),
  },
} as const;

type FlipBusy = { reason: BusyReason; limit: CorpusIndexFlipBusyLimit };

/**
 * The busy refusal `cause` is in `phase`, with the limit of the statement
 * that was refused, or null when `cause` is not the database or the lane
 * declining the flip. In phase 1 only the insert watermark's wait refuses as
 * the fence's own error; any other lock wait there ran under the server's
 * lock timeout.
 */
const flipBusyOf = (
  cause: unknown,
  phase: CorpusIndexFlipPhase,
): FlipBusy | null => {
  const reason = corpusIndexFlipBusyReasonOf(cause);
  if (reason === null) {
    return null;
  }
  switch (reason) {
    case "lock_unavailable":
      switch (phase.type) {
        case "prepare":
          return {
            reason,
            limit: {
              type: "lock_timeout",
              ms:
                cause instanceof CorpusIndexProjectionFenceBusyError
                  ? CORPUS_INDEX_FLIP_LIMITS.prepare.watermarkLockTimeoutMs
                  : CORPUS_INDEX_FLIP_LIMITS.prepare.lockTimeoutMs,
            },
          };
        case "commit":
          return {
            reason,
            limit: {
              type: "lock_timeout",
              ms: CORPUS_INDEX_FLIP_LIMITS.commit.lockTimeoutMs,
            },
          };
        default:
          phase satisfies never;
          return panic("Unhandled flip phase");
      }
    case "statement_timeout":
      return {
        reason,
        limit: {
          type: "statement_timeout",
          ms: CORPUS_INDEX_FLIP_LIMITS[phase.type].statementTimeoutMs,
        },
      };
    case "deadlock_victim":
    case "lane_budget_spent":
      return { reason, limit: { type: "none" } };
    default:
      reason satisfies never;
      return panic("Unhandled flip busy reason");
  }
};

const PHASE_NAMES = {
  prepare: "phase 1 (prepare)",
  commit: "phase 2 (under the fence)",
} as const satisfies Record<CorpusIndexFlipPhase["type"], string>;

const busyLine = ({ reason, limit }: FlipBusy) => {
  switch (limit.type) {
    case "lock_timeout":
      return limit.ms === null
        ? "a lock was not granted within the server's default lock timeout (the pool sets none)"
        : `a lock was not granted within ${String(limit.ms)} ms`;
    case "statement_timeout":
      return limit.ms === null
        ? "a statement ran past the server's default statement timeout (the pool sets none) or was cancelled"
        : `a statement ran past ${String(limit.ms)} ms or was cancelled`;
    case "none":
      return reason === "deadlock_victim"
        ? "it was chosen as a deadlock victim"
        : "the operator lane's time budget ran out";
    default:
      limit satisfies never;
      return panic("Unhandled flip busy limit");
  }
};

const refuseBusy = (
  busy: FlipBusy,
  phase: CorpusIndexFlipPhase,
  { family, candidate }: { family: CorpusFamily; candidate: string },
) =>
  refuse(
    { class: "busy", reason: busy.reason, phase, limit: busy.limit },
    `The flip of ${family}/${candidate} did not get its locks or its time in ${PHASE_NAMES[phase.type]} (${busyLine(busy)}); nothing changed, retry when the projection is quieter`,
  );

export type CorpusIndexFlipRequest = {
  family: CorpusFamily;
  /** The generation to serve. */
  candidate: string;
  /**
   * The generation the operator means to replace (null: none serves); a flip
   * whose registry says otherwise is refused. `unchecked` only for reports.
   */
  replacing:
    { type: "unchecked" } | { type: "named"; generation: string | null };
  /** Serving changes younger than this many minutes are expected lag. */
  exemptMinutes: number;
  coverage: { pageSize: number; pageBudget: number };
  /** The oldest route proof (from its pass's start) the flip accepts. */
  proofAge: CorpusIndexFlipProofAge;
  /**
   * Countries, each once, whose copies the operator gives up with this flip:
   * the candidate holds none of them (`corpus-index-flip-give-up.ts`).
   */
  giveUp: readonly string[];
};

/**
 * How old a route proof the flip takes as current: at most the maximum age
 * (`maxAgeHours` may only tighten it), or, for this one flip, also an
 * unrevoked proof up to the age an operator accepts.
 */
export type CorpusIndexFlipProofAge =
  | { type: "maximum_age"; maxAgeHours: number }
  | {
      type: "operator_acceptance";
      acceptance: CorpusIndexRouteProofAgeAcceptance;
    };

/** A registry row as the flip identifies it. */
type RegistryIdentity = { generation: string; updatedAtUs: string };

/** One route's proof, as phase 1 checked it against the engine. */
type CheckedRouteProof = CurrentCorpusIndexRouteProof;

/** One route's applied documents: PostgreSQL's sum, then the engine's count. */
type RouteDocuments = {
  indexId: string;
  appliedRevisions: number;
  expected: number;
  engine: number;
};

export type CorpusIndexFlipPlan =
  | { type: "already_serving"; family: CorpusFamily; candidate: string }
  | {
      type: "flip";
      request: CorpusIndexFlipRequest;
      candidate: RegistryIdentity;
      serving: RegistryIdentity | null;
      proofs: readonly CheckedRouteProof[];
      documents: readonly RouteDocuments[];
      /** Null on a family's first flip: nothing serves, nothing to lose. */
      walk: CorpusIndexFlipCoverageWalk | null;
    };

type ProjectionTransactionRunner = IngestionTransactionRunner<Transaction>;

const epochMicros = sql`(extract(epoch FROM ${corpusIndexGenerations.updatedAt}) * 1000000)::bigint::text`;

const readFamilyTx = async (tx: Transaction, family: CorpusFamily) => {
  const read = await readBounded(
    tx
      .select({
        generation: corpusIndexGenerations.generation,
        status: corpusIndexGenerations.status,
        manifestDigest: corpusIndexGenerations.manifestDigest,
        updatedAtUs: sql<string>`${epochMicros}`,
      })
      .from(corpusIndexGenerations)
      .where(eq(corpusIndexGenerations.family, family))
      .orderBy(corpusIndexGenerations.generation),
    REGISTRY_READ_LIMIT,
  );
  return read.type === "overflow"
    ? panic(`More generations registered than a family holds: ${family}`)
    : read.rows;
};

type RegistryReading =
  | { type: "already_serving" }
  | {
      type: "flip";
      candidate: RegistryIdentity;
      serving: RegistryIdentity | null;
    };

/** The pair the registry names, or why it cannot be flipped. */
const readPairTx = async (
  tx: Transaction,
  request: CorpusIndexFlipRequest,
): Promise<Result<RegistryReading, CorpusIndexGenerationFlipRefusedError>> => {
  const { family, candidate } = request;
  const rows = await readFamilyTx(tx, family);
  const candidateRow = rows.find(({ generation }) => generation === candidate);
  if (candidateRow === undefined) {
    return refuse(
      { class: "registry", reason: "not_registered" },
      `${family}/${candidate} is not registered; register it and let it build first`,
    );
  }
  const manifest = requireCorpusIndexManifest(family, candidate);
  if (candidateRow.manifestDigest !== corpusIndexManifestDigest(manifest)) {
    return refuse(
      { class: "registry", reason: "contract_mismatch" },
      `${family}/${candidate} is registered with manifest digest ${candidateRow.manifestDigest}, but the code declares ${corpusIndexManifestDigest(manifest)}`,
    );
  }
  if (corpusIndexManifestIsPartial(manifest)) {
    return refuse(
      { class: "registry", reason: "partial_generation" },
      `${family}/${candidate} is a partial generation and cannot serve the family`,
    );
  }
  if (candidateRow.status === "serving") {
    return Result.ok({ type: "already_serving" });
  }
  if (candidateRow.status !== "building") {
    return refuse(
      { class: "registry", reason: "not_building" },
      `${family}/${candidate} is ${candidateRow.status}; only a building generation takes every change and can serve`,
    );
  }
  const servingRows = rows.filter(({ status }) => status === "serving");
  if (servingRows.length > 1) {
    return panic(`Expected one serving corpus generation: ${family}`);
  }
  const servingRow = servingRows.at(0);
  const serving =
    servingRow === undefined
      ? null
      : {
          generation: servingRow.generation,
          updatedAtUs: servingRow.updatedAtUs,
        };
  if (
    request.replacing.type === "named" &&
    request.replacing.generation !== (serving?.generation ?? null)
  ) {
    return refuse(
      { class: "registry", reason: "replacing_mismatch" },
      `${family} is served by ${serving?.generation ?? "no generation"}, not ${request.replacing.generation ?? "no generation"} as the flip names`,
    );
  }
  return Result.ok({
    type: "flip",
    candidate: {
      generation: candidateRow.generation,
      updatedAtUs: candidateRow.updatedAtUs,
    },
    serving,
  });
};

const routeProofLines = (
  proofs: Exclude<CorpusIndexGenerationRouteProofs, { type: "all_current" }>,
): string[] => {
  switch (proofs.type) {
    case "generation_absent":
      return ["the generation is not registered"];
    case "not_ready":
      if (proofs.routes.length === 0) {
        return [
          "no state of the generation names a route this flip could prove",
        ];
      }
      return proofs.routes.map(({ indexId, status }) => {
        switch (status.type) {
          case "current":
            return `${indexId}: current`;
          case "never_proven":
            return `${indexId}: never proven`;
          case "revoked":
            return `${indexId}: revoked (${status.reason})`;
          case "expired":
            return `${indexId}: expired (proving pass started ${status.provenPassStartedAtUs} us, ${corpusIndexRouteProofAgeHours(status.provenPassAgeUs)} h ago)`;
          case "unattested":
            return `${indexId}: group not attested (${status.reason})`;
          default:
            status satisfies never;
            return panic("Unhandled route proof status");
        }
      });
    default:
      proofs satisfies never;
      return panic("Unhandled route proofs");
  }
};

/** What else an operator can do about a candidate that routes any country. */
const openRouteSetLines = ({
  family,
  candidate,
}: CorpusIndexFlipRequest): string[] =>
  corpusIndexRouteSetIsOpen(requireCorpusIndexManifest(family, candidate))
    ? [
        `the routes are those the states of ${candidate} name; a country it holds no copy of can be given up by name`,
      ]
    : [];

const proofAgeLine = (age: CorpusIndexFlipProofAge) => {
  switch (age.type) {
    case "maximum_age":
      return `at most ${String(age.maxAgeHours)} h old`;
    case "operator_acceptance":
      return `at most ${String(CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS)} h old, or unrevoked and at most ${String(age.acceptance.hours)} h old as the operator accepts`;
    default:
      age satisfies never;
      return panic("Unhandled flip proof age");
  }
};

/** The countries the request gives up, as this transaction finds them. */
const readGivenUpTx = async (
  tx: Transaction,
  { family, candidate, giveUp }: CorpusIndexFlipRequest,
  serving: RegistryIdentity | null,
): Promise<
  Result<CorpusIndexFlipGivenUp[], CorpusIndexGenerationFlipRefusedError>
> => {
  const givenUp = await readCorpusIndexFlipGivenUpTx(tx, {
    family,
    serving: serving?.generation ?? null,
    candidate,
    countries: giveUp,
  });
  return givenUp.isErr()
    ? refuse(
        { class: "give_up", reason: givenUp.error.reason },
        givenUp.error.message,
      )
    : Result.ok(givenUp.value);
};

const readCurrentProofsTx = async (
  tx: Transaction,
  request: CorpusIndexFlipRequest,
  givenUp: readonly CorpusIndexFlipGivenUp[],
): Promise<
  Result<
    Extract<CorpusIndexGenerationRouteProofs, { type: "all_current" }>,
    CorpusIndexGenerationFlipRefusedError
  >
> => {
  const target = { family: request.family, generation: request.candidate };
  const { proofAge } = request;
  const proofs =
    proofAge.type === "maximum_age"
      ? await readCorpusIndexRouteProofsTx(tx, target, {
          maxAgeHours: proofAge.maxAgeHours,
          givenUp,
        })
      : await readCorpusIndexRouteProofsTx(tx, target, {
          operatorAcceptance: proofAge.acceptance,
          givenUp,
        });
  return proofs.type === "all_current"
    ? Result.ok(proofs)
    : refuse(
        { class: "route_proofs", reason: "not_current" },
        `Not every route of ${request.family}/${request.candidate} has a current proof (${proofAgeLine(proofAge)})`,
        [...routeProofLines(proofs), ...openRouteSetLines(request)],
      );
};

const states = corpusIndexProjectionStates;
const intents = corpusIndexProjectionIntents;

/**
 * Applied states one census fetch reads at most, so each statement of the
 * census is bounded by it whatever the route's size.
 */
const CORPUS_INDEX_FLIP_CENSUS_FETCH_ROWS = 10_000;

const APPLIED_CENSUS_CURSOR = sql.identifier(
  "corpus_index_flip_applied_census",
);

type AppliedCensusTarget = {
  family: CorpusFamily;
  generation: string;
  indexId: string;
};

/**
 * The census cursor: the expected count of the revision every applied state
 * of one index names, in entity order, so the plan walks the applied-census
 * index from its start and every fetch reads on from where the last ended.
 */
export const corpusIndexFlipAppliedCensusCursorQuery = ({
  family,
  generation,
  indexId,
}: AppliedCensusTarget): SQL => sql`
    DECLARE ${APPLIED_CENSUS_CURSOR} NO SCROLL CURSOR FOR
      SELECT named.expected
      FROM ${states}
      JOIN LATERAL (
        SELECT ${intents.expectedDocumentCount} AS expected
        FROM ${intents}
        WHERE ${intents.id} = ${states.appliedRevision}
        LIMIT 1
      ) named ON true
      WHERE ${states.family} = ${family}
        AND ${states.generation} = ${generation}
        AND ${states.appliedIndexId} = ${indexId}
        AND ${states.appliedAction} = 'upsert'
        AND ${states.appliedRevision} IS NOT NULL
      ORDER BY ${states.entityId}
  `;

/**
 * The documents PostgreSQL records as applied on one index: the expected
 * count of every revision a state names there, as of one snapshot. A cursor
 * fixes the snapshot when it is declared and every fetch reads on from it;
 * each fetch is its own statement, so the statement timeout bounds one
 * fetch, never the whole route. (The runner's transaction has run a
 * statement before this one, so it cannot be raised to repeatable read; the
 * cursor gives the one snapshot instead.)
 */
export const readCorpusIndexAppliedDocumentsTx = async (
  tx: Transaction,
  target: AppliedCensusTarget,
  fetchRows: number = CORPUS_INDEX_FLIP_CENSUS_FETCH_ROWS,
): Promise<{ appliedRevisions: number; expected: number }> => {
  if (!Number.isSafeInteger(fetchRows) || fetchRows < 1) {
    return panic("Invalid applied census fetch size");
  }
  await tx.execute(corpusIndexFlipAppliedCensusCursorQuery(target));
  const tally = { appliedRevisions: 0, expected: 0 };
  const fetchNext = sql`FETCH FORWARD ${sql.raw(String(fetchRows))} FROM ${APPLIED_CENSUS_CURSOR}`;
  for (;;) {
    // db-await-in-loop: one bounded fetch per statement, all from the cursor's one snapshot
    const fetched = await tx.execute(fetchNext);
    const rows = executedRows(fetched);
    for (const row of rows) {
      const expected = isRecord(row) ? row["expected"] : undefined;
      if (expected !== null && typeof expected !== "number") {
        return panic("Malformed applied document count");
      }
      tally.appliedRevisions += 1;
      tally.expected += expected ?? 0;
    }
    if (rows.length < fetchRows) {
      break;
    }
  }
  await tx.execute(sql`CLOSE ${APPLIED_CENSUS_CURSOR}`);
  if (!Number.isSafeInteger(tally.expected)) {
    return panic("Malformed applied document count");
  }
  return tally;
};

/** A parity refusal from either phase, as the flip's refusal. */
const refuseParity = (
  error: CorpusIndexFlipPairRefusedError | CorpusIndexFlipParityReadError,
  phase: CorpusIndexFlipPhase,
  request: CorpusIndexFlipRequest,
) => {
  if (error._tag === "CorpusIndexFlipPairRefusedError") {
    return refuse(
      error.reason === "jurisdiction_serving_pointer"
        ? { class: "registry", reason: "jurisdiction_serving_pointer" }
        : { class: "registry", reason: "generation_changed" },
      error.message,
    );
  }
  const busy = flipBusyOf(error.cause, phase);
  return busy === null
    ? refuse({ class: "undecided", reason: "read_failed" }, error.message)
    : refuseBusy(busy, phase, request);
};

/**
 * The engine read against the proofs current now: every proven index still
 * the incarnation its proof walked, then, per route, PostgreSQL's sum of the
 * documents its applied revisions expect and the engine's total count, in
 * that order.
 */
/**
 * The engine's side of "the candidate holds none of it": the index of a
 * given-up country is missing or empty. Documents there that no state names
 * would otherwise go live unproven.
 */
const checkGivenUpIndexes = async (
  engine: CorpusIndexFlipEngine,
  { family, candidate }: CorpusIndexFlipRequest,
  givenUp: readonly CorpusIndexFlipGivenUp[],
): Promise<Result<void, CorpusIndexGenerationFlipRefusedError>> => {
  const unreadable = (indexId: string, why: string) =>
    refuse(
      { class: "undecided", reason: "engine_unreadable" },
      `Could not read whether ${indexId} is empty: ${why}`,
    );
  for (const { country, candidateIndexId: indexId } of givenUp) {
    const incarnation = await engine.readIndexIncarnation(
      indexId,
      "unobserved",
    );
    if (incarnation.isErr()) {
      return unreadable(indexId, incarnation.error.message);
    }
    if (incarnation.value.type === "missing") {
      continue;
    }
    const counted = await engine.search({
      observer: "unobserved",
      indexId,
      query: "*",
      maxHits: 0,
    });
    if (counted.isErr()) {
      return unreadable(indexId, counted.error.message);
    }
    if (counted.value.numHits > 0) {
      return refuse(
        { class: "give_up", reason: "country_indexed" },
        `${indexId} of ${family}/${candidate} holds ${String(counted.value.numHits)} documents no state names, so ${country} cannot be given up; let their removal finish or prove the route`,
      );
    }
  }
  return Result.ok(undefined);
};

const checkEngine = async (
  runInTransaction: ProjectionTransactionRunner,
  engine: CorpusIndexFlipEngine,
  request: CorpusIndexFlipRequest,
  givenUp: readonly CorpusIndexFlipGivenUp[],
): Promise<
  Result<
    { proofs: readonly CheckedRouteProof[]; documents: RouteDocuments[] },
    CorpusIndexGenerationFlipRefusedError
  >
> => {
  const { family, candidate } = request;
  const empty = await checkGivenUpIndexes(engine, request, givenUp);
  if (empty.isErr()) {
    return Result.err(empty.error);
  }
  const proofs = await runInTransaction(
    async (tx) => await readCurrentProofsTx(tx, request, givenUp),
  );
  if (proofs.isErr()) {
    return Result.err(proofs.error);
  }
  const held = await checkCorpusIndexRouteProofIncarnations({
    client: engine,
    proofs: proofs.value,
  });
  if (held.isErr()) {
    return refuse(
      { class: "undecided", reason: "engine_unreadable" },
      `Could not read the engine incarnations of ${family}/${candidate}: ${held.error.message}`,
    );
  }
  if (held.value.type === "replaced") {
    return refuse(
      { class: "engine", reason: "index_replaced" },
      `An index of ${family}/${candidate} is not the one its proof walked; prove the route again`,
      held.value.indexIds.map((indexId) => `${indexId}: replaced or missing`),
    );
  }
  const documents: RouteDocuments[] = [];
  for (const { indexId } of proofs.value.routes) {
    // db-await-in-loop: one PostgreSQL sum, then one engine count, per route, in that order
    const applied = await runInTransaction(
      async (tx) =>
        await readCorpusIndexAppliedDocumentsTx(tx, {
          family,
          generation: candidate,
          indexId,
        }),
    );
    const counted = await engine.search({
      observer: "unobserved",
      indexId,
      query: "*",
      maxHits: 0,
    });
    if (counted.isErr()) {
      return refuse(
        { class: "undecided", reason: "engine_unreadable" },
        `Could not count the documents of ${indexId}: ${counted.error.message}`,
      );
    }
    documents.push({ indexId, ...applied, engine: counted.value.numHits });
  }
  const short = documents.filter(
    ({ expected, engine: counted }) => counted < expected,
  );
  if (short.length > 0) {
    return refuse(
      { class: "engine", reason: "documents_missing" },
      `An index of ${family}/${candidate} holds fewer documents in total than the revisions applied there expect, so some are certainly gone; prove the route again`,
      short.map(
        ({ indexId, expected, engine: counted }) =>
          `${indexId}: ${String(counted)} documents in total, applied revisions expect ${String(expected)}`,
      ),
    );
  }
  return Result.ok({ proofs: proofs.value.routes, documents });
};

/**
 * The coverage walk over the serving generation, refused when it found a
 * decision the candidate has no state for, did not reach its end, or listed
 * more uncovered states than the fenced phase probes again.
 */
const walkServing = async (
  runInTransaction: ProjectionTransactionRunner,
  request: CorpusIndexFlipRequest,
  serving: string,
): Promise<
  Result<CorpusIndexFlipCoverageWalk, CorpusIndexGenerationFlipRefusedError>
> => {
  const { family, candidate } = request;
  const walk = await walkCorpusIndexFlipCoverage({
    runInTransaction,
    family,
    candidate,
    coverage: { ...request.coverage, resumeFrom: null },
  });
  if (walk.isErr()) {
    return refuseParity(walk.error, PHASES.prepare, request);
  }
  const { coverage, uncovered } = walk.value;
  if (coverage.missing > 0) {
    return refuse(
      { class: "parity", reason: "regressions" },
      `${String(coverage.missing)} decisions ${serving} shows have no state in ${candidate}`,
      coverage.sample.map((entityId) => `no state: ${entityId}`),
    );
  }
  if (coverage.type !== "complete") {
    return refuse(
      { class: "undecided", reason: "parity_undecided" },
      `The coverage walk over ${serving} did not reach its end within ${String(request.coverage.pageBudget)} pages; raise the page budget`,
    );
  }
  if (uncovered.type === "too_many") {
    return refuse(
      { class: "undecided", reason: "parity_undecided" },
      `${String(uncovered.count)} states of ${serving} have no state in ${candidate} (none wants an upsert now), more than the fenced phase can probe again; seed them in ${candidate} first`,
    );
  }
  return Result.ok(walk.value);
};

const prepareFlip = async ({
  runInTransaction,
  engine,
  request,
}: {
  runInTransaction: ProjectionTransactionRunner;
  engine: CorpusIndexFlipEngine;
  request: CorpusIndexFlipRequest;
}): Promise<
  Result<CorpusIndexFlipPlan, CorpusIndexGenerationFlipRefusedError>
> => {
  const { family, candidate } = request;
  const pair = await runInTransaction(
    async (tx) => await readPairTx(tx, request),
  );
  if (pair.isErr()) {
    return Result.err(pair.error);
  }
  if (pair.value.type === "already_serving") {
    return Result.ok({ type: "already_serving", family, candidate });
  }
  const { serving } = pair.value;
  const givenUp = await runInTransaction(
    async (tx) => await readGivenUpTx(tx, request, serving),
  );
  if (givenUp.isErr()) {
    return Result.err(givenUp.error);
  }
  // Fail fast: a route with no current proof refuses before the long walk.
  const proven = await runInTransaction(
    async (tx) => await readCurrentProofsTx(tx, request, givenUp.value),
  );
  if (proven.isErr()) {
    return Result.err(proven.error);
  }
  const walk =
    serving === null
      ? Result.ok(null)
      : await walkServing(runInTransaction, request, serving.generation);
  if (walk.isErr()) {
    return Result.err(walk.error);
  }
  // Last before the fence: the engine read, against the proofs current now.
  const checked = await checkEngine(
    runInTransaction,
    engine,
    request,
    givenUp.value,
  );
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  return Result.ok({
    type: "flip",
    request,
    candidate: pair.value.candidate,
    serving,
    proofs: checked.value.proofs,
    documents: checked.value.documents,
    walk: walk.value,
  });
};

/**
 * Phase 1: everything that reads the engine or walks long, with no lock
 * held. `runInTransaction` should open read-only transactions.
 */
export const prepareCorpusIndexGenerationFlip = async (options: {
  runInTransaction: ProjectionTransactionRunner;
  engine: CorpusIndexFlipEngine;
  request: CorpusIndexFlipRequest;
}): Promise<
  Result<CorpusIndexFlipPlan, CorpusIndexGenerationFlipRefusedError>
> => {
  const prepared = await Result.tryPromise({
    try: async () => await prepareFlip(options),
    catch: (cause) => cause,
  });
  if (prepared.isOk()) {
    return prepared.value;
  }
  const busy = flipBusyOf(prepared.error, PHASES.prepare);
  return busy === null
    ? panic("Corpus generation flip preparation failed", prepared.error)
    : refuseBusy(busy, PHASES.prepare, options.request);
};

/** What the flip gathered, and what it read under the fence. */
type CorpusIndexFlipEvidence = {
  family: CorpusFamily;
  from: string | null;
  to: string;
  /** The pair's registry rows, read in phase 1 and found unchanged under the fence. */
  registry: { candidate: RegistryIdentity; serving: RegistryIdentity | null };
  /**
   * The countries the operator gave up, read under the fence: the candidate
   * names no copy of them, the replaced generation `lostCopies`.
   */
  givenUp: readonly Pick<CorpusIndexFlipGivenUp, "country" | "lostCopies">[];
  /** Read under the fence, from the walk phase 1 made. */
  parity: {
    exemptMinutes: number;
    watermark: string;
    walk: {
      pages: number;
      walked: number;
      last: string | null;
      insertWatermark: CorpusIndexFlipCoverageWalk["insertWatermark"];
    };
    coverageWalked: number;
    tail: CorpusIndexFlipParity["tail"];
    behindCursor: CorpusIndexFlipParity["behindCursor"];
    walked: CorpusIndexFlipParity["regressions"]["walked"];
    exempt: number;
  } | null;
  /** The proof age rule both phases judged the proofs by. */
  proofAge:
    | { type: "maximum_age"; maxAgeHours: number }
    | {
        type: "operator_acceptance";
        maximumAgeHours: number;
        acceptedHours: number;
      };
  /**
   * Checked against the engine in phase 1 and read again under the fence,
   * unchanged; each pass's age and what it is current by are as read under
   * the fence.
   */
  routeProofs: readonly CheckedRouteProof[];
  /** Read in phase 1: PostgreSQL's sum, then the engine's total (a lower bound). */
  documents: readonly RouteDocuments[];
  /** Read under the fence. */
  seedings: {
    candidate: readonly { indexId: string; passNumber: number }[];
    serving: readonly { indexId: string; passNumber: number }[] | null;
  };
  /** The system audit run recorded with the receipt; null on a dry run. */
  auditRun: string | null;
};

export type CorpusIndexFlipOutcome =
  | { type: "already_serving"; family: CorpusFamily; candidate: string }
  | { type: "checked"; evidence: CorpusIndexFlipEvidence }
  | {
      type: "flipped";
      evidence: CorpusIndexFlipEvidence;
      /** As PostgreSQL computed it from the stored receipt row. */
      evidenceDigest: string;
      receiptId: SafeId<"corpusIndexGenerationFlip">;
    };

const recordedProofAge = (
  age: CorpusIndexFlipProofAge,
): CorpusIndexFlipEvidence["proofAge"] => {
  switch (age.type) {
    case "maximum_age":
      return { type: "maximum_age", maxAgeHours: age.maxAgeHours };
    case "operator_acceptance":
      return {
        type: "operator_acceptance",
        maximumAgeHours: CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
        acceptedHours: age.acceptance.hours,
      };
    default:
      age satisfies never;
      return panic("Unhandled flip proof age");
  }
};

const sameProof = (left: CheckedRouteProof, right: CheckedRouteProof) =>
  left.indexId === right.indexId &&
  left.incarnation === right.incarnation &&
  left.provenPassStartedAtUs === right.provenPassStartedAtUs &&
  left.provenAtUs === right.provenAtUs;

const readSeededTx = async (
  tx: Transaction,
  fence: CorpusIndexProjectionFlipFence,
  {
    family,
    generation,
    reason,
  }: {
    family: CorpusFamily;
    generation: string;
    reason: "candidate_unseeded" | "serving_unseeded";
  },
): Promise<
  Result<
    { indexId: string; passNumber: number }[],
    CorpusIndexGenerationFlipRefusedError
  >
> => {
  const seedings = await readCorpusIndexRouteSeedingsUnderFlipFenceTx(
    tx,
    fence,
    { family, generation },
  );
  if (seedings === null) {
    return refuse(
      { class: "seeding", reason },
      `${family}/${generation} is not active, so its seeding is not kept`,
    );
  }
  const unseeded = seedings.routes.flatMap((route) =>
    route.state === "seeded" ? [] : [route],
  );
  if (seedings.routes.length === 0 || unseeded.length > 0) {
    return refuse(
      { class: "seeding", reason },
      `Not every route of ${family}/${generation} is seeded; run seed for it`,
      unseeded.map(
        ({ indexId, reason: why }) => `${indexId}: unseeded (${why})`,
      ),
    );
  }
  return Result.ok(
    seedings.routes.flatMap((route) =>
      route.state === "seeded"
        ? [{ indexId: route.indexId, passNumber: route.passNumber }]
        : [],
    ),
  );
};

/**
 * Swap the pair and record it: the receipt, whose digest PostgreSQL computes
 * from the row it stores, and the system audit run the evidence names.
 */
const recordFlipTx = async (
  tx: Transaction,
  {
    evidence,
    actor,
    reason,
  }: { evidence: CorpusIndexFlipEvidence; actor: string; reason: string },
): Promise<{
  evidence: CorpusIndexFlipEvidence;
  receiptId: SafeId<"corpusIndexGenerationFlip">;
  evidenceDigest: string;
}> => {
  await setServingCorpusIndexGenerationTx(tx, {
    family: evidence.family,
    generation: evidence.to,
  });
  const auditRun = createSafeId<"systemScriptRun">();
  const recorded = { ...evidence, auditRun };
  const receiptId = createSafeId<"corpusIndexGenerationFlip">();
  const flips = corpusIndexGenerationFlips;
  const inserted = executedRows(
    await tx.execute(sql`
      WITH receipt AS (
        SELECT ${evidence.family}::text AS family,
          ${evidence.from}::varchar AS from_generation,
          ${evidence.to}::varchar AS to_generation,
          ${actor}::varchar AS actor,
          ${reason}::varchar AS reason,
          ${JSON.stringify(recorded)}::text::jsonb AS evidence,
          clock_timestamp() AS flipped_at
      )
      INSERT INTO ${flips} (
        ${sql.identifier(flips.id.name)}, ${sql.identifier(flips.family.name)},
        ${sql.identifier(flips.fromGeneration.name)}, ${sql.identifier(flips.toGeneration.name)},
        ${sql.identifier(flips.actor.name)}, ${sql.identifier(flips.reason.name)},
        ${sql.identifier(flips.evidence.name)}, ${sql.identifier(flips.evidenceDigest.name)},
        ${sql.identifier(flips.flippedAt.name)}
      )
      SELECT ${receiptId}::uuid, receipt.family, receipt.from_generation,
        receipt.to_generation, receipt.actor, receipt.reason, receipt.evidence,
        ${corpusIndexGenerationFlipReceiptDigest({
          family: sql`receipt.family`,
          fromGeneration: sql`receipt.from_generation`,
          toGeneration: sql`receipt.to_generation`,
          actor: sql`receipt.actor`,
          reason: sql`receipt.reason`,
          flippedAt: sql`receipt.flipped_at`,
          evidence: sql`receipt.evidence`,
        })},
        receipt.flipped_at
      FROM receipt
      RETURNING ${sql.identifier(flips.evidenceDigest.name)} AS evidence_digest
    `),
  ).at(0);
  const evidenceDigest =
    isRecord(inserted) && typeof inserted["evidence_digest"] === "string"
      ? inserted["evidence_digest"]
      : panic("The flip receipt insert returned no digest");
  await recordSystemAudit(tx, "system:corpus-generation-operator", {
    subject: auditRun,
    counts: {
      registered: 0,
      promoted: 1,
      demoted: evidence.from === null ? 0 : 1,
    },
  });
  return { evidence: recorded, receiptId, evidenceDigest };
};

/** The registry re-read under the fence, by identity. */
const requireSamePairTx = async (
  tx: Transaction,
  plan: Extract<CorpusIndexFlipPlan, { type: "flip" }>,
): Promise<Result<void, CorpusIndexGenerationFlipRefusedError>> => {
  const { family, candidate } = plan.request;
  const rows = await readFamilyTx(tx, family);
  const candidateRow = rows.find(({ generation }) => generation === candidate);
  const servingRow = rows.find(({ status }) => status === "serving");
  const same =
    candidateRow?.status === "building" &&
    candidateRow.updatedAtUs === plan.candidate.updatedAtUs &&
    (plan.serving === null
      ? servingRow === undefined
      : servingRow?.generation === plan.serving.generation &&
        servingRow.updatedAtUs === plan.serving.updatedAtUs);
  return same
    ? Result.ok()
    : refuse(
        { class: "registry", reason: "generation_changed" },
        `The registry of ${family} changed since the flip was prepared; run it again`,
      );
};

const verdictRefusal = (decided: CorpusIndexFlipParity, candidate: string) => {
  const { verdict } = decided;
  switch (verdict.type) {
    case "no_regression":
      return null;
    case "regressions":
      return refuse(
        { class: "parity", reason: "regressions" },
        `${String(verdict.missing)} decisions have no state in ${candidate} and ${String(verdict.regressions)} are not shown or stale there`,
        [
          ...decided.coverage.sample.map((entityId) => `no state: ${entityId}`),
          ...decided.regressions.sample.map(
            ({ entityId, route, kind }) =>
              `${kind}: ${entityId} ${route ?? "(no route)"}`,
          ),
        ],
      );
    case "undecided":
      return refuse(
        { class: "undecided", reason: "parity_undecided" },
        `The parity of ${candidate} is undecided under the fence (${verdict.reason})`,
      );
    default:
      verdict satisfies never;
      return panic("Unhandled flip parity verdict");
  }
};

/**
 * Phase 2: decide and swap under the fences, refusing rather than waiting.
 * `mode: "dry_run"` takes the same transaction and fences and swaps nothing;
 * the caller's transaction then holds no write and no row lock.
 */
const commitCorpusIndexGenerationFlipTx = async (
  tx: Transaction,
  plan: Extract<CorpusIndexFlipPlan, { type: "flip" }>,
  receipt:
    { mode: "dry_run" } | { mode: "apply"; actor: string; reason: string },
): Promise<
  Result<CorpusIndexFlipOutcome, CorpusIndexGenerationFlipRefusedError>
> => {
  const { family, candidate, exemptMinutes } = plan.request;
  await setSharedTransactionTimeouts(tx, {
    statementTimeoutMs: FLIP_STATEMENT_TIMEOUT_MS,
    lockTimeoutMs: FLIP_LOCK_TIMEOUT_MS,
  });
  // In the order canonical writers take their side of each: source lock,
  // then the projection fence. Under both, no projection state, intent or
  // registry row can change until this transaction ends.
  await lockCorpusIndexGenerationActivationTx(tx, family);
  const fenced = await lockCorpusIndexProjectionFlipTx(tx);
  if (fenced.isErr()) {
    return refuseBusy(
      flipBusyOf(fenced.error, PHASES.commit) ??
        panic("The fence's refusal is not busy", fenced.error),
      PHASES.commit,
      plan.request,
    );
  }
  const fence = fenced.value;
  const pair = await requireSamePairTx(tx, plan);
  if (pair.isErr()) {
    return Result.err(pair.error);
  }
  const givenUp = await readGivenUpTx(tx, plan.request, plan.serving);
  if (givenUp.isErr()) {
    return Result.err(givenUp.error);
  }
  const parity =
    plan.walk === null
      ? Result.ok(null)
      : await decideCorpusIndexFlipParityTx(tx, plan.walk, {
          exemptMinutes,
          givenUp: givenUp.value,
        });
  if (parity.isErr()) {
    // A read the database cut short leaves this transaction aborted, so the
    // refusal commits nothing.
    return refuseParity(parity.error, PHASES.commit, plan.request);
  }
  const decided = parity.value;
  const unsafe = decided === null ? null : verdictRefusal(decided, candidate);
  if (unsafe !== null) {
    return unsafe;
  }
  const proofs = await readCurrentProofsTx(tx, plan.request, givenUp.value);
  if (proofs.isErr()) {
    return Result.err(proofs.error);
  }
  const changed = plan.proofs.filter(
    (checked) =>
      !proofs.value.routes.some((current) => sameProof(checked, current)),
  );
  if (changed.length > 0 || proofs.value.routes.length !== plan.proofs.length) {
    return refuse(
      { class: "route_proofs", reason: "proof_changed" },
      `A route proof of ${family}/${candidate} changed since the engine was checked; run the flip again`,
      changed.map(({ indexId }) => `${indexId}: proof changed`),
    );
  }
  const candidateSeedings = await readSeededTx(tx, fence, {
    family,
    generation: candidate,
    reason: "candidate_unseeded",
  });
  if (candidateSeedings.isErr()) {
    return Result.err(candidateSeedings.error);
  }
  const servingSeedings =
    plan.serving === null
      ? Result.ok(null)
      : await readSeededTx(tx, fence, {
          family,
          generation: plan.serving.generation,
          reason: "serving_unseeded",
        });
  if (servingSeedings.isErr()) {
    return Result.err(servingSeedings.error);
  }
  const evidence: CorpusIndexFlipEvidence = {
    family,
    from: plan.serving?.generation ?? null,
    to: candidate,
    registry: { candidate: plan.candidate, serving: plan.serving },
    givenUp: givenUp.value.map(({ country, lostCopies }) => ({
      country,
      lostCopies,
    })),
    parity:
      decided === null || plan.walk === null
        ? null
        : {
            exemptMinutes,
            watermark: decided.watermark.toString(),
            walk: {
              pages: plan.walk.pages,
              walked: plan.walk.coverage.walked,
              last: plan.walk.last,
              insertWatermark: plan.walk.insertWatermark,
            },
            coverageWalked: decided.coverage.walked,
            tail: decided.tail,
            behindCursor: decided.behindCursor,
            walked: decided.regressions.walked,
            exempt: decided.regressions.exempt,
          },
    proofAge: recordedProofAge(plan.request.proofAge),
    routeProofs: proofs.value.routes,
    documents: plan.documents,
    seedings: {
      candidate: candidateSeedings.value,
      serving: servingSeedings.value,
    },
    auditRun: null,
  };
  switch (receipt.mode) {
    case "dry_run":
      await requireRemovedDocumentsErasedTx(tx, {
        family,
        generation: candidate,
      });
      return Result.ok({ type: "checked", evidence });
    case "apply": {
      const recorded = await recordFlipTx(tx, {
        evidence,
        actor: receipt.actor,
        reason: receipt.reason,
      });
      return Result.ok({ type: "flipped", ...recorded });
    }
    default:
      receipt satisfies never;
      return panic("Unhandled flip mode");
  }
};

/**
 * Run phase 2 in its own transaction and turn the database or the lane
 * declining its locks or its time into a `busy` refusal: the flip never makes
 * writers wait longer than one lock timeout, and never retries on its own.
 * A refusal rolls its transaction back, so it never commits anything, and a
 * transaction the database aborted (a read it cut short) is never asked to.
 */
export const runCorpusIndexGenerationFlip = async (
  runInTransaction: ProjectionTransactionRunner,
  plan: Extract<CorpusIndexFlipPlan, { type: "flip" }>,
  receipt: Parameters<typeof commitCorpusIndexGenerationFlipTx>[2],
): Promise<
  Result<CorpusIndexFlipOutcome, CorpusIndexGenerationFlipRefusedError>
> => {
  const refused: { error?: CorpusIndexGenerationFlipRefusedError } = {};
  const ran = await Result.tryPromise({
    try: async () =>
      await runInTransaction(async (tx) => {
        const outcome = await commitCorpusIndexGenerationFlipTx(
          tx,
          plan,
          receipt,
        );
        if (outcome.isErr()) {
          refused.error = outcome.error;
          tx.rollback();
        }
        return outcome;
      }),
    catch: (cause) => cause,
  });
  if (refused.error !== undefined) {
    return Result.err(refused.error);
  }
  if (ran.isOk()) {
    return ran.value;
  }
  if (ran.error instanceof CorpusOrphanErasesPendingError) {
    return refuse(
      {
        class: "registry",
        reason: "orphan_erases_pending",
        pending: ran.error.pending,
      },
      ran.error.message,
    );
  }
  const busy = flipBusyOf(ran.error, PHASES.commit);
  return busy === null
    ? panic(
        "Corpus generation flip transaction failed; if it failed while committing, `serve` again reports already_serving when the flip landed",
        ran.error,
      )
    : refuseBusy(busy, PHASES.commit, plan.request);
};
