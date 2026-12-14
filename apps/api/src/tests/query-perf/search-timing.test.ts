import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { resetCaseLawSearchAnswersForTesting } from "@/api/handlers/case-law/decisions/search";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { createCorpusSearchAdmission } from "@/api/lib/legal-search/corpus-index-admission";
import { LIMITS } from "@/api/lib/limits";
import type { LogRecord } from "@/api/lib/observability/logger";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

import { withQueryPerfFixture } from "./fixture";
import {
  callSearchCaseLawTool,
  type SearchCaseLawToolInput,
} from "./request-surfaces";
import { measuredCaseLawDb } from "./request-work";
import {
  REQUEST_WORK_HOME,
  REQUEST_WORK_HOME_COURTS,
  seedRequestWorkCorpus,
} from "./request-work-seed";
import {
  installSearchScoreEngine,
  SEARCH_SCORE_TOPICS,
} from "./search-score-engine";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

/**
 * The timing mode: wall-clock time of one search call, its phrasings and
 * their stages, with the engine admission gate real (production's slots and
 * queueing) and a fixed engine delay. Never a gate: wall-clock time varies
 * with the machine, so it runs only when asked and writes what it measured.
 */
const enabled =
  process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true" &&
  process.env["SEARCH_TIMING"] === "true";
const outputDirectory = process.env["SEARCH_TIMING_OUTPUT"];
const label = process.env["SEARCH_TIMING_LABEL"] ?? "current";
const ENGINE_DELAY_MS = Number(process.env["SEARCH_TIMING_DELAY_MS"] ?? "40");
const REPEATS = Number(process.env["SEARCH_TIMING_REPEATS"] ?? "5");
const PHRASING_COUNTS = [1, 3, 5] as const;
const SEARCH_TIMING_TIMEOUT_MS = 900_000;

const FILTERS = {
  none: {},
  court: { court: REQUEST_WORK_HOME_COURTS[0] },
} as const;

/**
 * Two planted words per phrasing, so each phrasing is a ranked first page
 * with two words: the shape that reads the per-word decision counts.
 */
const phrasingsOf = (count: number) =>
  SEARCH_SCORE_TOPICS.slice(0, count).map(([first, second]) =>
    [first, second].join(" "),
  );

/** The fields a phrasing record times, as it logs them. */
const PHRASING_FIELDS = [
  "totalMs",
  "resolveMs",
  "scanAndFacetsMs",
  "pageRowsMs",
  "pageDetailsMs",
  "alternatesMs",
  "pageWordsMs",
  "postScanMs",
  "countsMs",
  "admissionWaitMs",
  "unattributedMs",
] as const;

type TimedCall = {
  shape: string;
  callMs: number;
  /** The call's own record: its slowest phrasing's breakdown among it. */
  call: NonNullable<LogRecord["attributes"]>;
  phrasings: Record<(typeof PHRASING_FIELDS)[number], number>[];
};

const numberAt = (record: LogRecord | undefined, key: string) => {
  const value = record?.attributes?.[key];
  return typeof value === "number" ? value : 0;
};

const phrasingTimes = (record: LogRecord): TimedCall["phrasings"][number] => ({
  totalMs: numberAt(record, "totalMs"),
  resolveMs: numberAt(record, "resolveMs"),
  scanAndFacetsMs: numberAt(record, "scanAndFacetsMs"),
  pageRowsMs: numberAt(record, "pageRowsMs"),
  pageDetailsMs: numberAt(record, "pageDetailsMs"),
  alternatesMs: numberAt(record, "alternatesMs"),
  pageWordsMs: numberAt(record, "pageWordsMs"),
  postScanMs: numberAt(record, "postScanMs"),
  countsMs: numberAt(record, "countsMs"),
  admissionWaitMs: numberAt(record, "admissionWaitMs"),
  unattributedMs: numberAt(record, "unattributedMs"),
});

const median = (values: readonly number[]) => {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted.at(Math.floor(sorted.length / 2)) ?? 0;
};

/** The median phrasing by its total, whole: every field from that one phrasing. */
const medianPhrasing = (phrasings: TimedCall["phrasings"]) =>
  phrasings
    .toSorted((left, right) => left.totalMs - right.totalMs)
    .at(Math.floor(phrasings.length / 2));

