import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import {
  DECISION_INSTANCE,
  DECISION_INSTANCE_METADATA_KEY,
  type DecisionInstance,
} from "@stll/api-contract/decision-instance";
import { assertProperty } from "@stll/property-testing";

import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  type ReadServableCaseLawCopies,
  rehydrateCaseLawCandidates,
  servableCandidateRevisionsStatement,
} from "@/api/handlers/case-law/decisions/search";
import { createSharedKeyedReads } from "@/api/handlers/case-law/decisions/search-shared-keyed-reads";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import type { ServableCaseLawCopy as ServableCopy } from "@/api/lib/legal-search/case-law-indexed-candidates";
import { CITATION_AUTHORITY_BUCKET_MAX_ERROR } from "@/api/lib/legal-search/case-law-ranking-signals";
import { createCorpusHitDispositionCounter } from "@/api/lib/legal-search/corpus-hit-telemetry";
import type { CorpusIndexHit } from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { buildCaseLawProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";
import { readCaseLawRankingSignals } from "@/api/lib/legal-search/corpus-index-projection-ranking-signals";
import { corpusIndexId } from "@/api/lib/legal-search/index-naming";
import { DEFAULT_AUTHORITY_WEIGHT } from "@/api/lib/legal-search/rerank";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { seedCorpusProjectionIntentHistory } from "@/api/tests/helpers/corpus-projection-lifecycle-guard-off";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * The same candidates ranked twice: once from the database rows the
 * per-candidate read returns, once from the passages case_law_v10 writes for
 * the same decisions. The two may only differ where the bucketed authority
 * moves a blend by less than its stated bound.
 */
const GENERATION = "case_law_v10";
const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v10;
const FINGERPRINT = "a".repeat(64);
const LONG_TEXT = `${"první ".repeat(400)}\n\n${"druhý ".repeat(400)}`;
/** Two decisions' blends may swap only when they sat this close. */
const SWAP_BOUND =
  2 * DEFAULT_AUTHORITY_WEIGHT * CITATION_AUTHORITY_BUCKET_MAX_ERROR;

const sourceId = createSafeId<"caseLawSource">();

type Fixture = {
  court: string;
  authority: number;
  group: string | null;
  language?: string;
  /** The instance the decision states in its metadata, if any. */
  instance?: DecisionInstance;
  text: string;
};

/** A court the seeded registry ranks by instance. */
const SCOPED_COURT = "Úřad pro ochranu hospodářské soutěže";

/** Courts of several tiers, authorities across many buckets, shared groups. */
const FIXTURES: readonly Fixture[] = [
  { court: "Nejvyšší soud", authority: 0, group: "g-1", text: "Krátký text" },
  { court: "Ústavní soud", authority: 1.7, group: "g-2", text: LONG_TEXT },
  {
    court: "Okresní soud v Kolíně",
    authority: 0.3,
    group: "g-3",
    text: "Krátký text",
  },
  {
    court: "Krajský soud v Brně",
    authority: 0.9,
    group: "g-4",
    text: LONG_TEXT,
  },
  { court: "Synthetic court", authority: 4, group: "g-5", text: "Krátký text" },
  // Versions of one judgment: each shares its group.
  { court: "Nejvyšší soud", authority: 2.5, group: "g-6", text: "Krátký text" },
  {
    court: "Nejvyšší soud",
    authority: 2.5,
    group: "g-6",
    language: "en",
    text: "Short text",
  },
  {
    court: "Okresní soud v Kolíně",
    authority: 0.0004,
    group: null,
    text: "Krátký text",
  },
  {
    court: "Nejvyšší správní soud",
    authority: 0.31,
    group: "g-9",
    text: LONG_TEXT,
  },
  {
    court: "Krajský soud v Brně",
    authority: 0.305,
    group: "g-10",
    text: "Krátký text",
  },
  // One court at each instance it can state, and none: the index stores no
  // instance, so the index path ranks these off the servable read's.
  {
    court: SCOPED_COURT,
    authority: 0,
    group: "g-11",
    instance: DECISION_INSTANCE.SECOND,
    text: "Krátký text",
  },
  {
    court: SCOPED_COURT,
    authority: 0,
    group: "g-12",
    instance: DECISION_INSTANCE.FIRST,
    text: "Krátký text",
  },
  { court: SCOPED_COURT, authority: 0, group: "g-13", text: "Krátký text" },
];

/** The fixtures' indexes, by the instance they state. */
const SCOPED_AT = {
  second: FIXTURES.findIndex(
    (fixture) => fixture.instance === DECISION_INSTANCE.SECOND,
  ),
  first: FIXTURES.findIndex(
    (fixture) => fixture.instance === DECISION_INSTANCE.FIRST,
  ),
  unstated: FIXTURES.findIndex(
    (fixture) =>
      fixture.court === SCOPED_COURT && fixture.instance === undefined,
  ),
};

let client: PGlite;
let caseLawDb: CaseLawPublicReadDb;
/** Transactions the suite's reader opened. */
let reads = 0;
const ids = FIXTURES.map(() => createSafeId<"caseLawDecision">());
/** The copy the engine holds for each decision, and that copy's passage. */
const projections = new Map<
  string,
  { revision: string; fields: CorpusIndexHit }
>();

/** As the scan answers it: the passage of each copy Postgres applied. */
const appliedProjections = (
  appliedById: ReadonlyMap<string, { revision: string }>,
): ReadonlyMap<string, CorpusIndexHit> =>
  new Map(
    [...appliedById].flatMap(([id, { revision }]) => {
      const held = projections.get(id);
      return held?.revision === revision ? [[id, held.fields] as const] : [];
    }),
  );

// timeout: builds the PGlite schema, then projects every fixture decision.
beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  const readDb = async <T>(
    fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ) => {
    reads += 1;
    return await withPublicLawReaderRole(db, async (roleTx) => {
      // SAFETY: the role transaction supplies the select surface the reads use.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
      const tx = roleTx as unknown as CaseLawPublicReadTransaction;
      return await fn(tx);
    });
  };
  // SAFETY: brand-only wrapper; the reads never inspect the marker.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the branded handle carries no behaviour
  caseLawDb = readDb as unknown as CaseLawPublicReadDb;

  await db
    .insert(caseLawSources)
    .values([
      caseLawSourceRow({ adapterKey: "open", id: sourceId, name: "open" }),
    ]);
  await db.insert(caseLawDecisions).values(
    FIXTURES.map((fixture, index) => ({
      id: ids[index] ?? panic("Fixture without id"),
      sourceId,
      caseNumber: `${String(index + 1)} Cdo 1/2026`,
      citationAuthority: fixture.authority,
      court: fixture.court,
      country: "CZE",
      language: fixture.language ?? "cs",
      languageGroupKey: fixture.group,
      contentHash: "index-parity",
      ...(fixture.instance === undefined
        ? {}
        : {
            metadata: { [DECISION_INSTANCE_METADATA_KEY]: fixture.instance },
          }),
    })),
  );
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(MANIFEST),
    status: "building",
  });
  const signals = await db.transaction(
    async (tx) => await readCaseLawRankingSignals(testTransaction(tx), ids),
  );
  const appliedAt = new Date();
  const indexId = corpusIndexId(GENERATION, "CZE");
  for (const [index, fixture] of FIXTURES.entries()) {
    const id = ids[index] ?? panic("Fixture without id");
    const revision = createSafeId<"corpusIndexProjectionIntent">();
    const documents = buildCaseLawProjectionDocuments({
      manifest: MANIFEST,
      input: {
        family: "case_law",
        documentId: id,
        sourceId,
        jurisdiction: "CZE",
        language: fixture.language ?? "cs",
        documentType: null,
        contentHash: "index-parity",
        redistributionEligible: true,
        redacted: false,
        listingOnly: false,
        retired: false,
        courtSentences: [],
        provisionKeys: [],
        rankingSignals: signals.get(id) ?? panic("No signals for a fixture"),
        vacatedFrom: null,
        caseNumber: `${String(index + 1)} Cdo 1/2026`,
        identifiersOmitted: 0,
        identifiers: [],
        court: fixture.court,
        courtId: null,
        decisionDate: null,
        ecli: null,
        metadata: null,
      },
      payload: { text: fixture.text, ast: null },
      revision,
      projectionEpoch: 1n,
    });
    // db-await-in-loop: a dozen fixture rows, each with its own passage count.
    await db.insert(corpusIndexProjectionIntents).values({
      id: revision,
      family: "case_law",
      generation: GENERATION,
      entityId: id,
      epoch: 1n,
      fingerprint: FINGERPRINT,
      indexId,
      status: "applied",
      appendStartedAt: appliedAt,
      appendCommittedAt: appliedAt,
      expectedDocumentCount: documents.length,
      appliedAt,
    });
    // db-await-in-loop: a dozen fixture rows, each naming its own revision.
    await db.insert(corpusIndexProjectionStates).values({
      family: "case_law",
      generation: GENERATION,
      entityId: id,
      desiredAction: "upsert",
      desiredEpoch: 1n,
      desiredFingerprint: FINGERPRINT,
      desiredIndexId: indexId,
      appliedAction: "upsert",
      appliedEpoch: 1n,
      appliedRevision: revision,
      appliedFingerprint: FINGERPRINT,
      appliedIndexId: indexId,
      appliedAt,
    });
    // The scan reaches a decision by whichever passage ranks first; any of
    // them carries the same signals.
    const reached = documents.at(-1) ?? panic("A decision without passages");
    projections.set(id, { revision, fields: reached });
  }
}, 120_000);

