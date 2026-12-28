import { Result } from "better-result";
import { expect } from "bun:test";
import { eq, getColumns, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { defaultConfig } from "@stll/db-load-gate/health";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import type { CaseLawBulkLoadWrites, caseLawJudges } from "@/api/db/schema";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import {
  citationRow,
  clusterRow,
  courtListenerRecord,
  courtRow,
  docketRow,
  opinionRow,
} from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import { prepareBulkChunk } from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import {
  type BulkRestoreOptions,
  restoreBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/restore-part";
import {
  bulkLoadDoorOutcome,
  type BulkLoadRunOptions,
  type BulkLoadWriteDoor,
  runBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/runner";
import {
  TEST_EXTRACT,
  TEST_OUTPUT_PREFIX,
  TEST_PART,
  writeTestPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import { planCourtListenerBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/courtlistener";
import { judgeNameKey } from "@/api/handlers/case-law/judges/judge-name";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";

/** What a test publisher says of one decision. */
export type Stated = {
  paragraphs: readonly string[];
  /** The same words under another document structure. */
  quoted: boolean;
  caseName: string;
  docketNumber: string;
  /** The page its reporter citation starts at. */
  page: number;
  /** Empty where the publisher names no author. */
  author: string;
  /** Who wrote each dissent, in order. */
  dissenters: readonly string[];
  court: "scotus" | "ca9";
  /** The bulk data snapshot the record was read from. */
  snapshot: string;
};

export const stated = (n: number, overrides: Partial<Stated> = {}): Stated => ({
  paragraphs: [
    `The petition in matter ${n} is granted.`,
    `The judgment below in matter ${n} is vacated.`,
  ],
  quoted: false,
  caseName: `Petitioner ${n} v. Warden`,
  docketNumber: `No. 91-${1000 + n}`,
  page: 100 + n,
  author: "White",
  dissenters: [],
  court: "scotus",
  snapshot: "2026-06-30",
  ...overrides,
});

export const clusterId = (n: number) => String(7_100_000 + n);

const COURTS = {
  scotus: courtRow(),
  ca9: courtRow({
    id: "ca9",
    short_name: "Ninth Circuit",
    full_name: "Court of Appeals for the Ninth Circuit",
    citation_string: "9th Cir.",
  }),
} as const satisfies Record<Stated["court"], ReturnType<typeof courtRow>>;

/** One name sits on both courts as two people, the other on one court only. */
const ROSTERS = [
  {
    court: "scotus",
    name: "White",
    id: toSafeId<"caseLawJudge">("0198e331-e578-7000-8000-000000000f01"),
  },
  {
    court: "scotus",
    name: "Souter",
    id: toSafeId<"caseLawJudge">("0198e331-e578-7000-8000-000000000f02"),
  },
  {
    court: "ca9",
    name: "White",
    id: toSafeId<"caseLawJudge">("0198e331-e578-7000-8000-000000000f03"),
  },
] as const satisfies readonly {
  court: Stated["court"];
  name: string;
  id: string;
}[];

/** The judges of both courts, as a roster import stores them. */
export const ROSTER_ROWS: readonly (typeof caseLawJudges.$inferInsert)[] =
  ROSTERS.map(({ court, name, id }) => ({
    id,
    country: courtListenerImport.country,
    court: COURTS[court].full_name,
    fullName: name,
    nameKey: judgeNameKey(name),
  }));

export const rosterIdOf = (court: Stated["court"], name: string) =>
  ROSTERS.find((judge) => judge.court === court && judge.name === name)?.id ??
  null;

const recordOf = (
  n: number,
  {
    paragraphs,
    quoted,
    caseName,
    docketNumber,
    page,
    author,
    dissenters,
    court,
    snapshot,
  }: Stated,
) => {
  const record = courtListenerRecord({
    court: COURTS[court],
    cluster: clusterRow({
      id: clusterId(n),
      docket_id: String(7_200_000 + n),
      case_name: caseName,
    }),
    docket: docketRow({
      id: String(7_200_000 + n),
      court_id: court,
      docket_number: docketNumber,
    }),
    opinions: [
      opinionRow({
        id: String(7_300_000 + n),
        cluster_id: clusterId(n),
        author_str: author,
        xml_harvard: `<opinion type="majority">\n${paragraphs
          .map((text, index) =>
            quoted
              ? `<blockquote id="b${index}">${text}</blockquote>`
              : `<p id="b${index}">${text}</p>`,
          )
          .join("\n")}\n</opinion>`,
      }),
      ...dissenters.map((dissenter, index) =>
        opinionRow({
          id: String(7_500_000 + 10 * n + index),
          cluster_id: clusterId(n),
          type: "040dissent",
          author_str: dissenter,
          xml_harvard: `<opinion type="dissent">\n<p id="d${index}">I would deny the petition in matter ${n}, as ${dissenter} explains.</p>\n</opinion>`,
        }),
      ),
    ],
    citations: [
      citationRow({
        id: String(7_400_000 + n),
        cluster_id: clusterId(n),
        page: String(page),
      }),
    ],
  });
  return { ...record, provenance: { ...record.provenance, snapshot } };
};

/** Decision numbers with what the publisher says of each. */
export type Corpus = ReadonlyMap<number, Stated>;

export const corpusOf = (numbers: readonly number[]): Corpus =>
  new Map(numbers.map((n) => [n, stated(n)]));

/** The same decisions, every one of them reading otherwise. */
export const editedCorpus = (numbers: readonly number[]): Corpus =>
  new Map(
    numbers.map((n) => [
      n,
      stated(n, { paragraphs: [`Everything about matter ${n} changed.`] }),
    ]),
  );

const statedArbitrary = (n: number): fc.Arbitrary<Stated> =>
  fc.record({
    paragraphs: fc.uniqueArray(
      fc.constantFrom(
        `The petition in matter ${n} is granted.`,
        `The judgment below in matter ${n} is vacated.`,
        "It is so ordered.",
        "Justice White dissents from the denial of certiorari.",
      ),
      { minLength: 1, maxLength: 3 },
    ),
    quoted: fc.boolean(),
    caseName: fc.constantFrom(`Petitioner ${n} v. Warden`, `In re Matter ${n}`),
    docketNumber: fc.constantFrom(`No. 91-${1000 + n}`, `No. 92-${1000 + n}`),
    page: fc.constantFrom(100 + n, 200 + n),
    author: fc.constantFrom("White", "Souter", ""),
    dissenters: fc.shuffledSubarray(["White", "Souter"]),
    court: fc.constantFrom("scotus", "ca9"),
    snapshot: fc.constantFrom("2026-03-31", "2026-06-30", "2026-09-30"),
  });

/** Any corpus of so many decisions, each saying anything a publisher may. */
export const corpusArbitrary = (size: number): fc.Arbitrary<Corpus> =>
  fc
    .tuple(...Array.from({ length: size }, (_, n) => statedArbitrary(n)))
    .map((versions): Corpus => new Map(versions.entries()));

export type PlannedDecision = Awaited<
  ReturnType<typeof planCourtListenerBulkDecision>
>;

export type Part = Awaited<ReturnType<typeof writeTestPart>>;

type LoadOutcome = Awaited<ReturnType<typeof runBulkLoadPart>>;

export const loadedSummary = (outcome: LoadOutcome) =>
  outcome.type === "loaded"
    ? {
        inserted: outcome.summary.inserted,
        replaced: outcome.summary.replaced,
        unchanged: outcome.summary.unchanged,
        excepted: outcome.summary.excepted,
      }
    : outcome;

export const TEST_PRIOR_ROWS_PREFIX = "fixture/prior-rows/";

/** Where one test stores its decisions. */
export type ReplaceLoadScope = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  /** What happens while a load waits, for as long as it asks to. */
  whileWaiting?: (milliseconds: number) => Promise<void>;
};

/** A write door that is always open, onto the given handle. */
export const openDoor =
  (scopedDb: ScopedDb): BulkLoadWriteDoor =>
  async (work) =>
    bulkLoadDoorOutcome({
      status: "ran",
      laneMs: 0,
      sessionOpenMs: 0,
      value: await work(scopedDb, new AbortController().signal, {
        foldPopulation: async () =>
          await Promise.resolve({
            outcome: "done",
            deltas: 0,
            calendarDeltas: 0,
            steps: 1,
          }),
      }),
    });

/** Transform runs and loads over one source, as an operator would start them. */
export const replaceLoader = ({
  scopedDb,
  sourceId,
  whileWaiting = async () => await Promise.resolve(),
}: ReplaceLoadScope) => {
  /** What the loads' replacements saved, by key. */
  const priors = new Map<string, Uint8Array>();

  /** Undo the replacement a run's load made. */
  const restore = async (
    runId: string,
    overrides: Partial<BulkRestoreOptions> = {},
  ) => {
    let now = 1_000_000;
    return await restoreBulkLoadPart({
      objects: {
        list: async (prefix) =>
          await Promise.resolve(
            Result.ok(
              [...priors.keys()].filter((key) => key.startsWith(prefix)),
            ),
          ),
        read: async (key) => {
          const bytes = priors.get(key);
          return await Promise.resolve(
            bytes === undefined ? null : { bytes, versionId: null },
          );
        },
      },
      runId,
      priorRowsPrefix: TEST_PRIOR_ROWS_PREFIX,
      extract: TEST_EXTRACT,
      part: TEST_PART,
      sourceId,
      adapterKey: courtListenerImport.key,
      jurisdiction: courtListenerImport.country,
      read: scopedDb,
      write: openDoor(scopedDb),
      readFreeStorage: async () =>
        await Promise.resolve({ type: "available", freeBytes: 10 ** 15 }),
      governor: {
        readVerdict: async () =>
          await Promise.resolve({ kind: "normal", signals: [] }),
        config: { ...defaultConfig, busyWindows: [], maxHeldMs: 10 * 60_000 },
        clock: () => now,
        sleep: async (milliseconds) => {
          now += milliseconds;
          await whileWaiting(milliseconds);
        },
      },
      chunking: { initial: 2, floor: 1, attempts: 2 },
      dryRun: false,
      log: () => undefined,
      signal: new AbortController().signal,
      ...overrides,
    });
  };

  /** A transform run over a corpus, in shards of three. */
  const transform = async (
    corpus: Corpus,
    runId: string,
    asTransformed: (planned: PlannedDecision) => PlannedDecision = (planned) =>
      planned,
  ): Promise<Part> => {
    const planned = await Promise.all(
      [...corpus].map(
        async ([n, says]) =>
          await planCourtListenerBulkDecision({
            sourceId,
            record: recordOf(n, says),
          }),
      ),
    );
    expect(planned.map(({ type }) => type)).toEqual(
      planned.map(() => "admitted"),
    );
    const transformed = planned.map((decision) => asTransformed(decision));
    const shards = Array.from(
      { length: Math.ceil(transformed.length / 3) },
      (_, index) => transformed.slice(index * 3, index * 3 + 3),
    );
    return await writeTestPart({ shards, runId, claim: { runId } });
  };

  const load = async (
    part: Part,
    writes: CaseLawBulkLoadWrites,
    overrides: Partial<BulkLoadRunOptions> = {},
  ): Promise<LoadOutcome> => {
    let now = 1_000_000;
    return await runBulkLoadPart({
      objects: part.store,
      tagLoaded: async () => await Promise.resolve("tagged"),
      readExtractManifest: part.readExtractManifest,
      outputBucket: "fixture-output",
      outputPrefix: TEST_OUTPUT_PREFIX,
      extract: TEST_EXTRACT,
      part: TEST_PART,
      leftOutSha256: null,
      sourceId,
      adapterKey: courtListenerImport.key,
      jurisdiction: courtListenerImport.country,
      mode: "canonical",
      writes,
      read: scopedDb,
      write: openDoor(scopedDb),
      putPacks: putCorpusPacks,
      priorRows: {
        prefix: TEST_PRIOR_ROWS_PREFIX,
        put: async (key, bytes) => {
          expect(priors.has(key)).toBe(false);
          priors.set(key, bytes);
          await Promise.resolve();
        },
      },
      prepare: prepareBulkChunk,
      readFreeStorage: async () =>
        await Promise.resolve({ type: "available", freeBytes: 10 ** 15 }),
      governor: {
        readVerdict: async () =>
          await Promise.resolve({ kind: "normal", signals: [] }),
        config: { ...defaultConfig, busyWindows: [], maxHeldMs: 10 * 60_000 },
        clock: () => now,
        sleep: async (milliseconds) => {
          now += milliseconds;
          await whileWaiting(milliseconds);
        },
      },
      chunking: { initial: 2, floor: 1, attempts: 2, leaseBudgetMs: 60_000 },
      dryRun: false,
      log: () => undefined,
      ...overrides,
    });
  };

  const insertAll = async (corpus: Corpus, runId = "run-insert") => {
    expect(
      loadedSummary(await load(await transform(corpus, runId), "insert")),
    ).toEqual({
      inserted: corpus.size,
      replaced: 0,
      unchanged: 0,
      excepted: 0,
    });
  };

  const rowsByDocument = async () =>
    new Map(
      (
        await scopedDb(
          async (tx) =>
            await tx
              .select({
                ...getColumns(caseLawDecisions),
                // The transaction that wrote the row last: any write moves it.
                writtenBy: sql<string>`${sql.identifier("case_law_decisions")}.xmin::text`,
              })
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.sourceId, sourceId)),
        )
      ).map((row) => [row.sourceDocumentId, row]),
    );

  return { transform, load, insertAll, restore, priors, rowsByDocument };
};
