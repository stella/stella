import { afterAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";
import * as v from "valibot";

import { defaultConfig } from "@stll/db-load-gate/health";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawBulkLoadExceptions,
  caseLawBulkLoadShards,
  caseLawCitations,
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawDecisionAliases,
  caseLawDecisionAnchorRedirects,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawJudges,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import { governedRunExitCode } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { isBulkPartLoadedTx } from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import {
  decodePriorSave,
  encodePriorSave,
} from "@/api/handlers/case-law/ingestion/bulk-load/prior-save";
import type { BulkRestoreOptions } from "@/api/handlers/case-law/ingestion/bulk-load/restore-part";
import {
  bulkLoadDoorOutcome,
  type BulkLoadWriteDoor,
} from "@/api/handlers/case-law/ingestion/bulk-load/runner";
import { TEST_PART } from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { writeCaseLawWithdrawalTombstonesTx } from "@/api/lib/legal-search/corpus-tombstones";
import {
  clusterId,
  type Corpus,
  corpusArbitrary,
  corpusOf,
  editedCorpus,
  loadedSummary,
  openDoor,
  replaceLoader,
  ROSTER_ROWS,
  stated,
  TEST_PRIOR_ROWS_PREFIX,
} from "@/api/tests/helpers/case-law-replace-load";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * What a restore must prove: undoing a replacement leaves every column of
 * every table the replacement touched, byte for byte, as it was, whatever
 * the two corpora say; a decision written or taken down since is left alone
 * and named; a save that is missing, or whose files are, restores nothing of
 * its own; and a restore stopped anywhere goes on when it is run again.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000e11",
);
const OTHER_SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000e12",
);

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let store: FakeS3;

const testState = createTestState({ file: import.meta.path, config: envBase });

testState.beforeAll(async () => {
  // Packs and loose raw envelopes lie in two buckets, as deployed.
  testState.setConfig("LEGAL_CORPUS_S3_BUCKET", "fixture-legal-corpus");
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = transactionScopedDb(db);
  store = startFakeS3();
});

afterAll(async () => {
  store.stop();
  await client.close();
});

const currentDb: ScopedDb = async (work) => await scopedDb(work);
const opened = openDoor(currentDb);
const { insertAll, load, priors, restore, rowsByDocument, transform } =
  replaceLoader({
    scopedDb: currentDb,
    sourceId: SOURCE_ID,
  });

const clear = async () => {
  priors.clear();
  await db.delete(caseLawCitations).where(sql`true`);
  await db.delete(caseLawBulkLoadExceptions).where(sql`true`);
  await db.delete(caseLawBulkLoadShards).where(sql`true`);
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawCorpusPackRefs).where(sql`true`);
  await db.delete(caseLawCorpusTombstones).where(sql`true`);
  await db.delete(caseLawDecisionAliases).where(sql`true`);
  await db.delete(caseLawDecisionAnchorRedirects).where(sql`true`);
  await db.delete(caseLawDecisionIdentifiers).where(sql`true`);
  await db.delete(caseLawDecisionSourceIdentities).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawJudges).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.insert(caseLawSources).values([
    {
      id: SOURCE_ID,
      adapterKey: courtListenerImport.key,
      name: "CourtListener",
    },
    { id: OTHER_SOURCE_ID, adapterKey: "test-other", name: "Other" },
  ]);
  await db.insert(caseLawJudges).values([...ROSTER_ROWS]);
};

beforeEach(clear);

/**
 * What a restore moves on purpose: it is the decision's newest observation
 * and a modification of it, so its order, its times and its epoch advance.
 */
const ADVANCED_COLUMNS = [
  "source_observation_order",
  "updated_at",
  "content_changed_at",
  "projection_epoch",
];

const PRINTED = v.array(
  v.object({ document: v.string(), printed: v.string() }),
);

/**
 * Every column of a decision's row and of each table beside it, printed by
 * the database from the tables themselves: nothing here knows what a save
 * keeps. Of the redirects only those from anchors the document had then can
 * be asked for, so they are read apart (`redirectsOf`).
 */
