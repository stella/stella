import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { CorpusIndexGenerationUnknownError } from "@/api/lib/legal-search/corpus-index-projected-generations";
import {
  advanceCorpusProjectionDesiredStateTx,
  ensureCorpusProjectionDesiredStateTx,
  lockActiveCorpusProjectionSourceByIdTx,
  reconcileCorpusProjectionDesiredStateTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
  synchronizeRetiredCaseLawProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { advanceCorpusProjectionErasuresTx } from "@/api/lib/legal-search/corpus-index-projection-erasure-store";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";
import { installCorpusProjectionCanonicalEpochGuard } from "@/api/tests/helpers/corpus-projection-canonical-epoch-guard";
import { CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const CASE_LAW_SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000101",
);
const CASE_LAW_DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-000000000102",
);
const LEGISLATION_SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000000103",
);
const LEGISLATION_DOCUMENT_ID = toSafeId<"legislationDocument">(
  "0198e331-e578-7000-8000-000000000104",
);

const statements: string[] = [];

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  client = await createTestPglite();
  await installCorpusProjectionCanonicalEpochGuard(client);
  db = drizzle({
    client,
    logger: {
      logQuery: (query) => {
        statements.push(query);
      },
    },
  });
});

beforeEach(async () => {
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  await db.delete(corpusIndexProjectionIntents).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(legislationDocuments).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.delete(legislationSources).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);

  await db.insert(caseLawSources).values({
    id: CASE_LAW_SOURCE_ID,
    adapterKey: "projection-desired-state",
    name: "Projection desired state",
  });
  await db.insert(caseLawDecisions).values({
    id: CASE_LAW_DECISION_ID,
    sourceId: CASE_LAW_SOURCE_ID,
    caseNumber: "4 As 3/2008",
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    contentHash: "a".repeat(64),
  });
  await db.insert(legislationSources).values({
    id: LEGISLATION_SOURCE_ID,
    adapterKey: "projection-desired-state",
    name: "Projection desired state",
  });
  await db.insert(legislationDocuments).values({
    id: LEGISLATION_DOCUMENT_ID,
    sourceId: LEGISLATION_SOURCE_ID,
    eli: "eli/cz/sb/2012/89",
    title: "Občanský zákoník",
    country: "CZE",
    language: "cs",
    contentHash: "b".repeat(64),
  });
  await db.insert(corpusIndexGenerations).values([
    {
      family: "case_law",
      generation: "case_law_v5",
      cluster: "q09",
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS.case_law_v5,
      ),
      status: "building",
    },
    {
      family: "legislation",
      generation: "legislation_v2",
      cluster: "q09",
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS.legislation_v2,
      ),
      status: "building",
    },
  ]);
});

afterAll(async () => {
  await client.close();
});

test("generation bootstrap is idempotent and does not advance another generation", async () => {
  const subject = {
    family: "case_law",
    entityId: CASE_LAW_DECISION_ID,
  } as const;
  const first = await db.transaction(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(
        asTestRaw<Transaction>(tx),
        subject,
        "case_law_v5",
      ),
  );
  const second = await db.transaction(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(
        asTestRaw<Transaction>(tx),
        subject,
        "case_law_v5",
      ),
  );

  expect(first).toEqual({ created: true, epoch: 1n });
  expect(second).toEqual({ created: false, epoch: 1n });
  expect(
    await db
      .select({ epoch: caseLawDecisions.projectionEpoch })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, CASE_LAW_DECISION_ID)),
  ).toEqual([{ epoch: 1n }]);
});

