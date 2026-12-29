import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import {
  allocateLegislationObservation,
  type LegislationCorpusDependencies,
  processLegislationDocument,
} from "@/api/handlers/legislation/ingestion";
import {
  LEGISLATION_WITHDRAWAL_BATCH_LIMIT,
  type LegislationDocumentWithdrawal,
  type LegislationWithdrawal,
  withdrawLegislationDocuments,
  withdrawLegislationVersions,
} from "@/api/handlers/legislation/withdrawal";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * The census's withdrawal: a compare-and-set tombstone that erases the
 * version's search projection in the same transaction, replays as a no-op,
 * never overwrites a newer observation, and is lifted in place by a live
 * listing of the version.
 */

const SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000000e01",
);
const NAMESPACE = "esel";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

const corpus = {
  mode: "dual-write",
  write: async (input) => {
    const plan = planCorpusDocumentWrite(input);
    return Result.ok(
      plan.type === "put"
        ? { type: "written" as const, written: plan.written }
        : plan,
    );
  },
} satisfies LegislationCorpusDependencies;

const iriOf = (act: string) =>
  `https://example.test/esel-esb/eli/cz/sb/${act}/2020-01-01`;

const version = (act: string, text = `§ 1 Act ${act}`) =>
  ({
    sourceId: SOURCE_ID,
    eli: `eli/cz/sb/${act}`,
    title: `Act ${act}`,
    country: "CZE",
    language: "cs",
    version: {
      type: "consolidation",
      validFrom: "2020-01-01",
      end: { type: "exclusive", on: "2024-01-01" },
    },
    expression: { publisherId: `${NAMESPACE}:${iriOf(act)}` },
    fulltext: text,
    metadata: { versionIri: iriOf(act) },
    rawHash: `raw-${act}-${text}`,
  }) satisfies LegislationDocumentInput;

const store = async (input: LegislationDocumentInput) => {
  const result = await processSingleLegislationDocument(input, scopedDb, {
    corpus,
  });
  return result.type === "stored"
    ? result
    : panic(`expected a stored version, got ${result.type}`);
};

const stateOf = async (id: SafeId<"legislationDocument">) =>
  (
    await db
      .select({
        disposition: legislationDocuments.windowDisposition,
        basis: legislationDocuments.windowDispositionBasis,
        validFrom: legislationDocuments.versionValidFrom,
        validTo: legislationDocuments.versionValidTo,
        sourceHash: legislationDocuments.sourceHash,
        payloadRevision: legislationDocuments.payloadRevision,
        updatedAt: legislationDocuments.updatedAt,
        action: corpusIndexProjectionStates.desiredAction,
        epoch: corpusIndexProjectionStates.desiredEpoch,
        fingerprint: corpusIndexProjectionStates.desiredFingerprint,
      })
      .from(legislationDocuments)
      .innerJoin(
        corpusIndexProjectionStates,
        eq(corpusIndexProjectionStates.entityId, legislationDocuments.id),
      )
      .where(eq(legislationDocuments.id, id))
  ).at(0) ?? panic("the version has no projection state");

const withdrawalOf = (
  input: ReturnType<typeof version>,
  observed: { payloadRevision: bigint; sourceHash: string | null },
  basis: LegislationWithdrawal["basis"] = "publisher-unlisted",
): LegislationWithdrawal => ({
  sourceId: input.sourceId,
  eli: input.eli,
  language: input.language,
  publisherId: input.expression.publisherId,
  basis,
  observedPayloadRevision: observed.payloadRevision,
  observedSourceHash: observed.sourceHash,
});

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  await db.insert(legislationSources).values({
    id: SOURCE_ID,
    adapterKey: "withdrawal-test",
    name: "Withdrawal test",
    expressionNamespace: NAMESPACE,
  });
  await db.insert(corpusIndexGenerations).values({
    family: "legislation",
    generation: "legislation_v2",
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.legislation_v2,
    ),
    status: "building",
  });
});

