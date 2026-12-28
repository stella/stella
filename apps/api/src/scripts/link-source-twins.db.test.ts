/**
 * Linking the twins a file names, and the way back. The run works over a
 * migrated PGlite database through the same plan the command calls: what it
 * links it can unlink to the byte, it never links content other than what was
 * compared, and it takes neither more nor fewer pairs than the file names.
 */
import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { defaultConfig, type Verdict } from "@stll/db-load-gate/health";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCitations,
  caseLawDecisionAliases,
  caseLawDecisionAliasMovedIdentities,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
} from "@/api/db/schema";
import { drainCitationArrivals } from "@/api/handlers/case-law/citation-arrivals";
import { governedRunExitCode } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { resolveCitationBatch } from "@/api/lib/case-law/citation-resolution";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { legacyTrustedUsaCourts } from "@/api/lib/case-law/decision-court-identity";
import {
  AliasPageTooLarge,
  applyRepublishedDecisionBatch,
  reverseRepublishedDecisionBatch,
} from "@/api/scripts/link-republished-decisions-plan";
import {
  parseSourceTwinPairs,
  runSourceTwins,
  type SourceTwinPair,
  sourceTwinPartOf,
  type SourceTwinRunOptions,
} from "@/api/scripts/link-source-twins-plan";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { drainTestCitationKeyReopens } from "@/api/tests/helpers/citation-key-reopen";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const SOURCE_ID = createSafeId<"caseLawSource">();
const OTHER_SOURCE_ID = createSafeId<"caseLawSource">();
const COURT =
  legacyTrustedUsaCourts().at(0) ?? panic("USA fixture court is absent");

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    await db.insert(caseLawSources).values([
      { id: SOURCE_ID, adapterKey: "twin-source", name: "Twins" },
      { id: OTHER_SOURCE_ID, adapterKey: "other-source", name: "Other" },
    ]);
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  const sourceIds = [SOURCE_ID, OTHER_SOURCE_ID];
  await db
    .delete(caseLawDecisionAliases)
    .where(
      eq(
        caseLawDecisionAliases.pairKind,
        CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
      ),
    );
  await db
    .delete(caseLawDecisionSourceIdentities)
    .where(inArray(caseLawDecisionSourceIdentities.sourceId, sourceIds));
  await db
    .delete(caseLawDecisions)
    .where(inArray(caseLawDecisions.sourceId, sourceIds));
});

const NORMAL: Verdict = { kind: "normal", signals: [] };
const STOP: Verdict = { kind: "stop", signals: [] };
const DEGRADED: Verdict = { kind: "degraded", signals: [] };

/** A content hash per label, so a test reads by name which text a row holds. */
const hashOf = (label: string): string => sha256Hex(label);

const document = (sourceDocumentId: string) => ({
  sourceDocumentId,
  contentHash: hashOf(sourceDocumentId),
});

const twin = (canonical: string, retired: string): SourceTwinPair => ({
  canonical: document(canonical),
  retired: document(retired),
});

const store = async (
  sourceDocumentId: string,
  sourceId: SafeId<"caseLawSource"> = SOURCE_ID,
) => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    sourceDocumentId,
    country: "USA",
    court: COURT.name,
    courtId: COURT.courtId,
    language: "en",
    caseNumber: `No. ${sourceDocumentId}`,
    decisionDate: "2001-02-03",
    decisionType: "opinion",
    fulltext: `Opinion ${sourceDocumentId}`,
    contentHash: hashOf(sourceDocumentId),
  });
  await db.insert(caseLawDecisionSourceIdentities).values({
    sourceId,
    sourceDocumentId,
    decisionId: id,
    sourceRawS3Key: `raw/${sourceDocumentId}`,
  });
  return id;
};

const storeAll = async (...documents: readonly string[]) => {
  for (const sourceDocumentId of documents) {
    await store(sourceDocumentId);
  }
};

/** Every column of every row the links may touch, as PostgreSQL writes it. */
const SNAPSHOT_TABLES = [
  "case_law_decisions",
  "case_law_decision_source_identities",
  "case_law_decision_identifiers",
  "case_law_decision_aliases",
  "case_law_decision_alias_moved_identities",
  "case_law_citations",
] as const;

