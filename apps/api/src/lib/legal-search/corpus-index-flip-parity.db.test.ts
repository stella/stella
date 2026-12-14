import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import type { Transaction } from "@/api/db/root";
import { corpusIndexGenerations } from "@/api/db/schema";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  type CorpusIndexFlipGivenUp,
  readCorpusIndexFlipGivenUpTx,
} from "@/api/lib/legal-search/corpus-index-flip-give-up";
import {
  CORPUS_INDEX_FLIP_WALK_CAP,
  type CorpusIndexFlipParity,
  readCorpusIndexFlipParity,
} from "@/api/lib/legal-search/corpus-index-flip-parity";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const SERVING = "case_law_v7";
const CANDIDATE = "case_law_v10";

/**
 * A side's route, the route an entity can have been applied to before it
 * moved, and the index of the country a flip back gives up.
 */
type SideRoutes = { wanted: string; moved: string; givenUp?: string };

const ROUTES = {
  serving: { wanted: "case_law_v7_cs_sk", moved: "case_law_v7_pol" },
  candidate: { wanted: "case_law_v10_cze", moved: "case_law_v10_pol" },
} as const satisfies Record<"serving" | "candidate", SideRoutes>;

/** Every generation the model writes, by the digit its revision ids carry. */
const GENERATION_INDEX = {
  case_law_v7: 1,
  case_law_v10: 2,
  case_law_v8: 3,
  legislation_v3: 4,
  legislation_v4: 5,
} as const;

type FlipPair = {
  family: CorpusFamily;
  serving: keyof typeof GENERATION_INDEX;
  candidate: keyof typeof GENERATION_INDEX;
  routes: { serving: SideRoutes; candidate: SideRoutes };
};

const CASE_LAW_PAIR = {
  family: "case_law",
  serving: SERVING,
  candidate: CANDIDATE,
  routes: ROUTES,
} as const satisfies FlipPair;

type LegislationGeneration = "legislation_v3" | "legislation_v4";

const legislationRoutes = (generation: LegislationGeneration) => ({
  wanted: `${generation}_cze`,
  moved: `${generation}_svk`,
  givenUp: `${generation}_usa`,
});

const legislationPair = ({
  serving,
  candidate,
}: Record<"serving" | "candidate", LegislationGeneration>) =>
  ({
    family: "legislation",
    serving,
    candidate,
    routes: {
      serving: legislationRoutes(serving),
      candidate: legislationRoutes(candidate),
    },
  }) as const satisfies FlipPair;

const FLIP_BACK = legislationPair({
  serving: "legislation_v4",
  candidate: "legislation_v3",
});

/** The flip to a new generation and the flip back from it. */
const LEGISLATION_PAIRS = [
  legislationPair({ serving: "legislation_v3", candidate: "legislation_v4" }),
  FLIP_BACK,
] as const;

