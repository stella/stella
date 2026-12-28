import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import {
  LEGISLATION_EXPRESSION_KIND_APPLIES,
  LEGISLATION_EXPRESSION_KINDS,
} from "@stll/api-contract/legislation-expression";
import type { LegislationExpressionKind } from "@stll/api-contract/legislation-expression";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  corpusAddressHolds,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import type { LegislationCorpusDependencies } from "@/api/handlers/legislation/ingestion";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { fenceTransactions } from "@/api/lib/db/fenced-transaction";
import { isCorpusObjectInUseTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  deleteHeldCorpusObject,
  holdCorpusAddressTx,
  lockCorpusAddressesTx,
  recordCorpusAddressHoldsTx,
} from "@/api/lib/legal-search/corpus-address-holds";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { packJurisdictionPrefix } from "@/api/lib/legal-search/corpus-pack";
import { corpusPayloadFrames } from "@/api/lib/legal-search/corpus-payload-frames";
import {
  planCorpusDocumentWrite,
  readCorpusText,
  reclaimCorpusUpload,
} from "@/api/lib/legal-search/corpus-storage";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let fake: ReturnType<typeof startFakeS3>;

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

/**
 * A Work no other test holds. Each test, and each row of a `test.each`, takes
 * its own, so none reads another's rows in any order or on a repeated run.
 */
const newStatuteEli = () =>
  `eli/cz/sb/2012/${createSafeId<"legislationDocument">()}`;

const input = (
  eli: string,
  status: NonNullable<LegislationDocumentInput["status"]>,
): LegislationDocumentInput => ({
  sourceId,
  eli,
  title: "Občanský zákoník",
  country: "CZE",
  language: "cs",
  documentType: "act",
  status,
  effectiveDate: "2014-01-01",
  version: { type: "unversioned" },
  fulltext: "§ 1 Soukromé právo chrání důstojnost a svobodu člověka.",
  rawHash: `publisher-${eli}-${status}`,
});

beforeAll(async () => {
  fake = startFakeS3();
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = transactionScopedDb(db);

  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "projection-ingestion-test",
    name: "Projection ingestion test",
    expressionNamespace: "projection",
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
  fake.stop();
  await client.close();
});

