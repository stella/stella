import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import type { LegislationCorpusDependencies } from "@/api/handlers/legislation/ingestion";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { corpusPayloadFrames } from "@/api/lib/legal-search/corpus-payload-frames";
import {
  planCorpusDocumentWrite,
  readCorpusText,
  reclaimCorpusUpload,
} from "@/api/lib/legal-search/corpus-storage";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

const sourceId = createSafeId<"legislationSource">();

const corpusWrite: LegislationCorpusDependencies["write"] = async (input) => {
  const plan = planCorpusDocumentWrite(input);
  switch (plan.type) {
    case "put":
      return Result.ok({ type: "written", written: plan.written });
    case "skipped-empty":
    case "skipped-unchanged":
      return Result.ok(plan);
    default:
      return plan satisfies never;
  }
};

const corpus = {
  mode: "dual-write",
  write: corpusWrite,
} satisfies LegislationCorpusDependencies;

const input = (
  status: NonNullable<LegislationDocumentInput["status"]>,
): LegislationDocumentInput => ({
  sourceId,
  eli: "eli/cz/sb/2012/89",
  title: "Občanský zákoník",
  country: "CZE",
  language: "cs",
  documentType: "act",
  status,
  effectiveDate: "2014-01-01",
  version: { type: "unversioned" },
  fulltext: "§ 1 Soukromé právo chrání důstojnost a svobodu člověka.",
  rawHash: `publisher-${status}`,
});

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = transactionScopedDb(db);

  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "projection-ingestion-test",
    name: "Projection ingestion test",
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

test("a settled legislation write advances desired state and replay is a fixed point", async () => {
  const first = await processSingleLegislationDocument(
    input("current"),
    scopedDb,
    {
      corpus,
    },
  );
  if (first.type !== "stored") {
    throw new Error(`expected stored legislation, got ${first.type}`);
  }
  const initialState = (
    await db
      .select({
        epoch: corpusIndexProjectionStates.desiredEpoch,
        fingerprint: corpusIndexProjectionStates.desiredFingerprint,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, first.id))
  ).at(0);

  const refreshedInput = input("repealed");
  await processSingleLegislationDocument(refreshedInput, scopedDb, { corpus });
  const refreshedState = (
    await db
      .select({
        action: corpusIndexProjectionStates.desiredAction,
        epoch: corpusIndexProjectionStates.desiredEpoch,
        fingerprint: corpusIndexProjectionStates.desiredFingerprint,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, first.id))
  ).at(0);

  await processSingleLegislationDocument(refreshedInput, scopedDb, { corpus });
  const replay = (
    await db
      .select({
        epoch: legislationDocuments.projectionEpoch,
        status: legislationDocuments.status,
      })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, first.id))
  ).at(0);

  expect(initialState?.epoch).toBe(1n);
  expect(initialState?.fingerprint).not.toBeNull();
  expect(refreshedState?.action).toBe("upsert");
  expect(refreshedState?.epoch).toBe(2n);
  expect(refreshedState?.fingerprint).not.toBe(initialState?.fingerprint);
  expect(replay).toEqual({ epoch: 2n, status: "repealed" });
});

test("a failed upload leaves the previous projection intact until retry", async () => {
  const first = await processSingleLegislationDocument(
    { ...input("current"), eli: "eli/cz/sb/2012/90" },
    scopedDb,
    { corpus },
  );
  if (first.type !== "stored") {
    throw new Error(`expected stored legislation, got ${first.type}`);
  }

  const failingCorpus = {
    ...corpus,
    write: async () =>
      await Promise.reject(new Error("object storage unavailable")),
  } satisfies LegislationCorpusDependencies;
  const changed = {
    ...input("current"),
    eli: "eli/cz/sb/2012/90",
    fulltext: "§ 1 Nové znění.",
    rawHash: "publisher-changed",
  };
  const failed = await processSingleLegislationDocument(changed, scopedDb, {
    corpus: failingCorpus,
  });
  const retained = (
    await db
      .select({
        action: corpusIndexProjectionStates.desiredAction,
        epoch: corpusIndexProjectionStates.desiredEpoch,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, first.id))
  ).at(0);

  const retried = await processSingleLegislationDocument(changed, scopedDb, {
    corpus,
  });
  const restored = (
    await db
      .select({
        action: corpusIndexProjectionStates.desiredAction,
        epoch: corpusIndexProjectionStates.desiredEpoch,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, first.id))
  ).at(0);

  expect(failed.type).toBe("corpus-write-failed");
  expect(retained).toEqual({ action: "upsert", epoch: 1n });
  expect(retried.type).toBe("stored");
  expect(restored).toEqual({ action: "upsert", epoch: 2n });
});