test("one canonical mutation advances every active family generation once", async () => {
  const subject = {
    family: "case_law",
    entityId: CASE_LAW_DECISION_ID,
  } as const;
  const first = await db.transaction(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(
        asTestRaw<Transaction>(tx),
        subject,
        "case_law_v5",
      ),
  );
  const before = await db
    .select({ fingerprint: corpusIndexProjectionStates.desiredFingerprint })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, CASE_LAW_DECISION_ID));
  await db
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: "blocked",
      failureAttempts: 1,
      lastFailureKind: "revision_too_large",
      lastFailureMessage: "projection revision exceeds the safety ceiling",
    })
    .where(eq(corpusIndexProjectionStates.entityId, CASE_LAW_DECISION_ID));

  const advanced = await db.transaction(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ court: "Ústavní soud" })
      .where(eq(caseLawDecisions.id, CASE_LAW_DECISION_ID));
    return await advanceCorpusProjectionDesiredStateTx(
      asTestRaw<Transaction>(tx),
      subject,
    );
  });
  const after = await db
    .select({
      epoch: corpusIndexProjectionStates.desiredEpoch,
      fingerprint: corpusIndexProjectionStates.desiredFingerprint,
      indexId: corpusIndexProjectionStates.desiredIndexId,
      workStatus: corpusIndexProjectionStates.workStatus,
      retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, CASE_LAW_DECISION_ID));

  expect(first.epoch).toBe(1n);
  expect(advanced).toEqual({ epoch: 2n, generationCount: 1 });
  expect(after).toMatchObject([
    {
      epoch: 2n,
      indexId: "case_law_v5_cs_sk",
      workStatus: "eligible",
      retryNotBefore: null,
      failureAttempts: 0,
      lastFailureKind: null,
    },
  ]);
  expect(after.at(0)?.fingerprint).not.toBe(before.at(0)?.fingerprint);
});

test("a desired state written at any epoch but the canonical one is refused by the suite's guard", async () => {
  // Every writer in this suite (and in the bootstrap, desired-epoch and
  // ranking-signal suites) runs under the write-time guard; this shows the
  // guard bites, so its silence there means something.
  const subject = {
    family: "case_law",
    entityId: CASE_LAW_DECISION_ID,
  } as const;
  await db.transaction(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(
        asTestRaw<Transaction>(tx),
        subject,
        "case_law_v5",
      ),
  );
  const ahead = async () =>
    await db
      .update(corpusIndexProjectionStates)
      .set({
        desiredEpoch: sql`${corpusIndexProjectionStates.desiredEpoch} + 1`,
      })
      .where(eq(corpusIndexProjectionStates.entityId, CASE_LAW_DECISION_ID));
  const refusal = await ahead().then(
    () => null,
    (error: unknown) => error,
  );
  // The driver wraps the database error; the guard's message is its cause.
  expect(String(refusal instanceof Error ? refusal.cause : refusal)).toContain(
    "is not the canonical projection epoch",
  );
});

test("every active generation's desired epoch is a reading of the one canonical projection epoch", async () => {
  // The flip parity read compares two generations' applied epochs
  // (`corpus-index-flip-parity.ts`): sound only while no generation numbers
  // epochs of its own. A writer that bumps one generation by itself fails here.
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: "case_law_v7",
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v7,
    ),
    status: "building",
  });
  const subject = {
    family: "case_law",
    entityId: CASE_LAW_DECISION_ID,
  } as const;
  for (const generation of ["case_law_v5", "case_law_v7"] as const) {
    // db-await-in-loop: two generations, each seeded the way bootstrap seeds it
    await db.transaction(
      async (tx) =>
        await ensureCorpusProjectionDesiredStateTx(
          asTestRaw<Transaction>(tx),
          subject,
          generation,
        ),
    );
  }
  const epochsAgree = async () => {
    const [decision] = await db
      .select({ epoch: caseLawDecisions.projectionEpoch })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, CASE_LAW_DECISION_ID));
    const desired = await db
      .select({
        generation: corpusIndexProjectionStates.generation,
        epoch: corpusIndexProjectionStates.desiredEpoch,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, CASE_LAW_DECISION_ID))
      .orderBy(corpusIndexProjectionStates.generation);
    return {
      canonical: decision?.epoch ?? panic("The decision has no epoch"),
      desired,
    };
  };
  const seeded = await epochsAgree();
  expect(seeded.desired).toEqual([
    { generation: "case_law_v5", epoch: seeded.canonical },
    { generation: "case_law_v7", epoch: seeded.canonical },
  ]);

  await db.transaction(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ court: "Ústavní soud" })
      .where(eq(caseLawDecisions.id, CASE_LAW_DECISION_ID));
    await advanceCorpusProjectionDesiredStateTx(
      asTestRaw<Transaction>(tx),
      subject,
    );
  });
  const advanced = await epochsAgree();
  expect(advanced.canonical).not.toBe(seeded.canonical);
  expect(advanced.desired).toEqual([
    { generation: "case_law_v5", epoch: advanced.canonical },
    { generation: "case_law_v7", epoch: advanced.canonical },
  ]);
});