const printedDecisions = async () =>
  new Map(
    v
      .parse(
        PRINTED,
        executedRows(
          await db.execute(sql`
            SELECT d.source_document_id AS document, jsonb_build_object(
              'row', to_jsonb(d) - ${sql.param(`{${ADVANCED_COLUMNS.join(",")}}`)}::text[],
              'identifiers', (
                SELECT jsonb_agg(to_jsonb(i) ORDER BY i.type, i.normalized_value)
                FROM case_law_decision_identifiers i WHERE i.decision_id = d.id
              ),
              'judges', (
                SELECT jsonb_agg(to_jsonb(j) ORDER BY j.role, j.name_key)
                FROM case_law_decision_judges j WHERE j.decision_id = d.id
              ),
              'refs', (
                SELECT jsonb_agg(to_jsonb(r) - 'created_at' ORDER BY r.kind)
                FROM case_law_corpus_pack_refs r WHERE r.decision_id = d.id
              ),
              'identities', (
                SELECT jsonb_agg(to_jsonb(s) ORDER BY to_jsonb(s)::text)
                FROM case_law_decision_source_identities s
                WHERE s.decision_id = d.id
              )
            )::text AS printed
            FROM case_law_decisions d
            WHERE d.source_id = ${SOURCE_ID}
          `),
        ),
      )
      .map(({ document, printed }) => [document, printed]),
  );

const rowOf = async (n: number) =>
  (await rowsByDocument()).get(clusterId(n)) ?? expect.unreachable();

const writersOf = async () =>
  new Map(
    [...(await rowsByDocument())].map(([document, { writtenBy }]) => [
      document,
      writtenBy,
    ]),
  );

const replaceAll = async (corpus: Corpus, runId: string) => {
  expect(
    loadedSummary(await load(await transform(corpus, runId), "replace")),
  ).toMatchObject({
    replaced: corpus.size,
  });
};

const withdraw = async (n: number) =>
  await db
    .update(caseLawDecisions)
    .set({ textWithdrawnAt: new Date("2026-12-01T00:00:00Z") })
    .where(eq(caseLawDecisions.sourceDocumentId, clusterId(n)));

const redact = async (n: number) =>
  await db
    .update(caseLawDecisions)
    .set({
      redactedAt: new Date("2026-12-01T00:00:00Z"),
      fulltext: null,
      sections: null,
      documentAst: null,
      contentHash: null,
      sourceRaw: null,
    })
    .where(eq(caseLawDecisions.sourceDocumentId, clusterId(n)));

const isLoaded = async (runId: string) =>
  await scopedDb(
    async (tx) =>
      await isBulkPartLoadedTx(tx, {
        sourceId: SOURCE_ID,
        runId,
        part: TEST_PART,
      }),
  );

/** The kinds a restore logged for the decisions it left. */
const leftLog = () => {
  const kinds = new Map<unknown, unknown>();
  const causes: unknown[] = [];
  return {
    kinds,
    causes,
    log: (event: string, fields: Record<string, unknown>) => {
      if (event === "case_law.bulk_restore.decision_left") {
        kinds.set(fields["sourceDocumentId"], fields["kind"]);
      }
      if (event === "case_law.bulk_restore.state_refused") {
        causes.push(fields["causes"]);
      }
    },
  };
};