const snapshot = async () => {
  const tables: Record<string, unknown[]> = {};
  for (const table of SNAPSHOT_TABLES) {
    const { rows } = await db.execute(
      sql`SELECT to_jsonb(stored)::text AS stored FROM ${sql.identifier(table)} stored ORDER BY 1`,
    );
    tables[table] = rows;
  }
  return tables;
};

const ownerOf = async (sourceDocumentId: string) => {
  const [owner] = await db
    .select({ document: caseLawDecisions.sourceDocumentId })
    .from(caseLawDecisionSourceIdentities)
    .innerJoin(
      caseLawDecisions,
      eq(caseLawDecisions.id, caseLawDecisionSourceIdentities.decisionId),
    )
    .where(
      eq(caseLawDecisionSourceIdentities.sourceDocumentId, sourceDocumentId),
    );
  return owner?.document;
};

const retiredDocuments = async () =>
  (
    await db
      .select({ document: caseLawDecisions.sourceDocumentId })
      .from(caseLawDecisions)
      .where(sql`${caseLawDecisions.retiredAt} IS NOT NULL`)
      .orderBy(caseLawDecisions.sourceDocumentId)
  ).map(({ document: stored }) => stored);

const run = async (
  options: Pick<SourceTwinRunOptions, "pairs" | "action"> &
    Partial<SourceTwinRunOptions>,
) => {
  let now = 1_000_000;
  const left: unknown[] = [];
  const pages: unknown[] = [];
  const outcome = await runSourceTwins({
    sourceId: SOURCE_ID,
    dryRun: false,
    isPartLoaded: async () => await Promise.resolve(true),
    pageSize: 2,
    read: async (work) =>
      await db.transaction(async (tx) => await work(testTransaction(tx))),
    write: async (work) => ({
      type: "ran",
      value: await runExclusiveCitationGraphTransaction(
        async (inGraph) =>
          await db.transaction(
            async (tx) => await inGraph(testTransaction(tx)),
          ),
        work,
      ),
    }),
    governor: {
      readVerdict: async () => await Promise.resolve(NORMAL),
      config: { ...defaultConfig, busyWindows: [], maxHeldMs: 60_000 },
      clock: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
        await Promise.resolve();
      },
    },
    log: (event, fields) => {
      if (event === "case_law.source_twins.pair_left") {
        left.push(fields["outcome"]);
      }
      if (event === "case_law.source_twins.page_committed") {
        pages.push(fields["nextPair"]);
      }
    },
    ...options,
  });
  return { outcome, left, pages };
};

test("linking then unlinking a file leaves every row as it was", async () => {
  await storeAll("a", "a-2", "a-3", "b", "b-2", "alone");
  const before = await snapshot();
  const pairs = [twin("a", "a-2"), twin("a", "a-3"), twin("b", "b-2")];

  const linked = await run({ pairs, action: "link" });
  expect(linked.outcome).toEqual({ type: "complete", counts: { written: 3 } });
  expect(linked.pages).toEqual([2, 3]);
  expect(await retiredDocuments()).toEqual(["a-2", "a-3", "b-2"]);
  expect(await ownerOf("a-2")).toBe("a");
  expect(await ownerOf("a-3")).toBe("a");
  expect(await ownerOf("b-2")).toBe("b");
  expect(await ownerOf("alone")).toBe("alone");

  const unlinked = await run({ pairs, action: "unlink" });
  expect(unlinked.outcome).toEqual({
    type: "complete",
    counts: { written: 3 },
  });
  expect(await snapshot()).toEqual(before);
});

const storedCitationTwins = async () => {
  const canonical = await store("earlier");
  const copy = await store("later");
  const citing = await store("citing");
  await db
    .update(caseLawDecisions)
    .set({
      country: "POL",
      language: "pl",
      courtId: null,
      court: "Trybunał Konstytucyjny",
      decisionDate: sql`CASE id WHEN ${canonical}::uuid THEN DATE '2010-01-01'
      WHEN ${copy}::uuid THEN DATE '2015-01-01' ELSE DATE '2012-01-01' END`,
    })
    .where(inArray(caseLawDecisions.id, [canonical, copy, citing]));
  const identifier = "iicsk/9/2011";
  const legacy = "kio/77/2011";
  await db
    .update(caseLawDecisions)
    .set({ citationKey: citationFixtureKeyOf(legacy) })
    .where(eq(caseLawDecisions.id, copy));
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: copy,
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value: identifier,
    normalizedValue: identifier,
  });
  return {
    canonical,
    copy,
    citing,
    identifier,
    legacy,
    pairs: [twin("earlier", "later")],
  };
};

