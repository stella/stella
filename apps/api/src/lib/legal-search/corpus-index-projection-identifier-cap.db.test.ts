/**
 * A decision may store more identifiers than a projection shows. Every
 * projection reader loads up to the stored cap, derives its input from the
 * first identifiers in canonical order plus a count of the rest, and refuses
 * only a decision past the stored cap, and that decision alone.
 */
import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
} from "@stll/legal-ast/decision-identifier";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawRankingSignalChanges,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { bootstrapCorpusProjectionDesiredStateBatchTx } from "@/api/lib/legal-search/corpus-index-projection-bootstrap";
import {
  CorpusIndexProjectionSubjectInvalidError,
  ensureCorpusProjectionDesiredStateTx,
  lockActiveCorpusProjectionSourceByIdTx,
  lockActiveCorpusProjectionSourceTx,
  reconcileCorpusProjectionDesiredStatesTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
  synchronizeRetiredCaseLawProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { readReservedCorpusProjectionMaterialsTx } from "@/api/lib/legal-search/corpus-index-projection-materials";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000801",
);
const DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-000000000802",
);
const INTENT_ID = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000803",
);
const LEASE_TOKEN = "0198e331-e578-7000-8000-000000000804";
/** A batch mate with a few identifiers, read beside the decision under test. */
const MATE_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-000000000805",
);
const MATE_INTENT_ID = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000806",
);
const INTENT_IDS = new Map([
  [DECISION_ID, INTENT_ID],
  [MATE_ID, MATE_INTENT_ID],
]);
const GENERATION = "case_law_v7";
const LONG_CASE_NUMBER_COUNT = 356;
const caseNumberAt = (index: number) => `12-${String(9000 - index)}(CON)`;
const PRIMARY_CASE_NUMBER = caseNumberAt(LONG_CASE_NUMBER_COUNT - 1);
const subject = { family: "case_law", entityId: DECISION_ID } as const;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const storeMateCaseNumbers = async (values: readonly string[]) => {
  await db.insert(caseLawDecisionIdentifiers).values(
    values.map((value) => ({
      decisionId: MATE_ID,
      type: "case-number" as const,
      value,
      normalizedValue: value.toLowerCase(),
    })),
  );
};

const runInTransaction = async <T>(work: (tx: Transaction) => Promise<T>) =>
  await db.transaction(async (tx) => await work(asTestRaw<Transaction>(tx)));

const reset = async (): Promise<void> => {
  await db.delete(corpusIndexProjectionIntents).where(sql`true`);
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "projection-identifier-cap",
    name: "Projection identifier cap",
  });
  await db.insert(caseLawDecisions).values({
    id: DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: PRIMARY_CASE_NUMBER,
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    decisionDate: "2020-01-01",
    contentHash: "a".repeat(64),
    textS3Key: "case-law/projection-identifier-cap.txt",
  });
  await db.insert(caseLawDecisions).values({
    id: MATE_ID,
    sourceId: SOURCE_ID,
    caseNumber: "13-1(CON)",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    decisionDate: "2020-01-02",
    contentHash: "b".repeat(64),
    textS3Key: "case-law/projection-identifier-cap-mate.txt",
  });
  await storeMateCaseNumbers(["13-1(CON)", "13-2(CON)"]);
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS[GENERATION],
    ),
    status: "building",
  });
  await db.delete(caseLawRankingSignalChanges).where(sql`true`);
};

/** Stores `count` case numbers, in an order other than the canonical one. */
const storeCaseNumbers = async (count: number): Promise<void> => {
  await db.insert(caseLawDecisionIdentifiers).values(
    Array.from({ length: count }, (_, index) => {
      const value = caseNumberAt(index);
      return {
        decisionId: DECISION_ID,
        type: "case-number" as const,
        value,
        normalizedValue: value.toLowerCase(),
      };
    }),
  );
};

// timeout: builds the PGlite schema from every migration.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
}, 120_000);

beforeEach(reset);

afterAll(async () => {
  await client.close();
});

const bootstrap = async () =>
  await runInTransaction(
    async (tx) =>
      await bootstrapCorpusProjectionDesiredStateBatchTx(tx, {
        family: "case_law",
        generation: GENERATION,
        limit: 10,
      }),
  );

const ensure = async () =>
  await runInTransaction(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(tx, subject, GENERATION),
  );

type DecisionId = typeof DECISION_ID;

const synchronizeBatch = async (
  decisionIds: readonly DecisionId[] = [DECISION_ID],
) =>
  await runInTransaction(async (tx) => {
    const lock =
      (await lockActiveCorpusProjectionSourceByIdTx(tx, {
        family: "case_law",
        sourceId: SOURCE_ID,
      })) ?? panic("No active case-law projection");
    return await synchronizeLockedCaseLawProjectionBatchTx(tx, {
      lock,
      sourceId: SOURCE_ID,
      decisionIds: [...decisionIds],
    });
  });