afterAll(async () => {
  await client.close();
});

/** A deterministic sequence of lexical position scores. */
const scoreSequence = (seed: number) => {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.exp(-(state % 600) / 300);
  };
};

const rank = async (
  candidates: { id: string; score: number }[],
  indexed: boolean,
  window: "capped" | "ordinary" = "capped",
) =>
  await rehydrateCaseLawCandidates({
    body: { country: "CZE", query: "index parity" },
    candidates,
    caseLawDb,
    courtWeights: courtWeightMapFromSeed(),
    generation: GENERATION,
    carryGroups: window === "capped",
    indexed: indexed ? { appliedProjections, servable: new Map() } : undefined,
  });

test("the index ranks a candidate set as the database does, within the bucket bound", async () => {
  let differingScores = 0;
  for (let trial = 0; trial < 40; trial += 1) {
    const next = scoreSequence(trial + 1);
    const candidates = ids.map((id) => ({ id, score: next() }));
    // db-await-in-loop: forty independent trials, each one ranking twice.
    const database = await rank(candidates, false);
    // db-await-in-loop: forty independent trials; one keyed read each.
    const indexed = await rank(candidates, true);

    // The same decisions stand, fold the same way, may recur the same way,
    // and name the same copy.
    expect(new Set(indexed.ranked.map(({ id }) => id))).toEqual(
      new Set(database.ranked.map(({ id }) => id)),
    );
    expect(new Set(indexed.groups)).toEqual(new Set(database.groups));
    expect(indexed.revisionById).toEqual(database.revisionById);
    expect(indexed.rehydratedCandidateCount).toBe(
      database.rehydratedCandidateCount,
    );

    const exact = new Map(database.ranked.map((hit) => [hit.id, hit.score]));
    const position = new Map(database.ranked.map((hit, at) => [hit.id, at]));
    for (const hit of indexed.ranked) {
      const score = exact.get(hit.id) ?? panic("A hit the database dropped");
      expect(Math.abs(hit.score - score)).toBeLessThanOrEqual(
        SWAP_BOUND / 2 + Number.EPSILON,
      );
      if (hit.score !== score) {
        differingScores += 1;
      }
    }
    // Any pair the two orders disagree on sat within the bound.
    for (const [at, left] of indexed.ranked.entries()) {
      for (const right of indexed.ranked.slice(at + 1)) {
        const leftAt = position.get(left.id) ?? panic("Unranked id");
        const rightAt = position.get(right.id) ?? panic("Unranked id");
        if (leftAt > rightAt) {
          expect(
            Math.abs((exact.get(left.id) ?? 0) - (exact.get(right.id) ?? 0)),
          ).toBeLessThanOrEqual(SWAP_BOUND + Number.EPSILON);
        }
      }
    }
  }
  // The fixture reaches the fault: bucketing moved real blends.
  expect(differingScores).toBeGreaterThan(0);
});

