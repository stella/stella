import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";
import { DAY_IN_MS } from "@stll/time";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawBulkLoadExceptions,
  caseLawBulkLoadShards,
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawDroppedCopies,
  caseLawHeldDecisionAttachments,
  caseLawJudges,
  caseLawSavedStates,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import {
  dropOutlivedSavedStates,
  removeErasedCaseLawCopies,
  SAVED_STATE_SETTLE_MS,
  SAVED_STATE_SOUGHT_MS,
} from "@/api/handlers/case-law/erased-copies";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import { decodePriorSave } from "@/api/handlers/case-law/ingestion/bulk-load/prior-save";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { HELD_DECISION_MATCH_BASIS } from "@/api/lib/legal-search/held-decision-attachment-values";
import { createCorpusS3ObjectBefore } from "@/api/lib/s3";
import {
  clusterId,
  type Corpus,
  corpusArbitrary,
  corpusOf,
  editedCorpus,
  loadedSummary,
  replaceLoader,
  ROSTER_ROWS,
  TEST_PRIOR_ROWS_PREFIX,
} from "@/api/tests/helpers/case-law-replace-load";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

/**
 * What an erasure must prove about the copies no row names any more: every
 * address the decision ever had is denied with the row, no save keeps its
 * former state, a removal that fails stays owed, and no other decision is
 * touched, in whatever order decisions were replaced, restored and erased.
 */

const CORPUS_BUCKET = "fixture-legal-corpus";
const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000e21",
);
/** A second publisher, whose records join decisions of the first. */
const OTHER_SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000e22",
);
const RAW_PREFIX = `case-law/raw/${SOURCE_ID}/documents/`;

/** An original as it is stored under the decision that holds it. */
const rawPayload = (
  decisionId: SafeId<"caseLawDecision">,
  digit: string,
  sourceId = SOURCE_ID,
) =>
  `case-law/raw/${sourceId}/documents/${decisionId}/payloads/${digit.repeat(64)}`;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let store: FakeS3;

const testState = createTestState({ file: import.meta.path, config: envBase });

testState.beforeAll(async () => {
  testState.setConfig("LEGAL_CORPUS_S3_BUCKET", CORPUS_BUCKET);
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = createIngestionRoleScopedDb(db);
  store = startFakeS3();
});

afterAll(async () => {
  store.stop();
  await client.close();
});

const currentDb: ScopedDb = async (work) => await scopedDb(work);
const loader = replaceLoader({ scopedDb: currentDb, sourceId: SOURCE_ID });

const clear = async () => {
  store.objects.clear();
  for (const table of [
    caseLawDecisionSupplements,
    caseLawHeldDecisionAttachments,
    caseLawDecisionAliases,
    caseLawBulkLoadExceptions,
    caseLawBulkLoadShards,
    caseLawCorpusUploadIntents,
    caseLawCorpusPackRefs,
    caseLawCorpusTombstones,
    caseLawDecisionIdentifiers,
    caseLawDecisionSourceIdentities,
    caseLawDecisions,
    caseLawJudges,
    caseLawSources,
    // Last: the deletes above record what the rows named.
    caseLawDroppedCopies,
    caseLawSavedStates,
  ]) {
    await db.delete(table).where(sql`true`);
  }
  await db.insert(caseLawSources).values([
    {
      id: SOURCE_ID,
      adapterKey: courtListenerImport.key,
      name: "CourtListener",
    },
    { id: OTHER_SOURCE_ID, adapterKey: "test-other", name: "Other publisher" },
  ]);
  await db.insert(caseLawJudges).values([...ROSTER_ROWS]);
};

beforeEach(clear);

afterEach(() => {
  setSystemTime();
});

const saveKeys = () =>
  [...store.objects.keys()].flatMap((id) =>
    id.startsWith(`${CORPUS_BUCKET}/${TEST_PRIOR_ROWS_PREFIX}`)
      ? [id.slice(CORPUS_BUCKET.length + 1)]
      : [],
  );

const savedBytes = (key: string) =>
  store.objects.get(`${CORPUS_BUCKET}/${key}`)?.bytes ?? expect.unreachable();

/** Replace through the real store, so an erasure finds the saves there. */
const replace = async (
  corpus: Corpus,
  runId: string,
  beforeUpload: () => Promise<void> = async () => await Promise.resolve(),
) =>
  await loader.load(await loader.transform(corpus, runId), "replace", {
    priorRows: {
      prefix: TEST_PRIOR_ROWS_PREFIX,
      put: async (key, bytes, { signal, sendBeforeMs }) => {
        await beforeUpload();
        await createCorpusS3ObjectBefore({
          key,
          bytes,
          mimeType: "application/zstd",
          signal,
          sendBeforeMs,
        });
      },
    },
  });

const restore = async (runId: string) =>
  await loader.restore(runId, {
    objects: {
      list: async (prefix) =>
        await Promise.resolve(
          Result.ok(saveKeys().filter((key) => key.startsWith(prefix))),
        ),
      read: async (key) =>
        await Promise.resolve({ bytes: savedBytes(key), versionId: null }),
    },
  });