test("redistribution revocation becomes an erase desired state", async () => {
  const subject = {
    family: "legislation",
    entityId: LEGISLATION_DOCUMENT_ID,
  } as const;
  await db.transaction(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(
        asTestRaw<Transaction>(tx),
        subject,
        "legislation_v2",
      ),
  );
  await db.transaction(async (tx) => {
    await tx
      .update(legislationSources)
      .set({
        descriptor: {
          license: "restricted",
          attribution: null,
          allowsRedistribution: false,
          allowsDerivedAi: false,
        },
      })
      .where(eq(legislationSources.id, LEGISLATION_SOURCE_ID));
    await advanceCorpusProjectionDesiredStateTx(
      asTestRaw<Transaction>(tx),
      subject,
    );
  });

  expect(
    await db
      .select({
        action: corpusIndexProjectionStates.desiredAction,
        epoch: corpusIndexProjectionStates.desiredEpoch,
        fingerprint: corpusIndexProjectionStates.desiredFingerprint,
        indexId: corpusIndexProjectionStates.desiredIndexId,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, LEGISLATION_DOCUMENT_ID)),
  ).toEqual([{ action: "erase", epoch: 2n, fingerprint: null, indexId: null }]);
});

const TAKEDOWNS = [
  [
    "a redaction",
    { redactedAt: new Date("2026-08-25T00:00:00.000Z"), contentHash: null },
  ],
  ["a withdrawal", { contentHash: null }],
] as const;

test.each(TAKEDOWNS)(
  "%s hides a served decision at once, and the erasure claim stops naming its copy",
  async (_takedown, change) => {
    const subject = {
      family: "case_law",
      entityId: CASE_LAW_DECISION_ID,
    } as const;
    await db.transaction(
      async (tx) =>
        await ensureCorpusProjectionDesiredStateTx(
          asTestRaw<Transaction>(tx),
          subject,
          "case_law_v5",
        ),
    );
    const desired =
      (
        await db
          .select({
            epoch: corpusIndexProjectionStates.desiredEpoch,
            fingerprint: corpusIndexProjectionStates.desiredFingerprint,
            indexId: corpusIndexProjectionStates.desiredIndexId,
          })
          .from(corpusIndexProjectionStates)
          .where(eq(corpusIndexProjectionStates.entityId, CASE_LAW_DECISION_ID))
      ).at(0) ?? panic("Expected a desired state");
    if (desired.fingerprint === null || desired.indexId === null) {
      panic("Expected an upsert desired state");
    }
    const revision = toSafeId<"corpusIndexProjectionIntent">(
      "0198e331-e578-7000-8000-000000000105",
    );
    const appliedAt = new Date("2026-08-24T00:00:00.000Z");
    await db.insert(corpusIndexProjectionIntents).values({
      id: revision,
      family: "case_law",
      generation: "case_law_v5",
      entityId: CASE_LAW_DECISION_ID,
      epoch: desired.epoch,
      fingerprint: desired.fingerprint,
      indexId: desired.indexId,
      status: "applied",
      appendStartedAt: appliedAt,
      appendCommittedAt: appliedAt,
      expectedDocumentCount: 1,
      appliedAt,
    });
    await db
      .update(corpusIndexProjectionStates)
      .set({
        appliedAction: "upsert",
        appliedEpoch: desired.epoch,
        appliedRevision: revision,
        appliedFingerprint: desired.fingerprint,
        appliedIndexId: desired.indexId,
        appliedAt,
      })
      .where(eq(corpusIndexProjectionStates.entityId, CASE_LAW_DECISION_ID));

    await db.transaction(async (tx) => {
      await tx
        .update(caseLawDecisions)
        .set(change)
        .where(eq(caseLawDecisions.id, CASE_LAW_DECISION_ID));
      await advanceCorpusProjectionDesiredStateTx(
        asTestRaw<Transaction>(tx),
        subject,
      );
    });
    const served = async () =>
      (
        await db
          .select({
            desiredAction: corpusIndexProjectionStates.desiredAction,
            appliedRevision: corpusIndexProjectionStates.appliedRevision,
          })
          .from(corpusIndexProjectionStates)
          .where(eq(corpusIndexProjectionStates.entityId, CASE_LAW_DECISION_ID))
      ).at(0);
    // Readers accept only a state that desires an upsert: hidden from here on.
    expect(await served()).toEqual({
      desiredAction: "erase",
      appliedRevision: revision,
    });

    await db.transaction(
      async (tx) =>
        await advanceCorpusProjectionErasuresTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: "case_law_v5",
          limit: 8,
        }),
    );
    expect(await served()).toEqual({
      desiredAction: "erase",
      appliedRevision: null,
    });
    expect(
      await db
        .select({ status: corpusIndexProjectionIntents.status })
        .from(corpusIndexProjectionIntents)
        .where(eq(corpusIndexProjectionIntents.id, revision)),
    ).toEqual([{ status: "cleanup_pending" }]);
  },
);

