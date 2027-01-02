import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { LEGISLATION_WINDOW_DISPOSITION_BASES } from "@stll/api-contract/legislation-expression";
import { StoredRawReadError } from "@stll/case-law-ingestion-core/ingestion-types";
import type { StoredRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { resolveStatuteExpression } from "@/api/handlers/legislation/by-eli";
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
import { zstdDecompressToStringBounded } from "@/api/lib/compression";
import { storedCorpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusContentHash,
  planCorpusDocumentWrite,
  readCorpusAst,
  readCorpusSections,
  readCorpusText,
  writeCorpusDocument,
} from "@/api/lib/legal-search/corpus-storage";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import {
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
  writeRawSourcePayload,
} from "@/api/lib/legal-search/raw-source-storage";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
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
/** Two indexes at once, as while a generation is built beside the served one. */
const GENERATIONS = ["legislation_v2", "legislation_v3"] as const;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let objectStore: ReturnType<typeof startFakeS3>;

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
        and(
          eq(corpusIndexProjectionStates.entityId, legislationDocuments.id),
          eq(corpusIndexProjectionStates.generation, GENERATIONS[0]),
        ),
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
  objectStore = startFakeS3();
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
  await db.insert(corpusIndexGenerations).values(
    GENERATIONS.map((generation) => ({
      family: "legislation" as const,
      generation,
      cluster: "q09" as const,
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS[generation],
      ),
      status: "building" as const,
    })),
  );
});