const replaceAll = async (corpus: Corpus, runId: string) => {
  expect(loadedSummary(await replace(corpus, runId))).toMatchObject({
    replaced: corpus.size,
  });
};

const idOf = async (n: number) =>
  ((await loader.rowsByDocument()).get(clusterId(n)) ?? expect.unreachable())
    .id;

const redact = async (decisionId: SafeId<"caseLawDecision">) => {
  const outcome = await redactCaseLawDecision({
    decisionId,
    reason: "takedown",
    scopedDb: currentDb,
  });
  expect(outcome).toMatchObject({ status: "ok", value: { type: "redacted" } });
};

const removeOwed = async (signal = new AbortController().signal) =>
  await removeErasedCaseLawCopies({ scopedDb: currentDb, signal });

/** Let every upload be over and every retry be due. */
const passTime = async () => {
  await db.execute(sql`
    UPDATE case_law_saved_states
    SET saved_at = saved_at - ${SAVED_STATE_SETTLE_MS}::double precision * interval '1 millisecond',
        next_attempt_at = CASE WHEN next_attempt_at IS NULL THEN NULL ELSE now() END
  `);
  await db.execute(sql`
    UPDATE case_law_dropped_copies SET next_attempt_at = now()
    WHERE next_attempt_at IS NOT NULL
  `);
};

/** Every packed address the rows name now, by publisher document. */
const namedAddresses = async () => {
  const identities = await db
    .select({
      document: caseLawDecisionSourceIdentities.sourceDocumentId,
      raw: caseLawDecisionSourceIdentities.sourceRawS3Key,
    })
    .from(caseLawDecisionSourceIdentities);
  const rows = [...(await loader.rowsByDocument()).values()].map((row) => ({
    document: row.sourceDocumentId ?? expect.unreachable(),
    addresses: [
      row.textS3Key,
      row.normalizedS3Key,
      row.astS3Key,
      row.sourceRawS3Key,
      row.parsedSourceRawS3Key,
      ...identities.flatMap(({ document, raw }) =>
        document === row.sourceDocumentId ? [raw] : [],
      ),
    ].flatMap((address) =>
      address !== null && parseCorpusLocation(address).type === "packed"
        ? [address]
        : [],
    ),
  }));
  return new Map(rows.map(({ document, addresses }) => [document, addresses]));
};

const deniedAddresses = async () =>
  new Set(
    (
      await db
        .select({ location: caseLawCorpusTombstones.location })
        .from(caseLawCorpusTombstones)
    ).map(({ location }) => location),
  );

const droppedRows = async () =>
  (
    await db
      .select({
        decisionId: caseLawDroppedCopies.decisionId,
        sourceDocumentId: caseLawDroppedCopies.sourceDocumentId,
        kind: caseLawDroppedCopies.kind,
        address: caseLawDroppedCopies.address,
      })
      .from(caseLawDroppedCopies)
      .orderBy(caseLawDroppedCopies.id)
  ).map((row) => ({ ...row }));

const insertPlainDecision = async (
  values: Partial<typeof caseLawDecisions.$inferInsert> = {},
) => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId: SOURCE_ID,
    sourceDocumentId: `plain-${id}`,
    caseNumber: "No. 1",
    court: "Test Court",
    country: "POL",
    language: "pl",
    ...values,
  });
  return id;
};

test("an erasure denies every address the decision was ever replaced from, at its own commit", async () => {
  await loader.insertAll(corpusOf([1, 2]));
  const first = await namedAddresses();
  await replaceAll(editedCorpus([1, 2]), "run-a");
  const second = await namedAddresses();
  await replaceAll(corpusOf([1, 2]), "run-b");
  const third = await namedAddresses();

  await redact(await idOf(1));

  const denied = await deniedAddresses();
  for (const named of [first, second, third]) {
    const own = named.get(clusterId(1)) ?? expect.unreachable();
    expect(own.length).toBeGreaterThan(3);
    expect(own.filter((address) => !denied.has(address))).toEqual([]);
    expect(
      named.get(clusterId(2))?.filter((address) => denied.has(address)),
    ).toEqual([]);
  }
  // Nothing of it is left open, and the clearing of its own pointers added none.
  const erased = await idOf(1);
  expect(
    (await droppedRows()).filter(({ decisionId }) => decisionId === erased),
  ).toEqual([]);
});

test("an erased decision leaves its saves, and a restore counts it and goes on", async () => {
  await loader.insertAll(corpusOf([1, 2]));
  await replaceAll(editedCorpus([1, 2]), "run-a");
  const [one, two] = [await idOf(1), await idOf(2)];
  await redact(one);

  expect(await removeOwed()).toEqual({
    removed: 1,
    unsettled: 0,
    failed: 0,
    overdue: 0,
  });
  const [key] = saveKeys();
  const save = await decodePriorSave(savedBytes(key ?? expect.unreachable()));
  expect(save.decisions.map(({ decisionId }) => decisionId)).toEqual([two]);
  expect(save.erased).toEqual([one]);
  expect(
    await db
      .select({ decisionId: caseLawSavedStates.decisionId })
      .from(caseLawSavedStates),
  ).toEqual([{ decisionId: two }]);

  expect(await restore("run-a")).toEqual({
    type: "restored",
    summary: {
      decisions: 2,
      restored: 1,
      alreadyPrior: 0,
      left: { redacted: 1 },
    },
  });
});

