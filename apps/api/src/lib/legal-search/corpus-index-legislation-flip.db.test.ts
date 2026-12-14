/**
 * The guarded generation flip for legislation, against a real PostgreSQL
 * schema: legislation_v4 is registered beside the serving legislation_v3,
 * seeded from the statutes by the real walk, proven by the real census and
 * promoted by the flip itself. A fake engine answers the census, the document
 * count and the index incarnation from maps
 * (`tests/helpers/corpus-flip-fixture.ts`), which also applies what the walk
 * seeded. The rules both families share are tested in
 * `corpus-index-generation-flip.db.test.ts`.
 */
import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Transaction } from "@/api/db/root";
import {
  corpusIndexGenerationFlips,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import {
  type CorpusIndexFlipPlan,
  type CorpusIndexFlipRequest,
  prepareCorpusIndexGenerationFlip,
  runCorpusIndexGenerationFlip,
} from "@/api/lib/legal-search/corpus-index-generation-flip";
import { registerCorpusIndexGenerationTx } from "@/api/lib/legal-search/corpus-index-generation-store";
import { CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS } from "@/api/lib/legal-search/corpus-index-route-proof-contract";
import { createCorpusFlipFixture } from "@/api/tests/helpers/corpus-flip-fixture";
import { CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const V3 = "legislation_v3";
const V4 = "legislation_v4";
const V4_CZE = `${V4}_cze`;
const V4_SVK = `${V4}_svk`;
const V4_USA = `${V4}_usa`;

const SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-00000000f13f",
);
const documentId = (n: number) =>
  toSafeId<"legislationDocument">(
    `0198e331-e578-7000-8000-${String(n).padStart(12, "0")}`,
  );

const LANGUAGE_OF = { CZE: "cs", SVK: "sk", USA: "en", POL: "pl" } as const;
type Country = keyof typeof LANGUAGE_OF;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const runInTransaction = async <T>(
  work: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await db.transaction(async (tx) => await work(testTransaction(tx)));

const fixture = createCorpusFlipFixture(runInTransaction);

/** Statutes that predate the generations seeded from them. */
const standStatutes = async (
  statutes: readonly { n: number; country: Country }[],
) =>
  await runInTransaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING}, 'off', true)`,
    );
    await tx
      .insert(legislationSources)
      .values({
        id: SOURCE_ID,
        adapterKey: "legislation-flip",
        name: "Legislation flip",
      })
      .onConflictDoNothing();
    await tx.insert(legislationDocuments).values(
      statutes.map(({ n, country }) => ({
        id: documentId(n),
        sourceId: SOURCE_ID,
        eli: `eli/${country.toLowerCase()}/2020/${n}`,
        title: `${n}/2020`,
        country,
        language: LANGUAGE_OF[country],
        contentHash: String(n % 10).repeat(64),
      })),
    );
  });

/** v3 serves what is stored; v4 is registered, seeded and applied beside it. */
const standPair = async (
  statutes: readonly { n: number; country: Country }[],
  pending: Partial<Record<typeof V3 | typeof V4, string>> = {},
) => {
  await standStatutes(statutes);
  await fixture.register(V3, "serving");
  await runInTransaction(
    async (tx) =>
      await registerCorpusIndexGenerationTx(tx, {
        family: "legislation",
        generation: V4,
      }),
  );
  for (const generation of [V3, V4] as const) {
    // db-await-in-loop: fixture steps, in order
    await fixture.seedRoutes(generation);
    // db-await-in-loop: fixture steps, in order
    await fixture.applySeeded(generation, pending[generation]);
  }
};

/** Plane created the index, and the route's census ran to its proof. */
const createAndProve = async (indexIds: readonly string[]) => {
  for (const indexId of indexIds) {
    fixture.incarnations.set(indexId, `${indexId}:01JFIRST`);
    // db-await-in-loop: one route's pass after another
    expect(await fixture.proveRoute(V4, indexId)).toBe("proven");
  }
};

const prepare = async (candidate: string, replacing: string) =>
  await prepareCorpusIndexGenerationFlip({
    runInTransaction,
    engine: fixture.engineClient,
    request: {
      family: "legislation",
      candidate,
      replacing: { type: "named", generation: replacing },
      exemptMinutes: 0,
      coverage: { pageSize: 2, pageBudget: 100 },
      proofAge: {
        type: "maximum_age",
        maxAgeHours: CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
      },
    } satisfies CorpusIndexFlipRequest,
  });

const requirePlan = (
  prepared: Awaited<ReturnType<typeof prepare>>,
): Extract<CorpusIndexFlipPlan, { type: "flip" }> => {
  if (prepared.isErr()) {
    return panic(`Flip refused in phase 1: ${prepared.error.message}`);
  }
  return prepared.value.type === "flip"
    ? prepared.value
    : panic("Expected a flip plan");
};

const flipToV4 = async () => {
  const flipped = await runCorpusIndexGenerationFlip(
    runInTransaction,
    requirePlan(await prepare(V4, V3)),
    { mode: "apply", actor: "operator:test", reason: "flip under test" },
  );
  if (flipped.isErr()) {
    return panic(`Flip refused in phase 2: ${flipped.error.message}`);
  }
  return flipped.value.type === "flipped"
    ? flipped.value
    : panic(`Expected a flip: ${flipped.value.type}`);
};

/** The refusal of a flip that must not get past phase 1, with its lines. */
const refusalOf = async (candidate: string, replacing: string) => {
  const prepared = await prepare(candidate, replacing);
  if (prepared.isOk()) {
    return panic("Expected the flip to be refused");
  }
  const { details, refusal } = prepared.error;
  return { reason: `${refusal.class}:${refusal.reason}`, details };
};

const statuses = async (): Promise<Record<string, string>> =>
  Object.fromEntries(
    (
      await db
        .select({
          generation: corpusIndexGenerations.generation,
          status: corpusIndexGenerations.status,
        })
        .from(corpusIndexGenerations)
    ).map(({ generation, status }) => [generation, status]),
  );

const V3_STILL_SERVES = { [V3]: "serving", [V4]: "building" };

const expectNothingMoved = async () => {
  expect(await statuses()).toEqual(V3_STILL_SERVES);
  expect(await db.select().from(corpusIndexGenerationFlips)).toEqual([]);
};

// timeout: builds the PGlite schema from every migration.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
}, 120_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.execute(
    sql.raw(
      'TRUNCATE TABLE "corpus_index_generations", "corpus_index_projection_states", "corpus_index_projection_intents", "corpus_index_generation_flips", "system_audit_runs", "legislation_sources" CASCADE',
    ),
  );
  fixture.reset();
});

test("v4 goes from registered to serving once every recorded country's index is proven, an empty one included", async () => {
  await standPair([
    { n: 1, country: "CZE" },
    { n: 2, country: "SVK" },
    { n: 3, country: "CZE" },
  ]);
  expect(await statuses()).toEqual(V3_STILL_SERVES);

  // No route is proven: the flip names all three.
  const unproven = await refusalOf(V4, V3);
  expect(unproven).toEqual({
    reason: "route_proofs:not_current",
    details: [V4_CZE, V4_SVK, V4_USA].map(
      (indexId) => `${indexId}: never proven`,
    ),
  });

  // Both countries with statutes are ready. The third index does not exist,
  // so its census proves nothing and the flip still refuses.
  await createAndProve([V4_CZE, V4_SVK]);
  expect(await fixture.proveRoute(V4, V4_USA)).toBe("index_missing");
  expect(await refusalOf(V4, V3)).toEqual({
    reason: "route_proofs:not_current",
    details: [
      `${V4_CZE}: current`,
      `${V4_SVK}: current`,
      `${V4_USA}: never proven`,
    ],
  });
  await expectNothingMoved();

  // Created and empty, its census finds what PostgreSQL records: nothing.
  await createAndProve([V4_USA]);
  const { evidence } = await flipToV4();
  expect(await statuses()).toEqual({ [V3]: "building", [V4]: "serving" });
  expect(evidence.documents).toEqual([
    { indexId: V4_CZE, appliedRevisions: 2, expected: 6, engine: 6 },
    { indexId: V4_SVK, appliedRevisions: 1, expected: 3, engine: 3 },
    { indexId: V4_USA, appliedRevisions: 0, expected: 0, engine: 0 },
  ]);
  expect(
    evidence.seedings.candidate.map(({ indexId }) => indexId).toSorted(),
  ).toEqual([V4_CZE, V4_SVK, V4_USA]);
});

test("statutes of a country neither generation shows yet do not hold the flip back", async () => {
  await standPair(
    [
      { n: 1, country: "CZE" },
      { n: 2, country: "SVK" },
      { n: 3, country: "USA" },
    ],
    { [V3]: `${V3}_usa`, [V4]: V4_USA },
  );
  await createAndProve([V4_CZE, V4_SVK, V4_USA]);
  const { evidence } = await flipToV4();
  expect(evidence.documents.at(-1)).toEqual({
    indexId: V4_USA,
    appliedRevisions: 0,
    expected: 0,
    engine: 0,
  });
  expect(await statuses()).toEqual({ [V3]: "building", [V4]: "serving" });
});

test("a country v3 shows and v4 does not record refuses the flip", async () => {
  await standPair([
    { n: 1, country: "CZE" },
    { n: 2, country: "POL" },
  ]);
  expect(
    await db
      .select({
        generation: corpusIndexProjectionStates.generation,
        indexId: corpusIndexProjectionStates.desiredIndexId,
      })
      .from(corpusIndexProjectionStates)
      .orderBy(corpusIndexProjectionStates.desiredIndexId),
  ).toEqual([
    { generation: V3, indexId: `${V3}_cze` },
    { generation: V3, indexId: `${V3}_pol` },
    { generation: V4, indexId: V4_CZE },
  ]);
  await createAndProve([V4_CZE, V4_SVK, V4_USA]);
  expect((await refusalOf(V4, V3)).reason).toBe("parity:regressions");
  await expectNothingMoved();
});

test("a statute moved out of the recorded countries refuses the flip after v4 let go of it", async () => {
  await standPair([
    { n: 1, country: "CZE" },
    { n: 2, country: "CZE" },
  ]);
  await createAndProve([V4_CZE, V4_SVK, V4_USA]);
  // v4 erased its copy and settled: no unfinished work names the statute.
  await db.execute(sql`
    UPDATE corpus_index_projection_states
    SET desired_action = 'erase', desired_fingerprint = NULL,
      desired_index_id = NULL, applied_action = 'erase',
      applied_revision = NULL, applied_fingerprint = NULL,
      applied_index_id = NULL
    WHERE generation = ${V4} AND entity_id = ${documentId(2)}`);
  expect((await refusalOf(V4, V3)).reason).toBe("parity:regressions");
  await expectNothingMoved();
});

test("v3 cannot return to serving through the guard: its route set is open", async () => {
  await standPair([{ n: 1, country: "CZE" }]);
  await createAndProve([V4_CZE, V4_SVK, V4_USA]);
  await flipToV4();
  const back = await refusalOf(V3, V4);
  expect(back.reason).toBe("route_proofs:not_current");
  expect(back.details.join("\n")).toContain("no closed route set");
  expect(await statuses()).toEqual({ [V3]: "building", [V4]: "serving" });
});