afterAll(async () => {
  await client.close();
});

test("a withdrawal erases the projection in its own transaction, replays as a no-op, and a live listing restores the version in place", async () => {
  const input = version("2017/94");
  const stored = await store(input);
  const listed = await stateOf(stored.id);

  const [withdrawn] = await withdrawLegislationVersions(
    [withdrawalOf(input, listed)],
    scopedDb,
    await allocateLegislationObservation(SOURCE_ID, scopedDb),
  );
  const tombstone = await stateOf(stored.id);
  // The census re-sends what it decided; the row has moved on since.
  const [replayed] = await withdrawLegislationVersions(
    [withdrawalOf(input, listed)],
    scopedDb,
    await allocateLegislationObservation(SOURCE_ID, scopedDb),
  );
  const afterReplay = await stateOf(stored.id);
  const relisted = await store({ ...input, origin: "live" });
  const restored = await stateOf(stored.id);
  const relistedAgain = await store({ ...input, origin: "live" });

  expect(listed).toMatchObject({ disposition: "effective", action: "upsert" });
  expect(withdrawn).toEqual({ type: "withdrawn", id: stored.id });
  // Erased with no ingest in between, the window and dedup hash kept.
  expect(tombstone).toMatchObject({
    disposition: "withdrawn",
    basis: "publisher-unlisted",
    validFrom: listed.validFrom,
    validTo: listed.validTo,
    sourceHash: listed.sourceHash,
    payloadRevision: listed.payloadRevision + 1n,
    action: "erase",
    epoch: listed.epoch + 1n,
    fingerprint: null,
  });
  expect(replayed).toEqual({ type: "unchanged", id: stored.id });
  expect(afterReplay).toEqual(tombstone);
  // The identical listing gets past the unchanged-hash skip, keeps the UUID
  // and brings back the very projection the version had.
  expect(relisted).toMatchObject({ id: stored.id, skipped: false });
  expect(restored).toMatchObject({
    disposition: "effective",
    basis: null,
    sourceHash: listed.sourceHash,
    action: "upsert",
    fingerprint: listed.fingerprint,
  });
  expect(relistedAgain).toMatchObject({ id: stored.id, skipped: true });
  expect(await stateOf(stored.id)).toEqual(restored);
});

test("a withdrawal decided before a newer observation writes nothing, whatever the observation changed", async () => {
  // A new wording moves the payload revision; a new title alone moves only
  // the source hash.
  const newerObservations = [
    ["2018/95", { fulltext: "§ 1 Amended wording." }, true],
    ["2018/96", { title: "Retitled act" }, false],
  ] as const;
  for (const [act, change, revisionMoves] of newerObservations) {
    const input = version(act);
    const stored = await store(input);
    const observed = await stateOf(stored.id);
    await store({ ...input, ...change, rawHash: `${input.rawHash}-newer` });
    const newer = await stateOf(stored.id);

    const [stale] = await withdrawLegislationVersions(
      [withdrawalOf(input, observed)],
      scopedDb,
      await allocateLegislationObservation(SOURCE_ID, scopedDb),
    );

    // The fixture reaches both halves of the compare-and-set.
    expect(newer.sourceHash).not.toBe(observed.sourceHash);
    expect(newer.payloadRevision !== observed.payloadRevision).toBe(
      revisionMoves,
    );
    expect(stale).toEqual({
      type: "stale",
      id: stored.id,
      payloadRevision: newer.payloadRevision,
      sourceHash: newer.sourceHash,
    });
    expect(await stateOf(stored.id)).toEqual(newer);
  }
});

