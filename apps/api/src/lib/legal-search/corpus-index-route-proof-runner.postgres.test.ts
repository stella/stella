/**
 * The route proof runner against real PostgreSQL, through the operator
 * command and the library: every route of the requested and the serving
 * generation reaches `all_current`; with `--only-requested` the serving
 * generation is never walked; an until-current run gives a current route no
 * page while another is not current, and walks again a proof revoked or
 * expired before or during the run, even while it waits on a missing
 * index; a decision the engine lost revokes its route's proof and the same
 * run proves the route again; a run that dies
 * mid-pass is resumed by the next one from the stored cursor, on the same
 * pass; while a flip holds the projection mutation fence, the runner
 * records nothing and stops instead of interleaving with it; and two runners
 * picking up a pass too old to prove restart it once, under any interleaving,
 * while a revocation interleaved with that restart wins. `--route` walks only
 * the named routes and refuses one the generation does not declare before
 * writing anything; `--renew-older-than` needs `--route`; a renewal keeps the
 * route's current proof read while its pass runs, resumes on the next
 * renewal, replaces the proof once a young pass proves it, and leaves a
 * route it renewed alone on every rerun, whole or partial; two renewals of
 * one route restart it once, the loser reading the pass that stands; and a
 * renewal the projection fence refuses stops the run with nothing written.
 *
 * The suite registers a serving generation, so it runs alone on a fresh
 * clone (`EXCLUSIVE_SHARED_TABLE_DDL_TEST_PATHS`).
 */

import { panic, Result } from "better-result";
import { beforeEach, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import type { Transaction } from "@/api/db/root";
import {
  corpusIndexGroupEnrollments,
  corpusIndexProjectionStates,
  corpusIndexRouteProofs,
} from "@/api/db/schema";
import { lockCorpusIndexProjectionFlipTx } from "@/api/lib/legal-search/corpus-index-projection-revision";
import { advanceCorpusIndexRouteProof } from "@/api/lib/legal-search/corpus-index-route-proof";
import { CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS } from "@/api/lib/legal-search/corpus-index-route-proof-contract";
import {
  CORPUS_INDEX_ROUTE_PROOF_REFRESH_MS,
  type CorpusIndexRouteProofRun,
  type CorpusIndexRouteProofRunOptions,
  runCorpusIndexRouteProofs,
} from "@/api/lib/legal-search/corpus-index-route-proof-runner";
import {
  type CorpusIndexGenerationRouteProofs,
  type CorpusIndexRoute,
  type CorpusIndexRouteCensusStart,
  readCorpusIndexRouteProofsTx,
  recordCorpusIndexRouteCensusPageTx,
  renewCorpusIndexRouteProofsTx,
  revokeCorpusIndexRouteProofTx,
  startCorpusIndexRouteCensusPageTx,
} from "@/api/lib/legal-search/corpus-index-route-proof-store";
import {
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import { isRecord } from "@/api/lib/type-guards";
import { runCorpusGenerationCommand } from "@/api/scripts/corpus-generation";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  createCorpusFlipFixture,
  FLIP_V7,
  FLIP_V10,
  flipEntityId,
  flipRouteOf,
} from "@/api/tests/helpers/corpus-flip-fixture";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/** The runner's clock: its waits advance it, so a run never waits for real. */
const clock = createTestClock();

const POL_V10 = flipRouteOf(FLIP_V10);
const DECISIONS = [1, 2, 3, 4, 5, 6];

type Fixture = ReturnType<typeof createCorpusFlipFixture>;

const runnerOf =
  (db: GatedTestDb) =>
  async <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
    await db.transaction(async (tx) => await work(asTestRaw<Transaction>(tx)));

/** v7 serves, v10 builds, both show `DECISIONS`, every group attested, nothing proven. */
const standPair = async (db: GatedTestDb): Promise<Fixture> => {
  await db.execute(
    sql.raw(
      "TRUNCATE TABLE corpus_index_generations, corpus_index_generation_flips CASCADE",
    ),
  );
  const fixture = createCorpusFlipFixture(runnerOf(db));
  await fixture.register(FLIP_V7, "serving");
  await fixture.register(FLIP_V10, "building");
  for (const generation of [FLIP_V7, FLIP_V10] as const) {
    for (const n of DECISIONS) {
      // db-await-in-loop: fixture rows, in order
      await fixture.seedShown(generation, n);
    }
    // db-await-in-loop: fixture steps, in order
    await fixture.attestGroups(generation);
    // db-await-in-loop: fixture steps, in order
    const declared = await runnerOf(db)(
      async (tx) =>
        await readCorpusIndexRouteProofsTx(tx, {
          family: "case_law",
          generation,
        }),
    );
    if (declared.type !== "not_ready") {
      panic(`Unexpected route proofs before any pass: ${declared.type}`);
    }
    // Every declared index exists in the engine.
    for (const { indexId } of declared.routes) {
      fixture.incarnations.set(indexId, `${indexId}:01JFIRST`);
    }
  }
  return fixture;
};

const run = async (
  db: GatedTestDb,
  fixture: Fixture,
  overrides: Partial<CorpusIndexRouteProofRunOptions> = {},
): Promise<Extract<CorpusIndexRouteProofRun, { type: "ran" }>> => {
  const ran = await runCorpusIndexRouteProofs({
    runInTransaction: runnerOf(db),
    clientFor: () => fixture.engineClient,
    admit: async (_unit, work) => await work(),
    pace: async () => await Promise.resolve({ type: "start" } as const),
    target: { family: "case_law", generation: FLIP_V10 },
    // A run that cannot finish fails the test instead of walking forever.
    budget: { endsAt: clock.now() + 20_000, pages: 500 },
    onlyRequested: false,
    untilCurrent: true,
    selection: { type: "every_route" },
    concurrency: 1,
    fencePatienceMs: 0,
    pageLimit: 2,
    now: () => clock.now(),
    sleep: async (ms) => {
      await clock.advance(ms);
    },
    write: () => undefined,
    ...overrides,
  });
  switch (ran.type) {
    case "ran":
      return ran;
    case "refused":
      return panic(
        `The run was refused: ${ran.generation} is ${String(ran.status)}`,
      );
    case "unknown_routes":
      return panic(`The run named unknown routes: ${ran.unknown.join(", ")}`);
    default:
      ran satisfies never;
      return panic("Unhandled route proof run");
  }
};

/** The generation's proofs, as the flip would read them now. */
const v10Proofs = async (db: GatedTestDb) =>
  await runnerOf(db)(
    async (tx) =>
      await readCorpusIndexRouteProofsTx(tx, {
        family: "case_law",
        generation: FLIP_V10,
      }),
  );

/** The route's current proof as the flip would read it now; null when not current. */
const currentProofOf = async (db: GatedTestDb, indexId: string) => {
  const read = await v10Proofs(db);
  switch (read.type) {
    case "all_current":
      return (
        read.routes
          .filter((route) => route.indexId === indexId)
          .map(({ provenAtUs, provenPassStartedAtUs }) => ({
            provenAtUs,
            provenPassStartedAtUs,
          }))
          .at(0) ?? null
      );
    case "not_ready":
      return (
        read.routes.flatMap(({ indexId: id, status }) =>
          id === indexId && status.type === "current"
            ? [
                {
                  provenAtUs: status.provenAtUs,
                  provenPassStartedAtUs: status.provenPassStartedAtUs,
                },
              ]
            : [],
        )[0] ?? null
      );
    case "generation_absent":
    case "open_route_set":
      return null;
    default:
      read satisfies never;
      return panic("Unhandled route proofs reading");
  }
};

const verdictOf = (
  ran: Extract<CorpusIndexRouteProofRun, { type: "ran" }>,
  generation: string,
): CorpusIndexGenerationRouteProofs =>
  ran.proofs.get(generation) ?? panic(`${generation} was not proven`);

/**
 * The route's proof row, with where its pass stands read from the pass's
 * first range: at its beginning before the pass's ranges are laid out.
 */
const proofRow = async (db: GatedTestDb, indexId: string) => {
  const { passId, passRanges, ...row } =
    (
      await db
        .select({
          passNumber: corpusIndexRouteProofs.passNumber,
          passId: corpusIndexRouteProofs.passId,
          passRanges: corpusIndexRouteProofs.passRanges,
          provenPassNumber: corpusIndexRouteProofs.provenPassNumber,
          provenInspected: corpusIndexRouteProofs.provenInspected,
          revokedPassNumber: corpusIndexRouteProofs.revokedPassNumber,
          revokeReason: corpusIndexRouteProofs.revokeReason,
        })
        .from(corpusIndexRouteProofs)
        .where(
          and(
            eq(corpusIndexRouteProofs.generation, FLIP_V10),
            eq(corpusIndexRouteProofs.indexId, indexId),
          ),
        )
    ).at(0) ?? panic(`No proof row for ${indexId}`);
  const first =
    isRecord(passRanges) &&
    passRanges["passId"] === passId &&
    Array.isArray(passRanges["ranges"])
      ? passRanges["ranges"].find(isRecord)
      : undefined;
  return {
    ...row,
    passExpectation: first?.["expectation"] ?? "present",
    passCursor: first?.["cursor"] ?? null,
    passInspected: first?.["inspected"] ?? 0,
  };
};

const proofRows = async (db: GatedTestDb) =>
  await db
    .select()
    .from(corpusIndexRouteProofs)
    .orderBy(corpusIndexRouteProofs.generation, corpusIndexRouteProofs.indexId);

/** Run the operator command against the test database and fake engine. */
const runCommand = async (
  db: GatedTestDb,
  fixture: Fixture,
  args: string[],
): Promise<{ code: number; out: string; err: string[] }> => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCorpusGenerationCommand({
    args,
    withProofDatabase: async (_budgetMs, work) => await work(runnerOf(db)),
    proofBrake: { readDecision: async () => "start", maxWaitMs: 1000 },
    proofClient: () => fixture.engineClient,
    write: (line) => {
      out.push(line);
    },
    writeError: (line) => {
      err.push(line);
    },
  });
  return { code, out: out.join("\n"), err };
};