const ENTITY_COUNT = 12;
const entityId = (index: number) =>
  `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;

/**
 * Instants the model writes, in minutes before the database clock. The read
 * exempts nothing older than `EXEMPT_MINUTES`, so `old` is before the
 * watermark and `recent` after it, each far from it.
 */
const EXEMPT_MINUTES = 100;
const AGES = { old: 150, recent: 10 } as const;
type Age = keyof typeof AGES;
const ago = (age: Age, plusSeconds = 0) =>
  `(clock_timestamp() - ${AGES[age]} * INTERVAL '1 minute' + ${plusSeconds} * INTERVAL '1 second')`;
const fingerprint = (epoch: number) => `lpad('${epoch}', 64, '0')`;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const run = async (statement: string): Promise<void> => {
  await client.query(statement);
};

const registerGeneration = (
  generation: keyof typeof GENERATION_INDEX | "case_law_v9",
  status: "serving" | "building" | "retiring",
) => {
  const manifest = CORPUS_INDEX_MANIFESTS[generation];
  return {
    family: manifest.family,
    generation,
    cluster: manifest.cluster,
    manifestDigest: corpusIndexManifestDigest(manifest),
    status,
  };
};

/** The legislation generations registered as `pair` has them, and no state. */
const registerLegislationPair = async ({
  serving,
  candidate,
}: (typeof LEGISLATION_PAIRS)[number]) => {
  await run(`TRUNCATE TABLE corpus_index_generations CASCADE`);
  await db
    .insert(corpusIndexGenerations)
    .values([
      registerGeneration(serving, "serving"),
      registerGeneration(candidate, "building"),
    ]);
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

beforeEach(async () => {
  await run(`TRUNCATE TABLE corpus_index_generations CASCADE`);
  await db
    .insert(corpusIndexGenerations)
    .values([
      registerGeneration("case_law_v7", "serving"),
      registerGeneration("case_law_v10", "building"),
      registerGeneration("case_law_v8", "retiring"),
    ]);
});

afterAll(async () => {
  await client.close();
});

// The model: each generation's state of one decision, written down
// independently of the SQL that judges it.

const NAMED_STATUSES = [
  "applied",
  "cleanup_pending",
  "cleanup_pending+claimed",
  "cleanup_started+claimed",
  "cleanup_committed+claimed",
  "cleanup_stalled+claimed",
  "settled+claimed",
] as const;
type NamedStatus = (typeof NAMED_STATUSES)[number];

const WORK_STATUSES = [
  "eligible",
  "retry_scheduled",
  "repair_scheduled",
  "blocked",
] as const;
type WorkStatus = (typeof WORK_STATUSES)[number];

type ModelApplied =
  | { type: "none" }
  | { type: "erase"; epochsBehind: number }
  | {
      type: "upsert";
      epochsBehind: number;
      moved: boolean;
      named: NamedStatus;
    };

type ModelSide = {
  /** A generation that holds no index for the entity's country drops it. */
  holds: "recorded" | "outside";
  /** Set when the generation files the entity in the country given up. */
  country?: "given_up";
  applied: ModelApplied;
  work: WorkStatus;
  /** When the state was created, and when its current desired state was. */
  created: Age;
  desired: Age;
};

type ModelEntity = {
  /** Every active generation takes a change from one canonical counter. */
  epoch: number;
  /** What every generation that holds the entity's country wants. */
  action: "upsert" | "erase";
  serving: ModelSide | null;
  candidate: ModelSide | null;
};

// Weighted towards a shown copy on both sides, so the rarer branches (a stale
// candidate copy, a recent change, a blocked candidate) come up in every run.
const appliedArbitrary: fc.Arbitrary<ModelApplied> = fc.oneof(
  { arbitrary: fc.constant({ type: "none" } as const), weight: 1 },
  {
    arbitrary: fc.record({
      type: fc.constant("erase" as const),
      epochsBehind: fc.integer({ min: 0, max: 2 }),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      type: fc.constant("upsert" as const),
      epochsBehind: fc.integer({ min: 0, max: 2 }),
      moved: fc.constantFrom(false, false, false, true),
      named: fc.constantFrom(...NAMED_STATUSES),
    }),
    weight: 5,
  },
);

const ageArbitrary = fc.constantFrom<Age>("old", "recent");

const recordedSideArbitrary: fc.Arbitrary<ModelSide> = fc.record({
  holds: fc.constant("recorded" as const),
  applied: appliedArbitrary,
  work: fc.constantFrom(...WORK_STATUSES),
  created: ageArbitrary,
  desired: ageArbitrary,
});

/** Erased and settled: no walk of unfinished candidate work reads it. */
const droppedSideArbitrary: fc.Arbitrary<ModelSide> = fc.record({
  holds: fc.constant("outside" as const),
  applied: fc.constant({ type: "erase", epochsBehind: 0 } as const),
  work: fc.constant("eligible" as const),
  created: ageArbitrary,
  desired: ageArbitrary,
});

const sideArbitrary: fc.Arbitrary<ModelSide> = fc.oneof(
  { arbitrary: recordedSideArbitrary, weight: 6 },
  { arbitrary: droppedSideArbitrary, weight: 1 },
);

const wantedAction = (
  { action }: ModelEntity,
  { holds }: ModelSide,
): ModelEntity["action"] => (holds === "recorded" ? action : "erase");

const entityArbitrary: fc.Arbitrary<ModelEntity> = fc.record({
  epoch: fc.integer({ min: 1, max: 3 }),
  action: fc.constantFrom(
    "upsert" as const,
    "upsert" as const,
    "erase" as const,
  ),
  serving: fc.option(sideArbitrary, { freq: 6 }),
  candidate: fc.option(sideArbitrary, { freq: 4 }),
});

const filedAs = (side: ModelSide | null, givenUp: boolean): ModelSide | null =>
  side === null || !givenUp ? side : { ...side, country: "given_up" };

/**
 * Entities of the country a flip back gives up beside the others. Both
 * generations file one by the same canonical country, so they disagree on it
 * only now and then. A candidate copy in the given-up index is as rare: one
 * is enough to refuse the give-up.
 */
const givingUpEntityArbitrary: fc.Arbitrary<ModelEntity> = fc
  .record({
    entity: entityArbitrary,
    givenUp: fc.boolean(),
    disagree: fc.constantFrom(false, false, false, false, false, true),
    held: fc.integer({ min: 0, max: 24 }).map((n) => n === 0),
  })
  .map(({ entity, givenUp, disagree, held }) => {
    const candidate = filedAs(entity.candidate, givenUp !== disagree);
    return {
      ...entity,
      serving: filedAs(entity.serving, givenUp),
      candidate:
        candidate?.country === "given_up" &&
        candidate.applied.type === "upsert" &&
        !held
          ? { ...candidate, applied: { ...candidate.applied, moved: true } }
          : candidate,
    };
  });

/** The index the generation wants the entity in, when it wants it. */
const wantedRoute = (routes: SideRoutes, { country }: ModelSide): string =>
  country === "given_up"
    ? (routes.givenUp ?? panic("The pair gives no country up"))
    : routes.wanted;

const appliedEpoch = (entity: ModelEntity, applied: ModelApplied): number =>
  applied.type === "none"
    ? panic("Nothing applied has no epoch")
    : Math.max(1, entity.epoch - applied.epochsBehind);

const COPY_OF: Record<NamedStatus, "intact" | "delete_in_flight" | "deleted"> =
  {
    applied: "intact",
    cleanup_pending: "intact",
    "cleanup_pending+claimed": "delete_in_flight",
    "cleanup_started+claimed": "delete_in_flight",
    "cleanup_committed+claimed": "delete_in_flight",
    "cleanup_stalled+claimed": "delete_in_flight",
    "settled+claimed": "deleted",
  };

/** The copy a reader of that generation is given, if any. */
const copyOf = (
  entity: ModelEntity,
  side: ModelSide,
): "intact" | "delete_in_flight" | "deleted" | "none" => {
  const { applied } = side;
  if (wantedAction(entity, side) !== "upsert") {
    return "none";
  }
  if (applied.type === "erase") {
    return "deleted";
  }
  if (applied.type !== "upsert" || applied.moved) {
    return "none";
  }
  return COPY_OF[applied.named];
};

type ExpectedRegression = {
  entityId: string;
  route: string | null;
  kind: "not_shown" | "stale";
  servingEpoch: bigint;
  candidateEpoch: bigint | null;
};

type Outcome =
  | { type: "fine" }
  /** Lost with the country the flip gives up. */
  | { type: "given_up" }
  | { type: "exempt"; kind: "not_shown" | "stale" }
  | { type: "missing"; entityId: string }
  | { type: "regression"; regression: ExpectedRegression };

/** One decision as the brute-force oracle judges it. */
const expectedOutcome = (
  entity: ModelEntity,
  index: number,
  pair: FlipPair,
  givesUp: boolean,
): Outcome => {
  const { serving, candidate } = entity;
  if (serving === null) {
    return { type: "fine" };
  }
  // Any serving state that wants an upsert needs a candidate that wants it
  // too, shown yet or not: the serving generation may apply it at any moment.
  if (
    candidate === null ||
    (candidate.holds === "outside" && entity.action === "upsert")
  ) {
    return wantedAction(entity, serving) === "upsert"
      ? { type: "missing", entityId: entityId(index) }
      : { type: "fine" };
  }
  const servingCopy = copyOf(entity, serving);
  if (servingCopy !== "intact" && servingCopy !== "delete_in_flight") {
    return { type: "fine" };
  }
  const servingEpoch = appliedEpoch(entity, serving.applied);
  const candidateCopy = copyOf(entity, candidate);
  const candidateShown = candidateCopy === "intact";
  const candidateEpoch =
    candidate.applied.type === "none"
      ? null
      : appliedEpoch(entity, candidate.applied);
  // A legislation copy is also the wanted one, or the two sides may filter one
  // epoch differently.
  const keepsUp =
    pair.family !== "legislation" ||
    (candidateEpoch === entity.epoch &&
      (candidate.work === "eligible" || candidate.work === "retry_scheduled"));
  if (
    candidateShown &&
    candidateEpoch !== null &&
    candidateEpoch >= servingEpoch &&
    keepsUp
  ) {
    return { type: "fine" };
  }
  // What readers lose is a copy of the country they are shown it in.
  if (givesUp && serving.country === "given_up") {
    return { type: "given_up" };
  }
  const kind = candidateShown ? "stale" : "not_shown";
  // Whatever route it sits in, a named copy proven gone or being deleted is
  // not work the candidate finishes by itself.
  const namedCopy = ((applied: ModelApplied) => {
    switch (applied.type) {
      case "erase":
        return "deleted";
      case "upsert":
        return COPY_OF[applied.named];
      case "none":
        return "none";
      default:
        applied satisfies never;
        return panic("Unhandled model applied state");
    }
  })(candidate.applied);
  const exempt =
    pair.family !== "legislation" &&
    candidate.work === "eligible" &&
    namedCopy !== "deleted" &&
    namedCopy !== "delete_in_flight" &&
    (candidateShown
      ? candidate.desired === "recent"
      : serving.created === "recent");
  if (exempt) {
    return { type: "exempt", kind };
  }
  return {
    type: "regression",
    regression: {
      entityId: entityId(index),
      // A shown decision wants an upsert, so the candidate wants its route.
      route: wantedRoute(pair.routes.candidate, candidate),
      kind,
      servingEpoch: BigInt(servingEpoch),
      candidateEpoch: candidateEpoch === null ? null : BigInt(candidateEpoch),
    },
  };
};

/** The brute-force oracle: every decision, both generations, no index. */
const expectedParity = (
  entities: readonly ModelEntity[],
  pair: FlipPair,
  givesUp: boolean,
) => {
  const outcomes = entities.map((entity, index) =>
    expectedOutcome(entity, index, pair, givesUp),
  );
  return {
    regressions: outcomes.flatMap((outcome) =>
      outcome.type === "regression" ? [outcome.regression] : [],
    ),
    missing: outcomes.flatMap((outcome) =>
      outcome.type === "missing" ? [outcome.entityId] : [],
    ),
    exempt: outcomes.filter(({ type }) => type === "exempt").length,
    outcomes,
  };
};

const revisionId = (generationIndex: number, index: number) =>
  `00000000-0000-4000-9${generationIndex}00-${String(index + 1).padStart(12, "0")}`;

/** The status-shape columns of a revision a state names, by its status. */
const namedRevisionColumns = (named: NamedStatus): Record<string, string> => {
  const applied = {
    append_started_at: ago("old", -2),
    append_committed_at: ago("old", -1),
    applied_at: ago("old"),
    expected_document_count: "1",
  };
  const queued = {
    ...applied,
    append_publish_barrier_at: ago("old"),
    cleanup_not_before: ago("old", 1),
  };
  const claimed = {
    ...queued,
    cleanup_started_at: ago("old", 2),
    cleanup_attempts: "1",
  };
  const committed = {
    ...claimed,
    delete_opstamp: "1",
    delete_task_created_at: ago("old", 2),
  };
  switch (named) {
    case "applied":
      return { status: "'applied'", ...applied };
    case "cleanup_pending":
      return { status: "'cleanup_pending'", ...queued };
    case "cleanup_pending+claimed":
      return {
        status: "'cleanup_pending'",
        ...queued,
        cleanup_attempts: "1",
      };
    case "cleanup_started+claimed":
      return { status: "'cleanup_started'", ...claimed };
    case "cleanup_committed+claimed":
      return { status: "'cleanup_committed'", ...committed };
    case "cleanup_stalled+claimed":
      return { status: "'cleanup_stalled'", ...committed };
    case "settled+claimed":
      return {
        status: "'settled'",
        ...committed,
        settled_at: ago("old", 3),
      };
    default:
      named satisfies never;
      return panic("Unhandled named status");
  }
};

const workColumns = (work: WorkStatus) => {
  switch (work) {
    case "eligible":
    case "repair_scheduled":
      return `'${work}', NULL, 0, NULL, NULL`;
    case "retry_scheduled":
      return `'${work}', clock_timestamp(), 1, 'append_transient', 'model failure'`;
    case "blocked":
      return `'${work}', NULL, 3, 'append_rejected', 'model failure'`;
    default:
      work satisfies never;
      return panic("Unhandled work status");
  }
};

const writeSide = async (
  entity: ModelEntity,
  index: number,
  side: ModelSide,
  generation: keyof typeof GENERATION_INDEX,
  routes: SideRoutes,
): Promise<void> => {
  const { family } = CORPUS_INDEX_MANIFESTS[generation];
  const id = entityId(index);
  const { applied } = side;
  const desired =
    wantedAction(entity, side) === "upsert"
      ? `'upsert', ${entity.epoch}, ${fingerprint(entity.epoch)}, '${wantedRoute(routes, side)}'`
      : `'erase', ${entity.epoch}, NULL, NULL`;
  let appliedValues = "NULL, NULL, NULL, false, NULL, NULL, NULL";
  if (applied.type === "erase") {
    appliedValues = `'erase', ${appliedEpoch(entity, applied)}, NULL, false, NULL, NULL, ${ago("old")}`;
  }
  if (applied.type === "upsert") {
    const epoch = appliedEpoch(entity, applied);
    const indexId = applied.moved ? routes.moved : wantedRoute(routes, side);
    const revision = revisionId(GENERATION_INDEX[generation], index);
    const columns = namedRevisionColumns(applied.named);
    await run(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id,
         ${Object.keys(columns).join(", ")})
      VALUES ('${revision}', '${family}', '${generation}', '${id}', ${epoch},
        ${fingerprint(epoch)}, '${indexId}', ${Object.values(columns).join(", ")})
    `);
    appliedValues = `'upsert', ${epoch}, '${revision}', ${applied.named === "settled+claimed"}, ${fingerprint(epoch)}, '${indexId}', ${ago("old")}`;
  }
  await run(`
    INSERT INTO corpus_index_projection_states
      (family, generation, entity_id, created_at, desired_at,
       desired_action, desired_epoch, desired_fingerprint, desired_index_id,
       work_status, retry_not_before, failure_attempts, last_failure_kind, last_failure_message,
       applied_action, applied_epoch, applied_revision, applied_revision_settled,
       applied_fingerprint, applied_index_id, applied_at)
    VALUES ('${family}', '${generation}', '${id}', ${ago(side.created)}, ${ago(side.desired)},
      ${desired}, ${workColumns(side.work)}, ${appliedValues})
  `);
};