test("a version removed after its lookup is missing, and the rest of the batch still applies", async () => {
  const removed = version("2021/98");
  const kept = version("2021/99");
  const removedId = (await store(removed)).id;
  const keptId = (await store(kept)).id;
  const [removedState, keptState] = [
    await stateOf(removedId),
    await stateOf(keptId),
  ];
  // The row goes right after the first lookup, before its transaction.
  let calls = 0;
  const removing: ScopedDb = async (fn) => {
    const result = await scopedDb(fn);
    calls += 1;
    if (calls === 1) {
      await db
        .delete(legislationDocuments)
        .where(eq(legislationDocuments.id, removedId));
    }
    return result;
  };

  const outcomes = await withdrawLegislationVersions(
    [withdrawalOf(removed, removedState), withdrawalOf(kept, keptState)],
    removing,
    await allocateLegislationObservation(SOURCE_ID, scopedDb),
  );

  expect(outcomes).toEqual([
    { type: "missing" },
    { type: "withdrawn", id: keptId },
  ]);
});

test("a withdrawal recorded without its projection is erased by the next one", async () => {
  const input = version("2019/96");
  const stored = await store(input);
  // A tombstone written outside the writer, so its projection still says
  // upsert.
  await db
    .update(legislationDocuments)
    .set({
      windowDisposition: "withdrawn",
      windowDispositionBasis: "publisher-unlisted",
    })
    .where(eq(legislationDocuments.id, stored.id));
  const unsynced = await stateOf(stored.id);

  const [replayed] = await withdrawLegislationVersions(
    [withdrawalOf(input, unsynced)],
    scopedDb,
    await allocateLegislationObservation(SOURCE_ID, scopedDb),
  );

  expect(unsynced.action).toBe("upsert");
  expect(replayed).toEqual({ type: "unchanged", id: stored.id });
  expect(await stateOf(stored.id)).toMatchObject({
    payloadRevision: unsynced.payloadRevision,
    action: "erase",
    fingerprint: null,
  });
});

test("a withdrawal names its version by id only, in bounded batches", async () => {
  const input = version("2020/97");
  const stored = await store(input);
  const listed = await stateOf(stored.id);

  const outcomes = await withdrawLegislationVersions(
    [
      // Another language of the same work, and an id no row carries.
      { ...withdrawalOf(input, listed), language: "en" },
      {
        ...withdrawalOf(input, listed),
        publisherId: `${NAMESPACE}:${iriOf("2020/97-other")}`,
      },
    ],
    scopedDb,
    await allocateLegislationObservation(SOURCE_ID, scopedDb),
  );
  const oversized = Array.from(
    { length: LEGISLATION_WITHDRAWAL_BATCH_LIMIT + 1 },
    () => withdrawalOf(input, listed),
  );

  expect(outcomes).toEqual([{ type: "missing" }, { type: "missing" }]);
  expect(await stateOf(stored.id)).toEqual(listed);
  // Bun's matcher type declares `.rejects.toThrow` as void; capture the
  // rejection explicitly so type-aware lint and the runtime agree.
  const observation = await allocateLegislationObservation(SOURCE_ID, scopedDb);
  const rejection: unknown = await Promise.allSettled([
    withdrawLegislationVersions(oversized, scopedDb, observation),
  ]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );
  expect(rejection).toBeInstanceOf(Error);
  expect(rejection).toMatchObject({
    message: expect.stringContaining("too many legislation withdrawals"),
  });
  expect(await stateOf(stored.id)).toEqual(listed);
});

/** A version with no publisher id, as a legacy-window source stores it. */
const unidentifiedVersion = (
  act: string,
  sourceId: SafeId<"legislationSource"> = SOURCE_ID,
) =>
  ({
    sourceId,
    eli: `eli/cz/sb/${act}`,
    title: `Act ${act}`,
    country: "CZE",
    language: "cs",
    version: {
      type: "consolidation",
      validFrom: "2020-01-01",
      end: { type: "exclusive", on: "2024-01-01" },
    },
    fulltext: `§ 1 Act ${act}`,
    rawHash: `raw-${act}`,
  }) satisfies LegislationDocumentInput;

