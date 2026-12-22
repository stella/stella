import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { rejectionOf } from "@stll/property-testing/rejection";

import { corpusIndexGenerations } from "@/api/db/schema";
import { CORPUS_FAMILIES } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  beginCorpusIndexGenerationRebuildTx,
  completeCorpusIndexGenerationRebuildTx,
  type CorpusIndexGenerationTarget,
  CorpusServingGenerationAbsentError,
  lockCorpusIndexGenerationActivationTx,
  pendingLegislationOrphanErases,
  readServingCorpusIndexGenerationTx,
  registerCorpusIndexGenerationTx,
  setServingCorpusIndexGenerationTx,
} from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  corpusIndexManifestDigest,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { planLines } from "@/api/tests/helpers/explain-plan";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const CASE_LAW_TARGET = {
  family: "case_law",
  generation: "case_law_v6",
} as const;
/** What case law serves before it flips to `CASE_LAW_TARGET`. */
const CASE_LAW_PREVIOUS_TARGET = {
  family: "case_law",
  generation: "case_law_v5",
} as const;
const LEGISLATION_TARGET = {
  family: "legislation",
  generation: "legislation_v2",
} as const;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const register = async (target: CorpusIndexGenerationTarget) =>
  await db.transaction(
    async (tx) =>
      await registerCorpusIndexGenerationTx(testTransaction(tx), target),
  );

const setServing = async (target: CorpusIndexGenerationTarget) =>
  await db.transaction(
    async (tx) =>
      await setServingCorpusIndexGenerationTx(testTransaction(tx), target),
  );

const readServing = async (family: CorpusIndexGenerationTarget["family"]) =>
  await transactionScopedDb(db)(
    async (tx) => await readServingCorpusIndexGenerationTx(tx, family),
  );

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

const clearGenerations = async () => {
  await db
    .delete(corpusIndexGenerations)
    .where(inArray(corpusIndexGenerations.family, [...CORPUS_FAMILIES]));
};

beforeEach(clearGenerations);

afterAll(async () => {
  await client.close();
});

test("the ingestion role can fence every corpus source family", async () => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
    for (const family of CORPUS_FAMILIES) {
      await lockCorpusIndexGenerationActivationTx(testTransaction(tx), family);
    }
  });
});

test("generation registration is idempotent and manifest-derived", async () => {
  expect(await register(CASE_LAW_TARGET)).toEqual(
    requireCorpusIndexManifest(
      CASE_LAW_TARGET.family,
      CASE_LAW_TARGET.generation,
    ),
  );
  await register(CASE_LAW_TARGET);

  const rows = await db
    .select()
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, CASE_LAW_TARGET.family),
        eq(corpusIndexGenerations.generation, CASE_LAW_TARGET.generation),
      ),
    );
  expect(rows).toHaveLength(1);
  expect(rows.at(0)).toMatchObject({
    ...CASE_LAW_TARGET,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      requireCorpusIndexManifest(
        CASE_LAW_TARGET.family,
        CASE_LAW_TARGET.generation,
      ),
    ),
    status: "building",
  });
});

test("generation registration fails closed on a drifted binding", async () => {
  await db.insert(corpusIndexGenerations).values({
    ...LEGISLATION_TARGET,
    cluster: "q09",
    manifestDigest: "f".repeat(64),
    status: "building",
  });

  // bun-types declares `.rejects.toThrow` as void, so awaiting it trips
  // type-aware lint; capture the rejection explicitly instead.
  const rejection: unknown = await Promise.allSettled([
    db.transaction(
      async (tx) =>
        await registerCorpusIndexGenerationTx(
          testTransaction(tx),
          LEGISLATION_TARGET,
        ),
    ),
  ]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );
  expect(rejection).toMatchObject({
    message: "Corpus generation contract mismatch: legislation/legislation_v2",
  });
});

test("a family nothing has been promoted in reads as absent, not as a defect", async () => {
  for (const family of CORPUS_FAMILIES) {
    const read = await readServing(family);
    expect(Result.isError(read) ? read.error : null).toBeInstanceOf(
      CorpusServingGenerationAbsentError,
    );
  }
});

test("two serving generations of one family break the activation invariant", async () => {
  // The serving index admits one row per family, so the broken state is
  // reachable only with it dropped; the panic rolls the drop back.
  const rejection: unknown = await Promise.allSettled([
    db.transaction(async (tx) => {
      await registerCorpusIndexGenerationTx(
        testTransaction(tx),
        CASE_LAW_TARGET,
      );
      await registerCorpusIndexGenerationTx(
        testTransaction(tx),
        CASE_LAW_PREVIOUS_TARGET,
      );
      await tx.execute(
        sql`DROP INDEX corpus_index_generations_serving_family_uidx`,
      );
      await tx
        .update(corpusIndexGenerations)
        .set({ status: "serving" })
        .where(eq(corpusIndexGenerations.family, "case_law"));
      const unexpected = await readServingCorpusIndexGenerationTx(
        testTransaction(tx),
        "case_law",
      );
      return panic(
        `Duplicate serving generations returned ${unexpected.status}`,
      );
    }),
  ]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );
  expect(rejection).toMatchObject({
    message: "Expected one serving corpus generation: case_law",
  });
});