test("a save that lands after the erasure loses the decision all the same", async () => {
  await loader.insertAll(corpusOf([1]));
  await replaceAll(editedCorpus([1]), "run-a");
  const [key] = saveKeys();
  const id = `${CORPUS_BUCKET}/${key ?? expect.unreachable()}`;
  const late = store.objects.get(id) ?? expect.unreachable();
  store.objects.delete(id);
  await redact(await idOf(1));
  expect(await removeOwed()).toMatchObject({ unsettled: 1 });

  store.put(CORPUS_BUCKET, key ?? expect.unreachable(), late.bytes);
  await passTime();
  expect(await removeOwed()).toMatchObject({ removed: 1 });
  expect(
    (await decodePriorSave(savedBytes(key ?? expect.unreachable()))).decisions,
  ).toEqual([]);
});

/** Let the clock of every saved state's record run on. */
const letRecordsAge = async (ms: number) => {
  const by = sql`${ms}::double precision * interval '1 millisecond'`;
  await db.execute(sql`
    UPDATE case_law_saved_states
    SET saved_at = saved_at - ${by}, owed_since = owed_since - ${by},
        next_attempt_at = next_attempt_at - ${by}
  `);
};

const MINUTE_MS = 60 * 1000;
const lostSave = async () => {
  await loader.insertAll(corpusOf([1]));
  await replaceAll(editedCorpus([1]), "run-a");
  const key = saveKeys().at(0) ?? expect.unreachable();
  const { bytes } =
    store.objects.get(`${CORPUS_BUCKET}/${key}`) ?? expect.unreachable();
  store.objects.delete(`${CORPUS_BUCKET}/${key}`);
  await redact(await idOf(1));
  return { key, bytes };
};

const savedStates = async () => await db.select().from(caseLawSavedStates);

test("a save stored 50 minutes after its record loses the erased decision, and the record goes", async () => {
  const { key, bytes } = await lostSave();
  expect(await removeOwed()).toMatchObject({ unsettled: 1 });
  await letRecordsAge(50 * MINUTE_MS);
  store.put(CORPUS_BUCKET, key, bytes);
  await letRecordsAge(10 * MINUTE_MS);
  expect(await removeOwed()).toMatchObject({ removed: 1, failed: 0 });
  expect((await decodePriorSave(savedBytes(key))).decisions).toEqual([]);
  expect(await savedStates()).toEqual([]);
});

test("a save stored 20 days after its record is found by the daily look", async () => {
  const { key, bytes } = await lostSave();
  await letRecordsAge(SAVED_STATE_SETTLE_MS);
  for (let day = 0; day < 20; day += 1) {
    expect(await removeOwed()).toMatchObject({ unsettled: 1, failed: 0 });
    await letRecordsAge(DAY_IN_MS);
  }
  store.put(CORPUS_BUCKET, key, bytes);
  expect(await removeOwed()).toMatchObject({ removed: 1, failed: 0 });
  expect((await decodePriorSave(savedBytes(key))).decisions).toEqual([]);
  expect(await savedStates()).toEqual([]);
});

test("a save that never comes is looked for once a day, and its record goes after 35 days", async () => {
  await lostSave();
  const idle = { removed: 0, unsettled: 0, failed: 0, overdue: 0 };
  await letRecordsAge(SAVED_STATE_SETTLE_MS);
  expect(await removeOwed()).toEqual({ ...idle, unsettled: 1 });
  await letRecordsAge(DAY_IN_MS - MINUTE_MS);
  expect(await removeOwed()).toEqual(idle);
  // A look the store refuses is a failed one, and not a day late.
  await letRecordsAge(MINUTE_MS);
  store.failNext({
    method: "GET",
    code: "AccessDenied",
    status: 403,
    keyIncludes: TEST_PRIOR_ROWS_PREFIX,
  });
  expect(await removeOwed()).toEqual({ ...idle, failed: 1 });
  await letRecordsAge(
    SAVED_STATE_SOUGHT_MS -
      SAVED_STATE_SETTLE_MS -
      DAY_IN_MS -
      DAY_IN_MS -
      MINUTE_MS,
  );
  expect(await removeOwed()).toEqual({ ...idle, unsettled: 1 });
  await letRecordsAge(DAY_IN_MS);
  expect(await savedStates()).toHaveLength(1);
  expect(await removeOwed()).toEqual({ ...idle, unsettled: 1 });
  await letRecordsAge(DAY_IN_MS);
  expect(await removeOwed()).toEqual({ ...idle, removed: 1 });
  expect(await savedStates()).toEqual([]);
});

test("an upload sent again after the erasure does not bring the decision back", async () => {
  await loader.insertAll(corpusOf([1]));
  await replaceAll(editedCorpus([1]), "run-a");
  const key = saveKeys().at(0) ?? expect.unreachable();
  const first = savedBytes(key);
  await redact(await idOf(1));
  expect(await removeOwed()).toMatchObject({ removed: 1 });
  const [again] = await Promise.allSettled([
    createCorpusS3ObjectBefore({
      key,
      bytes: first,
      mimeType: "application/zstd",
      signal: new AbortController().signal,
      sendBeforeMs: Number.POSITIVE_INFINITY,
    }),
  ]);
  expect(again).toMatchObject({ status: "rejected" });
  expect((await decodePriorSave(savedBytes(key))).decisions).toEqual([]);
});

