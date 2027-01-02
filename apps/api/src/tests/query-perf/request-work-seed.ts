import { panic } from "better-result";
import { inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexGroupEnrollments,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { toSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { corpusIndexGroupContractForJurisdiction } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  scaleTableToProfile,
  SYNTHETIC_SCALE_PROFILE,
} from "@/api/tests/query-plans/scale-profile";

import { withoutTriggers } from "./corpus-seed";

/**
 * The corpus the request work harness measures public read surfaces on.
 *
 * The decisions a request may serve are fixed: the same rows, written first,
 * at every size. What grows is what a request must reject, because a read
 * that answers from the fact table is unbounded exactly where a residual
 * filter rejects rows: decisions of a withheld source, unpublished
 * (listing-only) and redacted decisions, decisions of another public country
 * and of a country no public surface admits. They carry the filter values the
 * measured inputs ask for (`REQUEST_WORK_VALUES`), so every "held elsewhere"
 * input is held by exactly these rows, and they are dated after every
 * servable decision, where a newest-first walk meets them first.
 */

const country = (code: string) =>
  PUBLIC_CASE_LAW_COUNTRIES.find((candidate) => candidate === code) ??
  panic(`The request work fixture needs ${code} to be a public country`);

export const REQUEST_WORK_HOME = country("CZE");
const REQUEST_WORK_ABROAD = country("SVK");
/** Decisions of a country no public surface admits never name a holder. */
const OUTSIDE =
  ["ISL", "LIE", "MLT", "CYP", "LUX"].find(
    (candidate) =>
      !PUBLIC_CASE_LAW_COUNTRIES.some((open) => open === candidate),
  ) ?? panic("Every candidate country is public");

/** The serving generation of production's search path. */
export const REQUEST_WORK_MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v11;
const homeGroup = corpusIndexGroupContractForJurisdiction(
  REQUEST_WORK_MANIFEST,
  REQUEST_WORK_HOME,
);
/** Production's serving groups are enrolled under a contract of their own. */
const HOME_GROUP =
  homeGroup.type === "base"
    ? panic("The request work generation serves its home group as base")
    : homeGroup;
const REQUEST_WORK_INDEX_ID = HOME_GROUP.indexId;

const sourceId = (suffix: string) =>
  toSafeId<"caseLawSource">(`01990000-0e00-7000-8000-${suffix}`);

const SOURCES = {
  open: sourceId("000000000001"),
  abroad: sourceId("000000000002"),
  withheld: sourceId("000000000003"),
  absent: sourceId("000000000004"),
} as const;

/** The courts holding servable decisions at home: a full court filter list. */
export const REQUEST_WORK_HOME_COURTS = [
  "Nejvyšší soud",
  "Nejvyšší správní soud",
  "Ústavní soud",
  "Vrchní soud v Praze",
  "Vrchní soud v Olomouci",
  "Městský soud v Praze",
  "Krajský soud v Brně",
  "Krajský soud v Ostravě",
  "Krajský soud v Českých Budějovicích",
  "Krajský soud v Hradci Králové",
  "Krajský soud v Ústí nad Labem",
  "Krajský soud v Praze",
  "Obvodní soud pro Prahu 1",
  "Okresní soud v Kladně",
  "Okresní soud Brno-venkov",
  "Okresní soud v Liberci",
] as const;

/** Courts held only outside the requested scope, and courts held nowhere. */
export const REQUEST_WORK_ELSEWHERE_COURTS = [
  "Najvyšší súd Slovenskej republiky",
  ...Array.from(
    { length: REQUEST_WORK_HOME_COURTS.length - 1 },
    (_unused, index) => `Okresný súd Bratislava ${String(index + 1)}`,
  ),
] as const;
export const REQUEST_WORK_ABSENT_COURTS = Array.from(
  { length: REQUEST_WORK_HOME_COURTS.length },
  (_unused, index) => `Krajský soud v Plzni, pobočka ${String(index + 1)}`,
);

const firstOf = <Value>(values: readonly Value[]) =>
  values.at(0) ?? panic("The request work fixture lists no value");

/** Each filter value as held in the requested country, only elsewhere, and nowhere. */
export const REQUEST_WORK_VALUES = {
  court: {
    hit: firstOf(REQUEST_WORK_HOME_COURTS),
    elsewhere: firstOf(REQUEST_WORK_ELSEWHERE_COURTS),
    absent: firstOf(REQUEST_WORK_ABSENT_COURTS),
  },
  language: { hit: "cs", elsewhere: "sk", absent: "fi" },
  decisionType: {
    hit: "rozsudek",
    elsewhere: "usnesení",
    absent: "stanovisko",
    // One servable decision, older than every listable decision of another
    // type: a walk that tests the type row by row passes all of them first.
    rare: "rozhodnutí",
  },
  sourceId: {
    hit: SOURCES.open,
    elsewhere: SOURCES.abroad,
    absent: SOURCES.absent,
  },
} as const;

/**
 * Servable decisions: a full first page of every surface, at every size.
 * Half are filed under the first home court, one under each other.
 */
const REQUEST_WORK_SERVABLE_DECISIONS = 2 * REQUEST_WORK_HOME_COURTS.length;
/** Rejected decisions per size step: the corpus at N holds one step, at 2N two. */
// Large enough that a walk over any one rejected population, index pages
// alone, grows by many times the judge's per-statement slack.
const REQUEST_WORK_REJECTED_STEP = 30_000;
/**
 * Listable decisions per size step: servable rows at home, of a type no
 * filter value names, older than the servable hits and newer than the rare
 * one, so a filter tested row by row on a listing walk reads them all before
 * it reaches the rare type. Each step is older than the one before and is
 * written newest first, so the newest listable rows sit together on the
 * same heap pages at every size.
 */
const REQUEST_WORK_LISTABLE_STEP = 6000;
const REQUEST_WORK_LISTABLE_DECISION_TYPE = "nález";
/** Older than every listable decision at every size step. */
const REQUEST_WORK_RARE_DATE = "1990-01-01";

const decisionId = (index: number) =>
  toSafeId<"caseLawDecision">(
    `01990000-0e01-7000-8000-${index.toString(16).padStart(12, "0")}`,
  );
export const requestWorkListableDecisionId = (index: number) =>
  toSafeId<"caseLawDecision">(
    `01990000-0e04-7000-8000-${index.toString(16).padStart(12, "0")}`,
  );
const intentId = (index: number) =>
  toSafeId<"corpusIndexProjectionIntent">(
    `01990000-0e02-7000-8000-${index.toString(16).padStart(12, "0")}`,
  );

export type RequestWorkHit = { id: string; revision: string; court: string };

/** The decisions the fake engine returns, each with its applied copy. */
export const REQUEST_WORK_HITS: readonly RequestWorkHit[] = Array.from(
  { length: REQUEST_WORK_SERVABLE_DECISIONS },
  (_unused, index) => ({
    id: decisionId(index),
    revision: intentId(index),
    court:
      REQUEST_WORK_HOME_COURTS.at(
        Math.max(0, index - REQUEST_WORK_HOME_COURTS.length),
      ) ?? panic("A servable decision has no home court"),
  }),
);

/** The decision type of servable decision `index`: the first is the rare one. */
export const requestWorkDecisionTypeOf = (index: number) =>
  index === 0
    ? REQUEST_WORK_VALUES.decisionType.rare
    : REQUEST_WORK_VALUES.decisionType.hit;

/** The docket servable decision `index` is filed under. */
export const requestWorkDocketOf = (index: number) =>
  `${String(21 + (index % 9))} Cdo ${String(1200 + index)}/2020`;

const APPLIED_FINGERPRINT = "a".repeat(64);
const REDACTED_AT = new Date("2026-01-01T00:00:00.000Z");
const REJECTED_INSERT_CHUNK = 2000;
const APPLIED_AT = new Date("2026-11-01T00:00:00.000Z");

const drainPopulation = async (
  database: GatedTestDb,
  statement: ReturnType<typeof sql>,
) => {
  for (let batch = 0; batch < 256; batch += 1) {
    // db-await-in-loop: the population owner drains its queue in bounded batches.
    const done = v.parse(
      v.object({ done: v.boolean() }),
      executedRows(await database.execute(statement)).at(0),
    ).done;
    if (done) {
      return;
    }
  }
  panic("The case-law population did not settle");
};

/** Fold the pending deltas: a request reads the folded counts in steady state. */
const foldPopulation = async (database: GatedTestDb) => {
  await drainPopulation(
    database,
    sql`SELECT done FROM public.fold_case_law_population_counts(2048)`,
  );
  await drainPopulation(
    database,
    sql`SELECT done FROM public.fold_case_law_calendar_counts(2048)`,
  );
};

/**
 * Every table settled, then the decisions table priced at production's size.
 *
 * Statistics current and every page all-visible: a page an autovacuum pass
 * marks all-visible mid-run turns heap fetches into index-only reads. The
 * fixture loads a size step at once and folds it in one pass, so the counts
 * and their delta queue are rewritten compact and in key order, as a queue
 * production folds as decisions arrive never grows with the corpus. Last,
 * the decisions table takes the synthetic production statistics, the same
 * at every size, so the planner picks production's plans and picks them
 * alike at N and 2N; a page that differs is then work, not a plan flip.
 */
export const settleRequestWorkCorpus = async (database: GatedTestDb) => {
  await database.execute(
    sql`CLUSTER case_law_population_counts USING case_law_population_counts_pkey`,
  );
  await database.execute(sql`VACUUM (FULL) case_law_population_deltas`);
  await database.execute(
    sql`CLUSTER case_law_calendar_counts USING case_law_calendar_counts_pkey`,
  );
  await database.execute(sql`VACUUM (FULL) case_law_calendar_deltas`);
  await database.execute(sql`VACUUM (ANALYZE)`);
  await scaleTableToProfile(database, "case_law_decisions", {
    tables: SYNTHETIC_SCALE_PROFILE.tables,
    attributes: SYNTHETIC_SCALE_PROFILE.attributes,
  });
};

/** The language group servable decision `index` and its other-language version share. */
const languageGroupOf = (index: number) =>
  `request-work-group-${String(index)}`;

type SeedRequestWorkCorpusOptions = {
  /**
   * Give every servable decision a version in another language, published
   * beside it under its own docket, so a page's language alternates are read
   * from the database as they are for a real page. Off by default, which
   * keeps the request-work budgets as they were measured.
   */
  languageAlternates?: boolean;
  /**
   * Plant the broad topic (`REQUEST_WORK_BROAD_HITS`): servable decisions
   * no other topic answers, more than one scan round of them, plus rejected
   * decisions with an applied copy. Scorecard only; off by default.
   */
  broadTopic?: boolean;
};

/** The servable decisions, their sources and the generation serving them. */
export const seedRequestWorkCorpus = async (
  database: GatedTestDb,
  options?: SeedRequestWorkCorpusOptions,
) => {
  const languageAlternates = options?.languageAlternates === true;
  const broadTopic = options?.broadTopic === true;
  // The measured corpus holds its own sources only, not the empty ones
  // migrations seed.
  await database.delete(caseLawSources);
  await drainPopulation(
    database,
    sql`SELECT done FROM public.seed_case_law_population_counts(2048)`,
  );
  await drainPopulation(
    database,
    sql`SELECT done FROM public.seed_case_law_calendar_counts(2048)`,
  );
  await database.insert(caseLawSources).values([
    caseLawSourceRow({
      id: SOURCES.open,
      adapterKey: "request-work-open",
      name: "Nejvyšší soud ČR",
    }),
    caseLawSourceRow({
      id: SOURCES.abroad,
      adapterKey: "request-work-abroad",
      name: "Najvyšší súd SR",
    }),
    caseLawSourceRow({
      id: SOURCES.withheld,
      adapterKey: "request-work-withheld",
      name: "Withheld publisher",
      descriptor: {
        license: "restricted",
        attribution: null,
        allowsRedistribution: false,
        allowsDerivedAi: false,
      },
    }),
  ]);
  const { language } = REQUEST_WORK_VALUES;
  const decisions = await database
    .insert(caseLawDecisions)
    .values(
      REQUEST_WORK_HITS.map(({ id, court: filedUnder }, index) => ({
        id: toSafeId<"caseLawDecision">(id),
        sourceId: SOURCES.open,
        ...decisionDocketColumns({
          caseNumber: requestWorkDocketOf(index),
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          country: REQUEST_WORK_HOME,
        }),
        court: filedUnder,
        country: REQUEST_WORK_HOME,
        language: language.hit,
        ...(languageAlternates
          ? { languageGroupKey: languageGroupOf(index) }
          : {}),
        decisionType: requestWorkDecisionTypeOf(index),
        decisionDate:
          index === 0
            ? REQUEST_WORK_RARE_DATE
            : `2020-${String(1 + (index % 12)).padStart(2, "0")}-${String(1 + (index % 28)).padStart(2, "0")}`,
        fulltext:
          "Dovolací soud posoudil nárok na náhradu škody podle občanského zákoníku.",
        metadata: {},
      })),
    )
    .returning({
      id: caseLawDecisions.id,
      languageGroupKey: caseLawDecisions.languageGroupKey,
    });
  if (languageAlternates) {
    // Not in the index: a version is reached only through its group.
    await database.insert(caseLawDecisions).values(
      REQUEST_WORK_HITS.map(({ court: filedUnder }, index) => ({
        id: toSafeId<"caseLawDecision">(
          `01990000-0e05-7000-8000-${index.toString(16).padStart(12, "0")}`,
        ),
        sourceId: SOURCES.open,
        ...decisionDocketColumns({
          caseNumber: `${String(21 + (index % 9))} Cdo ${String(1200 + index)}/2023`,
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          country: REQUEST_WORK_HOME,
        }),
        court: filedUnder,
        country: REQUEST_WORK_HOME,
        language: language.elsewhere,
        languageGroupKey: languageGroupOf(index),
        decisionType: requestWorkDecisionTypeOf(index),
        decisionDate: "2023-01-01",
        fulltext: "Dovolací súd posúdil nárok na náhradu škody.",
        metadata: {},
      })),
    );
  }
  // The projector's own transitions are the only ones its triggers admit;
  // the fixture writes the settled rows directly, as a restore does.
  await withoutTriggers(database, async (tx) => {
    await tx.insert(corpusIndexGenerations).values({
      family: "case_law",
      generation: REQUEST_WORK_MANIFEST.generation,
      cluster: REQUEST_WORK_MANIFEST.cluster,
      manifestDigest: corpusIndexManifestDigest(REQUEST_WORK_MANIFEST),
      status: "serving",
    });
    // The group serving Czech decisions is attested, as a serving group is.
    await tx.insert(corpusIndexGroupEnrollments).values({
      family: "case_law",
      generation: REQUEST_WORK_MANIFEST.generation,
      indexGroup: HOME_GROUP.indexGroup,
      physicalIndexId: HOME_GROUP.indexId,
      contractVersion: HOME_GROUP.type,
      effectiveDigest: HOME_GROUP.effectiveDigest,
      provisioningStatus: "attested",
      attestedAt: APPLIED_AT,
    });
    await tx.insert(corpusIndexProjectionIntents).values(
      REQUEST_WORK_HITS.map(({ id, revision }) => ({
        id: toSafeId<"corpusIndexProjectionIntent">(revision),
        family: "case_law" as const,
        generation: REQUEST_WORK_MANIFEST.generation,
        entityId: id,
        epoch: 1n,
        fingerprint: APPLIED_FINGERPRINT,
        indexId: REQUEST_WORK_INDEX_ID,
        status: "applied" as const,
        appendStartedAt: APPLIED_AT,
        appendCommittedAt: APPLIED_AT,
        expectedDocumentCount: 1,
        appliedAt: APPLIED_AT,
      })),
    );
    await tx.insert(corpusIndexProjectionStates).values(
      REQUEST_WORK_HITS.map(({ id, revision }) => ({
        family: "case_law" as const,
        generation: REQUEST_WORK_MANIFEST.generation,
        entityId: id,
        desiredAction: "upsert" as const,
        desiredEpoch: 1n,
        desiredFingerprint: APPLIED_FINGERPRINT,
        desiredIndexId: REQUEST_WORK_INDEX_ID,
        appliedAction: "upsert" as const,
        appliedEpoch: 1n,
        appliedRevision: toSafeId<"corpusIndexProjectionIntent">(revision),
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: REQUEST_WORK_INDEX_ID,
        appliedAt: APPLIED_AT,
      })),
    );
  });
  await growRejectedPopulations(database, 1);
  if (broadTopic) {
    await seedBroadTopic(database);
    // Its rows are folded, clustered, vacuumed and analyzed like every other
    // step's, so the other shapes read the same steady state.
    await foldPopulation(database);
    await settleRequestWorkCorpus(database);
  }
  return new Map(
    decisions.map(({ id, languageGroupKey }) => [String(id), languageGroupKey]),
  );
};

/**
 * Reads the broad topic's rejected rows back: each must exist at home with
 * the population it was chosen for, or a change to the rejected populations
 * would leave the broad topic answering with servable, absent or other rows
 * without a word.
 */
const verifyBroadRejected = async (database: GatedTestDb) => {
  const stored = new Map(
    (
      await database
        .select({
          id: caseLawDecisions.id,
          sourceId: caseLawDecisions.sourceId,
          country: caseLawDecisions.country,
          redactedAt: caseLawDecisions.redactedAt,
          metadata: caseLawDecisions.metadata,
        })
        .from(caseLawDecisions)
        .where(
          inArray(
            caseLawDecisions.id,
            broadRejectedRows.map(({ id }) => toSafeId<"caseLawDecision">(id)),
          ),
        )
    ).map((row) => [String(row.id), row]),
  );
  for (const { id, population } of broadRejectedRows) {
    const row = stored.get(id);
    if (row === undefined) {
      panic(`Broad topic row ${id} is missing`);
    }
    const listingOnly = JSON.stringify(row.metadata).includes(
      '"isListingOnly":true',
    );
    const holds =
      row.country === REQUEST_WORK_HOME &&
      row.sourceId === population.source &&
      (population.publication === "redacted") === (row.redactedAt !== null) &&
      (population.publication === "listing-only") === listingOnly;
    if (!holds) {
      panic(
        `Broad topic row ${id} is not the ${population.publication} row it names`,
      );
    }
  }
};

/** The broad topic's decisions and the applied copies of all it answers with. */
const seedBroadTopic = async (database: GatedTestDb) => {
  await verifyBroadRejected(database);
  const { language } = REQUEST_WORK_VALUES;
  await database.insert(caseLawDecisions).values(
    broadServable.map(
      (
        { id, court: filedUnder, languageGroupKey, languageGroupShared },
        version,
      ) => {
        const index = broadJudgmentOf(version);
        const translated = languageGroupShared && version % 2 === 1;
        return {
          id: toSafeId<"caseLawDecision">(id),
          sourceId: SOURCES.open,
          ...decisionDocketColumns({
            caseNumber: `${String(31 + (index % 9))} Cdo ${String(4000 + index)}/2021`,
            caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            country: REQUEST_WORK_HOME,
          }),
          court: filedUnder,
          country: REQUEST_WORK_HOME,
          language: translated ? language.elsewhere : language.hit,
          languageGroupKey,
          decisionType: REQUEST_WORK_VALUES.decisionType.hit,
          decisionDate: `2021-${String(1 + (index % 12)).padStart(2, "0")}-${String(1 + (index % 28)).padStart(2, "0")}`,
          fulltext: translated
            ? "Dovolací súd posúdil zodpovednosť za škodu."
            : "Dovolací soud posoudil odpovědnost za škodu.",
          metadata: {},
        };
      },
    ),
  );
  await withoutTriggers(database, async (tx) => {
    const answered = [...broadServable, ...broadRejected];
    await tx.insert(corpusIndexProjectionIntents).values(
      answered.map(({ id, revision }) => ({
        id: toSafeId<"corpusIndexProjectionIntent">(revision),
        family: "case_law" as const,
        generation: REQUEST_WORK_MANIFEST.generation,
        entityId: toSafeId<"caseLawDecision">(id),
        epoch: 1n,
        fingerprint: APPLIED_FINGERPRINT,
        indexId: REQUEST_WORK_INDEX_ID,
        status: "applied" as const,
        appendStartedAt: APPLIED_AT,
        appendCommittedAt: APPLIED_AT,
        expectedDocumentCount: 1,
        appliedAt: APPLIED_AT,
      })),
    );
    await tx.insert(corpusIndexProjectionStates).values(
      answered.map(({ id, revision }) => ({
        family: "case_law" as const,
        generation: REQUEST_WORK_MANIFEST.generation,
        entityId: toSafeId<"caseLawDecision">(id),
        desiredAction: "upsert" as const,
        desiredEpoch: 1n,
        desiredFingerprint: APPLIED_FINGERPRINT,
        desiredIndexId: REQUEST_WORK_INDEX_ID,
        appliedAction: "upsert" as const,
        appliedEpoch: 1n,
        appliedRevision: toSafeId<"corpusIndexProjectionIntent">(revision),
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: REQUEST_WORK_INDEX_ID,
        appliedAt: APPLIED_AT,
      })),
    );
  });
};

/** What makes each rejected population one a home request must reject. */
const REJECTED_POPULATIONS = [
  {
    source: SOURCES.withheld,
    country: REQUEST_WORK_HOME,
    publication: "published",
  },
  {
    source: SOURCES.open,
    country: REQUEST_WORK_HOME,
    publication: "listing-only",
  },
  { source: SOURCES.open, country: REQUEST_WORK_HOME, publication: "redacted" },
  {
    source: SOURCES.abroad,
    country: REQUEST_WORK_ABROAD,
    publication: "published",
  },
  { source: SOURCES.open, country: OUTSIDE, publication: "published" },
] as const;

/**
 * Rejected decision `index` of `growRejectedPopulations`: its id, the
 * population its residue names, whether it carries the requested values
 * (even indexes), and the court it is filed under.
 */
const rejectedDecisionAt = (index: number) => {
  const held = index % 2 === 0;
  const courts = held
    ? REQUEST_WORK_HOME_COURTS
    : REQUEST_WORK_ELSEWHERE_COURTS;
  return {
    id: `01990000-0e03-7000-8000-${index.toString(16).padStart(12, "0")}`,
    population:
      REJECTED_POPULATIONS.at(index % REJECTED_POPULATIONS.length) ??
      panic("A rejected decision has no population"),
    held,
    court:
      courts.at(Math.floor(index / 2) % courts.length) ??
      panic("A rejected decision has no court"),
  };
};

/**
 * A decision of the broad topic, as the engine stores it: its applied copy
 * and the ranking signals on its passage.
 */
export type RequestWorkBroadHit = RequestWorkHit & {
  authorityBucket: number;
  languageGroupKey: string;
  languageGroupShared: boolean;
};

/**
 * Servable decisions of the broad topic: more than one scan round reaches,
 * so a ranking that probes only what its page needs leaves most of them
 * unprobed. The first ones are pairs of language versions of one judgment.
 */
const REQUEST_WORK_BROAD_DECISIONS = 320;
const REQUEST_WORK_BROAD_PAIRS = 60;
/** Every this many ranks the broad topic answers with a rejected decision. */
const REQUEST_WORK_BROAD_REJECTED_EVERY = 13;
const REQUEST_WORK_BROAD_REJECTED = 24;

const broadJudgmentOf = (index: number) =>
  index < 2 * REQUEST_WORK_BROAD_PAIRS ? Math.floor(index / 2) : index;

// Keys sort after every other fixture group's, so their index pages are
// appended rather than split among the other topics'.
const broadGroupOf = (index: number) =>
  index < 2 * REQUEST_WORK_BROAD_PAIRS
    ? `request-work-zbroad-group-${String(broadJudgmentOf(index))}`
    : `request-work-zbroad-${String(index)}`;

const broadServable: RequestWorkBroadHit[] = Array.from(
  { length: REQUEST_WORK_BROAD_DECISIONS },
  (_unused, index) => ({
    id: `01990000-0e06-7000-8000-${index.toString(16).padStart(12, "0")}`,
    revision: `01990000-0e07-7000-8000-${index.toString(16).padStart(12, "0")}`,
    court:
      REQUEST_WORK_HOME_COURTS.at(
        broadJudgmentOf(index) % REQUEST_WORK_HOME_COURTS.length,
      ) ?? panic("A broad decision has no home court"),
    authorityBucket: index % 4,
    languageGroupKey: broadGroupOf(index),
    languageGroupShared: index < 2 * REQUEST_WORK_BROAD_PAIRS,
  }),
);

/** The rejected populations the broad topic answers with, by publication. */
const BROAD_REJECTED_PUBLICATIONS = [
  "published",
  "redacted",
  "listing-only",
] as const;

/**
 * Rejected decisions the broad topic also answers with: the first rows of
 * the withheld, redacted and listing-only populations filed at home, taken
 * in turn from `growRejectedPopulations`' own first step. Each gets an
 * applied copy, so only its publication refuses it.
 */
const broadRejectedRows = (() => {
  const rows: (ReturnType<typeof rejectedDecisionAt> & { index: number })[] =
    [];
  for (
    let index = 1;
    rows.length < REQUEST_WORK_BROAD_REJECTED &&
    index <= REQUEST_WORK_REJECTED_STEP;
    index += 1
  ) {
    const row = rejectedDecisionAt(index);
    const wanted = BROAD_REJECTED_PUBLICATIONS.at(
      rows.length % BROAD_REJECTED_PUBLICATIONS.length,
    );
    if (
      row.held &&
      row.population.country === REQUEST_WORK_HOME &&
      row.population.publication === wanted &&
      (wanted !== "published" || row.population.source === SOURCES.withheld)
    ) {
      rows.push({ ...row, index });
    }
  }
  return rows.length === REQUEST_WORK_BROAD_REJECTED
    ? rows
    : panic("The rejected populations hold too few rows for the broad topic");
})();

const broadRejected: RequestWorkBroadHit[] = broadRejectedRows.map(
  ({ id, court, index }) => ({
    id,
    revision: `01990000-0e08-7000-8000-${index.toString(16).padStart(12, "0")}`,
    court,
    authorityBucket: 3,
    languageGroupKey: `request-work-zbroad-rejected-${String(index)}`,
    languageGroupShared: false,
  }),
);

/**
 * What the engine answers the broad topic with, in rank order: the servable
 * decisions with a rejected one at every thirteenth rank.
 */
export const REQUEST_WORK_BROAD_HITS: readonly RequestWorkBroadHit[] =
  broadServable.flatMap((hit, index) => {
    const rejected =
      index % REQUEST_WORK_BROAD_REJECTED_EVERY === 0
        ? broadRejected.at(index / REQUEST_WORK_BROAD_REJECTED_EVERY)
        : undefined;
    return rejected === undefined ? [hit] : [rejected, hit];
  });

/**
 * One more step of every rejected population, `step` counted from one.
 * Values cycle through a fixed vocabulary, so the population counts keep
 * their size and only the decision rows grow.
 */
export const growRejectedPopulations = async (
  database: GatedTestDb,
  step: number,
) => {
  const first = (step - 1) * REQUEST_WORK_REJECTED_STEP + 1;
  const last = step * REQUEST_WORK_REJECTED_STEP;
  const { language, decisionType } = REQUEST_WORK_VALUES;
  // Five rejected populations, one per residue: a withheld source at home,
  // listing-only and redacted decisions at home, a public neighbour and a
  // country no surface admits. Each carries the requested value on half its
  // rows, so a filter on it meets rejected rows wherever it looks.
  const rows = Array.from({ length: last - first + 1 }, (_unused, offset) => {
    const index = first + offset;
    const { id, population, held, court } = rejectedDecisionAt(index);
    return {
      id: toSafeId<"caseLawDecision">(id),
      sourceId: population.source,
      ...decisionDocketColumns({
        caseNumber: `${String(index % 97)} Cdo ${String(index)}/2025`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: population.country,
      }),
      country: population.country,
      court,
      language: held ? language.hit : language.elsewhere,
      decisionType: held ? decisionType.hit : decisionType.elsewhere,
      decisionDate: Temporal.PlainDate.from("2025-01-01")
        .add({ days: index % 600 })
        .toString(),
      metadata:
        population.publication === "listing-only"
          ? { _stellaPartialObservation: { isListingOnly: true } }
          : {},
      redactedAt: population.publication === "redacted" ? REDACTED_AT : null,
    };
  });
  const firstListable = (step - 1) * REQUEST_WORK_LISTABLE_STEP + 1;
  const listable = Array.from(
    { length: REQUEST_WORK_LISTABLE_STEP },
    (_unused, offset) => {
      const index = firstListable + offset;
      return {
        id: requestWorkListableDecisionId(index),
        sourceId: SOURCES.open,
        ...decisionDocketColumns({
          caseNumber: `${String(index % 97)} Cdo ${String(index)}/2024`,
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          country: REQUEST_WORK_HOME,
        }),
        country: REQUEST_WORK_HOME,
        court:
          REQUEST_WORK_HOME_COURTS.at(
            index % REQUEST_WORK_HOME_COURTS.length,
          ) ?? panic("A listable decision has no court"),
        language: language.hit,
        decisionType: REQUEST_WORK_LISTABLE_DECISION_TYPE,
        // Ten a day, newest first, ending before the servable hits.
        decisionDate: Temporal.PlainDate.from("2019-12-31")
          .subtract({ days: Math.floor((index - 1) / 10) })
          .toString(),
        metadata: {},
      };
    },
  );
  for (const population of [rows, listable]) {
    for (
      let start = 0;
      start < population.length;
      start += REJECTED_INSERT_CHUNK
    ) {
      // db-await-in-loop: a size step inserts in bounded chunks, one at a time.
      await database
        .insert(caseLawDecisions)
        .values(population.slice(start, start + REJECTED_INSERT_CHUNK));
    }
  }
  await foldPopulation(database);
  await settleRequestWorkCorpus(database);
};

/** Rows of each growing population, to prove a size step grew every one. */
export const rejectedPopulationSizes = async (database: GatedTestDb) =>
  v.parse(
    v.object({
      withheld: v.number(),
      listingOnly: v.number(),
      redacted: v.number(),
      abroad: v.number(),
      outside: v.number(),
      listable: v.number(),
    }),
    executedRows(
      await database.execute(sql`
        SELECT
          count(*) FILTER (WHERE source_id = ${SOURCES.withheld}::uuid)::integer AS withheld,
          count(*) FILTER (WHERE metadata ? '_stellaPartialObservation')::integer AS "listingOnly",
          count(*) FILTER (WHERE redacted_at IS NOT NULL)::integer AS redacted,
          count(*) FILTER (WHERE country = ${REQUEST_WORK_ABROAD})::integer AS abroad,
          count(*) FILTER (WHERE country = ${OUTSIDE})::integer AS outside,
          count(*) FILTER (WHERE decision_type = ${REQUEST_WORK_LISTABLE_DECISION_TYPE})::integer AS listable
        FROM case_law_decisions
      `),
    ).at(0),
  );
