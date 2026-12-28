/**
 * Route modes against the real schema: an erase-only route of a whole
 * generation takes no new content for its jurisdiction (bulk writes, canonical
 * writes, sweeps and the seeding walk alike), keeps every copy it holds until
 * an erasure removes it, and is what lets a bulk load of that jurisdiction
 * past `refuseWholeCorpusGenerationUpsertsTx`.
 */
import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerationRouteModes,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  systemAuditRuns,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import * as aggregateLock from "@/api/lib/db/aggregate-lock";
import { rewalkBuildingTargetBatchTx } from "@/api/lib/legal-search/case-law-building-target-rewalk";
import type { CorpusIndexRouteMode } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  attestCorpusIndexGroupEnrollmentTx,
  bindCorpusIndexGroupEnrollmentTx,
} from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import * as projectedGenerations from "@/api/lib/legal-search/corpus-index-projected-generations";
import {
  corpusIndexCaseLawWalkScope,
  corpusIndexGenerationAccepts,
  CorpusIndexWholeGenerationUpsertsError,
  readCorpusIndexGenerationRouteModesTx,
  readCorpusIndexStaleHeldCopiesTx,
  readCorpusIndexUpsertingGenerationsTx,
  readProjectedCorpusIndexGenerationsTx,
  refuseWholeCorpusGenerationUpsertsTx,
  setCorpusIndexRouteModeTx,
} from "@/api/lib/legal-search/corpus-index-projected-generations";
import { bootstrapCorpusProjectionDesiredStateBatchTx } from "@/api/lib/legal-search/corpus-index-projection-bootstrap";
import { buildCorpusProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";
import {
  advanceCorpusProjectionDesiredStateTx,
  ensureCorpusProjectionDesiredStateTx,
  lockActiveCorpusProjectionSourceTx,
  reconcileCorpusProjectionDesiredStatesTx,
  reconcileCorpusProjectionDesiredStateTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { readReservedCorpusProjectionMaterialsTx } from "@/api/lib/legal-search/corpus-index-projection-materials";
import {
  CORPUS_PROJECTION_LEASE_MAX_MS,
  reserveCorpusProjectionIntentsTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { advanceCorpusIndexRouteDateWalkTx } from "@/api/lib/legal-search/corpus-index-route-date-walk";
import {
  advanceCorpusIndexGenerationSeedingTx,
  readCorpusIndexRouteSeedingsTx,
} from "@/api/lib/legal-search/corpus-index-route-seeding";
import {
  lockCaseLawProjectabilitySourcesTx,
  projectCaseLawDecisionsTx,
} from "@/api/lib/legal-search/corpus-projectability-write";
import { logger } from "@/api/lib/observability/logger";
import { CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000501",
);
const decisionId = (n: number) =>
  toSafeId<"caseLawDecision">(
    `0198e331-e578-7000-8000-${String(600 + n).padStart(12, "0")}`,
  );

/** A whole generation (every jurisdiction) and a partial one (USA only). */
const WHOLE = "case_law_v11";
const PARTIAL = "case_law_v13";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const inTx = async <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
  await db.transaction(async (tx) => await work(testTransaction(tx)));

const register = async (
  generation: "case_law_v10" | "case_law_v11" | "case_law_v12" | "case_law_v13",
  status: "building" | "serving" | "retired",
) => {
  const manifest = CORPUS_INDEX_MANIFESTS[generation];
  await db.insert(corpusIndexGenerations).values({
    family: manifest.family,
    generation,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(manifest),
    status,
  });
};

const setMode = async (
  generation: string,
  jurisdiction: string,
  mode: CorpusIndexRouteMode,
) =>
  await inTx(
    async (tx) =>
      await setCorpusIndexRouteModeTx(tx, {
        family: "case_law",
        generation,
        jurisdiction,
        mode,
        actor: "operator:test",
        reason: "route mode under test",
      }),
  );

const setModeOk = async (
  generation: string,
  jurisdiction: string,
  mode: CorpusIndexRouteMode,
) => {
  const set = await setMode(generation, jurisdiction, mode);
  if (set.isErr()) {
    return panic(`route mode refused: ${set.error.message}`);
  }
  return set.value;
};

const insertDecision = async (
  tx: Transaction,
  n: number,
  country: "USA" | "CZE",
) => {
  await tx.insert(caseLawDecisions).values({
    id: decisionId(n),
    sourceId: SOURCE_ID,
    ...(country === "USA"
      ? {
          caseNumber: `No. ${n}-1392`,
          court: "Supreme Court of the United States",
          courtId: "scotus",
        }
      : { caseNumber: `${n} As 1/2020`, court: "Nejvyšší správní soud" }),
    country,
    language: country === "USA" ? "en" : "cs",
    contentHash: String(n % 10).repeat(64),
  });
};

/** The canonical writer's projection step, in the writing transaction. */
const project = async (tx: Transaction, n: number) => {
  const subject = { family: "case_law", entityId: decisionId(n) } as const;
  const lock =
    (await lockActiveCorpusProjectionSourceTx(tx, subject)) ??
    panic("expected an active projection");
  await synchronizeLockedCorpusProjectionDesiredStateTx(tx, { lock, subject });
};

const writeDecision = async (n: number, country: "USA" | "CZE") =>
  await inTx(async (tx) => {
    await insertDecision(tx, n, country);
    await project(tx, n);
  });

const changeDecision = async (
  n: number,
  change: Partial<typeof caseLawDecisions.$inferInsert>,
) =>
  await inTx(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set(change)
      .where(eq(caseLawDecisions.id, decisionId(n)));
    await project(tx, n);
  });

const statesOf = async (generation: string) =>
  await db
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      action: corpusIndexProjectionStates.desiredAction,
      epoch: corpusIndexProjectionStates.desiredEpoch,
      fingerprint: corpusIndexProjectionStates.desiredFingerprint,
      indexId: corpusIndexProjectionStates.desiredIndexId,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.generation, generation))
    .orderBy(asc(corpusIndexProjectionStates.entityId));