test("a restored decision is byte for byte what it was, with the links and identifiers others gave it", async () => {
  await insertAll(corpusOf([1, 2, 3]));
  // Times finer than a JavaScript date, and a version only the parser moved.
  await db.execute(sql`
    UPDATE case_law_decision_identifiers
    SET declared_at = '2026-01-02T03:04:05.678901Z'
  `);
  await db
    .update(caseLawDecisions)
    .set({ parserVersion: sql`${caseLawDecisions.parserVersion} - 1` })
    .where(eq(caseLawDecisions.sourceDocumentId, clusterId(3)));
  const { id, slug } = await rowOf(1);
  const citing = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: citing,
    sourceId: OTHER_SOURCE_ID,
    caseNumber: "No. 99-1",
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: courtListenerImport.country,
    language: "en",
  });
  await db.insert(caseLawCitations).values({
    id: createSafeId<"caseLawCitation">(),
    citingDecisionId: citing,
    citedDecisionId: id,
    citationText: "502 U.S. 101",
  });
  const before = await printedDecisions();

  await replaceAll(
    new Map([
      [
        1,
        stated(1, {
          paragraphs: ["Reversed."],
          caseName: "Renamed v. Warden",
          docketNumber: "No. 92-5",
          page: 901,
          author: "Souter",
          dissenters: ["White"],
          court: "ca9",
          snapshot: "2026-09-30",
        }),
      ],
      [2, stated(2, { quoted: true })],
      [3, stated(3)],
    ]),
    "run-replace",
  );
  expect((await rowOf(1)).slug).not.toBe(slug);
  const replaced = await printedDecisions();
  for (const [document, printed] of before) {
    expect(replaced.get(document)).not.toBe(printed);
  }

  const survey = await restore("run-replace", { dryRun: true });
  expect(await printedDecisions()).toEqual(replaced);
  const counted = { decisions: 3, restored: 3, alreadyPrior: 0, left: {} };
  expect(survey).toEqual({ type: "surveyed", summary: counted });
  expect(await restore("run-replace")).toEqual({
    type: "restored",
    summary: counted,
  });
  expect((await rowOf(1)).slug).toBe(slug);
  expect(await printedDecisions()).toEqual(before);
  expect(
    await db
      .select({ to: caseLawCitations.citedDecisionId })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.citingDecisionId, citing)),
  ).toEqual([{ to: id }]);
});

test("a restore's dry run asks before every chunk, says how far it read and stops when told", async () => {
  await insertAll(corpusOf([1, 2, 3, 4]));
  await replaceAll(editedCorpus([1, 2, 3, 4]), "run-replace");
  const governorAnswering = (
    verdict: () => "normal" | "stop",
    events: string[] = [],
  ): BulkRestoreOptions["governor"] => {
    let now = 1_000_000;
    return {
      readVerdict: async () => {
        events.push("asked");
        return await Promise.resolve({ kind: verdict(), signals: [] });
      },
      config: { ...defaultConfig, busyWindows: [], maxHeldMs: 60_000 },
      clock: () => now,
      sleep: async (milliseconds) => {
        events.push("waited");
        now += milliseconds;
        await Promise.resolve();
      },
    };
  };
  const chunking = { initial: 1, floor: 1, attempts: 2 };
  const events: string[] = [];
  const progress: unknown[] = [];
  const surveyed = await restore("run-replace", {
    dryRun: true,
    chunking,
    governor: governorAnswering(() => "normal", events),
    log: (event, fields) => {
      if (event === "case_law.bulk_restore.survey_progress") {
        progress.push(fields);
      }
    },
  });
  expect(surveyed).toMatchObject({ type: "surveyed" });
  expect(events).toEqual([1, 2, 3, 4].flatMap(() => ["asked", "waited"]));
  expect(progress.at(-1)).toMatchObject({ decisions: 4, partDecisions: 4 });

  let asked = 0;
  const stopped = await restore("run-replace", {
    dryRun: true,
    chunking,
    governor: governorAnswering(() => {
      asked += 1;
      return asked === 1 ? "normal" : "stop";
    }),
  });
  expect(stopped).toMatchObject({
    type: "stopped",
    stop: { type: "governor-stopped", verdict: "stop" },
    summary: { restored: 1 },
  });
  expect(governedRunExitCode(stopped)).toBe(2);

  const stop = new AbortController();
  const reason = new DOMException("The task was stopped", "AbortError");
  const read: string[] = [];
  const stopping = restore("run-replace", {
    dryRun: true,
    chunking,
    signal: stop.signal,
    governor: governorAnswering(() => {
      stop.abort(reason);
      return "normal";
    }),
    log: (event) => {
      read.push(event);
    },
  });
  expect(await rejectionOf(stopping)).toBe(reason);
  expect(read).toEqual([]);
});

