import { panic, Result, TaggedError } from "better-result";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";

import {
  CASE_LAW_JURISDICTIONS,
  isCaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import { declareFingerprintFields } from "@stll/errors";

import {
  caseLawDecisions,
  corpusIndexGenerationRouteModes,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import {
  CORPUS_INDEX_ACTIVE_GENERATION_STATUSES,
  type CorpusFamily,
  type CorpusIndexGenerationStatus,
  type CorpusIndexRouteMode,
  isActiveCorpusIndexGenerationStatus,
} from "@/api/lib/legal-search/corpus-generation-contract";
import {
  lockCorpusIndexGenerationActivationTx,
  requireRegisteredCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  CORPUS_INDEX_MANIFESTS,
  type CorpusIndexManifest,
  corpusIndexManifestCoversJurisdiction,
  corpusIndexManifestIsPartial,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CorpusIndexProjectionFenceBusyError,
  lockCorpusIndexProjectionFlipTx,
  lockCorpusIndexProjectionWriterTx,
} from "@/api/lib/legal-search/corpus-index-projection-revision";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

// The one reading of which generations a canonical writer owes a projection,
// and of what each may be told about one row.
//
// The registry, not this process, decides which generations exist: a
// generation registered by a newer release is just as owed as one this
// release compiled. A writer that filtered the registry by the manifests it
// was built with would project a subset and say nothing, leaving the
// generation it does not know stale (or without a state at all) while every
// generation it does know reads current. So the set is read here, from every
// registry row of the family, and a writer that cannot project all of it is
// refused before it writes.
//
// Whether a generation upserts a jurisdiction is decided here too, from three
// facts read together: its status, its manifest's coverage and the route mode
// recorded for the jurisdiction (`corpus_index_generation_route_modes`; no
// row is the manifest's default, `upsert`). Every desired writer, the seeding
// rule and the admission check of a bulk load read the answer from here, so
// "generation G holds jurisdiction J's changes" means one thing to all of
// them.
//
// An erase-only route is final: the copies it keeps fall behind their rows,
// and setting it back to upsert would serve them as current. A generation
// that covers the jurisdiction again is a new generation.
//
// The copies an erase-only route keeps behind their rows are counted from
// the canonical projection epoch (`corpus_index.stale_held_copy` from the
// writers, `readCorpusIndexStaleHeldCopiesTx` on demand). When every
// generation that covers a jurisdiction is erase-only for it, a content
// change of one of its rows is owed to no generation, so the writer moves
// no epoch and neither count can see the change.

/**
 * The statuses a canonical writer owes something. A building or serving
 * generation takes every change (`CORPUS_INDEX_ACTIVE_GENERATION_STATUSES`);
 * a retiring one still holds what it was given, so it takes erasures. Only a
 * retired generation is owed nothing, so only it may be unknown to a writer.
 */
const CORPUS_INDEX_PROJECTED_GENERATION_STATUSES = [
  ...CORPUS_INDEX_ACTIVE_GENERATION_STATUSES,
  "retiring",
] as const satisfies readonly CorpusIndexGenerationStatus[];

type ProjectedCorpusIndexGenerationStatus =
  (typeof CORPUS_INDEX_PROJECTED_GENERATION_STATUSES)[number];

/**
 * Route modes one generation can record: one per jurisdiction, and only
 * case law takes them (`setCorpusIndexRouteModeTx`), so at most one per
 * declared case-law jurisdiction.
 */
const ROUTE_MODES_PER_GENERATION_MAX = CASE_LAW_JURISDICTIONS.length;

/**
 * The registry lists a generation this process has no manifest for, in a
 * status writers must project. The process runs a release older than the one
 * that registered the generation; the writing transaction is refused whole
 * (nothing of it commits) and the same write succeeds from a process of a
 * release that knows the generation. Graded transient: retry it, never record
 * the input as rejected.
 */
export class CorpusIndexGenerationUnknownError extends TaggedError(
  "CorpusIndexGenerationUnknownError",
)<{
  message: string;
  family: CorpusFamily;
  unknown: readonly {
    generation: string;
    status: CorpusIndexGenerationStatus;
  }[];
}> {}

/**
 * One generation a canonical writer projects. Read the answers through
 * `corpusIndexGenerationAccepts` and `corpusIndexGenerationUpserts`, never
 * from the status, the manifest and the modes one by one.
 */
export type ProjectedCorpusIndexGeneration = {
  readonly generation: string;
  readonly manifest: CorpusIndexManifest;
  readonly status: ProjectedCorpusIndexGenerationStatus;
  /** The jurisdictions whose recorded route mode is `erase-only`. */
  readonly eraseOnly: ReadonlySet<string>;
};

/**
 * Whether the generation takes content for some jurisdiction: building or
 * serving. A retiring one takes erasures only, whatever its modes say.
 */
export const corpusIndexGenerationTakesContent = (
  generation: ProjectedCorpusIndexGeneration,
): boolean => isActiveCorpusIndexGenerationStatus(generation.status);

/**
 * Whether the generation holds this jurisdiction's decisions at all: every
 * generation does but a partial one, which holds only the jurisdictions its
 * route records. A generation that does not may still hold an earlier copy
 * of a decision corrected out of a jurisdiction it holds, which the writer
 * erases.
 */
export const corpusIndexGenerationCoversJurisdiction = (
  generation: ProjectedCorpusIndexGeneration,
  jurisdiction: string,
): boolean =>
  corpusIndexManifestCoversJurisdiction(generation.manifest, jurisdiction);

/**
 * What the generation may be told about a row of this jurisdiction:
 * `content` (every change) or `erase-only` (erasures only, so a copy it
 * already holds stays as it is until an erasure removes it). A retiring
 * generation is erase-only for every jurisdiction; an active one is
 * erase-only where its recorded route mode says so.
 *
 * The jurisdiction is the canonical row's own (a decision's `country`), the
 * one its projection routes on: every case-law manifest has one route,
 * keyed by that jurisdiction, so nothing else could name another.
 */
export const corpusIndexGenerationAccepts = (
  generation: ProjectedCorpusIndexGeneration,
  jurisdiction: string,
): "content" | "erase-only" =>
  corpusIndexGenerationTakesContent(generation) &&
  !generation.eraseOnly.has(jurisdiction)
    ? "content"
    : "erase-only";

/**
 * Whether the generation upserts this jurisdiction's rows: it is active, its
 * manifest covers the jurisdiction and the jurisdiction's route mode is not
 * erase-only. The jurisdiction is the row's own, as for
 * `corpusIndexGenerationAccepts`.
 */
export const corpusIndexGenerationUpserts = (
  generation: ProjectedCorpusIndexGeneration,
  jurisdiction: string,
): boolean =>
  corpusIndexGenerationCoversJurisdiction(generation, jurisdiction) &&
  corpusIndexGenerationAccepts(generation, jurisdiction) === "content";

const compiledGenerations = (family: CorpusFamily): ReadonlySet<string> =>
  new Set(
    Object.values(CORPUS_INDEX_MANIFESTS).flatMap((manifest) =>
      manifest.family === family ? [manifest.generation] : [],
    ),
  );

/**
 * Every generation of the family a canonical writer must project, with its
 * erase-only jurisdictions; refuses with `CorpusIndexGenerationUnknownError`
 * when any of them has no manifest in this process. Callers join the writer
 * fence (`lockCorpusIndexProjectionWriterTx`) first when they write:
 * registration, status changes and route modes take the same fence, so the
 * set and its modes hold until commit.
 */
export const readProjectedCorpusIndexGenerationsTx = async (
  tx: Pick<Transaction, "select">,
  family: CorpusFamily,
): Promise<ProjectedCorpusIndexGeneration[]> => {
  const compiled = compiledGenerations(family);
  // One row per generation and erase-only jurisdiction (one with none when
  // it has no such mode), in the same read. A generation is registered once
  // per family (primary key) and records at most one mode per declared
  // jurisdiction, so the generations past what this release compiled are
  // seen within this many rows and the read never grows with the registry.
  const rows = await tx
    .select({
      family: corpusIndexGenerations.family,
      generation: corpusIndexGenerations.generation,
      cluster: corpusIndexGenerations.cluster,
      manifestDigest: corpusIndexGenerations.manifestDigest,
      status: corpusIndexGenerations.status,
      eraseOnly: corpusIndexGenerationRouteModes.jurisdiction,
    })
    .from(corpusIndexGenerations)
    .leftJoin(
      corpusIndexGenerationRouteModes,
      and(
        eq(
          corpusIndexGenerationRouteModes.family,
          corpusIndexGenerations.family,
        ),
        eq(
          corpusIndexGenerationRouteModes.generation,
          corpusIndexGenerations.generation,
        ),
        eq(corpusIndexGenerationRouteModes.mode, "erase-only"),
      ),
    )
    .where(
      and(
        eq(corpusIndexGenerations.family, family),
        inArray(
          corpusIndexGenerations.status,
          CORPUS_INDEX_PROJECTED_GENERATION_STATUSES,
        ),
      ),
    )
    .orderBy(
      asc(corpusIndexGenerations.generation),
      asc(corpusIndexGenerationRouteModes.jurisdiction),
    )
    .limit((compiled.size + 1) * ROUTE_MODES_PER_GENERATION_MAX);
  const byGeneration = new Map<
    string,
    { row: (typeof rows)[number]; eraseOnly: Set<string> }
  >();
  for (const row of rows) {
    const held = byGeneration.get(row.generation) ?? {
      row,
      eraseOnly: new Set<string>(),
    };
    if (row.eraseOnly !== null) {
      held.eraseOnly.add(row.eraseOnly);
    }
    byGeneration.set(row.generation, held);
  }
  const unknown = [...byGeneration.values()].flatMap(({ row }) =>
    compiled.has(row.generation) ? [] : [row],
  );
  if (unknown.length > 0) {
    // Rolls the caller's transaction back whole: nothing it wrote before
    // this read commits without the generation it would have skipped.
    abortTransaction(
      new CorpusIndexGenerationUnknownError({
        message: `Corpus generation registry lists ${unknown
          .map(
            ({ generation, status }) => `${family}/${generation} (${status})`,
          )
          .join(
            ", ",
          )}, which this release has no manifest for; its writers would skip it`,
        family,
        unknown: unknown.map(({ generation, status }) => ({
          generation,
          status,
        })),
      }),
    );
  }
  return [...byGeneration.values()].map(({ row, eraseOnly }) => ({
    generation: row.generation,
    manifest: requireRegisteredCorpusIndexManifest(row),
    status: projectedStatus(row.status),
    eraseOnly,
  }));
};

const projectedStatus = (
  status: CorpusIndexGenerationStatus,
): ProjectedCorpusIndexGenerationStatus =>
  CORPUS_INDEX_PROJECTED_GENERATION_STATUSES.find(
    (projected) => projected === status,
  ) ?? panic(`Corpus generation status is not projected: ${status}`);

/**
 * Every generation the registry holds for the family, whatever its status and
 * whether or not this process compiled it: where a projection state can
 * exist. A subquery, for reads that ask whether any generation holds a row.
 */
export const registeredCorpusIndexGenerationsQuery = (
  tx: Pick<Transaction, "select">,
  family: CorpusFamily,
) =>
  tx
    .select({ generation: corpusIndexGenerations.generation })
    .from(corpusIndexGenerations)
    .where(eq(corpusIndexGenerations.family, family));

/** An active generation that upserts one jurisdiction. */
export type CorpusIndexUpsertingGeneration = {
  generation: string;
  /**
   * Whether the generation holds every jurisdiction (its route records no
   * scope), as against a partial one built for the jurisdictions it records.
   */
  whole: boolean;
};

/**
 * The active generations that upsert this jurisdiction's rows, each with
 * whether it is whole. Join the writer fence first when the answer must hold
 * until commit (`refuseWholeCorpusGenerationUpsertsTx` does).
 */
export const readCorpusIndexUpsertingGenerationsTx = async (
  tx: Pick<Transaction, "select">,
  family: CorpusFamily,
  jurisdiction: string,
): Promise<CorpusIndexUpsertingGeneration[]> =>
  (await readProjectedCorpusIndexGenerationsTx(tx, family)).flatMap(
    (generation) =>
      corpusIndexGenerationUpserts(generation, jurisdiction)
        ? [
            {
              generation: generation.generation,
              whole: !corpusIndexManifestIsPartial(generation.manifest),
            },
          ]
        : [],
  );

/**
 * A whole generation upserts the jurisdiction a bulk load is about to write,
 * so the load would add every one of its rows to that generation too. Set the
 * generation's route mode for the jurisdiction to erase-only
 * (`corpus-generation route-mode`) and run the load again.
 */
export class CorpusIndexWholeGenerationUpsertsError extends TaggedError(
  "CorpusIndexWholeGenerationUpsertsError",
)<{
  message: string;
  family: CorpusFamily;
  jurisdiction: string;
  generations: readonly string[];
}> {}

/**
 * Refuse the transaction while any active whole generation upserts the
 * jurisdiction. Joins the writer fence shared first, so a route mode or a
 * registration cannot change the answer before this transaction commits;
 * call it before any row work, so a refusal costs one registry read.
 */
export const refuseWholeCorpusGenerationUpsertsTx = async (
  tx: Transaction,
  family: CorpusFamily,
  jurisdiction: string,
): Promise<void> => {
  await lockCorpusIndexProjectionWriterTx(tx);
  const whole = (
    await readCorpusIndexUpsertingGenerationsTx(tx, family, jurisdiction)
  ).flatMap(({ generation, whole: isWhole }) => (isWhole ? [generation] : []));
  if (whole.length > 0) {
    abortTransaction(
      new CorpusIndexWholeGenerationUpsertsError({
        message: `${whole
          .map((generation) => `${family}/${generation}`)
          .join(
            ", ",
          )} upsert ${jurisdiction}, so this write would add every ${jurisdiction} row to them; set their route mode for ${jurisdiction} to erase-only (corpus-generation route-mode) and run it again`,
        family,
        jurisdiction,
        generations: whole,
      }),
    );
  }
};

/** One recorded route mode of a generation. */
export type CorpusIndexGenerationRouteModeRow = {
  jurisdiction: string;
  mode: CorpusIndexRouteMode;
};

/**
 * Every route mode the generation records. Join the writer fence first when
 * the answer must hold until commit.
 */
export const readCorpusIndexGenerationRouteModesTx = async (
  tx: Pick<Transaction, "select">,
  { family, generation }: { family: CorpusFamily; generation: string },
): Promise<CorpusIndexGenerationRouteModeRow[]> => {
  const read = await readBounded(
    tx
      .select({
        jurisdiction: corpusIndexGenerationRouteModes.jurisdiction,
        mode: corpusIndexGenerationRouteModes.mode,
      })
      .from(corpusIndexGenerationRouteModes)
      .where(
        and(
          eq(corpusIndexGenerationRouteModes.family, family),
          eq(corpusIndexGenerationRouteModes.generation, generation),
        ),
      )
      .orderBy(asc(corpusIndexGenerationRouteModes.jurisdiction)),
    ROUTE_MODES_PER_GENERATION_MAX,
  );
  return read.type === "overflow"
    ? panic(
        `${family}/${generation} records more route modes than there are case-law jurisdictions`,
      )
    : read.rows;
};

/**
 * The case-law jurisdictions an active generation upserts: those its manifest
 * covers, less the ones its route modes make erase-only. Null when that is
 * every jurisdiction (a whole generation with no erase-only mode), so a walk
 * needs no jurisdiction filter.
 */
export const corpusIndexUpsertedCaseLawJurisdictions = (
  manifest: CorpusIndexManifest,
  modes: readonly CorpusIndexGenerationRouteModeRow[],
): readonly string[] | null => {
  const eraseOnly = new Set(
    modes.flatMap(({ jurisdiction, mode }) =>
      mode === "erase-only" ? [jurisdiction] : [],
    ),
  );
  if (!corpusIndexManifestIsPartial(manifest) && eraseOnly.size === 0) {
    return null;
  }
  return CASE_LAW_JURISDICTIONS.filter(
    (jurisdiction) =>
      corpusIndexManifestCoversJurisdiction(manifest, jurisdiction) &&
      !eraseOnly.has(jurisdiction),
  );
};

/**
 * The case-law rows a walk of an active generation visits: those of the
 * listed `countries` (a partial generation, less its erase-only routes), or,
 * with `countries` null, every row but those of the `excluded` jurisdictions
 * (the erase-only routes of a whole generation). A whole generation stays
 * unlisted, so an erase-only route narrows its walk by that jurisdiction
 * alone and every other row is visited as before.
 */
export type CorpusIndexCaseLawWalkScope = {
  countries: readonly string[] | null;
  excluded: readonly string[];
};

export const corpusIndexCaseLawWalkScope = (
  manifest: CorpusIndexManifest,
  modes: readonly CorpusIndexGenerationRouteModeRow[],
): CorpusIndexCaseLawWalkScope =>
  corpusIndexManifestIsPartial(manifest)
    ? {
        countries: corpusIndexUpsertedCaseLawJurisdictions(manifest, modes),
        excluded: [],
      }
    : {
        countries: null,
        excluded: modes.flatMap(({ jurisdiction, mode }) =>
          mode === "erase-only" ? [jurisdiction] : [],
        ),
      };

/** Why a route mode was not set, by reason, so the operator knows what to fix. */
export type CorpusIndexRouteModeRefusal =
  | "not_case_law"
  | "not_registered"
  | "retired"
  | "undeclared_jurisdiction"
  | "uncovered_jurisdiction"
  | "erase_only_is_final";

export class CorpusIndexRouteModeRefusedError extends TaggedError(
  "CorpusIndexRouteModeRefusedError",
)<{ message: string; reason: CorpusIndexRouteModeRefusal }> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

/** The route a mode is asked for, and the mode. */
export type CorpusIndexRouteModeRequest = {
  family: CorpusFamily;
  generation: string;
  jurisdiction: string;
  mode: CorpusIndexRouteMode;
};

export type CorpusIndexRouteModeChange = CorpusIndexRouteModeRequest & {
  actor: string;
  reason: string;
};

export type CorpusIndexRouteModeOutcome = {
  before: CorpusIndexRouteMode;
  after: CorpusIndexRouteMode;
  /** False when the generation already had this mode: nothing was written. */
  changed: boolean;
};

const refuseRouteMode = (
  reason: CorpusIndexRouteModeRefusal,
  message: string,
) => Result.err(new CorpusIndexRouteModeRefusedError({ message, reason }));

/** The refusal a request earns before anything is read, or null. */
const routeModeRequestRefusal = ({
  family,
  generation,
  jurisdiction,
}: CorpusIndexRouteModeRequest) => {
  if (family !== "case_law") {
    return refuseRouteMode(
      "not_case_law",
      `${family}/${generation}: only case-law generations take route modes`,
    );
  }
  if (!isCaseLawJurisdiction(jurisdiction)) {
    return refuseRouteMode(
      "undeclared_jurisdiction",
      `${jurisdiction} is not a declared case-law jurisdiction; name one of ${CASE_LAW_JURISDICTIONS.join(", ")}`,
    );
  }
  return null;
};

/**
 * What setting the mode would do, or why it is refused: the one validation
 * the operator's dry run and `setCorpusIndexRouteModeTx` both run, so a dry
 * run refuses exactly what the change would. Reads only; the setter runs it
 * again under its fences.
 *
 * Refuses a family other than case law (its routes are code; legislation's
 * are data and take no modes), a jurisdiction that is not declared, a
 * generation that is not registered or is retired, a jurisdiction the
 * generation's manifest does not cover, and an erase-only route set back to
 * upsert: erase-only is final, because the copies the route kept fell behind
 * their decisions, and serving them as current again would be wrong. A
 * generation that covers the jurisdiction again is a new generation.
 */
export const planCorpusIndexRouteModeTx = async (
  tx: Pick<Transaction, "select">,
  request: CorpusIndexRouteModeRequest,
): Promise<
  Result<CorpusIndexRouteModeOutcome, CorpusIndexRouteModeRefusedError>
> => {
  const refused = routeModeRequestRefusal(request);
  if (refused !== null) {
    return refused;
  }
  const { family, generation, jurisdiction, mode } = request;
  const target = `${family}/${generation}`;
  const registered = (
    await tx
      .select({
        family: corpusIndexGenerations.family,
        generation: corpusIndexGenerations.generation,
        cluster: corpusIndexGenerations.cluster,
        manifestDigest: corpusIndexGenerations.manifestDigest,
        status: corpusIndexGenerations.status,
      })
      .from(corpusIndexGenerations)
      .where(
        and(
          eq(corpusIndexGenerations.family, family),
          eq(corpusIndexGenerations.generation, generation),
        ),
      )
      .limit(1)
  ).at(0);
  if (registered === undefined) {
    return refuseRouteMode(
      "not_registered",
      `${target} is not registered; register it before setting its route modes`,
    );
  }
  if (registered.status === "retired") {
    return refuseRouteMode(
      "retired",
      `${target} is retired; nothing projects into it, so it takes no route mode`,
    );
  }
  const manifest = requireRegisteredCorpusIndexManifest(registered);
  if (!corpusIndexManifestCoversJurisdiction(manifest, jurisdiction)) {
    return refuseRouteMode(
      "uncovered_jurisdiction",
      `${target} does not hold ${jurisdiction} decisions, so it has no ${jurisdiction} route to set`,
    );
  }
  const modes = corpusIndexGenerationRouteModes;
  const before =
    (
      await tx
        .select({ mode: modes.mode })
        .from(modes)
        .where(
          and(
            eq(modes.family, family),
            eq(modes.generation, generation),
            eq(modes.jurisdiction, jurisdiction),
          ),
        )
        .limit(1)
    ).at(0)?.mode ?? "upsert";
  if (before === "erase-only" && mode === "upsert") {
    return refuseRouteMode(
      "erase_only_is_final",
      `${target} ${jurisdiction} is erase-only for good: the copies it kept fell behind their decisions, and setting it back to upsert would serve them as current. Register a new generation that covers ${jurisdiction} instead.`,
    );
  }
  return Result.ok({ before, after: mode, changed: before !== mode });
};

/**
 * Set what one generation is told about one jurisdiction it covers, and
 * record a system audit run. Takes the activation fence (the family's source
 * table), then the exclusive projection fence, as registration does: every
 * canonical writer has committed, and none reads the generation's modes
 * until this commits, so no writer projects with the mode it had before. The
 * stored projection states are not touched: an erase-only route keeps the
 * copies it holds until an erasure removes them.
 *
 * Refuses what `planCorpusIndexRouteModeTx` refuses. `busy` when writers do
 * not finish within the lock timeout. Setting the mode a generation already
 * has writes nothing.
 *
 * The only change is upsert to erase-only, so a mode row is written once and
 * never updated: it records the route (family, generation, jurisdiction), the
 * mode it moved to from upsert, the actor, the reason and when. The system
 * audit run counts the change; the audit trail takes counts and a run id
 * only, never content.
 */
export const setCorpusIndexRouteModeTx = async (
  tx: Transaction,
  change: CorpusIndexRouteModeChange,
): Promise<
  Result<
    CorpusIndexRouteModeOutcome,
    CorpusIndexRouteModeRefusedError | CorpusIndexProjectionFenceBusyError
  >
> => {
  const refused = routeModeRequestRefusal(change);
  if (refused !== null) {
    return refused;
  }
  const { family, generation, jurisdiction, mode, actor, reason } = change;
  await lockCorpusIndexGenerationActivationTx(tx, family);
  const fenced = await lockCorpusIndexProjectionFlipTx(tx);
  if (fenced.isErr()) {
    return Result.err(fenced.error);
  }
  const planned = await planCorpusIndexRouteModeTx(tx, change);
  if (planned.isErr() || !planned.value.changed) {
    return planned;
  }
  // The time the change took effect, under both fences.
  await tx.insert(corpusIndexGenerationRouteModes).values({
    family,
    generation,
    jurisdiction,
    mode,
    actor,
    reason,
    setAt: sql`clock_timestamp()`,
  });
  await recordSystemAudit(tx, "system:corpus-index-route-mode", {
    subject: createSafeId<"systemScriptRun">(),
    counts: { eraseOnly: 1 },
  });
  return planned;
};

/** Held copies one count reads at most; past it the count is a lower bound. */
export const CORPUS_INDEX_STALE_HELD_COUNT_CAP = 10_000;

/**
 * How many decisions of the jurisdiction the generation holds with an upsert
 * its writers no longer refresh: an upsert desired state whose epoch is older
 * than the decision's canonical projection epoch. On an erase-only route that
 * is a content change the generation keeps serving the earlier copy of, until
 * an erasure removes it. `at_least` when the count stopped at its cap.
 *
 * It probes every decision of the jurisdiction the generation holds, walking
 * the generation's upsert states rather than only the jurisdiction's, so it
 * costs the generation's size: it is for operators
 * (`corpus-generation stale-held`), never for a schedule. Writers count the
 * copies they leave stale as they go (`corpus_index.stale_held_copy`).
 */
export const readCorpusIndexStaleHeldCopiesTx = async (
  tx: Pick<Transaction, "select">,
  { generation, jurisdiction }: { generation: string; jurisdiction: string },
  cap: number = CORPUS_INDEX_STALE_HELD_COUNT_CAP,
): Promise<{ count: number; bound: "exact" | "at_least" }> => {
  const states = corpusIndexProjectionStates;
  const read = await readBounded(
    tx
      .select({ entityId: states.entityId })
      .from(states)
      .innerJoin(caseLawDecisions, eq(caseLawDecisions.id, states.entityId))
      .where(
        and(
          eq(states.family, "case_law"),
          eq(states.generation, generation),
          eq(states.desiredAction, "upsert"),
          eq(caseLawDecisions.country, jurisdiction),
          gt(caseLawDecisions.projectionEpoch, states.desiredEpoch),
        ),
      ),
    cap,
  );
  return read.type === "overflow"
    ? { count: cap, bound: "at_least" }
    : { count: read.rows.length, bound: "exact" };
};
