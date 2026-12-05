/**
 * A decision may store more identifiers than a projection shows. Every
 * projection reader loads up to the stored cap, derives its input from the
 * first identifiers in canonical order plus a count of the rest, and refuses
 * only a decision past the stored cap.
 */
import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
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
  ensureCorpusProjectionDesiredStateTx,
  lockActiveCorpusProjectionSourceByIdTx,
  reconcileCorpusProjectionDesiredStatesTx,
  synchronizeLockedCaseLawProjectionBatchTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { readReservedCorpusProjectionMaterialsTx } from "@/api/lib/legal-search/corpus-index-projection-materials";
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
const GENERATION = "case_law_v7";
const LONG_CASE_NUMBER_COUNT = 356;
const caseNumberAt = (index: number) => `12-${String(9000 - index)}(CON)`;
const PRIMARY_CASE_NUMBER = caseNumberAt(LONG_CASE_NUMBER_COUNT - 1);
const subject = { family: "case_law", entityId: DECISION_ID } as const;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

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

const synchronizeBatch = async () =>
  await runInTransaction(async (tx) => {
    const lock =
      (await lockActiveCorpusProjectionSourceByIdTx(tx, {
        family: "case_law",
        sourceId: SOURCE_ID,
      })) ?? panic("No active case-law projection");
    await synchronizeLockedCaseLawProjectionBatchTx(tx, {
      lock,
      sourceId: SOURCE_ID,
      decisionIds: [DECISION_ID],
    });
  });

const reconcileBatch = async () =>
  await runInTransaction(
    async (tx) => await reconcileCorpusProjectionDesiredStatesTx(tx, [subject]),
  );

const fingerprint = async () =>
  (
    await db
      .select({ fingerprint: corpusIndexProjectionStates.desiredFingerprint })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID))
  ).at(0)?.fingerprint ?? panic("No desired state");

const readMaterial = async () => {
  const state =
    (
      await db
        .select()
        .from(corpusIndexProjectionStates)
        .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID))
    ).at(0) ?? panic("No desired state");
  const leaseExpiresAt = new Date("2100-01-01T00:00:00.000Z");
  const lease = {
    intentId: INTENT_ID,
    family: "case_law",
    generation: GENERATION,
    entityId: DECISION_ID,
    epoch: state.desiredEpoch,
    fingerprint: state.desiredFingerprint ?? panic("No upsert"),
    indexId: state.desiredIndexId ?? panic("No index"),
  } as const;
  const { intentId, ...intent } = lease;
  await db.insert(corpusIndexProjectionIntents).values({
    ...intent,
    id: intentId,
    status: "reserved",
    leaseToken: LEASE_TOKEN,
    leaseExpiresAt,
  });
  const materials = await runInTransaction(
    async (tx) =>
      await readReservedCorpusProjectionMaterialsTx(tx, {
        leases: [
          {
            ...lease,
            leaseToken: LEASE_TOKEN,
            leaseExpiresAt,
            appendRequestCap: 512,
          },
        ],
      }),
  );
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

test("a decision at the stored cap projects; one past it is refused by every reader", async () => {
  await storeCaseNumbers(DECISION_IDENTIFIER_STORED_MAX_COUNT);
  await bootstrap();
  expect((await readMaterial()).identifiersOmitted).toBe(
    DECISION_IDENTIFIER_STORED_MAX_COUNT - DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  );

  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: DECISION_ID,
    type: "case-number",
    value: "12-1(CON)",
    normalizedValue: "12-1(con)",
  });
  expect(await rejectionOf(ensure())).toMatchObject({
    message: expect.stringContaining(
      `exceeds ${String(DECISION_IDENTIFIER_STORED_MAX_COUNT)} identifiers`,
    ),
  });
  expect(await rejectionOf(synchronizeBatch())).toMatchObject({
    message: expect.stringContaining("identifier limit exceeded"),
  });
  expect(await rejectionOf(reconcileBatch())).toMatchObject({
    message: expect.stringContaining(
      `exceeds ${String(DECISION_IDENTIFIER_STORED_MAX_COUNT)} identifiers`,
    ),
  });
  await db.delete(corpusIndexProjectionIntents).where(sql`true`);
  expect(await rejectionOf(readMaterial())).toMatchObject({
    message: expect.stringContaining(
      `exceeds ${String(DECISION_IDENTIFIER_STORED_MAX_COUNT)} per decision`,
    ),
  });

  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  expect(await rejectionOf(bootstrap())).toMatchObject({
    message: expect.stringContaining(
      `exceeds ${String(DECISION_IDENTIFIER_STORED_MAX_COUNT)} per decision`,
    ),
  });
});