test("an identifier someone declared after the replacement stays", async () => {
  await insertAll(corpusOf([1]));
  await replaceAll(editedCorpus([1]), "run-replace");
  const { id } = await rowOf(1);
  const declared = {
    decisionId: id,
    type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    value: "999 F.2d 1",
    normalizedValue: "999 f.2d 1",
    declaredAt: new Date("2026-12-01T00:00:00Z"),
  } as const;
  await db.insert(caseLawDecisionIdentifiers).values(declared);
  expect(await restore("run-replace")).toMatchObject({
    type: "restored",
    summary: { restored: 1 },
  });
  expect(
    await db.$count(
      caseLawDecisionIdentifiers,
      eq(caseLawDecisionIdentifiers.value, declared.value),
    ),
  ).toBe(1);
});

test("a decision written, taken down or retired since its replacement is left alone and named", async () => {
  const numbers = [1, 2, 3, 4];
  await insertAll(corpusOf([...numbers, 5]));
  const before = await printedDecisions();
  await replaceAll(editedCorpus(numbers), "run-replace");
  await replaceAll(
    new Map([[1, stated(1, { paragraphs: ["Written once more."] })]]),
    "run-later",
  );
  await withdraw(2);
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: (await rowOf(3)).id,
    canonicalDecisionId: (await rowOf(5)).id,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  const held = await printedDecisions();

  const { kinds, log } = leftLog();
  expect(await restore("run-replace", { log })).toEqual({
    type: "restored",
    summary: {
      decisions: 4,
      restored: 1,
      alreadyPrior: 0,
      left: { "changed-since": 1, withdrawn: 1, "identity-retired": 1 },
    },
  });
  expect(kinds).toEqual(
    new Map([
      [clusterId(1), "changed-since"],
      [clusterId(2), "withdrawn"],
      [clusterId(3), "identity-retired"],
    ]),
  );
  const after = await printedDecisions();
  for (const n of [1, 2, 3, 5]) {
    expect(after.get(clusterId(n))).toBe(
      held.get(clusterId(n)) ?? expect.unreachable(),
    );
  }
  expect(after.get(clusterId(4))).toBe(
    before.get(clusterId(4)) ?? expect.unreachable(),
  );
});

test("a redacted decision is never restored, before the comparison or after it", async () => {
  await insertAll(corpusOf([1, 2, 3]));
  await replaceAll(editedCorpus([1, 2, 3]), "run-replace");
  await redact(1);
  let reads = 0;
  const interfering: ScopedDb = async (work) => {
    const value = await scopedDb(work);
    reads += 1;
    if (reads === 1) {
      await redact(2);
    }
    return value;
  };
  const held = [await rowOf(1), await rowOf(2)].map(({ textS3Key }) => ({
    textS3Key,
    contentHash: null,
  }));
  const { kinds, log } = leftLog();
  expect(
    await restore("run-replace", { write: openDoor(interfering), log }),
  ).toMatchObject({
    type: "restored",
    summary: { restored: 1, left: { redacted: 2 } },
  });
  expect(reads).toBeGreaterThan(1);
  expect(kinds).toEqual(
    new Map([
      [clusterId(1), "redacted"],
      [clusterId(2), "redacted"],
    ]),
  );
  expect(
    [await rowOf(1), await rowOf(2)].map(({ textS3Key, contentHash }) => ({
      textS3Key,
      contentHash,
    })),
  ).toEqual(held);
});

test("a decision taken down between the comparison and the gate is never written", async () => {
  await insertAll(corpusOf([1, 2]));
  await replaceAll(editedCorpus([1, 2]), "run-replace");
  let reads = 0;
  const interfering: ScopedDb = async (work) => {
    const value = await scopedDb(work);
    reads += 1;
    if (reads === 1) {
      await withdraw(1);
    }
    return value;
  };
  const { kinds, log } = leftLog();
  const withdrawn = async () => (await rowOf(1)).textS3Key;
  const address = await withdrawn();
  expect(
    await restore("run-replace", { write: openDoor(interfering), log }),
  ).toMatchObject({
    type: "restored",
    summary: { restored: 1, left: { withdrawn: 1 } },
  });
  expect(reads).toBeGreaterThan(1);
  expect(kinds).toEqual(new Map([[clusterId(1), "withdrawn"]]));
  expect(await withdrawn()).toBe(address);
});