const bodyState = async (documentId: SafeId<"legislationDocument">) =>
  (
    await db
      .select({
        title: legislationDocuments.title,
        metadata: legislationDocuments.metadata,
        sourceHash: legislationDocuments.sourceHash,
        raw: legislationDocuments.sourceRawS3Key,
        epoch: corpusIndexProjectionStates.desiredEpoch,
        fulltext: legislationDocuments.fulltext,
        textS3Key: legislationDocuments.textS3Key,
        astS3Key: legislationDocuments.astS3Key,
        normalizedS3Key: legislationDocuments.normalizedS3Key,
        contentHash: legislationDocuments.contentHash,
        action: corpusIndexProjectionStates.desiredAction,
      })
      .from(legislationDocuments)
      .leftJoin(
        corpusIndexProjectionStates,
        eq(corpusIndexProjectionStates.entityId, legislationDocuments.id),
      )
      .where(eq(legislationDocuments.id, documentId))
  ).at(0);

const corpusWritingAfter = (
  inspect: () => Promise<void>,
): LegislationCorpusDependencies => ({
  ...corpus,
  write: async (writeInput) => {
    await inspect();
    return await corpusWrite(writeInput);
  },
});

test("a changed body is never read through the previous body's corpus pointers", async () => {
  const eli = "eli/cz/sb/2012/91";
  const first = await processSingleLegislationDocument(
    { ...input("current"), eli },
    scopedDb,
    { corpus },
  );
  if (first.type !== "stored") {
    throw new Error(`expected stored legislation, got ${first.type}`);
  }
  const settled = await bodyState(first.id);
  expect(settled?.textS3Key).not.toBeNull();
  expect(settled?.action).toBe("upsert");

  const changed = {
    ...input("current"),
    eli,
    title: "Občanský zákoník (nové znění)",
    fulltext: "§ 1 Nové znění chrání soukromí.",
    rawHash: "publisher-new-wording",
  };
  const inFlight: Awaited<ReturnType<typeof bodyState>>[] = [];
  await processSingleLegislationDocument(changed, scopedDb, {
    corpus: corpusWritingAfter(async () => {
      inFlight.push(await bodyState(first.id));
    }),
  });
  const after = await bodyState(first.id);

  expect(inFlight).toEqual([settled]);
  expect(after?.title).toBe(changed.title);
  expect(after?.textS3Key).not.toBeNull();
  expect(after?.textS3Key).not.toBe(settled?.textS3Key);
  expect(after?.contentHash).not.toBeNull();
  expect(after?.action).toBe("upsert");
});

test("a metadata-only refresh keeps serving its unchanged body from the corpus", async () => {
  const eli = "eli/cz/sb/2012/92";
  const first = await processSingleLegislationDocument(
    { ...input("current"), eli },
    scopedDb,
    { corpus },
  );
  if (first.type !== "stored") {
    throw new Error(`expected stored legislation, got ${first.type}`);
  }
  const settled = await bodyState(first.id);

  const inFlight: Awaited<ReturnType<typeof bodyState>>[] = [];
  await processSingleLegislationDocument(
    {
      ...input("current"),
      eli,
      title: "Občanský zákoník (opravený název)",
      rawHash: "publisher-new-title",
    },
    scopedDb,
    {
      corpus: corpusWritingAfter(async () => {
        inFlight.push(await bodyState(first.id));
      }),
    },
  );

  expect(inFlight).toEqual([settled]);
  const after = await bodyState(first.id);
  if (!settled || !after) {
    panic("Missing statute after title correction");
  }
  expect(after.sourceHash).not.toBe(settled.sourceHash);
  expect(after).toEqual({
    ...settled,
    sourceHash: after.sourceHash,
    epoch: 2n,
    title: "Občanský zákoník (opravený název)",
  });
});