test("a scoped court ranks at its stated instance on the index path as on the database path", async () => {
  const scoped = [SCOPED_AT.unstated, SCOPED_AT.first, SCOPED_AT.second].map(
    (at) => ids[at] ?? panic("Scoped fixture missing"),
  );
  const [unstated, first, second] = scoped;
  // Equal lexical scores, uncited: only the court's standing separates them.
  const candidates = scoped.map((id) => ({ id, score: 0.5 }));
  const database = await rank(candidates, false);
  const indexed = await rank(candidates, true);
  const scoreOf = (ranked: typeof database.ranked, id: string | undefined) =>
    ranked.find((hit) => hit.id === id)?.score ?? panic("A scoped hit dropped");
  for (const id of scoped) {
    expect(scoreOf(indexed.ranked, id)).toBe(scoreOf(database.ranked, id));
  }
  expect(indexed.ranked[0]?.id).toBe(second);
  // The second instance outranks the first; an unstated instance ranks as
  // the first does, the row for any instance.
  expect(scoreOf(indexed.ranked, second)).toBeGreaterThan(
    scoreOf(indexed.ranked, first),
  );
  expect(scoreOf(indexed.ranked, first)).toBe(
    scoreOf(indexed.ranked, unstated),
  );
});

type PlanNode = {
  "Relation Name"?: string;
  "Parent Relationship"?: string;
  "Actual Loops"?: number;
  "Actual Rows"?: number;
  Plans?: PlanNode[];
};