test("serving generation reads and flips are family-independent", async () => {
  await register(CASE_LAW_TARGET);
  await register(CASE_LAW_PREVIOUS_TARGET);
  await register(LEGISLATION_TARGET);
  await setServing(CASE_LAW_PREVIOUS_TARGET);
  await setServing(LEGISLATION_TARGET);

  expect(await readServing("case_law")).toEqual(
    Result.ok({
      ...CASE_LAW_PREVIOUS_TARGET,
      cluster: "q09",
    }),
  );

  expect(await setServing(CASE_LAW_TARGET)).toEqual({
    ...CASE_LAW_TARGET,
    cluster: "q09",
  });
  // The generation it replaced stays building, so it takes every change and
  // can serve again at once: a flip is reversible.
  const statusOf = async (generation: string) =>
    (
      await db
        .select({ status: corpusIndexGenerations.status })
        .from(corpusIndexGenerations)
        .where(eq(corpusIndexGenerations.generation, generation))
    ).at(0)?.status;
  expect(await statusOf(CASE_LAW_PREVIOUS_TARGET.generation)).toBe("building");
  expect(await setServing(CASE_LAW_PREVIOUS_TARGET)).toEqual({
    ...CASE_LAW_PREVIOUS_TARGET,
    cluster: "q09",
  });
  expect(await statusOf(CASE_LAW_TARGET.generation)).toBe("building");

  // A generation in a rebuild serves only once the rebuild registered it
  // again as building.
  await db.transaction(
    async (tx) =>
      await beginCorpusIndexGenerationRebuildTx(
        testTransaction(tx),
        CASE_LAW_TARGET,
      ),
  );
  expect(await statusOf(CASE_LAW_TARGET.generation)).toBe("retiring");
  expect(await rejectionOf(setServing(CASE_LAW_TARGET))).toMatchObject({
    message: expect.stringContaining("Corpus serving target is not reconciled"),
  });
  await db.transaction(
    async (tx) =>
      await completeCorpusIndexGenerationRebuildTx(
        testTransaction(tx),
        CASE_LAW_TARGET,
      ),
  );
  expect(await setServing(CASE_LAW_TARGET)).toEqual({
    ...CASE_LAW_TARGET,
    cluster: "q09",
  });
  expect(await readServing("legislation")).toEqual(
    Result.ok({
      ...LEGISLATION_TARGET,
      cluster: "q09",
    }),
  );
});

// timeout: materialize both sides of the anti-join and analyze their indexes.
test("activation waits for removed legislation copies and permits ongoing case-law erasure", async () => {
  try {
    await register(LEGISLATION_TARGET);
    await register(CASE_LAW_TARGET);
    await db.execute(sql`
      WITH source AS (
        INSERT INTO legislation_sources(id,adapter_key,name)
        VALUES (gen_random_uuid(),'fixture','Fixture') RETURNING id
      )
      INSERT INTO legislation_documents(id,source_id,eli,title,country,language)
      SELECT md5(i::text)::uuid,source.id,'fixture/'||i,'Fixture','USA','en'
      FROM source CROSS JOIN generate_series(1,4096) i
    `);
    await db.execute(sql`
      INSERT INTO corpus_index_projection_states
        (family,generation,entity_id,desired_action,desired_epoch,applied_action,applied_epoch,applied_at)
      SELECT 'legislation',${LEGISLATION_TARGET.generation},md5(i::text)::uuid,'erase',2,
        'erase',CASE WHEN i<=1 THEN 1 ELSE 2 END,now()
      FROM generate_series(-53,4096) i
    `);
    await db.execute(sql`
      INSERT INTO corpus_index_projection_states(family,generation,entity_id,desired_action,desired_epoch)
      VALUES ('case_law',${CASE_LAW_TARGET.generation},gen_random_uuid(),'erase',1)
    `);
    await db.execute(sql`VACUUM ANALYZE legislation_documents`);
    await db.execute(sql`VACUUM ANALYZE corpus_index_projection_states`);
    const plan = await db.transaction(async (tx) =>
      planLines(
        await tx.execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${pendingLegislationOrphanErases(testTransaction(tx), LEGISLATION_TARGET.generation).getSQL()}`,
        ),
      ).join("\n"),
    );
    expect(plan).toContain("legislation_documents_pkey");
    expect(plan).toContain("corpus_index_projection_states_erase_pending_idx");
    expect(plan).not.toContain("Seq Scan");
    expect(await rejectionOf(setServing(LEGISLATION_TARGET))).toMatchObject({
      pending: 54,
      message: expect.stringContaining("retry the switch"),
    });
    expect(await setServing(CASE_LAW_TARGET)).toMatchObject(CASE_LAW_TARGET);
    await db.execute(sql`
      UPDATE corpus_index_projection_states SET applied_epoch=desired_epoch
      WHERE family='legislation' AND applied_epoch<>desired_epoch
        AND entity_id<>md5('1')::uuid
    `);
    expect(await setServing(LEGISLATION_TARGET)).toMatchObject(
      LEGISLATION_TARGET,
    );
    await db.execute(sql`
      INSERT INTO corpus_index_projection_states(family,generation,entity_id,desired_action,desired_epoch)
      VALUES ('legislation',${LEGISLATION_TARGET.generation},gen_random_uuid(),'erase',1)
    `);
    expect(await setServing(LEGISLATION_TARGET)).toMatchObject(
      LEGISLATION_TARGET,
    );
  } finally {
    // Projection states restrict generation deletion. The source owns its
    // documents by cascade, so only these two generations need explicit cleanup.
    await db.execute(sql`
      DELETE FROM corpus_index_projection_states
      WHERE (family, generation) IN (
        (${LEGISLATION_TARGET.family}, ${LEGISLATION_TARGET.generation}),
        (${CASE_LAW_TARGET.family}, ${CASE_LAW_TARGET.generation})
      )
    `);
    await db.execute(
      sql`DELETE FROM legislation_sources WHERE adapter_key='fixture'`,
    );
    // The document trigger appends on both insert and cascade delete.
    await db.execute(sql`
      DELETE FROM legislation_work_changes
      WHERE country='USA' AND eli LIKE 'fixture/%'
    `);
    await clearGenerations();
  }
}, 60_000);