const stateOf = async (generation: string, n: number) =>
  (await statesOf(generation)).find(
    ({ entityId }) => entityId === decisionId(n),
  );

/** A canonical content change, as its writer advances it. */
const changeContent = async (n: number, hash: string) =>
  await inTx(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ contentHash: hash.repeat(64) })
      .where(eq(caseLawDecisions.id, decisionId(n)));
    await advanceCorpusProjectionDesiredStateTx(tx, {
      family: "case_law",
      entityId: decisionId(n),
    });
  });

/** The stale-held events `work` logs, in order. */
const staleHeldEvents = async (work: () => Promise<unknown>) => {
  const info = spyOn(logger, "info");
  try {
    await work();
    return info.mock.calls.flatMap(([event, fields]) =>
      event === "corpus_index.stale_held_copy" ? [fields] : [],
    );
  } finally {
    info.mockRestore();
  }
};

/**
 * The generations each held-copy probe of a row asks for, while `capture`
 * is on: the one statement that reads only a state's generation, desired
 * epoch and desired index.
 */
const probed: string[][] = [];
let capture = false;
const HELD_COPY_PROBE =
  'select "generation", "desired_epoch", "desired_index_id" from "corpus_index_projection_states"';
/** Every statement run while `captureQueries` is on. */
const queries: string[] = [];
let captureQueries = false;

// timeout: builds the PGlite schema from every migration.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({
    client,
    logger: {
      logQuery: (query, params) => {
        if (captureQueries) {
          queries.push(query);
        }
        if (capture && query.startsWith(HELD_COPY_PROBE)) {
          probed.push(
            params.filter(
              (param): param is string =>
                typeof param === "string" && param.startsWith("case_law_v"),
            ),
          );
        }
      },
    },
  });
}, 120_000);

beforeEach(async () => {
  await db.delete(corpusIndexProjectionIntents).where(sql`true`);
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.delete(systemAuditRuns).where(sql`true`);
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "route-modes",
    name: "Route modes",
  });
});

afterAll(async () => {
  await client.close();
});

test("a bulk write of a USA decision leaves an erase-only whole generation alone and upserts the partial one", async () => {
  await register(WHOLE, "serving");
  await register(PARTIAL, "building");
  await setModeOk(WHOLE, "USA", "erase-only");

  await inTx(async (tx) => {
    await insertDecision(tx, 1, "USA");
    await insertDecision(tx, 2, "CZE");
    const ids = [decisionId(1), decisionId(2)];
    const lock =
      (await lockCaseLawProjectabilitySourcesTx(tx, ids)) ??
      panic("expected an active projection");
    await projectCaseLawDecisionsTx(tx, lock, ids);
  });

  // The whole generation still takes every other jurisdiction.
  expect(
    (await statesOf(WHOLE)).map(({ entityId, action }) => [entityId, action]),
  ).toEqual([[decisionId(2), "upsert"]]);
  expect(
    (await statesOf(PARTIAL)).map(({ entityId, action }) => [entityId, action]),
  ).toEqual([[decisionId(1), "upsert"]]);
});