const settledAnswers = async () => {
  await drainCitationArrivals(db.transaction.bind(db));
  await drainTestCitationKeyReopens(db);
  await resolveCitationBatch(transactionScopedDb(db), {
    limit: 50,
    after: null,
  });
  const rows = await db.select().from(caseLawCitations);
  return Object.fromEntries(
    rows.map((row) => [
      row.citationText,
      row.resolutionStatus === CITATION_RESOLUTION_STATUS.RESOLVED
        ? row.citedDecisionId
        : row.resolutionStatus,
    ]),
  );
};

test("a 2012 citation of a 2015 copy reaches its 2010 canonical decision only while linked", async () => {
  const { canonical, citing, identifier, legacy, pairs } =
    await storedCitationTwins();
  await db.insert(caseLawCitations).values(
    [identifier, legacy].map((key) => ({
      citingDecisionId: citing,
      citationText: key,
      citationKey: citationFixtureKeyOf(key),
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      normalizedIdentifierValue: key,
    })),
  );
  const unmatched = {
    [identifier]: CITATION_RESOLUTION_STATUS.UNMATCHED,
    [legacy]: CITATION_RESOLUTION_STATUS.UNMATCHED,
  };
  expect(await settledAnswers()).toEqual(unmatched);
  await run({ pairs, action: "link" });
  expect(await settledAnswers()).toEqual({
    [identifier]: canonical,
    [legacy]: canonical,
  });
  await run({ pairs, action: "unlink" });
  expect(await settledAnswers()).toEqual(unmatched);
});

test("unlinking and relinking moves a citation left pointing at a previously retired copy", async () => {
  const { canonical, copy, citing, identifier, pairs } =
    await storedCitationTwins();
  await db
    .update(caseLawDecisions)
    .set({ decisionDate: "2016-01-01" })
    .where(eq(caseLawDecisions.id, citing));
  await db
    .update(caseLawDecisionSourceIdentities)
    .set({ decisionId: canonical })
    .where(eq(caseLawDecisionSourceIdentities.decisionId, copy));
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: copy,
    canonicalDecisionId: canonical,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
  });
  await db.insert(caseLawDecisionAliasMovedIdentities).values({
    retiredDecisionId: copy,
    sourceId: SOURCE_ID,
    sourceDocumentId: "later",
  });
  await db.insert(caseLawCitations).values({
    citingDecisionId: citing,
    citedDecisionId: copy,
    citationText: identifier,
    citationKey: citationFixtureKeyOf(identifier),
    identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    normalizedIdentifierValue: identifier,
    resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
  });
  expect((await run({ pairs, action: "unlink" })).outcome.counts).toEqual({
    written: 1,
  });
  expect((await run({ pairs, action: "link" })).outcome.counts).toEqual({
    written: 1,
  });
  expect(await settledAnswers()).toEqual({ [identifier]: canonical });
});

test("the locked page counts group edges and stale targets of any status before moving any pair", async () => {
  const citing = await store("citing");
  const member = await store("group-member");
  const a = await store("a");
  const b = await store("b");
  await storeAll("a-2", "b-2");
  await db
    .update(caseLawDecisions)
    .set({ languageGroupKey: "group-a" })
    .where(inArray(caseLawDecisions.id, [a, member]));
  await db.execute(sql`
    INSERT INTO case_law_citations (id, citing_decision_id, cited_decision_id, citation_text, resolution_status)
    SELECT gen_random_uuid(), ${citing}::uuid,
           CASE WHEN n = 1 THEN ${a}::uuid ELSE ${member}::uuid END, n::text,
           CASE WHEN n = 1 THEN 'resolved' ELSE 'pending' END
      FROM generate_series(1, 5000) n
    UNION ALL SELECT gen_random_uuid(), ${citing}::uuid, ${b}::uuid, 'extra', 'ambiguous'`);
  const pairs = [twin("a", "a-2"), twin("b", "b-2")];
  const refuse = async (action: SourceTwinRunOptions["action"]) => {
    const before = await snapshot();
    const events: string[] = [];
    expect(
      await rejectionOf(
        run({
          pairs,
          action,
          log: (event) => {
            events.push(event);
          },
        }),
      ),
    ).toBeInstanceOf(AliasPageTooLarge);
    expect(events).not.toContain("case_law.source_twins.page_committed");
    expect(await snapshot()).toEqual(before);
  };
  await refuse("link");
  const warning = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    expect((await run({ pairs, action: "link", pageSize: 1 })).pages).toEqual([
      1, 2,
    ]);
    expect(warning).not.toHaveBeenCalled();
    await refuse("unlink");
    await db.execute(sql`
      INSERT INTO case_law_citations (id, citing_decision_id, cited_decision_id, citation_text)
      VALUES (gen_random_uuid(), ${citing}::uuid, ${a}::uuid, 'one over')`);
    expect((await run({ pairs, action: "unlink", pageSize: 1 })).pages).toEqual(
      [1, 2],
    );
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining("more than 5,000"),
    );
    expect(await retiredDocuments()).toEqual([]);
  } finally {
    warning.mockRestore();
  }
});

