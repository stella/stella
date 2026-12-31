/**
 * The guarded generation flip for legislation, against a real PostgreSQL
 * schema: legislation_v4 is registered beside the serving legislation_v3,
 * seeded from the statutes by the real walk, proven by the real census and
 * promoted by the flip itself, then flipped back and forward again. A fake
 * engine answers the census, the document count and the index incarnation
 * from maps (`tests/helpers/corpus-flip-fixture.ts`), which also applies what
 * the walk seeded. The rules both families share are tested in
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
const V4_AUT = `${V4}_aut`;
const V4_CZE = `${V4}_cze`;
const V4_EU = `${V4}_eu`;
const V4_HUN = `${V4}_hun`;
const V4_ITA = `${V4}_ita`;
const V4_POL = `${V4}_pol`;
const V4_SVK = `${V4}_svk`;
const V4_USA = `${V4}_usa`;
const V4_EMPTY_ROUTES = [
  V4_AUT,
  V4_EU,
  V4_HUN,
  V4_ITA,
  V4_POL,
  V4_USA,
] as const;
const V4_ROUTES = [
  V4_AUT,
  V4_CZE,
  V4_EU,
  V4_HUN,
  V4_ITA,
  V4_POL,
  V4_SVK,
  V4_USA,
] as const;
const V3_CZE = `${V3}_cze`;
const V3_SVK = `${V3}_svk`;
const V3_USA = `${V3}_usa`;
const V3_POL = `${V3}_pol`;

const SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-00000000f13f",
);
const documentId = (n: number) =>
  toSafeId<"legislationDocument">(
    `0198e331-e578-7000-8000-${String(n).padStart(12, "0")}`,
  );

const LANGUAGE_OF = {
  CZE: "cs",
  GBR: "en",
  SVK: "sk",
  USA: "en",
  POL: "pl",
} as const;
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
const createAndProve = async (
  indexIds: readonly string[],
  generation: typeof V3 | typeof V4 = V4,
) => {
  for (const indexId of indexIds) {
    fixture.incarnations.set(indexId, `${indexId}:01JFIRST`);
    // db-await-in-loop: one route's pass after another
    expect(await fixture.proveRoute(generation, indexId)).toBe("proven");
  }
};

const request = (
  candidate: string,
  replacing: string,
  giveUp: readonly string[],
): CorpusIndexFlipRequest => ({
  family: "legislation",
  candidate,
  replacing: { type: "named", generation: replacing },
  exemptMinutes: 0,
  coverage: { pageSize: 2, pageBudget: 100 },
  proofAge: {
    type: "maximum_age",
    maxAgeHours: CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
  },
  giveUp,
});

const prepare = async (
  candidate: string,
  replacing: string,
  giveUp: readonly string[] = [],
) =>
  await prepareCorpusIndexGenerationFlip({
    runInTransaction,
    engine: fixture.engineClient,
    request: request(candidate, replacing, giveUp),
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

const RECEIPT = {
  mode: "apply",
  actor: "operator:test",
  reason: "flip under test",
} as const;

const flip = async (
  candidate: string,
  replacing: string,
  giveUp: readonly string[] = [],
) => {
  const flipped = await runCorpusIndexGenerationFlip(
    runInTransaction,
    requirePlan(await prepare(candidate, replacing, giveUp)),
    RECEIPT,
  );
  if (flipped.isErr()) {
    return panic(`Flip refused in phase 2: ${flipped.error.message}`);
  }
  return flipped.value.type === "flipped"
    ? flipped.value
    : panic(`Expected a flip: ${flipped.value.type}`);
};

/** The refusal a flip that passed phase 1 earns under the fence, with its lines. */
const commitRefusal = async (
  plan: Extract<CorpusIndexFlipPlan, { type: "flip" }>,
) => {
  const flipped = await runCorpusIndexGenerationFlip(
    runInTransaction,
    plan,
    RECEIPT,
  );
  if (flipped.isOk()) {
    return panic("Expected the flip to be refused under the fence");
  }
  const { details, refusal } = flipped.error;
  return { reason: `${refusal.class}:${refusal.reason}`, details };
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

  // No route is proven: the flip names all recorded routes.
  const unproven = await refusalOf(V4, V3);
  expect(unproven).toEqual({
    reason: "route_proofs:not_current",
    details: V4_ROUTES.map((indexId) => `${indexId}: never proven`),
  });

  // Both countries with statutes are ready. The remaining indexes do not exist,
  // so their census proves nothing and the flip still refuses.
  await createAndProve([V4_CZE, V4_SVK]);
  expect(await fixture.proveRoute(V4, V4_USA)).toBe("index_missing");
  expect(await refusalOf(V4, V3)).toEqual({
    reason: "route_proofs:not_current",
    details: [
      `${V4_AUT}: never proven`,
      `${V4_CZE}: current`,
      `${V4_EU}: never proven`,
      `${V4_HUN}: never proven`,
      `${V4_ITA}: never proven`,
      `${V4_POL}: never proven`,
      `${V4_SVK}: current`,
      `${V4_USA}: never proven`,
    ],
  });
  await expectNothingMoved();

  // Created and empty, each census finds what PostgreSQL records: nothing.
  await createAndProve(V4_EMPTY_ROUTES);
  const { evidence } = await flip(V4, V3);
  expect(await statuses()).toEqual({ [V3]: "building", [V4]: "serving" });
  expect(evidence.documents).toEqual([
    { indexId: V4_AUT, appliedRevisions: 0, expected: 0, engine: 0 },
    { indexId: V4_CZE, appliedRevisions: 2, expected: 6, engine: 6 },
    { indexId: V4_EU, appliedRevisions: 0, expected: 0, engine: 0 },
    { indexId: V4_HUN, appliedRevisions: 0, expected: 0, engine: 0 },
    { indexId: V4_ITA, appliedRevisions: 0, expected: 0, engine: 0 },
    { indexId: V4_POL, appliedRevisions: 0, expected: 0, engine: 0 },
    { indexId: V4_SVK, appliedRevisions: 1, expected: 3, engine: 3 },
    { indexId: V4_USA, appliedRevisions: 0, expected: 0, engine: 0 },
  ]);
  expect(
    evidence.seedings.candidate.map(({ indexId }) => indexId).toSorted(),
  ).toEqual([...V4_ROUTES]);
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
  await createAndProve(V4_ROUTES);
  const { evidence } = await flip(V4, V3);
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
    { n: 2, country: "GBR" },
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
    { generation: V3, indexId: `${V3}_gbr` },
    { generation: V4, indexId: V4_CZE },
  ]);
  await createAndProve(V4_ROUTES);
  expect((await refusalOf(V4, V3)).reason).toBe("parity:regressions");
  await expectNothingMoved();
});

