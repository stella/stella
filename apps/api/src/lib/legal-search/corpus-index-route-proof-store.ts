/**
 * The durable readiness proof of one route (physical index) of a corpus
 * generation: one row per route in `corpus_index_route_proofs`.
 *
 * What a proof says. A clean pass walked the route's applied revisions and
 * found each in the engine with its exact document count, then its settled
 * and withdrawn revisions and found none, each at the instant its page was
 * read, all on one engine incarnation of the index: the one the pass read
 * first and read again at its end. It is a sweep, not a snapshot: a loss
 * after a page was read stays unseen until a later pass reads that key, and
 * documents PostgreSQL does not know are never looked for. The flip re-reads
 * the incarnation under its fence (`checkCorpusIndexRouteProofIncarnations`).
 *
 * Why a pass never restarts under inflow. Every move into applied, settled or
 * withdrawn carries its own exact engine observation: applied only on a
 * branded presence proof, settled only on a branded settlement proof,
 * withdrawn only on an empty census after the indexer's kill deadline. So a
 * revision that enters a walked set during the pass, behind the cursor or
 * ahead of it, was checked by its own transition, and one that leaves a set
 * only removes an obligation. Key order plays no part. A writer that adds
 * rows to these sets without such an observation must revoke the route here.
 *
 * Why a pass too old to prove does restart. A proof counts only while its
 * pass STARTED within `CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS`, so an open
 * pass that started longer ago can only end in a proof that is already
 * expired. The page that picks such a pass up starts it over from the
 * beginning instead of resuming it (`pass_too_old_to_prove`), judged on the
 * database clock by the same predicate the reader's freshness uses. The
 * restart is not a revocation: the route's last proof, older still, keeps
 * reading `expired`, and what a proof certifies is unchanged.
 *
 * Who may walk a route. Only a route the generation's manifest declares, and
 * only while its group is attested (a group the generation was created with
 * is attested by the manifest itself): every pass transaction re-reads that,
 * and a withdrawal or a new attestation revokes the proof in its own
 * transaction, so a proof is always younger than the attestation it rests on.
 *
 * Cost under continuous inflow. Ordinary projection writes never touch the
 * table. A census page costs a few primary-key reads and one primary-key
 * update here, beside the census page itself.
 *
 * Every write is a compare-and-set on the row's own pass identity (number,
 * id, phase, cursor, incarnation), so two runners walking one route never
 * both advance it, two runners picking up one pass too old to prove restart
 * it once, and a revocation that lands while a page is read, or while a pass
 * is restarted, wins.
 */
import { panic, Result } from "better-result";
import { and, eq, type SQL, sql } from "drizzle-orm";