test("an action run again writes nothing", async () => {
  await storeAll("a", "a-2");
  const pairs = [twin("a", "a-2")];
  await run({ pairs, action: "link" });
  const linked = await snapshot();
  expect(await run({ pairs, action: "link" })).toEqual({
    outcome: { type: "complete", counts: { linked: 1 } },
    left: [],
    pages: [],
  });
  expect(await snapshot()).toEqual(linked);

  await run({ pairs, action: "unlink" });
  const unlinked = await snapshot();
  expect((await run({ pairs, action: "unlink" })).outcome).toEqual({
    type: "complete",
    counts: { ready: 1 },
  });
  expect(await snapshot()).toEqual(unlinked);
});

test("unlinking takes only the pairs the file names", async () => {
  await storeAll("a", "a-2", "a-3", "b", "b-2");
  const pairs = [twin("a", "a-2"), twin("a", "a-3"), twin("b", "b-2")];
  await run({ pairs, action: "link" });
  await run({ pairs: [twin("a", "a-3")], action: "unlink" });
  expect(await retiredDocuments()).toEqual(["a-2", "b-2"]);
  expect(await ownerOf("a-3")).toBe("a-3");
  expect(await ownerOf("a-2")).toBe("a");
});

test("a pair that is not what was compared is left alone and named", async () => {
  await storeAll("a", "a-2", "b", "b-2", "c", "c-2", "d", "d-2", "e", "e-2");
  const set = async (
    sourceDocumentId: string,
    values: Partial<typeof caseLawDecisions.$inferInsert>,
  ) => {
    await db
      .update(caseLawDecisions)
      .set(values)
      .where(eq(caseLawDecisions.sourceDocumentId, sourceDocumentId));
  };
  await set("a-2", { contentHash: hashOf("changed since") });
  await set("b", { contentHash: hashOf("changed since") });
  await set("c-2", { contentHash: null });
  await set("d", {
    redactedAt: new Date("2026-11-20T10:00:00.000Z"),
    fulltext: null,
    contentHash: null,
  });
  await db
    .delete(caseLawDecisionSourceIdentities)
    .where(eq(caseLawDecisionSourceIdentities.sourceDocumentId, "e-2"));
  const before = await snapshot();

  const pairs = [
    twin("a", "a-2"),
    twin("b", "b-2"),
    twin("c", "c-2"),
    twin("d", "d-2"),
    twin("e", "e-2"),
    twin("e", "never-stored"),
  ];
  const { left, outcome, pages } = await run({ pairs, action: "link" });
  expect(outcome).toEqual({
    type: "complete",
    counts: { changed: 3, erased: 1, "no-identity": 1, "not-stored": 1 },
  });
  expect(left).toEqual([
    "changed",
    "changed",
    "changed",
    "erased",
    "no-identity",
    "not-stored",
  ]);
  expect(pages).toEqual([]);
  expect(await snapshot()).toEqual(before);
});

test("the write itself refuses content that changed after the survey", async () => {
  await storeAll("a", "a-2");
  const { outcome } = await run({
    pairs: [twin("a", "a-2")],
    action: "link",
    write: async (work) => {
      await db
        .update(caseLawDecisions)
        .set({ contentHash: hashOf("written between") })
        .where(eq(caseLawDecisions.sourceDocumentId, "a"));
      return {
        type: "ran",
        value: await runExclusiveCitationGraphTransaction(
          async (inGraph) =>
            await db.transaction(
              async (tx) => await inGraph(testTransaction(tx)),
            ),
          work,
        ),
      };
    },
  });
  expect(outcome).toEqual({ type: "complete", counts: { skipped: 1 } });
  expect(await retiredDocuments()).toEqual([]);
  expect(await ownerOf("a-2")).toBe("a-2");
});