describe.skipIf(!enabled)(
  "search call timing with a real admission gate",
  () => {
    test(
      "times one call's phrasings and stages under the engine queue",
      async () => {
        const databaseUrl =
          process.env["DATABASE_URL"] ??
          panic("DATABASE_URL required for the search timing mode");
        await withQueryPerfFixture({
          databaseUrl,
          profileId: "search_timing",
          timeoutMs: SEARCH_TIMING_TIMEOUT_MS,
          run: async (db, deadline, openClient) => {
            // A pool, not one connection: the phrasings' reads overlap as they
            // do on a serving task.
            const { db: reader } = openClient({
              max: 10,
              connection: QUERY_PERF_CONNECTION_SETTINGS,
            });
            await deadline.run(
              "seed",
              async () =>
                await seedRequestWorkCorpus(db, { languageAlternates: true }),
            );
            const caseLawDb = measuredCaseLawDb(reader);
            const timed: TimedCall[] = [];
            const timeCall = async (
              shape: string,
              args: SearchCaseLawToolInput,
            ) => {
              resetCaseLawSearchAnswersForTesting();
              resetPublicCaseLawConfigForTesting(caseLawDb);
              // A fresh queue per call: one call's reads, production's slots.
              const engine = installSearchScoreEngine({
                delayMs: ENGINE_DELAY_MS,
                admission: createCorpusSearchAdmission({
                  slots: LIMITS.corpusIndexSearchConcurrency,
                }),
                countByTopic: true,
              });
              const recording = installRecordingLogger();
              try {
                const result = await callSearchCaseLawTool(args, caseLawDb);
                expect(result.isError).not.toBe(true);
              } finally {
                recording.restore();
                engine.restore();
              }
              const call = recording.records.findLast(
                ({ message }) => message === "case_law.search_call.completed",
              );
              return {
                shape,
                callMs: numberAt(call, "totalMs"),
                call: call?.attributes ?? {},
                phrasings: recording.records
                  .filter(
                    ({ message }) => message === "case_law.search.completed",
                  )
                  .map(phrasingTimes),
              };
            };
            const shapes = Object.entries(FILTERS).flatMap(([filter, args]) =>
              PHRASING_COUNTS.map((count) => ({
                shape: `term2/${filter}/${String(count)}/first`,
                args: {
                  country: REQUEST_WORK_HOME,
                  queries: phrasingsOf(count),
                  ...args,
                },
              })),
            );
            await deadline.run("time", async () => {
              for (const { shape, args } of shapes) {
                // db-await-in-loop: calls run one at a time, so each call's
                // phrasings compete only with each other. The first is a warm-up.
                await timeCall(shape, args);
                for (let repeat = 0; repeat < REPEATS; repeat += 1) {
                  // db-await-in-loop: as above.
                  timed.push(await timeCall(shape, args));
                }
              }
            });
            resetPublicCaseLawConfigForTesting();
            const summary = shapes.map(({ shape }) => {
              const calls = timed.filter((call) => call.shape === shape);
              const phrasings = calls.flatMap((call) => call.phrasings);
              return {
                shape,
                calls: calls.length,
                callMs: median(calls.map((call) => call.callMs)),
                ...medianPhrasing(phrasings),
              };
            });
            console.info(
              JSON.stringify({ label, delayMs: ENGINE_DELAY_MS, summary }),
            );
            if (outputDirectory !== undefined) {
              mkdirSync(outputDirectory, { recursive: true });
              writeFileSync(
                path.join(outputDirectory, `search-timing-${label}.json`),
                `${JSON.stringify({ label, delayMs: ENGINE_DELAY_MS, summary, timed }, null, 2)}\n`,
              );
            }
            expect(timed.length).toBe(shapes.length * REPEATS);
          },
        });
      },
      SEARCH_TIMING_TIMEOUT_MS + 60_000, // timeout: seeds the fixture and times every shape inside the fixture's own deadline.
    );
  },
);

/** Concurrent callers to time, e.g. `2,4,8`; none skips the run. */
const CONCURRENT_CALLERS = (process.env["SEARCH_TIMING_CONCURRENT"] ?? "")
  .split(",")
  .filter((value) => value.length > 0)
  .map(Number);

/** Which of a round's concurrent calls the current code belongs to. */
const concurrentCall = new AsyncLocalStorage<number>();

type ConcurrentAdmission = {
  call: number;
  method: string;
  waitedMs: number;
  refused: boolean;
};