/** Pages each route was given, by index id. */
const pagesOf = (ran: Extract<CorpusIndexRouteProofRun, { type: "ran" }>) =>
  Object.fromEntries(
    ran.routes.map(({ route, pages }) => [route.indexId, pages]),
  );

/** `extraHours` past the maximum age, before the database clock. */
const hoursPastMaxAge = (extraHours: number) =>
  sql`clock_timestamp() - make_interval(secs => ${
    (CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS + extraHours) * 3600
  })`;

/**
 * Move the route's proof back past the maximum age, and its group's
 * attestation further back, so the proof reads `expired` (not younger than
 * the attestation it rests on).
 */
const expireProof = async (db: GatedTestDb, indexId: string) => {
  await db
    .update(corpusIndexGroupEnrollments)
    .set({ attestedAt: hoursPastMaxAge(3) })
    .where(
      and(
        eq(corpusIndexGroupEnrollments.generation, FLIP_V10),
        eq(corpusIndexGroupEnrollments.physicalIndexId, indexId),
      ),
    );
  await db
    .update(corpusIndexRouteProofs)
    .set({
      provenPassStartedAt: hoursPastMaxAge(2),
      provenAt: hoursPastMaxAge(1),
    })
    .where(
      and(
        eq(corpusIndexRouteProofs.generation, FLIP_V10),
        eq(corpusIndexRouteProofs.indexId, indexId),
      ),
    );
};

/** `hours` before the database clock. */
const hoursAgo = (hours: number) =>
  sql`clock_timestamp() - make_interval(secs => ${hours * 3600})`;

/**
 * Move the route's proof, and the pass that followed it, `hours` back, still
 * within the maximum age, and its group's attestation further back, so the
 * proof reads current and is `hours` old.
 */
const ageProof = async (db: GatedTestDb, indexId: string, hours: number) => {
  await db
    .update(corpusIndexGroupEnrollments)
    .set({ attestedAt: hoursAgo(hours + 2) })
    .where(
      and(
        eq(corpusIndexGroupEnrollments.generation, FLIP_V10),
        eq(corpusIndexGroupEnrollments.physicalIndexId, indexId),
      ),
    );
  await db
    .update(corpusIndexRouteProofs)
    .set({
      provenPassStartedAt: hoursAgo(hours + 1),
      provenAt: hoursAgo(hours),
      passStartedAt: hoursAgo(hours),
    })
    .where(
      and(
        eq(corpusIndexRouteProofs.generation, FLIP_V10),
        eq(corpusIndexRouteProofs.indexId, indexId),
      ),
    );
};

/** Walk and renew these routes of v10, those proven 24 h ago or more. */
const renewalOf = (indexIds: readonly string[]) =>
  ({ type: "routes", indexIds, renewOlderThanHours: 24 }) as const;

/** The operator command renewing these routes of v10 until they are current. */
const renewArgs = (indexIds: readonly string[]) => [
  "prove",
  "--family",
  "case_law",
  "--generation",
  FLIP_V10,
  "--until-current",
  ...indexIds.flatMap((indexId) => ["--route", indexId]),
  "--renew-older-than",
  "24",
];