test("an erased twin is not brought back by unlinking", async () => {
  await storeAll("a", "a-2");
  const pairs = [twin("a", "a-2")];
  await run({ pairs, action: "link" });
  await db
    .update(caseLawDecisions)
    .set({
      redactedAt: new Date("2026-11-20T10:00:00.000Z"),
      fulltext: null,
      contentHash: null,
    })
    .where(eq(caseLawDecisions.sourceDocumentId, "a"));
  const { left, outcome } = await run({ pairs, action: "unlink" });
  expect(outcome).toEqual({
    type: "complete",
    counts: { "refused-erased": 1 },
  });
  expect(left).toEqual(["refused-erased"]);
  expect(await retiredDocuments()).toEqual(["a-2"]);
});

test("a stopped run says where, and the next one finishes the file", async () => {
  await storeAll("a", "a-2", "b", "b-2", "c", "c-2");
  const pairs = [twin("a", "a-2"), twin("b", "b-2"), twin("c", "c-2")];
  let verdicts = 0;
  let now = 1_000_000;
  const stopped = await run({
    pairs,
    action: "link",
    pageSize: 1,
    governor: {
      // The first page reads two verdicts: its admission and the recheck in
      // the lane.
      readVerdict: async () => {
        verdicts += 1;
        return await Promise.resolve(verdicts <= 2 ? NORMAL : STOP);
      },
      config: { ...defaultConfig, busyWindows: [], maxHeldMs: 60_000 },
      clock: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
        await Promise.resolve();
      },
    },
  });
  expect(stopped.outcome).toEqual({
    type: "stopped",
    stop: "governor",
    nextPair: 1,
    counts: { written: 1 },
  });
  expect(await retiredDocuments()).toEqual(["a-2"]);

  const busy = await run({
    pairs,
    action: "link",
    write: async () => await Promise.resolve({ type: "busy" }),
  });
  expect(busy.outcome).toMatchObject({ type: "stopped", stop: "lane-busy" });
  expect(await retiredDocuments()).toEqual(["a-2"]);

  expect((await run({ pairs, action: "link" })).outcome).toEqual({
    type: "complete",
    counts: { linked: 1, written: 2 },
  });
  expect(await retiredDocuments()).toEqual(["a-2", "b-2", "c-2"]);
});

test("a verdict that turns while the page waits for the lane holds the page", async () => {
  await storeAll("a", "a-2", "b", "b-2");
  const pairs = [twin("a", "a-2"), twin("b", "b-2")];
  /** A governor whose verdicts follow `script`, then the last of it. */
  const scripted = (script: readonly Verdict[]) => {
    let read = 0;
    let now = 1_000_000;
    const held: number[] = [];
    return {
      held,
      governor: {
        readVerdict: async () => {
          read += 1;
          return await Promise.resolve(
            script.at(Math.min(read, script.length) - 1) ??
              expect.unreachable(),
          );
        },
        config: { ...defaultConfig, busyWindows: [], maxHeldMs: 60_000 },
        clock: () => now,
        sleep: async (milliseconds: number) => {
          held.push(milliseconds);
          now += milliseconds;
          await Promise.resolve();
        },
      },
    };
  };

  // Admitted on a healthy verdict, stopped by the one in the lane: nothing
  // is written, and the run says it stopped before the first pair.
  const stopped = scripted([NORMAL, STOP]);
  expect(
    (await run({ pairs, action: "link", governor: stopped.governor })).outcome,
  ).toEqual({ type: "stopped", stop: "governor", nextPair: 0, counts: {} });
  expect(await retiredDocuments()).toEqual([]);

  // Held in the lane, then healthy again: the page waits out the hold and
  // is written on the later verdict.
  const recovered = scripted([NORMAL, STOP, NORMAL]);
  expect(
    (await run({ pairs, action: "link", governor: recovered.governor }))
      .outcome,
  ).toEqual({ type: "complete", counts: { written: 2 } });
  expect(recovered.held.some((milliseconds) => milliseconds > 0)).toBe(true);
  expect(await retiredDocuments()).toEqual(["a-2", "b-2"]);
});