describe.skipIf(!enabled || CONCURRENT_CALLERS.length === 0)(
  "concurrent single-phrasing calls of several callers under one engine queue",
  () => {
    test(
      "times each caller's scan admission under one queue",
      async () => {
        const databaseUrl =
          process.env["DATABASE_URL"] ??
          panic("DATABASE_URL required for the search timing mode");
        await withQueryPerfFixture({
          databaseUrl,
          profileId: "search_timing",
          timeoutMs: SEARCH_TIMING_TIMEOUT_MS,
          run: async (db, deadline, openClient) => {
            const { db: reader } = openClient({
              max: 20,
              connection: QUERY_PERF_CONNECTION_SETTINGS,
            });
            await deadline.run(
              "seed",
              async () =>
                await seedRequestWorkCorpus(db, { languageAlternates: true }),
            );
            const caseLawDb = measuredCaseLawDb(reader);
            const round = async (callers: number) => {
              resetCaseLawSearchAnswersForTesting();
              resetPublicCaseLawConfigForTesting(caseLawDb);
              const admissions: ConcurrentAdmission[] = [];
              // One queue for the round: the process's, shared by every caller.
              const engine = installSearchScoreEngine({
                delayMs: ENGINE_DELAY_MS,
                admission: createCorpusSearchAdmission({
                  slots: LIMITS.corpusIndexSearchConcurrency,
                }),
                countByTopic: true,
                onAdmission: (admission) => {
                  admissions.push({
                    call: concurrentCall.getStore() ?? -1,
                    ...admission,
                  });
                },
              });
              const recording = installRecordingLogger();
              let failed = 0;
              try {
                await Promise.all(
                  Array.from({ length: callers }, async (_unused, call) => {
                    const [phrasing] = phrasingsOf(
                      (call % SEARCH_SCORE_TOPICS.length) + 1,
                    ).slice(-1);
                    const result = await concurrentCall.run(
                      call,
                      async () =>
                        await callSearchCaseLawTool(
                          {
                            country: REQUEST_WORK_HOME,
                            queries: [phrasing ?? panic("no phrasing")],
                          },
                          caseLawDb,
                          `user_timing_${String(call)}`,
                        ),
                    );
                    if (result.isError === true) {
                      failed += 1;
                    }
                  }),
                );
              } finally {
                recording.restore();
                engine.restore();
              }
              const callMs = recording.records
                .filter(
                  ({ message }) => message === "case_law.search_call.completed",
                )
                .map((record) => numberAt(record, "totalMs"));
              const scans = admissions.filter(
                ({ method }) => method !== "aggregate",
              );
              // A caller whose phrasing another caller is already searching
              // joins that search and enters no queue: it is counted as
              // joined, not as a zero wait.
              const firstScanWaits = Array.from(
                { length: callers },
                (_unused, call) =>
                  scans.find((admission) => admission.call === call)?.waitedMs,
              ).filter((waited) => waited !== undefined);
              return {
                callers,
                failed,
                callMs,
                firstScanWaits,
                joinedCalls: callers - firstScanWaits.length,
                scanWaitMs: scans.reduce(
                  (total, { waitedMs }) => total + waitedMs,
                  0,
                ),
                refusals: admissions.filter(({ refused }) => refused).length,
                scanRefusals: scans.filter(({ refused }) => refused).length,
              };
            };
            const rounds: Awaited<ReturnType<typeof round>>[] = [];
            await deadline.run("time", async () => {
              for (const callers of CONCURRENT_CALLERS) {
                // db-await-in-loop: rounds run one at a time; within a round
                // the calls run together. The first is a warm-up.
                await round(callers);
                for (let repeat = 0; repeat < REPEATS; repeat += 1) {
                  // db-await-in-loop: as above.
                  rounds.push(await round(callers));
                }
              }
            });
            resetPublicCaseLawConfigForTesting();
            const summary = CONCURRENT_CALLERS.map((callers) => {
              const of = rounds.filter((one) => one.callers === callers);
              return {
                callers,
                rounds: of.length,
                callMs: median(of.flatMap((one) => one.callMs)),
                firstScanWaitMs: median(
                  of.flatMap((one) => one.firstScanWaits),
                ),
                firstScanWaitMaxMs: Math.max(
                  0,
                  ...of.flatMap((one) => one.firstScanWaits),
                ),
                scanWaitMsPerRound: median(of.map((one) => one.scanWaitMs)),
                refusals: of.reduce((total, one) => total + one.refusals, 0),
                scanRefusals: of.reduce(
                  (total, one) => total + one.scanRefusals,
                  0,
                ),
                failedCalls: of.reduce((total, one) => total + one.failed, 0),
                joinedCalls: of.reduce(
                  (total, one) => total + one.joinedCalls,
                  0,
                ),
              };
            });
            console.info(
              JSON.stringify({
                label,
                delayMs: ENGINE_DELAY_MS,
                concurrent: summary,
              }),
            );
            if (outputDirectory !== undefined) {
              mkdirSync(outputDirectory, { recursive: true });
              writeFileSync(
                path.join(
                  outputDirectory,
                  `search-timing-concurrent-${label}.json`,
                ),
                `${JSON.stringify({ label, delayMs: ENGINE_DELAY_MS, summary, rounds }, null, 2)}\n`,
              );
            }
            expect(rounds.length).toBe(CONCURRENT_CALLERS.length * REPEATS);
          },
        });
      },
      SEARCH_TIMING_TIMEOUT_MS + 60_000, // timeout: seeds the fixture and times every round inside the fixture's own deadline.
    );
  },
);