test("an erasure still reaches a copy the erase-only generation holds", async () => {
  await register(WHOLE, "serving");
  await register(PARTIAL, "building");
  await writeDecision(1, "USA");
  expect((await stateOf(WHOLE, 1))?.action).toBe("upsert");
  await setModeOk(WHOLE, "USA", "erase-only");

  await changeDecision(1, {
    redactedAt: new Date("2026-12-01T00:00:00.000Z"),
    contentHash: null,
  });

  expect((await stateOf(WHOLE, 1))?.action).toBe("erase");
  expect((await stateOf(PARTIAL, 1))?.action).toBe("erase");
});

test("the seeding guard expects no state in an erase-only route and still fails a missing one elsewhere", async () => {
  await register(WHOLE, "serving");
  await register(PARTIAL, "building");
  await setModeOk(WHOLE, "USA", "erase-only");

  // Settled with a state in the partial generation only: commits.
  await writeDecision(1, "USA");
  expect(await stateOf(WHOLE, 1)).toBeUndefined();
  expect((await stateOf(PARTIAL, 1))?.action).toBe("upsert");

  // A Czech decision committed with no state in the whole generation fails.
  const [inserted] = await Promise.allSettled([
    inTx(async (tx) => {
      await insertDecision(tx, 2, "CZE");
    }),
  ]);
  const committed =
    inserted.status === "fulfilled" ? "committed" : String(inserted.reason);
  expect(committed).toContain(
    "committed with no desired state in active generation case_law_v11",
  );
});

const TO_USA = (n: number) =>
  ({
    country: "USA",
    language: "en",
    caseNumber: `No. ${String(n)}-1392`,
    court: "Supreme Court of the United States",
    courtId: "scotus",
  }) as const;

const TO_CZE = (n: number) =>
  ({
    country: "CZE",
    language: "cs",
    caseNumber: `${String(n)} As 1/2020`,
    court: "Nejvyšší správní soud",
    courtId: null,
  }) as const;

test("a decision moved into an erase-only jurisdiction erases the copy its old route holds", async () => {
  await register(WHOLE, "serving");
  await register(PARTIAL, "building");
  await writeDecision(1, "CZE");
  await writeDecision(2, "CZE");
  expect((await stateOf(WHOLE, 1))?.indexId).toBe("case_law_v11_cze");
  await setModeOk(WHOLE, "USA", "erase-only");

  const events = await staleHeldEvents(async () => {
    // One move through its canonical writer, one through the bulk writer.
    await changeDecision(1, TO_USA(1));
    await inTx(async (tx) => {
      await tx
        .update(caseLawDecisions)
        .set(TO_USA(2))
        .where(eq(caseLawDecisions.id, decisionId(2)));
      const ids = [decisionId(2)];
      const lock =
        (await lockCaseLawProjectabilitySourcesTx(tx, ids)) ??
        panic("expected an active projection");
      await projectCaseLawDecisionsTx(tx, lock, ids);
    });
  });

  for (const n of [1, 2]) {
    // The copy under the Czech index is erased, not kept as a USA copy.
    expect(await stateOf(WHOLE, n)).toMatchObject({
      action: "erase",
      indexId: null,
    });
    expect(await stateOf(PARTIAL, n)).toMatchObject({
      action: "upsert",
      indexId: "case_law_v13_usa",
    });
  }
  // An erasure, not a copy kept behind its row.
  expect(events).toEqual([]);
});

test("a decision moved out of an erase-only jurisdiction is upserted into its new route", async () => {
  await register(WHOLE, "serving");
  await register(PARTIAL, "building");
  await writeDecision(1, "USA");
  await setModeOk(WHOLE, "USA", "erase-only");
  expect((await stateOf(WHOLE, 1))?.indexId).toBe("case_law_v11_usa");

  await changeDecision(1, TO_CZE(1));

  expect(await stateOf(WHOLE, 1)).toMatchObject({
    action: "upsert",
    indexId: "case_law_v11_cze",
  });
  // The partial generation no longer covers the row: its copy is erased.
  expect((await stateOf(PARTIAL, 1))?.action).toBe("erase");
});