const withdrawalState = async (documentId: SafeId<"legislationDocument">) =>
  (
    await db
      .select({
        kind: legislationDocuments.expressionKind,
        disposition: legislationDocuments.windowDisposition,
        basis: legislationDocuments.windowDispositionBasis,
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
      .where(eq(legislationDocuments.id, documentId))
  ).at(0);

test("a replay keeps a withdrawn version's stored kind, so its payload revision stays put", async () => {
  const live = { ...input("current"), eli: "eli/cz/sb/2012/92" };
  const replay = { ...live, origin: "stored-raw-replay" } as const;

  const first = await processSingleLegislationDocument(live, scopedDb, {
    corpus,
  });
  if (first.type !== "stored") {
    throw new Error(`expected stored legislation, got ${first.type}`);
  }
  // A promulgated text withdrawn next to its consolidation. The replayed
  // input's shape says nothing about the kind, so the kind must come from
  // the row.
  await db
    .update(legislationDocuments)
    .set({
      expressionKind: "promulgated",
      windowDisposition: "withdrawn",
      windowDispositionBasis: "deferred-promulgated",
    })
    .where(eq(legislationDocuments.id, first.id));
  const withdrawn = await withdrawalState(first.id);

  await processSingleLegislationDocument(replay, scopedDb, { corpus });
  const afterReplay = await withdrawalState(first.id);
  const replayedAgain = await processSingleLegislationDocument(
    replay,
    scopedDb,
    {
      corpus,
    },
  );
  const afterSecondReplay = await withdrawalState(first.id);

  expect(afterReplay).toMatchObject({
    kind: "promulgated",
    disposition: "withdrawn",
    basis: "deferred-promulgated",
    payloadRevision: withdrawn?.payloadRevision,
  });
  expect(replayedAgain).toMatchObject({ type: "stored", skipped: true });
  expect(afterSecondReplay).toEqual(afterReplay);
});

test("a withdrawn version erases, a replay of its stored payload keeps it withdrawn, and a live listing restores it", async () => {
  const live = {
    ...input("current"),
    eli: "eli/cz/sb/2012/91",
    origin: "live",
  } as const;
  const replay = { ...live, origin: "stored-raw-replay" } as const;

  const first = await processSingleLegislationDocument(live, scopedDb, {
    corpus,
  });
  if (first.type !== "stored") {
    throw new Error(`expected stored legislation, got ${first.type}`);
  }
  const listed = await withdrawalState(first.id);
  // The withdrawal itself, as the census writer will record it.
  await db
    .update(legislationDocuments)
    .set({
      windowDisposition: "withdrawn",
      windowDispositionBasis: "publisher-unlisted",
    })
    .where(eq(legislationDocuments.id, first.id));

  const replayed = await processSingleLegislationDocument(replay, scopedDb, {
    corpus,
  });
  const afterReplay = await withdrawalState(first.id);
  const replayedAgain = await processSingleLegislationDocument(
    replay,
    scopedDb,
    {
      corpus,
    },
  );
  const afterSecondReplay = await withdrawalState(first.id);
  const relisted = await processSingleLegislationDocument(live, scopedDb, {
    corpus,
  });
  const restored = await withdrawalState(first.id);
  const relistedAgain = await processSingleLegislationDocument(live, scopedDb, {
    corpus,
  });

  expect(listed).toMatchObject({ disposition: "effective", action: "upsert" });
  // The replay cannot lift the withdrawal; the row's hash now says what the
  // row is, and its projection is erased.
  expect(replayed).toMatchObject({ type: "stored", skipped: false });
  expect(afterReplay).toMatchObject({
    disposition: "withdrawn",
    basis: "publisher-unlisted",
    action: "erase",
    fingerprint: null,
  });
  expect(afterReplay?.sourceHash).not.toBe(listed?.sourceHash);
  // A second replay is a fixed point: nothing is written.
  expect(replayedAgain).toMatchObject({ type: "stored", skipped: true });
  expect(afterSecondReplay).toEqual(afterReplay);
  // A live listing restores the version under its UUID, to the very hash and
  // fingerprint it had before, and is a fixed point in turn.
  expect(relisted).toMatchObject({ id: first.id, skipped: false });
  expect(restored).toMatchObject({
    disposition: "effective",
    basis: null,
    action: "upsert",
    sourceHash: listed?.sourceHash,
    fingerprint: listed?.fingerprint,
  });
  expect(relistedAgain).toMatchObject({ id: first.id, skipped: true });
});
const edition = (eli: string, version: number) => ({
  ...input("current"),
  eli,
  title: `Zákon o obcích (znění ${version})`,
  metadata: { version },
  fulltext: `§ 1 Obec vede evidenci podle § ${version + 2}.`,
  rawHash: `edition-${version}`,
});

const objectStore = () => {
  const objects = new Map<string, Uint8Array>();
  const write: LegislationCorpusDependencies["write"] = async (payload) => {
    const plan = planCorpusDocumentWrite(payload);
    if (plan.type === "put") {
      const frames = await corpusPayloadFrames(payload);
      objects.set(plan.written.textKey, frames.text);
      objects.set(plan.written.sectionsKey, frames.sections);
      objects.set(plan.written.astKey, frames.ast);
    }
    return await corpusWrite(payload);
  };
  const check = async (
    id: SafeId<"legislationDocument">,
    expected: ReturnType<typeof edition>,
  ) => {
    const row = await bodyState(id);
    expect(row).toMatchObject({
      title: expected.title,
      fulltext: expected.fulltext,
      metadata: expected.metadata,
      action: "upsert",
    });
    if (
      !row?.textS3Key ||
      !row.astS3Key ||
      !row.normalizedS3Key ||
      !row.contentHash
    ) {
      return panic("A published statute lost a corpus pointer");
    }
    for (const key of [row.textS3Key, row.astS3Key, row.normalizedS3Key]) {
      expect(key).toContain(`/${id}/${row.contentHash}/`);
      expect(objects.has(key)).toBe(true);
    }
    expect(
      await readCorpusText(row.textS3Key, {
        readObject: async ({ key }) =>
          objects.get(key) ?? panic("Missing statute text"),
        readTombstones: async () => new Set<string>(),
      }),
    ).toBe(expected.fulltext);
    return row;
  };
  const reclaimed: string[] = [];
  const reclaim: typeof reclaimCorpusUpload = async (options) =>
    await reclaimCorpusUpload({
      ...options,
      deleteObject: async (key) => {
        objects.delete(key);
        reclaimed.push(key);
      },
    });
  return { write, check, reclaim, reclaimed };
};

test.each([
  { first: "older", initial: "existing", number: 93 },
  { first: "newer", initial: "existing", number: 94 },
  { first: "older", initial: "absent", number: 95 },
  { first: "newer", initial: "absent", number: 96 },
] as const)(
  "the newer observation wins when $first finishes first ($initial)",
  async ({ first, initial, number }) => {
    const eli = `eli/cz/sb/2012/${number}`;
    const store = objectStore();
    const base = edition(eli, 0);
    const original =
      initial === "existing"
        ? await processSingleLegislationDocument(base, scopedDb, {
            corpus: { ...corpus, write: store.write },
          })
        : undefined;
    const pending = (version: number) => {
      const started = Promise.withResolvers<undefined>();
      const finish = Promise.withResolvers<undefined>();
      const result = processSingleLegislationDocument(
        edition(eli, version),
        scopedDb,
        {
          corpus: {
            ...corpus,
            reclaim: store.reclaim,
            write: async (payload) => {
              const uploaded = await store.write(payload);
              started.resolve(undefined);
              await finish.promise;
              return uploaded;
            },
          },
        },
      );
      return { started: started.promise, finish: finish.resolve, result };
    };
    const older = pending(1);
    await older.started;
    const newer = pending(2);
    await newer.started;
    if (original?.type === "stored") {
      await store.check(original.id, base);
    } else {
      expect(initial).toBe("absent");
      expect(
        await db
          .select({ id: legislationDocuments.id })
          .from(legislationDocuments)
          .where(eq(legislationDocuments.eli, eli)),
      ).toHaveLength(0);
    }
    const [early, late] = first === "older" ? [older, newer] : [newer, older];
    early.finish(undefined);
    const published = await early.result;
    if (published.type !== "stored") {
      panic("First upload did not publish");
    }
    await store.check(published.id, edition(eli, first === "older" ? 1 : 2));
    late.finish(undefined);
    expect(await late.result).toMatchObject({
      type: "stored",
      id: published.id,
    });
    const final = await store.check(published.id, edition(eli, 2));
    expect(store.reclaimed).toHaveLength(initial === "absent" ? 3 : 0);
    const startingEpoch = initial === "existing" ? 1n : 0n;
    expect(final.epoch).toBe(startingEpoch + (first === "older" ? 2n : 1n));
  },
);

test(
  "statute observations and interrupted uploads publish only complete revisions",
  async () => {
    await assertProperty(
      "statute observations and interrupted uploads publish only complete revisions",
      fc.asyncProperty(
        fc.array(
          fc.record({
            version: fc.integer({ min: 1, max: 4 }),
            fault: fc.constantFrom("none", "raw", "upload", "stop", "rollback"),
          }),
          { minLength: 2, maxLength: 6 },
        ),
        async (steps) => {
          const eli = `eli/cz/sb/2012/${createSafeId<"legislationDocument">()}`;
          const store = objectStore();
          let expected = edition(eli, 0);
          const first = await processSingleLegislationDocument(
            expected,
            scopedDb,
            {
              corpus: { ...corpus, write: store.write },
            },
          );
          if (first.type !== "stored") {
            panic("Missing initial edition");
          }
          const transaction = scopedDb;
          let before = await store.check(first.id, expected);
          for (const { version, fault } of steps) {
            const next = edition(eli, version);
            const progress = { uploaded: false };
            const database: ScopedDb = async (operation) => {
              if (progress.uploaded && fault === "stop") {
                throw new Error("Stopped before publication");
              }
              return await transaction(async (tx) => {
                const result = await operation(tx);
                if (progress.uploaded && fault === "rollback") {
                  throw new Error("Publication rolled back");
                }
                return result;
              });
            };
            const attempt = processSingleLegislationDocument(
              { ...next, sourceRaw: next.rawHash },
              database,
              {
                writeSourceRaw: async ({ data }) => {
                  if (fault === "raw") {
                    throw new Error("Raw storage unavailable");
                  }
                  return `raw/${String(data)}`;
                },
                corpus: {
                  ...corpus,
                  write: async (payload) => {
                    if (fault === "upload") {
                      throw new Error("Corpus storage unavailable");
                    }
                    const result = await store.write(payload);
                    progress.uploaded = true;
                    return result;
                  },
                },
              },
            );
            if (fault === "rollback" || fault === "stop") {
              expect(await rejectionOf(attempt)).toMatchObject({
                message:
                  fault === "rollback"
                    ? "Publication rolled back"
                    : "Stopped before publication",
              });
              expect(progress.uploaded).toBe(true);
            } else {
              const result = await attempt;
              const outcomes = {
                raw: "source-raw-write-failed",
                upload: "corpus-write-failed",
                none: "stored",
              } as const;
              expect(result.type).toBe(outcomes[fault]);
            }
            if (fault === "none") {
              expected = next;
            }
            const after = await store.check(first.id, expected);
            if (fault !== "none") {
              expect(after).toEqual(before);
            } else {
              expect(after.raw).toBe(`raw/${next.rawHash}`);
              expect(after.epoch).toBe(
                (before.epoch ?? 0n) +
                  (before.fulltext === next.fulltext ? 0n : 1n),
              );
            }
            before = after;
          }
        },
      ),
      { numRuns: 12, seed: 20_261_213 },
    );
  },
  propertyTestTimeout(20_000),
);