const byId = (
  id: SafeId<"legislationDocument">,
  observed: { payloadRevision: bigint; sourceHash: string | null },
): LegislationDocumentWithdrawal => ({
  sourceId: SOURCE_ID,
  id,
  basis: "publisher-unlisted",
  observedPayloadRevision: observed.payloadRevision,
  observedSourceHash: observed.sourceHash,
});

test("a version with no publisher id is withdrawn by its own id, its projection erased in the same transaction", async () => {
  const stored = await store(unidentifiedVersion("2021/98"));
  const publisherId = (
    await db
      .select({ id: legislationDocuments.publisherExpressionId })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, stored.id))
  ).at(0)?.id;
  const listed = await stateOf(stored.id);

  const [stale] = await withdrawLegislationDocuments(
    [byId(stored.id, { ...listed, sourceHash: "read-before-a-change" })],
    scopedDb,
    await allocateLegislationObservation(SOURCE_ID, scopedDb),
  );
  const afterStale = await stateOf(stored.id);
  const [withdrawn] = await withdrawLegislationDocuments(
    [byId(stored.id, listed)],
    scopedDb,
    await allocateLegislationObservation(SOURCE_ID, scopedDb),
  );
  const tombstone = await stateOf(stored.id);
  const [replayed] = await withdrawLegislationDocuments(
    [byId(stored.id, listed)],
    scopedDb,
    await allocateLegislationObservation(SOURCE_ID, scopedDb),
  );

  expect(publisherId).toBeNull();
  expect(listed).toMatchObject({ disposition: "effective", action: "upsert" });
  expect(stale).toMatchObject({ type: "stale", id: stored.id });
  expect(afterStale).toEqual(listed);
  expect(withdrawn).toEqual({ type: "withdrawn", id: stored.id });
  expect(tombstone).toMatchObject({
    disposition: "withdrawn",
    basis: "publisher-unlisted",
    validFrom: listed.validFrom,
    validTo: listed.validTo,
    payloadRevision: listed.payloadRevision + 1n,
    action: "erase",
    epoch: listed.epoch + 1n,
    fingerprint: null,
  });
  expect(replayed).toEqual({ type: "unchanged", id: stored.id });
  expect(await stateOf(stored.id)).toEqual(tombstone);
});

test("a withdrawal by id reaches only its own source's rows", async () => {
  const otherSourceId = toSafeId<"legislationSource">(
    "0198e331-e578-7000-8000-000000000e02",
  );
  await db.insert(legislationSources).values({
    id: otherSourceId,
    adapterKey: "withdrawal-test-other",
    name: "Withdrawal test, other source",
  });
  const foreign = await store(unidentifiedVersion("2021/99", otherSourceId));
  const listed = await stateOf(foreign.id);

  const outcomes = await withdrawLegislationDocuments(
    [
      byId(foreign.id, listed),
      byId(
        toSafeId<"legislationDocument">("0198e331-e578-7000-8000-0000000000ff"),
        listed,
      ),
    ],
    scopedDb,
    await allocateLegislationObservation(SOURCE_ID, scopedDb),
  );

  expect(outcomes).toEqual([{ type: "missing" }, { type: "missing" }]);
  expect(await stateOf(foreign.id)).toEqual(listed);
});

test.each(["live", "withdrawal"] as const)(
  "a newer census wins when %s commits first",
  async (first) => {
    const input = version(first === "live" ? "2021/151" : "2021/152");
    const { id } = await store(input);
    const target = withdrawalOf(input, await stateOf(id));
    const live = await allocateLegislationObservation(SOURCE_ID, scopedDb);
    const census = await allocateLegislationObservation(SOURCE_ID, scopedDb);
    const list = async () =>
      await processLegislationDocument({ ...input, origin: "live" }, scopedDb, {
        observation: live,
        corpus,
      });
    if (first === "live") {
      await list();
    }
    expect(
      await withdrawLegislationVersions([target], scopedDb, census),
    ).toEqual([{ type: "withdrawn", id }]);
    if (first === "withdrawal") {
      await list();
    }
    expect(await stateOf(id)).toMatchObject({
      disposition: "withdrawn",
      action: "erase",
    });
    const older = await allocateLegislationObservation(SOURCE_ID, scopedDb);
    await store({ ...input, origin: "live" });
    const current = await stateOf(id);
    expect(
      await withdrawLegislationVersions(
        [withdrawalOf(input, current)],
        scopedDb,
        older,
      ),
    ).toEqual([expect.objectContaining({ type: "stale" })]);
    expect(await stateOf(id)).toEqual(current);
  },
);