test("a sweep over a USA decision writes no upsert into the erase-only generation", async () => {
  await register(WHOLE, "serving");
  await register(PARTIAL, "building");
  await writeDecision(1, "USA");
  await setModeOk(WHOLE, "USA", "erase-only");
  await writeDecision(2, "USA");
  const held = await stateOf(WHOLE, 1);

  // A content change the sweep finds, as a repair after a projector change.
  await inTx(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING}, 'off', true)`,
    );
    await tx
      .update(caseLawDecisions)
      .set({ contentHash: "c".repeat(64) })
      .where(eq(caseLawDecisions.id, decisionId(2)));
  });
  const swept = await inTx(
    async (tx) =>
      await reconcileCorpusProjectionDesiredStatesTx(tx, [
        { family: "case_law", entityId: decisionId(1) },
        { family: "case_law", entityId: decisionId(2) },
      ]),
  );
  expect([...swept.keys()].toSorted()).toEqual([decisionId(1), decisionId(2)]);
  const single = await inTx(
    async (tx) =>
      await reconcileCorpusProjectionDesiredStateTx(tx, {
        family: "case_law",
        entityId: decisionId(2),
      }),
  );
  expect(single.isOk()).toBe(true);

  expect(await stateOf(WHOLE, 2)).toBeUndefined();
  expect(await stateOf(WHOLE, 1)).toEqual(held);
  expect((await statesOf(PARTIAL)).map(({ entityId }) => entityId)).toEqual([
    decisionId(1),
    decisionId(2),
  ]);
});

test("setting a mode writes no projection state and refuses what has no route", async () => {
  await register(WHOLE, "serving");
  await register(PARTIAL, "building");
  await register("case_law_v12", "retired");
  await writeDecision(1, "USA");
  await writeDecision(2, "CZE");
  const states = await db
    .select()
    .from(corpusIndexProjectionStates)
    .orderBy(
      asc(corpusIndexProjectionStates.generation),
      asc(corpusIndexProjectionStates.entityId),
    );
  const epochs = await db
    .select({
      id: caseLawDecisions.id,
      epoch: caseLawDecisions.projectionEpoch,
    })
    .from(caseLawDecisions)
    .orderBy(asc(caseLawDecisions.id));

  expect(await setModeOk(WHOLE, "USA", "erase-only")).toEqual({
    before: "upsert",
    after: "erase-only",
    changed: true,
  });
  // The same mode again writes nothing.
  expect(await setModeOk(WHOLE, "USA", "erase-only")).toEqual({
    before: "erase-only",
    after: "erase-only",
    changed: false,
  });

  expect(
    await db
      .select()
      .from(corpusIndexProjectionStates)
      .orderBy(
        asc(corpusIndexProjectionStates.generation),
        asc(corpusIndexProjectionStates.entityId),
      ),
  ).toEqual(states);
  expect(
    await db
      .select({
        id: caseLawDecisions.id,
        epoch: caseLawDecisions.projectionEpoch,
      })
      .from(caseLawDecisions)
      .orderBy(asc(caseLawDecisions.id)),
  ).toEqual(epochs);
  expect(
    await db
      .select({
        mode: corpusIndexGenerationRouteModes.mode,
        actor: corpusIndexGenerationRouteModes.actor,
      })
      .from(corpusIndexGenerationRouteModes),
  ).toEqual([{ mode: "erase-only", actor: "operator:test" }]);
  expect(
    await db
      .select({ counts: systemAuditRuns.counts })
      .from(systemAuditRuns)
      .where(eq(systemAuditRuns.actor, "system:corpus-index-route-mode")),
  ).toEqual([{ counts: { eraseOnly: 1 } }]);

  const refusals = await Promise.all(
    (
      [
        [PARTIAL, "CZE"],
        ["case_law_v12", "USA"],
        ["case_law_v9", "CZE"],
        [WHOLE, "XYZ"],
      ] as const
    ).map(async ([generation, jurisdiction]) => {
      const set = await setMode(generation, jurisdiction, "erase-only");
      return set.isErr() &&
        set.error._tag === "CorpusIndexRouteModeRefusedError"
        ? set.error.reason
        : "set";
    }),
  );
  expect(refusals).toEqual([
    "uncovered_jurisdiction",
    "retired",
    "not_registered",
    "undeclared_jurisdiction",
  ]);
  expect(await db.select().from(corpusIndexGenerationRouteModes)).toHaveLength(
    1,
  );
});

test("an erase-only route is final: setting it back to upsert is refused and changes nothing", async () => {
  await register(WHOLE, "building");
  // Decisions that predate the generation, which the walk exists to find.
  await inTx(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING}, 'off', true)`,
    );
    await insertDecision(tx, 1, "USA");
    await insertDecision(tx, 2, "CZE");
  });
  const target = { family: "case_law", generation: WHOLE } as const;
  const walk = async () => {
    for (let page = 0; page < 10; page += 1) {
      // db-await-in-loop: each page is its own transaction, in order.
      const advanced = await inTx(
        async (tx) =>
          await advanceCorpusIndexGenerationSeedingTx(tx, target, {
            limit: 10,
          }),
      );
      if (advanced.type === "completed" || advanced.type === "complete") {
        return;
      }
    }
    panic("the walk did not complete");
  };
  const usaRoute = async () =>
    (
      await inTx(async (tx) => await readCorpusIndexRouteSeedingsTx(tx, target))
    )?.routes.find(({ indexId }) => indexId === "case_law_v11_usa");

  await walk();
  expect((await usaRoute())?.state).toBe("seeded");

  await setModeOk(WHOLE, "USA", "erase-only");
  // An erase-only jurisdiction is not routed: nothing expects it seeded.
  expect(await usaRoute()).toBeUndefined();

  const modeRows = async () =>
    await db
      .select({
        jurisdiction: corpusIndexGenerationRouteModes.jurisdiction,
        mode: corpusIndexGenerationRouteModes.mode,
        actor: corpusIndexGenerationRouteModes.actor,
        reason: corpusIndexGenerationRouteModes.reason,
        setAt: corpusIndexGenerationRouteModes.setAt,
      })
      .from(corpusIndexGenerationRouteModes);
  const rowsBefore = await modeRows();
  const statesBefore = await statesOf(WHOLE);

  // Erase-only is final: the copies it kept are behind their rows.
  const back = await setMode(WHOLE, "USA", "upsert");
  expect(
    back.isErr() && back.error._tag === "CorpusIndexRouteModeRefusedError"
      ? back.error.reason
      : "set",
  ).toBe("erase_only_is_final");
  expect(back.isErr() ? back.error.message : "").toContain(
    "Register a new generation that covers USA",
  );
  expect(await modeRows()).toEqual(rowsBefore);
  expect(await statesOf(WHOLE)).toEqual(statesBefore);
  expect(await usaRoute()).toBeUndefined();
  expect(
    await db
      .select({ counts: systemAuditRuns.counts })
      .from(systemAuditRuns)
      .where(eq(systemAuditRuns.actor, "system:corpus-index-route-mode")),
  ).toHaveLength(1);
});