test("an admission that keeps allowing more than the lane does still moves on", async () => {
  await storeAll("a", "a-2", "b", "b-2");
  const pairs = [twin("a", "a-2"), twin("b", "b-2")];
  // Every admission reads a healthy verdict and every recheck in the lane a
  // degraded one, which allows a smaller page: no hold ever ends retries, so
  // only the run itself can bound the verdicts it reads.
  let reads = 0;
  let now = 1_000_000;
  const { outcome } = await run({
    pairs,
    action: "link",
    governor: {
      readVerdict: async () => {
        reads += 1;
        expect(reads).toBeLessThanOrEqual(20);
        return await Promise.resolve(reads % 2 === 1 ? NORMAL : DEGRADED);
      },
      config: { ...defaultConfig, busyWindows: [], maxHeldMs: 60_000 },
      clock: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
        await Promise.resolve();
      },
    },
  });
  expect(outcome).toEqual({ type: "complete", counts: { written: 2 } });
  expect(await retiredDocuments()).toEqual(["a-2", "b-2"]);
});

test("a dry run surveys the whole file and writes nothing", async () => {
  await storeAll("a", "a-2", "b", "b-2");
  const before = await snapshot();
  const { outcome } = await run({
    pairs: [twin("a", "a-2"), twin("b", "b-2"), twin("b", "never-stored")],
    action: "link",
    dryRun: true,
    write: () => panic("A dry run opens no write"),
  });
  expect(outcome).toEqual({
    type: "complete",
    counts: { ready: 2, "not-stored": 1 },
  });
  expect(await snapshot()).toEqual(before);
});

test("a part whose load has not ended is not linked, though its pairs are ready", async () => {
  await storeAll("a", "a-2", "b", "b-2");
  const before = await snapshot();
  const isPartLoaded = async () => await Promise.resolve(false);
  const pairs = [twin("a", "a-2"), twin("b", "b-2")];
  for (const dryRun of [true, false]) {
    // db-await-in-loop: the two modes of one refusal, each on its own
    const { outcome } = await run({
      pairs,
      action: "link",
      dryRun,
      isPartLoaded,
      write: () => panic("A refused run writes nothing"),
    });
    expect(outcome).toEqual({
      type: "refused",
      refusal: "part-not-loaded",
      counts: {},
    });
    expect(governedRunExitCode(outcome)).toBe(1);
  }
  expect(await snapshot()).toEqual(before);

  // The way back never waits for a load, nor asks which one it was: one group
  // is undone from a file of one line, kept under any key.
  await run({ pairs: [twin("a", "a-2")], action: "link" });
  const linkedOne = await snapshot();
  await run({ pairs: [twin("b", "b-2")], action: "link" });
  const unlink = async (pair: SourceTwinPair) => {
    const file = `${JSON.stringify({ canonical: pair.canonical, retired: [pair.retired] })}\n`;
    expect(
      sourceTwinPartOf({ action: "unlink", pairsKey: "undo/one.ndjson" }),
    ).toEqual(Result.ok(null));
    return await run({
      pairs: parseSourceTwinPairs(file).unwrap("the one line reads"),
      action: "unlink",
      isPartLoaded: () => panic("Unlinking asks for no load"),
    });
  };
  const undone = await unlink(twin("b", "b-2"));
  expect(undone.outcome).toEqual({ type: "complete", counts: { written: 1 } });
  expect(await snapshot()).toEqual(linkedOne);
  await unlink(twin("a", "a-2"));
  expect(await snapshot()).toEqual(before);
});

test("a restore between two pages ends the link before the second is written", async () => {
  await storeAll("a", "a-2", "b", "b-2");
  const pairs = [twin("a", "a-2"), twin("b", "b-2")];
  let restored = false;
  const { outcome } = await run({
    pairs,
    action: "link",
    pageSize: 1,
    isPartLoaded: async () => await Promise.resolve(!restored),
    log: (event) => {
      if (event === "case_law.source_twins.page_committed") {
        restored = true;
      }
    },
  });
  expect(outcome).toEqual({
    type: "refused",
    refusal: "part-not-loaded",
    counts: { written: 1 },
  });
  expect(governedRunExitCode(outcome)).toBe(1);
  expect(await retiredDocuments()).toEqual(["a-2"]);
  expect(await ownerOf("b-2")).toBe("b-2");
});