const reconcileBatch = async (
  decisionIds: readonly DecisionId[] = [DECISION_ID],
) =>
  await runInTransaction(
    async (tx) =>
      await reconcileCorpusProjectionDesiredStatesTx(
        tx,
        decisionIds.map((entityId) => ({ family: "case_law", entityId })),
      ),
  );

const stateOf = async (entityId: DecisionId) =>
  (
    await db
      .select()
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, entityId))
  ).at(0) ?? panic("No desired state");

const fingerprint = async (entityId: DecisionId = DECISION_ID) =>
  (await stateOf(entityId)).desiredFingerprint;

const workOf = async (entityId: DecisionId) => {
  const state = await stateOf(entityId);
  return { workStatus: state.workStatus, kind: state.lastFailureKind };
};

const readMaterials = async (
  decisionIds: readonly DecisionId[] = [DECISION_ID],
) => {
  const leaseExpiresAt = new Date("2100-01-01T00:00:00.000Z");
  const states = new Map(
    (
      await db
        .select()
        .from(corpusIndexProjectionStates)
        .where(inArray(corpusIndexProjectionStates.entityId, [...decisionIds]))
    ).map((state) => [state.entityId, state]),
  );
  const leases = decisionIds.map((entityId) => {
    const state = states.get(entityId) ?? panic("No desired state");
    return {
      intentId: INTENT_IDS.get(entityId) ?? panic("No intent id"),
      family: "case_law",
      generation: GENERATION,
      entityId,
      epoch: state.desiredEpoch,
      fingerprint: state.desiredFingerprint ?? panic("No upsert"),
      indexId: state.desiredIndexId ?? panic("No index"),
      leaseToken: LEASE_TOKEN,
      leaseExpiresAt,
      appendRequestCap: 512,
    } as const;
  });
  await db.insert(corpusIndexProjectionIntents).values(
    leases.map((lease) => ({
      id: lease.intentId,
      family: lease.family,
      generation: lease.generation,
      entityId: lease.entityId,
      epoch: lease.epoch,
      fingerprint: lease.fingerprint,
      indexId: lease.indexId,
      status: "reserved" as const,
      leaseToken: lease.leaseToken,
      leaseExpiresAt: lease.leaseExpiresAt,
    })),
  );
  return await runInTransaction(
    async (tx) => await readReservedCorpusProjectionMaterialsTx(tx, { leases }),
  );
};

const readMaterial = async () => {
  const materials = await readMaterials();
  expect(materials.rejected).toEqual([]);
  const material = materials.ready.at(0);
  return material?.family === "case_law"
    ? material.input
    : panic("No case-law material");
};

test("every projection reader shows the first identifiers of a long list and counts the rest", async () => {
  await storeCaseNumbers(LONG_CASE_NUMBER_COUNT);

  await bootstrap();
  const bootstrapped = await fingerprint();
  await ensure();
  await synchronizeBatch();
  await reconcileBatch();
  // Every reader derived the same input, so nothing moved.
  expect(await fingerprint()).toBe(bootstrapped);

  const input = await readMaterial();
  expect(input.identifiers).toHaveLength(DECISION_IDENTIFIER_SHOWN_MAX_COUNT);
  expect(input.identifiers.at(0)).toEqual({
    type: "case-number",
    value: PRIMARY_CASE_NUMBER,
  });
  expect(input.identifiersOmitted).toBe(
    LONG_CASE_NUMBER_COUNT - DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  );

  // A hidden identifier added re-projects the decision.
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: DECISION_ID,
    type: "case-number",
    value: "12-9999(CON)",
    normalizedValue: "12-9999(con)",
  });
  await synchronizeBatch();
  expect(await fingerprint()).not.toBe(bootstrapped);
});