afterAll(async () => {
  objectStore.stop();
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
      fc.property(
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

type WithdrawalBasis = LegislationWithdrawal["basis"];

/** Total over the reasons: a new one does not compile until it is decided. */
const LIFTED_WHEN_LISTED = {
  "publisher-unlisted": true,
  "listed-not-stored": true,
  "deferred-promulgated": false,
  "taken-down": false,
} as const satisfies Record<WithdrawalBasis, boolean>;

const WITHDRAWAL_BASES = LEGISLATION_WINDOW_DISPOSITION_BASES.withdrawn;
const LIFTED_BASES = WITHDRAWAL_BASES.filter(
  (basis) => LIFTED_WHEN_LISTED[basis],
);

/** A readable act is `null`. */
const isLifted = (basis: WithdrawalBasis | null) =>
  basis !== null && LIFTED_WHEN_LISTED[basis];

/** One reading of an act: its text, sections and tree say the same words. */
const readingOf = (text: string) =>
  ({
    fulltext: text,
    sections: [{ index: 0, type: "unknown", title: null, text }],
    ast: {
      version: 1,
      source: { system: "esel", documentId: "", webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [
        {
          type: "paragraph",
          id: "p1",
          anchorId: "par_1",
          plainText: text,
          inlines: [{ type: "text", text }],
        },
      ],
    },
  }) satisfies Pick<LegislationDocumentInput, "fulltext" | "sections" | "ast">;

type Reading = ReturnType<typeof readingOf>;

const FIRST_READING = readingOf("106 Bq");
const NEW_READING = readingOf("10^6 Bq");

let acts = 0;
/** An act of its own, with the publisher's original it was read from. */
const actWithOriginal = () => {
  acts += 1;
  return {
    ...version(`2022/${acts}`),
    ...FIRST_READING,
    sourceRaw: `<p id="${acts}">10<sup>6</sup> Bq</p>`,
    origin: "live",
  } satisfies LegislationDocumentInput;
};

/** The same words in bytes the store does not have yet. */
const inNewEnvelope = (original: string) => `${original}<!-- again -->`;

/** Writes the real objects, so a test can open what the row names. */
const storing = {
  corpus: { mode: "dual-write", write: writeCorpusDocument },
  writeSourceRaw: writeRawSourcePayload,
} as const;

const nextObservation = async () =>
  await allocateLegislationObservation(SOURCE_ID, scopedDb);

const visit = async (
  input: LegislationDocumentInput,
  options: Parameters<typeof processSingleLegislationDocument>[2] = {},
) =>
  await processSingleLegislationDocument(input, scopedDb, {
    ...storing,
    ...options,
  });

const firstVisit = async (
  input: LegislationDocumentInput,
  options: Parameters<typeof visit>[1] = {},
) => {
  const result = await visit(input, options);
  return result.type === "stored"
    ? result.id
    : panic(`expected a stored act, got ${result.type}`);
};

const withdrawAs = async (
  input: ReturnType<typeof version>,
  id: SafeId<"legislationDocument">,
  basis: WithdrawalBasis,
  observation?: Awaited<ReturnType<typeof nextObservation>>,
) => {
  expect(
    await withdrawLegislationVersions(
      [withdrawalOf(input, await stateOf(id), basis)],
      scopedDb,
      observation ?? (await nextObservation()),
    ),
  ).toEqual([{ type: "withdrawn", id }]);
};

const originalKey = (data: string) =>
  rawSourcePayloadKey({
    owner: { family: RAW_SOURCE_FAMILY.LEGISLATION, sourceId: SOURCE_ID },
    data,
  });

const objectAt = (key: string): Uint8Array | null => {
  const stored = [...objectStore.objects].find(([address]) =>
    address.endsWith(`/${key}`),
  );
  return stored === undefined ? null : stored[1].bytes;
};

const originalAt = (key: string | null): string | null => {
  const bytes = key === null ? null : objectAt(key);
  return bytes === null ? null : new TextDecoder().decode(bytes);
};

/** An object's text as stored, which is what its content hash covers. */
const storedString = async (key: string | null) =>
  await zstdDecompressToStringBounded(
    (key === null ? null : objectAt(key)) ?? panic("no object to open"),
    1_000_000,
  );

const corpusSeams = {
  readObject: async ({ key }: { key: string }) =>
    await Promise.resolve(objectAt(key) ?? panic("a named object is missing")),
  readTombstones: async () => await Promise.resolve(new Set<string>()),
};

/**
 * What is stored, in the row and in the objects it names, what each index is
 * asked to hold, and whether a dated lookup finds the act.
 */
const outcomeOf = async (
  { eli }: LegislationDocumentInput,
  id: SafeId<"legislationDocument">,
) => {
  const [row] = await db
    .select({
      fulltext: legislationDocuments.fulltext,
      sections: legislationDocuments.sections,
      ast: legislationDocuments.documentAst,
      contentHash: legislationDocuments.contentHash,
      textS3Key: legislationDocuments.textS3Key,
      normalizedS3Key: legislationDocuments.normalizedS3Key,
      astS3Key: legislationDocuments.astS3Key,
      sourceRawS3Key: legislationDocuments.sourceRawS3Key,
      disposition: legislationDocuments.windowDisposition,
      basis: legislationDocuments.windowDispositionBasis,
    })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.id, id));
  if (row === undefined) {
    return panic("the act is gone");
  }
  const {
    fulltext,
    sections,
    ast,
    contentHash,
    textS3Key,
    normalizedS3Key,
    astS3Key,
    sourceRawS3Key,
    ...classification
  } = row;
  const objects =
    textS3Key === null || normalizedS3Key === null || astS3Key === null
      ? null
      : {
          fulltext: await readCorpusText(textS3Key, corpusSeams),
          sections: await readCorpusSections(normalizedS3Key, corpusSeams),
          ast: await readCorpusAst(astS3Key, corpusSeams),
        };
  const indexes = await db
    .select({
      generation: corpusIndexProjectionStates.generation,
      action: corpusIndexProjectionStates.desiredAction,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, id))
    .orderBy(asc(corpusIndexProjectionStates.generation));
  const read = await resolveStatuteExpression(
    { eli, asOf: "2021-01-01" },
    scopedDb,
    "pages",
  );
  return {
    ...classification,
    row: { fulltext, sections, ast },
    objects,
    hashOfObjects:
      objects === null
        ? null
        : storedCorpusContentHash({
            text: objects.fulltext,
            sections: await storedString(normalizedS3Key),
            ast: await storedString(astS3Key),
          }),
    contentHash,
    original: originalAt(sourceRawS3Key),
    sourceRawS3Key,
    indexes,
    readable: read.type === "expression" && read.id === id,
  };
};

type StoredAs = { reading: Reading; original: string };

const storedAs = ({ reading, original }: StoredAs) => {
  const hash = corpusContentHash({
    text: reading.fulltext,
    sections: reading.sections,
    ast: reading.ast,
  });
  return {
    row: reading,
    objects: reading,
    hashOfObjects: hash,
    contentHash: hash,
    original,
    sourceRawS3Key: originalKey(original),
  };
};

const inEveryIndex = (action: "upsert" | "erase") =>
  GENERATIONS.map((generation) => ({ generation, action }));

const READABLE = {
  disposition: "effective",
  basis: null,
  indexes: inEveryIndex("upsert"),
  readable: true,
} as const;

const withdrawn = (basis: WithdrawalBasis) =>
  ({
    disposition: "withdrawn",
    basis,
    indexes: inEveryIndex("erase"),
    readable: false,
  }) as const;

const readableAs = (stored: StoredAs) => ({ ...storedAs(stored), ...READABLE });

const withdrawnAs = (stored: StoredAs, basis: WithdrawalBasis) => ({
  ...storedAs(stored),
  ...withdrawn(basis),
});

const standsAs = (stored: StoredAs, basis: WithdrawalBasis | null) =>
  basis === null ? readableAs(stored) : withdrawnAs(stored, basis);

const ORIGINS = [
  "live",
  "bulk-snapshot",
  "stored-raw-replay",
  undefined,
] as const satisfies readonly LegislationDocumentInput["origin"][];

test.each(
  WITHDRAWAL_BASES.flatMap((basis) =>
    ORIGINS.map((origin) => ({ basis, origin })),
  ),
)(
  "an act withdrawn as $basis, its same original read anew by a visit of origin $origin",
  async ({ basis, origin }) => {
    const input = actWithOriginal();
    const original = input.sourceRaw;
    const before = { reading: FIRST_READING, original };
    const anew = { reading: NEW_READING, original };
    const id = await firstVisit(input);
    expect(await outcomeOf(input, id)).toEqual(readableAs(before));
    await withdrawAs(input, id, basis);
    expect(await outcomeOf(input, id)).toEqual(withdrawnAs(before, basis));
    const next = { ...input, ...NEW_READING, origin };

    const result = await visit(next);

    if (origin === "live" && isLifted(basis)) {
      expect(await outcomeOf(input, id)).toEqual(readableAs(anew));
      expect(result).toMatchObject({ type: "stored", id, skipped: false });
      // The same visit again is a fixed point.
      expect(await visit(next)).toMatchObject({
        type: "stored",
        skipped: true,
      });
      expect(await outcomeOf(input, id)).toEqual(readableAs(anew));
      return;
    }
    if (origin === "stored-raw-replay") {
      expect(result).toMatchObject({ type: "stored", id, skipped: false });
      expect(await outcomeOf(input, id)).toEqual(withdrawnAs(anew, basis));
      return;
    }
    expect(result).toMatchObject({ type: "text-held-for-reread", id });
    expect(await outcomeOf(input, id)).toEqual(withdrawnAs(before, basis));
  },
);

test.each(WITHDRAWAL_BASES)(
  "an act withdrawn as %s and listed again with the same original and reading",
  async (basis) => {
    const input = actWithOriginal();
    const id = await firstVisit(input);
    await withdrawAs(input, id, basis);

    expect(await visit(input)).toMatchObject({
      type: "stored",
      id,
      skipped: false,
    });
    expect(await outcomeOf(input, id)).toEqual(
      standsAs(
        { reading: FIRST_READING, original: input.sourceRaw },
        isLifted(basis) ? null : basis,
      ),
    );
  },
);

test("a readable act whose same original is read anew keeps its text", async () => {
  const input = actWithOriginal();
  const id = await firstVisit(input);

  expect(await visit({ ...input, ...NEW_READING })).toMatchObject({
    type: "text-held-for-reread",
    id,
  });
  expect(await outcomeOf(input, id)).toEqual(
    readableAs({ reading: FIRST_READING, original: input.sourceRaw }),
  );
});

/** Each way the stored original fails to say what the publisher worded. */
const UNUSABLE_ORIGINALS = {
  "cannot be read": {
    answer: async (key) =>
      await Promise.resolve(
        Result.err(
          new StoredRawReadError({
            message: "the store did not answer",
            key,
            cause: null,
            permanent: false,
          }),
        ),
      ),
    wording: (data) => data,
  },
  "is gone": {
    answer: async () => await Promise.resolve(Result.ok(null)),
    wording: (data) => data,
  },
  "cannot be compared": {
    answer: async (key) => await Promise.resolve(Result.ok(objectAt(key))),
    wording: () => null,
  },
} as const satisfies Record<
  string,
  { answer: StoredRawResultReader; wording: (data: string) => string | null }
>;

test.each(
  [null, ...WITHDRAWAL_BASES].flatMap((basis) =>
    (["cannot be read", "is gone", "cannot be compared"] as const).map(
      (failure) => ({ basis, failure }),
    ),
  ),
)(
  "a new original beside a stored one that $failure, for an act withdrawn as $basis",
  async ({ basis, failure }) => {
    const input = actWithOriginal();
    const original = input.sourceRaw;
    const id = await firstVisit(input);
    if (basis !== null) {
      await withdrawAs(input, id, basis);
    }
    const { answer, wording } = UNUSABLE_ORIGINALS[failure];
    const asked: string[] = [];
    const requestsBefore = objectStore.requests.length;
    const newOriginal = inNewEnvelope(original);

    const result = await visit(
      { ...input, ...NEW_READING, sourceRaw: newOriginal },
      {
        inlineScripts: { version: 1, publisherWording: wording },
        readSourceRaw: async (key) => {
          asked.push(key);
          return await answer(key);
        },
      },
    );

    if (isLifted(basis)) {
      expect(asked).toEqual([]);
      expect(await outcomeOf(input, id)).toEqual(
        readableAs({ reading: NEW_READING, original: newOriginal }),
      );
      expect(result).toMatchObject({ type: "stored", id, skipped: false });
    } else {
      expect(asked).toEqual([originalKey(original)]);
      expect(result).toEqual({ type: "publisher-wording-unproven" });
      expect(await outcomeOf(input, id)).toEqual(
        standsAs({ reading: FIRST_READING, original }, basis),
      );
    }
    // The earlier original outlives the row that named it.
    expect(originalAt(originalKey(original))).toBe(original);
    expect(
      objectStore.requests
        .slice(requestsBefore)
        .filter(({ method }) => method === "DELETE"),
    ).toEqual([]);
  },
);

test.each(LIFTED_BASES)(
  "a reading without its original does not lift a withdrawal as %s from a row that has one",
  async (basis) => {
    const input = actWithOriginal();
    const { sourceRaw: original, ...withoutOriginal } = input;
    const id = await firstVisit(input);
    await withdrawAs(input, id, basis);

    expect(
      await visit(
        { ...withoutOriginal, ...NEW_READING },
        { inlineScripts: { version: 1, publisherWording: (data) => data } },
      ),
    ).toEqual({ type: "publisher-wording-unproven" });
    expect(await outcomeOf(input, id)).toEqual(
      withdrawnAs({ reading: FIRST_READING, original }, basis),
    );
  },
);

test.each(WITHDRAWAL_BASES)(
  "a listing without text or original, for an act stored without text and withdrawn as %s",
  async (basis) => {
    const act = actWithOriginal();
    const input = { ...act, fulltext: null, sections: null, ast: null };
    const { sourceRaw: original, ...listing } = input;
    const id = await firstVisit(input);
    await withdrawAs(act, id, basis);

    await visit(listing);

    expect(await outcomeOf(input, id)).toMatchObject({
      disposition: isLifted(basis) ? READABLE.disposition : "withdrawn",
      basis: isLifted(basis) ? null : basis,
      original,
    });
  },
);

test.each(WITHDRAWAL_BASES)(
  "a text read for an act stored without one and withdrawn as %s",
  async (basis) => {
    const input = actWithOriginal();
    const id = await firstVisit({
      ...input,
      fulltext: null,
      sections: null,
      ast: null,
    });
    await withdrawAs(input, id, basis);

    expect(await visit({ ...input, ...NEW_READING })).toMatchObject({
      type: "stored",
      id,
      skipped: false,
    });
    expect(await outcomeOf(input, id)).toEqual(
      standsAs(
        { reading: NEW_READING, original: input.sourceRaw },
        isLifted(basis) ? null : basis,
      ),
    );
  },
);

test.each(WITHDRAWAL_BASES)(
  "an act withdrawn as %s is read anew without corpus storage",
  async (basis) => {
    const withoutCorpus = {
      corpus: { ...storing.corpus, mode: "off" },
    } as const;
    const input = actWithOriginal();
    const id = await firstVisit(input, withoutCorpus);
    // No index holds a text that no object does, a readable act's included.
    const indexes = inEveryIndex("erase");
    expect(await outcomeOf(input, id)).toMatchObject({ ...READABLE, indexes });
    await withdrawAs(input, id, basis);

    await visit({ ...input, ...NEW_READING }, withoutCorpus);

    expect(await outcomeOf(input, id)).toEqual({
      ...(isLifted(basis)
        ? { ...READABLE, row: NEW_READING }
        : { ...withdrawn(basis), row: FIRST_READING }),
      indexes,
      objects: null,
      hashOfObjects: null,
      contentHash: null,
      original: input.sourceRaw,
      sourceRawS3Key: originalKey(input.sourceRaw),
    });
  },
);

/** `scopedDb`, with `act` run once after its `nth` transaction committed. */
const actAfterTransaction = (nth: number, act: () => Promise<unknown>) => {
  let committed = 0;
  const through: ScopedDb = async (run) => {
    const result = await scopedDb(run);
    committed += 1;
    if (committed === nth) {
      await act();
    }
    return result;
  };
  return { through, acted: () => committed >= nth };
};

/**
 * What each look of a visit at the stored row did: one that lifts stores its
 * original, any other asks for the stored one. The new original says the same,
 * so a look that compares holds.
 */
const looksOf = () => {
  const looks: ("lifts" | "compares")[] = [];
  return {
    looks,
    options: {
      corpus: storing.corpus,
      inlineScripts: {
        version: 1,
        publisherWording: (data: string) => data.replace("<!-- again -->", ""),
      },
      readSourceRaw: async (key: string) => {
        looks.push("compares");
        return await Promise.resolve(Result.ok(objectAt(key)));
      },
      writeSourceRaw: async (
        ...args: Parameters<typeof writeRawSourcePayload>
      ) => {
        looks.push("lifts");
        return await writeRawSourcePayload(...args);
      },
    },
  } as const;
};

const WITHDRAWAL_CHANGES = [null, ...WITHDRAWAL_BASES].flatMap((from) =>
  WITHDRAWAL_BASES.filter((to) => to !== from).map((to) => ({ from, to })),
);

test.each(
  WITHDRAWAL_CHANGES.flatMap((change) =>
    ([1, 2] as const).map((nth) => ({ ...change, nth })),
  ),
)(
  "a visit that found an act withdrawn as $from looks again once it is withdrawn as $to after step $nth",
  async ({ from, to, nth }) => {
    const input = actWithOriginal();
    const original = input.sourceRaw;
    const newOriginal = inNewEnvelope(original);
    const id = await firstVisit(input);
    if (from !== null) {
      await withdrawAs(input, id, from);
    }
    const census = await nextObservation();
    const observation = await nextObservation();
    const { through, acted } = actAfterTransaction(
      nth,
      async () => await withdrawAs(input, id, to, census),
    );
    const { looks, options } = looksOf();

    const result = await processLegislationDocument(
      { ...input, ...NEW_READING, sourceRaw: newOriginal },
      through,
      { ...options, observation },
    );

    expect(acted()).toBe(true);
    if (isLifted(to)) {
      expect(await outcomeOf(input, id)).toEqual(
        readableAs({ reading: NEW_READING, original: newOriginal }),
      );
      expect(result).toMatchObject({ type: "stored", id, skipped: false });
    } else {
      expect(await outcomeOf(input, id)).toEqual(
        withdrawnAs({ reading: FIRST_READING, original }, to),
      );
      expect(result).toMatchObject({ type: "text-held-for-reread", id });
    }
    expect(looks).toEqual(
      [from, to].map((basis) => (isLifted(basis) ? "lifts" : "compares")),
    );
  },
);

test.each(LIFTED_BASES)(
  "a visit that found an act withdrawn as %s holds its reading once another visit made the act readable",
  async (basis) => {
    const input = actWithOriginal();
    const original = input.sourceRaw;
    const id = await firstVisit(input);
    await withdrawAs(input, id, basis);
    const earlier = await nextObservation();
    const observation = await nextObservation();
    const { through, acted } = actAfterTransaction(1, async () => {
      expect(
        await processLegislationDocument(input, scopedDb, {
          ...storing,
          observation: earlier,
        }),
      ).toMatchObject({ type: "stored", skipped: false });
    });
    const { looks, options } = looksOf();

    const result = await processLegislationDocument(
      { ...input, ...NEW_READING, sourceRaw: inNewEnvelope(original) },
      through,
      { ...options, observation },
    );

    expect(acted()).toBe(true);
    expect(looks).toEqual(["lifts", "compares"]);
    expect(result).toMatchObject({ type: "text-held-for-reread", id });
    expect(await outcomeOf(input, id)).toEqual(
      readableAs({ reading: FIRST_READING, original }),
    );
  },
);

test("an act whose withdrawal changes under both looks is left for the next visit", async () => {
  const input = actWithOriginal();
  const original = input.sourceRaw;
  const newOriginal = inNewEnvelope(original);
  const id = await firstVisit(input);
  const first = await nextObservation();
  const second = await nextObservation();
  const observation = await nextObservation();
  const { looks, options } = looksOf();
  const next = { ...input, ...NEW_READING, sourceRaw: newOriginal };

  const result = await processLegislationDocument(next, scopedDb, {
    ...options,
    observation,
    readSourceRaw: async (key) => {
      await withdrawAs(input, id, "publisher-unlisted", first);
      return await options.readSourceRaw(key);
    },
    writeSourceRaw: async (...args) => {
      await withdrawAs(input, id, "listed-not-stored", second);
      return await options.writeSourceRaw(...args);
    },
  });

  expect(looks).toEqual(["compares", "lifts"]);
  expect(result).toEqual({ type: "corpus-address-busy" });
  expect(await outcomeOf(input, id)).toEqual(
    withdrawnAs({ reading: FIRST_READING, original }, "listed-not-stored"),
  );
  expect(await visit(next)).toMatchObject({ type: "stored", skipped: false });
  expect(await outcomeOf(input, id)).toEqual(
    readableAs({ reading: NEW_READING, original: newOriginal }),
  );
});

test.each(LIFTED_BASES)(
  "a visit that names no script reading lifts a withdrawal as %s without naming one",
  async (basis) => {
    const inlineScripts = {
      version: 1,
      publisherWording: (data: string) => data,
    } as const;
    const input = actWithOriginal();
    const original = input.sourceRaw;
    const plainReading = { ...input, ...readingOf("10 6 Bq") };
    const scriptReading = { ...input, ...NEW_READING };
    const id = await firstVisit(input, { inlineScripts });
    const scriptVersion = async () =>
      (
        await db
          .select({ metadata: legislationDocuments.metadata })
          .from(legislationDocuments)
          .where(eq(legislationDocuments.id, id))
      ).at(0)?.metadata?.["inlineScriptVersion"];
    expect(await scriptVersion()).toBe(1);
    await withdrawAs(input, id, basis);

    await visit(plainReading);
    const lifted = readableAs({ reading: readingOf("10 6 Bq"), original });
    expect(await outcomeOf(input, id)).toEqual(lifted);
    expect(await scriptVersion()).toBeUndefined();

    // From here the act is an ordinary readable one.
    expect(await visit(scriptReading, { inlineScripts })).toMatchObject({
      type: "text-held-for-reread",
    });
    expect(await outcomeOf(input, id)).toEqual(lifted);
    expect(
      await visit(
        { ...scriptReading, origin: "stored-raw-replay" },
        { inlineScripts },
      ),
    ).toMatchObject({ type: "stored", skipped: false });
    expect(await outcomeOf(input, id)).toEqual(
      readableAs({ reading: NEW_READING, original }),
    );
    expect(await scriptVersion()).toBe(1);
  },
);