test("a content change keeps the copy an erase-only generation holds, and the stale-held count reads it", async () => {
  await register(WHOLE, "serving");
  await register(PARTIAL, "building");
  await writeDecision(1, "USA");
  await setModeOk(WHOLE, "USA", "erase-only");
  const held = await stateOf(WHOLE, 1);
  const before = await stateOf(PARTIAL, 1);
  // A derived upsert, not a quarantine seed.
  expect(held?.fingerprint).not.toBe("0".repeat(64));
  const staleHeld = async () =>
    await inTx(
      async (tx) =>
        await readCorpusIndexStaleHeldCopiesTx(tx, {
          generation: WHOLE,
          jurisdiction: "USA",
        }),
    );
  expect(await staleHeld()).toEqual({ count: 0, bound: "exact" });

  // A canonical content change, as its writer advances it: one copy left
  // stale, counted once for the writer call.
  const events = await staleHeldEvents(async () => await changeContent(1, "c"));
  expect(events).toEqual([
    { generation: WHOLE, jurisdiction: "USA", count: 1 },
  ]);

  // Not erased early, and not refreshed: the earlier copy stays served.
  expect(await stateOf(WHOLE, 1)).toEqual(held);
  const after =
    (await stateOf(PARTIAL, 1)) ?? panic("expected the partial state");
  expect(after.action).toBe("upsert");
  expect(after.epoch).toBeGreaterThan(before?.epoch ?? 0n);
  expect(await staleHeld()).toEqual({ count: 1, bound: "exact" });

  // A replay of the unchanged row moves no epoch, so it counts nothing.
  expect(
    await staleHeldEvents(async () => {
      await inTx(async (tx) => {
        await project(tx, 1);
      });
    }),
  ).toEqual([]);

  // A USA decision the whole generation never held, changed: nothing held.
  await writeDecision(2, "USA");
  expect(await stateOf(WHOLE, 2)).toBeUndefined();
  expect(
    await staleHeldEvents(async () => await changeContent(2, "d")),
  ).toEqual([]);

  // A Czech decision the whole generation takes: refreshed, not held.
  await writeDecision(3, "CZE");
  expect(
    await staleHeldEvents(async () => await changeContent(3, "e")),
  ).toEqual([]);
  expect((await stateOf(WHOLE, 3))?.epoch).toBe(2n);
});

