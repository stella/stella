/**
 * A case_law_v7 / case_law_v10 pair ready for the guarded flip, on whatever
 * database `runInTransaction` opens: decisions each generation shows (states
 * and applied revisions written directly), group enrollments attested, route
 * proofs made by the real census pass, seeding by the real walk, and a fake
 * engine that answers the census, the document count and the index
 * incarnation from maps. Shared by the flip's own suite, the operator
 * command's suite and its PostgreSQL suite, so all three flip the same pair.
 *
 * The registry, proof and seeding steps take a generation of either family;
 * `applySeeded` applies what the walk seeded, for a pair stood up from
 * canonical rows instead of `seedShown`.
 */
import { panic, Result } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";

import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexGroupEnrollments,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  corpusIndexRouteProofs,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import type { CorpusIndexFlipEngine } from "@/api/lib/legal-search/corpus-index-generation-flip";
import { registeredCorpusIndexGroups } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  attestCorpusIndexGroupEnrollmentTx,
  bindCorpusIndexGroupEnrollmentTx,
} from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { lifecycleIs } from "@/api/lib/legal-search/corpus-index-projection-sql";
import { advanceCorpusIndexRouteProof } from "@/api/lib/legal-search/corpus-index-route-proof";
import { readCorpusIndexRouteProofsTx } from "@/api/lib/legal-search/corpus-index-route-proof-store";
import { advanceCorpusIndexGenerationSeedingTx } from "@/api/lib/legal-search/corpus-index-route-seeding";
import { CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING } from "@/api/tests/helpers/corpus-projection-seeding-guard";

export const FLIP_V7 = "case_law_v7";
export const FLIP_V10 = "case_law_v10";
export type FlipGeneration = typeof FLIP_V7 | typeof FLIP_V10;

type DeclaredGeneration = keyof typeof CORPUS_INDEX_MANIFESTS;

/** Documents the fake engine holds for each applied revision. */
const DOCUMENTS_PER_REVISION = 3;

const APPLIED_AT = new Date("2026-08-26T00:00:00.000Z");
const fingerprint = (epoch: number) => String(epoch).padStart(64, "0");

/** Time-ordered ids, as decision ids are: a larger n is a newer decision. */
export const flipEntityId = (n: number) =>
  `0198e331-e578-7000-8000-${String(n).padStart(12, "0")}`;
const revisionId = (generation: FlipGeneration, n: number, epoch: number) =>
  toSafeId<"corpusIndexProjectionIntent">(
    `0198e331-e578-7000-9${generation === FLIP_V7 ? "007" : "010"}-${String(n * 10 + epoch).padStart(12, "0")}`,
  );
export const flipRouteOf = (generation: FlipGeneration) => `${generation}_pol`;

/** The source every fixture decision belongs to. */
const FIXTURE_SOURCE = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-00000000f11f",
);

/**
 * The canonical decision behind a fixture state, at least at `epoch` (desired
 * states carry its projection epoch). It stands up data no writer touched,
 * one generation at a time, so its transaction sets the seeding guard's off
 * switch.
 */
const standCanonicalTx = async (tx: Transaction, n: number, epoch: number) => {
  await tx.execute(
    sql`SELECT set_config(${CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING}, 'off', true)`,
  );
  await tx
    .insert(caseLawSources)
    .values({
      id: FIXTURE_SOURCE,
      adapterKey: "flip-fixture",
      name: "Flip fixture",
    })
    .onConflictDoNothing();
  await tx
    .insert(caseLawDecisions)
    .values({
      id: toSafeId<"caseLawDecision">(flipEntityId(n)),
      sourceId: FIXTURE_SOURCE,
      caseNumber: `${String(n)} As 1/2026`,
      court: "Naczelny Sąd Administracyjny",
      country: "POL",
      language: "pl",
      contentHash: String(n).padStart(64, "c"),
      projectionEpoch: BigInt(epoch),
    })
    .onConflictDoUpdate({
      target: caseLawDecisions.id,
      set: {
        projectionEpoch: sql`greatest(${caseLawDecisions.projectionEpoch}, ${BigInt(epoch)})`,
      },
    });
};

const PROJECTION_REVISION_TERM = /projection_revision:"(?<revision>[^"]+)"/gu;

type Runner = <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;

