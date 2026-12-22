import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { storedDecisionInstanceOf } from "@stll/api-contract/decision-instance";
import { compareCodeUnit } from "@stll/collation";

import { caseLawDecisions } from "@/api/db/schema";
import { resetCaseLawSearchAnswersForTesting } from "@/api/handlers/case-law/decisions/search";
import {
  SEARCH_CALL_FILTER,
  SEARCH_CALL_INTENT,
  SEARCH_CALL_PAGE,
  SEARCH_CALL_PHRASINGS,
  searchCallShapeKey,
} from "@/api/handlers/case-law/decisions/search-call-shape";
import { toSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import type { LogRecord } from "@/api/lib/observability/logger";
import { encodePaginationCursor } from "@/api/lib/pagination";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import {
  searchCaseLawArgs,
  searchCaseLawCallProfile,
} from "@/api/mcp/stella-tools-case-law-helpers";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

import { withQueryPerfFixture } from "./fixture";
import {
  callSearchCaseLawTool,
  type SearchCaseLawToolInput,
} from "./request-surfaces";
import { measureRequestWork } from "./request-work";
import { seedRequestWorkCorpus } from "./request-work-seed";
import {
  type SearchScoreCase,
  searchScoreCases,
  searchScoreCaseShapeKey,
} from "./search-score-cases";
import {
  installSearchScoreEngine,
  searchScoreEngineWork,
} from "./search-score-engine";
import {
  isFailingRow,
  judgeSearchScore,
  SEARCH_SCORE_VERDICT,
  searchScoreBaselineSchema,
  type SearchScoreDecisionFacts,
  type SearchScoreMeasurement,
  searchScorePageMoves,
  searchScorePageMovesTable,
  searchScoreTable,
} from "./search-score-judge";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";
/** Where the run writes its machine-readable result, when set. */
const outputDirectory = process.env["SEARCH_SCORE_OUTPUT"];
/** Score only the shapes whose key starts with this, to iterate on one. */
const onlyShapes = process.env["SEARCH_SCORE_ONLY"];
const selected = (key: string) =>
  onlyShapes === undefined || key.startsWith(onlyShapes);
const BASELINE_PATH = path.join(import.meta.dir, "search-score.baseline.json");
const SEARCH_SCORE_TIMEOUT_MS = 480_000;

/** Every shape the call record can name, from the dimension constants alone. */
const everyShapeKey = () => {
  const keys = new Set<string>();
  for (const page of Object.values(SEARCH_CALL_PAGE)) {
    for (const filter of Object.values(SEARCH_CALL_FILTER)) {
      for (const intent of Object.values(SEARCH_CALL_INTENT)) {
        if (intent === SEARCH_CALL_INTENT.provision) {
          if (filter !== SEARCH_CALL_FILTER.provision) {
            keys.add(`${intent}/${filter}/1/${page}`);
          }
          continue;
        }
        for (const phrasings of Object.values(SEARCH_CALL_PHRASINGS)) {
          keys.add(`${intent}/${filter}/${phrasings}/${page}`);
        }
      }
    }
  }
  return keys;
};

test("the scorecard has exactly one case per call shape, and variants of those shapes only", () => {
  const keys = searchScoreCases().map(({ key }) => key);
  expect(new Set(keys).size).toBe(keys.length);
  const shapes = keys.filter((key) => !key.includes("+"));
  expect(new Set<string>(shapes)).toEqual(everyShapeKey());
  for (const key of keys) {
    // `#` separates a shape from its stage in the ratchet's keys.
    expect(key.includes("#")).toBe(false);
    expect(everyShapeKey().has(searchScoreCaseShapeKey(key))).toBe(true);
  }
});

// Runs without a database, so a missing or shrunk baseline fails every run,
// not only the query-perf job that reads it.
test("the committed baseline holds every case, and nothing else", () => {
  const baseline = v.parse(
    searchScoreBaselineSchema,
    JSON.parse(readFileSync(BASELINE_PATH, "utf-8")),
  );
  expect(new Set(Object.keys(baseline.shapes))).toEqual(
    new Set(searchScoreCases().map(({ key }) => key)),
  );
});

test("each case makes a call of its own shape", () => {
  for (const scoreCase of searchScoreCases()) {
    const args = v.parse(searchCaseLawArgs, {
      ...scoreCase.args,
      ...(scoreCase.firstPageLimit === null
        ? {}
        : { cursor: encodePaginationCursor(["first page", 1]) }),
    });
    const made: string = searchCallShapeKey(
      searchCaseLawCallProfile(args).shape,
    );
    expect({ key: scoreCase.key, shape: made }).toEqual({
      key: scoreCase.key,
      shape: searchScoreCaseShapeKey(scoreCase.key),
    });
  }
});

type ReadPage = { ids: string[]; nextCursor: string | null };

const readPage = async (
  args: SearchCaseLawToolInput,
  caseLawDb: CaseLawPublicReadDb,
): Promise<ReadPage> => {
  resetPublicCaseLawConfigForTesting(caseLawDb);
  const result = await callSearchCaseLawTool(args, caseLawDb);
  const content = result.content.at(0);
  if (result.isError === true || content?.type !== "text") {
    return { ids: [], nextCursor: null };
  }
  const payload: unknown = JSON.parse(content.text);
  if (!isRecord(payload) || payload["status"] === "running") {
    return panic("search_case_law answered no finished page");
  }
  const results = payload["results"];
  const nextCursor = payload["nextCursor"];
  return {
    ids: isUnknownArray(results)
      ? results.flatMap((hit) =>
          isRecord(hit) && typeof hit["decisionId"] === "string"
            ? [hit["decisionId"]]
            : [],
        )
      : [],
    nextCursor: typeof nextCursor === "string" ? nextCursor : null,
  };
};

const callRecordCount = (records: readonly LogRecord[], key: string) => {
  const record = records.findLast(
    ({ message }) => message === "case_law.search_call.completed",
  );
  const value = record?.attributes?.[key];
  return typeof value === "number" ? value : 0;
};

type ScoreRunOptions = {
  database: GatedTestDb;
  processDatabase: string;
  engine: ReturnType<typeof installSearchScoreEngine>;
};

/** One case: its first page when it is a deep one, then the measured call. */
const scoreCase = async (
  { database, processDatabase, engine }: ScoreRunOptions,
  { key, args, firstPageLimit, answers, top1 }: SearchScoreCase,
): Promise<SearchScoreMeasurement> => {
  const seen: string[] = [];
  let measuredArgs = args;
  let unreachable = false;
  if (firstPageLimit !== null) {
    resetCaseLawSearchAnswersForTesting();
    const first = await measureRequestWork({
      label: `${key} first page`,
      database,
      processDatabase,
      run: async (caseLawDb) => await readPage(args, caseLawDb),
    });
    seen.push(...first.value.ids);
    if (first.value.nextCursor === null) {
      unreachable = true;
    } else {
      measuredArgs = { ...args, cursor: first.value.nextCursor };
    }
  }
  resetCaseLawSearchAnswersForTesting();
  engine.take();
  const recording = installRecordingLogger();
  try {
    const work = unreachable
      ? null
      : await measureRequestWork({
          label: key,
          database,
          processDatabase,
          run: async (caseLawDb) => await readPage(measuredArgs, caseLawDb),
        });
    const page = work?.value.ids ?? [];
    seen.push(...page);
    const engineWork = searchScoreEngineWork(engine.take());
    return {
      work: {
        pgSharedBlocks: work?.sharedBlocks ?? 0,
        pgStatements: work?.statements.length ?? 0,
        candidatesHydrated: callRecordCount(
          recording.records,
          "candidatesHydrated",
        ),
        candidatesRanked: callRecordCount(
          recording.records,
          "candidatesRanked",
        ),
        candidatesProbed: callRecordCount(
          recording.records,
          "candidatesProbed",
        ),
        pageRowsRead: callRecordCount(recording.records, "pageRowsRead"),
        ...engineWork,
      },
      quality: {
        missedAnswers: answers.filter((id) => !seen.includes(id)).length,
        top1Misses: top1 !== null && page.at(0) !== top1 ? 1 : 0,
        unreachablePages: unreachable ? 1 : 0,
      },
      answers: answers.length,
      page,
    };
  } finally {
    recording.restore();
  }
};

const scoreAll = async (options: ScoreRunOptions) => {
  const measured = new Map<string, SearchScoreMeasurement>();
  for (const one of searchScoreCases().filter(({ key }) => selected(key))) {
    // db-await-in-loop: cases run one at a time; each owns its statements.
    measured.set(one.key, await scoreCase(options, one));
  }
  resetPublicCaseLawConfigForTesting();
  return measured;
};

/** The court and stated instance of each decision a changed page names. */
const decisionFacts = async (
  database: GatedTestDb,
  ids: readonly string[],
): Promise<ReadonlyMap<string, SearchScoreDecisionFacts>> => {
  const rows = await database
    .select({
      id: caseLawDecisions.id,
      court: caseLawDecisions.court,
      metadata: caseLawDecisions.metadata,
    })
    .from(caseLawDecisions)
    .where(
      inArray(
        caseLawDecisions.id,
        [...new Set(ids)].map((id) => toSafeId<"caseLawDecision">(id)),
      ),
    );
  return new Map(
    rows.map(({ id, court, metadata }) => [
      id,
      { court, instance: storedDecisionInstanceOf(metadata) },
    ]),
  );
};

const sortedShapes = (measured: ReadonlyMap<string, SearchScoreMeasurement>) =>
  Object.fromEntries(
    [...measured].toSorted(([left], [right]) => compareCodeUnit(left, right)),
  );

describe.skipIf(!enabled)("search scorecard on PostgreSQL", () => {
  test(
    "no shape's quality falls and no stage's work rises",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("DATABASE_URL required for the search scorecard");
      const processDatabase = decodeURIComponent(
        new URL(databaseUrl).pathname.slice(1),
      );
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "search_score",
        timeoutMs: SEARCH_SCORE_TIMEOUT_MS,
        run: async (db, deadline, openClient) => {
          const { db: measuring } = openClient({
            max: 1,
            connection: QUERY_PERF_CONNECTION_SETTINGS,
          });
          const groups = await deadline.run(
            "seed",
            async () =>
              await seedRequestWorkCorpus(db, {
                languageAlternates: true,
                broadTopic: true,
              }),
          );
          const engine = installSearchScoreEngine({ groups });
          const options = { database: measuring, processDatabase, engine };
          try {
            // The first pass warms the connection's catalog cache, which a
            // cold backend would otherwise charge to the first cases.
            await deadline.run("warm", async () => await scoreAll(options));
            const measured = await deadline.run(
              "score",
              async () => await scoreAll(options),
            );
            const baseline = v.parse(
              searchScoreBaselineSchema,
              JSON.parse(readFileSync(BASELINE_PATH, "utf-8")),
            );
            const rows = judgeSearchScore({
              measured,
              baseline: {
                ...baseline,
                shapes: Object.fromEntries(
                  Object.entries(baseline.shapes).filter(([key]) =>
                    selected(key),
                  ),
                ),
              },
            });
            console.info(searchScoreTable(rows));
            for (const { shape, verdict } of rows) {
              const base = baseline.shapes[shape]?.page;
              const branch = measured.get(shape)?.page;
              if (
                verdict === SEARCH_SCORE_VERDICT.resultsChanged &&
                base !== undefined &&
                branch !== undefined
              ) {
                // db-await-in-loop: only changed pages, read one at a time for the report.
                console.info(
                  searchScorePageMovesTable({
                    shape,
                    moves: searchScorePageMoves(base, branch),
                    facts: await decisionFacts(db, [...base, ...branch]),
                    branchPage: branch,
                  }),
                );
              }
            }
            if (outputDirectory !== undefined) {
              mkdirSync(outputDirectory, { recursive: true });
              writeFileSync(
                path.join(outputDirectory, "search-score.json"),
                `${JSON.stringify(
                  {
                    version: 1,
                    failed: rows.filter(isFailingRow).length,
                    rows,
                    shapes: sortedShapes(measured),
                  },
                  null,
                  2,
                )}\n`,
              );
            }
            expect(rows.filter(isFailingRow)).toEqual([]);
          } finally {
            engine.restore();
          }
        },
      });
    },
    SEARCH_SCORE_TIMEOUT_MS + 60_000, // timeout: seeds the fixture and scores every shape twice inside the fixture's own deadline.
  );
});