test("an upload whose answer is lost is one that was stored, and the load goes on", async () => {
  await loader.insertAll(corpusOf([1]));
  const lost = store.failNext({
    method: "PUT",
    code: "InternalError",
    status: 500,
    keyIncludes: TEST_PRIOR_ROWS_PREFIX,
    appliesPut: true,
  });
  await replaceAll(editedCorpus([1]), "run-a");
  expect(lost.triggered).toBe(true);
  expect(saveKeys()).toHaveLength(1);
  expect(await savedStates()).toHaveLength(1);
});

test("a record outlives its save by five days, erased or not, and no longer", async () => {
  await loader.insertAll(corpusOf([1, 2]));
  await replaceAll(editedCorpus([1, 2]), "run-a");
  const erased = await idOf(1);
  for (const key of saveKeys()) {
    store.objects.delete(`${CORPUS_BUCKET}/${key}`);
  }
  await letRecordsAge(SAVED_STATE_SOUGHT_MS - MINUTE_MS);
  // Never looked at, and not dropped a minute early.
  expect(await removeOwed()).toMatchObject({ removed: 0, unsettled: 0 });
  expect(await dropOutlivedSavedStates(currentDb)).toBe(0);
  await redact(erased);
  await letRecordsAge(MINUTE_MS);
  expect(await dropOutlivedSavedStates(currentDb)).toBe(1);
  expect((await savedStates()).map(({ decisionId }) => decisionId)).toEqual([
    erased,
  ]);
  expect(await removeOwed()).toMatchObject({ removed: 1, failed: 0 });
  expect(await savedStates()).toEqual([]);
});

test("a removal that fails on a fresh save is tried again within minutes", async () => {
  await loader.insertAll(corpusOf([1]));
  await replaceAll(editedCorpus([1]), "run-a");
  await redact(await idOf(1));
  store.failNext({
    method: "GET",
    code: "AccessDenied",
    status: 403,
    keyIncludes: TEST_PRIOR_ROWS_PREFIX,
  });
  expect(await removeOwed()).toMatchObject({ removed: 0, failed: 1 });
  await letRecordsAge(2 * MINUTE_MS);
  expect(await removeOwed()).toMatchObject({ removed: 1, failed: 0 });
  expect(await savedStates()).toEqual([]);
});

test("two erasures of one save at once both take effect", async () => {
  await loader.insertAll(corpusOf([1, 2]));
  await replaceAll(editedCorpus([1, 2]), "run-a");
  await redact(await idOf(1));
  const held = store.holdNext({
    method: "PUT",
    keyIncludes: TEST_PRIOR_ROWS_PREFIX,
  });
  const slow = removeOwed();
  await held.reached;
  await redact(await idOf(2));
  expect(await removeOwed()).toMatchObject({ removed: 1, failed: 0 });
  held.release();
  expect(await slow).toMatchObject({ removed: 1, failed: 0 });
  const [key] = saveKeys();
  const save = await decodePriorSave(savedBytes(key ?? expect.unreachable()));
  expect(save.decisions).toEqual([]);
  expect(save.erased).toHaveLength(2);
});

test("a removal the store refuses stays owed, is tried again and is reported after a day", async () => {
  await loader.insertAll(corpusOf([1]));
  await replaceAll(editedCorpus([1]), "run-a");
  await redact(await idOf(1));
  await passTime();
  const refuse = () =>
    store.failNext({
      method: "PUT",
      code: "AccessDenied",
      status: 403,
      keyIncludes: TEST_PRIOR_ROWS_PREFIX,
    });
  refuse();
  expect(await removeOwed()).toMatchObject({
    removed: 0,
    failed: 1,
    overdue: 0,
  });
  // Not due again at once.
  expect(await removeOwed()).toMatchObject({ removed: 0, failed: 0 });
  await passTime();
  await db.execute(
    sql`UPDATE case_law_saved_states SET owed_since = owed_since - interval '25 hours'`,
  );
  refuse();
  expect(await removeOwed()).toMatchObject({ failed: 1, overdue: 1 });
  await passTime();
  expect(await removeOwed()).toMatchObject({ removed: 1, failed: 0 });
});

test("a loose former file is deleted, and one the source shares by content is left to its own sweep", async () => {
  const id = createSafeId<"caseLawDecision">();
  const loose = (digit: string) =>
    `legal-corpus/documents/jurisdiction=POL/${id}/${digit.repeat(64)}/text.zst`;
  await insertPlainDecision({ id, textS3Key: loose("a") });
  store.put(CORPUS_BUCKET, loose("a"), "former text");
  const shared = `case-law/raw/${SOURCE_ID}/${"c".repeat(64)}`;
  store.put(envBase.S3_BUCKET, shared, "shared original");
  await db
    .update(caseLawDecisions)
    .set({ textS3Key: null, sourceRawS3Key: shared })
    .where(eq(caseLawDecisions.id, id));
  await db
    .update(caseLawDecisions)
    .set({ sourceRawS3Key: null })
    .where(eq(caseLawDecisions.id, id));

  await redact(id);
  expect(await removeOwed()).toMatchObject({ removed: 2, failed: 0 });
  expect(store.objects.has(`${CORPUS_BUCKET}/${loose("a")}`)).toBe(false);
  expect(store.objects.has(`${envBase.S3_BUCKET}/${shared}`)).toBe(true);
  expect(await droppedRows()).toEqual([]);
});