test("a restore between two pages ends a dry run before it counts the second", async () => {
  await storeAll("a", "a-2", "b", "b-2");
  let restored = false;
  const { outcome } = await run({
    pairs: [twin("a", "a-2"), twin("b", "b-2")],
    action: "link",
    dryRun: true,
    pageSize: 1,
    isPartLoaded: async () => await Promise.resolve(!restored),
    write: () => panic("A dry run opens no write"),
    log: (event) => {
      if (event === "case_law.source_twins.survey_progress") {
        restored = true;
      }
    },
  });
  expect(outcome).toEqual({
    type: "refused",
    refusal: "part-not-loaded",
    counts: { ready: 1 },
  });
});

test("the key of a file to link names its run and part, or is refused", () => {
  const partOf = (pairsKey: string) =>
    sourceTwinPartOf({ action: "link", pairsKey });
  expect(
    partOf(
      "operator-output/transform/us-20261224.a1/twins/federal-2/twin-pairs.ndjson",
    ).unwrap(),
  ).toEqual({ runId: "us-20261224.a1", part: "federal-2" });
  for (const key of [
    "twins/federal-2/twin-pairs.ndjson",
    "run/twins/twin-pairs.ndjson",
    "run/twins/federal-2/twin-map.ndjson",
    "run/twins/federal-2/twin-pairs.ndjson.old",
  ]) {
    expect(partOf(key).isErr()).toBe(true);
  }
});

/** Pairs nothing stores, enough of them for a page size to show. */
const unstoredPairs = (count: number) =>
  Array.from({ length: count }, (_, n) => twin(`none-${n}`, `none-${n}-2`));

test("a dry run asks the load governor before every page, waits between them and grows back", async () => {
  const events: string[] = [];
  const surveyedTo: unknown[] = [];
  let now = 1_000_000;
  let asked = 0;
  const { outcome } = await run({
    pairs: unstoredPairs(120),
    action: "link",
    dryRun: true,
    pageSize: 8,
    write: () => panic("A dry run opens no write"),
    read: async (work) => {
      events.push("read");
      return await db.transaction(
        async (tx) => await work(testTransaction(tx)),
      );
    },
    governor: {
      readVerdict: async () => {
        events.push("asked");
        asked += 1;
        return await Promise.resolve(
          asked <= 3 ? { kind: "degraded" as const, signals: [] } : NORMAL,
        );
      },
      config: { ...defaultConfig, busyWindows: [], maxHeldMs: 60_000 },
      clock: () => now,
      sleep: async (milliseconds) => {
        events.push("waited");
        now += milliseconds;
        await Promise.resolve();
      },
    },
    log: (event, fields) => {
      if (event === "case_law.source_twins.survey_progress") {
        expect(fields["partPairs"]).toBe(120);
        surveyedTo.push(fields["pairs"]);
      }
    },
  });
  expect(outcome).toEqual({ type: "complete", counts: { "not-stored": 120 } });
  // The ledger is read once, before the first page is asked for.
  expect(events).toEqual([
    "read",
    ...surveyedTo
      .flatMap(() => ["asked", "read", "waited"])
      .slice(0, surveyedTo.length * 3 - 1),
  ]);
  const sizes = surveyedTo.map(
    (to, page) => Number(to) - Number(surveyedTo[page - 1] ?? 0),
  );
  expect(sizes.slice(0, 3)).toEqual([4, 2, 1]);
  expect(Math.max(...sizes)).toBe(8);
});