const planNodes = (node: PlanNode): PlanNode[] => [
  node,
  ...(node.Plans ?? []).flatMap(planNodes),
];

/**
 * The servable read, executed under EXPLAIN ANALYZE: how many rows it
 * returned, and how often the stated-instance lookup ran (the loops of the
 * SubPlan that reads `case_law_decisions`; zero when it never ran).
 */
const servableInstanceLookups = async (
  requested: readonly SafeId<"caseLawDecision">[],
) => {
  const query = servableCandidateRevisionsStatement(
    asTestRaw<CaseLawPublicReadTransaction>(drizzle({ client })),
    {
      body: { country: "CZE" },
      courtWeights: courtWeightMapFromSeed(),
      generation: GENERATION,
      ids: requested,
    },
  ).toSQL();
  const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}`,
    query.params,
  );
  const document = rows[0]?.["QUERY PLAN"];
  const parsed: unknown =
    typeof document === "string" ? JSON.parse(document) : document;
  // SAFETY: EXPLAIN (FORMAT JSON) returns one document of plan nodes.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PostgreSQL's plan document shape
  const [{ Plan: plan }] = parsed as [{ Plan: PlanNode }];
  const lookups = planNodes(plan).filter(
    (node) =>
      node["Parent Relationship"] === "SubPlan" &&
      node["Relation Name"] === "case_law_decisions",
  );
  expect(lookups).toHaveLength(1);
  return {
    lookups: lookups[0]?.["Actual Loops"] ?? 0,
    returned: plan["Actual Rows"] ?? 0,
  };
};

test("the servable read looks the stated instance up for a scoped court's rows only", async () => {
  const scopedIds = ids.filter(
    (_, index) => FIXTURES[index]?.court === SCOPED_COURT,
  );
  const unscopedIds = ids.filter(
    (_, index) => FIXTURES[index]?.court !== SCOPED_COURT,
  );
  expect(scopedIds).toHaveLength(3);
  expect(unscopedIds.length).toBeGreaterThan(scopedIds.length);

  // Every row returned; the lookup ran once per scoped row and for no other.
  expect(await servableInstanceLookups(ids)).toEqual({
    lookups: scopedIds.length,
    returned: ids.length,
  });
  expect(await servableInstanceLookups(unscopedIds)).toEqual({
    lookups: 0,
    returned: unscopedIds.length,
  });
  expect(await servableInstanceLookups(scopedIds)).toEqual({
    lookups: scopedIds.length,
    returned: scopedIds.length,
  });
});

test("ordinary pages need no work read until two published keys coincide", async () => {
  const db = drizzle({ client });
  const first = ids.at(0) ?? panic("Missing short decision");
  const second = ids.at(1) ?? panic("Missing multiple-passage decision");
  const candidates = [first, second].map((id, index) => ({
    id,
    score: 1 - index / 2,
  }));
  const before = reads;
  const alone = await rank(candidates, true, "ordinary");
  expect(alone.ranked.map((hit) => hit.id)).toEqual([first, second]);
  expect(reads - before).toBe(1);

  // The passages still say unshared. A common published key takes precedence,
  // but these are two Czech judgments of different courts.
  const key = FIXTURES.at(0)?.group ?? panic("Missing first key");
  const original = FIXTURES.at(1)?.group ?? panic("Missing second key");
  await db
    .update(caseLawDecisions)
    .set({ languageGroupKey: key })
    .where(eq(caseLawDecisions.id, second));
  try {
    const start = reads;
    expect(
      (await rank(candidates, true, "ordinary")).ranked.map((hit) => hit.id),
    ).toEqual([first, second]);
    expect(reads - start).toBe(2);
  } finally {
    await db
      .update(caseLawDecisions)
      .set({ languageGroupKey: original })
      .where(eq(caseLawDecisions.id, second));
  }
});

test.each(["cs", "en"])(
  "a capped window excludes a later passage and only its actual versions (sibling language %s)",
  async (language) => {
    const db = drizzle({ client });
    const recurring = ids.at(1) ?? panic("Missing multiple-passage decision");
    const sibling = ids.at(0) ?? panic("Missing sibling");
    const original = FIXTURES.at(0) ?? panic("Missing sibling fixture");
    const key = FIXTURES.at(1)?.group ?? panic("Missing recurring key");
    // The recurring copy still reports an unshared group when the sibling arrives.
    await db
      .update(caseLawDecisions)
      .set({ languageGroupKey: key, language })
      .where(eq(caseLawDecisions.id, sibling));
    try {
      const window = async (
        hits: string[],
        excludedGroups: readonly string[],
      ) =>
        await rehydrateCaseLawCandidates({
          body: { country: "CZE", query: "index parity" },
          candidates: hits.map((id, index) => ({ id, score: 1 - index / 2 })),
          caseLawDb,
          courtWeights: courtWeightMapFromSeed(),
          generation: GENERATION,
          indexed: { appliedProjections, servable: new Map() },
          carryGroups: true,
          excludedGroups: new Set(excludedGroups),
        });
      const first = await window([recurring], []);
      expect(first.ranked.map((hit) => hit.id)).toEqual([recurring]);
      expect(first.groups).toHaveLength(1);
      const next = await window([sibling, recurring], first.groups);
      expect(next.ranked.map((hit) => hit.id)).toEqual(
        language === "cs" ? [sibling] : [],
      );
    } finally {
      await db
        .update(caseLawDecisions)
        .set({
          languageGroupKey: original.group,
          language: original.language ?? "cs",
        })
        .where(eq(caseLawDecisions.id, sibling));
    }
  },
);

test("a hit without a well-formed signal set is excluded, not ranked on a guess", async () => {
  const first = ids[0] ?? panic("Fixture ids missing");
  const second = ids[1] ?? panic("Fixture ids missing");
  const original = projections.get(first) ?? panic("No projection");
  projections.set(first, {
    ...original,
    fields: { ...original.fields, citation_authority_bucket: "7" },
  });
  try {
    const indexed = await rank(
      [
        { id: first, score: 1 },
        { id: second, score: 0.9 },
      ],
      true,
    );
    expect(indexed.ranked.map(({ id }) => id)).toEqual([second]);
  } finally {
    projections.set(first, original);
  }
});

test("an indexed ranking stands only on the copy Postgres records as applied", async () => {
  const db = drizzle({ client });
  const applied = ids[0] ?? panic("Fixture ids missing");
  const stale = ids[1] ?? panic("Fixture ids missing");
  const erased = ids[2] ?? panic("Fixture ids missing");
  const unapplied = ids[3] ?? panic("Fixture ids missing");
  const staleOriginal = projections.get(stale) ?? panic("No projection");
  const [unappliedState = panic("Fixture state missing")] = await db
    .select()
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, unapplied));
  // The engine still answers with a copy Postgres superseded, carrying the
  // signals that copy was written with; Postgres queued an erasure for another
  // decision; a third was never applied at all. The index holds a copy of each.
  projections.set(stale, {
    revision: createSafeId<"corpusIndexProjectionIntent">(),
    fields: { ...staleOriginal.fields, citation_authority_bucket: 0 },
  });
  await db
    .update(corpusIndexProjectionStates)
    .set({
      desiredAction: "erase",
      desiredEpoch: 2n,
      desiredFingerprint: null,
      desiredIndexId: null,
    })
    .where(eq(corpusIndexProjectionStates.entityId, erased));
  await db
    .delete(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, unapplied));
  try {
    const candidates = [applied, stale, erased, unapplied].map((id, at) => ({
      id,
      score: 1 - at / 10,
    }));
    const servable = new Map<string, ServableCopy | null>();
    const indexed = await rehydrateCaseLawCandidates({
      body: { country: "CZE", query: "index parity" },
      candidates,
      caseLawDb,
      courtWeights: courtWeightMapFromSeed(),
      generation: GENERATION,
      carryGroups: false,
      indexed: { appliedProjections, servable },
    });
    const database = await rank(candidates, false);
    expect(indexed.ranked.map(({ id }) => id)).toEqual([applied]);
    expect([...indexed.revisionById.keys()]).toEqual([applied]);
    // The wide read refuses the erased and the unapplied decision too; it
    // serves the superseded one from its applied copy, which the scan has not
    // reached yet.
    expect(new Set(database.ranked.map(({ id }) => id))).toEqual(
      new Set([applied, stale]),
    );
    expect([...servable.keys()].toSorted()).toEqual(
      [applied, stale, erased, unapplied].toSorted(),
    );
    // A later round reaches the applied copy: the decision ranks on it, and
    // ids already resolved are not read again.
    projections.set(stale, staleOriginal);
    const readsBefore = reads;
    const later = await rehydrateCaseLawCandidates({
      body: { country: "CZE", query: "index parity" },
      candidates,
      caseLawDb,
      courtWeights: courtWeightMapFromSeed(),
      generation: GENERATION,
      carryGroups: false,
      indexed: { appliedProjections, servable },
    });
    expect(reads).toBe(readsBefore);
    expect(new Set(later.ranked.map(({ id }) => id))).toEqual(
      new Set([applied, stale]),
    );
    expect(String(later.revisionById.get(stale))).toBe(staleOriginal.revision);
  } finally {
    projections.set(stale, staleOriginal);
    await db
      .update(corpusIndexProjectionStates)
      .set({
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: FINGERPRINT,
        desiredIndexId: corpusIndexId(GENERATION, "CZE"),
      })
      .where(eq(corpusIndexProjectionStates.entityId, erased));
    await db.insert(corpusIndexProjectionStates).values(unappliedState);
  }
});

test("a decision whose newer upsert is queued, or whose applied copy awaits cleanup, still ranks on its applied copy", async () => {
  const db = drizzle({ client });
  // Distinct language groups, so the fold keeps all three.
  const served = ids[0] ?? panic("Fixture ids missing");
  const queued = ids[4] ?? panic("Fixture ids missing");
  const cleanup = ids[7] ?? panic("Fixture ids missing");
  const queuedRevision = projections.get(queued)?.revision ?? panic("No copy");
  const cleanupRevision =
    projections.get(cleanup)?.revision ?? panic("No copy");
  // Postgres wants newer content for both decisions than the index holds
  // applied; the second's applied revision is already scheduled for cleanup,
  // as a replacement's preparation queues it. Both stay served from the
  // applied copy until the new one lands.
  await db
    .update(corpusIndexProjectionStates)
    .set({ desiredEpoch: 2n, desiredFingerprint: "b".repeat(64) })
    .where(inArray(corpusIndexProjectionStates.entityId, [queued, cleanup]));
  await db
    .update(corpusIndexProjectionIntents)
    .set({
      status: "cleanup_pending",
      // The barrier and the cleanup wait follow the append they close.
      appendPublishBarrierAt: sql`${corpusIndexProjectionIntents.appendStartedAt}`,
      cleanupNotBefore: sql`${corpusIndexProjectionIntents.appendStartedAt}`,
    })
    .where(
      eq(
        corpusIndexProjectionIntents.id,
        toSafeId<"corpusIndexProjectionIntent">(cleanupRevision),
      ),
    );
  try {
    const candidates = [served, queued, cleanup].map((id, at) => ({
      id,
      score: 1 - at / 10,
    }));
    const indexed = await rehydrateCaseLawCandidates({
      body: { country: "CZE", query: "index parity" },
      candidates,
      caseLawDb,
      courtWeights: courtWeightMapFromSeed(),
      generation: GENERATION,
      indexed: {
        appliedProjections,
        servable: new Map<string, ServableCopy | null>(),
      },
    });
    expect(new Set(indexed.ranked.map(({ id }) => id))).toEqual(
      new Set([served, queued, cleanup]),
    );
    expect(String(indexed.revisionById.get(queued))).toBe(queuedRevision);
    expect(String(indexed.revisionById.get(cleanup))).toBe(cleanupRevision);
  } finally {
    // The fixture as the other tests read it, not a writer's move.
    await db
      .update(corpusIndexProjectionStates)
      .set({ desiredEpoch: 1n, desiredFingerprint: FINGERPRINT })
      .where(inArray(corpusIndexProjectionStates.entityId, [queued, cleanup]));
    await seedCorpusProjectionIntentHistory(
      client,
      async () =>
        await db
          .update(corpusIndexProjectionIntents)
          .set({
            status: "applied",
            appendPublishBarrierAt: null,
            cleanupNotBefore: null,
          })
          .where(
            eq(
              corpusIndexProjectionIntents.id,
              toSafeId<"corpusIndexProjectionIntent">(cleanupRevision),
            ),
          ),
    );
  }
});

/** A fixed instant: nothing in these reads compares it with the clock. */
const REFUSED_APPLIED_AT = new Date("2026-01-15T00:00:00Z");

/**
 * Decisions the servable read refuses, each with an applied copy in the
 * index, so only Postgres can refuse them: a redacted row, a listing-only
 * row, and a row of a source that withholds redistribution.
 */
// One transaction: a decision commits only beside its projection state.
const insertRefusedCandidates = async () =>
  await drizzle({ client }).transaction(async (db) => {
    const withheldSource = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values([
      caseLawSourceRow({
        adapterKey: "withheld",
        id: withheldSource,
        name: "withheld",
        descriptor: {
          license: "restricted",
          attribution: null,
          allowsDerivedAi: false,
          allowsRedistribution: false,
        },
      }),
    ]);
    const refused = [
      { kind: "redacted", id: createSafeId<"caseLawDecision">() },
      { kind: "listingOnly", id: createSafeId<"caseLawDecision">() },
      { kind: "withheld", id: createSafeId<"caseLawDecision">() },
    ] as const;
    await db.insert(caseLawDecisions).values(
      refused.map(({ kind, id }, index) => ({
        id,
        sourceId: kind === "withheld" ? withheldSource : sourceId,
        caseNumber: `${String(index + 90)} Cdo 1/2026`,
        citationAuthority: 3,
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        languageGroupKey: `refused-${kind}`,
        contentHash: kind === "redacted" ? null : "index-parity",
        redactedAt: kind === "redacted" ? REFUSED_APPLIED_AT : null,
        metadata:
          kind === "listingOnly"
            ? { _stellaPartialObservation: { isListingOnly: "true" } }
            : {},
      })),
    );
    const appliedAt = REFUSED_APPLIED_AT;
    const indexId = corpusIndexId(GENERATION, "CZE");
    const template = projections.get(ids[0] ?? "") ?? panic("No projection");
    for (const { id } of refused) {
      const revision = createSafeId<"corpusIndexProjectionIntent">();
      // db-await-in-loop: three fixture rows, each naming its own revision.
      await db.insert(corpusIndexProjectionIntents).values({
        id: revision,
        family: "case_law",
        generation: GENERATION,
        entityId: id,
        epoch: 1n,
        fingerprint: FINGERPRINT,
        indexId,
        status: "applied",
        appendStartedAt: appliedAt,
        appendCommittedAt: appliedAt,
        expectedDocumentCount: 1,
        appliedAt,
      });
      // db-await-in-loop: three fixture rows, each naming its own revision.
      await db.insert(corpusIndexProjectionStates).values({
        family: "case_law",
        generation: GENERATION,
        entityId: id,
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: FINGERPRINT,
        desiredIndexId: indexId,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: revision,
        appliedFingerprint: FINGERPRINT,
        appliedIndexId: indexId,
        appliedAt,
      });
      projections.set(id, {
        revision,
        fields: { ...template.fields, document_id: id },
      });
    }
    return refused.map(({ id }) => id);
  });

const PHRASING_BODIES = [
  { country: "CZE", query: "index parity" },
  { country: "CZE", query: "another phrasing" },
  { country: "CZE", query: "court phrasing", court: "Nejvyšší soud" },
] as const;

type Phrasing = {
  body: (typeof PHRASING_BODIES)[number];
  candidates: { id: string; score: number }[];
  /** A second round adds candidates to the first round's. */
  rounds: 1 | 2;
};

/** One phrasing's scan: its rounds, in order, over the reader it is given. */
const rankPhrasing = async (
  { body, candidates, rounds }: Phrasing,
  readServableCopies: ReadServableCaseLawCopies,
) => {
  const servable = new Map<string, ServableCopy | null>();
  const hydrated = new Map();
  const hitDispositions = createCorpusHitDispositionCounter();
  let shared = 0;
  const countShared = (count: number) => {
    shared += count;
  };
  // The database reads this phrasing's timer records.
  let timedReads = 0;
  const timeDbRead = async <TRead>(run: () => Promise<TRead>) => {
    timedReads += 1;
    return await run();
  };
  const firstRound = candidates.slice(
    0,
    rounds === 2 ? Math.ceil(candidates.length / 2) : candidates.length,
  );
  let ranking = null;
  for (const roundCandidates of rounds === 2
    ? [firstRound, candidates]
    : [candidates]) {
    // db-await-in-loop: a scan's rounds run in sequence.
    ranking = await rehydrateCaseLawCandidates({
      body,
      candidates: roundCandidates,
      caseLawDb,
      courtWeights: courtWeightMapFromSeed(),
      generation: GENERATION,
      hydrated,
      hitDispositions,
      timeDbRead,
      indexed: {
        appliedProjections,
        servable,
        readServableCopies,
        countShared,
      },
    });
  }
  if (ranking === null) {
    return panic("A scan without a round");
  }
  return {
    ranked: ranking.ranked,
    groups: ranking.groups,
    revisionById: ranking.revisionById,
    rehydratedCandidateCount: ranking.rehydratedCandidateCount,
    servable: new Map(
      [...servable].map(([id, copy]) => [id, copy?.appliedRevision ?? null]),
    ),
    hydratedIds: new Set(hydrated.keys()),
    dispositions: hitDispositions.snapshot(),
    shared,
    timedReads,
  };
};

// timeout: inserts its own fixture rows, then ranks forty generated calls, each phrasing twice, against PGlite.
test("phrasings sharing one call's reader rank as each would alone, and probe each copy once", async () => {
  const refused = await insertRefusedCandidates();
  const pool = [...ids, ...refused];
  // Over the runs: copies answered by a sibling, and refused candidates.
  let sharedSeen = 0;
  let excludedSeen = 0;
  await assertProperty(
    "phrasings sharing one call's reader rank as each would alone, and probe each copy once",
    fc.asyncProperty(
      fc.array(
        fc.record({
          body: fc.constantFrom(...PHRASING_BODIES),
          ids: fc.subarray(pool, { minLength: 1 }),
          seed: fc.integer({ min: 1, max: 1_000_000 }),
          rounds: fc.constantFrom(1 as const, 2 as const),
        }),
        { minLength: 1, maxLength: 4 },
      ),
      async (drawn) => {
        const phrasings: Phrasing[] = drawn.map(
          ({ body, ids: chosen, seed, rounds }) => {
            const next = scoreSequence(seed);
            return {
              body,
              candidates: chosen.map((id) => ({ id, score: next() })),
              rounds,
            };
          },
        );
        // Oracle: every phrasing alone, with nothing to share.
        const alone = [];
        for (const phrasing of phrasings) {
          // db-await-in-loop: the oracle runs each phrasing by itself.
          alone.push(await rankPhrasing(phrasing, createSharedKeyedReads()));
        }

        const base: ReadServableCaseLawCopies = createSharedKeyedReads();
        const probed: { scope: string; keys: readonly string[] }[] = [];
        const counting: ReadServableCaseLawCopies = async (request) =>
          await base({
            ...request,
            read: async (keys) => {
              probed.push({ scope: request.scope, keys });
              return await request.read(keys);
            },
          });
        const together = await Promise.all(
          phrasings.map(
            async (phrasing) => await rankPhrasing(phrasing, counting),
          ),
        );

        for (const [index, own] of alone.entries()) {
          const {
            shared,
            timedReads: _togetherReads,
            ...answer
          } = together[index] ?? panic("Missing");
          const {
            shared: aloneShared,
            timedReads: _aloneReads,
            ...expected
          } = own;
          expect(aloneShared).toBe(0);
          expect(answer).toEqual(expected);
        }
        // Within a scope no decision is probed twice; across scopes nothing
        // is shared, because the filters differ.
        const seen = new Set<string>();
        for (const { scope, keys } of probed) {
          for (const key of keys) {
            expect(seen.has(`${scope}|${key}`)).toBe(false);
            seen.add(`${scope}|${key}`);
          }
        }
        for (const phrasing of together) {
          sharedSeen += phrasing.shared;
          excludedSeen += phrasing.dispositions.excluded;
        }
        // A phrasing's timer records its own statements and nothing a
        // sibling's read answered.
        expect(
          together.reduce((total, phrasing) => total + phrasing.timedReads, 0),
        ).toBe(probed.length);
        // Everything a phrasing did not probe itself came from a sibling.
        const asked = together.reduce(
          (total, phrasing) => total + phrasing.servable.size,
          0,
        );
        expect(
          together.reduce((total, phrasing) => total + phrasing.shared, 0),
        ).toBe(asked - seen.size);
      },
    ),
    { numRuns: 40 },
  );
  // The runs reached both the shared and the refused cases.
  expect(sharedSeen).toBeGreaterThan(0);
  expect(excludedSeen).toBeGreaterThan(0);
}, 120_000);