test("a publisher's withdrawal denies the former text and keeps the originals; a parse outcome denies neither", async () => {
  await loader.insertAll(corpusOf([1, 2]));
  const before = [...(await loader.rowsByDocument()).values()].toSorted(
    (left, right) =>
      (left.sourceDocumentId ?? "") < (right.sourceDocumentId ?? "") ? -1 : 1,
  );
  await replaceAll(editedCorpus([1, 2]), "run-a");
  const withdrawn = before.at(0) ?? expect.unreachable();
  const unparsed = before.at(1) ?? expect.unreachable();
  for (const [{ id }, removal] of [
    [withdrawn, DOCUMENT_REMOVAL.SUPPLEMENT_ABSORBED],
    [unparsed, DOCUMENT_REMOVAL.PARSE_YIELDED_NO_DOCUMENT],
  ] as const) {
    expect(
      Result.isOk(
        await withdrawCaseLawDecisionDocument({
          decisionId: id,
          removal,
          reason: "test",
          scopedDb: currentDb,
        }),
      ),
    ).toBe(true);
  }
  const denied = await deniedAddresses();
  expect(
    [withdrawn.textS3Key, withdrawn.normalizedS3Key, withdrawn.astS3Key].map(
      (address) => denied.has(address ?? expect.unreachable()),
    ),
  ).toEqual([true, true, true]);
  expect(denied.has(withdrawn.sourceRawS3Key ?? "")).toBe(false);
  expect(denied.has(unparsed.textS3Key ?? expect.unreachable())).toBe(false);
});

test("the row forgets an address once, and only when nothing of it still names it", async () => {
  const raw = (name: string) => `${RAW_PREFIX}x/${name}`;
  const id = await insertPlainDecision({
    textS3Key: "text-1",
    sourceRawS3Key: raw("1"),
  });
  const set = async (values: Partial<typeof caseLawDecisions.$inferInsert>) =>
    await db
      .update(caseLawDecisions)
      .set(values)
      .where(eq(caseLawDecisions.id, id));
  const kinds = async () =>
    (await droppedRows()).map(({ kind, address }) => [kind, address]);

  await set({ caseNumber: "No. 2" });
  await set({ textS3Key: "text-1" });
  await set({ normalizedS3Key: "sections-1" });
  expect(await kinds()).toEqual([]);
  await set({ textS3Key: "text-2", sourceRawS3Key: raw("2") });
  expect(await kinds()).toEqual([
    ["text", "text-1"],
    ["raw", raw("1")],
  ]);
  await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, id));
  expect((await kinds()).slice(2)).toEqual([
    ["text", "text-2"],
    ["sections", "sections-1"],
    ["raw", raw("2")],
  ]);
});

test("an identity that moves to another decision is remembered under the one it leaves", async () => {
  const [from, to] = [await insertPlainDecision(), await insertPlainDecision()];
  const address = `${RAW_PREFIX}${from}/original`;
  await db.insert(caseLawDecisionSourceIdentities).values({
    sourceId: SOURCE_ID,
    sourceDocumentId: "moved",
    decisionId: from,
    sourceRawS3Key: address,
  });
  await db
    .update(caseLawDecisionSourceIdentities)
    .set({ decisionId: to })
    .where(eq(caseLawDecisionSourceIdentities.sourceDocumentId, "moved"));
  expect(await droppedRows()).toEqual([
    { decisionId: from, sourceDocumentId: "moved", kind: "raw", address },
  ]);
});

const insertSupplement = async (sourceRawS3Key: string) =>
  await db.insert(caseLawDecisionSupplements).values({
    sourceId: SOURCE_ID,
    sourceDocumentId: "supplement",
    kind: "reasons",
    caseNumber: "No. 1",
    court: "Test Court",
    language: "en",
    judgmentDecisionTypes: [],
    documentAst: {},
    sourceHash: "a".repeat(64),
    metadata: {},
    sourceRawS3Key,
    observedAt: new Date("2026-01-01T00:00:00Z"),
  });

test("a supplement's original replaced before it had a decision goes with the decision it joins", async () => {
  const id = await insertPlainDecision();
  const former = rawPayload(createSafeId<"caseLawDecision">(), "a");
  store.put(envBase.S3_BUCKET, former, "former original");
  const supplement = eq(
    caseLawDecisionSupplements.sourceDocumentId,
    "supplement",
  );
  await insertSupplement(former);
  await db
    .update(caseLawDecisionSupplements)
    .set({ sourceRawS3Key: rawPayload(id, "b") })
    .where(supplement);
  await db
    .update(caseLawDecisionSupplements)
    .set({ decisionId: id, mergedSourceHash: "a".repeat(64) })
    .where(supplement);
  expect(await droppedRows()).toMatchObject([
    { decisionId: null, address: former },
  ]);

  await redact(id);
  expect(await removeOwed()).toMatchObject({ failed: 0 });
  expect(store.objects.has(`${envBase.S3_BUCKET}/${former}`)).toBe(false);
  expect(await droppedRows()).toEqual([]);
});