const clearProjection = async (): Promise<void> => {
  await run(`DELETE FROM corpus_index_projection_states`);
  await run(`DELETE FROM corpus_index_projection_intents`);
};

const writeModel = async (
  entities: readonly ModelEntity[],
  { serving, candidate, routes }: FlipPair = CASE_LAW_PAIR,
): Promise<void> => {
  await clearProjection();
  for (const [index, entity] of entities.entries()) {
    // db-await-in-loop: the fixture writes one decision's rows in model order
    if (entity.serving !== null) {
      await writeSide(entity, index, entity.serving, serving, routes.serving);
    }
    // db-await-in-loop: as above, the candidate side of the same decision
    if (entity.candidate !== null) {
      await writeSide(
        entity,
        index,
        entity.candidate,
        candidate,
        routes.candidate,
      );
    }
  }
};

type ReadOptions = {
  family?: CorpusFamily;
  candidate?: string;
  pageBudget?: number;
  givenUp?: readonly CorpusIndexFlipGivenUp[];
  /** Runs inside the transaction with this ordinal, before its work. */
  beforeTransaction?: { ordinal: number; run: () => Promise<void> };
};

const readParity = async ({
  family = "case_law",
  candidate = CANDIDATE,
  pageBudget = 1000,
  givenUp = [],
  beforeTransaction,
}: ReadOptions = {}) => {
  let ordinal = 0;
  return await readCorpusIndexFlipParity({
    runInTransaction: async (work) => {
      ordinal += 1;
      if (beforeTransaction?.ordinal === ordinal) {
        await beforeTransaction.run();
      }
      return await db.transaction(
        async (tx) => await work(asTestRaw<Transaction>(tx)),
      );
    },
    family,
    candidate,
    exemptMinutes: EXEMPT_MINUTES,
    givenUp,
    coverage: { pageSize: 2, pageBudget, resumeFrom: null },
  });
};