export const createCorpusFlipFixture = (runInTransaction: Runner) => {
  /** What the fake engine holds: projection revision to index and count. */
  const engine = new Map<string, { indexId: string; count: number }>();
  /** Documents lost from an index, by index id. */
  const lost = new Map<string, number>();
  /** The incarnation of each index id; absent means the index is missing. */
  const incarnations = new Map<string, string>();

  const engineClient = {
    aggregate: async ({ query }: { indexId: string; query: string }) =>
      Result.ok({
        projection_revisions: {
          buckets: [...query.matchAll(PROJECTION_REVISION_TERM)].flatMap(
            ({ groups }) => {
              const revision = groups?.["revision"];
              const count =
                revision === undefined
                  ? undefined
                  : engine.get(revision)?.count;
              return count === undefined || count === 0
                ? []
                : [{ key: revision, doc_count: count }];
            },
          ),
          doc_count_error_upper_bound: 0,
          sum_other_doc_count: 0,
        },
      }),
    search: async ({ indexId }: { indexId: string }) =>
      Result.ok({
        numHits:
          [...engine.values()]
            .filter((held) => held.indexId === indexId)
            .reduce((total, held) => total + held.count, 0) -
          (lost.get(indexId) ?? 0),
        hits: [],
        snippets: [],
      }),
    readIndexIncarnation: async (indexId: string) => {
      const incarnation = incarnations.get(indexId);
      return Result.ok(
        incarnation === undefined
          ? ({ type: "missing" } as const)
          : ({ type: "present", incarnation } as const),
      );
    },
  } satisfies CorpusIndexFlipEngine & Record<"aggregate", unknown>;

  const register = async (
    generation: DeclaredGeneration,
    status: "building" | "serving",
  ) =>
    await runInTransaction(
      async (tx) =>
        await tx.insert(corpusIndexGenerations).values({
          family: CORPUS_INDEX_MANIFESTS[generation].family,
          generation,
          cluster: "q09",
          manifestDigest: corpusIndexManifestDigest(
            CORPUS_INDEX_MANIFESTS[generation],
          ),
          status,
        }),
    );

  /** Attest every group the generation enrolls on its own. */
  const attestGroups = async (
    generation: FlipGeneration,
    excludedGroup?: string,
  ) => {
    const manifest = CORPUS_INDEX_MANIFESTS[generation];
    for (const group of registeredCorpusIndexGroups(manifest)) {
      if (group.indexGroup === excludedGroup) {
        continue;
      }
      // db-await-in-loop: one attestation per registered group
      await runInTransaction(async (tx) => {
        await bindCorpusIndexGroupEnrollmentTx(tx, {
          manifest,
          indexGroup: group.indexGroup,
        });
        await attestCorpusIndexGroupEnrollmentTx(tx, {
          manifest,
          indexGroup: group.indexGroup,
          effectiveDigest: group.effectiveDigest,
        });
      });
    }
  };

  /** Walk one route's census pass until it is proven or cannot go on. */
  const proveRoute = async (
    generation: DeclaredGeneration,
    indexId: string,
  ): Promise<"proven" | "index_missing"> => {
    const { family } = CORPUS_INDEX_MANIFESTS[generation];
    for (let page = 0; page <= 50; page += 1) {
      // db-await-in-loop: each page's cursor is the one the page before recorded
      const step = await advanceCorpusIndexRouteProof({
        runInTransaction,
        client: engineClient,
        admit: async (_unit, work) => await work(),
        route: { family, generation, indexId },
        limit: 8,
      });
      if (step.isErr()) {
        break;
      }
      const { type } = step.value.advance;
      if (type === "proven" || type === "index_missing") {
        return type;
      }
    }
    return panic(`Route census failed on ${indexId}`);
  };

  /** Prove every route the generation declares through the real census pass. */
  const proveRoutes = async (generation: DeclaredGeneration) => {
    const read = await runInTransaction(
      async (tx) =>
        await readCorpusIndexRouteProofsTx(tx, {
          family: CORPUS_INDEX_MANIFESTS[generation].family,
          generation,
        }),
    );
    if (read.type !== "not_ready" && read.type !== "all_current") {
      panic(`Unexpected route proofs: ${read.type}`);
    }
    for (const { indexId } of read.routes) {
      if (!incarnations.has(indexId)) {
        incarnations.set(indexId, `${indexId}:01JFIRST`);
      }
      // db-await-in-loop: one route's pass after another
      await proveRoute(generation, indexId);
    }
  };

  /**
   * Make the generation's route proofs (or the one of `indexId`) as old as a
   * pass started `hours` ago would leave them, and its group attestations
   * older still, as they were when those passes ran: nothing revoked, only
   * aged.
   */
  const ageProofs = async (
    generation: FlipGeneration,
    hours: number,
    indexId?: string,
  ) =>
    await runInTransaction(async (tx) => {
      await tx
        .update(corpusIndexGroupEnrollments)
        .set({
          attestedAt: sql`clock_timestamp() - make_interval(hours => ${hours + 1})`,
        })
        .where(
          and(
            eq(corpusIndexGroupEnrollments.generation, generation),
            eq(corpusIndexGroupEnrollments.provisioningStatus, "attested"),
          ),
        );
      await tx
        .update(corpusIndexRouteProofs)
        .set({
          provenPassStartedAt: sql`clock_timestamp() - make_interval(hours => ${hours})`,
        })
        .where(
          and(
            eq(corpusIndexRouteProofs.generation, generation),
            indexId === undefined
              ? undefined
              : eq(corpusIndexRouteProofs.indexId, indexId),
          ),
        );
    });

  /** Walk the generation's seeding pass to its end. */
  const seedRoutes = async (generation: DeclaredGeneration) => {
    for (let page = 0; page < 20; page += 1) {
      // db-await-in-loop: each page resumes from the cursor the page before stored
      const step = await runInTransaction(
        async (tx) =>
          await advanceCorpusIndexGenerationSeedingTx(
            tx,
            { family: CORPUS_INDEX_MANIFESTS[generation].family, generation },
            { limit: 100 },
          ),
      );
      if (step.type === "completed" || step.type === "complete") {
        return;
      }
    }
    panic(`Seeding did not end: ${generation}`);
  };

  /**
   * Take one desired upsert to applied, held by the engine: its revision
   * through the append lifecycle the database's triggers allow (reserved,
   * started, committed, applied), then the state naming it as applied.
   */
  const applyUpsertTx = async (
    tx: Transaction,
    {
      generation,
      entityId,
      revision,
      epoch,
      desiredFingerprint,
      indexId,
    }: {
      generation: DeclaredGeneration;
      entityId: string;
      revision: SafeId<"corpusIndexProjectionIntent">;
      epoch: bigint;
      desiredFingerprint: string;
      indexId: string;
    },
  ) => {
    const { family } = CORPUS_INDEX_MANIFESTS[generation];
    const ofRevision = eq(corpusIndexProjectionIntents.id, revision);
    await tx.insert(corpusIndexProjectionIntents).values({
      id: revision,
      family,
      generation,
      entityId,
      epoch,
      fingerprint: desiredFingerprint,
      indexId,
      status: "reserved",
      leaseToken: Bun.randomUUIDv7(),
      leaseExpiresAt: sql`clock_timestamp() + interval '5 minutes'`,
    });
    await tx
      .update(corpusIndexProjectionIntents)
      .set({ status: "append_started", appendStartedAt: APPLIED_AT })
      .where(ofRevision);
    await tx
      .update(corpusIndexProjectionIntents)
      .set({
        status: "append_committed",
        appendCommittedAt: APPLIED_AT,
        expectedDocumentCount: DOCUMENTS_PER_REVISION,
      })
      .where(ofRevision);
    await tx
      .update(corpusIndexProjectionIntents)
      .set({
        status: "applied",
        leaseToken: null,
        leaseExpiresAt: null,
        appliedAt: APPLIED_AT,
      })
      .where(ofRevision);
    await tx
      .update(corpusIndexProjectionStates)
      .set({
        appliedAction: "upsert",
        appliedEpoch: epoch,
        appliedRevision: revision,
        appliedFingerprint: desiredFingerprint,
        appliedIndexId: indexId,
        appliedAt: APPLIED_AT,
      })
      .where(
        and(
          eq(corpusIndexProjectionStates.family, family),
          eq(corpusIndexProjectionStates.generation, generation),
          eq(corpusIndexProjectionStates.entityId, entityId),
        ),
      );
  };

  /**
   * Apply every upsert the generation wants and has not applied, but for
   * those of the `pending` index, which stay owed.
   */
  const applySeeded = async (
    generation: DeclaredGeneration,
    pending?: string,
  ) => {
    const wanted = await runInTransaction(
      async (tx) =>
        await tx
          .select({
            entityId: corpusIndexProjectionStates.entityId,
            epoch: corpusIndexProjectionStates.desiredEpoch,
            desiredFingerprint: corpusIndexProjectionStates.desiredFingerprint,
            indexId: corpusIndexProjectionStates.desiredIndexId,
          })
          .from(corpusIndexProjectionStates)
          .where(
            and(
              eq(corpusIndexProjectionStates.generation, generation),
              lifecycleIs(corpusIndexProjectionStates.desiredAction, "upsert"),
              isNull(corpusIndexProjectionStates.appliedAction),
            ),
          ),
    );
    for (const { indexId, desiredFingerprint, ...state } of wanted) {
      if (indexId === null || desiredFingerprint === null) {
        panic(`An upsert names no index: ${state.entityId}`);
      }
      if (indexId === pending) {
        continue;
      }
      const revision = toSafeId<"corpusIndexProjectionIntent">(
        Bun.randomUUIDv7(),
      );
      // db-await-in-loop: one append lifecycle per state
      await runInTransaction(
        async (tx) =>
          await applyUpsertTx(tx, {
            ...state,
            generation,
            revision,
            desiredFingerprint,
            indexId,
          }),
      );
      engine.set(revision, { indexId, count: DOCUMENTS_PER_REVISION });
    }
  };

  /**
   * A decision the generation shows at `epoch`, held by the engine: the
   * desired state, then its revision applied (`applyUpsertTx`).
   */
  const seedShown = async (
    generation: FlipGeneration,
    n: number,
    epoch = 1,
  ) => {
    const revision = revisionId(generation, n, epoch);
    const indexId = flipRouteOf(generation);
    const desired = {
      desiredAction: "upsert" as const,
      desiredEpoch: BigInt(epoch),
      desiredFingerprint: fingerprint(epoch),
      desiredIndexId: indexId,
    };
    await runInTransaction(async (tx) => {
      await standCanonicalTx(tx, n, epoch);
      await tx
        .insert(corpusIndexProjectionStates)
        .values({
          family: "case_law",
          generation,
          entityId: flipEntityId(n),
          ...desired,
        })
        .onConflictDoUpdate({
          target: [
            corpusIndexProjectionStates.family,
            corpusIndexProjectionStates.generation,
            corpusIndexProjectionStates.entityId,
          ],
          set: desired,
        });
      await applyUpsertTx(tx, {
        generation,
        entityId: flipEntityId(n),
        revision,
        epoch: BigInt(epoch),
        desiredFingerprint: fingerprint(epoch),
        indexId,
      });
    });
    engine.set(revision, { indexId, count: DOCUMENTS_PER_REVISION });
  };

  /** A decision the generation wants erased and never showed. */
  const seedErased = async (generation: FlipGeneration, n: number) =>
    await runInTransaction(
      async (tx) =>
        await tx.insert(corpusIndexProjectionStates).values({
          family: "case_law",
          generation,
          entityId: flipEntityId(n),
          desiredAction: "erase",
          desiredEpoch: 1n,
          appliedAction: "erase",
          appliedEpoch: 1n,
          appliedAt: APPLIED_AT,
        }),
    );

  /** The generation was handed a change it has not applied yet. */
  const seedPending = async (
    generation: FlipGeneration,
    n: number,
    epoch: number,
  ) =>
    await runInTransaction(
      async (tx) =>
        await tx
          .update(corpusIndexProjectionStates)
          .set({
            desiredEpoch: BigInt(epoch),
            desiredFingerprint: fingerprint(epoch),
          })
          .where(
            and(
              eq(corpusIndexProjectionStates.generation, generation),
              eq(corpusIndexProjectionStates.entityId, flipEntityId(n)),
            ),
          ),
    );

  /** v7 serves, v10 builds; both show decisions 1-3, every route proven and seeded. */
  const readyPair = async (excludedGroup?: string) => {
    await register(FLIP_V7, "serving");
    await register(FLIP_V10, "building");
    for (const generation of [FLIP_V7, FLIP_V10] as const) {
      for (const n of [1, 2, 3]) {
        // db-await-in-loop: fixture rows, in order
        await seedShown(generation, n);
      }
      // db-await-in-loop: fixture steps, in order
      await attestGroups(generation, excludedGroup);
      // db-await-in-loop: fixture steps, in order
      await proveRoutes(generation);
      // db-await-in-loop: fixture steps, in order
      await seedRoutes(generation);
    }
  };

  /** Remove the fixture's canonical decisions, for a suite that keeps its rows. */
  const removeCanonical = async () =>
    await runInTransaction(async (tx) => {
      await tx
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, FIXTURE_SOURCE));
      await tx
        .delete(caseLawSources)
        .where(eq(caseLawSources.id, FIXTURE_SOURCE));
    });

  /** The engine loses a decision's documents, as a lost split would. */
  const loseRevision = (generation: FlipGeneration, n: number, epoch = 1) => {
    engine.delete(revisionId(generation, n, epoch));
  };

  const reset = () => {
    engine.clear();
    lost.clear();
    incarnations.clear();
  };

  return {
    engineClient,
    lost,
    incarnations,
    reset,
    removeCanonical,
    register,
    attestGroups,
    proveRoute,
    proveRoutes,
    ageProofs,
    seedRoutes,
    applySeeded,
    seedShown,
    seedErased,
    seedPending,
    readyPair,
    loseRevision,
  };
};