/** The route holding the decisions, as the store addresses it. */
const POL_ROUTE = {
  family: "case_law",
  generation: FLIP_V10,
  indexId: POL_V10,
} as const satisfies CorpusIndexRoute;
const POL_INCARNATION = `${POL_V10}:01JFIRST`;
const STALE_PASS_ID = "00000000-0000-4000-b000-000000000001";

type StartedPass = Extract<CorpusIndexRouteCensusStart, { type: "pass" }>;

/** One runner picking up the route's pass, as a census page starts. */
const startPolPage = async (tx: Transaction): Promise<StartedPass> => {
  const started = await startCorpusIndexRouteCensusPageTx(tx, POL_ROUTE, {
    type: "present",
    incarnation: POL_INCARNATION,
  });
  return started.type === "pass"
    ? started
    : panic(`The route was not walked: ${started.type}`);
};

/**
 * The route's open pass is two decisions in and started an hour past the
 * maximum age.
 */
const standPassTooOldToProve = async (db: GatedTestDb) => {
  await db
    .update(corpusIndexRouteProofs)
    .set({
      passNumber: 1,
      passId: STALE_PASS_ID,
      passStartedAt: hoursPastMaxAge(1),
      passExpectation: "present",
      passCursor: flipEntityId(2),
      passInspected: 2,
      passIndexIncarnation: POL_INCARNATION,
      revokedAt: null,
      revokeReason: null,
      revokedPassNumber: null,
    })
    .where(
      and(
        eq(corpusIndexRouteProofs.generation, FLIP_V10),
        eq(corpusIndexRouteProofs.indexId, POL_V10),
      ),
    );
};

/** The route's pass as the database holds it after both transactions. */
const polPassState = async (db: GatedTestDb) =>
  (
    await db
      .select({
        passNumber: corpusIndexRouteProofs.passNumber,
        passId: corpusIndexRouteProofs.passId,
        passCursor: corpusIndexRouteProofs.passCursor,
        passInspected: corpusIndexRouteProofs.passInspected,
        revokeReason: corpusIndexRouteProofs.revokeReason,
        revokedPassNumber: corpusIndexRouteProofs.revokedPassNumber,
        young: sql<boolean>`${corpusIndexRouteProofs.passStartedAt}
          >= clock_timestamp() - INTERVAL '1 hour'`,
      })
      .from(corpusIndexRouteProofs)
      .where(
        and(
          eq(corpusIndexRouteProofs.generation, FLIP_V10),
          eq(corpusIndexRouteProofs.indexId, POL_V10),
        ),
      )
  ).at(0) ?? panic(`No proof row for ${POL_V10}`);

