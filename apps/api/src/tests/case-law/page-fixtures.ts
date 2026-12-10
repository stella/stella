/**
 * The recorded publisher pages adapter tests replay
 * (`handlers/case-law/ingestion/adapters/__fixtures__/*-page.json.gz`) and
 * when they count as due for re-recording.
 *
 * Age is a fact about the calendar, not about a change, so no pull request
 * checks it: the nightly run reports fixtures past `PAGE_FIXTURE_MAX_AGE_DAYS`
 * (`scripts/case-law-fixture-freshness.ts`), and they are re-recorded with
 * `update-adapter-fixtures.ts`.
 */

import { Glob } from "bun";
import { fileURLToPath } from "node:url";

import type { RawIngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { DAY_IN_MS } from "@stll/time";

import { readGzipJson } from "@/api/lib/gzip-json";

const FIXTURES_DIR = new URL(
  "../../handlers/case-law/ingestion/adapters/__fixtures__/",
  import.meta.url,
);

export const PAGE_FIXTURE_MAX_AGE_DAYS = 90;

type PageFixtureRecord = {
  adapter: string;
  recordedAt: string;
  page: {
    decisions: RawIngestionResult[];
    nextCursor: string | null;
  };
};

type PageFixture = { filename: string; data: PageFixtureRecord };

/** Every recorded page fixture. */
export const loadPageFixtures = async (): Promise<PageFixture[]> => {
  const results: PageFixture[] = [];
  const glob = new Glob("*-page.json.gz");
  for await (const filename of glob.scan(fileURLToPath(FIXTURES_DIR))) {
    const path = new URL(filename, FIXTURES_DIR);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- committed fixture JSON; validate-fixtures.test.ts validates its shape
    const data = (await readGzipJson(path)) as PageFixtureRecord;
    results.push({ filename, data });
  }
  return results.toSorted((left, right) =>
    left.filename < right.filename ? -1 : 1,
  );
};

/**
 * The fixtures at `now` at least `PAGE_FIXTURE_MAX_AGE_DAYS` old, oldest
 * first. An age is whole 24-hour spans since recording; a fixture whose
 * recording time does not parse is due too.
 */
export const stalePageFixtures = (
  fixtures: readonly PageFixture[],
  now: Date,
): { filename: string; adapter: string; ageDays: number }[] =>
  fixtures
    .map(({ filename, data }) => ({
      filename,
      adapter: data.adapter,
      ageDays: Math.floor(
        (now.getTime() - new Date(data.recordedAt).getTime()) / DAY_IN_MS,
      ),
    }))
    .filter(({ ageDays }) => !(ageDays < PAGE_FIXTURE_MAX_AGE_DAYS))
    .toSorted(
      (left, right) =>
        (Number.isNaN(right.ageDays) ? Infinity : right.ageDays) -
        (Number.isNaN(left.ageDays) ? Infinity : left.ageDays),
    );