test("a saved state whose files the store lost or refuses stays saved, and the others return", async () => {
  await insertAll(corpusOf([1, 2, 3, 4, 5]));
  const before = await printedDecisions();
  const [lost, refused] = [await rowOf(3), await rowOf(4)];
  await replaceAll(editedCorpus([1, 2, 3, 4, 5]), "run-replace");
  const location = parseCorpusLocation(lost.textS3Key ?? expect.unreachable());
  const pack =
    location.type === "packed" ? location.packKey : expect.unreachable();
  const object =
    [...store.objects.keys()].find((key) => key.endsWith(`/${pack}`)) ??
    expect.unreachable();
  store.objects.delete(object);
  await scopedDb(
    async (tx) =>
      await writeCaseLawWithdrawalTombstonesTx(tx, {
        decisionId: refused.id,
        addresses: [refused.textS3Key],
      }),
  );
  const { kinds, log } = leftLog();
  const counted = {
    decisions: 5,
    restored: 3,
    alreadyPrior: 0,
    left: { "files-unreadable": 2 },
  };
  expect(await restore("run-replace", { dryRun: true })).toEqual({
    type: "surveyed",
    summary: counted,
  });
  expect(await restore("run-replace", { log })).toEqual({
    type: "restored",
    summary: counted,
  });
  expect(kinds).toEqual(
    new Map([
      [clusterId(3), "files-unreadable"],
      [clusterId(4), "files-unreadable"],
    ]),
  );
  const after = await printedDecisions();
  for (const n of [1, 2, 5]) {
    expect(after.get(clusterId(n))).toBe(
      before.get(clusterId(n)) ?? expect.unreachable(),
    );
  }
});

/**
 * Store what no writer of today could: no trigger of the tables fires, and
 * packs the row no longer names hold no reference to it.
 */