const withDb = async (
  work: (db: GatedTestDb, observer: GatedTestDb) => Promise<void>,
) => {
  if (databaseUrl === undefined) {
    panic("DATABASE_URL is required");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const { db: observer } = openClient();
    await work(db, observer);
  });
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("corpus index route proof runner (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("corpus index route proof runner (postgres)", () => {
    beforeEach(async () => {
      await withDb(async (db) => {
        await db.execute(
          sql.raw(
            "TRUNCATE TABLE corpus_index_generations, corpus_index_generation_flips CASCADE",
          ),
        );
      });
    });

    test("prove walks every route of the requested and the serving generation until all are current", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        const out: string[] = [];
        const err: string[] = [];
        const code = await runCorpusGenerationCommand({
          args: [
            "prove",
            "--family",
            "case_law",
            "--generation",
            FLIP_V10,
            "--until-current",
            "--concurrency",
            "2",
          ],
          withProofDatabase: async (_budgetMs, work) =>
            await work(runnerOf(db)),
          proofBrake: { readDecision: async () => "start", maxWaitMs: 1000 },
          proofClient: () => fixture.engineClient,
          write: (line) => {
            out.push(line);
          },
          writeError: (line) => {
            err.push(line);
          },
        });
        expect({ code, err }).toEqual({ code: 0, err: [] });
        const report = out.join("\n");
        expect(report).toContain(`proving ${FLIP_V10} (requested)`);
        expect(report).toContain(`proving ${FLIP_V7} (serving)`);
        expect(report).toContain(
          "every route of every proven generation is current",
        );
        // Every declared route of both generations holds a proof.
        const rows = await proofRows(db);
        expect(new Set(rows.map(({ generation }) => generation))).toEqual(
          new Set([FLIP_V7, FLIP_V10]),
        );
        expect(rows.every(({ provenAt }) => provenAt !== null)).toBe(true);
        // The route holding the decisions proved every one of them.
        expect(await proofRow(db, POL_V10)).toMatchObject({
          provenPassNumber: 1,
          provenInspected: DECISIONS.length,
        });
      });
    });

    test("prove --only-requested walks the requested generation alone and exits 0 once its routes are current", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        const args = [
          "prove",
          "--family",
          "case_law",
          "--generation",
          FLIP_V10,
          "--until-current",
          "--only-requested",
          "--concurrency",
          "2",
        ];
        // The fixture's attestations already wrote the serving generation's
        // rows (each revokes); the run must leave them exactly as they are.
        const servingBefore = (await proofRows(db)).filter(
          ({ generation }) => generation === FLIP_V7,
        );
        expect(servingBefore.length).toBeGreaterThan(0);
        const first = await runCommand(db, fixture, args);
        expect({ code: first.code, err: first.err }).toEqual({
          code: 0,
          err: [],
        });
        expect(first.out).toContain(`proving ${FLIP_V10} (requested)`);
        expect(first.out).not.toContain(`proving ${FLIP_V7}`);
        // The serving generation was never walked: its rows are untouched and
        // unproven, and the run still ends 0, since every selected route is
        // current.
        const rows = await proofRows(db);
        expect(rows.filter(({ generation }) => generation === FLIP_V7)).toEqual(
          servingBefore,
        );
        expect(servingBefore.every(({ provenAt }) => provenAt === null)).toBe(
          true,
        );
        const requested = rows.filter(
          ({ generation }) => generation === FLIP_V10,
        );
        expect(requested.length).toBeGreaterThan(0);
        expect(requested.every(({ provenAt }) => provenAt !== null)).toBe(true);

        // Every selected route current already: the run walks nothing.
        const again = await runCommand(db, fixture, args);
        expect({ code: again.code, err: again.err }).toEqual({
          code: 0,
          err: [],
        });
        expect(again.out).toContain(
          "every route of every proven generation is current",
        );
        expect(again.out).not.toMatch(/: [1-9]\d* pages,/u);
        expect(await proofRows(db)).toEqual(rows);

        // The option belongs to prove alone.
        const misplaced = await runCommand(db, fixture, [
          "seed",
          "--family",
          "case_law",
          "--generation",
          FLIP_V10,
          "--only-requested",
        ]);
        expect(misplaced.code).toBe(1);
        expect(misplaced.err.join("\n")).toContain(
          "--only-requested, --concurrency, --ranges, --route and --renew-older-than belong to prove",
        );
      });
    });

    test("an until-current run gives a current route no page while a revoked one is walked again", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        const proven = await run(db, fixture, { onlyRequested: true });
        expect(proven.stop).toEqual({ type: "all_current" });
        expect(proven.generations.map(({ generation }) => generation)).toEqual([
          FLIP_V10,
        ]);
        await runnerOf(db)(
          async (tx) =>
            await revokeCorpusIndexRouteProofTx(tx, POL_ROUTE, "present_drift"),
        );
        const othersBefore = (await proofRows(db)).filter(
          ({ indexId }) => indexId !== POL_V10,
        );
        expect(othersBefore.length).toBeGreaterThan(0);

        // One worker, so round robin alone would hand the current routes
        // every other page.
        const again = await run(db, fixture, { onlyRequested: true });
        expect(again.stop).toEqual({ type: "all_current" });
        expect(verdictOf(again, FLIP_V10).type).toBe("all_current");
        // The revoked route alone was walked, and proven again by a pass the
        // revocation started.
        const pages = pagesOf(again);
        expect(pages[POL_V10]).toBeGreaterThan(0);
        expect(
          Object.entries(pages).filter(
            ([indexId, walked]) => indexId !== POL_V10 && walked > 0,
          ),
        ).toEqual([]);
        const row = await proofRow(db, POL_V10);
        expect(row.provenPassNumber).toBeGreaterThanOrEqual(
          row.revokedPassNumber ?? panic("The proof was never revoked"),
        );
        expect(row.provenInspected).toBe(DECISIONS.length);
        // The current routes' rows are untouched: no page, no new pass.
        expect(
          (await proofRows(db)).filter(({ indexId }) => indexId !== POL_V10),
        ).toEqual(othersBefore);
      });
    });

    test("an until-current run walks again a proof expired before it and one revoked while it walks", async () => {
      await withDb(async (db, observer) => {
        const fixture = await standPair(db);
        const proven = await run(db, fixture, { onlyRequested: true });
        expect(proven.stop).toEqual({ type: "all_current" });
        const revokedLater =
          proven.routes.find(({ route }) => route.indexId !== POL_V10)?.route ??
          panic("The generation declares one route only");
        await expireProof(db, POL_V10);
        const expired = await runnerOf(db)(
          async (tx) =>
            await readCorpusIndexRouteProofsTx(tx, {
              family: "case_law",
              generation: FLIP_V10,
            }),
        );
        expect(
          expired.type === "not_ready"
            ? expired.routes.map(({ indexId, status }) => [
                indexId,
                status.type,
              ])
            : expired.type,
        ).toEqual(
          proven.routes.map(({ route }) => [
            route.indexId,
            route.indexId === POL_V10 ? "expired" : "current",
          ]),
        );

        // While the run walks the expired route, another's proof is revoked
        // and the run's reading of which routes are current grows stale.
        const revocation = { done: false };
        const revoking: Fixture["engineClient"] = {
          ...fixture.engineClient,
          readIndexIncarnation: async (...args) => {
            if (args[0] === POL_V10 && !revocation.done) {
              revocation.done = true;
              await observer.transaction(
                async (tx) =>
                  await revokeCorpusIndexRouteProofTx(
                    asTestRaw<Transaction>(tx),
                    revokedLater,
                    "present_drift",
                  ),
              );
              await clock.advance(CORPUS_INDEX_ROUTE_PROOF_REFRESH_MS);
            }
            return await fixture.engineClient.readIndexIncarnation(...args);
          },
        };
        const again = await run(db, fixture, {
          onlyRequested: true,
          clientFor: () => revoking,
          budget: {
            endsAt: clock.now() + 10 * CORPUS_INDEX_ROUTE_PROOF_REFRESH_MS,
            pages: 500,
          },
        });
        expect(revocation.done).toBe(true);
        expect(again.stop).toEqual({ type: "all_current" });
        const walked = again.routes.flatMap(({ route, pages, proofs }) =>
          pages > 0 ? [[route.indexId, proofs]] : [],
        );
        expect(Object.fromEntries(walked)).toEqual({
          [POL_V10]: 1,
          [revokedLater.indexId]: 1,
        });
        expect(verdictOf(again, FLIP_V10).type).toBe("all_current");
      });
    });

    test("an until-current run waiting on a missing index still reads the proofs again and walks a proof revoked meanwhile", async () => {
      await withDb(async (db, observer) => {
        const fixture = await standPair(db);
        const proven = await run(db, fixture, { onlyRequested: true });
        expect(proven.stop).toEqual({ type: "all_current" });
        const missing =
          proven.routes.find(({ route }) => route.indexId !== POL_V10)?.route ??
          panic("The generation declares one route only");
        // The one route not current has no index: the run sets it aside and
        // waits to read it again, five minutes on.
        await runnerOf(db)(
          async (tx) =>
            await revokeCorpusIndexRouteProofTx(tx, missing, "present_drift"),
        );
        fixture.incarnations.delete(missing.indexId);
        const revocation = { done: false };
        const again = await run(db, fixture, {
          onlyRequested: true,
          // Shorter than the set-aside route's recheck: only a reading of
          // the proofs within the wait reaches the revoked route.
          budget: {
            endsAt: clock.now() + 4 * CORPUS_INDEX_ROUTE_PROOF_REFRESH_MS,
            pages: 500,
          },
          sleep: async (ms) => {
            if (!revocation.done) {
              revocation.done = true;
              await observer.transaction(
                async (tx) =>
                  await revokeCorpusIndexRouteProofTx(
                    asTestRaw<Transaction>(tx),
                    POL_ROUTE,
                    "present_drift",
                  ),
              );
            }
            await clock.advance(ms);
          },
        });
        expect(revocation.done).toBe(true);
        expect(again.stop).toEqual({ type: "budget_spent" });
        const reportOf = (indexId: string) =>
          again.routes.find(({ route }) => route.indexId === indexId) ??
          panic(`${indexId} has no report`);
        expect(reportOf(missing.indexId)).toMatchObject({
          pages: 1,
          proofs: 0,
          setAside: { type: "index_missing" },
        });
        expect(reportOf(POL_V10).proofs).toBe(1);
        const row = await proofRow(db, POL_V10);
        expect(row.provenPassNumber).toBeGreaterThanOrEqual(
          row.revokedPassNumber ?? panic("The proof was never revoked"),
        );
      });
    });

    test("the engine losing a decision revokes the route's proof, and the run proves the route again", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        const proven = await run(db, fixture);
        expect(proven.stop).toEqual({ type: "all_current" });
        expect(verdictOf(proven, FLIP_V10).type).toBe("all_current");

        fixture.loseRevision(FLIP_V10, 4);
        // Keep walking: the next pass reaches the lost decision.
        const walked = await run(db, fixture, {
          untilCurrent: false,
          budget: { endsAt: clock.now() + 20_000, pages: 400 },
        });
        // Without --until-current every route of both generations keeps
        // being walked, current or not.
        expect(
          new Set(walked.generations.map(({ generation }) => generation)),
        ).toEqual(new Set([FLIP_V7, FLIP_V10]));
        expect(walked.routes.every(({ pages }) => pages > 0)).toBe(true);
        const pol =
          walked.routes.find(({ route }) => route.indexId === POL_V10) ??
          panic("The route was not walked");
        expect(pol.repairs).toBe(1);
        expect(pol.proofs).toBeGreaterThanOrEqual(1);
        // Revoked by the repair, then proven by a later pass that no longer
        // counts the lost decision as applied.
        const row = await proofRow(db, POL_V10);
        expect(row.revokeReason).toBe("present_drift");
        expect(row.provenPassNumber).toBeGreaterThanOrEqual(
          row.revokedPassNumber ?? panic("The proof was never revoked"),
        );
        expect(row.provenInspected).toBe(DECISIONS.length - 1);
        expect(verdictOf(walked, FLIP_V10).type).toBe("all_current");
        const lost = await db
          .select({
            appliedRevision: corpusIndexProjectionStates.appliedRevision,
          })
          .from(corpusIndexProjectionStates)
          .where(
            and(
              eq(corpusIndexProjectionStates.generation, FLIP_V10),
              eq(corpusIndexProjectionStates.entityId, flipEntityId(4)),
            ),
          );
        expect(lost).toEqual([{ appliedRevision: null }]);
      });
    });

    test("a run that dies mid-pass is resumed by the next run on the same pass", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        // The process dies while the route's third census page reads the
        // engine: two pages are recorded, the third never is.
        const died = { at: 3, censusReads: 0, dead: false };
        const dying = {
          ...fixture.engineClient,
          aggregate: async (request: { indexId: string; query: string }) => {
            if (request.indexId === POL_V10) {
              died.censusReads += 1;
              if (died.censusReads === died.at) {
                died.dead = true;
                throw new Error("process killed");
              }
            }
            return await fixture.engineClient.aggregate(request);
          },
        };
        const first = await run(db, fixture, {
          clientFor: () => dying,
          pageLimit: 1,
          untilCurrent: false,
          now: () => (died.dead ? Number.POSITIVE_INFINITY : clock.now()),
        });
        expect(died.dead).toBe(true);
        expect(first.stop).toEqual({ type: "budget_spent" });
        const midPass = await proofRow(db, POL_V10);
        expect(midPass).toMatchObject({
          passNumber: 1,
          passExpectation: "present",
          passInspected: 2,
          passCursor: flipEntityId(2),
          provenPassNumber: null,
        });

        const resumed = await run(db, fixture, { pageLimit: 1 });
        expect(resumed.stop).toEqual({ type: "all_current" });
        // The pass the dead run began is the one that proved the route: it
        // was resumed, not restarted, and counted every decision once.
        expect(await proofRow(db, POL_V10)).toMatchObject({
          provenPassNumber: 1,
          provenInspected: DECISIONS.length,
        });
      });
    });

    test("while a flip holds the projection fence the runner records nothing and stops", async () => {
      await withDb(async (db, flipDb) => {
        const fixture = await standPair(db);
        const before = await proofRows(db);
        const fenced = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const flip = flipDb.transaction(async (tx) => {
          await lockCorpusIndexProjectionFlipTx(asTestRaw<Transaction>(tx));
          fenced.resolve(undefined);
          await release.promise;
        });
        await fenced.promise;
        const refused = await Result.tryPromise(
          async () => await run(db, fixture),
        );
        release.resolve(undefined);
        await flip;
        const stopped = refused.isOk()
          ? refused.value
          : panic("The runner failed instead of stopping");
        expect(stopped.stop).toMatchObject({ type: "lock_unavailable" });
        expect(stopped.routes.every(({ pages }) => pages === 0)).toBe(true);
        expect(await proofRows(db)).toEqual(before);

        // The flip's transaction over, the same run proves every route.
        const after = await run(db, fixture);
        expect(after.stop).toEqual({ type: "all_current" });
      });
    });

    test("two runners picking up a pass too old to prove restart it once, in any order", async () => {
      await withDb(async (db) => {
        await standPair(db);
        await runnerOf(db)(startPolPage);
        const started: StartedPass[] = [];
        const runner = {
          steps: [
            {
              name: "start",
              run: async (tx: Transaction) => {
                started.push(await startPolPage(tx));
              },
            },
          ],
        };
        await withInterleaving({
          databaseUrl,
          a: runner,
          b: runner,
          reset: async () => {
            started.length = 0;
            await standPassTooOldToProve(db);
          },
          readState: async () => await polPassState(db),
          invariant: ({ outcomes, state }) => {
            expect(outcomes).toEqual({
              a: { status: "committed" },
              b: { status: "committed" },
            });
            // One restart between them, from the beginning, not a revocation.
            expect(state).toMatchObject({
              passNumber: 2,
              passCursor: null,
              passInspected: 0,
              revokeReason: null,
              young: true,
            });
            expect(state.passId).not.toBe(STALE_PASS_ID);
            expect(started).toHaveLength(2);
            expect(
              started.flatMap(({ restarted }) =>
                restarted === null ? [] : [restarted.reason],
              ),
            ).toEqual(["pass_too_old_to_prove"]);
            // Both runners walk the one new pass.
            expect(started.map(({ pass }) => pass.id)).toEqual([
              state.passId,
              state.passId,
            ]);
          },
        });
      });
    });

    test("a revocation interleaved with the restart of a pass too old to prove wins", async () => {
      await withDb(async (db) => {
        await standPair(db);
        await runnerOf(db)(startPolPage);
        const started: StartedPass[] = [];
        await withInterleaving({
          databaseUrl,
          a: {
            steps: [
              {
                name: "start",
                run: async (tx) => {
                  started.push(await startPolPage(tx));
                },
              },
            ],
          },
          b: {
            steps: [
              {
                name: "revoke",
                run: async (tx) => {
                  await revokeCorpusIndexRouteProofTx(
                    tx,
                    POL_ROUTE,
                    "group_withdrawn",
                  );
                },
              },
            ],
          },
          reset: async () => {
            started.length = 0;
            await standPassTooOldToProve(db);
          },
          readState: async () => await polPassState(db),
          invariant: async ({ outcomes, state }) => {
            expect(outcomes).toEqual({
              a: { status: "committed" },
              b: { status: "committed" },
            });
            const runner = started.at(0) ?? panic("The runner started no page");
            // The revocation's pass is the route's pass, whichever committed
            // first: a restart before it is revoked over, and a restart after
            // it finds the pass moved and leaves it.
            expect(state).toMatchObject({
              passNumber: runner.restarted === null ? 2 : 3,
              revokeReason: "group_withdrawn",
              revokedPassNumber: state.passNumber,
              passCursor: null,
              passInspected: 0,
              young: true,
            });
            if (runner.restarted !== null) {
              // The page read on the restarted pass is not recorded.
              expect(
                await runnerOf(db)(
                  async (tx) =>
                    await recordCorpusIndexRouteCensusPageTx(tx, {
                      route: POL_ROUTE,
                      pass: runner.pass,
                      range: runner.range,
                      incarnation: POL_INCARNATION,
                      inspected: 2,
                      nextCursor: flipEntityId(2),
                      complete: false,
                    }),
                ),
              ).toEqual({ type: "superseded" });
            } else {
              expect(runner.pass.id).toBe(state.passId);
            }
          },
        });
      });
    });

    test("a run that splits each pass into ranges proves every route on the decisions it holds", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        // Which range each page of the route walked, out of how many.
        const pages: { range: unknown; ranges: unknown }[] = [];
        setLogSinkForTesting(({ message, attributes }) => {
          if (
            message === "corpus_index.route_proof_page" &&
            attributes !== undefined &&
            attributes["index"] === POL_V10
          ) {
            pages.push({
              range: attributes["range"],
              ranges: attributes["ranges"],
            });
          }
        });
        const ran = await (async () => {
          try {
            return await run(db, fixture, {
              onlyRequested: true,
              rangesPerRoute: 3,
              concurrency: 3,
            });
          } finally {
            resetLogSinkForTesting();
          }
        })();
        expect(ran.stop).toEqual({ type: "all_current" });
        expect(await proofRow(db, POL_V10)).toMatchObject({
          provenPassNumber: 1,
          provenInspected: DECISIONS.length,
        });
        // The pass was laid out in the three ranges asked for, and the run
        // walked each of them.
        const laidOut = pages.filter(({ ranges }) => ranges === 3);
        expect(laidOut.length).toBeGreaterThan(0);
        expect(new Set(laidOut.map(({ range }) => range))).toEqual(
          new Set([0, 1, 2]),
        );
      });
    });

    test("two runners ending the two ranges of a pass at once prove the route once, and two pages of one range record once", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        const walk = runnerOf(db);
        const pageOf = async (range: number) =>
          await advanceCorpusIndexRouteProof({
            runInTransaction: walk,
            client: fixture.engineClient,
            admit: async (_unit, work) => await work(),
            route: POL_ROUTE,
            range,
            ranges: 2,
            limit: 2,
          });
        const startRange = async (range: number) => {
          const started = await walk(
            async (tx) =>
              await startCorpusIndexRouteCensusPageTx(
                tx,
                POL_ROUTE,
                { type: "present", incarnation: POL_INCARNATION },
                { range, ranges: 2 },
              ),
          );
          return started.type === "pass"
            ? started
            : panic(`The range was not walked: ${started.type}`);
        };
        /**
         * A fresh pass of the route, split in two, with both ranges walked
         * up to their last page; nothing proven before it.
         */
        const standRangesAtTheirEnd = async () => {
          await db
            .update(corpusIndexRouteProofs)
            .set({
              provenPassNumber: null,
              provenPassStartedAt: null,
              provenAt: null,
              provenInspected: null,
              provenIndexIncarnation: null,
            })
            .where(
              and(
                eq(corpusIndexRouteProofs.generation, FLIP_V10),
                eq(corpusIndexRouteProofs.indexId, POL_V10),
              ),
            );
          await walk(
            async (tx) =>
              await revokeCorpusIndexRouteProofTx(
                tx,
                POL_ROUTE,
                "present_drift",
              ),
          );
          for (const range of [0, 1]) {
            for (let page = 0; page < 10; page += 1) {
              // db-await-in-loop: each page reads the cursor the previous recorded
              const walked = await pageOf(range);
              if (walked.isErr()) {
                panic(`The range's page failed: ${walked.error.message}`);
              }
              if (walked.value.advance.type === "phase_completed") {
                break;
              }
            }
          }
          return [await startRange(0), await startRange(1)] as const;
        };
        const recordEnd = async (tx: Transaction, started: StartedPass) =>
          await recordCorpusIndexRouteCensusPageTx(tx, {
            route: POL_ROUTE,
            pass: started.pass,
            range: started.range,
            incarnation: POL_INCARNATION,
            inspected: 0,
            nextCursor: null,
            complete: true,
          });
        const passState = async () =>
          (
            await db
              .select({
                passNumber: corpusIndexRouteProofs.passNumber,
                provenPassNumber: corpusIndexRouteProofs.provenPassNumber,
                provenInspected: corpusIndexRouteProofs.provenInspected,
                passRanges: corpusIndexRouteProofs.passRanges,
              })
              .from(corpusIndexRouteProofs)
              .where(
                and(
                  eq(corpusIndexRouteProofs.generation, FLIP_V10),
                  eq(corpusIndexRouteProofs.indexId, POL_V10),
                ),
              )
          ).at(0) ?? panic(`No proof row for ${POL_V10}`);

        // Each runner ends its own range: whichever commits second sees the
        // other's end and proves the route, once.
        let ends: StartedPass[] = [];
        const steps: string[] = [];
        await withInterleaving({
          databaseUrl,
          a: {
            steps: [
              {
                name: "end",
                run: async (tx) => {
                  steps.push(
                    (await recordEnd(tx, ends[0] ?? panic("No range"))).type,
                  );
                },
              },
            ],
          },
          b: {
            steps: [
              {
                name: "end",
                run: async (tx) => {
                  steps.push(
                    (await recordEnd(tx, ends[1] ?? panic("No range"))).type,
                  );
                },
              },
            ],
          },
          reset: async () => {
            steps.length = 0;
            ends = [...(await standRangesAtTheirEnd())];
          },
          readState: passState,
          invariant: ({ outcomes, state }) => {
            expect(outcomes).toEqual({
              a: { status: "committed" },
              b: { status: "committed" },
            });
            expect(steps.toSorted()).toEqual(["proven", "range_completed"]);
            const stood = ends[0] ?? panic("No range");
            expect(state).toMatchObject({
              provenPassNumber: stood.pass.number,
              passNumber: stood.pass.number + 1,
              provenInspected: DECISIONS.length,
              passRanges: null,
            });
          },
        });

        // Both runners read the same page of one range: one records it.
        let same: StartedPass | null = null;
        await withInterleaving({
          databaseUrl,
          a: {
            steps: [
              {
                name: "end",
                run: async (tx) => {
                  steps.push(
                    (await recordEnd(tx, same ?? panic("No range"))).type,
                  );
                },
              },
            ],
          },
          b: {
            steps: [
              {
                name: "end",
                run: async (tx) => {
                  steps.push(
                    (await recordEnd(tx, same ?? panic("No range"))).type,
                  );
                },
              },
            ],
          },
          reset: async () => {
            steps.length = 0;
            const [zero] = await standRangesAtTheirEnd();
            same = zero;
          },
          readState: passState,
          invariant: ({ outcomes, state }) => {
            expect(outcomes).toEqual({
              a: { status: "committed" },
              b: { status: "committed" },
            });
            expect(steps.toSorted()).toEqual(["range_completed", "superseded"]);
            expect(state.provenPassNumber).toBeNull();
          },
        });
      });
    });

    test("prove --route refuses a route the generation does not declare, before writing anything", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        const before = await proofRows(db);
        const refused = await runCommand(db, fixture, [
          "prove",
          "--family",
          "case_law",
          "--generation",
          FLIP_V10,
          "--until-current",
          "--route",
          POL_V10,
          "--route",
          "case_law_nowhere",
        ]);
        expect(refused.code).toBe(1);
        const err = refused.err.join("\n");
        expect(err).toContain("CorpusGenerationUnknownRouteError");
        expect(err).toContain("declares no route case_law_nowhere");
        expect(err).toContain(POL_V10);
        expect(await proofRows(db)).toEqual(before);
      });
    });

    test("prove --renew-older-than without --route is refused before reading anything", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        const before = await proofRows(db);
        const refused = await runCommand(db, fixture, [
          "prove",
          "--family",
          "case_law",
          "--generation",
          FLIP_V10,
          "--until-current",
          "--renew-older-than",
          "24",
        ]);
        expect(refused.code).toBe(1);
        expect(refused.err.join("\n")).toContain(
          "--renew-older-than needs --route: name each route to renew; a whole generation is never renewed at once.",
        );
        expect(await proofRows(db)).toEqual(before);
      });
    });

    test("prove --route walks only the named route of the requested generation and ends once it is current", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        const before = await proofRows(db);
        const proved = await runCommand(db, fixture, [
          "prove",
          "--family",
          "case_law",
          "--generation",
          FLIP_V10,
          "--until-current",
          "--route",
          POL_V10,
        ]);
        expect({ code: proved.code, err: proved.err }).toEqual({
          code: 0,
          err: [],
        });
        expect(proved.out).toContain(`proving ${FLIP_V10} (requested)`);
        expect(proved.out).not.toContain(`proving ${FLIP_V7}`);
        expect(proved.out).toContain("every selected route is current");
        expect(await currentProofOf(db, POL_V10)).not.toBeNull();
        // No other route was walked: their rows are exactly as they were.
        const others = (rows: Awaited<ReturnType<typeof proofRows>>) =>
          rows.filter(
            ({ generation, indexId }) =>
              generation !== FLIP_V10 || indexId !== POL_V10,
          );
        expect(others(await proofRows(db))).toEqual(others(before));
      });
    });

    test("a renewal keeps the route's current proof read while its pass runs, resumes on the next run, and a rerun after it succeeded writes nothing", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        await run(db, fixture, { onlyRequested: true });
        await ageProof(db, POL_V10, 30);
        const proven =
          (await currentProofOf(db, POL_V10)) ??
          panic("The aged proof is not current");
        const before = await proofRow(db, POL_V10);

        // Stopped after one page: the pass, 30 h old, started over, and the
        // proof the flip reads did not move.
        const stopped = await run(db, fixture, {
          selection: renewalOf([POL_V10]),
          budget: { endsAt: clock.now() + 20_000, pages: 1 },
        });
        expect(stopped.stop).toEqual({ type: "budget_spent" });
        expect(
          stopped.routes.map(({ route, current }) => [route.indexId, current]),
        ).toEqual([[POL_V10, false]]);
        expect(await currentProofOf(db, POL_V10)).toEqual(proven);
        expect((await v10Proofs(db)).type).toBe("all_current");
        const during = await proofRow(db, POL_V10);
        expect(during).toMatchObject({
          passNumber: before.passNumber + 1,
          passInspected: 2,
          provenPassNumber: before.provenPassNumber,
          provenInspected: before.provenInspected,
          revokedPassNumber: before.revokedPassNumber,
        });

        // The next renewal resumes that pass, now younger than the bound,
        // and ends once it proves the route.
        const resumed = await runCommand(db, fixture, renewArgs([POL_V10]));
        expect({ code: resumed.code, err: resumed.err }).toEqual({
          code: 0,
          err: [],
        });
        expect(resumed.out).toContain(
          `pass ${String(during.passNumber)} started less than 24 h ago and resumes (2 rows walked)`,
        );
        expect(resumed.out).toContain(
          "every selected route is current, proven by a pass started less than 24 h before the renewal",
        );
        expect(resumed.out).toMatch(
          new RegExp(
            `${POL_V10}: proof counts until \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}[+-]\\d{2}:\\d{2}\\[Europe/Prague\\]`,
            "u",
          ),
        );
        const replaced = await proofRow(db, POL_V10);
        expect(replaced).toMatchObject({
          provenPassNumber: during.passNumber,
          provenInspected: DECISIONS.length,
        });
        const renewedProof =
          (await currentProofOf(db, POL_V10)) ??
          panic("The renewed route is not current");
        expect(BigInt(renewedProof.provenPassStartedAtUs)).toBeGreaterThan(
          BigInt(proven.provenPassStartedAtUs),
        );

        // Renewed less than 24 h ago: a rerun leaves the route alone.
        const again = await runCommand(db, fixture, renewArgs([POL_V10]));
        expect({ code: again.code, err: again.err }).toEqual({
          code: 0,
          err: [],
        });
        expect(again.out).toContain(
          `${POL_V10}: its proof's pass started less than 24 h ago; nothing to renew`,
        );
        expect(await proofRow(db, POL_V10)).toEqual(replaced);
      });
    });

    test("a renewal rerun after renewing only some routes converges: renewed routes are left alone", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        await run(db, fixture, { onlyRequested: true });
        const read = await v10Proofs(db);
        const other =
          (read.type === "all_current"
            ? read.routes.find(({ indexId }) => indexId !== POL_V10)?.indexId
            : undefined) ?? panic("The generation has one route only");
        await ageProof(db, POL_V10, 30);
        await ageProof(db, other, 30);

        // One route renewed so far, as a renewal stopped part way leaves it.
        const first = await run(db, fixture, {
          selection: renewalOf([POL_V10]),
        });
        expect(first.stop).toEqual({ type: "all_current" });
        const renewedPol = await proofRow(db, POL_V10);

        // The rerun names both: the renewed one is left alone, the other is
        // renewed.
        const second = await run(db, fixture, {
          selection: renewalOf([POL_V10, other]),
        });
        expect(second.stop).toEqual({ type: "all_current" });
        expect(pagesOf(second)[POL_V10]).toBe(0);
        expect(pagesOf(second)[other]).toBeGreaterThan(0);
        expect(await proofRow(db, POL_V10)).toEqual(renewedPol);

        // Once both are renewed, a third run writes nothing at all.
        const settled = await proofRows(db);
        const third = await run(db, fixture, {
          selection: renewalOf([POL_V10, other]),
        });
        expect(third.stop).toEqual({ type: "all_current" });
        expect(pagesOf(third)).toEqual({ [POL_V10]: 0, [other]: 0 });
        expect(await proofRows(db)).toEqual(settled);
      });
    });

    test("two renewals of one route restart its pass once, and the one that loses the compare-and-set reads the pass that stands", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        await run(db, fixture, { onlyRequested: true });
        await ageProof(db, POL_V10, 30);
        const aged = await proofRow(db, POL_V10);
        const original =
          (
            await db
              .select({
                passStartedAt: corpusIndexRouteProofs.passStartedAt,
                passId: corpusIndexRouteProofs.passId,
              })
              .from(corpusIndexRouteProofs)
              .where(
                and(
                  eq(corpusIndexRouteProofs.generation, FLIP_V10),
                  eq(corpusIndexRouteProofs.indexId, POL_V10),
                ),
              )
          ).at(0) ?? panic(`No proof row for ${POL_V10}`);
        const outcomes: string[] = [];
        const seen = new Set<string>();
        const renewer = {
          steps: [
            {
              name: "renew",
              run: async (tx: Transaction) => {
                const { renewals } = await renewCorpusIndexRouteProofsTx(tx, {
                  family: "case_law",
                  generation: FLIP_V10,
                  indexIds: [POL_V10],
                  olderThanHours: 24,
                });
                outcomes.push(
                  renewals.get(POL_V10)?.type ?? panic("No renewal outcome"),
                );
              },
            },
          ],
        };
        await withInterleaving({
          databaseUrl,
          a: renewer,
          b: renewer,
          reset: async () => {
            outcomes.length = 0;
            await db
              .update(corpusIndexRouteProofs)
              .set({
                passNumber: aged.passNumber,
                passId: original.passId,
                passStartedAt: original.passStartedAt,
                passCursor: null,
                passInspected: 0,
                passExpectation: "present",
              })
              .where(
                and(
                  eq(corpusIndexRouteProofs.generation, FLIP_V10),
                  eq(corpusIndexRouteProofs.indexId, POL_V10),
                ),
              );
          },
          readState: async () => await polPassState(db),
          invariant: ({ outcomes: transactions, state }) => {
            expect(transactions).toEqual({
              a: { status: "committed" },
              b: { status: "committed" },
            });
            // One restart between them; the other renewal kept or read it.
            expect(state).toMatchObject({
              passNumber: aged.passNumber + 1,
              passInspected: 0,
              revokeReason: null,
              young: true,
            });
            expect(outcomes.filter((type) => type === "restarted")).toEqual([
              "restarted",
            ]);
            for (const type of outcomes) {
              seen.add(type);
            }
          },
        });
        // Both read before either wrote, in some order: the second's
        // compare-and-set lost and it read the pass the first started.
        expect(seen.has("moved")).toBe(true);
        expect(await currentProofOf(db, POL_V10)).not.toBeNull();
      });
    });

    test("a renewal the projection fence refuses stops the run as lock_unavailable with nothing written", async () => {
      await withDb(async (db, flipDb) => {
        const fixture = await standPair(db);
        await run(db, fixture, { onlyRequested: true });
        await ageProof(db, POL_V10, 30);
        const before = await proofRows(db);
        const fenced = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const flip = flipDb.transaction(async (tx) => {
          await lockCorpusIndexProjectionFlipTx(asTestRaw<Transaction>(tx));
          fenced.resolve(undefined);
          await release.promise;
        });
        await fenced.promise;
        const refused = await Result.tryPromise(
          async () =>
            await run(db, fixture, { selection: renewalOf([POL_V10]) }),
        );
        release.resolve(undefined);
        await flip;
        const stopped = refused.isOk()
          ? refused.value
          : panic("The renewal failed instead of stopping");
        expect(stopped.stop).toMatchObject({ type: "lock_unavailable" });
        expect(stopped.routes.map(({ pages }) => pages)).toEqual([0]);
        expect(await proofRows(db)).toEqual(before);
      });
    });

    test("a proof revoked between the run's first reading and its renewal is walked again, not taken as current", async () => {
      await withDb(async (db) => {
        const fixture = await standPair(db);
        await run(db, fixture, { onlyRequested: true });
        // Fresh, so the renewal leaves it alone; revoked just before the
        // renewal's transaction (the run's third), after its first reading.
        let calls = 0;
        const revokingRunner = async <T>(
          work: (tx: Transaction) => Promise<T>,
        ): Promise<T> => {
          calls += 1;
          if (calls === 3) {
            await runnerOf(db)(
              async (tx) =>
                await revokeCorpusIndexRouteProofTx(
                  tx,
                  POL_ROUTE,
                  "present_drift",
                ),
            );
          }
          return await runnerOf(db)(work);
        };
        const ran = await run(db, fixture, {
          runInTransaction: revokingRunner,
          selection: renewalOf([POL_V10]),
        });
        expect(calls).toBeGreaterThan(3);
        expect(ran.stop).toEqual({ type: "all_current" });
        // The revoked route was walked and proven again by a new pass.
        expect(pagesOf(ran)[POL_V10]).toBeGreaterThan(0);
        expect(await currentProofOf(db, POL_V10)).not.toBeNull();
      });
    });
  });
}