test("bounded reconciliation repairs drift once and then reaches a fixed point", async () => {
  const subject = {
    family: "legislation",
    entityId: LEGISLATION_DOCUMENT_ID,
  } as const;
  await db.transaction(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(
        asTestRaw<Transaction>(tx),
        subject,
        "legislation_v2",
      ),
  );
  await db
    .update(legislationDocuments)
    .set({ title: "Nový občanský zákoník" })
    .where(eq(legislationDocuments.id, LEGISLATION_DOCUMENT_ID));

  const repaired = (
    await db.transaction(
      async (tx) =>
        await reconcileCorpusProjectionDesiredStateTx(
          asTestRaw<Transaction>(tx),
          subject,
        ),
    )
  ).unwrap();
  const fixedPoint = (
    await db.transaction(
      async (tx) =>
        await reconcileCorpusProjectionDesiredStateTx(
          asTestRaw<Transaction>(tx),
          subject,
        ),
    )
  ).unwrap();

  expect(repaired).toEqual({
    epoch: 2n,
    changed: true,
    generationCount: 1,
    servedCopies: [],
  });
  expect(fixedPoint).toEqual({
    epoch: 2n,
    changed: false,
    generationCount: 1,
    servedCopies: [],
  });
});

test("a retiring generation is told to erase but never to take new content", async () => {
  const subject = {
    family: "case_law",
    entityId: CASE_LAW_DECISION_ID,
  } as const;
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: "case_law_v6",
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v6,
    ),
    status: "building",
  });
  await db.transaction(async (tx) => {
    await ensureCorpusProjectionDesiredStateTx(
      asTestRaw<Transaction>(tx),
      subject,
      "case_law_v5",
    );
    await ensureCorpusProjectionDesiredStateTx(
      asTestRaw<Transaction>(tx),
      subject,
      "case_law_v6",
    );
  });
  await db
    .update(corpusIndexGenerations)
    .set({ status: "retiring" })
    .where(eq(corpusIndexGenerations.generation, "case_law_v6"));

  // A content change: the retiring generation is past taking it, so its
  // desired state stays where it was while the building one moves on.
  await db.transaction(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ contentHash: "c".repeat(64) })
      .where(eq(caseLawDecisions.id, CASE_LAW_DECISION_ID));
    await advanceCorpusProjectionDesiredStateTx(
      asTestRaw<Transaction>(tx),
      subject,
    );
  });

  expect(
    await db
      .select({
        generation: corpusIndexProjectionStates.generation,
        action: corpusIndexProjectionStates.desiredAction,
        epoch: corpusIndexProjectionStates.desiredEpoch,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, CASE_LAW_DECISION_ID))
      .orderBy(corpusIndexProjectionStates.generation),
  ).toEqual([
    { generation: "case_law_v5", action: "upsert", epoch: 2n },
    // Left at the epoch it was seeded with: nothing was sent to it.
    { generation: "case_law_v6", action: "upsert", epoch: 1n },
  ]);

  // An erasure: the retiring index still holds the text until it is deleted,
  // so this one has to reach it.
  await db.transaction(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ contentHash: null })
      .where(eq(caseLawDecisions.id, CASE_LAW_DECISION_ID));
    await advanceCorpusProjectionDesiredStateTx(
      asTestRaw<Transaction>(tx),
      subject,
    );
  });

  expect(
    await db
      .select({
        generation: corpusIndexProjectionStates.generation,
        action: corpusIndexProjectionStates.desiredAction,
        epoch: corpusIndexProjectionStates.desiredEpoch,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, CASE_LAW_DECISION_ID))
      .orderBy(corpusIndexProjectionStates.generation),
  ).toEqual([
    { generation: "case_law_v5", action: "erase", epoch: 3n },
    { generation: "case_law_v6", action: "erase", epoch: 3n },
  ]);
});