test("a statute moved out of the recorded countries refuses the flip after v4 let go of it", async () => {
  await standPair([
    { n: 1, country: "CZE" },
    { n: 2, country: "CZE" },
  ]);
  await createAndProve(V4_ROUTES);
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

/** v4 serves; v3 takes every change beside it but never held a USA statute. */
const standFlipped = async (
  statutes: readonly { n: number; country: Country }[],
  pendingInV3: string = V3_USA,
) => {
  await standPair(statutes, { [V3]: pendingInV3 });
  await createAndProve(V4_ROUTES);
  await flip(V4, V3);
};

const CZE_SVK_USA = [
  { n: 1, country: "CZE" },
  { n: 2, country: "SVK" },
  { n: 3, country: "CZE" },
  { n: 4, country: "USA" },
] as const satisfies readonly { n: number; country: Country }[];

const V4_SERVES = { [V3]: "building", [V4]: "serving" };
const OPEN_ROUTE_SET_LINE = `the routes are those the states of ${V3} name; a country it holds no copy of can be given up by name`;

test("the flip goes forward, back with the country v3 never held given up, and forward again", async () => {
  await standFlipped(CZE_SVK_USA);
  expect(await statuses()).toEqual(V4_SERVES);

  // v3 declares no routes: its states name the three it has to prove.
  expect(await refusalOf(V3, V4)).toEqual({
    reason: "route_proofs:not_current",
    details: [
      ...[V3_CZE, V3_SVK, V3_USA].map((indexId) => `${indexId}: never proven`),
      OPEN_ROUTE_SET_LINE,
    ],
  });
  await createAndProve([V3_CZE, V3_SVK], V3);
  // Its third index was never created, so only giving the country up helps.
  expect(await fixture.proveRoute(V3, V3_USA)).toBe("index_missing");
  expect(await refusalOf(V3, V4)).toEqual({
    reason: "route_proofs:not_current",
    details: [
      `${V3_CZE}: current`,
      `${V3_SVK}: current`,
      `${V3_USA}: never proven`,
      OPEN_ROUTE_SET_LINE,
    ],
  });

  const back = await flip(V3, V4, ["USA"]);
  expect(await statuses()).toEqual(V3_STILL_SERVES);
  expect(back.evidence.givenUp).toEqual([{ country: "USA", lostCopies: 1 }]);
  expect(back.evidence.routeProofs.map(({ indexId }) => indexId)).toEqual([
    V3_CZE,
    V3_SVK,
  ]);
  // The country given up is seeded like the others: v3 keeps its changes.
  expect(
    back.evidence.seedings.candidate.map(({ indexId }) => indexId),
  ).toEqual([V3_CZE, V3_SVK, V3_USA]);
  expect(
    await db
      .select({
        to: corpusIndexGenerationFlips.toGeneration,
        givenUp: sql`${corpusIndexGenerationFlips.evidence} -> 'givenUp'`,
      })
      .from(corpusIndexGenerationFlips)
      .orderBy(corpusIndexGenerationFlips.flippedAt),
  ).toEqual([
    { to: V4, givenUp: [] },
    { to: V3, givenUp: [{ country: "USA", lostCopies: 1 }] },
  ]);

  const again = await flip(V4, V3);
  expect(await statuses()).toEqual(V4_SERVES);
  expect(again.evidence.givenUp).toEqual([]);
  expect(again.evidence.documents.at(-1)).toEqual({
    indexId: V4_USA,
    appliedRevisions: 1,
    expected: 3,
    engine: 3,
  });
});

test("a lost country nobody named refuses the flip back, its empty index proven or not", async () => {
  await standFlipped(CZE_SVK_USA);
  await createAndProve([V3_CZE, V3_SVK, V3_USA], V3);
  const prepared = requirePlan(await prepare(V3, V4));
  expect(await commitRefusal(prepared)).toEqual({
    reason: "parity:regressions",
    details: [`not_shown: ${documentId(4)} ${V3_USA}`],
  });
  expect(await statuses()).toEqual(V4_SERVES);
});

test("giving one country up accepts no loss of another", async () => {
  await standFlipped(CZE_SVK_USA, V3_USA);
  await createAndProve([V3_CZE, V3_SVK], V3);
  // v3 is owed a newer wording of a Czech statute v4 already shows.
  await db.execute(sql`
    UPDATE legislation_documents SET projection_epoch = projection_epoch + 1
    WHERE id = ${documentId(1)}`);
  await db.execute(sql`
    UPDATE corpus_index_projection_states
    SET desired_epoch = desired_epoch + 1,
      desired_fingerprint = repeat('e', 64)
    WHERE generation = ${V3} AND entity_id = ${documentId(1)}`);
  expect(
    await commitRefusal(requirePlan(await prepare(V3, V4, ["USA"]))),
  ).toEqual({
    reason: "parity:regressions",
    details: [`stale: ${documentId(1)} ${V3_CZE}`],
  });
  expect(await statuses()).toEqual(V4_SERVES);
});

test("a country is given up only when v3 is owed it and holds none of it", async () => {
  await standFlipped(CZE_SVK_USA);
  await createAndProve([V3_CZE, V3_SVK], V3);
  const refusedGiveUp = async (
    candidate: string,
    replacing: string,
    giveUp: readonly string[],
  ) => {
    const prepared = await prepare(candidate, replacing, giveUp);
    if (prepared.isOk()) {
      return panic("Expected the flip to be refused");
    }
    const { message, refusal } = prepared.error;
    return { reason: `${refusal.class}:${refusal.reason}`, message };
  };
  expect(await refusedGiveUp(V3, V4, ["USA", "CZE"])).toEqual({
    reason: "give_up:country_held",
    message: `legislation/${V3} holds 2 copies in ${V3_CZE}, so CZE is not its to give up; prove the route instead`,
  });
  expect(await refusedGiveUp(V3, V4, ["USA", "POL"])).toEqual({
    reason: "give_up:country_not_named",
    message: `No state of legislation/${V3} names ${V3_POL}, so giving up POL gives up nothing; leave it out`,
  });
  // v4 serves: make v3 serve, so the flip to the generation that declares
  // its routes is the one asked to give a country up.
  await flip(V3, V4, ["USA"]);
  expect(await refusedGiveUp(V4, V3, ["USA"])).toEqual({
    reason: "give_up:closed_route_set",
    message: `legislation/${V4} declares its routes and needs each of them proven; no country can be given up`,
  });
});

test("a country whose index holds documents no state names is not given up", async () => {
  await standFlipped(CZE_SVK_USA);
  await createAndProve([V3_CZE, V3_SVK], V3);
  // Created and empty is as good as missing.
  fixture.incarnations.set(V3_USA, `${V3_USA}:01JFIRST`);
  expect((await prepare(V3, V4, ["USA"])).isOk()).toBe(true);

  const held = await prepareCorpusIndexGenerationFlip({
    runInTransaction,
    engine: {
      ...fixture.engineClient,
      search: async (read) =>
        (await fixture.engineClient.search(read)).map((found) => ({
          ...found,
          numHits: found.numHits + (read.indexId === V3_USA ? 2 : 0),
        })),
    },
    request: request(V3, V4, ["USA"]),
  });
  expect(held.isErr() ? held.error.refusal : held.value.type).toEqual({
    class: "give_up",
    reason: "country_indexed",
  });
});

test("a state that appears while the flip back waits for the fence refuses it", async () => {
  await standFlipped(CZE_SVK_USA);
  await createAndProve([V3_CZE, V3_SVK], V3);

  // A first statute of a further country: v3 routes it, and nothing proves
  // that route.
  const beforePoland = requirePlan(await prepare(V3, V4, ["USA"]));
  await standStatutes([{ n: 5, country: "POL" }]);
  await runInTransaction(
    async (tx) =>
      await tx.insert(corpusIndexProjectionStates).values({
        family: "legislation",
        generation: V3,
        entityId: documentId(5),
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: "5".repeat(64),
        desiredIndexId: V3_POL,
      }),
  );
  expect(await commitRefusal(beforePoland)).toEqual({
    reason: "route_proofs:not_current",
    details: [
      `${V3_CZE}: current`,
      `${V3_POL}: never proven`,
      `${V3_SVK}: current`,
      OPEN_ROUTE_SET_LINE,
    ],
  });
  expect(await statuses()).toEqual(V4_SERVES);
  // Named as well, its route is still unseeded, until the walk sees it.
  const unseeded = requirePlan(await prepare(V3, V4, ["USA", "POL"]));
  expect(await commitRefusal(unseeded)).toEqual({
    reason: "seeding:candidate_unseeded",
    details: [`${V3_POL}: unseeded (never_walked)`],
  });
  await fixture.seedRoutes(V3);

  // v3 applies its first USA copy: the country is no longer its to give up.
  const beforeUsa = requirePlan(await prepare(V3, V4, ["USA", "POL"]));
  await fixture.applySeeded(V3, V3_POL);
  expect(await commitRefusal(beforeUsa)).toEqual({
    reason: "give_up:country_held",
    details: [],
  });
  expect(await statuses()).toEqual(V4_SERVES);
});