const writeAsBefore = async (n: number, set: SQL) =>
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      UPDATE case_law_decisions SET ${set}
      WHERE source_document_id = ${clusterId(n)}
    `);
    await tx.execute(sql`
      DELETE FROM case_law_corpus_pack_refs r USING case_law_decisions d
      WHERE r.decision_id = d.id AND NOT coalesce(r.location = ANY (ARRAY[
        d.text_s3_key, d.normalized_s3_key, d.ast_s3_key, d.source_raw_s3_key
      ]), false)
    `);
  });

test("saved states the tables no longer take are left and named, and every other decision returns", async () => {
  const numbers = [1, 2, 3, 4, 5, 6, 7];
  await insertAll(corpusOf(numbers));
  const before = await printedDecisions();
  await replaceAll(editedCorpus(numbers), "run-replace");
  const replaced = await printedDecisions();
  // The shard's last decision, and two that meet in one half of it.
  const inOrder = (await db.select().from(caseLawDecisions)).toSorted(
    (left, right) => (left.id < right.id ? -1 : 1),
  );
  const refused = [1, 2, 6].map(
    (at) =>
      inOrder.at(at)?.sourceDocumentId ??
      expect.unreachable("Seven are stored"),
  );
  for (const [key, bytes] of priors) {
    priors.set(
      key,
      await encodePriorSave(
        (await decodePriorSave(bytes)).decisions.map((decision) => {
          if (!refused.includes(decision.sourceDocumentId)) {
            return decision;
          }
          const state: { row: Record<string, unknown> } = JSON.parse(
            decision.state,
          );
          state.row["court"] = "<b>Supreme Court</b>";
          return { ...decision, state: JSON.stringify(state) };
        }),
      ),
    );
  }
  const { kinds, causes, log } = leftLog();
  // Stored rows are not asked, as with the guards a later migration added.
  await db.execute(sql`
    ALTER TABLE case_law_decisions ADD CONSTRAINT fixture_plain_court
    CHECK (court NOT LIKE '<%') NOT VALID
  `);
  const outcome = await restore("run-replace", {
    log,
    chunking: { initial: 7, floor: 1, attempts: 2 },
  });
  await db.execute(sql`
    ALTER TABLE case_law_decisions DROP CONSTRAINT fixture_plain_court
  `);
  expect(outcome).toEqual({
    type: "restored",
    summary: {
      decisions: 7,
      restored: 4,
      alreadyPrior: 0,
      left: { "state-refused": 3 },
    },
  });
  expect(kinds).toEqual(
    new Map(refused.map((document) => [document, "state-refused"])),
  );
  expect(JSON.stringify(causes)).toContain("fixture_plain_court");
  expect(await printedDecisions()).toEqual(
    new Map(
      [...before].map(([document, prior]) => [
        document,
        refused.includes(document)
          ? (replaced.get(document) ?? expect.unreachable("Replaced above"))
          : prior,
      ]),
    ),
  );
});

test("a fault that refuses every saved state stops the part instead of leaving them all", async () => {
  const numbers = Array.from({ length: 12 }, (_, at) => at + 1);
  await insertAll(corpusOf(numbers));
  await replaceAll(editedCorpus(numbers), "run-replace");
  const replaced = await printedDecisions();
  await db.execute(sql`
    CREATE FUNCTION fixture_rewrite_court() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN NEW.court := 'Another Court'; RETURN NEW; END $$
  `);
  await db.execute(sql`
    CREATE TRIGGER fixture_rewrite_court BEFORE UPDATE ON case_law_decisions
    FOR EACH ROW EXECUTE FUNCTION fixture_rewrite_court()
  `);
  const { kinds, log } = leftLog();
  const outcome = await restore("run-replace", {
    log,
    chunking: { initial: 12, floor: 1, attempts: 2 },
  });
  await db.execute(sql`DROP FUNCTION fixture_rewrite_court() CASCADE`);
  expect(outcome).toMatchObject({
    type: "stopped",
    stop: { type: "refused", refusal: { type: "prior-refused" } },
    summary: { restored: 0, left: { "state-refused": 10 } },
  });
  expect(kinds.size).toBe(10);
  expect(await printedDecisions()).toEqual(replaced);
});

test("a row stored before its text had a size returns, with the size the tables derive", async () => {
  await insertAll(corpusOf([1, 2]));
  await writeAsBefore(
    1,
    sql`fulltext = 'Řízení.', fulltext_bytes = NULL, text_s3_key = NULL,
        normalized_s3_key = NULL, ast_s3_key = NULL, content_hash = NULL`,
  );
  const before = await printedDecisions();
  await replaceAll(editedCorpus([1, 2]), "run-replace");
  expect(await restore("run-replace")).toMatchObject({
    type: "restored",
    summary: { restored: 2, left: {} },
  });
  const { id, fulltext, fulltextBytes } = await rowOf(1);
  expect({ fulltext, fulltextBytes }).toEqual({
    fulltext: "Řízení.",
    fulltextBytes: Buffer.byteLength("Řízení."),
  });
  await writeAsBefore(1, sql`fulltext_bytes = NULL`);
  expect(await printedDecisions()).toEqual(before);
  await writeAsBefore(1, sql`fulltext_bytes = ${Buffer.byteLength("Řízení.")}`);
  expect(await restore("run-replace")).toMatchObject({
    summary: { restored: 0, alreadyPrior: 2 },
  });
  expect((await rowOf(1)).id).toBe(id);
});

test("a raw envelope in an object of its own is asked for in the bucket it lies in", async () => {
  await insertAll(corpusOf([1, 2]));
  const loose = "case-law/raw/fixture/envelope-1.json";
  store.put(envBase.S3_BUCKET, loose, "{}", "application/json");
  await writeAsBefore(
    1,
    sql`source_raw_s3_key = ${loose}, parsed_source_raw_s3_key = ${loose}`,
  );
  const before = await printedDecisions();
  await replaceAll(editedCorpus([1, 2]), "run-replace");
  expect(await restore("run-replace")).toMatchObject({
    type: "restored",
    summary: { restored: 2, left: {} },
  });
  expect(await printedDecisions()).toEqual(before);
});

test("of two saves of a decision the newest one is restored", async () => {
  await insertAll(corpusOf([1, 2]));
  const before = await printedDecisions();
  await replaceAll(editedCorpus([1, 2]), "run-replace");
  const [key, bytes] = [...priors].at(0) ?? expect.unreachable();
  // An attempt that saved and then rolled back, before the row moved on.
  const earlier = key.replace(
    /-(?<order>\d+)\.jsonl\.zst$/u,
    (_name, order: string) => `-${BigInt(order) - 1n}.jsonl.zst`,
  );
  expect(earlier).not.toBe(key);
  priors.set(
    earlier,
    await encodePriorSave(
      (await decodePriorSave(bytes)).decisions.map((decision) => ({
        ...decision,
        state: decision.state.replaceAll("Petitioner", "Claimant"),
      })),
    ),
  );
  expect(await restore("run-replace")).toMatchObject({
    type: "restored",
    summary: { decisions: 2, restored: 2 },
  });
  expect(await printedDecisions()).toEqual(before);
});

test("a run that replaced nothing of the part is refused, not reported restored", async () => {
  await insertAll(corpusOf([1]));
  for (const dryRun of [true, false]) {
    expect(await restore("run-mistyped", { dryRun })).toMatchObject({
      type: "stopped",
      stop: { type: "refused", refusal: { type: "ledger-mismatch" } },
    });
  }
});

test("a restore lane overrun preserves acknowledged writes and stops at the floor", async () => {
  const numbers = [1, 2, 3];
  await insertAll(corpusOf(numbers));
  const before = await printedDecisions();
  await replaceAll(editedCorpus(numbers), "run-replace");
  let calls = 0;
  const write: BulkLoadWriteDoor = async (work) => {
    if (++calls === 1) {
      await opened(work);
    }
    return bulkLoadDoorOutcome({
      status: "overran",
      workTimeoutMs: 1000,
      laneMs: 0,
      sessionOpenMs: 0,
    });
  };
  expect(
    await restore("run-replace", {
      write,
      chunking: { initial: 2, floor: 1, attempts: 2 },
    }),
  ).toMatchObject({
    type: "stopped",
    stop: { type: "floor-overran", size: 1 },
    summary: { restored: 2 },
  });
  expect(calls).toBe(2);
  expect(await restore("run-replace")).toMatchObject({
    summary: { restored: 1 },
  });
  expect(await printedDecisions()).toEqual(before);
});

test("a restore stopped after a committed chunk goes on where it stopped", async () => {
  const numbers = [1, 2, 3, 4, 5];
  await insertAll(corpusOf(numbers));
  const before = await printedDecisions();
  await replaceAll(editedCorpus(numbers), "run-replace");
  let calls = 0;
  const dying: BulkLoadWriteDoor = async (work) => {
    calls += 1;
    if (calls === 2) {
      throw new Error("The task was stopped");
    }
    return await opened(work);
  };
  expect(
    await rejectionOf(restore("run-replace", { write: dying })),
  ).toMatchObject({
    message: "A bulk restore chunk failed",
    cause: { message: "The task was stopped" },
  });
  const halfway = await writersOf();
  expect(await isLoaded("run-replace")).toBe(false);
  const resumed = await restore("run-replace");
  expect(resumed).toMatchObject({
    type: "restored",
    summary: { decisions: 5, restored: 3, alreadyPrior: 2, left: {} },
  });
  expect(await printedDecisions()).toEqual(before);
  // What was back already is not written again.
  const finished = await writersOf();
  expect(
    [...finished].filter(([document, by]) => halfway.get(document) === by),
  ).toHaveLength(2);
});

test("a load a restore wrote over is loaded only once another run replaces it", async () => {
  const numbers = [1, 2, 3, 4, 5];
  await insertAll(corpusOf(numbers));
  const part = await transform(editedCorpus(numbers), "run-replace");
  expect(await isLoaded("run-replace")).toBe(false);
  loadedSummary(await load(part, "replace"));
  expect(await isLoaded("run-replace")).toBe(true);

  // Neither a dry run nor a restore that wrote nothing back changes that.
  await restore("run-replace", { dryRun: true });
  expect(await isLoaded("run-replace")).toBe(true);
  await rejectionOf(
    restore("run-replace", {
      write: async () => await Promise.reject(new Error("no lane")),
    }),
  );
  expect(await isLoaded("run-replace")).toBe(true);

  expect(await restore("run-replace")).toMatchObject({
    summary: { restored: 5 },
  });
  expect(await isLoaded("run-replace")).toBe(false);
  // The same load again would mark its shards without writing a decision.
  const restored = await writersOf();
  for (const dryRun of [true, false]) {
    expect(await load(part, "replace", { dryRun })).toMatchObject({
      type: "stopped",
      stop: { type: "refused", refusal: { type: "ledger-mismatch" } },
    });
  }
  expect(await isLoaded("run-replace")).toBe(false);
  expect(await writersOf()).toEqual(restored);

  await replaceAll(editedCorpus(numbers), "run-again");
  expect(await isLoaded("run-again")).toBe(true);
  expect(await isLoaded("run-replace")).toBe(false);
});

test("two replacements are undone newest first, and a restored corpus can be replaced again", async () => {
  await insertAll(corpusOf([1, 2]));
  const first = await printedDecisions();
  await replaceAll(editedCorpus([1, 2]), "run-one");
  const second = await printedDecisions();
  const twice: Corpus = new Map(
    [1, 2].map((n) => [n, stated(n, { court: "ca9", page: 700 + n })]),
  );
  await replaceAll(twice, "run-two");
  const third = await printedDecisions();

  expect(await restore("run-one")).toMatchObject({
    summary: { restored: 0, left: { "changed-since": 2 } },
  });
  expect(await printedDecisions()).toEqual(third);
  expect(await restore("run-two")).toMatchObject({ summary: { restored: 2 } });
  expect(await printedDecisions()).toEqual(second);
  expect(await restore("run-one")).toMatchObject({ summary: { restored: 2 } });
  expect(await printedDecisions()).toEqual(first);
  await replaceAll(twice, "run-three");
  expect(await restore("run-three")).toMatchObject({
    summary: { restored: 2 },
  });
  expect(await printedDecisions()).toEqual(first);
});

test("nothing is replaced whose state could not be saved", async () => {
  await insertAll(corpusOf([1, 2]));
  const before = await writersOf();
  const part = await transform(editedCorpus([1, 2]), "run-replace");
  expect(
    await load(part, "replace", {
      priorRows: {
        prefix: TEST_PRIOR_ROWS_PREFIX,
        put: async () => await Promise.reject(new Error("the store refused")),
      },
    }),
  ).toMatchObject({ type: "stopped" });
  expect(await writersOf()).toEqual(before);
  expect(loadedSummary(await load(part, "replace"))).toMatchObject({
    replaced: 2,
  });
});

test("a shard whose saves do not name every replaced decision restores nothing", async () => {
  await insertAll(corpusOf([1, 2, 3]));
  await replaceAll(editedCorpus([1, 2, 3]), "run-replace");
  const replaced = await writersOf();
  const lost = [...priors.keys()].at(0) ?? expect.unreachable();
  priors.delete(lost);
  for (const dryRun of [true, false]) {
    expect(await restore("run-replace", { dryRun })).toMatchObject({
      type: "stopped",
      stop: { type: "saves-missing", replaced: 3 },
    });
  }
  expect(await writersOf()).toEqual(replaced);
});

const PROPERTY_RUNS = 10;
const SIZE = 3;

test(
  "replacing any stored corpus and restoring it leaves every touched column as it was, and restoring again writes nothing",
  async () => {
    const corpus = corpusArbitrary(SIZE);
    await assertProperty(
      "replacing any stored corpus and restoring it leaves every touched column as it was, and restoring again writes nothing",
      fc.property(corpus, corpus, async (before, after) => {
        await clear();
        await insertAll(before);
        const stored = await printedDecisions();
        const loaded = loadedSummary(
          await load(await transform(after, "run-replace"), "replace"),
        );
        const replaced = "replaced" in loaded ? loaded.replaced : Number.NaN;

        expect(await restore("run-replace")).toEqual({
          type: "restored",
          summary: {
            decisions: replaced,
            restored: replaced,
            alreadyPrior: 0,
            left: {},
          },
        });
        expect(await printedDecisions()).toEqual(stored);

        const writers = await writersOf();
        expect(await restore("run-replace")).toEqual({
          type: "restored",
          summary: {
            decisions: replaced,
            restored: 0,
            alreadyPrior: replaced,
            left: {},
          },
        });
        expect(await writersOf()).toEqual(writers);
      }),
      { numRuns: PROPERTY_RUNS },
    );
  },
  propertyTestTimeout(120_000),
);