type AttachmentOptions = {
  hostDecisionId: SafeId<"caseLawDecision">;
  raw: string;
  body?: string;
};

const attachmentFiles = ({ hostDecisionId, raw, body }: AttachmentOptions) => ({
  hostDecisionId,
  sourceRawS3Key: raw,
  sourceRawContentType: "application/json",
  ...(body === undefined
    ? {}
    : {
        documentBodyS3Key: body,
        documentBodySha256: body.slice(-64),
        documentPart: {
          extent: "unclassified" as const,
          legalSentence: "A headnote",
          keywords: [],
        },
        matchEvidence: {
          status: "matched" as const,
          basis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
          ecliDiscrepancy: null,
        },
      }),
});

/** A record of the other publisher, attached to a decision of the first. */
const attach = async (options: AttachmentOptions) =>
  await db.insert(caseLawHeldDecisionAttachments).values({
    sourceId: OTHER_SOURCE_ID,
    sourceDocumentId: "attached",
    matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
    sourceHash: "a".repeat(64),
    observedAt: new Date("2026-01-01T00:00:00Z"),
    observationOrder: 1n,
    ...attachmentFiles(options),
  });

const reattach = async (options: AttachmentOptions) =>
  await db
    .update(caseLawHeldDecisionAttachments)
    .set(attachmentFiles(options))
    .where(eq(caseLawHeldDecisionAttachments.sourceDocumentId, "attached"));

const putRaw = (...keys: readonly string[]) => {
  for (const key of keys) {
    store.put(envBase.S3_BUCKET, key, "an original");
  }
};

const rawIsStored = (key: string) =>
  store.objects.has(`${envBase.S3_BUCKET}/${key}`);

test("the files of another publisher's attachment lie under its host, and go with it", async () => {
  const host = await insertPlainDecision();
  const [raw, body] = [rawPayload(host, "a"), rawPayload(host, "b")];
  const [nextRaw, nextBody] = [rawPayload(host, "c"), rawPayload(host, "d")];
  putRaw(raw, body, nextRaw, nextBody);
  await attach({ hostDecisionId: host, raw, body });
  await reattach({ hostDecisionId: host, raw: nextRaw, body: nextBody });

  await redact(host);
  expect(await removeOwed()).toMatchObject({ removed: 4, failed: 0 });
  expect([raw, body, nextRaw, nextBody].filter(rawIsStored)).toEqual([]);
  expect(await droppedRows()).toEqual([]);
});

test("an identity of another publisher leaves its original under the decision it names", async () => {
  const id = await insertPlainDecision();
  const former = rawPayload(id, "a");
  putRaw(former);
  await db.insert(caseLawDecisionSourceIdentities).values({
    sourceId: OTHER_SOURCE_ID,
    sourceDocumentId: "linked",
    decisionId: id,
    sourceRawS3Key: former,
  });
  await db
    .update(caseLawDecisionSourceIdentities)
    .set({ sourceRawS3Key: rawPayload(id, "b") })
    .where(eq(caseLawDecisionSourceIdentities.sourceDocumentId, "linked"));

  await redact(id);
  expect(await removeOwed()).toMatchObject({ failed: 0 });
  expect(rawIsStored(former)).toBe(false);
  expect(await droppedRows()).toEqual([]);
});

test("an attachment that moved goes with its new host, former files included", async () => {
  const [from, to] = [await insertPlainDecision(), await insertPlainDecision()];
  const [former, current] = [rawPayload(from, "a"), rawPayload(to, "a")];
  putRaw(former, current);
  await attach({ hostDecisionId: from, raw: former });
  await reattach({ hostDecisionId: to, raw: current });

  await redact(to);
  expect(await removeOwed()).toMatchObject({ failed: 0 });
  expect([former, current].filter(rawIsStored)).toEqual([]);
  expect(await droppedRows()).toEqual([]);
});

test("a file a live decision still names is not removed with another, and the removal stays owed", async () => {
  const [from, to] = [await insertPlainDecision(), await insertPlainDecision()];
  const shared = rawPayload(from, "a");
  putRaw(shared);
  await db
    .update(caseLawDecisions)
    .set({ sourceRawS3Key: shared })
    .where(eq(caseLawDecisions.id, from));
  await attach({ hostDecisionId: from, raw: shared });
  await reattach({ hostDecisionId: to, raw: rawPayload(to, "a") });

  await redact(to);
  expect(await removeOwed()).toMatchObject({ failed: 1 });
  expect(rawIsStored(shared)).toBe(true);
  expect(await droppedRows()).toMatchObject([{ address: shared }]);
});