test("a settled legislation write advances desired state and replay is a fixed point", async () => {
  const eli = newStatuteEli();
  const first = await processSingleLegislationDocument(
    input(eli, "current"),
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

  const refreshedInput = input(eli, "repealed");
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
  const eli = newStatuteEli();
  const first = await processSingleLegislationDocument(
    input(eli, "current"),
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
    ...input(eli, "current"),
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
  const eli = newStatuteEli();
  const first = await processSingleLegislationDocument(
    input(eli, "current"),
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
    ...input(eli, "current"),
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
  const eli = newStatuteEli();
  const first = await processSingleLegislationDocument(
    input(eli, "current"),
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
      ...input(eli, "current"),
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
  const live = input(newStatuteEli(), "current");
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
    ...input(newStatuteEli(), "current"),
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
  ...input(eli, "current"),
  title: `Zákon o obcích (znění ${version})`,
  metadata: { version },
  fulltext: `§ 1 Obec vede evidenci podle § ${version + 2}.`,
  rawHash: `edition-${eli}-${version}`,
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
      deleteObject: async (key, signal) => {
        await options.deleteObject(key, signal);
        objects.delete(key);
        reclaimed.push(key);
      },
    });
  return { write, check, reclaim, reclaimed };
};

test.each([
  { first: "older", initial: "existing" },
  { first: "newer", initial: "existing" },
  { first: "older", initial: "absent" },
  { first: "newer", initial: "absent" },
] as const)(
  "the newer observation wins when $first finishes first ($initial)",
  async ({ first, initial }) => {
    const eli = newStatuteEli();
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
    const held = await db
      .select({ address: corpusAddressHolds.address })
      .from(corpusAddressHolds)
      .where(inArray(corpusAddressHolds.address, store.reclaimed));
    expect(held.map(({ address }) => address).toSorted()).toEqual(
      store.reclaimed.toSorted(),
    );
    const startingEpoch = initial === "existing" ? 1n : 0n;
    expect(final.epoch).toBe(startingEpoch + (first === "older" ? 2n : 1n));
  },
);

/** The payload pointers of a row whose objects were moved into one pack. */
const packedPointers = (name: string) => {
  const packKey = `${packJurisdictionPrefix("CZE")}${sha256Hex(name)}.stlpack`;
  const member = (offset: number) =>
    formatCorpusLocation({
      type: "packed",
      packKey,
      offset,
      length: 8,
      sha256: sha256Hex(`${name}:${offset}`),
    });
  return {
    packKey,
    columns: {
      textS3Key: member(8),
      normalizedS3Key: member(16),
      astS3Key: member(24),
    },
  };
};

const packedStatute = async () => {
  const eli = newStatuteEli();
  const observed = edition(eli, 0);
  const published = await processSingleLegislationDocument(observed, scopedDb, {
    corpus,
  });
  if (published.type !== "stored") {
    return panic("Missing initial edition");
  }
  const repoint = async (pointers: ReturnType<typeof packedPointers>) => {
    await db
      .update(legislationDocuments)
      .set(pointers.columns)
      .where(eq(legislationDocuments.id, published.id));
  };
  const read = async () =>
    (
      await db
        .select({
          status: legislationDocuments.status,
          textS3Key: legislationDocuments.textS3Key,
          normalizedS3Key: legislationDocuments.normalizedS3Key,
          astS3Key: legislationDocuments.astS3Key,
        })
        .from(legislationDocuments)
        .where(eq(legislationDocuments.id, published.id))
    ).at(0);
  return {
    repoint,
    read,
    // The same text under new metadata: the write keeps the stored payload.
    refreshed: { ...observed, status: "repealed" as const },
  };
};

test("a refresh never points a statute back at a pack it has left", async () => {
  const { read, refreshed, repoint } = await packedStatute();
  const left = packedPointers("left");
  const current = packedPointers("current");
  await repoint(left);
  let repointed = false;

  const result = await processSingleLegislationDocument(refreshed, scopedDb, {
    corpus: {
      ...corpus,
      write: async (payload) => {
        const outcome = await corpusWrite(payload);
        if (!repointed) {
          repointed = true;
          await repoint(current);
        }
        return outcome;
      },
    },
  });

  expect(result).toMatchObject({ type: "stored", skipped: false });
  expect(await read()).toEqual({ status: "repealed", ...current.columns });
});

test("a statute deleted under its refresh comes back without its stored original", async () => {
  const eli = newStatuteEli();
  const observed = edition(eli, 0);
  const published = await processSingleLegislationDocument(observed, scopedDb, {
    corpus,
  });
  const { id } =
    published.type === "stored" ? published : panic("Missing initial edition");
  // The refresh brings a new text, so all it keeps is the stored original.
  await db
    .update(legislationDocuments)
    .set({
      sourceRawS3Key: packedPointers("original").columns.textS3Key,
      sourceRawContentType: "text/html",
    })
    .where(eq(legislationDocuments.id, id));
  let attempts = 0;

  const result = await processSingleLegislationDocument(
    { ...edition(eli, 1), status: "repealed" as const },
    scopedDb,
    {
      corpus: {
        ...corpus,
        write: async (payload) => {
          attempts += 1;
          await db
            .delete(legislationDocuments)
            .where(eq(legislationDocuments.id, id));
          return await corpusWrite(payload);
        },
      },
    },
  );

  expect(attempts).toBe(2);
  expect(result).toMatchObject({ type: "stored", inserted: true });
  expect(
    await db
      .select({
        raw: legislationDocuments.sourceRawS3Key,
        status: legislationDocuments.status,
      })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.eli, eli)),
  ).toEqual([{ raw: null, status: "repealed" }]);
});

test("a statute that moves again on every attempt waits for the next pass", async () => {
  const { read, refreshed, repoint } = await packedStatute();
  await repoint(packedPointers("move-0"));
  let moves = 0;

  const result = await processSingleLegislationDocument(refreshed, scopedDb, {
    corpus: {
      ...corpus,
      write: async (payload) => {
        const outcome = await corpusWrite(payload);
        moves += 1;
        await repoint(packedPointers(`move-${moves}`));
        return outcome;
      },
    },
  });

  expect(result).toEqual({ type: "corpus-address-busy" });
  expect(moves).toBe(2);
  expect(await read()).toEqual({
    status: "current",
    ...packedPointers("move-2").columns,
  });
});

test("a refresh writes nothing while the pack it would keep is being removed", async () => {
  const { read, refreshed, repoint } = await packedStatute();
  const pack = packedPointers("removing");
  await repoint(pack);
  await scopedDb(
    async (tx) =>
      await holdCorpusAddressTx(tx, {
        address: pack.packKey,
        findUser: async () => await Promise.resolve(null),
      }),
  );

  expect(
    await processSingleLegislationDocument(refreshed, scopedDb, { corpus }),
  ).toEqual({ type: "corpus-address-busy" });
  expect(await read()).toEqual({ status: "current", ...pack.columns });

  await db
    .delete(corpusAddressHolds)
    .where(eq(corpusAddressHolds.address, pack.packKey));
  expect(
    await processSingleLegislationDocument(refreshed, scopedDb, { corpus }),
  ).toMatchObject({ type: "stored", skipped: false });
  expect(await read()).toEqual({ status: "repealed", ...pack.columns });
});

test("a refresh never points a statute back at standalone objects it has left", async () => {
  const { read, refreshed, repoint } = await packedStatute();
  const current = packedPointers("moved-in");
  let repointed = false;

  const result = await processSingleLegislationDocument(refreshed, scopedDb, {
    corpus: {
      ...corpus,
      write: async (payload) => {
        const outcome = await corpusWrite(payload);
        if (!repointed) {
          repointed = true;
          await repoint(current);
        }
        return outcome;
      },
    },
  });

  expect(result).toMatchObject({ type: "stored", skipped: false });
  expect(await read()).toEqual({ status: "repealed", ...current.columns });
});

const holdObjects = async (addresses: readonly string[]) => {
  await scopedDb(async (tx) => {
    await lockCorpusAddressesTx(tx, addresses);
    await recordCorpusAddressHoldsTx(tx, addresses);
  });
};

const endHolds = async (addresses: readonly string[]) => {
  await db
    .delete(corpusAddressHolds)
    .where(inArray(corpusAddressHolds.address, [...addresses]));
};

/** A statute that has moved on from its first text, and that text's objects. */
const statuteWithEarlierText = async () => {
  const eli = newStatuteEli();
  const earlier = edition(eli, 0);
  const publish = async (
    observed: ReturnType<typeof edition>,
    write = corpusWrite,
  ) =>
    await processSingleLegislationDocument(observed, scopedDb, {
      corpus: { ...corpus, write },
    });
  const published = await publish(earlier);
  if (published.type !== "stored") {
    return panic("Missing initial edition");
  }
  const addresses = async () => {
    const row = await bodyState(published.id);
    if (!row?.textS3Key || !row.normalizedS3Key || !row.astS3Key) {
      return panic("A published statute lost a corpus pointer");
    }
    return [row.textS3Key, row.normalizedS3Key, row.astS3Key];
  };
  const left = await addresses();
  expect(await publish(edition(eli, 1))).toMatchObject({ type: "stored" });
  return { addresses, earlier, left, publish };
};

test("a statute uploads nothing to an address that is being removed", async () => {
  const { addresses, earlier, left, publish } = await statuteWithEarlierText();
  const current = await addresses();
  await holdObjects(left.slice(-1));
  let uploads = 0;
  const counted: typeof corpusWrite = async (payload) => {
    uploads += 1;
    return await corpusWrite(payload);
  };

  expect(await publish(earlier, counted)).toEqual({
    type: "corpus-address-busy",
  });
  expect(uploads).toBe(0);
  expect(await addresses()).toEqual(current);

  await endHolds(left);
  expect(await publish(earlier, counted)).toMatchObject({ type: "stored" });
  expect(uploads).toBe(1);
  expect(await addresses()).toEqual(left);
});

test("a statute is not pointed at an object whose removal began during its upload", async () => {
  const { addresses, earlier, left, publish } = await statuteWithEarlierText();
  const current = await addresses();

  expect(
    await publish(earlier, async (payload) => {
      const uploaded = await corpusWrite(payload);
      await holdObjects(left.slice(0, 1));
      return uploaded;
    }),
  ).toEqual({ type: "corpus-address-busy" });
  expect(await addresses()).toEqual(current);
  await endHolds(left);
});

test("a statute's object is removed only once the statute has left it", async () => {
  const { addresses, left } = await statuteWithEarlierText();
  const [used] = await addresses();
  const [unused] = left;
  if (used === undefined || unused === undefined) {
    return panic("A statute has three objects");
  }
  const remove = deleteHeldCorpusObject({
    isInUse: isCorpusObjectInUseTx,
    scopedDb,
  });
  const { signal } = new AbortController();

  expect(await rejectionOf(remove(used, signal))).toMatchObject({
    _tag: "CorpusObjectNotDeletedError",
  });
  await remove(unused, signal);
  expect(
    await db
      .select({ address: corpusAddressHolds.address })
      .from(corpusAddressHolds)
      .where(inArray(corpusAddressHolds.address, [used, unused])),
  ).toEqual([{ address: unused }]);
  return await endHolds(left);
});

/** How many locks each transaction that took any held at its caller's own. */
const countingLocksAtFence = () => {
  const counts: number[] = [];
  const fencedDb: ScopedDb = fenceTransactions({
    open: scopedDb,
    enter: async (tx) => {
      const locks = executedRows(
        await tx.execute(
          sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
        ),
      );
      if (locks.length > 0) {
        counts.push(locks.length);
      }
    },
  });
  return { counts, fencedDb };
};

test("a refresh locks the pack it keeps before its caller's own lock", async () => {
  const { read, refreshed, repoint } = await packedStatute();
  const pack = packedPointers("kept");
  await repoint(pack);
  const { counts, fencedDb } = countingLocksAtFence();

  expect(
    await processSingleLegislationDocument(refreshed, fencedDb, { corpus }),
  ).toMatchObject({ type: "stored", skipped: false });
  expect(await read()).toEqual({ status: "repealed", ...pack.columns });
  // Only the transaction that writes the row keeps a pack.
  expect(counts).toEqual([1]);
});

test("a statute locks the objects it uploads when it asks and when it points at them", async () => {
  const { counts, fencedDb } = countingLocksAtFence();

  expect(
    await processSingleLegislationDocument(
      edition(newStatuteEli(), 0),
      fencedDb,
      { corpus },
    ),
  ).toMatchObject({ type: "stored", inserted: true });
  expect(counts).toEqual([3, 3]);
});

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
          const eli = newStatuteEli();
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

const statusState = async (id: SafeId<"legislationDocument">) =>
  (
    await db
      .select({
        status: legislationDocuments.status,
        sourceHash: legislationDocuments.sourceHash,
        epoch: corpusIndexProjectionStates.desiredEpoch,
        fingerprint: corpusIndexProjectionStates.desiredFingerprint,
      })
      .from(legislationDocuments)
      .innerJoin(
        corpusIndexProjectionStates,
        eq(corpusIndexProjectionStates.entityId, legislationDocuments.id),
      )
      .where(eq(legislationDocuments.id, id))
  ).at(0);

/** A Work of one expression kind, open since its publication. */
const statusObservation = (
  eli: string,
  kind: LegislationExpressionKind,
  status: LegislationDocumentInput["status"],
): LegislationDocumentInput => {
  const { status: _status, ...base } = input(eli, "current");
  const window = { validFrom: "2015-01-01", end: { type: "open" } } as const;
  const identified = {
    ...base,
    ...(status === undefined ? {} : { status }),
    rawHash: `publisher-${eli}`,
    expression: { publisherId: `projection:${eli}`, kind },
  };
  switch (kind) {
    case "consolidation":
    case "promulgated":
      return { ...identified, version: { type: "consolidation", ...window } };
    case "as-published":
      return {
        ...identified,
        effectiveDate: window.validFrom,
        version: { type: "as-published", ...window },
      };
    case "unversioned":
      return {
        ...identified,
        expression: {
          publisherId: `projection:work:${eli}`,
          kind,
        },
        version: { type: "unversioned" },
      };
    default:
      kind satisfies never;
      return panic(`Unhandled kind: ${String(kind)}`);
  }
};

test.each([...LEGISLATION_EXPRESSION_KINDS])(
  "a %s version stored as current is rewritten only where its text cannot apply",
  async (kind) => {
    const eli = newStatuteEli();
    const observe = async (status: LegislationDocumentInput["status"]) => {
      const result = await processSingleLegislationDocument(
        statusObservation(eli, kind, status),
        scopedDb,
        { corpus },
      );
      return result.type === "stored"
        ? result
        : panic(`expected stored legislation, got ${result.type}`);
    };
    // The row as a writer that read an omitted status as current left it.
    const first = await observe("current");
    const before = await statusState(first.id);
    const observed = await observe(undefined);
    const after = await statusState(first.id);

    expect(before).toMatchObject({ status: "current", epoch: 1n });
    expect(observed.id).toBe(first.id);
    if (LEGISLATION_EXPRESSION_KIND_APPLIES[kind]) {
      expect(observed.skipped).toBe(true);
      expect(after).toEqual(before);
    } else {
      expect(observed.skipped).toBe(false);
      expect(after).toMatchObject({ status: "unknown", epoch: 2n });
      expect(after?.fingerprint).not.toBe(before?.fingerprint);
    }
    // The next identical observation settles, and a stated status is kept.
    expect(await observe(undefined)).toMatchObject({ skipped: true });
    expect(await statusState(first.id)).toEqual(after);
    await observe("repealed");
    expect(await statusState(first.id)).toMatchObject({ status: "repealed" });
  },
);