import {
  corpusIndexGenerations,
  corpusIndexGroupEnrollments,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  corpusIndexRouteProofs,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import type {
  CorpusIndexClient,
  CorpusIndexError,
  CorpusIndexIncarnation,
} from "@/api/lib/legal-search/corpus-index-client";
import { requireRegisteredCorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  caseLawManifestGroups,
  registeredCorpusIndexGroups,
  resolveCorpusIndexGroupContract,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import type { CorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CORPUS_INDEX_ROUTE_CENSUS_EXPECTATIONS,
  CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
  CORPUS_INDEX_ROUTE_PROOF_REVOKE_REASONS,
  type CorpusIndexRouteCensusExpectation,
  type CorpusIndexRoutePassRestartReason,
  type CorpusIndexRouteProofAgeAcceptance,
  type CorpusIndexRouteProofRevokeReason,
} from "@/api/lib/legal-search/corpus-index-route-proof-contract";
import { isRecord } from "@/api/lib/type-guards";

export type CorpusIndexRoute = {
  family: CorpusFamily;
  generation: string;
  indexId: string;
};

/**
 * Where a route's census pass stands. `number` orders passes and `id`
 * identifies one, so a page read for a pass never matches another; the start
 * is in epoch microseconds, PostgreSQL's precision. `through` is the last key
 * the current phase walks, null when the phase has nothing to walk.
 * `incarnation` is the engine index the pass read first, null before that.
 * `elapsedMs` is the pass's age when the row was read, on the database clock
 * its start was taken on. `lastProof` is the route's last
 * clean pass, null before one completes: its number tells how many passes
 * have restarted since, its count how far the pass under way has to go.
 */
export type CorpusIndexRouteCensusPass = {
  number: number;
  id: string;
  through: string | null;
  startedAtUs: string;
  expectation: CorpusIndexRouteCensusExpectation;
  cursor: string | null;
  inspected: number;
  incarnation: string | null;
  elapsedMs: number;
  lastProof: { number: number; inspected: number } | null;
};

const proofs = corpusIndexRouteProofs;
const states = corpusIndexProjectionStates;
const intents = corpusIndexProjectionIntents;
const enrollments = corpusIndexGroupEnrollments;

const epochMicros = (instant: SQL): SQL =>
  sql`(extract(epoch FROM ${instant}) * 1000000)::bigint`;

/**
 * Whether a pass that started at `startedAt` is young enough for its proof to
 * count, on the database clock: the one rule behind both the reader's
 * freshness and the restart of a pass too old to prove.
 */
const startedWithinMaxAge = (
  startedAt: SQL,
  maxAgeHours: number = CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
): SQL =>
  sql`${startedAt} >= clock_timestamp()
    - make_interval(secs => ${Math.round(maxAgeHours * 3600)})`;

const isRoute = ({ family, generation, indexId }: CorpusIndexRoute): SQL =>
  sql`${proofs.family} = ${family}
    AND ${proofs.generation} = ${generation}
    AND ${proofs.indexId} = ${indexId}`;

/**
 * The last applied revision's entity the `present` phase walks: the largest
 * key of the applied-census index when the phase begins. The bound only lets
 * the phase end under inflow; what is applied later, at any key, carried its
 * own presence proof.
 */
const presentThrough = ({
  family,
  generation,
  indexId,
}: Omit<CorpusIndexRoute, "indexId"> & {
  /** The route's id, or the column of the proof row being written. */
  indexId: string | SQL;
}) =>
  sql`(
    SELECT ${states.entityId}
    FROM ${states}
    WHERE ${states.family} = ${family}
      AND ${states.generation} = ${generation}
      AND ${states.appliedIndexId} = ${indexId}
      AND ${states.appliedAction} = 'upsert'
      AND ${states.appliedRevision} IS NOT NULL
    ORDER BY ${states.entityId} DESC
    LIMIT 1
  )`;

/**
 * The last deleted revision the `absent` phase walks: the larger of the
 * largest settled and the largest withdrawn revision id of the index when the
 * phase begins. As for `presentThrough`, a revision settled or withdrawn
 * later carried its own observation of absence.
 */
const absentThrough = ({ family, generation, indexId }: CorpusIndexRoute) => {
  const largest = (status: "settled" | "withdrawn") => sql`(
      SELECT ${intents.id} AS id
      FROM ${intents}
      WHERE ${intents.family} = ${family}
        AND ${intents.generation} = ${generation}
        AND ${intents.indexId} = ${indexId}
        AND ${intents.status} = ${sql.raw(`'${status}'`)}
      ORDER BY ${intents.id} DESC
      LIMIT 1
    )`;
  return sql`(
    SELECT deleted.id
    FROM (${largest("settled")} UNION ALL ${largest("withdrawn")}) AS deleted
    ORDER BY deleted.id DESC
    LIMIT 1
  )`;
};

const requiredText = (row: unknown, key: string): string =>
  isRecord(row) && typeof row[key] === "string"
    ? row[key]
    : panic(`Malformed route proof row: ${key}`);

const nullableText = (row: unknown, key: string): string | null => {
  if (!isRecord(row)) {
    return panic(`Malformed route proof row: ${key}`);
  }
  const value = row[key];
  if (value === null) {
    return null;
  }
  return typeof value === "string"
    ? value
    : panic(`Malformed route proof row: ${key}`);
};

const requiredCount = (row: unknown, key: string): number => {
  const value = isRecord(row) ? row[key] : undefined;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : panic(`Malformed route proof row: ${key}`);
};

const requiredMilliseconds = (row: unknown, key: string): number => {
  const value = isRecord(row) ? row[key] : undefined;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : panic(`Malformed route proof row: ${key}`);
};

const censusExpectation = (value: string): CorpusIndexRouteCensusExpectation =>
  CORPUS_INDEX_ROUTE_CENSUS_EXPECTATIONS.find(
    (expectation) => expectation === value,
  ) ?? panic(`Unknown route census expectation: ${value}`);

const revokeReason = (value: string): CorpusIndexRouteProofRevokeReason =>
  CORPUS_INDEX_ROUTE_PROOF_REVOKE_REASONS.find((reason) => reason === value) ??
  panic(`Unknown route proof revoke reason: ${value}`);

/** The pass columns, as every read of a proof row selects them. */
const passColumns = sql`${proofs.passNumber}::int AS pass_number,
  ${proofs.passId}::text AS pass_id,
  ${proofs.passThrough}::text AS pass_through,
  ${epochMicros(sql`${proofs.passStartedAt}`)}::text AS started_at_us,
  ${proofs.passExpectation} AS expectation,
  ${proofs.passCursor}::text AS cursor,
  ${proofs.passInspected}::int AS inspected,
  ${proofs.passIndexIncarnation} AS incarnation,
  floor(extract(epoch FROM clock_timestamp() - ${proofs.passStartedAt}) * 1000)::float8
    AS elapsed_ms,
  ${proofs.provenPassNumber}::int AS last_proof_number,
  ${proofs.provenInspected}::int AS last_proof_inspected`;

const passOf = (row: unknown): CorpusIndexRouteCensusPass => {
  const lastProofNumber = isRecord(row) ? row["last_proof_number"] : undefined;
  return {
    number: requiredCount(row, "pass_number"),
    id: requiredText(row, "pass_id"),
    through: nullableText(row, "pass_through"),
    startedAtUs: requiredText(row, "started_at_us"),
    expectation: censusExpectation(requiredText(row, "expectation")),
    cursor: nullableText(row, "cursor"),
    inspected: requiredCount(row, "inspected"),
    incarnation: nullableText(row, "incarnation"),
    elapsedMs: requiredMilliseconds(row, "elapsed_ms"),
    lastProof:
      lastProofNumber === null
        ? null
        : {
            number: requiredCount(row, "last_proof_number"),
            inspected: requiredCount(row, "last_proof_inspected"),
          },
  };
};

/**
 * The one writer of route proofs. A proof is bookkeeping derived from the
 * public corpus projection and the engine, rewritten on every census page, so
 * no write of it is an audited action; the changes that revoke it record
 * their own outcome.
 */
const writeRouteProofTx = async (
  tx: Transaction,
  statement: SQL,
): Promise<unknown[]> =>
  // audit: skip - derived public corpus projection bookkeeping
  executedRows(await tx.execute(statement));

/**
 * Revoke the route's proof and restart its pass at the same instant, so only
 * a pass started after this change proves the route again. Called in the
 * transaction of the change that voids the proof (a drift repair, another
 * engine incarnation, a withdrawal or a new attestation), after that change's
 * own row locks: the proof row is always the last lock such a transaction
 * takes. An upsert: a route no pass has reached yet gets a row that already
 * carries the revocation, so a pass whose first write commits later still
 * starts after it.
 */
export const revokeCorpusIndexRouteProofTx = async (
  tx: Transaction,
  route: CorpusIndexRoute,
  reason: CorpusIndexRouteProofRevokeReason,
  { incarnation = null }: { incarnation?: string | null } = {},
): Promise<void> => {
  await writeRouteProofTx(
    tx,
    sql`
    INSERT INTO ${proofs} AS proof
      (family, generation, index_id, pass_started_at, pass_expectation,
       pass_through, pass_index_incarnation, revoked_at, revoke_reason,
       revoked_pass_number, updated_at)
    SELECT ${route.family}, ${route.generation}, ${route.indexId},
      clock_reading.at, 'present', ${presentThrough(route)}, ${incarnation},
      clock_reading.at, ${reason}, 1, clock_reading.at
    FROM (SELECT clock_timestamp() AS at) AS clock_reading
    ON CONFLICT ON CONSTRAINT corpus_index_route_proofs_pkey DO UPDATE
    SET revoked_at = EXCLUDED.revoked_at,
      revoke_reason = EXCLUDED.revoke_reason,
      revoked_pass_number = proof.pass_number + 1,
      pass_number = proof.pass_number + 1,
      pass_id = gen_random_uuid(),
      pass_started_at = EXCLUDED.pass_started_at,
      pass_through = EXCLUDED.pass_through,
      pass_expectation = 'present',
      pass_cursor = NULL,
      pass_inspected = 0,
      pass_index_incarnation = EXCLUDED.pass_index_incarnation,
      updated_at = EXCLUDED.updated_at
  `,
  );
};

/** How the route's group earns the right to be walked. */
type RouteGate =
  /** A group the generation was created with: the manifest attests it. */
  | { type: "manifest" }
  /** A registered group: attested only by its enrollment row. */
  | { type: "enrollment"; indexGroup: string; effectiveDigest: string };

type DeclaredRoute = { indexId: string; gate: RouteGate };

/**
 * Every route the manifest declares, or null when its routing is open (one
 * index per jurisdiction, any jurisdiction), so the code cannot name them.
 */
const declaredRoutes = (
  manifest: CorpusIndexManifest,
): DeclaredRoute[] | null => {
  if (manifest.family !== "case_law") {
    return null;
  }
  const registered = new Map(
    registeredCorpusIndexGroups(manifest).map((group) => [
      group.indexGroup,
      group,
    ]),
  );
  return caseLawManifestGroups(manifest).map((indexGroup) => {
    const { indexId } = resolveCorpusIndexGroupContract({
      manifest,
      indexGroup,
    });
    const group = registered.get(indexGroup);
    return {
      indexId,
      gate:
        group === undefined
          ? { type: "manifest" }
          : {
              type: "enrollment",
              indexGroup,
              effectiveDigest: group.effectiveDigest,
            },
    };
  });
};

/** Why a route cannot be walked, or proven, now. */
export type CorpusIndexRouteRefusal =
  | { type: "generation_absent" }
  /** The manifest routes per jurisdiction; it declares no closed route set. */
  | { type: "open_route_set" }
  | { type: "undeclared_route" }
  | {
      type: "unattested";
      reason: "unbound" | "pending" | "contract_mismatch";
    };

type Admission =
  | { type: "admitted"; gate: RouteGate }
  | { type: "refused"; refusal: CorpusIndexRouteRefusal };

const readRegisteredManifestTx = async (
  tx: Transaction,
  { family, generation }: Pick<CorpusIndexRoute, "family" | "generation">,
): Promise<CorpusIndexManifest | null> => {
  const row = (
    await tx
      .select()
      .from(corpusIndexGenerations)
      .where(
        and(
          eq(corpusIndexGenerations.family, family),
          eq(corpusIndexGenerations.generation, generation),
        ),
      )
      .limit(1)
  ).at(0);
  return row === undefined ? null : requireRegisteredCorpusIndexManifest(row);
};

type EnrollmentReading = {
  indexGroup: string;
  provisioningStatus: string;
  effectiveDigest: string;
};

const enrollmentKey = (
  { family, generation }: Pick<CorpusIndexRoute, "family" | "generation">,
  indexGroups: readonly string[],
) => sql`${enrollments.family} = ${family}
  AND ${enrollments.generation} = ${generation}
  AND ${enrollments.indexGroup} IN (${sql.join(
    indexGroups.map((group) => sql`${group}`),
    sql`, `,
  )})`;

const readEnrollmentsTx = async (
  tx: Transaction,
  route: Pick<CorpusIndexRoute, "family" | "generation">,
  indexGroups: readonly string[],
): Promise<Map<string, EnrollmentReading>> => {
  if (indexGroups.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({
      indexGroup: enrollments.indexGroup,
      provisioningStatus: enrollments.provisioningStatus,
      effectiveDigest: enrollments.effectiveDigest,
    })
    .from(enrollments)
    .where(enrollmentKey(route, indexGroups))
    .orderBy(enrollments.indexGroup)
    .limit(indexGroups.length);
  return new Map(rows.map((row) => [row.indexGroup, row]));
};

/** Whether an enrollment attests its group's declared contract now. */
const enrollmentGate = (
  gate: Extract<RouteGate, { type: "enrollment" }>,
  row: EnrollmentReading | undefined,
):
  | { type: "attested" }
  | Extract<CorpusIndexRouteRefusal, { type: "unattested" }> => {
  if (row === undefined) {
    return { type: "unattested", reason: "unbound" };
  }
  if (row.effectiveDigest !== gate.effectiveDigest) {
    return { type: "unattested", reason: "contract_mismatch" };
  }
  return row.provisioningStatus === "attested"
    ? { type: "attested" }
    : { type: "unattested", reason: "pending" };
};

/**
 * May this route be walked now? No lock is needed to keep the answer true
 * until the page is recorded: a withdrawal, a new attestation and a rebuild
 * each change the proof row in their own transaction (revocation or cascade),
 * so whichever commits second, the page's compare-and-set or the change,
 * leaves the proof revoked or gone.
 */
const admitRouteTx = async (
  tx: Transaction,
  route: CorpusIndexRoute,
): Promise<Admission> => {
  const manifest = await readRegisteredManifestTx(tx, route);
  if (manifest === null) {
    return { type: "refused", refusal: { type: "generation_absent" } };
  }
  const routes = declaredRoutes(manifest);
  if (routes === null) {
    return { type: "refused", refusal: { type: "open_route_set" } };
  }
  const declared = routes.find(({ indexId }) => indexId === route.indexId);
  if (declared === undefined) {
    return { type: "refused", refusal: { type: "undeclared_route" } };
  }
  const { gate } = declared;
  if (gate.type === "manifest") {
    return { type: "admitted", gate };
  }
  const enrollment = (
    await readEnrollmentsTx(tx, route, [gate.indexGroup])
  ).get(gate.indexGroup);
  const attested = enrollmentGate(gate, enrollment);
  return attested.type === "attested"
    ? { type: "admitted", gate }
    : { type: "refused", refusal: attested };
};

/** An open pass given up for a new one, and why. */
export type CorpusIndexRoutePassRestart = {
  reason: CorpusIndexRoutePassRestartReason;
  /** The pass given up: its number, rows walked, and age on the database clock. */
  abandoned: { number: number; inspected: number; elapsedMs: number };
};

/** What starting a census page found. */
export type CorpusIndexRouteCensusStart =
  | {
      type: "pass";
      pass: CorpusIndexRouteCensusPass;
      /** The open pass this page started over instead of resuming. */
      restarted: CorpusIndexRoutePassRestart | null;
    }
  | { type: "refused"; refusal: CorpusIndexRouteRefusal }
  /** The engine holds no index under the route's id. */
  | { type: "index_missing" };

/** A route's open pass, as read just before a restart of it. */
type OpenRoutePass = { indexId: string; pass: CorpusIndexRouteCensusPass };

/**
 * The one writer of a pass restart that is not a revocation
 * (`CorpusIndexRoutePassRestartReason`): start the named open passes of one
 * generation over from their beginning, without touching their proofs. Each
 * is a compare-and-set on the pass read just before, with its age judged
 * again at the write (it must not have started within `maxAgeHours`), so a
 * pass another runner or a revocation moved first stands and is absent from
 * the result. `incarnation` binds the engine incarnation the caller's page
 * read; null keeps the one the pass read, so the next page still revokes the
 * proof if the index was replaced. Returns the new passes by index id.
 */
const restartRoutePassesTx = async (
  tx: Transaction,
  {
    family,
    generation,
    open,
    maxAgeHours,
    incarnation,
  }: Pick<CorpusIndexRoute, "family" | "generation"> & {
    open: readonly OpenRoutePass[];
    maxAgeHours: number;
    incarnation: string | null;
  },
): Promise<Map<string, CorpusIndexRouteCensusPass>> => {
  if (open.length === 0) {
    return new Map();
  }
  const restarted = await writeRouteProofTx(
    tx,
    sql`
    UPDATE ${proofs}
    SET pass_number = ${proofs.passNumber} + 1,
      pass_id = gen_random_uuid(),
      pass_started_at = clock_reading.at,
      pass_through = ${presentThrough({
        family,
        generation,
        indexId: sql`${proofs.indexId}`,
      })},
      pass_expectation = 'present',
      pass_cursor = NULL,
      pass_inspected = 0,
      pass_index_incarnation = ${incarnation ?? sql`${proofs.passIndexIncarnation}`},
      updated_at = clock_reading.at
    FROM (SELECT clock_timestamp() AS at) AS clock_reading
    WHERE ${proofs.family} = ${family}
      AND ${proofs.generation} = ${generation}
      AND (${proofs.indexId}, ${proofs.passNumber}, ${proofs.passId})
        IN (${sql.join(
          open.map(
            ({ indexId, pass }) =>
              sql`(${indexId}, ${pass.number}::int, ${pass.id}::uuid)`,
          ),
          sql`, `,
        )})
      AND NOT ${startedWithinMaxAge(sql`${proofs.passStartedAt}`, maxAgeHours)}
    RETURNING ${proofs.indexId} AS index_id, ${passColumns}
  `,
  );
  return new Map(
    restarted.map((row) => [requiredText(row, "index_id"), passOf(row)]),
  );
};

/** What a restart gave up, as its log and the renewal report it. */
const restartOf = (
  reason: CorpusIndexRoutePassRestartReason,
  { number, inspected, elapsedMs }: CorpusIndexRouteCensusPass,
): CorpusIndexRoutePassRestart => ({
  reason,
  abandoned: { number, inspected, elapsedMs },
});

/**
 * Start the route's open pass over from its beginning, on the incarnation the
 * page read (`restartRoutePassesTx` at the maximum age): null when another
 * runner or a revocation moved the pass first, which then stands.
 */
const restartPassTooOldToProveTx = async (
  tx: Transaction,
  route: CorpusIndexRoute,
  pass: CorpusIndexRouteCensusPass,
  incarnation: string,
): Promise<CorpusIndexRoutePassRestart | null> => {
  const restarted = await restartRoutePassesTx(tx, {
    family: route.family,
    generation: route.generation,
    open: [{ indexId: route.indexId, pass }],
    maxAgeHours: CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
    incarnation,
  });
  return restarted.has(route.indexId)
    ? restartOf("pass_too_old_to_prove", pass)
    : null;
};

/** When each current route's proving pass started, by index id. */
const currentProofStarts = (
  read: CorpusIndexGenerationRouteProofs,
): Map<string, string> => {
  switch (read.type) {
    case "all_current":
      return new Map(
        read.routes.map(({ indexId, provenPassStartedAtUs }) => [
          indexId,
          provenPassStartedAtUs,
        ]),
      );
    case "not_ready":
      return new Map(
        read.routes.flatMap(({ indexId, status }) =>
          status.type === "current"
            ? [[indexId, status.provenPassStartedAtUs] as const]
            : [],
        ),
      );
    case "generation_absent":
    case "open_route_set":
      return new Map();
    default:
      read satisfies never;
      return panic("Unhandled route proofs reading");
  }
};

/** What a renewal did on one route. */
export type CorpusIndexRouteRenewal =
  /** The route's proof is current and its pass started within the bound. */
  | { type: "fresh"; provenPassStartedAtUs: string }
  /** The open pass started within the bound; it resumes. */
  | { type: "kept"; pass: CorpusIndexRouteCensusPass }
  /** The open pass started before the bound and was started over now. */
  | {
      type: "restarted";
      restart: CorpusIndexRoutePassRestart;
      pass: CorpusIndexRouteCensusPass;
    }
  /**
   * Another writer moved the open pass between the read and the restart (a
   * proof, a revocation, another renewal); its pass, as read again, stands.
   */
  | { type: "moved"; pass: CorpusIndexRouteCensusPass };

/**
 * Renew the named routes' proofs so each counts for at least the maximum age
 * less `olderThanHours` from now. A route whose proof is current and whose
 * pass started within `olderThanHours` is fresh and left alone, so a renewal
 * rerun after it succeeded, or after it renewed some routes, writes nothing
 * for them. Any other route's open pass is kept if it started within the
 * bound (a renewal stopped before its pass proved resumes it) and otherwise
 * started over now. A renewal never touches a route's proof: the route keeps
 * reading it, current or not, until a pass proves the route again, so it is
 * never voided or shortened. A restarted pass keeps the engine incarnation
 * it read, so the next page still revokes the proof if the index was
 * replaced. Each restart is a compare-and-set on the pass read just before,
 * with the age judged again at the write. A route with no pass yet is absent
 * from the result: its first page starts one. `boundUs` is the renewal's
 * instant less `olderThanHours` on the database clock: a proof whose pass
 * started then or later is one this renewal accepts.
 */
export const renewCorpusIndexRouteProofsTx = async (
  tx: Transaction,
  {
    family,
    generation,
    indexIds,
    olderThanHours,
  }: Omit<CorpusIndexRoute, "indexId"> & {
    indexIds: readonly string[];
    olderThanHours: number;
  },
): Promise<{
  boundUs: string;
  renewals: Map<string, CorpusIndexRouteRenewal>;
}> => {
  const boundUs = requiredText(
    executedRows(
      await tx.execute(sql`
        SELECT ${epochMicros(
          sql`clock_timestamp() - make_interval(secs => ${Math.round(olderThanHours * 3600)})`,
        )}::text AS bound_us
      `),
    ).at(0),
    "bound_us",
  );
  const proofsRead = await readCorpusIndexRouteProofsTx(
    tx,
    { family, generation },
    { maxAgeHours: olderThanHours },
  );
  const fresh = currentProofStarts(proofsRead);
  const renewing = indexIds.filter((indexId) => !fresh.has(indexId));
  const renewals = new Map<string, CorpusIndexRouteRenewal>(
    indexIds.flatMap((indexId) => {
      const provenPassStartedAtUs = fresh.get(indexId);
      return provenPassStartedAtUs === undefined
        ? []
        : [[indexId, { type: "fresh", provenPassStartedAtUs }] as const];
    }),
  );
  if (renewing.length === 0) {
    return { boundUs, renewals };
  }
  const ofGeneration = sql`${proofs.family} = ${family}
    AND ${proofs.generation} = ${generation}`;
  const startedWithinBound = startedWithinMaxAge(
    sql`${proofs.passStartedAt}`,
    olderThanHours,
  );
  const readOpen = async () =>
    new Map(
      executedRows(
        await tx.execute(sql`
          SELECT ${proofs.indexId} AS index_id, ${passColumns},
            ${startedWithinBound} AS young_enough
          FROM ${proofs}
          WHERE ${ofGeneration}
            AND ${proofs.indexId} IN (${sql.join(
              renewing.map((indexId) => sql`${indexId}`),
              sql`, `,
            )})
        `),
      ).map((row) => [
        requiredText(row, "index_id"),
        {
          pass: passOf(row),
          youngEnough: isRecord(row) && row["young_enough"] === true,
        },
      ]),
    );
  const open = await readOpen();
  const tooOld = [...open].filter(([, { youngEnough }]) => !youngEnough);
  const restarted = await restartRoutePassesTx(tx, {
    family,
    generation,
    open: tooOld.map(([indexId, { pass }]) => ({ indexId, pass })),
    maxAgeHours: olderThanHours,
    incarnation: null,
  });
  const lost = tooOld.filter(([indexId]) => !restarted.has(indexId));
  const reread = lost.length === 0 ? open : await readOpen();
  for (const [indexId, { pass, youngEnough }] of open) {
    const started = restarted.get(indexId);
    const moved = reread.get(indexId)?.pass;
    renewals.set(
      indexId,
      ((): CorpusIndexRouteRenewal => {
        if (youngEnough) {
          return { type: "kept", pass };
        }
        if (started !== undefined) {
          return {
            type: "restarted",
            restart: restartOf("renewal", pass),
            pass: started,
          };
        }
        return {
          type: "moved",
          pass: moved ?? panic(`Route proof row was lost: ${indexId}`),
        };
      })(),
    );
  }
  return { boundUs, renewals };
};

/**
 * Start a census page of an admitted route: the route's pass, begun at the
 * database clock if the route has none, bound to the engine incarnation read
 * just before. A pass that already read another incarnation walked an index
 * that is no longer there: the proof is revoked and a new pass starts on this
 * one. A pass that started too long ago to prove the route is started over
 * (`pass_too_old_to_prove`). A replay converges on the row the first call
 * wrote.
 */
export const startCorpusIndexRouteCensusPageTx = async (
  tx: Transaction,
  route: CorpusIndexRoute,
  observed: CorpusIndexIncarnation,
): Promise<CorpusIndexRouteCensusStart> => {
  const admission = await admitRouteTx(tx, route);
  if (admission.type === "refused") {
    return admission;
  }
  if (observed.type === "missing") {
    // A pass that read an index now gone proves nothing of it; a pass that
    // has not read one yet has nothing to void.
    await writeRouteProofTx(
      tx,
      sql`
      UPDATE ${proofs}
      SET revoked_at = clock_reading.at,
        revoke_reason = 'index_replaced',
        revoked_pass_number = ${proofs.passNumber} + 1,
        pass_number = ${proofs.passNumber} + 1,
        pass_id = gen_random_uuid(),
        pass_started_at = clock_reading.at,
        pass_through = ${presentThrough(route)},
        pass_expectation = 'present',
        pass_cursor = NULL,
        pass_inspected = 0,
        pass_index_incarnation = NULL,
        updated_at = clock_reading.at
      FROM (SELECT clock_timestamp() AS at) AS clock_reading
      WHERE ${isRoute(route)} AND ${proofs.passIndexIncarnation} IS NOT NULL
    `,
    );
    return { type: "index_missing" };
  }
  await writeRouteProofTx(
    tx,
    sql`
    INSERT INTO ${proofs}
      (family, generation, index_id, pass_started_at, pass_expectation,
       pass_through, pass_index_incarnation)
    VALUES (
      ${route.family}, ${route.generation}, ${route.indexId},
      clock_timestamp(), 'present', ${presentThrough(route)},
      ${observed.incarnation}
    )
    ON CONFLICT ON CONSTRAINT corpus_index_route_proofs_pkey DO NOTHING
  `,
  );
  const read = async () => {
    const row =
      executedRows(
        await tx.execute(sql`
          SELECT ${passColumns},
            NOT ${startedWithinMaxAge(sql`${proofs.passStartedAt}`)}
              AS too_old_to_prove
          FROM ${proofs}
          WHERE ${isRoute(route)}
        `),
      ).at(0) ?? panic(`Route proof row was lost: ${route.indexId}`);
    return {
      pass: passOf(row),
      tooOldToProve: isRecord(row) && row["too_old_to_prove"] === true,
    };
  };
  const { pass: found, tooOldToProve } = await read();
  const replaced =
    found.incarnation !== null && found.incarnation !== observed.incarnation;
  if (replaced) {
    await revokeCorpusIndexRouteProofTx(tx, route, "index_replaced", {
      incarnation: observed.incarnation,
    });
  }
  // A revocation above already started a new pass. Otherwise a pass too old
  // to prove starts over; if another writer moved it first, its pass stands.
  const restarted =
    !replaced && tooOldToProve
      ? await restartPassTooOldToProveTx(tx, route, found, observed.incarnation)
      : null;
  const resumed =
    !replaced && tooOldToProve && restarted === null
      ? (await read()).pass
      : found;
  // A phase not yet begun takes its bound now, when its first page is read:
  // a pass created on an empty route still walks what was applied before it
  // read anything. The pass's first engine read binds its incarnation.
  const pass =
    replaced ||
    restarted !== null ||
    resumed.cursor === null ||
    resumed.incarnation === null
      ? passOf(
          (
            await writeRouteProofTx(
              tx,
              sql`
            UPDATE ${proofs}
            SET pass_index_incarnation = COALESCE(
                ${proofs.passIndexIncarnation}, ${observed.incarnation}
              ),
              pass_through = CASE WHEN ${proofs.passCursor} IS NULL
                THEN CASE ${proofs.passExpectation}
                  WHEN 'present' THEN ${presentThrough(route)}
                  ELSE ${absentThrough(route)}
                END
                ELSE ${proofs.passThrough}
              END,
              updated_at = clock_timestamp()
            WHERE ${isRoute(route)}
            RETURNING ${passColumns}
          `,
            )
          ).at(0) ?? panic(`Route proof row was lost: ${route.indexId}`),
        )
      : resumed;
  return { type: "pass", pass, restarted };
};

/** What one clean census page did to the route's pass. */
export type CorpusIndexRouteCensusStep =
  | { type: "advanced" }
  | { type: "phase_completed" }
  | { type: "proven" }
  /**
   * The pass moved since it was read: another runner, a revocation, or an
   * engine incarnation other than the one the pass is bound to.
   */
  | { type: "superseded" }
  /** The route stopped being one that may be walked; nothing recorded. */
  | { type: "refused"; refusal: CorpusIndexRouteRefusal };

const passIs = (
  route: CorpusIndexRoute,
  pass: CorpusIndexRouteCensusPass,
  incarnation: string,
): SQL =>
  sql`${isRoute(route)}
    AND ${proofs.passNumber} = ${pass.number}
    AND ${proofs.passId} = ${pass.id}::uuid
    AND ${proofs.passExpectation} = ${pass.expectation}
    AND ${proofs.passCursor} IS NOT DISTINCT FROM ${pass.cursor}::uuid
    AND ${proofs.passIndexIncarnation} = ${incarnation}`;

/**
 * A pass proves a registered group's route only if it started no earlier
 * than the group's attestation. A new attestation revokes in its own
 * transaction, so this holds by construction; the check keeps it so if a
 * writer ever forgets.
 */
const startedAfterAttestation = (
  route: CorpusIndexRoute,
  gate: RouteGate,
): SQL =>
  gate.type === "manifest"
    ? sql`true`
    : sql`NOT EXISTS (
        SELECT 1 FROM ${enrollments}
        WHERE ${enrollmentKey(route, [gate.indexGroup])}
          AND (attested_at IS NULL
            OR attested_at > corpus_index_route_proofs.pass_started_at)
      )`;

/**
 * Record one census page that found no drift. A page short of its phase's end
 * moves the cursor; the end of `present` moves on to `absent`; the end of
 * `absent` makes the pass the route's proof and starts the next pass at the
 * same instant, on the same incarnation. `incarnation` is what the engine
 * reported for this page; at the end of `absent` it must be read after the
 * page's census, so the proof's last observation and its incarnation agree.
 */
export const recordCorpusIndexRouteCensusPageTx = async (
  tx: Transaction,
  {
    route,
    pass,
    incarnation,
    inspected,
    nextCursor,
    complete,
  }: {
    route: CorpusIndexRoute;
    pass: CorpusIndexRouteCensusPass;
    incarnation: string;
    inspected: number;
    nextCursor: string | null;
    complete: boolean;
  },
): Promise<CorpusIndexRouteCensusStep> => {
  if (!Number.isSafeInteger(inspected) || inspected < 0) {
    return panic(`Invalid route census page count: ${inspected}`);
  }
  const admission = await admitRouteTx(tx, route);
  if (admission.type === "refused") {
    return admission;
  }
  const step = ((): Exclude<
    CorpusIndexRouteCensusStep,
    { type: "superseded" | "refused" }
  > => {
    if (!complete) {
      return { type: "advanced" };
    }
    return pass.expectation === "present"
      ? { type: "phase_completed" }
      : { type: "proven" };
  })();
  const set = (() => {
    switch (step.type) {
      case "advanced":
        return sql`pass_cursor = ${nextCursor}::uuid,
          pass_inspected = ${proofs.passInspected} + ${inspected}`;
      case "phase_completed":
        return sql`pass_expectation = 'absent',
          pass_cursor = NULL,
          pass_through = ${absentThrough(route)},
          pass_inspected = ${proofs.passInspected} + ${inspected}`;
      case "proven":
        // The finished pass's own number, start and incarnation, as the row
        // holds them; the next pass keeps the incarnation it was read on.
        return sql`proven_pass_number = pass_number,
          proven_pass_started_at = pass_started_at,
          proven_at = clock_reading.at,
          proven_inspected = ${proofs.passInspected} + ${inspected},
          proven_index_incarnation = pass_index_incarnation,
          pass_number = ${proofs.passNumber} + 1,
          pass_id = gen_random_uuid(),
          pass_started_at = clock_reading.at,
          pass_through = ${presentThrough(route)},
          pass_expectation = 'present',
          pass_cursor = NULL,
          pass_inspected = 0`;
      default:
        step satisfies never;
        return panic("Unhandled route census step");
    }
  })();
  const updated = await writeRouteProofTx(
    tx,
    sql`
      UPDATE ${proofs}
      SET ${set},
        updated_at = clock_reading.at
      FROM (SELECT clock_timestamp() AS at) AS clock_reading
      WHERE ${passIs(route, pass, incarnation)}
        AND ${step.type === "proven" ? startedAfterAttestation(route, admission.gate) : sql`true`}
      RETURNING ${proofs.indexId}
    `,
  );
  return updated.length === 1 ? step : { type: "superseded" };
};

/**
 * Whether a declared route's proof counts, decided on the database clock:
 *
 * - `current`: a pass completed clean, started no earlier than the route's
 *   last revocation and its group's attestation, and started within the
 *   maximum age (`currentBy: "maximum_age"`) or, past it, within an
 *   operator's acceptance (`currentBy: "operator_acceptance"`);
 * - `never_proven`: no row, or no pass has completed clean;
 * - `revoked`: a change voiding the proof landed after the proving pass began;
 * - `expired`: the proving pass started longer ago than the maximum age, and
 *   than the operator's acceptance when there is one;
 * - `unattested`: the route's group is not attested now, so whatever its row
 *   says, it cannot be served.
 *
 * `provenPassAgeUs` is the proving pass's age at the read, on the same clock.
 */
type CorpusIndexRouteProofStatus =
  | {
      type: "current";
      provenAtUs: string;
      provenPassStartedAtUs: string;
      provenPassAgeUs: string;
      currentBy: CorpusIndexRouteProofCurrentBy;
      inspected: number;
      incarnation: string;
    }
  | { type: "never_proven" }
  | { type: "revoked"; reason: CorpusIndexRouteProofRevokeReason }
  | {
      type: "expired";
      provenPassStartedAtUs: string;
      provenPassAgeUs: string;
    }
  | Extract<CorpusIndexRouteRefusal, { type: "unattested" }>;

/** What a current proof is current by: its maximum age, or past it, an operator's acceptance. */
type CorpusIndexRouteProofCurrentBy = "maximum_age" | "operator_acceptance";

type CorpusIndexRouteProofReading = {
  indexId: string;
  status: CorpusIndexRouteProofStatus;
  /** The pass under way; null when no pass ever reached the route. */
  pass: CorpusIndexRouteCensusPass | null;
};

/** A declared route whose proof counts, with what the flip re-checks. */
export type CurrentCorpusIndexRouteProof = {
  indexId: string;
  /** The engine incarnation the proving pass walked. */
  incarnation: string;
  provenPassStartedAtUs: string;
  /** The proving pass's age at the read, on the database clock. */
  provenPassAgeUs: string;
  currentBy: CorpusIndexRouteProofCurrentBy;
  provenAtUs: string;
  inspected: number;
};

/**
 * The proofs of every route the generation's manifest declares. Only
 * `all_current` names no route that is not ready, and it is returned only
 * when every declared route (at least one) is current: a route without a row
 * reads `never_proven`, never as absent from the list. `undeclared` lists
 * rows of routes the manifest no longer declares; they prove nothing.
 */
export type CorpusIndexGenerationRouteProofs =
  | {
      type: "all_current";
      routes: CurrentCorpusIndexRouteProof[];
      undeclared: string[];
    }
  | {
      type: "not_ready";
      routes: CorpusIndexRouteProofReading[];
      undeclared: string[];
    }
  | Extract<
      CorpusIndexRouteRefusal,
      { type: "generation_absent" | "open_route_set" }
    >;

/** Generous bound on the routes one generation has; a handful in practice. */
const ROUTE_PROOFS_READ_MAX = 256;

/**
 * How old a proof the reader takes as current: `maxAgeHours` may only tighten
 * the maximum age; `operatorAcceptance`, which only the flip passes, keeps the
 * maximum age and also takes an unrevoked proof up to the accepted age.
 */
type CorpusIndexRouteProofReadAge =
  | { maxAgeHours?: number; operatorAcceptance?: never }
  | {
      operatorAcceptance: CorpusIndexRouteProofAgeAcceptance;
      maxAgeHours?: never;
    };

/** Read the generation's route proofs, each judged on the database clock. */
export const readCorpusIndexRouteProofsTx = async (
  tx: Transaction,
  target: Pick<CorpusIndexRoute, "family" | "generation">,
  {
    maxAgeHours = CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
    operatorAcceptance,
  }: CorpusIndexRouteProofReadAge = {},
): Promise<CorpusIndexGenerationRouteProofs> => {
  if (
    !Number.isFinite(maxAgeHours) ||
    maxAgeHours <= 0 ||
    maxAgeHours > CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS
  ) {
    return panic(`Route proof age outside its bound: ${maxAgeHours}`);
  }
  const manifest = await readRegisteredManifestTx(tx, target);
  if (manifest === null) {
    return { type: "generation_absent" };
  }
  const routes = declaredRoutes(manifest);
  if (routes === null) {
    return { type: "open_route_set" };
  }
  const enrolled = await readEnrollmentsTx(
    tx,
    target,
    routes.flatMap(({ gate }) =>
      gate.type === "enrollment" ? [gate.indexGroup] : [],
    ),
  );
  const rows = executedRows(
    await tx.execute(sql`
      SELECT ${proofs.indexId} AS index_id,
        ${proofs.provenAt} IS NOT NULL AS proven,
        ${proofs.revokedAt} IS NOT NULL
          AND ${proofs.provenPassNumber} < ${proofs.revokedPassNumber}
          AS revoked,
        ${startedWithinMaxAge(sql`${proofs.provenPassStartedAt}`, maxAgeHours)}
          AS fresh,
        ${
          operatorAcceptance === undefined
            ? sql`false`
            : startedWithinMaxAge(
                sql`${proofs.provenPassStartedAt}`,
                operatorAcceptance.hours,
              )
        } AS accepted,
        (extract(epoch FROM clock_timestamp() - ${proofs.provenPassStartedAt})
          * 1000000)::bigint::text AS proven_pass_age_us,
        -- A proving pass older than its group's attestation walked an index
        -- the attestation does not vouch for (never so while every new
        -- attestation revokes; kept so if a writer ever forgets).
        EXISTS (
          SELECT 1 FROM ${enrollments}
          WHERE ${enrollments.family} = ${target.family}
            AND ${enrollments.generation} = ${target.generation}
            AND physical_index_id = corpus_index_route_proofs.index_id
            AND attested_at > corpus_index_route_proofs.proven_pass_started_at
        ) AS predates_attestation,
        ${proofs.revokeReason} AS revoke_reason,
        ${epochMicros(sql`${proofs.provenAt}`)}::text AS proven_at_us,
        ${epochMicros(sql`${proofs.provenPassStartedAt}`)}::text AS proven_pass_started_at_us,
        ${proofs.provenInspected}::int AS proven_inspected,
        ${proofs.provenIndexIncarnation} AS proven_incarnation,
        ${passColumns}
      FROM ${proofs}
      WHERE ${proofs.family} = ${target.family}
        AND ${proofs.generation} = ${target.generation}
      ORDER BY ${proofs.indexId}
      LIMIT ${ROUTE_PROOFS_READ_MAX + 1}
    `),
  );
  if (rows.length > ROUTE_PROOFS_READ_MAX) {
    return panic(
      `A generation holds more route proofs than routes: ${target.generation}`,
    );
  }
  const rowOf = new Map(
    rows.map((row) => [requiredText(row, "index_id"), row]),
  );
  const readings = routes.map(
    ({ indexId, gate }): CorpusIndexRouteProofReading => {
      const row = rowOf.get(indexId);
      const pass = row === undefined ? null : passOf(row);
      const judge = (): CorpusIndexRouteProofStatus => {
        const attestation =
          gate.type === "manifest"
            ? null
            : enrollmentGate(gate, enrolled.get(gate.indexGroup));
        if (attestation?.type === "unattested") {
          return attestation;
        }
        if (row === undefined || !isRecord(row) || row["proven"] !== true) {
          return { type: "never_proven" };
        }
        if (row["revoked"] === true) {
          return {
            type: "revoked",
            reason: revokeReason(requiredText(row, "revoke_reason")),
          };
        }
        const provenPassStartedAtUs = requiredText(
          row,
          "proven_pass_started_at_us",
        );
        if (row["predates_attestation"] === true) {
          return { type: "revoked", reason: "group_attested" };
        }
        const provenPassAgeUs = requiredText(row, "proven_pass_age_us");
        if (row["fresh"] !== true && row["accepted"] !== true) {
          return { type: "expired", provenPassStartedAtUs, provenPassAgeUs };
        }
        const currentBy =
          row["fresh"] === true ? "maximum_age" : "operator_acceptance";
        return {
          type: "current",
          provenAtUs: requiredText(row, "proven_at_us"),
          provenPassStartedAtUs,
          provenPassAgeUs,
          currentBy,
          inspected: requiredCount(row, "proven_inspected"),
          incarnation: requiredText(row, "proven_incarnation"),
        };
      };
      return { indexId, status: judge(), pass };
    },
  );
  const declared = new Set(routes.map(({ indexId }) => indexId));
  const undeclared = [...rowOf.keys()].filter(
    (indexId) => !declared.has(indexId),
  );
  const current = readings.flatMap(({ indexId, status }) =>
    status.type === "current"
      ? [
          {
            indexId,
            incarnation: status.incarnation,
            provenPassStartedAtUs: status.provenPassStartedAtUs,
            provenPassAgeUs: status.provenPassAgeUs,
            currentBy: status.currentBy,
            provenAtUs: status.provenAtUs,
            inspected: status.inspected,
          },
        ]
      : [],
  );
  return current.length > 0 && current.length === readings.length
    ? { type: "all_current", routes: current, undeclared }
    : { type: "not_ready", routes: readings, undeclared };
};

/**
 * The flip's last look at the engine: does every index still hold the
 * incarnation its proof walked? Called under the flip's fence, after
 * `readCorpusIndexRouteProofsTx` answered `all_current`; an index deleted,
 * recreated or restored since the walk reads `replaced`.
 */
export const checkCorpusIndexRouteProofIncarnations = async ({
  client,
  proofs: { routes },
}: {
  client: Pick<CorpusIndexClient, "readIndexIncarnation">;
  proofs: Extract<CorpusIndexGenerationRouteProofs, { type: "all_current" }>;
}): Promise<
  Result<
    { type: "held" } | { type: "replaced"; indexIds: string[] },
    CorpusIndexError
  >
> => {
  const replaced: string[] = [];
  for (const { indexId, incarnation } of routes) {
    const observed = await client.readIndexIncarnation(indexId, "unobserved");
    if (observed.isErr()) {
      return Result.err(observed.error);
    }
    if (
      observed.value.type === "missing" ||
      observed.value.incarnation !== incarnation
    ) {
      replaced.push(indexId);
    }
  }
  return Result.ok(
    replaced.length === 0
      ? { type: "held" }
      : { type: "replaced", indexIds: replaced },
  );
};