const requireParity = (
  result: Awaited<ReturnType<typeof readParity>>,
): CorpusIndexFlipParity =>
  Result.isOk(result)
    ? result.value
    : panic(
        `Flip parity read failed: ${result.error.message}: ${String(
          result.error._tag === "CorpusIndexFlipParityReadError"
            ? result.error.cause
            : result.error.reason,
        )}`,
      );

const exactRegressions = (parity: CorpusIndexFlipParity) =>
  parity.regressions.type === "exact"
    ? parity.regressions
    : panic("Expected an exact regression reading");

/** A decision both generations hold, shown by the serving one since long ago. */
const shownBySince = (
  candidate: ModelSide,
  servingCreated: Age = "old",
): ModelEntity => ({
  epoch: 2,
  action: "upsert",
  serving: {
    holds: "recorded",
    work: "eligible",
    created: servingCreated,
    desired: "recent",
    applied: {
      type: "upsert",
      epochsBehind: 0,
      moved: false,
      named: "applied",
    },
  },
  candidate,
});

const candidateSide = (
  applied: ModelApplied,
  work: WorkStatus = "eligible",
  desired: Age = "old",
): ModelSide => ({
  holds: "recorded",
  applied,
  work,
  created: "old",
  desired,
});

/** What giving USA up with the flip back answers on the rows written now. */
const readGivenUp = async () =>
  await db.transaction(
    async (tx) =>
      await readCorpusIndexFlipGivenUpTx(testTransaction(tx), {
        family: FLIP_BACK.family,
        serving: FLIP_BACK.serving,
        candidate: FLIP_BACK.candidate,
        countries: ["USA"],
      }),
  );