test("a supplement on its third judgment keeps a file under the first, though the second is erased", async () => {
  const [first, second, third] = [
    await insertPlainDecision(),
    await insertPlainDecision(),
    await insertPlainDecision(),
  ];
  const original = rawPayload(first, "a");
  putRaw(original);
  const supplement = eq(
    caseLawDecisionSupplements.sourceDocumentId,
    "supplement",
  );
  await insertSupplement(original);
  // The judgment is written before the file follows it, in a later commit.
  for (const decisionId of [first, second, third]) {
    await db
      .update(caseLawDecisionSupplements)
      .set({ decisionId, mergedSourceHash: "a".repeat(64) })
      .where(supplement);
  }

  await redact(second);
  expect(await removeOwed()).toMatchObject({ failed: 1 });
  expect(rawIsStored(original)).toBe(true);
  expect(
    (await droppedRows()).filter(({ decisionId }) => decisionId === second),
  ).toMatchObject([{ address: original }]);

  // Once the file has followed, nobody names the first one's copy.
  await db
    .update(caseLawDecisionSupplements)
    .set({ sourceRawS3Key: rawPayload(third, "a") })
    .where(supplement);
  await passTime();
  expect(await removeOwed()).toMatchObject({ removed: 1, failed: 0 });
  expect(rawIsStored(original)).toBe(false);
});

test("a retired id names its last decision at once: no alias leads to another", async () => {
  const [a, b, c] = [
    await insertPlainDecision(),
    await insertPlainDecision(),
    await insertPlainDecision(),
  ];
  const retire = async (
    retiredDecisionId: typeof a,
    canonicalDecisionId: typeof a,
  ) =>
    await db.insert(caseLawDecisionAliases).values({
      retiredDecisionId,
      canonicalDecisionId,
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
    });
  await retire(a, b);
  const outcomes = await Promise.allSettled([retire(b, c)]);
  expect(outcomes).toMatchObject([{ status: "rejected" }]);
});

test("an address of the older layout counts for the record's source and its host's, and for no other", async () => {
  const host = await insertPlainDecision();
  const older = (sourceId: string, digit: string) =>
    `case-law/raw/${sourceId}/${digit.repeat(64)}`;
  const addresses = [
    older(SOURCE_ID, "a"),
    older(OTHER_SOURCE_ID, "b"),
    older(createSafeId<"caseLawSource">(), "c"),
    `${RAW_PREFIX}${host}/not-an-original`,
  ];
  putRaw(...addresses);
  const [first, ...later] = addresses;
  await attach({ hostDecisionId: host, raw: first ?? expect.unreachable() });
  for (const raw of [...later, rawPayload(host, "d")]) {
    await reattach({ hostDecisionId: host, raw });
  }

  await redact(host);
  expect(await removeOwed()).toMatchObject({ failed: 2 });
  // Shared by content: the source-wide sweep decides about these.
  expect(addresses.slice(0, 2).filter(rawIsStored)).toHaveLength(2);
  expect((await droppedRows()).map(({ address }) => address)).toEqual(
    addresses.slice(2),
  );
});

test("a save whose upload is held up past its record is not sent, and the load saves anew", async () => {
  await loader.insertAll(corpusOf([1]));
  let heldUp = 0;
  const loaded = await replace(editedCorpus([1]), "run-a", async () => {
    if (heldUp === 0) {
      heldUp += 1;
      // The process stood still long after it recorded the save.
      setSystemTime(new Date("2099-01-01T00:00:00Z"));
    }
    await Promise.resolve();
  });
  expect(heldUp).toBe(1);
  expect(loadedSummary(loaded)).toMatchObject({ replaced: 1 });
  const recorded = await db
    .select({ saveKey: caseLawSavedStates.saveKey })
    .from(caseLawSavedStates)
    .orderBy(caseLawSavedStates.saveKey);
  expect(recorded).toHaveLength(2);
  expect(saveKeys()).toHaveLength(1);
});

test("a removal cut off by the scheduler ends the run and is not a failed one", async () => {
  const id = createSafeId<"caseLawDecision">();
  const loose = `legal-corpus/documents/jurisdiction=POL/${id}/${"a".repeat(64)}/text.zst`;
  await insertPlainDecision({ id, textS3Key: loose });
  store.put(CORPUS_BUCKET, loose, "former text");
  await db
    .update(caseLawDecisions)
    .set({ textS3Key: null })
    .where(eq(caseLawDecisions.id, id));
  await redact(id);
  const held = store.holdNext({ method: "DELETE", keyIncludes: loose });
  const stop = new AbortController();
  const removal = removeOwed(stop.signal);
  await held.reached;
  const reason = new Error("the scheduler stops");
  stop.abort(reason);
  held.release();
  const [outcome] = await Promise.allSettled([removal]);
  expect(outcome).toMatchObject({ status: "rejected" });
  expect(await droppedRows()).toMatchObject([{ address: loose }]);
});