test(
  "interleaved statute pages retain the newest successful observation per version",
  async () => {
    let run = 0;
    await assertProperty(
      "interleaved statute pages retain the newest successful observation per version",
      fc.asyncProperty(
        fc.array(
          fc.tuple(
            fc.shuffledSubarray([0, 1, 2], { minLength: 3 }),
            fc.array(fc.constantFrom("live", "withdraw", "fail"), {
              minLength: 3,
              maxLength: 3,
            }),
          ),
          { minLength: 5, maxLength: 8 },
        ),
        async (schedules) => {
          run += 1;
          const inputs = schedules.map((_, index) =>
            version(`2024/${run * 100 + index}`),
          );
          const allocate = async () =>
            await allocateLegislationObservation(SOURCE_ID, scopedDb);
          const initial = await allocate();
          const documents = [];
          for (const input of inputs) {
            const result = await processLegislationDocument(input, scopedDb, {
              observation: initial,
              corpus,
            });
            if (result.type !== "stored") {
              panic("Missing initial version");
            }
            documents.push({ input, id: result.id });
          }
          const pages = [await allocate(), await allocate(), await allocate()];
          for (const [index, [schedule, actions]] of schedules.entries()) {
            const { input, id } =
              documents.at(index) ?? panic("Missing document");
            for (const writer of schedule) {
              const observation = pages.at(writer) ?? panic("Missing page");
              const action = actions.at(writer);
              if (action === "withdraw") {
                await withdrawLegislationVersions(
                  [withdrawalOf(input, await stateOf(id))],
                  scopedDb,
                  observation,
                );
              } else {
                const result = await processLegislationDocument(
                  {
                    ...input,
                    origin: "live",
                    fulltext: `§ 1 Znění ${writer}`,
                    rawHash: `raw-${writer}`,
                  },
                  scopedDb,
                  {
                    observation,
                    corpus:
                      action === "fail"
                        ? {
                            ...corpus,
                            write: async () => {
                              throw new Error("Upload interrupted");
                            },
                          }
                        : corpus,
                  },
                );
                expect(result.type).toBe(
                  action === "fail" ? "corpus-write-failed" : "stored",
                );
              }
            }
            const winner = actions.findLastIndex((action) => action !== "fail");
            const withdrawn =
              winner !== -1 && actions.at(winner) === "withdraw";
            const [row] = await db
              .select({
                order: legislationDocuments.sourceObservationOrder,
                text: legislationDocuments.fulltext,
              })
              .from(legislationDocuments)
              .where(eq(legislationDocuments.id, id));
            expect(row?.order).toBe(initial.order + BigInt(winner + 1));
            if (!withdrawn) {
              expect(row?.text).toBe(
                winner === -1 ? input.fulltext : `§ 1 Znění ${winner}`,
              );
            }
            expect((await stateOf(id)).action).toBe(
              withdrawn ? "erase" : "upsert",
            );
          }
          const [source] = await db
            .select({ order: legislationSources.observationOrder })
            .from(legislationSources)
            .where(eq(legislationSources.id, SOURCE_ID));
          expect(source?.order).toBe(initial.order + 3n);
        },
      ),
      { numRuns: 6, seed: 20_261_213 },
    );
  },
  propertyTestTimeout(20_000),
);