test("a row whose jurisdiction has no erase-only route probes no held copy", async () => {
  await register(WHOLE, "serving");
  await setModeOk(WHOLE, "USA", "erase-only");
  await writeDecision(1, "USA");
  await writeDecision(2, "CZE");

  const probes = async (n: number) => {
    probed.length = 0;
    capture = true;
    try {
      await changeContent(n, "f");
    } finally {
      capture = false;
    }
    return [...probed];
  };
  // The USA row: one probe, for the erase-only route's copy.
  expect(await probes(1)).toEqual([[WHOLE]]);
  // The Czech row: the generation covers it and takes it, so nothing probed.
  expect(await probes(2)).toEqual([]);
});

test("a bulk load is refused while a whole generation upserts its jurisdiction", async () => {
  await register(WHOLE, "serving");
  await register(PARTIAL, "building");
  const admit = async (): Promise<unknown> => {
    const [outcome] = await Promise.allSettled([
      inTx(async (tx) => {
        await refuseWholeCorpusGenerationUpsertsTx(tx, "case_law", "USA");
        return await readCorpusIndexUpsertingGenerationsTx(
          tx,
          "case_law",
          "USA",
        );
      }),
    ]);
    return outcome.status === "fulfilled" ? outcome.value : outcome.reason;
  };

  const refused = await admit();
  expect(refused).toBeInstanceOf(CorpusIndexWholeGenerationUpsertsError);
  expect(refused).toMatchObject({ generations: [WHOLE] });

  await setModeOk(WHOLE, "USA", "erase-only");
  expect(await admit()).toEqual([{ generation: PARTIAL, whole: false }]);

  // A new whole generation that covers USA upserts it again.
  await register("case_law_v10", "building");
  expect(await admit()).toMatchObject({ generations: ["case_law_v10"] });

  // Another jurisdiction is not this route's concern.
  expect(
    await inTx(
      async (tx) =>
        await readCorpusIndexUpsertingGenerationsTx(tx, "case_law", "CZE"),
    ),
  ).toEqual([
    { generation: "case_law_v10", whole: true },
    { generation: WHOLE, whole: true },
  ]);
});