test("a publisher's withdrawal denies the former text of an id retired into the decision", async () => {
  await loader.insertAll(corpusOf([1, 2]));
  const [kept, retired] = [await idOf(1), await idOf(2)];
  const former = [...(await loader.rowsByDocument()).values()].find(
    ({ id }) => id === retired,
  );
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: retired,
    canonicalDecisionId: kept,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, retired));
  expect(
    Result.isOk(
      await withdrawCaseLawDecisionDocument({
        decisionId: kept,
        removal: DOCUMENT_REMOVAL.SUPPLEMENT_ABSORBED,
        reason: "test",
        scopedDb: currentDb,
      }),
    ),
  ).toBe(true);
  const denied = await deniedAddresses();
  expect(
    [former?.textS3Key, former?.normalizedS3Key, former?.astS3Key].map(
      (address) => denied.has(address ?? expect.unreachable()),
    ),
  ).toEqual([true, true, true]);
  expect(denied.has(former?.sourceRawS3Key ?? "")).toBe(false);
});

test("an original parsed as it was served is one address, and two once they part", async () => {
  const raw = (name: string) => `${RAW_PREFIX}x/${name}`;
  const parsed = (name: string) => ({
    parsedSourceRawS3Key: raw(name),
    parsedSourceHash: "a".repeat(64),
    parsedSourceHashVersion: 0,
  });
  const id = await insertPlainDecision({
    sourceRawS3Key: raw("1"),
    ...parsed("1"),
  });
  const set = async (values: Partial<typeof caseLawDecisions.$inferInsert>) =>
    await db
      .update(caseLawDecisions)
      .set(values)
      .where(eq(caseLawDecisions.id, id));
  const kinds = async () =>
    (await droppedRows()).map(({ kind, address }) => [kind, address]);

  // A new original clears the parsed one, before the row is written.
  await set({ sourceRawS3Key: raw("2") });
  expect(await kinds()).toEqual([["raw", raw("1")]]);
  await set(parsed("2"));
  await set(parsed("3"));
  expect(await kinds()).toEqual([["raw", raw("1")]]);
  await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, id));
  expect((await kinds()).slice(1)).toEqual([
    ["raw", raw("2")],
    ["parsed-raw", raw("3")],
  ]);
});

test("no writer records or forges a dropped copy but the triggers", async () => {
  const id = await insertPlainDecision();
  const [forged] = await Promise.allSettled([
    currentDb(
      async (tx) =>
        await tx.insert(caseLawDroppedCopies).values({
          decisionId: id,
          sourceId: SOURCE_ID,
          kind: "raw",
          address: rawPayload(id, "a"),
        }),
    ),
  ]);
  expect(forged.status).toBe("rejected");
});

const DECISIONS = 3;
const stepArbitrary = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant("replace" as const),
      corpus: corpusArbitrary(DECISIONS),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ type: fc.constant("restore" as const) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("erase" as const),
      n: fc.nat(DECISIONS - 1),
    }),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("remove" as const) }) },
);

// Whatever was replaced, restored and erased before, an erased decision leaves
// nothing readable and no other loses anything.
test(
  "case-law-copies.erasure-leaves-nothing-readable",
  async () => {
    await assertProperty(
      "case-law-copies.erasure-leaves-nothing-readable",
      fc.asyncProperty(
        corpusArbitrary(DECISIONS),
        fc.array(stepArbitrary, { minLength: 1, maxLength: 6 }),
        async (inserted, steps) => {
          await clear();
          await loader.insertAll(inserted);
          /** Every packed address a document's rows ever named. */
          const ever = new Map<string, Set<string>>();
          const erased = new Set<string>();
          const runs: string[] = [];
          const observe = async () => {
            for (const [document, addresses] of await namedAddresses()) {
              const known = ever.get(document) ?? new Set();
              ever.set(document, new Set([...known, ...addresses]));
            }
          };
          const check = async () => {
            const denied = await deniedAddresses();
            for (const [document, addresses] of ever) {
              expect(
                [...addresses].filter(
                  (address) => denied.has(address) !== erased.has(document),
                ),
              ).toEqual([]);
            }
          };
          await observe();
          for (const [index, step] of steps.entries()) {
            switch (step.type) {
              case "replace": {
                const runId = `run-${index}`;
                expect(await replace(step.corpus, runId)).toMatchObject({
                  type: "loaded",
                });
                runs.push(runId);
                break;
              }
              case "restore": {
                const runId = runs.pop();
                if (runId !== undefined) {
                  await restore(runId);
                }
                break;
              }
              case "erase":
                await redact(await idOf(step.n));
                erased.add(clusterId(step.n));
                break;
              case "remove":
                await removeOwed();
                break;
              default:
                step satisfies never;
            }
            await observe();
            await check();
          }

          await passTime();
          expect(await removeOwed()).toMatchObject({
            unsettled: 0,
            failed: 0,
          });
          const rows = await loader.rowsByDocument();
          const erasedIds = new Set(
            [...erased].map((document) => rows.get(document)?.id),
          );
          for (const key of saveKeys()) {
            const save = await decodePriorSave(savedBytes(key));
            expect(
              save.decisions.filter(({ decisionId }) =>
                erasedIds.has(decisionId),
              ),
            ).toEqual([]);
          }
          expect(
            (await droppedRows()).filter(
              ({ decisionId }) =>
                decisionId !== null && erasedIds.has(decisionId),
            ),
          ).toEqual([]);
        },
      ),
      { numRuns: 12 },
    );
  },
  propertyTestTimeout(180_000),
);