test("a court correction on a court-partitioned decision replaces its desired projection", async () => {
  const usaDecisionId = toSafeId<"caseLawDecision">(
    "0198e331-e578-7000-8000-000000000105",
  );
  // A decision that predates the generation; the reconcile below seeds it.
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING}, 'off', true)`,
    );
    await tx.insert(caseLawDecisions).values({
      id: usaDecisionId,
      sourceId: CASE_LAW_SOURCE_ID,
      caseNumber: "No. 19-1392",
      court: "Supreme Court of the United States",
      courtId: "scotus",
      country: "USA",
      language: "en",
      contentHash: "c".repeat(64),
    });
  });
  const subject = { family: "case_law", entityId: usaDecisionId } as const;
  const reconcile = async () =>
    (
      await db.transaction(
        async (tx) =>
          await reconcileCorpusProjectionDesiredStateTx(
            asTestRaw<Transaction>(tx),
            subject,
          ),
      )
    ).unwrap();
  const desired = async () =>
    await db
      .select({
        epoch: corpusIndexProjectionStates.desiredEpoch,
        fingerprint: corpusIndexProjectionStates.desiredFingerprint,
        indexId: corpusIndexProjectionStates.desiredIndexId,
        workStatus: corpusIndexProjectionStates.workStatus,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, usaDecisionId));

  await reconcile();
  const [before] = await desired();
  expect(before).toMatchObject({ epoch: 1n, indexId: "case_law_v5_usa" });
  await db
    .update(caseLawDecisions)
    .set({ court: "Court of Appeals for the First Circuit", courtId: "ca1" })
    .where(eq(caseLawDecisions.id, usaDecisionId));
  expect(await reconcile()).toEqual({
    epoch: 2n,
    changed: true,
    generationCount: 1,
    servedCopies: [],
  });
  const [after] = await desired();
  // Same index and a new fingerprint, eligible for append: the append path
  // replaces the applied revision rather than leaving it standing.
  expect(after).toMatchObject({
    epoch: 2n,
    indexId: "case_law_v5_usa",
    workStatus: "eligible",
  });
  expect(after?.fingerprint).not.toBe(before?.fingerprint);
  expect(await reconcile()).toMatchObject({ changed: false });
});

test("bounded reconciliation matches single-row repair and remains a fixed point", async () => {
  const synchronize = async () =>
    await db.transaction(async (raw) => {
      const tx = asTestRaw<Transaction>(raw);
      const lock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
        family: "case_law",
        sourceId: CASE_LAW_SOURCE_ID,
      });
      if (lock === null) {
        throw new Error("expected active projection lock");
      }
      await synchronizeLockedCaseLawProjectionBatchTx(tx, {
        lock,
        sourceId: CASE_LAW_SOURCE_ID,
        decisionIds: [CASE_LAW_DECISION_ID],
      });
    });
  await synchronize();
  const before = await db.select().from(corpusIndexProjectionStates);
  expect(before.length).toBeGreaterThan(0);
  await synchronize();
  expect(await db.select().from(corpusIndexProjectionStates)).toEqual(before);
  expect(
    (
      await db.transaction(
        async (tx) =>
          await reconcileCorpusProjectionDesiredStateTx(
            asTestRaw<Transaction>(tx),
            { family: "case_law", entityId: CASE_LAW_DECISION_ID },
          ),
      )
    ).unwrap(),
  ).toMatchObject({ changed: false, epoch: 1n });
  await db
    .update(caseLawDecisions)
    .set({ caseNumber: "5 As 8/2026" })
    .where(eq(caseLawDecisions.id, CASE_LAW_DECISION_ID));
  await synchronize();
  expect(
    (
      await db.transaction(
        async (tx) =>
          await reconcileCorpusProjectionDesiredStateTx(
            asTestRaw<Transaction>(tx),
            { family: "case_law", entityId: CASE_LAW_DECISION_ID },
          ),
      )
    ).unwrap(),
  ).toMatchObject({ changed: false, epoch: 2n });
});

test("projection repair statements stay constant from two to twenty decisions", async () => {
  // Decisions that predate the generation; the repair below seeds them.
  const decisions = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING}, 'off', true)`,
    );
    return await tx
      .insert(caseLawDecisions)
      .values(
        Array.from({ length: 20 }, (_, index) => ({
          sourceId: CASE_LAW_SOURCE_ID,
          caseNumber: `batch-${String(index)}`,
          court: "Nejvyšší správní soud",
          country: "CZE",
          language: "cs",
          contentHash: "c".repeat(64),
        })),
      )
      .returning({ id: caseLawDecisions.id });
  });
  const count = async (decisionIds: SafeId<"caseLawDecision">[]) => {
    statements.length = 0;
    await db.transaction(async (raw) => {
      const tx = asTestRaw<Transaction>(raw);
      const lock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
        family: "case_law",
        sourceId: CASE_LAW_SOURCE_ID,
      });
      if (lock === null) {
        throw new Error("expected active projection lock");
      }
      await synchronizeLockedCaseLawProjectionBatchTx(tx, {
        lock,
        sourceId: CASE_LAW_SOURCE_ID,
        decisionIds,
      });
    });
    return statements.length;
  };
  const small = await count(decisions.slice(0, 2).map(({ id }) => id));
  const large = await count(decisions.map(({ id }) => id));
  expect(small).toBeGreaterThan(0);
  expect(large).toBe(small);
});

