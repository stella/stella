import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { resetCaseLawSearchAnswersForTesting } from "@/api/handlers/case-law/decisions/search";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { createCorpusSearchAdmission } from "@/api/lib/legal-search/corpus-index-admission";
import { LIMITS } from "@/api/lib/limits";
import type { LogRecord } from "@/api/lib/observability/logger";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

import { withQueryPerfFixture } from "./fixture";
import { callSearchCaseLawTool } from "./request-surfaces";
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
              args: Record<string, unknown>,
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
                ...Object.fromEntries(
                  PHRASING_FIELDS.map((field) => [
                    field,
                    median(phrasings.map((phrasing) => phrasing[field])),
                  ]),
                ),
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