/** The copies lost by giving USA up, or why the oracle refuses it. */
const expectedGivenUp = (
  entities: readonly ModelEntity[],
): number[] | "country_held" | "country_not_named" => {
  const names = (entity: ModelEntity, side: ModelSide | null) => ({
    copy:
      side?.country === "given_up" &&
      side.applied.type === "upsert" &&
      !side.applied.moved,
    wanted:
      side?.country === "given_up" && wantedAction(entity, side) === "upsert",
  });
  const candidates = entities.map((entity) => names(entity, entity.candidate));
  if (candidates.some(({ copy }) => copy)) {
    return "country_held";
  }
  if (!candidates.some(({ wanted }) => wanted)) {
    return "country_not_named";
  }
  return [
    entities.filter((entity) => names(entity, entity.serving).copy).length,
  ];
};

/** The written model, judged as the oracle judges it, entity by entity. */
const assertMatchesOracle = async (
  entities: readonly ModelEntity[],
  pair: FlipPair,
  givenUp: readonly CorpusIndexFlipGivenUp[] = [],
) => {
  const expected = expectedParity(entities, pair, givenUp.length > 0);
  const parity = requireParity(
    await readParity({
      family: pair.family,
      candidate: pair.candidate,
      givenUp,
    }),
  );
  const regressions = exactRegressions(parity);
  expect(
    regressions.sample.map(
      ({ entityId: id, route, kind, servingEpoch, candidateEpoch }) => ({
        entityId: id,
        route,
        kind,
        servingEpoch,
        candidateEpoch,
      }),
    ),
  ).toEqual(
    expected.regressions.toSorted((left, right) =>
      left.entityId < right.entityId ? -1 : 1,
    ),
  );
  const counted = new Map<string, number>();
  for (const { route, kind } of expected.regressions) {
    const key = `${route ?? ""}/${kind}`;
    counted.set(key, (counted.get(key) ?? 0) + 1);
  }
  expect(
    regressions.byRoute.map(({ route, kind, count }): [string, number] => [
      `${route ?? ""}/${kind}`,
      count,
    ]),
  ).toEqual(
    [...counted].toSorted(([left], [right]) => (left < right ? -1 : 1)),
  );
  expect(regressions.exempt).toBe(expected.exempt);
  expect(parity.coverage).toMatchObject({
    type: "complete",
    missing: expected.missing.length,
  });
  expect([...parity.coverage.sample].toSorted()).toEqual(
    expected.missing.toSorted(),
  );
  expect(parity.verdict.type).toBe(
    expected.missing.length + expected.regressions.length === 0
      ? "no_regression"
      : "regressions",
  );
};