/** A generation a newer release registered: this process has no manifest for it. */
const UNKNOWN_GENERATION = "case_law_v99";

const registerUnknownGeneration = async (
  executor: Pick<Transaction, "insert">,
  status: "building" | "serving" | "retiring" | "retired",
) => {
  await executor.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: UNKNOWN_GENERATION,
    cluster: "q09",
    manifestDigest: "f".repeat(64),
    status,
  });
};

const caseLawProjection = async () => ({
  decisions: await db
    .select()
    .from(caseLawDecisions)
    .orderBy(caseLawDecisions.id),
  states: await db
    .select()
    .from(corpusIndexProjectionStates)
    .orderBy(
      corpusIndexProjectionStates.generation,
      corpusIndexProjectionStates.entityId,
    ),
});

const refusalOf = async (work: (tx: Transaction) => Promise<unknown>) =>
  await db
    .transaction(async (raw) => await work(asTestRaw<Transaction>(raw)))
    .then(
      () => null,
      (error: unknown) => error,
    );

const seedKnownGeneration = async () =>
  await db.transaction(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(
        asTestRaw<Transaction>(tx),
        { family: "case_law", entityId: CASE_LAW_DECISION_ID },
        "case_law_v5",
      ),
  );

const changeCourt = async (tx: Transaction) => {
  await tx
    .update(caseLawDecisions)
    .set({ court: "Ústavní soud" })
    .where(eq(caseLawDecisions.id, CASE_LAW_DECISION_ID));
};

const caseLawLock = async (tx: Transaction) =>
  (await lockActiveCorpusProjectionSourceByIdTx(tx, {
    family: "case_law",
    sourceId: CASE_LAW_SOURCE_ID,
  })) ?? panic("expected an active projection lock");

const SUBJECT = { family: "case_law", entityId: CASE_LAW_DECISION_ID } as const;