/** Decisions that predate the generation: no writer projected them. */
const insertPredating = async (rows: readonly [number, "USA" | "CZE"][]) =>
  await inTx(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING}, 'off', true)`,
    );
    for (const [n, country] of rows) {
      // db-await-in-loop: a handful of fixture rows, in order.
      await insertDecision(tx, n, country);
    }
  });

const bootstrapPage = async (generation: string) =>
  await inTx(
    async (tx) =>
      await bootstrapCorpusProjectionDesiredStateBatchTx(tx, {
        family: "case_law",
        generation,
        limit: 10,
        seedLimit: 10,
      }),
  );

const seededIds = async (generation: string) =>
  (await statesOf(generation)).map(({ entityId }) => entityId);

test("an erase-only route narrows a whole generation's walk by its jurisdiction alone", async () => {
  const whole = CORPUS_INDEX_MANIFESTS[WHOLE];
  const partial = CORPUS_INDEX_MANIFESTS[PARTIAL];
  const usaEraseOnly = [{ jurisdiction: "USA", mode: "erase-only" }] as const;
  // A whole generation stays unlisted; a partial one lists what it upserts.
  expect(corpusIndexCaseLawWalkScope(whole, [])).toEqual({
    countries: null,
    excluded: [],
  });
  expect(corpusIndexCaseLawWalkScope(whole, usaEraseOnly)).toEqual({
    countries: null,
    excluded: ["USA"],
  });
  expect(corpusIndexCaseLawWalkScope(partial, [])).toEqual({
    countries: ["USA"],
    excluded: [],
  });
  expect(corpusIndexCaseLawWalkScope(partial, usaEraseOnly)).toEqual({
    countries: [],
    excluded: [],
  });

  await register(WHOLE, "building");
  await insertPredating([
    [1, "USA"],
    [2, "CZE"],
  ]);
  await setModeOk(WHOLE, "USA", "erase-only");
  expect(
    await inTx(
      async (tx) =>
        await readCorpusIndexGenerationRouteModesTx(tx, {
          family: "case_law",
          generation: WHOLE,
        }),
    ),
  ).toEqual([{ jurisdiction: "USA", mode: "erase-only" }]);

  queries.length = 0;
  captureQueries = true;
  const page = await bootstrapPage(WHOLE).finally(() => {
    captureQueries = false;
  });
  expect(page).toMatchObject({
    status: "advanced",
    seededCount: 1,
    walkedCount: 1,
  });
  expect(await seededIds(WHOLE)).toEqual([decisionId(2)]);
  // The candidate read excludes the erase-only country and lists no other.
  const candidates = queries.filter((query) =>
    query.includes('for key share of "case_law_sources"'),
  );
  expect(candidates).toHaveLength(1);
  expect(candidates.at(0)).toContain('"case_law_decisions"."country" not in');
  expect(candidates.at(0)).not.toContain('"case_law_decisions"."country" in');
});

test("a bootstrap page seeds nothing when the route modes changed after it read its candidates", async () => {
  await register(WHOLE, "building");
  await insertPredating([
    [1, "USA"],
    [2, "CZE"],
  ]);
  await setModeOk(WHOLE, "USA", "erase-only");
  // The page's first read sees the modes from before the change; the read
  // under the fence sees the change.
  const read = spyOn(
    projectedGenerations,
    "readCorpusIndexGenerationRouteModesTx",
  ).mockImplementationOnce(async () => await Promise.resolve([]));
  try {
    expect(await bootstrapPage(WHOLE)).toMatchObject({ status: "busy" });
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    read.mockRestore();
  }
  expect(await statesOf(WHOLE)).toEqual([]);

  // The next page reads the change and walks without the erase-only route.
  expect(await bootstrapPage(WHOLE)).toMatchObject({
    status: "advanced",
    seededCount: 1,
  });
  expect(await seededIds(WHOLE)).toEqual([decisionId(2)]);
});

test("a bootstrap page does not seed a decision whose country moved into an erase-only route after the candidate read", async () => {
  await register(WHOLE, "building");
  await insertPredating([
    [1, "CZE"],
    [2, "CZE"],
  ]);
  await setModeOk(WHOLE, "USA", "erase-only");
  // Both decisions are candidates; the first moves to USA before the page
  // locks its rows, as a concurrent writer committing in between would.
  const original = aggregateLock.lockCaseLawBootstrapCandidateSources;
  const candidates = spyOn(
    aggregateLock,
    "lockCaseLawBootstrapCandidateSources",
  ).mockImplementationOnce(async (tx, options) => {
    const read = await original(tx, options);
    await tx
      .update(caseLawDecisions)
      .set({
        country: "USA",
        court: "Supreme Court of the United States",
        courtId: "scotus",
      })
      .where(eq(caseLawDecisions.id, decisionId(1)));
    return read;
  });
  // The locked read drops the moved row, so the page holds fewer rows than
  // it read and seeds nothing, as under any contention.
  try {
    expect(await bootstrapPage(WHOLE)).toMatchObject({
      status: "busy",
      seededCount: 0,
    });
  } finally {
    candidates.mockRestore();
  }
  expect(await seededIds(WHOLE)).toEqual([]);
  // The next page reads the moved decision as USA and walks past it.
  expect(await bootstrapPage(WHOLE)).toMatchObject({
    status: "advanced",
    seededCount: 1,
  });
  expect(await seededIds(WHOLE)).toEqual([decisionId(2)]);
});

test("seeding one generation refuses a row of its erase-only route", async () => {
  await register(WHOLE, "building");
  await insertPredating([
    [1, "USA"],
    [2, "CZE"],
  ]);
  await setModeOk(WHOLE, "USA", "erase-only");
  const ensure = async (n: number) =>
    await inTx(
      async (tx) =>
        await ensureCorpusProjectionDesiredStateTx(
          tx,
          { family: "case_law", entityId: decisionId(n) },
          WHOLE,
        ),
    );
  expect(
    await Promise.allSettled([ensure(1)]).then(([outcome]) => {
      if (outcome.status === "fulfilled") {
        return "seeded";
      }
      return outcome.reason instanceof Error ? outcome.reason.message : "";
    }),
  ).toContain(`case_law/${WHOLE} is erase-only for USA`);
  expect(await ensure(2)).toMatchObject({ created: true });
  expect(await seededIds(WHOLE)).toEqual([decisionId(2)]);
});

test("the building-target rewalk counts no row of an erase-only route, dry run as apply", async () => {
  await register(PARTIAL, "building");
  // Complete the date walk on the empty route so the id-ordered rewalk gate
  // admits the test's predating rows below.
  await inTx(
    async (tx) =>
      await advanceCorpusIndexRouteDateWalkTx(
        tx,
        {
          family: "case_law",
          generation: PARTIAL,
          indexId: "case_law_v13_usa",
        },
        { limit: 10 },
      ),
  );
  await insertPredating([
    [1, "USA"],
    [2, "USA"],
    [3, "CZE"],
  ]);
  const rewalk = async (mode: "dry_run" | "apply") =>
    await inTx(
      async (tx) =>
        await rewalkBuildingTargetBatchTx(tx, {
          generation: PARTIAL,
          afterEntityId: null,
          limit: 10,
          mode,
        }),
    );
  expect(await rewalk("dry_run")).toMatchObject({ inspected: 2, seeded: 2 });

  await setModeOk(PARTIAL, "USA", "erase-only");
  const nothing = {
    inspected: 0,
    seeded: 0,
    alreadySeeded: 0,
    nextAfterEntityId: null,
  };
  expect(await rewalk("dry_run")).toEqual({ mode: "dry_run", ...nothing });
  expect(await rewalk("apply")).toEqual({ mode: "apply", ...nothing });
  expect(await statesOf(PARTIAL)).toEqual([]);
});

test("a retiring generation with route modes is erase-only for every jurisdiction, and its modes go with it", async () => {
  await register(WHOLE, "serving");
  await writeDecision(1, "CZE");
  await setModeOk(WHOLE, "USA", "erase-only");
  await db
    .update(corpusIndexGenerations)
    .set({ status: "retiring" })
    .where(eq(corpusIndexGenerations.generation, WHOLE));

  const retiring =
    (
      await inTx(
        async (tx) =>
          await readProjectedCorpusIndexGenerationsTx(tx, "case_law"),
      )
    ).find(({ generation }) => generation === WHOLE) ??
    panic("expected the retiring generation");
  expect(
    ["USA", "CZE"].map((jurisdiction) =>
      corpusIndexGenerationAccepts(retiring, jurisdiction),
    ),
  ).toEqual(["erase-only", "erase-only"]);
  // A content change upserts nothing into it: the copy it holds stays.
  const held = await stateOf(WHOLE, 1);
  await changeContent(1, "7");
  expect(await stateOf(WHOLE, 1)).toEqual(held);

  await db
    .delete(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.generation, WHOLE));
  await db
    .delete(corpusIndexGenerations)
    .where(eq(corpusIndexGenerations.generation, WHOLE));
  expect(await db.select().from(corpusIndexGenerationRouteModes)).toEqual([]);
});

test("a copy is written at the decision's own epoch, which its desired state can trail", async () => {
  await register(PARTIAL, "building");
  // The group is under a contract of its own, so nothing is reserved for it
  // until its index is attested.
  await inTx(async (tx) => {
    const group = {
      manifest: CORPUS_INDEX_MANIFESTS[PARTIAL],
      indexGroup: "usa",
    };
    const { effectiveDigest } = await bindCorpusIndexGroupEnrollmentTx(
      tx,
      group,
    );
    await attestCorpusIndexGroupEnrollmentTx(tx, { ...group, effectiveDigest });
  });
  await inTx(async (tx) => {
    await insertDecision(tx, 1, "USA");
    await tx
      .update(caseLawDecisions)
      .set({ textS3Key: "legal-corpus/documents/jurisdiction=USA/1/text.zst" })
      .where(eq(caseLawDecisions.id, decisionId(1)));
    await project(tx, 1);
  });
  const desired =
    (await stateOf(PARTIAL, 1)) ?? panic("expected a desired state");
  // What another generation alone owes moves the decision's epoch only.
  const canonicalEpoch = desired.epoch + 3n;
  await db
    .update(caseLawDecisions)
    .set({ projectionEpoch: canonicalEpoch })
    .where(eq(caseLawDecisions.id, decisionId(1)));
  const { ready, rejected } = await inTx(
    async (tx) =>
      await readReservedCorpusProjectionMaterialsTx(tx, {
        leases: await reserveCorpusProjectionIntentsTx(tx, {
          family: "case_law",
          generation: PARTIAL,
          scope: { type: "route", indexId: "case_law_v13_usa" },
          limit: 1,
          leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
        }),
      }),
  );
  expect(rejected).toEqual([]);
  expect(ready).toHaveLength(1);
  const material = ready.at(0);
  if (material?.family !== "case_law") {
    panic("expected a case-law material");
  }
  expect(material.lease.epoch).toBe(desired.epoch);
  expect(material.projectionEpoch).toBe(canonicalEpoch);
  const documents = buildCorpusProjectionDocuments({
    family: material.family,
    manifest: material.manifest,
    input: material.input,
    payload: { text: "Opinion of the Court. See 42 U.S.C. § 1983.", ast: null },
    revision: material.lease.intentId,
    projectionEpoch: material.projectionEpoch,
  }).unwrap();
  expect(documents).toEqual([
    expect.objectContaining({
      epoch: Number(canonicalEpoch),
      provision_keys: ["42 U.S.C. 1983|s1983"],
    }),
  ]);
});