test("a decision at the stored cap projects; every reader quarantines one past it and proceeds with its batch mates", async () => {
  const both = [DECISION_ID, MATE_ID] as const;
  await storeCaseNumbers(DECISION_IDENTIFIER_STORED_MAX_COUNT);
  await bootstrap();
  const atCap = await readMaterials(both);
  expect(atCap.rejected).toEqual([]);
  expect(
    atCap.ready.map((material) =>
      material.family === "case_law"
        ? [material.lease.entityId, material.input.identifiersOmitted]
        : panic("No case-law material"),
    ),
  ).toEqual([
    [
      DECISION_ID,
      DECISION_IDENTIFIER_STORED_MAX_COUNT -
        DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
    ],
    [MATE_ID, 0],
  ]);
  await db.delete(corpusIndexProjectionIntents).where(sql`true`);

  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: DECISION_ID,
    type: "case-number",
    value: "12-1(CON)",
    normalizedValue: "12-1(con)",
  });
  const overCap = {
    code: "identifier_count_exceeded",
    reason: `decision ${DECISION_ID} has more than ${String(DECISION_IDENTIFIER_STORED_MAX_COUNT)} identifiers`,
  } as const;
  const quarantined = {
    workStatus: "blocked",
    kind: "canonical_invalid",
  } as const;

  // A single-subject writer has no batch mates: it refuses the decision
  // with a typed error, not a panic.
  const refused = await rejectionOf(ensure());
  expect(refused).toBeInstanceOf(CorpusIndexProjectionSubjectInvalidError);
  expect(refused).toMatchObject({ subject, invalid: overCap });

  // A batch repair reports the decision on its own and reconciles its mate.
  const repaired = await reconcileBatch(both);
  expect(repaired.get(DECISION_ID)).toEqual({
    type: "invalid",
    invalid: overCap,
  });
  expect(repaired.get(MATE_ID)).toMatchObject({
    type: "reconciled",
    outcome: { changed: false },
  });

  // The material read refuses only the decision's lease, as
  // canonical_invalid, and reads its mate's.
  const read = await readMaterials(both);
  expect(read.rejected).toMatchObject([
    {
      lease: { entityId: DECISION_ID },
      status: "canonical_invalid",
      ...overCap,
    },
  ]);
  expect(read.ready.map(({ lease }) => lease.entityId)).toEqual([MATE_ID]);
  await db.delete(corpusIndexProjectionIntents).where(sql`true`);

  // A source batch quarantines the decision and writes its mate's change.
  const mateBefore = await fingerprint(MATE_ID);
  await storeMateCaseNumbers(["13-3(CON)"]);
  expect(await synchronizeBatch(both)).toEqual({ quarantined: 1 });
  expect(await workOf(DECISION_ID)).toEqual(quarantined);
  expect(await workOf(MATE_ID)).toEqual({ workStatus: "eligible", kind: null });
  expect(await fingerprint(MATE_ID)).not.toBe(mateBefore);
  // Quarantined already: a second batch leaves its record as it is.
  expect(await synchronizeBatch(both)).toEqual({ quarantined: 0 });

  // The bootstrap seeds both, the decision quarantined at once.
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  expect(await bootstrap()).toMatchObject({
    status: "advanced",
    seededCount: 2,
    entityIds: [...both],
  });
  expect(await workOf(DECISION_ID)).toEqual(quarantined);
  expect(await workOf(MATE_ID)).toEqual({ workStatus: "eligible", kind: null });
});

test("a decision past the cap that owes an erasure is erased on every path, quarantined first or not", async () => {
  const both = [DECISION_ID, MATE_ID] as const;
  await storeCaseNumbers(DECISION_IDENTIFIER_STORED_MAX_COUNT + 1);
  const setContentHash = async (contentHash: string | null) => {
    await db
      .update(caseLawDecisions)
      .set({ contentHash })
      .where(eq(caseLawDecisions.id, DECISION_ID));
  };
  /** Quarantined by its seed, then emptied, as a canonical write leaves it. */
  const quarantinedThenEmptied = async () => {
    await db.delete(corpusIndexProjectionStates).where(sql`true`);
    await setContentHash("a".repeat(64));
    await bootstrap();
    expect(await workOf(DECISION_ID)).toEqual({
      workStatus: "blocked",
      kind: "canonical_invalid",
    });
    await setContentHash(null);
  };
  /** Owed the erasure, and returned to the queue as erase work. */
  const expectErased = async () => {
    expect(await stateOf(DECISION_ID)).toMatchObject({
      desiredAction: "erase",
      desiredFingerprint: null,
      desiredIndexId: null,
      lastFailureKind: null,
      lastFailureMessage: null,
    });
    expect((await workOf(DECISION_ID)).workStatus).not.toBe("blocked");
  };

  // The bootstrap seeds an emptied decision as an erasure, not quarantined.
  await setContentHash(null);
  expect(await bootstrap()).toMatchObject({ seededCount: 2 });
  await expectErased();

  // The single-subject canonical writer.
  await quarantinedThenEmptied();
  await runInTransaction(async (tx) => {
    const lock =
      (await lockActiveCorpusProjectionSourceTx(tx, subject)) ??
      panic("No active case-law projection");
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock,
      subject,
    });
  });
  await expectErased();

  // A source batch, as the ranking-signal drain derives one.
  await quarantinedThenEmptied();
  expect(await synchronizeBatch(both)).toEqual({ quarantined: 0 });
  await expectErased();

  // A batch repair, as settlement re-derives one.
  await quarantinedThenEmptied();
  expect((await reconcileBatch(both)).get(DECISION_ID)).toMatchObject({
    type: "reconciled",
    outcome: { changed: true },
  });
  await expectErased();

  // Retiring the decision, its content kept.
  await quarantinedThenEmptied();
  await setContentHash("a".repeat(64));
  await runInTransaction(async (tx) => {
    const lock =
      (await lockActiveCorpusProjectionSourceTx(tx, subject)) ??
      panic("No active case-law projection");
    await synchronizeRetiredCaseLawProjectionDesiredStateTx(tx, {
      lock,
      subject,
    });
  });
  await expectErased();
});