describe("corpus index flip parity", () => {
  test(
    "corpus-index.flip-parity-matches-oracle",
    async () => {
      await assertProperty(
        "corpus-index.flip-parity-matches-oracle",
        fc.asyncProperty(
          fc.array(entityArbitrary, {
            minLength: 1,
            maxLength: ENTITY_COUNT,
          }),
          async (entities) => {
            await writeModel(entities, CASE_LAW_PAIR);
            await assertMatchesOracle(entities, CASE_LAW_PAIR);
          },
        ),
        { numRuns: 64 },
      );
    },
    propertyTestTimeout(300_000),
  );

  test(
    "corpus-index.legislation-flip-parity-exempts-nothing",
    async () => {
      await assertProperty(
        "corpus-index.legislation-flip-parity-exempts-nothing",
        fc.asyncProperty(
          fc.constantFrom(...LEGISLATION_PAIRS),
          fc.array(entityArbitrary, {
            minLength: 1,
            maxLength: ENTITY_COUNT,
          }),
          async (pair, entities) => {
            await registerLegislationPair(pair);
            await writeModel(entities, pair);
            await assertMatchesOracle(entities, pair);
          },
        ),
        { numRuns: 64 },
      );
    },
    propertyTestTimeout(300_000),
  );

  test(
    "corpus-index.flip-back-accepts-only-the-given-up-country",
    async () => {
      await registerLegislationPair(FLIP_BACK);
      await assertProperty(
        "corpus-index.flip-back-accepts-only-the-given-up-country",
        fc.asyncProperty(
          fc.array(givingUpEntityArbitrary, {
            minLength: 1,
            maxLength: ENTITY_COUNT,
          }),
          async (entities) => {
            await writeModel(entities, FLIP_BACK);
            // Not named, the country's losses count like any other.
            await assertMatchesOracle(entities, FLIP_BACK);
            const expected = expectedGivenUp(entities);
            const givenUp = await readGivenUp();
            expect(
              Result.isOk(givenUp)
                ? givenUp.value.map(({ lostCopies }) => lostCopies)
                : givenUp.error.reason,
            ).toEqual(expected);
            if (Result.isOk(givenUp)) {
              await assertMatchesOracle(entities, FLIP_BACK, givenUp.value);
            }
          },
        ),
        { numRuns: 96 },
      );
    },
    propertyTestTimeout(300_000),
  );

  test("a given-up country's backlog past the walk cap neither stops the decision nor hides another country's loss", async () => {
    await registerLegislationPair(FLIP_BACK);
    const unapplied = candidateSide({ type: "none" });
    const lost = shownBySince(unapplied);
    await writeModel(
      [
        {
          ...lost,
          serving: filedAs(lost.serving, true),
          candidate: filedAs(lost.candidate, true),
        },
      ],
      FLIP_BACK,
    );
    for (const work of ["eligible", "blocked"] as const) {
      // db-await-in-loop: one backlog per walk that would meet it
      await run(`
        INSERT INTO corpus_index_projection_states
          (family, generation, entity_id, desired_action, desired_epoch,
           desired_fingerprint, desired_index_id, work_status,
           failure_attempts, last_failure_kind, last_failure_message)
        SELECT 'legislation', '${FLIP_BACK.candidate}',
          ('00000000-0000-4000-${work === "blocked" ? "b" : "a"}000-' || lpad(n::text, 12, '0'))::uuid,
          'upsert', 1, ${fingerprint(1)}, '${FLIP_BACK.routes.candidate.givenUp}',
          '${work}',
          ${work === "blocked" ? "3, 'append_rejected', 'cap fixture'" : "0, NULL, NULL"}
        FROM generate_series(1, ${CORPUS_INDEX_FLIP_WALK_CAP + 1}) AS n
      `);
    }
    const back = {
      family: FLIP_BACK.family,
      candidate: FLIP_BACK.candidate,
    } as const;
    expect(requireParity(await readParity(back)).verdict).toMatchObject({
      type: "undecided",
      reason: "walk_capped",
    });
    const accepted = async () => {
      const givenUp = await readGivenUp();
      return requireParity(
        await readParity({
          ...back,
          givenUp: Result.isOk(givenUp)
            ? givenUp.value
            : panic(`Not given up: ${givenUp.error.message}`),
        }),
      );
    };
    expect((await accepted()).verdict).toEqual({ type: "no_regression" });
    // One more statute the candidate files in the given-up country while
    // readers are shown it in another one: nobody gave that one up.
    await writeSide(
      lost,
      1,
      lost.serving ?? panic("fixture"),
      FLIP_BACK.serving,
      FLIP_BACK.routes.serving,
    );
    await writeSide(
      lost,
      1,
      { ...unapplied, country: "given_up" },
      FLIP_BACK.candidate,
      FLIP_BACK.routes.candidate,
    );
    const { regressions, verdict } = await accepted();
    expect(verdict).toEqual({
      type: "regressions",
      missing: 0,
      regressions: 1,
    });
    expect(regressions.sample).toMatchObject([
      {
        entityId: entityId(1),
        kind: "not_shown",
        route: FLIP_BACK.routes.candidate.givenUp,
      },
    ]);
    await clearProjection();
  });

  test.each([...LEGISLATION_PAIRS])(
    "a version $serving answers with is never left to the lag of $candidate",
    async (pair) => {
      await registerLegislationPair(pair);
      // Written a moment ago: a case-law flip would call it expected lag.
      await writeModel(
        [
          shownBySince(
            candidateSide({ type: "none" }, "eligible", "recent"),
            "recent",
          ),
        ],
        pair,
      );
      const { regressions, verdict } = requireParity(
        await readParity({ family: pair.family, candidate: pair.candidate }),
      );
      expect(regressions.exempt).toBe(0);
      expect(verdict).toEqual({
        type: "regressions",
        missing: 0,
        regressions: 1,
      });
    },
  );

  describe("the watermark exempts only what the candidate converges on by itself", () => {
    const judged = async (entity: ModelEntity) => {
      await writeModel([entity]);
      const regressions = exactRegressions(requireParity(await readParity()));
      return {
        regressions: regressions.byRoute.map(({ kind, count }) => [
          kind,
          count,
        ]),
        exempt: regressions.exempt,
        walked: regressions.walked,
      };
    };
    const walkedOnly = (walk: "pending" | "blocked" | "absent") => ({
      pending: 0,
      blocked: 0,
      absent: 0,
      atRisk: 0,
      [walk]: 1,
    });
    const neverApplied = { type: "none" } as const;
    const olderCopy = {
      type: "upsert",
      epochsBehind: 1,
      moved: false,
      named: "applied",
    } as const;

    test("a decision new after the watermark that the candidate has not applied yet is exempt", async () => {
      expect(
        await judged(shownBySince(candidateSide(neverApplied), "recent")),
      ).toEqual({ regressions: [], exempt: 1, walked: walkedOnly("pending") });
    });

    test("an old decision the candidate never applied is not exempt, however recently the serving generation re-applied it", async () => {
      expect(await judged(shownBySince(candidateSide(neverApplied)))).toEqual({
        regressions: [["not_shown", 1]],
        exempt: 0,
        walked: walkedOnly("pending"),
      });
    });

    test("a newer change the candidate was handed after the watermark is exempt", async () => {
      expect(
        await judged(
          shownBySince(candidateSide(olderCopy, "eligible", "recent")),
        ),
      ).toEqual({ regressions: [], exempt: 1, walked: walkedOnly("pending") });
    });

    test("a newer change the candidate was handed before the watermark is not exempt", async () => {
      expect(
        await judged(shownBySince(candidateSide(olderCopy, "eligible", "old"))),
      ).toEqual({
        regressions: [["stale", 1]],
        exempt: 0,
        walked: walkedOnly("pending"),
      });
    });

    test("a blocked candidate is never exempt, even for a decision new after the watermark", async () => {
      expect(
        await judged(
          shownBySince(
            candidateSide(neverApplied, "blocked", "recent"),
            "recent",
          ),
        ),
      ).toEqual({
        regressions: [["not_shown", 1]],
        exempt: 0,
        walked: walkedOnly("blocked"),
      });
    });

    test("a candidate copy proven gone is never exempt", async () => {
      expect(
        await judged(
          shownBySince(
            candidateSide(
              {
                type: "upsert",
                epochsBehind: 0,
                moved: false,
                named: "settled+claimed",
              },
              "eligible",
              "recent",
            ),
            "recent",
          ),
        ),
      ).toEqual({
        regressions: [["not_shown", 1]],
        exempt: 0,
        walked: walkedOnly("absent"),
      });
    });
  });

  test("a converged candidate copy with a delete in flight is found by the at-risk walk alone", async () => {
    await writeModel([
      shownBySince(
        candidateSide({
          type: "upsert",
          epochsBehind: 0,
          moved: false,
          named: "cleanup_started+claimed",
        }),
      ),
    ]);
    const regressions = exactRegressions(requireParity(await readParity()));
    expect(regressions).toMatchObject({
      walked: { pending: 0, blocked: 0, absent: 0, atRisk: 1 },
      byRoute: [
        { route: ROUTES.candidate.wanted, kind: "not_shown", count: 1 },
      ],
    });
  });

  test("a converged candidate copy whose delete settled is found by the proven-gone walk alone", async () => {
    await writeModel([
      shownBySince(
        candidateSide({
          type: "upsert",
          epochsBehind: 0,
          moved: false,
          named: "settled+claimed",
        }),
      ),
    ]);
    const regressions = exactRegressions(requireParity(await readParity()));
    expect(regressions).toMatchObject({
      walked: { pending: 0, blocked: 0, absent: 1, atRisk: 0 },
      byRoute: [
        { route: ROUTES.candidate.wanted, kind: "not_shown", count: 1 },
      ],
    });
  });

  test("a decision another generation holds is still missing from the candidate", async () => {
    const entity = shownBySince(
      candidateSide({
        type: "upsert",
        epochsBehind: 0,
        moved: false,
        named: "applied",
      }),
    );
    await clearProjection();
    await writeSide(
      entity,
      0,
      entity.serving ?? panic("fixture"),
      SERVING,
      ROUTES.serving,
    );
    // Converged and shown, but in a third generation, not the candidate.
    await writeSide(
      entity,
      0,
      entity.candidate ?? panic("fixture"),
      "case_law_v8",
      {
        wanted: "case_law_v8_cs_sk",
        moved: "case_law_v8_pol",
      },
    );
    const parity = requireParity(await readParity());
    expect(parity.coverage).toMatchObject({
      type: "complete",
      missing: 1,
      sample: [entityId(0)],
    });
    expect(parity.verdict).toEqual({
      type: "regressions",
      missing: 1,
      regressions: 0,
    });
  });

  test("a decision the serving generation has not applied yet still needs a candidate state", async () => {
    // Nothing serves it at the walk, but the serving generation may apply it
    // before the flip; with no candidate state, no candidate walk would see it.
    await writeModel([
      {
        epoch: 1,
        action: "upsert",
        serving: {
          holds: "recorded",
          work: "eligible",
          created: "old",
          desired: "old",
          applied: { type: "none" },
        },
        candidate: null,
      },
    ]);
    const parity = requireParity(await readParity());
    expect(parity.coverage).toMatchObject({
      type: "complete",
      walked: 1,
      missing: 1,
      sample: [entityId(0)],
    });
    expect(parity.verdict.type).toBe("regressions");
  });

  test("a decision seeded into the candidate between the coverage walk and the regression read is still reported", async () => {
    const entity = shownBySince(candidateSide({ type: "none" }));
    await clearProjection();
    await writeSide(
      entity,
      0,
      entity.serving ?? panic("fixture"),
      SERVING,
      ROUTES.serving,
    );
    // Transactions: the pair check, the insert watermark, one coverage page
    // (one state, under the page size), then the regression read. The seed
    // lands just before the regression read, after the walk saw no candidate
    // state.
    const parity = requireParity(
      await readParity({
        beforeTransaction: {
          ordinal: 4,
          run: async () => {
            await writeSide(
              entity,
              0,
              entity.candidate ?? panic("fixture"),
              CANDIDATE,
              ROUTES.candidate,
            );
          },
        },
      }),
    );
    expect(parity.coverage).toMatchObject({ type: "complete", missing: 1 });
    expect(parity.verdict.type).toBe("regressions");
  });

  test("a walk past its cap, on any walk, leaves the verdict undecided", async () => {
    for (const work of ["eligible", "blocked"] as const) {
      // db-await-in-loop: two cap cases, one per walk
      await clearProjection();
      // db-await-in-loop: as above
      await run(`
        INSERT INTO corpus_index_projection_states
          (family, generation, entity_id, desired_action, desired_epoch,
           desired_fingerprint, desired_index_id, work_status,
           failure_attempts, last_failure_kind, last_failure_message)
        SELECT 'case_law', '${CANDIDATE}',
          ('00000000-0000-4000-a000-' || lpad(n::text, 12, '0'))::uuid,
          'upsert', 1, ${fingerprint(1)}, '${ROUTES.candidate.wanted}',
          '${work}',
          ${work === "blocked" ? "3, 'append_rejected', 'cap fixture'" : "0, NULL, NULL"}
        FROM generate_series(1, ${CORPUS_INDEX_FLIP_WALK_CAP + 1}) AS n
      `);
      // db-await-in-loop: as above
      const parity = requireParity(await readParity());
      expect(parity.regressions.type).toBe("at_least");
      expect(parity.verdict).toMatchObject({
        type: "undecided",
        reason: "walk_capped",
      });
    }
    await clearProjection();
  });

  test("a coverage walk cut short by its page budget leaves the verdict undecided", async () => {
    await writeModel(
      [0, 1, 2].map(() =>
        shownBySince(
          candidateSide({
            type: "upsert",
            epochsBehind: 0,
            moved: false,
            named: "applied",
          }),
        ),
      ),
    );
    const parity = requireParity(await readParity({ pageBudget: 1 }));
    expect(parity.coverage).toMatchObject({
      type: "incomplete",
      walked: 2,
      next: { after: entityId(1) },
    });
    expect(parity.verdict).toMatchObject({
      type: "undecided",
      reason: "coverage_incomplete",
    });
    expect(requireParity(await readParity()).verdict).toEqual({
      type: "no_regression",
    });
  });

  test("a pair the read cannot compare exactly is refused", async () => {
    const refusal = async (candidate: string) => {
      const result = await readParity({ candidate });
      return Result.isError(result) &&
        result.error._tag === "CorpusIndexFlipPairRefusedError"
        ? result.error.reason
        : panic("Expected a refused pair");
    };
    expect(await refusal(SERVING)).toBe("same_generation");
    expect(await refusal("case_law_v8")).toBe("generation_not_active");
    await db
      .insert(corpusIndexGenerations)
      .values(registerGeneration("case_law_v9", "building"));
    expect(await refusal("case_law_v9")).toBe("partial_generation");
    await run(`
      INSERT INTO corpus_index_jurisdiction_serving
        (family, jurisdiction, generation, from_generation)
      VALUES ('case_law', 'CZE', 'case_law_v10', 'case_law_v7')
    `);
    expect(await refusal(CANDIDATE)).toBe("jurisdiction_serving_pointer");
    await run(`TRUNCATE TABLE corpus_index_generations CASCADE`);
    await db
      .insert(corpusIndexGenerations)
      .values(registerGeneration("case_law_v10", "building"));
    expect(await refusal(CANDIDATE)).toBe("no_serving_generation");
  });
});