test("a stop verdict ends a dry run where it stands, and an abort before it reads", async () => {
  let asked = 0;
  let reads = 0;
  let now = 1_000_000;
  const read: SourceTwinRunOptions["read"] = async (work) => {
    reads += 1;
    return await db.transaction(async (tx) => await work(testTransaction(tx)));
  };
  const governorAnswering = (
    verdict: () => Verdict,
  ): SourceTwinRunOptions["governor"] => ({
    readVerdict: async () => await Promise.resolve(verdict()),
    config: { ...defaultConfig, busyWindows: [], maxHeldMs: 60_000 },
    clock: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
      await Promise.resolve();
    },
  });
  const options = {
    pairs: unstoredPairs(6),
    action: "link",
    dryRun: true,
    pageSize: 2,
    read,
  } as const;
  const { outcome } = await run({
    ...options,
    governor: governorAnswering(() => {
      asked += 1;
      return asked === 1 ? NORMAL : STOP;
    }),
  });
  expect(outcome).toEqual({
    type: "stopped",
    stop: "governor",
    nextPair: 2,
    counts: { "not-stored": 2 },
  });
  expect(governedRunExitCode(outcome)).toBe(2);
  // The ledger, then the one page.
  expect(reads).toBe(2);

  const stop = new AbortController();
  const reason = new DOMException("The task was stopped", "AbortError");
  const stopping = run({
    ...options,
    signal: stop.signal,
    governor: governorAnswering(() => {
      stop.abort(reason);
      return NORMAL;
    }),
  });
  expect(await rejectionOf(stopping)).toBe(reason);
  // The ledger again, and no page.
  expect(reads).toBe(3);

  // Stopped before it started, a run reads nothing at all.
  expect(await rejectionOf(run({ ...options, signal: stop.signal }))).toBe(
    reason,
  );
  expect(reads).toBe(3);
});

test("twins and republications each keep to their own sources and way back", async () => {
  const canonical = await store("a");
  const duplicate = await store("a-2");
  const foreign = await store("a", OTHER_SOURCE_ID);
  const inGraph = async <T>(
    work: Parameters<
      typeof runExclusiveCitationGraphTransaction<
        ReturnType<typeof testTransaction>,
        T
      >
    >[1],
  ) =>
    await runExclusiveCitationGraphTransaction(
      async (admitted) =>
        await db.transaction(async (tx) => await admitted(testTransaction(tx))),
      work,
    );
  const reconcile = async () => await Promise.resolve();

  // One source's documents are no republication, whatever asks for it.
  await inGraph(
    async (tx) =>
      await applyRepublishedDecisionBatch(
        tx,
        { type: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished },
        [{ canonical: { id: canonical }, duplicate: { id: duplicate } }],
        reconcile,
      ),
  );
  // Two sources' documents are no twins, though their content is the same.
  await inGraph(
    async (tx) =>
      await applyRepublishedDecisionBatch(
        tx,
        {
          type: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
          comparedContentHash: new Map([
            [canonical, hashOf("a")],
            [foreign, hashOf("a")],
          ]),
        },
        [{ canonical: { id: canonical }, duplicate: { id: foreign } }],
        reconcile,
      ),
  );
  expect(await db.select().from(caseLawDecisionAliases)).toEqual([]);

  await run({ pairs: [twin("a", "a-2")], action: "link" });
  expect(
    await inGraph(
      async (tx) =>
        await reverseRepublishedDecisionBatch(
          tx,
          CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
          { type: "page", limit: 100 },
          reconcile,
        ),
    ),
  ).toEqual([]);
  expect(await retiredDocuments()).toEqual(["a-2"]);
});

test("a file is read whole or refused at the line that is wrong", () => {
  const group = (canonical: string, ...retired: readonly string[]) =>
    JSON.stringify({
      canonical: document(canonical),
      retired: retired.map(document),
    });
  expect(
    parseSourceTwinPairs(
      `${group("a", "a-2", "a-3")}\n${group("b", "b-2")}\n`,
    ).unwrap(),
  ).toEqual([twin("a", "a-2"), twin("a", "a-3"), twin("b", "b-2")]);

  const refusedLine = (text: string) => {
    const parsed = parseSourceTwinPairs(text);
    return parsed.isErr() ? parsed.error.line : null;
  };
  // Retired twice, canonical and retired, canonical twice, its own twin.
  expect(refusedLine(`${group("a", "x")}\n${group("b", "x")}`)).toBe(2);
  expect(refusedLine(`${group("a", "x")}\n${group("x", "y")}`)).toBe(2);
  expect(refusedLine(`${group("a", "x")}\n${group("a", "y")}`)).toBe(2);
  expect(refusedLine(group("a", "a"))).toBe(1);
  expect(refusedLine(group("a"))).toBe(1);
  expect(refusedLine("{")).toBe(1);
  expect(
    refusedLine(
      JSON.stringify({
        canonical: { sourceDocumentId: "a" },
        retired: [document("a-2")],
      }),
    ),
  ).toBe(1);
});