// Every writer that resolves the set of generations a canonical change owes a
// projection. Each one meets the unknown generation after the source lock, so
// the refusal shown is the writer's own, not the lock's (in production a
// registration cannot land in between: it fences the source table).
const SET_WRITERS = {
  advance: async (tx: Transaction, appear: () => Promise<void>) => {
    await changeCourt(tx);
    await appear();
    await advanceCorpusProjectionDesiredStateTx(tx, SUBJECT);
  },
  reconcile: async (tx: Transaction, appear: () => Promise<void>) => {
    await changeCourt(tx);
    await appear();
    await reconcileCorpusProjectionDesiredStateTx(tx, SUBJECT);
  },
  "synchronize after a canonical write": async (
    tx: Transaction,
    appear: () => Promise<void>,
  ) => {
    const lock = await caseLawLock(tx);
    await changeCourt(tx);
    await appear();
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock,
      subject: SUBJECT,
    });
  },
  "retire a decision": async (tx: Transaction, appear: () => Promise<void>) => {
    const lock = await caseLawLock(tx);
    await appear();
    await synchronizeRetiredCaseLawProjectionDesiredStateTx(tx, {
      lock,
      subject: SUBJECT,
    });
  },
  "batch repair": async (tx: Transaction, appear: () => Promise<void>) => {
    const lock = await caseLawLock(tx);
    await changeCourt(tx);
    await appear();
    await synchronizeLockedCaseLawProjectionBatchTx(tx, {
      lock,
      sourceId: CASE_LAW_SOURCE_ID,
      decisionIds: [CASE_LAW_DECISION_ID],
    });
  },
  "source lock": async (tx: Transaction, appear: () => Promise<void>) => {
    await appear();
    await lockActiveCorpusProjectionSourceByIdTx(tx, {
      family: "case_law",
      sourceId: CASE_LAW_SOURCE_ID,
    });
    await changeCourt(tx);
  },
} as const satisfies Record<
  string,
  (tx: Transaction, appear: () => Promise<void>) => Promise<void>
>;

test.each(
  Object.entries(SET_WRITERS).flatMap(([writer, write]) =>
    (["building", "serving", "retiring"] as const).map(
      (status) => [writer, status, write] as const,
    ),
  ),
)(
  "%s refuses a %s generation this release has no manifest for, and nothing of its transaction commits",
  async (_writer, status, write) => {
    await seedKnownGeneration();
    const before = await caseLawProjection();

    const refusal = await refusalOf(
      async (tx) =>
        await write(
          tx,
          async () => await registerUnknownGeneration(tx, status),
        ),
    );

    expect(refusal).toBeInstanceOf(CorpusIndexGenerationUnknownError);
    expect(refusal).toMatchObject({
      family: "case_law",
      unknown: [{ generation: UNKNOWN_GENERATION, status }],
    });
    // Neither the canonical change nor any generation's state: a subset
    // projection never commits.
    expect(await caseLawProjection()).toEqual(before);
  },
);

test("a registry generation the process does not know refuses the canonical write even when it is the only active one", async () => {
  // Before, the known set was empty, so the writer found "nothing to
  // project" and the canonical row went in with no state anywhere.
  await db
    .update(corpusIndexGenerations)
    .set({ status: "retired" })
    .where(eq(corpusIndexGenerations.generation, "case_law_v5"));
  await db.transaction(
    async (raw) =>
      await registerUnknownGeneration(asTestRaw<Transaction>(raw), "building"),
  );
  const before = await caseLawProjection();

  const refusal = await refusalOf(async (tx) => {
    const lock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
      family: "case_law",
      sourceId: CASE_LAW_SOURCE_ID,
    });
    if (lock === null) {
      await changeCourt(tx);
    }
  });

  expect(refusal).toBeInstanceOf(CorpusIndexGenerationUnknownError);
  expect(await caseLawProjection()).toEqual(before);
});

test("a retired generation the process does not know is owed nothing and does not stop a writer", async () => {
  await seedKnownGeneration();
  await db.transaction(
    async (raw) =>
      await registerUnknownGeneration(asTestRaw<Transaction>(raw), "retired"),
  );

  const advanced = await db.transaction(async (raw) => {
    const tx = asTestRaw<Transaction>(raw);
    await changeCourt(tx);
    return await advanceCorpusProjectionDesiredStateTx(tx, SUBJECT);
  });

  expect(advanced).toEqual({ epoch: 2n, generationCount: 1 });
});
